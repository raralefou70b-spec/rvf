const router = require('express').Router();
const { pool } = require('../db');
const { requireAuth } = require('../middleware/auth');

// User-to-user blocks (Apple guideline 1.2). What a block does is enforced in the routes:
// no private message either way, no team invitation or friend request either way, and the
// blocked user's profile and team messages disappear for the blocker.

// GET /api/blocks — the users I blocked (for the "unblock" list in settings)
router.get('/', requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT u.id, u.name, u.city, b.created_at
       FROM blocks b JOIN users u ON u.id = b.blocked_id
       WHERE b.blocker_id = $1
       ORDER BY b.created_at DESC`,
      [req.user.id]
    );
    res.json(rows);
  } catch (e) {
    console.error('GET /api/blocks', e);
    res.status(500).json({ error: 'server_error' });
  }
});

// POST /api/blocks/:userId — block; also ends any friendship or pending friend request
// between the two (one transaction)
router.post('/:userId', requireAuth, async (req, res) => {
  const target = parseInt(req.params.userId, 10);
  if (!target) return res.status(400).json({ error: 'missing_user_id' });
  if (target === req.user.id) return res.status(400).json({ error: 'cannot_block_self' });
  const client = await pool.connect();
  try {
    const { rows: [u] } = await client.query('SELECT id FROM users WHERE id = $1', [target]);
    if (!u) return res.status(404).json({ error: 'user_not_found' });
    await client.query('BEGIN');
    await client.query(
      'INSERT INTO blocks (blocker_id, blocked_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [req.user.id, target]
    );
    const { rowCount: friendshipsRemoved } = await client.query(
      `DELETE FROM friendships WHERE (user_id = $1 AND friend_id = $2) OR (user_id = $2 AND friend_id = $1)`,
      [req.user.id, target]
    );
    await client.query('COMMIT');
    res.status(201).json({ ok: true, friendshipsRemoved });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('POST /api/blocks/:userId', e);
    res.status(500).json({ error: 'server_error' });
  } finally {
    client.release();
  }
});

// DELETE /api/blocks/:userId — unblock (the friendship removed by the block is not restored)
router.delete('/:userId', requireAuth, async (req, res) => {
  const target = parseInt(req.params.userId, 10);
  if (!target) return res.status(400).json({ error: 'missing_user_id' });
  try {
    const { rowCount } = await pool.query(
      'DELETE FROM blocks WHERE blocker_id = $1 AND blocked_id = $2', [req.user.id, target]);
    if (!rowCount) return res.status(404).json({ error: 'not_blocked' });
    res.json({ ok: true });
  } catch (e) {
    console.error('DELETE /api/blocks/:userId', e);
    res.status(500).json({ error: 'server_error' });
  }
});

module.exports = router;
