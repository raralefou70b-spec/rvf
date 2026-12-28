const router = require('express').Router();
const { pool } = require('../db');
const { requireAdmin } = require('../middleware/auth');
const { invalidateAccountStatus } = require('../moderation');

// GET /api/admin/users
router.get('/users', requireAdmin, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, name, email, city, role, blocked, terrains_count, matchs_count, created_at
       FROM users ORDER BY created_at DESC`
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

// GET /api/admin/reports
router.get('/reports', requireAdmin, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, user_id, user_name, type, description, status, created_at
       FROM reports ORDER BY created_at DESC LIMIT 200`
    );
    res.json({ reports: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

// PATCH /api/admin/reports/:id
router.patch('/reports/:id', requireAdmin, async (req, res) => {
  const { status } = req.body;
  if (!['new', 'in_progress', 'resolved'].includes(status))
    return res.status(400).json({ error: 'Statut invalide.' });
  try {
    await pool.query('UPDATE reports SET status = $1 WHERE id = $2', [status, req.params.id]);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

// POST /api/admin/block — block or unblock a user by email
router.post('/block', requireAdmin, async (req, res) => {
  const { email, blocked } = req.body;
  if (!email) return res.status(400).json({ error: 'Email requis.' });
  try {
    const { rowCount } = await pool.query(
      'UPDATE users SET blocked = $1 WHERE LOWER(email) = LOWER($2)',
      [blocked !== false, email.trim()]
    );
    if (rowCount === 0) return res.status(404).json({ error: 'Utilisateur introuvable.' });
    const { rows: [u] } = await pool.query('SELECT id FROM users WHERE LOWER(email) = LOWER($1)', [email.trim()]);
    if (u) invalidateAccountStatus(u.id); // applies at once, not when the status cache expires
    res.json({ ok: true, blocked: blocked !== false });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

// --- Content reports (Apple guideline 1.2) ---------------------------------------------

// GET /api/admin/content-reports — newest first, with the content as reported (snapshot) and
// as it is now (null once deleted), the author and the reporter
router.get('/content-reports', requireAdmin, async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT r.*, ru.name AS reporter_name, au.name AS reported_name,
             COALESCE(au.blocked, false) AS reported_banned,
             CASE r.target_type
               WHEN 'direct_message' THEN (SELECT content FROM direct_messages WHERE id = r.target_id::uuid)
               WHEN 'team_message'   THEN (SELECT content FROM team_messages   WHERE id = r.target_id::uuid)
               WHEN 'user'    THEN (SELECT concat_ws(E'\n', 'Nom : ' || name, NULLIF('Ville : ' || city, 'Ville : '), NULLIF('Bio : ' || bio, 'Bio : '))
                                    FROM users WHERE id = r.target_id::int)
               WHEN 'terrain' THEN (SELECT name || ' — ' || city FROM terrains WHERE id = r.target_id::bigint)
             END AS current_content
      FROM content_reports r
      LEFT JOIN users ru ON ru.id = r.reporter_id
      LEFT JOIN users au ON au.id = r.reported_user_id
      ORDER BY r.created_at DESC
      LIMIT 500`);
    res.json({ reports: rows, openCount: rows.filter(r => r.status === 'open').length });
  } catch (err) {
    console.error('GET /api/admin/content-reports', err);
    res.status(500).json({ error: 'server_error' });
  }
});

async function loadReport(id) {
  if (!/^\d{1,9}$/.test(String(id))) return null;
  const { rows: [r] } = await pool.query('SELECT * FROM content_reports WHERE id = $1', [id]);
  return r;
}

// Closes every open report on the same content with the decision taken
const closeReportsOnTarget = (q, r, status, adminId) => q.query(
  `UPDATE content_reports SET status = $1, resolved_by = $2, resolved_at = NOW()
   WHERE target_type = $3 AND target_id = $4 AND status = 'open'`,
  [status, adminId, r.target_type, r.target_id]
);

// POST /api/admin/content-reports/:id/delete-content
// message → deleted; user terrain → deleted; profile → bio and avatar cleared, name reset
router.post('/content-reports/:id/delete-content', requireAdmin, async (req, res) => {
  const client = await pool.connect();
  try {
    const r = await loadReport(req.params.id);
    if (!r) return res.status(404).json({ error: 'report_not_found' });
    await client.query('BEGIN');
    let affected = 0;
    if (r.target_type === 'direct_message') {
      ({ rowCount: affected } = await client.query('DELETE FROM direct_messages WHERE id = $1', [r.target_id]));
    } else if (r.target_type === 'team_message') {
      ({ rowCount: affected } = await client.query('DELETE FROM team_messages WHERE id = $1', [r.target_id]));
    } else if (r.target_type === 'terrain') {
      ({ rowCount: affected } = await client.query('DELETE FROM terrains WHERE id = $1 AND source_id IS NULL', [r.target_id]));
    } else if (r.target_type === 'user') {
      ({ rowCount: affected } = await client.query(
        `UPDATE users SET name = 'Joueur #' || id, bio = '', avatar = NULL WHERE id = $1`, [r.target_id]));
    }
    await closeReportsOnTarget(client, r, 'content_deleted', req.user.id);
    await client.query('COMMIT');
    res.json({ ok: true, affected });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('POST /api/admin/content-reports/:id/delete-content', err);
    res.status(500).json({ error: 'server_error' });
  } finally {
    client.release();
  }
});

// POST /api/admin/content-reports/:id/ban — bans the content's author; closes the open reports
// on this content and every other open report against that user
router.post('/content-reports/:id/ban', requireAdmin, async (req, res) => {
  try {
    const r = await loadReport(req.params.id);
    if (!r) return res.status(404).json({ error: 'report_not_found' });
    if (!r.reported_user_id) return res.status(400).json({ error: 'no_author' });
    const { rows: [u] } = await pool.query('SELECT role FROM users WHERE id = $1', [r.reported_user_id]);
    if (!u) return res.status(404).json({ error: 'user_not_found' });
    if (u.role === 'admin') return res.status(400).json({ error: 'cannot_ban_admin' });
    await pool.query('UPDATE users SET blocked = true WHERE id = $1', [r.reported_user_id]);
    invalidateAccountStatus(r.reported_user_id);
    await closeReportsOnTarget(pool, r, 'user_banned', req.user.id);
    await pool.query(
      `UPDATE content_reports SET status = 'user_banned', resolved_by = $1, resolved_at = NOW()
       WHERE reported_user_id = $2 AND status = 'open'`, [req.user.id, r.reported_user_id]);
    res.json({ ok: true });
  } catch (err) {
    console.error('POST /api/admin/content-reports/:id/ban', err);
    res.status(500).json({ error: 'server_error' });
  }
});

// POST /api/admin/content-reports/:id/dismiss — "classer sans suite"
router.post('/content-reports/:id/dismiss', requireAdmin, async (req, res) => {
  try {
    const r = await loadReport(req.params.id);
    if (!r) return res.status(404).json({ error: 'report_not_found' });
    await closeReportsOnTarget(pool, r, 'dismissed', req.user.id);
    res.json({ ok: true });
  } catch (err) {
    console.error('POST /api/admin/content-reports/:id/dismiss', err);
    res.status(500).json({ error: 'server_error' });
  }
});

// PUT /api/admin/maintenance
router.put('/maintenance', requireAdmin, async (req, res) => {
  const { active, message } = req.body;
  try {
    await pool.query(
      'UPDATE maintenance SET active = $1, message = $2 WHERE id = 1',
      [!!active, message || '']
    );
    res.json({ ok: true, active: !!active, message: message || '' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

module.exports = router;
