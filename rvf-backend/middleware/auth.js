const jwt = require('jsonwebtoken');
const { accountStatus } = require('../moderation');

const bearer = req => {
  const header = req.headers.authorization || '';
  return header.startsWith('Bearer ') ? header.slice(7) : null;
};

// A valid token is not enough: the account must still exist and not be banned (a token
// lives 30 days, a ban must apply at once). Returns an error response, or null if fine.
async function rejectIfInactive(req, res) {
  const status = await accountStatus(req.user.id);
  if (status === 'banned')  return res.status(403).json({ error: 'account_banned' });
  if (status === 'deleted') return res.status(401).json({ error: 'account_deleted' });
  return null;
}

async function requireAuth(req, res, next) {
  const token = bearer(req);
  if (!token) return res.status(401).json({ error: 'Token manquant' });
  try {
    req.user = jwt.verify(token, process.env.JWT_SECRET);
  } catch {
    return res.status(401).json({ error: 'Token invalide ou expiré' });
  }
  try {
    if (await rejectIfInactive(req, res)) return;
  } catch (e) {
    console.error('[auth] account status', e);
    return res.status(500).json({ error: 'server_error' });
  }
  next();
}

// Anonymous is fine; a banned account is not let through as anonymous either (otherwise
// POST /api/terrains, open to guests, would still accept its content).
async function optionalAuth(req, res, next) {
  const token = bearer(req);
  if (token) {
    try { req.user = jwt.verify(token, process.env.JWT_SECRET); } catch {}
  }
  if (req.user) {
    try {
      const status = await accountStatus(req.user.id);
      if (status === 'banned') return res.status(403).json({ error: 'account_banned' });
      if (status === 'deleted') req.user = undefined;
    } catch (e) {
      console.error('[auth] account status', e);
      return res.status(500).json({ error: 'server_error' });
    }
  }
  next();
}

async function requireAdmin(req, res, next) {
  const token = bearer(req);
  if (!token) return res.status(401).json({ error: 'Token manquant' });
  try {
    req.user = jwt.verify(token, process.env.JWT_SECRET);
  } catch {
    return res.status(401).json({ error: 'Token invalide ou expiré' });
  }
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Accès admin requis.' });
  try {
    if (await rejectIfInactive(req, res)) return;
  } catch (e) {
    console.error('[auth] account status', e);
    return res.status(500).json({ error: 'server_error' });
  }
  next();
}

module.exports = { requireAuth, optionalAuth, requireAdmin };
