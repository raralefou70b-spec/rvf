const router  = require('express').Router();
const bcrypt  = require('bcryptjs');
const jwt     = require('jsonwebtoken');
const { pool, generateUniqueReferralCode } = require('../db');
const { requireAuth } = require('../middleware/auth');
const { TERMS_VERSION, invalidateAccountStatus } = require('../moderation');

const XP_REFERRAL_REWARD = 100;

function makeToken(userId, role = 'user') {
  return jwt.sign({ id: userId, role }, process.env.JWT_SECRET, { expiresIn: '30d' });
}

// termsAccepted: false when the account never accepted the current CGU version — the app
// then asks for it (POST /api/auth/accept-terms) before going further
function safeUser(row) {
  const { password_hash, ...u } = row;
  return { ...u, termsAccepted: row.terms_version === TERMS_VERSION, termsVersion: TERMS_VERSION };
}

// POST /api/auth/register
router.post('/register', async (req, res) => {
  const { name, email, password, city, sport, level, ref, acceptTerms } = req.body;
  if (!name || !email || !password)
    return res.status(400).json({ error: 'Nom, email et mot de passe requis.' });
  if (acceptTerms !== true)
    return res.status(400).json({ error: "Tu dois accepter les conditions d'utilisation.", code: 'terms_required' });
  if (typeof password !== 'string' || password.length < 8)
    return res.status(400).json({ error: 'Mot de passe trop court (8 caractères min).', code: 'password_too_short' });

  try {
    const hash = await bcrypt.hash(password, 10);
    const referralCode = await generateUniqueReferralCode(pool, name);
    const { rows } = await pool.query(
      `INSERT INTO users (name, email, password_hash, city, sport, level, referral_code, terms_accepted_at, terms_version)
       VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), $8)
       RETURNING *`,
      [name.trim(), email.toLowerCase().trim(), hash, city || '', sport || '', level || 'Amateur', referralCode, TERMS_VERSION]
    );
    const user  = safeUser(rows[0]);
    const token = makeToken(user.id, user.role || 'user');
    res.status(201).json({ token, user });

    // Best-effort: credit whoever referred this signup (never blocks registration)
    if (ref) {
      pool.query(
        `UPDATE users SET referral_count = referral_count + 1, xp = xp + $1 WHERE referral_code = $2`,
        [XP_REFERRAL_REWARD, ref]
      ).catch(e => console.warn('[auth] referral credit failed:', e.message));
    }
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'Email déjà utilisé.' });
    console.error(err);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

// POST /api/auth/login
router.post('/login', async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password)
    return res.status(400).json({ error: 'Email et mot de passe requis.' });

  try {
    const { rows } = await pool.query(
      'SELECT * FROM users WHERE email = $1',
      [email.toLowerCase().trim()]
    );
    const row = rows[0];
    if (!row) return res.status(401).json({ error: 'Email ou mot de passe incorrect.' });

    const ok = await bcrypt.compare(password, row.password_hash);
    if (!ok) return res.status(401).json({ error: 'Email ou mot de passe incorrect.' });
    if (row.blocked) return res.status(403).json({ error: 'Ce compte a été suspendu.', code: 'account_banned' });

    const user  = safeUser(row);
    const token = makeToken(user.id, user.role || 'user');
    res.json({ token, user });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

// GET /api/auth/me
router.get('/me', requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT * FROM users WHERE id = $1',
      [req.user.id]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Utilisateur introuvable.' });
    res.json({ user: safeUser(rows[0]) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

// PUT /api/auth/profile
router.put('/profile', requireAuth, async (req, res) => {
  const { name, bio, city, phone, sport, level, wins, draws, losses, nameColor } = req.body;
  try {
    const { rows } = await pool.query(
      `UPDATE users
       SET name       = COALESCE($1, name),
           bio        = COALESCE($2, bio),
           city       = COALESCE($3, city),
           phone      = COALESCE($4, phone),
           sport      = COALESCE($5, sport),
           level      = COALESCE($6, level),
           wins       = COALESCE($7, wins),
           draws      = COALESCE($8, draws),
           losses     = COALESCE($9, losses),
           name_color = $10
       WHERE id = $11
       RETURNING *`,
      [name||null, bio||null, city||null, phone||null, sport||null, level||null,
       wins??null, draws??null, losses??null, nameColor ?? null, req.user.id]
    );
    res.json({ user: safeUser(rows[0]) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

// POST /api/auth/accept-terms — an existing account accepts the current CGU version
router.post('/accept-terms', requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      'UPDATE users SET terms_accepted_at = NOW(), terms_version = $1 WHERE id = $2 RETURNING *',
      [TERMS_VERSION, req.user.id]
    );
    res.json({ user: safeUser(rows[0]) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

// DELETE /api/auth/account  { password } — deletes the account and what it created:
// its messages (private conversations, both sides, and team messages), its terrains, its team
// memberships, friendships, blocks and reports. Teams it owns go to their oldest other
// member (as captain) or, with no other member, are deleted. One transaction.
router.delete('/account', requireAuth, async (req, res) => {
  const me = req.user.id;
  const client = await pool.connect();
  try {
    const { rows: [u] } = await client.query('SELECT password_hash FROM users WHERE id = $1', [me]);
    if (!u) return res.status(404).json({ error: 'Utilisateur introuvable.' });
    if (!req.body?.password || !(await bcrypt.compare(req.body.password, u.password_hash)))
      return res.status(401).json({ error: 'Mot de passe incorrect.', code: 'wrong_password' });

    await client.query('BEGIN');
    // teams.owner_id cascades: hand owned teams over first, or they'd vanish with their members
    const { rows: owned } = await client.query('SELECT id FROM teams WHERE owner_id = $1', [me]);
    let transferred = 0, deletedTeams = 0;
    for (const { id: teamId } of owned) {
      const { rows: [next] } = await client.query(
        `SELECT tm.user_id FROM team_members tm JOIN users u ON u.id = tm.user_id
         WHERE tm.team_id = $1 AND tm.user_id <> $2 AND tm.status = 'approved' AND NOT COALESCE(u.blocked, false)
         ORDER BY (tm.role = 'captain') DESC, tm.created_at ASC LIMIT 1`,
        [teamId, me]
      );
      if (next) {
        await client.query('UPDATE teams SET owner_id = $1 WHERE id = $2', [next.user_id, teamId]);
        await client.query(`UPDATE team_members SET role = 'captain' WHERE team_id = $1 AND user_id = $2`, [teamId, next.user_id]);
        transferred++;
      } else {
        await client.query('DELETE FROM teams WHERE id = $1', [teamId]); // members/messages cascade
        deletedTeams++;
      }
    }
    const { rowCount: terrains } = await client.query('DELETE FROM terrains WHERE added_by_user_id = $1', [me]);
    // direct_messages, team_messages, team_members, friendships, blocks, content_reports cascade;
    // support reports keep their text with user_id set to NULL
    await client.query('DELETE FROM users WHERE id = $1', [me]);
    await client.query('COMMIT');
    invalidateAccountStatus(me);
    res.json({ ok: true, terrains, teamsTransferred: transferred, teamsDeleted: deletedTeams });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('DELETE /api/auth/account', err);
    res.status(500).json({ error: 'Erreur serveur.' });
  } finally {
    client.release();
  }
});

module.exports = router;
