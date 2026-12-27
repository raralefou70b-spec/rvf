// One-off import: equipements.sports.gouv.fr (RES, dataset "data-es") -> terrains
//
// Usage:
//   node scripts/import-equipements-sportifs.js [options]
//
//   --force            backfill existing rows too (ON CONFLICT DO UPDATE instead of DO
//                       NOTHING) — always leaves `phone` alone, so a number a user added
//                       via PUT /:id/phone is never overwritten by a re-import.
//   --reset-progress   forget which departments were already completed and start over
//   --dep=XX           restrict to one INSEE department code (01, 2A, 971…; "1" is padded
//                       to "01"), or --dep=none for equipment with no department, bypassing
//                       the department loop and progress file entirely (fast way to smoke-test)
//   --limit=N           (only with --dep) stop after N records read from the API
//   --dry-run           parse and count, but issue no INSERT and touch no local state
//                       (the final reconciliation still reads the table, read-only)
//
// Scope: equipment types that are a sport by themselves (TYPE_SPORTS), plus gymnasiums
// and "Terrain mixte" only when aps_name lists at least one SPORT_MAP activity. Pools and
// every other type are left out. Sports come from aps_name, or from the type when aps_name
// names none of SPORT_MAP's activities (e.g. a city-stade tagged only "Handball").
//
// Visibility: what is imported is not what the app shows. Each row also gets the RES access
// attributes (equip_type, inst_numero, acc_libre, scolaire…); new rows go in with visible =
// false and the run ends with refreshTerrainVisibility() (visibility.js): rules, then one
// point per site.
// Without --force, rows already in base keep their attributes — refresh them with
// `node scripts/terrain-visibility.js backfill`.
//
// Idempotent: the live Supabase `terrains` table has no natural key for the source's
// stable "equip_numero" (its `id` is an auto-generated bigint, unlike the VARCHAR(50)
// PK db.js declares for a fresh DB — the two have drifted). This script adds a nullable
// `source_id` column + a partial unique index the first time it runs, then upserts via
// ON CONFLICT (source_id) — DO NOTHING by default, DO UPDATE (minus `phone`) with
// --force — so re-running is safe for equipment already imported.
//
// Resilience: without --dep, the ~137k matching records are fetched one INSEE
// department at a time (the source's `exports/jsonl` endpoint has no offset/limit cap
// issue when used unfiltered, but a single 200MB stream has no resume point — sharding
// by department bounds how much a network drop can cost). Each department is retried
// up to 3 times with backoff; a department that still fails is skipped (not silently
// lost — it's simply absent from the progress file) and the run continues. Completed
// departments are recorded in .import-progress.json next to this script, so re-running
// the same command later only (re)processes what isn't done yet.
//
// Reconciliation: after the import, every department is re-read from the API (ids and
// coordinates only) and compared with how many of THOSE source_ids are in the table, so
// rows already in base but outside the current filter can't skew the count.
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { Readable } = require('stream');
const { pool } = require('../db');
const { migrateTerrainVisibility, refreshTerrainVisibility } = require('../visibility');
const { resAttributes, ATTRIBUTE_COLS } = require('./terrain-visibility');

// The RES moved off data.sports.gouv.fr (dataset "equipements-sportifs" now 404s)
const DATASET_URL = 'https://equipements.sports.gouv.fr/api/explore/v2.1/catalog/datasets/data-es/exports/jsonl';
const RECORDS_URL = 'https://equipements.sports.gouv.fr/api/explore/v2.1/catalog/datasets/data-es/records';
const PROGRESS_FILE = path.join(__dirname, '.import-progress.json');
const BATCH_SIZE = 500;
const RETRY_ATTEMPTS = 3;
const DEPT_TIMEOUT_MS = 5 * 60 * 1000;

// aps_name (source facet label) -> this app's SPORTS[].id (App.js). In data-es, aps_name
// is a list split on commas, so "Badminton, Jeu de volant" arrives as "Badminton".
const SPORT_MAP = {
  'Football / Football en salle (Futsal)': 'football',
  'Basket-Ball': 'basketball',
  'Tennis': 'tennis',
  'Rugby à 15 / Rugby à 7': 'rugby',
  'Rugby à 13 / Rugby à 7': 'rugby',
  'Padel': 'padel',
  'Badminton': 'badminton',
  'Tennis de table': 'pingpong',
  'Volley-ball / Volley-ball de plage (beach-volley) / Green-Volley': 'volleyball',
};

// equip_type_name -> SPORTS[].id for types imported on their own, whatever aps_name says.
// The app has no "multisport" sport, so a city-stade falls back to its usual foot + basket.
const TYPE_SPORTS = {
  'Terrain de football': ['football'],
  'Terrain de foot 5x5': ['football'],
  'Terrain de soccer': ['football'],
  'Terrain de futsal extérieur': ['football'],
  'Multisports/City-stades': ['football', 'basketball'],
  'Court de tennis': ['tennis'],
  'Terrain de basket-ball': ['basketball'],
  'Terrain de basket-ball 3x3': ['basketball'],
  'Salle de basket': ['basketball'],
  'Terrain de rugby': ['rugby'],
  'Terrain de rugby à XIII': ['rugby'],
  'Mini terrain de rugby à 5': ['rugby'],
  'Piste de padel': ['padel'],
  'Salle ou terrain de badminton': ['badminton'],
  'Terrain de AirBadminton': ['badminton'],
  'Salle de tennis de table': ['pingpong'],
  'Terrain de volley-ball': ['volleyball'],
  'Salle de volley-ball': ['volleyball'],
  'Terrain de beach-volley': ['volleyball'],
  'Salle de beach-volley': ['volleyball'],
};

// Types imported only when aps_name lists at least one SPORT_MAP activity — "Terrain
// mixte" is mostly foot/rugby stadiums, gymnasiums host badminton, ping-pong, volley…
const ACTIVITY_GATED_TYPES = ['Salle multisports (gymnase)', 'Terrain mixte'];

const NO_DEP_KEY = '__sans_departement__';

const args = process.argv.slice(2);
// Departments are keyed on dep_code_filled ("01"…"09", "2A", "2B", "971"…), always a
// string. dep_code drops the leading zero ("1"), so it's not used. A manually-typed
// --dep=1 is padded to "01"; --dep=none selects equipment with no department.
const rawDep = (args.find(a => a.startsWith('--dep=')) || '').split('=')[1] || null;
const depMode = rawDep !== null;
const dep = rawDep === 'none' ? null : rawDep && /^\d$/.test(rawDep) ? `0${rawDep}` : rawDep;
const limit = parseInt((args.find(a => a.startsWith('--limit=')) || '').split('=')[1], 10) || null;
const dryRun = args.includes('--dry-run');
const force = args.includes('--force');
const resetProgress = args.includes('--reset-progress');

const quote = s => `"${s.replace(/"/g, '\\"')}"`;
const anyOf = (field, values) => values.map(v => `${field}=${quote(v)}`).join(' or ');

function scopeWhereClause() {
  const directTypes = anyOf('equip_type_name', Object.keys(TYPE_SPORTS));
  const gatedTypes = anyOf('equip_type_name', ACTIVITY_GATED_TYPES);
  const activities = anyOf('aps_name', Object.keys(SPORT_MAP));
  return `(${directTypes}) or ((${gatedTypes}) and (${activities}))`;
}

// depCode: a real INSEE code, or null for the bucket of equipment with no department set
function buildWhereClause(depCode) {
  let where = `(${scopeWhereClause()})`;
  if (depCode === undefined) return where; // no department filter at all (only used by --dep-less discovery base)
  where += depCode === null ? ' and dep_code_filled is null' : ` and dep_code_filled="${String(depCode).replace(/"/g, '')}"`;
  return where;
}

// The source sometimes gives a bare domain ("example.com") or a malformed scheme
// ("https:/example.com", single slash) — strip whatever scheme prefix is there and
// rebuild a clean https:// URL so it's directly usable as a clickable link.
function normalizeUrl(raw) {
  if (!raw) return null;
  const stripped = raw.trim().replace(/^https?:\/*/i, '');
  return stripped ? `https://${stripped}` : null;
}

function hasCoordinates(r) {
  return Number.isFinite(Number(r.equip_coordonnees?.lat)) && Number.isFinite(Number(r.equip_coordonnees?.lon));
}

const NO_COORDS = Symbol('no-coords');

// Returns the row, NO_COORDS (counted and reported apart), or null for anything else unusable
function mapRecord(r) {
  if (!r.equip_numero) return null;

  let sports = [...new Set((r.aps_name || []).map(a => SPORT_MAP[a]).filter(Boolean))];
  if (sports.length === 0) sports = TYPE_SPORTS[r.equip_type_name] || [];
  if (sports.length === 0) return null;

  if (!hasCoordinates(r)) return NO_COORDS;
  const lat = Number(r.equip_coordonnees.lat);
  const lng = Number(r.equip_coordonnees.lon);

  const name = (r.equip_nom || r.inst_nom || 'Équipement sportif').slice(0, 200);
  const city = (r.new_name || '').slice(0, 100);
  const surface = (r.equip_sol || 'Non renseigné').slice(0, 50);
  const lights = r.equip_eclair === 'true';
  const ownerName = r.equip_prop_nom?.trim() || null;
  const website = normalizeUrl(r.equip_url);
  const address = (r.inst_adresse || '').trim().slice(0, 200) || null;
  const postalCode = (r.inst_cp || '').trim().slice(0, 10) || null;
  const attrs = resAttributes(r);

  return [
    name,
    sports[0],                    // sport — legacy single-sport column, mirrors routes/terrains.js
    sports,                       // sports — text[]
    city,
    'France',                     // country
    surface,
    'Gratuit',                    // price — no pricing field in this dataset, leave the app default
    lights,
    null,                         // phone — not present in this dataset, left for the app's own PUT /:id/phone
    lat,
    lng,
    'data.sports.gouv.fr',        // added_by — shown as attribution in the app
    ownerName,
    website,
    address,
    postalCode,
    `gouv:${r.equip_numero}`,     // source_id — idempotency key for this import
    false,                        // visible — hidden until the refresh at the end of the run applies the rules
    ...ATTRIBUTE_COLS.map(c => attrs[c]), // RES access attributes the visibility rules read
  ];
}

const COLS = ['name','sport','sports','city','country','surface','price','lights','phone','lat','lng','added_by','owner_name','website','address','postal_code','source_id','visible', ...ATTRIBUTE_COLS];
// never clobber a user-completed phone number; visible is left to the rules refresh
const UPDATABLE_COLS = COLS.filter(c => c !== 'phone' && c !== 'source_id' && c !== 'visible');

const MIGRATION_SQL = `
  ALTER TABLE terrains ADD COLUMN IF NOT EXISTS source_id TEXT;
  CREATE UNIQUE INDEX IF NOT EXISTS terrains_source_id_idx ON terrains (source_id) WHERE source_id IS NOT NULL;
  ALTER TABLE terrains ADD COLUMN IF NOT EXISTS owner_name TEXT;
  ALTER TABLE terrains ADD COLUMN IF NOT EXISTS website TEXT;
  ALTER TABLE terrains ADD COLUMN IF NOT EXISTS address TEXT;
  ALTER TABLE terrains ADD COLUMN IF NOT EXISTS postal_code TEXT;
`;

function buildInsertSQL(rows) {
  const values = [];
  const placeholders = rows.map((row, i) => {
    const base = i * COLS.length;
    values.push(...row);
    return `(${COLS.map((_, j) => `$${base + j + 1}`).join(',')})`;
  }).join(',');

  if (!force) {
    return {
      text: `INSERT INTO terrains (${COLS.join(',')}) VALUES ${placeholders} ON CONFLICT (source_id) WHERE source_id IS NOT NULL DO NOTHING`,
      values,
    };
  }

  const setClause = UPDATABLE_COLS.map(c => `${c} = EXCLUDED.${c}`).join(', ');
  return {
    text: `INSERT INTO terrains (${COLS.join(',')}) VALUES ${placeholders}
           ON CONFLICT (source_id) WHERE source_id IS NOT NULL
           DO UPDATE SET ${setClause}
           RETURNING (xmax = 0) AS inserted`,
    values,
  };
}

function loadProgress() {
  try { return JSON.parse(fs.readFileSync(PROGRESS_FILE, 'utf8')); } catch { return { normal: [], force: [] }; }
}
function saveProgress(progress) {
  fs.writeFileSync(PROGRESS_FILE, JSON.stringify(progress, null, 2));
}

async function withRetry(label, fn, attempts = RETRY_ATTEMPTS) {
  let lastErr;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      console.warn(`[import] ${label} — tentative ${i}/${attempts} échouée: ${err.message}`);
      if (i < attempts) await new Promise(r => setTimeout(r, 1000 * i * i)); // 1s, 4s, ...
    }
  }
  throw lastErr;
}

// Discovers every dep_code_filled present in the filtered dataset (paginated group_by; the
// API caps each page at 100 groups, and there are 108+, so this must page through).
async function discoverDepartments() {
  const where = buildWhereClause(undefined);
  const groups = [];
  let offset = 0;
  for (;;) {
    const url = `${RECORDS_URL}?where=${encodeURIComponent(where)}&select=${encodeURIComponent('dep_code_filled,count(*) as n')}&group_by=dep_code_filled&order_by=dep_code_filled&limit=100&offset=${offset}`;
    const data = await withRetry(`découverte départements (offset=${offset})`, async () => {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    });
    groups.push(...data.results);
    if (data.results.length < 100) break;
    offset += 100;
  }
  return groups.map(g => ({ code: g.dep_code_filled, count: g.n }));
}

const depKey = depCode => (depCode === null ? NO_DEP_KEY : depCode);

// Streams and upserts one department (or the null-department bucket). Returns stats.
async function importDepartment(depCode) {
  const url = `${DATASET_URL}?where=${encodeURIComponent(buildWhereClause(depCode))}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(DEPT_TIMEOUT_MS) });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);

  const rl = readline.createInterface({ input: Readable.fromWeb(res.body), crlfDelay: Infinity });
  const stats = { fetched: 0, parseErrors: 0, skipped: 0, noCoords: 0, inserted: 0, updated: 0, duplicates: 0 };
  let batch = [];

  const flush = async () => {
    if (batch.length === 0) return;
    if (!dryRun) {
      const { text, values } = buildInsertSQL(batch);
      const result = await pool.query(text, values);
      if (force) {
        const ins = result.rows.filter(r => r.inserted).length;
        stats.inserted += ins;
        stats.updated += result.rows.length - ins;
      } else {
        stats.inserted += result.rowCount;
        stats.duplicates += batch.length - result.rowCount;
      }
    }
    batch = [];
  };

  for await (const line of rl) {
    if (!line.trim()) continue;
    stats.fetched++;

    let record;
    try { record = JSON.parse(line); } catch { stats.parseErrors++; continue; }

    const row = mapRecord(record);
    if (row === NO_COORDS) {
      stats.noCoords++;
      // Equipment with neither department nor coordinates can't be placed anywhere — log it
      // so it can be fixed at the source instead of silently vanishing
      if (depCode === null) {
        console.log(`[import]   sans département ni GPS, non importé : ${record.equip_numero} — ${record.equip_nom || record.inst_nom || '?'} — ${record.equip_type_name} — ${record.new_name || '?'} ${record.inst_cp || ''}`.trimEnd());
      }
      continue;
    }
    if (!row) { stats.skipped++; continue; }

    batch.push(row);
    if (batch.length >= BATCH_SIZE) await flush();

    if (limit && stats.fetched >= limit) break;
  }
  await flush();
  return stats;
}

function addStats(totals, s) {
  for (const k of Object.keys(s)) totals[k] += s[k];
}

// Re-reads one department's ids + coordinates from the API and counts how many of those
// exact source_ids are in the table. Rows in base that the filter no longer returns are
// never looked at, so they can't inflate or mask the gap.
async function reconcileDepartment(depCode) {
  const url = `${DATASET_URL}?where=${encodeURIComponent(buildWhereClause(depCode))}&select=${encodeURIComponent('equip_numero,equip_coordonnees')}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(DEPT_TIMEOUT_MS) });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);

  const rl = readline.createInterface({ input: Readable.fromWeb(res.body), crlfDelay: Infinity });
  const r = { apiCount: 0, noCoords: 0, noId: 0, expected: 0, inDb: 0 };
  const ids = [];
  for await (const line of rl) {
    if (!line.trim()) continue;
    const rec = JSON.parse(line);
    r.apiCount++;
    if (!rec.equip_numero) r.noId++;
    else if (!hasCoordinates(rec)) r.noCoords++;
    else ids.push(`gouv:${rec.equip_numero}`);
  }
  r.expected = ids.length;
  const { rows: [{ n }] } = await pool.query('SELECT count(*)::int AS n FROM terrains WHERE source_id = ANY($1)', [ids]);
  r.inDb = n;
  return r;
}

// fetchedByKey: records streamed by the import THIS run, to flag a truncated stream
async function reconcile(depCodes, fetchedByKey) {
  console.log(`\n[import] réconciliation par département : source = lignes renvoyées par l'API avec le filtre, attendus = source moins les équipements sans GPS, en base = combien de ces source_id sont dans la table${dryRun ? ' (dry-run : état actuel, avant import)' : ''}`);
  const sum = { apiCount: 0, noCoords: 0, noId: 0, expected: 0, inDb: 0 };
  const gaps = [];
  for (const code of depCodes) {
    const key = depKey(code);
    let r;
    try {
      r = await withRetry(`réconciliation ${key}`, () => reconcileDepartment(code));
    } catch (err) {
      console.log(`  ? ${key}: non vérifié (${err.message})`);
      gaps.push(key);
      continue;
    }
    addStats(sum, r);
    const fetched = fetchedByKey.get(key);
    const truncated = fetched !== undefined && !limit && fetched !== r.apiCount;
    const gap = r.expected - r.inDb;
    if (gap !== 0 || truncated) gaps.push(key);
    const mark = truncated ? '⚠' : gap === 0 ? '✓' : dryRun ? '+' : '⚠';
    console.log(`  ${mark} ${key}: source=${r.apiCount}, sans GPS=${r.noCoords}${r.noId ? `, sans numéro=${r.noId}` : ''}, attendus=${r.expected}, en base=${r.inDb}`
      + (gap ? (dryRun ? `, seraient insérés=${gap}` : `, manquants=${gap}`) : '')
      + (truncated ? `  (flux d'import tronqué : ${fetched} lus sur ${r.apiCount})` : ''));
  }

  console.log(`\n[import] total réconciliation : source=${sum.apiCount}, attendus=${sum.expected}, en base=${sum.inDb}, ${dryRun ? 'seraient insérés' : 'manquants'}=${sum.expected - sum.inDb}`);
  console.log(`[import] équipements écartés faute de coordonnées GPS : ${sum.noCoords}${sum.noId ? ` (+ ${sum.noId} sans numéro d'équipement)` : ''}`);
  if (!dryRun && gaps.length) console.log(`[import] départements avec écart à examiner : ${gaps.join(', ')}`);
  else if (!dryRun) console.log('[import] aucun écart : chaque équipement attendu est en base.');
}

async function runSingleDepartment() {
  const key = depKey(dep);
  console.log(`[import] département unique ${key}${limit ? ` (max ${limit} lus)` : ''}`);
  const stats = await importDepartment(dep);
  await reconcile([dep], new Map([[key, stats.fetched]]));
  return stats;
}

async function runAllDepartments() {
  const progress = resetProgress ? { normal: [], force: [] } : loadProgress();
  const bucket = force ? 'force' : 'normal';
  const done = new Set(progress[bucket] || []);

  const depts = await discoverDepartments();
  console.log(`[import] ${depts.length} groupes département détectés`);

  const totals = { fetched: 0, parseErrors: 0, skipped: 0, noCoords: 0, inserted: 0, updated: 0, duplicates: 0 };
  const failed = [];
  const fetchedByKey = new Map();

  for (const { code, count } of depts) {
    const key = depKey(code);
    if (done.has(key)) { console.log(`[import] ${key} déjà traité, ignoré`); continue; }

    console.log(`[import] ${key} (${count} équipements dans la source)…`);
    try {
      const stats = await withRetry(`département ${key}`, () => importDepartment(code));
      addStats(totals, stats);
      console.log(`[import]   → ${stats.inserted} insérés, ${stats.updated} mis à jour, ${stats.duplicates} déjà à jour, ${stats.noCoords} sans GPS, ${stats.skipped} ignorés`);
      fetchedByKey.set(key, stats.fetched);

      if (!dryRun) {
        done.add(key);
        progress[bucket] = [...done];
        saveProgress(progress);
      }
    } catch (err) {
      console.error(`[import]   ✗ ${key} abandonné après ${RETRY_ATTEMPTS} tentatives: ${err.message}`);
      failed.push(key);
    }
  }

  if (failed.length) {
    console.log(`[import] ${failed.length} groupe(s) en échec, relancez la même commande pour reprendre uniquement ceux-ci: ${failed.join(', ')}`);
  }

  // Every department, including those completed by earlier runs
  await reconcile(depts.map(d => d.code), fetchedByKey);

  return totals;
}

async function main() {
  if (force) console.log('[import] mode --force: les lignes déjà importées seront mises à jour (téléphone préservé)');
  if (dryRun) console.log('[import] dry-run: aucune écriture, ni en base ni dans le fichier de progression');

  if (!dryRun) {
    await pool.query(MIGRATION_SQL);
    await migrateTerrainVisibility(pool);
    console.log('[import] colonnes source_id/owner_name/website/address/postal_code et visibilité prêtes');
  }

  const totals = depMode ? await runSingleDepartment() : await runAllDepartments();

  console.log('\n[import] terminé.');
  console.log(`  lus:              ${totals.fetched}`);
  console.log(`  erreurs de parse: ${totals.parseErrors}`);
  console.log(`  sans GPS:         ${totals.noCoords}`);
  console.log(`  ignorés (sans numéro / sans sport reconnu): ${totals.skipped}`);
  console.log(`  insérés:          ${totals.inserted}`);
  if (force) console.log(`  mis à jour:       ${totals.updated}`);
  else console.log(`  déjà présents:    ${totals.duplicates}`);

  // New rows went in hidden; apply the rules and the one-point-per-site grouping to every row
  if (!dryRun) {
    const r = await refreshTerrainVisibility(pool);
    const { rows: [c] } = await pool.query('SELECT count(*) FILTER (WHERE visible)::int AS visible, count(*)::int AS total FROM terrains');
    console.log(`  visibilité recalculée : ${r.eligible} éligibles en ${r.kept} sites, ${c.visible} terrains visibles sur ${c.total}`);
  }
}

main()
  .catch(err => { console.error('[import] échec:', err); process.exitCode = 1; })
  .finally(() => pool.end());
