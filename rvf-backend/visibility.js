// Terrain visibility: which terrains the API serves. Masking, never deletion.
//
// 1. Eligibility — RES terrains carry a few source attributes (type, free access, school…);
//    terrain_visibility_rules says, per equipment type, which ones may be shown.
// 2. One point per site — eligible RES terrains of the same RES installation, or less than
//    SITE_RADIUS_M apart, are one site. Only the one with the best rule site_priority (then
//    the lowest id) stays visible; it gets site_sports = union of the site's sports, which
//    the API returns as `sports`, so a sport filter still finds a site whose kept point is
//    another type (e.g. tennis courts behind a city-stade).
//
// User-added terrains (source_id IS NULL) are never masked and never mask anything.
// Widening the filter = add/enable a rule, then refreshTerrainVisibility(). No reimport.

const SITE_RADIUS_M = 50;

// Initial rules: free access, not school, not run by an association or a private company,
// not indoor. Seeded once (ON CONFLICT DO NOTHING); later edits to the table are kept.
const CLUB_GEST_TYPES = ['Association(s)', 'Etablissement privé commercial', 'Privé non commercial'];
const rule = (equip_type, site_priority) => ({ equip_type, site_priority, exclude_gest_types: CLUB_GEST_TYPES, exclude_natures: ['Intérieur'] });
const INITIAL_VISIBILITY_RULES = [
  rule('Multisports/City-stades', 1),
  rule('Terrain de basket-ball', 2),
  rule('Terrain de basket-ball 3x3', 2),
  rule('Court de tennis', 3),
];

async function migrateTerrainVisibility(queryable) {
  await queryable.query(`
    ALTER TABLE terrains
      ADD COLUMN IF NOT EXISTS equip_type          TEXT,
      ADD COLUMN IF NOT EXISTS inst_numero         TEXT,
      ADD COLUMN IF NOT EXISTS acc_libre           BOOLEAN,
      ADD COLUMN IF NOT EXISTS scolaire            BOOLEAN,
      ADD COLUMN IF NOT EXISTS hors_service        BOOLEAN,
      ADD COLUMN IF NOT EXISTS inst_particularites TEXT[],
      ADD COLUMN IF NOT EXISTS usagers             TEXT[],
      ADD COLUMN IF NOT EXISTS gest_type           TEXT,
      ADD COLUMN IF NOT EXISTS nature              TEXT,
      ADD COLUMN IF NOT EXISTS visible             BOOLEAN NOT NULL DEFAULT true,
      ADD COLUMN IF NOT EXISTS site_id             BIGINT,
      ADD COLUMN IF NOT EXISTS site_sports         TEXT[]`);
  await queryable.query(`
    CREATE TABLE IF NOT EXISTS terrain_visibility_rules (
      equip_type         TEXT PRIMARY KEY,
      require_acc_libre  BOOLEAN NOT NULL DEFAULT true,
      exclude_scolaire   BOOLEAN NOT NULL DEFAULT true,
      exclude_gest_types TEXT[]  NOT NULL DEFAULT '{}',
      exclude_natures    TEXT[]  NOT NULL DEFAULT '{}',
      enabled            BOOLEAN NOT NULL DEFAULT true
    )`);
  // lower = kept first when several terrains share a site
  await queryable.query('ALTER TABLE terrain_visibility_rules ADD COLUMN IF NOT EXISTS site_priority INTEGER NOT NULL DEFAULT 100');
  for (const r of INITIAL_VISIBILITY_RULES) {
    await queryable.query(
      `INSERT INTO terrain_visibility_rules (equip_type, exclude_gest_types, exclude_natures, site_priority)
       VALUES ($1, $2, $3, $4) ON CONFLICT (equip_type) DO NOTHING`,
      [r.equip_type, r.exclude_gest_types, r.exclude_natures, r.site_priority]);
  }
  // Every map query filters on visible, so the index only holds the rows actually served
  await queryable.query('CREATE INDEX IF NOT EXISTS terrains_visible_lat_lng_idx ON terrains (lat, lng) WHERE visible');
}

// Step 1. Every unknown is resolved explicitly so visible can never be NULL: no rule for the
// type → hidden; acc_libre empty → not free → hidden; scolaire, hors_service, particularités,
// gestionnaire or nature empty → not excluded on that criterion.
const ELIGIBILITY_SQL = `
  UPDATE terrains t SET visible = COALESCE((
      SELECT r.enabled
         AND (NOT r.require_acc_libre OR COALESCE(t.acc_libre, false))
         AND (NOT r.exclude_scolaire  OR NOT COALESCE(t.scolaire, false))
         AND NOT COALESCE(t.hors_service, false)
         AND NOT COALESCE('Etablissement pénitentiaire' = ANY(t.inst_particularites), false)
         AND NOT COALESCE(t.gest_type = ANY(r.exclude_gest_types), false)
         AND NOT COALESCE(t.nature    = ANY(r.exclude_natures), false)
      FROM terrain_visibility_rules r
      WHERE r.equip_type = t.equip_type
    ), false)
  WHERE t.source_id IS NOT NULL`;

function distanceM(a, b) {
  const midLat = (a.lat + b.lat) / 2 * Math.PI / 180;
  const dx = (b.lng - a.lng) * Math.PI / 180 * Math.cos(midLat);
  const dy = (b.lat - a.lat) * Math.PI / 180;
  return 6371000 * Math.hypot(dx, dy);
}

// Step 2. Greedy, in priority order: a terrain joins the site of an already-kept terrain of
// the same installation, else of the nearest kept one within SITE_RADIUS_M; otherwise it
// is kept and starts its own site. Returns Map(id → { siteId, keep }) and site sports.
function groupSites(rows) {
  const CELL = 0.0015; // degrees, > SITE_RADIUS_M in both directions for France and overseas
  const cellKey = (lat, lng) => `${Math.floor(lat / CELL)}:${Math.floor(lng / CELL)}`;
  const keptGrid = new Map();
  const keptByInst = new Map();
  const siteSports = new Map(); // kept id → Set of sports, kept terrain's own sports first
  const assign = new Map();

  const ordered = [...rows].sort((a, b) => a.site_priority - b.site_priority || (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
  for (const t of ordered) {
    let site = t.inst_numero ? keptByInst.get(t.inst_numero) : undefined;
    if (!site && t.lat != null && t.lng != null) {
      let best = SITE_RADIUS_M;
      const cy = Math.floor(t.lat / CELL), cx = Math.floor(t.lng / CELL);
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        for (const k of keptGrid.get(`${cy + dy}:${cx + dx}`) || []) {
          const d = distanceM(t, k);
          if (d < best) { best = d; site = k; }
        }
      }
    }
    if (site) {
      assign.set(t.id, { siteId: site.id, keep: false });
      for (const s of t.sports || []) siteSports.get(site.id).add(s);
      continue;
    }
    assign.set(t.id, { siteId: t.id, keep: true });
    siteSports.set(t.id, new Set(t.sports || []));
    if (t.inst_numero) keptByInst.set(t.inst_numero, t);
    if (t.lat != null && t.lng != null) {
      const k = cellKey(t.lat, t.lng);
      if (!keptGrid.has(k)) keptGrid.set(k, []);
      keptGrid.get(k).push(t);
    }
  }
  return { assign, siteSports };
}

// Recomputes visible, site_id and site_sports for every terrain, in one transaction so the
// API never serves the intermediate state (all eligible terrains, duplicates included).
async function refreshTerrainVisibility(pool) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(ELIGIBILITY_SQL);
    // User terrains: their own site, own sports, always visible
    await client.query('UPDATE terrains SET visible = true, site_id = id, site_sports = NULL WHERE source_id IS NULL');
    await client.query(`UPDATE terrains SET site_id = NULL, site_sports = NULL
                        WHERE source_id IS NOT NULL AND NOT visible AND (site_id IS NOT NULL OR site_sports IS NOT NULL)`);

    const { rows } = await client.query(`
      SELECT t.id::text AS id, t.lat, t.lng, t.inst_numero, t.sports, r.site_priority
      FROM terrains t JOIN terrain_visibility_rules r ON r.equip_type = t.equip_type
      WHERE t.source_id IS NOT NULL AND t.visible`);
    const { assign, siteSports } = groupSites(rows);

    const ids = [], keep = [], siteIds = [], sports = [];
    for (const [id, a] of assign) {
      ids.push(id); keep.push(a.keep); siteIds.push(a.siteId);
      // site_sports only on the kept point (its own sports first, then the site's others)
      sports.push(a.keep ? [...siteSports.get(id)] : null);
    }
    for (let i = 0; i < ids.length; i += 5000) {
      await client.query(`
        UPDATE terrains t SET visible = s.keep, site_id = s.site_id, site_sports = s.sports
        FROM (SELECT unnest($1::bigint[]) AS id, unnest($2::bool[]) AS keep, unnest($3::bigint[]) AS site_id,
                     unnest($4::text[])::text[] AS sports) s
        WHERE t.id = s.id`,
        [ids.slice(i, i + 5000), keep.slice(i, i + 5000), siteIds.slice(i, i + 5000),
         sports.slice(i, i + 5000).map(a => (a ? toPgArray(a) : null))]);
    }
    await client.query('COMMIT');
    return { eligible: rows.length, kept: keep.filter(Boolean).length };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// Arrays inside an unnest() text[] column must travel as Postgres array literals
const toPgArray = list => '{' + list.map(s => '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"').join(',') + '}';

module.exports = { migrateTerrainVisibility, refreshTerrainVisibility, toPgArray, SITE_RADIUS_M };
