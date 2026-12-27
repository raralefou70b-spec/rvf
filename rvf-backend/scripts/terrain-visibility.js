// Terrain visibility: masks RES terrains the app shouldn't show, without deleting them.
//
//   node scripts/terrain-visibility.js migrate    add columns, rules table, index (idempotent; init() does it too)
//   node scripts/terrain-visibility.js backfill   copy RES access attributes onto existing terrains, by source_id
//   node scripts/terrain-visibility.js refresh    recompute visible / site_id / site_sports (rules + one point per site)
//   node scripts/terrain-visibility.js all        the three, in order
//
// Widening the filter later = insert/enable a row in terrain_visibility_rules, then `refresh`.
// No reimport. User-added terrains (source_id IS NULL) are never touched and stay visible.
// The RES import (import-equipements-sportifs.js) fills the same attributes for the rows it
// writes and runs the refresh itself; `backfill` is for rows imported before that.
require('dotenv').config();
const readline = require('readline');
const { Readable } = require('stream');
const { pool } = require('../db');
const { migrateTerrainVisibility, refreshTerrainVisibility, toPgArray } = require('../visibility');

const EXPORT_URL = 'https://equipements.sports.gouv.fr/api/explore/v2.1/catalog/datasets/data-es/exports/jsonl'
  + '?select=equip_numero,inst_numero,equip_type_name,equip_acc_libre,inst_hs_bool,inst_uai,inst_part_type_filter,'
  + 'equip_utilisateur_filter,equip_gest_type,equip_nature';
const BATCH = 2000;

const asList = v => (Array.isArray(v) ? v : v == null ? [] : [v]);

// The RES access attributes stored on terrains, from one data-es record. Array columns are
// returned as JS arrays (node-pg serialises them).
function resAttributes(e) {
  const parts = asList(e.inst_part_type_filter);
  return {
    equip_type: e.equip_type_name ?? null,
    inst_numero: e.inst_numero ?? null,
    acc_libre: e.equip_acc_libre == null ? null : String(e.equip_acc_libre) === 'true',
    scolaire: e.inst_uai != null || parts.includes('Etablissement scolaire'),
    hors_service: e.inst_hs_bool == null ? null : e.inst_hs_bool === 'Oui',
    inst_particularites: parts,
    usagers: asList(e.equip_utilisateur_filter),
    gest_type: e.equip_gest_type ?? null,
    nature: e.equip_nature ?? null,
  };
}
const ATTRIBUTE_COLS = Object.keys(resAttributes({}));

async function migrate() {
  await migrateTerrainVisibility(pool);
  console.log('migrate: colonnes, table de règles et index en place');
}

async function backfill() {
  const { rows } = await pool.query('SELECT source_id FROM terrains WHERE source_id IS NOT NULL');
  const wanted = new Set(rows.map(r => r.source_id));
  console.log(`backfill: ${wanted.size} terrains RES en base, lecture de l'export…`);

  const res = await fetch(EXPORT_URL);
  if (!res.ok) throw new Error(`export HTTP ${res.status}`);
  const rl = readline.createInterface({ input: Readable.fromWeb(res.body), crlfDelay: Infinity });

  let batch = [], read = 0, matched = 0, updated = 0;
  const flush = async () => {
    if (!batch.length) return;
    const col = k => batch.map(b => b[k]);
    const r = await pool.query(`
      UPDATE terrains t SET
        equip_type = s.equip_type, inst_numero = s.inst_numero, acc_libre = s.acc_libre, scolaire = s.scolaire,
        hors_service = s.hors_service, inst_particularites = s.inst_particularites::text[],
        usagers = s.usagers::text[], gest_type = s.gest_type, nature = s.nature
      FROM unnest($1::text[], $2::text[], $3::bool[], $4::bool[], $5::bool[], $6::text[], $7::text[], $8::text[], $9::text[], $10::text[])
        AS s(source_id, equip_type, acc_libre, scolaire, hors_service, inst_particularites, usagers, gest_type, nature, inst_numero)
      WHERE t.source_id = s.source_id`,
      [col('source_id'), col('equip_type'), col('acc_libre'), col('scolaire'), col('hors_service'),
       col('inst_particularites').map(toPgArray), col('usagers').map(toPgArray), col('gest_type'), col('nature'), col('inst_numero')]);
    updated += r.rowCount;
    batch = [];
  };

  for await (const line of rl) {
    if (!line.trim()) continue;
    read++;
    const e = JSON.parse(line);
    const sourceId = `gouv:${e.equip_numero}`;
    if (!wanted.has(sourceId)) continue;
    matched++;
    batch.push({ source_id: sourceId, ...resAttributes(e) });
    if (batch.length >= BATCH) await flush();
  }
  await flush();
  console.log(`backfill: ${read} fiches lues, ${matched} présentes en base, ${updated} lignes mises à jour, `
    + `${wanted.size - matched} terrains RES absents de la source (attributs laissés vides)`);
}

async function refresh() {
  const r = await refreshTerrainVisibility(pool);
  const { rows: [c] } = await pool.query('SELECT count(*) FILTER (WHERE visible)::int AS visible, count(*)::int AS total FROM terrains');
  console.log(`refresh: ${r.eligible} terrains RES éligibles, regroupés en ${r.kept} sites — ${c.visible} visibles sur ${c.total} (terrains utilisateurs compris)`);
}

module.exports = { resAttributes, ATTRIBUTE_COLS };

if (require.main === module) {
  (async () => {
    const cmd = process.argv[2];
    const steps = { migrate: [migrate], backfill: [backfill], refresh: [refresh], all: [migrate, backfill, refresh] }[cmd];
    if (!steps) { console.error('usage: node scripts/terrain-visibility.js migrate|backfill|refresh|all'); process.exit(1); }
    try {
      for (const s of steps) await s();
    } catch (err) {
      console.error(err);
      process.exitCode = 1;
    } finally {
      await pool.end();
    }
  })();
}
