const router = require('express').Router();
const { pool } = require('../db');
const { optionalAuth, requireAuth } = require('../middleware/auth');
const { REPORT_REASONS, REPORT_TARGETS } = require('../moderation');

// POST /api/reports — optionalAuth (guests can report too)
router.post('/', optionalAuth, async (req, res) => {
  const { type, description } = req.body;
  if (!type || !['bug', 'hack'].includes(type))
    return res.status(400).json({ error: 'Type invalide (bug ou hack).' });
  if (!description || description.trim().length < 10)
    return res.status(400).json({ error: 'Description trop courte (10 caractères min).' });

  try {
    const userId   = req.user?.id   || null;
    const userName = req.user?.name || 'Anonyme';
    await pool.query(
      `INSERT INTO reports (user_id, user_name, type, description) VALUES ($1, $2, $3, $4)`,
      [userId, userName, type, description.trim()]
    );
    res.status(201).json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INT_RE  = /^\d{1,18}$/;

// Loads the reported content and checks the reporter may see it. Returns
// { authorId, snapshot } or { status, error }.
async function resolveTarget(type, id, me) {
  if (type === 'direct_message') {
    if (!UUID_RE.test(id)) return { status: 404, error: 'not_found' };
    const { rows: [m] } = await pool.query('SELECT from_user, to_user, content FROM direct_messages WHERE id = $1', [id]);
    if (!m || (m.from_user !== me && m.to_user !== me)) return { status: 404, error: 'not_found' };
    return { authorId: m.from_user, snapshot: m.content };
  }
  if (type === 'team_message') {
    if (!UUID_RE.test(id)) return { status: 404, error: 'not_found' };
    const { rows: [m] } = await pool.query('SELECT team_id, user_id, user_name, content FROM team_messages WHERE id = $1', [id]);
    if (!m) return { status: 404, error: 'not_found' };
    const { rows: member } = await pool.query(
      `SELECT 1 FROM team_members WHERE team_id = $1 AND user_id = $2 AND status = 'approved'
       UNION SELECT 1 FROM teams WHERE id = $1 AND owner_id = $2`, [m.team_id, me]);
    if (!member.length) return { status: 404, error: 'not_found' };
    return { authorId: m.user_id, snapshot: m.content };
  }
  if (type === 'user') {
    if (!INT_RE.test(id)) return { status: 404, error: 'not_found' };
    const { rows: [u] } = await pool.query('SELECT id, name, city, bio FROM users WHERE id = $1', [id]);
    if (!u) return { status: 404, error: 'not_found' };
    return { authorId: u.id, snapshot: [`Nom : ${u.name}`, u.city && `Ville : ${u.city}`, u.bio && `Bio : ${u.bio}`].filter(Boolean).join('\n') };
  }
  if (type === 'terrain') {
    if (!INT_RE.test(id)) return { status: 404, error: 'not_found' };
    const { rows: [t] } = await pool.query('SELECT name, city, added_by, added_by_user_id, source_id FROM terrains WHERE id = $1', [id]);
    if (!t) return { status: 404, error: 'not_found' };
    // Official RES terrains are not user content
    if (t.source_id) return { status: 400, error: 'not_user_content' };
    return { authorId: t.added_by_user_id, snapshot: `${t.name} — ${t.city}${t.added_by ? ` (ajouté par ${t.added_by})` : ''}` };
  }
  return { status: 400, error: 'invalid_target_type' };
}

// POST /api/reports/content  { targetType, targetId, reason, details? }
// One report per user and per content (unique index) — a second one answers 409.
router.post('/content', requireAuth, async (req, res) => {
  const { targetType, reason } = req.body || {};
  const targetId = String(req.body?.targetId ?? '').trim();
  const details = String(req.body?.details ?? '').trim().slice(0, 1000);
  if (!REPORT_TARGETS.includes(targetType)) return res.status(400).json({ error: 'invalid_target_type' });
  if (!REPORT_REASONS.includes(reason)) return res.status(400).json({ error: 'invalid_reason' });
  if (!targetId) return res.status(400).json({ error: 'missing_target_id' });

  try {
    const target = await resolveTarget(targetType, targetId, req.user.id);
    if (target.error) return res.status(target.status).json({ error: target.error });
    if (target.authorId === req.user.id) return res.status(400).json({ error: 'cannot_report_self' });

    const { rows } = await pool.query(
      `INSERT INTO content_reports (reporter_id, target_type, target_id, reported_user_id, reason, details, content_snapshot)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (reporter_id, target_type, target_id) DO NOTHING
       RETURNING id`,
      [req.user.id, targetType, targetId, target.authorId ?? null, reason, details, target.snapshot.slice(0, 5000)]
    );
    if (!rows[0]) return res.status(409).json({ error: 'already_reported' });
    res.status(201).json({ ok: true, id: rows[0].id });
  } catch (err) {
    console.error('POST /api/reports/content', err);
    res.status(500).json({ error: 'server_error' });
  }
});

module.exports = router;
