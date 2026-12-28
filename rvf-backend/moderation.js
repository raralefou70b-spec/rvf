// Moderation helpers shared by the auth middleware and the routes: account status (banned /
// deleted) and user-to-user blocks. Apple guideline 1.2 — every check lives server-side.
const { pool } = require('./db');

// Current terms of use version. Bump it when the CGU change: every account is then asked to
// accept again (users.terms_version !== TERMS_VERSION).
const TERMS_VERSION = '2026-12-28';

const REPORT_REASONS = ['insulte', 'harcelement', 'inapproprie', 'spam', 'autre'];
const REPORT_TARGETS = ['direct_message', 'team_message', 'user', 'terrain'];

// --- Account status ------------------------------------------------------------------
// A JWT stays valid 30 days, so a ban or a deletion must be checked on every request.
// One indexed read per user per minute; ban/delete invalidate their entry immediately.
const STATUS_TTL_MS = 60 * 1000;
const statusCache = new Map(); // userId -> { status: 'ok' | 'banned' | 'deleted', at }

async function accountStatus(userId) {
  const hit = statusCache.get(userId);
  if (hit && Date.now() - hit.at < STATUS_TTL_MS) return hit.status;
  const { rows } = await pool.query('SELECT blocked FROM users WHERE id = $1', [userId]);
  const status = !rows[0] ? 'deleted' : rows[0].blocked ? 'banned' : 'ok';
  statusCache.set(userId, { status, at: Date.now() });
  return status;
}

function invalidateAccountStatus(userId) {
  statusCache.delete(Number(userId));
}

// --- Blocks ----------------------------------------------------------------------------
// true if either user blocked the other (direct messages, invitations, friend requests)
async function isBlockedEither(a, b) {
  const { rows } = await pool.query(
    `SELECT 1 FROM blocks WHERE (blocker_id = $1 AND blocked_id = $2) OR (blocker_id = $2 AND blocked_id = $1) LIMIT 1`,
    [a, b]
  );
  return rows.length > 0;
}

// SQL condition: user column `col` and user $n have no block between them, either way.
// `col` and `n` are always code constants, never request input.
const notBlockedEither = (col, n) =>
  `NOT EXISTS (SELECT 1 FROM blocks b WHERE (b.blocker_id = $${n} AND b.blocked_id = ${col}) OR (b.blocker_id = ${col} AND b.blocked_id = $${n}))`;

// SQL condition: user $n did not block user column `col` (one way: what $n chose to hide)
const notBlockedBy = (col, n) =>
  `NOT EXISTS (SELECT 1 FROM blocks b WHERE b.blocker_id = $${n} AND b.blocked_id = ${col})`;

module.exports = {
  TERMS_VERSION, REPORT_REASONS, REPORT_TARGETS,
  accountStatus, invalidateAccountStatus,
  isBlockedEither, notBlockedEither, notBlockedBy,
};
