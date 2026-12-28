const router = require('express').Router();
const { pool } = require('../db');
const { optionalAuth, requireAuth, requireAdmin } = require('../middleware/auth');

// Maps a DB row to the object shape the React app expects.
// Handles both the old Express schema (fee, is_seeded) and the Supabase schema (free).
function rowToTerrain(r) {
  return {
    id:        r.id,
    name:      r.name,
    city:      r.city,
    country:   r.country,
    lat:       r.lat  ? parseFloat(r.lat)    : null,
    lng:       r.lng  ? parseFloat(r.lng)    : null,
    surface:   r.surface,
    // A site's kept point carries every sport of the site (visibility.js), so the app's
    // sport filters, which read `sports`, also find the terrains grouped behind it
    sports:    r.site_sports?.length ? r.site_sports : (r.sports || []),
    sport:     r.sport || (r.sports || [])[0] || '',
    lights:    r.lights,
    free:      r.free !== undefined ? r.free : !r.fee,
    price:     r.price,
    rating:    r.rating ? parseFloat(r.rating) : null,
    players:   r.players,
    phone:     r.phone,
    ownerName: r.owner_name || null,
    website:   r.website || null,
    address:    r.address || null,
    postalCode: r.postal_code || null,
    addedBy:   r.added_by,
    addedByUserId: r.added_by_user_id ?? null,
    verified:  r.verified !== false,
    visible:   r.visible !== false,
    // User-added (not from the official RES import): the only terrains users can report
    userAdded: !r.source_id,
    createdAt: r.created_at,
  };
}

// Cluster grid: cells sized to ~CLUSTER_CELL_PX screen pixels at the requested zoom, so a
// phone viewport gets ~100-200 dots whatever the zoom. Cells are then doubled until the bbox
// spans at most MAX_CLUSTERS of them, so no bbox (iPad, desktop, hand-written query) can
// make the response, or the number of markers the app builds from it, blow up.
const CLUSTER_CELL_PX = 60;
const MAX_CLUSTERS = 2000;

function clusterCell(z, minLng, minLat, maxLng, maxLat) {
  let cellLng = (360 / 2 ** z) * (CLUSTER_CELL_PX / 256);
  // Web Mercator stretches latitude by 1/cos(lat): shrink the cell's lat side to keep it square on screen
  const midLat = Math.max(-85, Math.min(85, (minLat + maxLat) / 2));
  const latRatio = Math.cos(midLat * Math.PI / 180);
  const cellsIn = c => Math.ceil(Math.max(0, maxLng - minLng) / c) * Math.ceil(Math.max(0, maxLat - minLat) / (c * latRatio));
  while (cellsIn(cellLng) > MAX_CLUSTERS) cellLng *= 2;
  return { cellLng, cellLat: cellLng * latRatio };
}

// GET /api/terrains — only visible terrains (see terrain_visibility_rules in db.js);
// ?hidden=1 includes masked ones, admin only.
// - no bbox: full list (used by the admin panel)
// - bbox + zoom < 12: grid cluster counts (cheap, avoids shipping every row while zoomed out)
// - bbox + zoom >= 12: individual terrains within the bbox, capped
// Phone numbers: digits with optional leading +, spaces, dots, dashes, parentheses; 6 to 15 digits.
// Returns the trimmed number, null when empty, undefined when invalid.
function normalizePhone(v) {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string') return undefined;
  const s = v.trim();
  if (!s) return null;
  if (s.length > 25 || !/^\+?[0-9 ().-]+$/.test(s)) return undefined;
  const digits = s.replace(/\D/g, '').length;
  return digits >= 6 && digits <= 15 ? s : undefined;
}

router.get('/', optionalAuth, async (req, res) => {
  try {
    const { bbox, zoom, hidden } = req.query;
    const withHidden = hidden === '1';
    if (withHidden && req.user?.role !== 'admin') {
      return res.status(403).json({ error: 'Accès admin requis.' });
    }
    // Constant SQL fragment, never user input. `visible` lets the planner use the partial index
    const visibleCond = withHidden ? 'true' : 'visible';

    if (!bbox) {
      const limit  = Math.min(2000, Math.max(1, parseInt(req.query.limit, 10)  || 1000));
      const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
      const [{ rows }, { rows: [{ count }] }] = await Promise.all([
        pool.query(`SELECT * FROM terrains WHERE ${visibleCond} ORDER BY created_at ASC LIMIT $1 OFFSET $2`, [limit, offset]),
        pool.query(`SELECT count(*)::int AS count FROM terrains WHERE ${visibleCond}`),
      ]);
      return res.json({ mode: 'terrains', terrains: rows.map(rowToTerrain), total: count, limit, offset });
    }

    const parts = String(bbox).split(',').map(Number);
    if (parts.length !== 4 || parts.some(Number.isNaN)) {
      return res.status(400).json({ error: 'bbox invalide (attendu: minLng,minLat,maxLng,maxLat).' });
    }
    const [minLng, minLat, maxLng, maxLat] = parts;
    const z = Math.max(0, Math.min(20, Math.round(Number(zoom) || 0)));

    if (z < 12) {
      const { cellLng, cellLat } = clusterCell(z, minLng, minLat, maxLng, maxLat);
      // Grid anchored at 0,0 (not at the bbox corner) so dots don't jump while panning;
      // each dot sits at its terrains' centroid. LIMIT is a backstop — clusterCell already bounds it.
      const { rows } = await pool.query(
        `SELECT avg(lat)::float8 AS lat, avg(lng)::float8 AS lng, count(*)::int AS count,
                CASE WHEN count(*) = 1 THEN min(id) END AS single_id
         FROM terrains
         WHERE ${visibleCond} AND lat BETWEEN $1 AND $2 AND lng BETWEEN $3 AND $4
         GROUP BY floor(lng / $5::float8), floor(lat / $6::float8)
         LIMIT $7`,
        [minLat, maxLat, minLng, maxLng, cellLng, cellLat, MAX_CLUSTERS]
      );
      // A cell holding a single terrain also carries that terrain, so the app can draw its
      // sport marker instead of a "1" (older app builds just ignore the extra field)
      const singleIds = rows.filter(r => r.single_id != null).map(r => r.single_id);
      const singles = new Map();
      if (singleIds.length) {
        const { rows: one } = await pool.query('SELECT * FROM terrains WHERE id = ANY($1::bigint[])', [singleIds]);
        for (const t of one) singles.set(String(t.id), rowToTerrain(t));
      }
      const round5 = n => Math.round(n * 1e5) / 1e5;
      return res.json({
        mode: 'clusters',
        clusters: rows.map(r => {
          const terrain = r.single_id != null ? singles.get(String(r.single_id)) : undefined;
          return { lat: round5(r.lat), lng: round5(r.lng), count: r.count, ...(terrain ? { terrain } : {}) };
        }),
      });
    }

    const { rows } = await pool.query(
      `SELECT * FROM terrains
       WHERE ${visibleCond} AND lat BETWEEN $1 AND $2 AND lng BETWEEN $3 AND $4
       ORDER BY created_at ASC
       LIMIT 500`,
      [minLat, maxLat, minLng, maxLng]
    );
    res.json({ mode: 'terrains', terrains: rows.map(rowToTerrain) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

// POST /api/terrains — signed-in users only: every user-added terrain is tied to an account
// (moderation, Apple 1.2). The author name always comes from the account, never from the body.
router.post('/', requireAuth, async (req, res) => {
  const { name, city, country, lat, lng, surface, sport, sports, lights, free, price, photos } = req.body;
  if (!name || !city) return res.status(400).json({ error: 'Nom et ville requis.' });
  const phone = normalizePhone(req.body.phone);
  if (phone === undefined) return res.status(400).json({ error: 'Numéro de téléphone invalide.', code: 'invalid_phone' });

  try {
    const { rows: [u] } = await pool.query('SELECT name FROM users WHERE id = $1', [req.user.id]);
    const resolvedAddedBy = u?.name || '';

    // Insert without id — let the DB sequence generate a bigint automatically
    const { rows } = await pool.query(
      `INSERT INTO terrains
         (name, sport, sports, city, country, surface, price, lights, free, phone, lat, lng, added_by, added_by_user_id, photos)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
       RETURNING *`,
      [
        name,
        sport || (sports || [])[0] || '',
        sports || [],
        city,
        country || '',
        surface || 'Gazon naturel',
        price   || 'Gratuit',
        lights  || false,
        free    !== false,
        phone,
        lat     || null,
        lng     || null,
        resolvedAddedBy,
        req.user.id,
        photos  || [],
      ]
    );

    // Best-effort: increment user terrain count (may not exist in Supabase users table)
    pool.query('UPDATE users SET terrains_count = terrains_count + 1, xp = xp + 50 WHERE id = $1', [req.user.id]).catch(() => {});

    res.status(201).json({ terrain: rowToTerrain(rows[0]) });
  } catch (err) {
    console.error('[terrains POST]', err.message);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

// DELETE /api/terrains/:id
router.delete('/:id', requireAdmin, async (req, res) => {
  const { id } = req.params;
  try {
    await pool.query('DELETE FROM terrains WHERE id = $1', [id]);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

// PUT /api/terrains/:id/phone  { phone } — only the terrain's author or an admin.
// An empty phone clears it.
router.put('/:id/phone', requireAuth, async (req, res) => {
  const { id } = req.params;
  const phone = normalizePhone(req.body?.phone);
  if (phone === undefined) return res.status(400).json({ error: 'Numéro de téléphone invalide.', code: 'invalid_phone' });
  try {
    const { rows: [t] } = await pool.query('SELECT added_by_user_id FROM terrains WHERE id = $1', [id]);
    if (!t) return res.status(404).json({ error: 'Terrain introuvable.' });
    if (req.user.role !== 'admin' && String(t.added_by_user_id) !== String(req.user.id))
      return res.status(403).json({ error: "Seul l'auteur du terrain peut modifier son numéro.", code: 'not_author' });
    await pool.query('UPDATE terrains SET phone = $1 WHERE id = $2', [phone, id]);
    res.json({ ok: true, phone });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

module.exports = router;
