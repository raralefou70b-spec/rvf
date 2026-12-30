// Prepares the App Review demo account (demo@rvf.app) so a reviewer sees a team, messages and friends.
// Run it before each submission: every run puts the demo account and its two extra accounts back in
// the exact same state, whatever happened in between (a previous review, a test, a real user).
//
//   node scripts/seed-review-account.js '<demo password>'
//
// The password (12 characters min) is set on demo@rvf.app and is never stored in the repo:
// give it to Apple in the App Review notes only.
// Two extra accounts (Lucas, Inès) are created with random passwords nobody knows.
//
// Reset rules: everything involving these three accounts that is not the script's own content is
// deleted (other teams and memberships, team members, team messages, friendships and requests,
// private messages, blocks, reports by or about them, terrains added by the demo account), then
// the script's content is written again: team chat and private messages are rewritten from
// scratch, and Inès's message stays unread so the reviewer sees a badge.
// The demo account's terms acceptance is left untouched, so a reviewer logging in for the first
// time goes through the terms screen.
require('dotenv').config();
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { pool, generateUniqueReferralCode } = require('../db');
const { TERMS_VERSION } = require('../moderation');

const DEMO_EMAIL = 'demo@rvf.app';
const TEAM_NAME  = 'RVF Démo Foot';
const EXTRAS = [
  { key: 'lucas', name: 'Lucas', email: 'lucas.demo@rvf.app', bio: 'Foot le week-end, toujours partant pour un five.' },
  { key: 'ines',  name: 'Inès',  email: 'ines.demo@rvf.app',  bio: 'Milieu de terrain, dispo le mercredi soir.' },
];
const NAMES = { demo: 'Démo RVF', lucas: 'Lucas', ines: 'Inès' };
const TEAM_MESSAGES = [
  ['lucas', 'Salut tout le monde ! Match samedi 10 h au city-stade ?'],
  ['ines',  'Ok pour moi, je ramène le ballon.'],
  ['demo',  'Parfait, rendez-vous samedi !'],
];
// [from, content, read]: the last message from Inès stays unread
const DIRECT_MESSAGES = {
  lucas: [['lucas', 'Tu viens samedi ?', true], ['demo', 'Oui, je serai là à 10 h.', true]],
  ines:  [['ines', 'Bienvenue dans l’équipe !', false]],
};

const cid = (a, b) => [String(a), String(b)].sort().join('::');

async function main() {
  const password = process.argv[2] || process.env.DEMO_PASSWORD;
  if (!password || password.length < 12) {
    console.error("Usage : node scripts/seed-review-account.js '<mot de passe de 12 caractères min>'");
    process.exit(1);
  }
  const client = await pool.connect();
  const q = (sql, params) => client.query(sql, params);
  const removed = {};
  const count = (label, r) => { removed[label] = (removed[label] || 0) + r.rowCount; };
  try {
    await q('BEGIN');
    const ids = {};

    // demo account: new password, clean public profile
    const hash = await bcrypt.hash(password, 10);
    let { rows: [demo] } = await q('SELECT id FROM users WHERE LOWER(email) = $1', [DEMO_EMAIL]);
    if (!demo) {
      const code = await generateUniqueReferralCode(client, 'Demo');
      ({ rows: [demo] } = await q(
        `INSERT INTO users (name, email, password_hash, city, sport, level, referral_code)
         VALUES ($1, $2, $3, 'Paris', 'football', 'Amateur', $4) RETURNING id`, [NAMES.demo, DEMO_EMAIL, hash, code]));
    }
    await q(
      `UPDATE users SET password_hash = $1, name = $2, city = 'Paris', sport = 'football', level = 'Amateur',
         bio = 'Compte de démonstration RVF.', avatar = NULL, blocked = false WHERE id = $3`, [hash, NAMES.demo, demo.id]);
    ids.demo = demo.id;

    // extra accounts
    for (const x of EXTRAS) {
      let { rows: [u] } = await q('SELECT id FROM users WHERE LOWER(email) = $1', [x.email]);
      if (!u) {
        const code = await generateUniqueReferralCode(client, x.name);
        const h = await bcrypt.hash(crypto.randomBytes(24).toString('base64url'), 10);
        ({ rows: [u] } = await q(
          `INSERT INTO users (name, email, password_hash, city, sport, level, bio, referral_code, terms_accepted_at, terms_version)
           VALUES ($1, $2, $3, 'Paris', 'football', 'Amateur', $4, $5, NOW(), $6) RETURNING id`,
          [x.name, x.email, h, x.bio, code, TERMS_VERSION]));
      }
      await q(`UPDATE users SET name = $1, bio = $2, city = 'Paris', avatar = NULL, blocked = false WHERE id = $3`,
        [x.name, x.bio, u.id]);
      ids[x.key] = u.id;
    }
    const all = [ids.demo, ids.lucas, ids.ines];

    // the demo team: keep the oldest one owned by the demo account, or create it
    let { rows: [team] } = await q(
      'SELECT id FROM teams WHERE name = $1 AND owner_id = $2 ORDER BY id LIMIT 1', [TEAM_NAME, ids.demo]);
    if (!team) {
      ({ rows: [team] } = await q(
        `INSERT INTO teams (name, sport, city, level, avatar, owner_id, open, is_demo)
         VALUES ($1, 'football', 'Paris', 'Amateur', '⚽', $2, true, false) RETURNING id`, [TEAM_NAME, ids.demo]));
    }
    await q(`UPDATE teams SET sport = 'football', city = 'Paris', level = 'Amateur', avatar = '⚽', open = true, is_demo = false
             WHERE id = $1`, [team.id]);

    // ---- reset: delete everything around the three accounts that is not the script's content
    // reports by or about them (their content is about to be rewritten)
    count('signalements', await q(
      'DELETE FROM content_reports WHERE reporter_id = ANY($1) OR reported_user_id = ANY($1)', [all]));
    // terrains added by the demo account during a review, and reports on them
    const { rows: terr } = await q('DELETE FROM terrains WHERE added_by_user_id = $1 RETURNING id', [ids.demo]);
    removed.terrains = terr.length;
    if (terr.length) await q(`DELETE FROM content_reports WHERE target_type = 'terrain' AND target_id = ANY($1)`,
      [terr.map(t => String(t.id))]);
    // other teams owned by them (members and messages cascade)
    count('autres équipes', await q('DELETE FROM teams WHERE owner_id = ANY($1) AND id <> $2', [all, team.id]));
    // memberships in other teams, and anyone else in the demo team
    count('autres appartenances', await q('DELETE FROM team_members WHERE user_id = ANY($1) AND team_id <> $2', [all, team.id]));
    count('membres étrangers', await q('DELETE FROM team_members WHERE team_id = $1 AND NOT (user_id = ANY($2))', [team.id, all]));
    // their messages in other teams; the demo team chat is rewritten below
    count('messages dans d\'autres équipes', await q(
      'DELETE FROM team_messages WHERE user_id = ANY($1) AND team_id <> $2', [all, team.id]));
    count('messages d\'équipe étrangers', await q(
      'DELETE FROM team_messages WHERE team_id = $1 AND NOT (user_id = ANY($2))', [team.id, all]));
    await q('DELETE FROM team_messages WHERE team_id = $1', [team.id]);
    // friendships and requests, blocks, private messages: the script's own ones are rewritten below,
    // only foreign ones are counted
    const ownCids = [cid(ids.demo, ids.lucas), cid(ids.demo, ids.ines)];
    count('amitiés et demandes', await q(
      `DELETE FROM friendships WHERE (user_id = ANY($1) OR friend_id = ANY($1))
         AND NOT (status = 'accepted' AND LEAST(user_id, friend_id) = ANY($2) AND GREATEST(user_id, friend_id) = ANY($2)
                  AND $3 IN (user_id, friend_id) AND user_id <> friend_id)`, [all, all, ids.demo]));
    await q('DELETE FROM friendships WHERE user_id = ANY($1) OR friend_id = ANY($1)', [all]);
    count('blocages', await q('DELETE FROM blocks WHERE blocker_id = ANY($1) OR blocked_id = ANY($1)', [all]));
    count('messages privés étrangers', await q(
      'DELETE FROM direct_messages WHERE (from_user = ANY($1) OR to_user = ANY($1)) AND NOT (cid = ANY($2))', [all, ownCids]));
    await q('DELETE FROM direct_messages WHERE cid = ANY($1)', [ownCids]);

    // ---- the script's content
    for (const [key, role] of [['demo', 'captain'], ['lucas', 'member'], ['ines', 'member']]) {
      await q(
        `INSERT INTO team_members (team_id, user_id, role, status) VALUES ($1, $2, $3, 'approved')
         ON CONFLICT (team_id, user_id) DO UPDATE SET role = EXCLUDED.role, status = 'approved'`,
        [team.id, ids[key], role]);
    }
    for (const [i, [key, content]] of TEAM_MESSAGES.entries()) {
      await q(
        `INSERT INTO team_messages (team_id, user_id, user_name, content, created_at)
         VALUES ($1, $2, $3, $4, NOW() - make_interval(mins => $5))`,
        [team.id, ids[key], NAMES[key], content, (TEAM_MESSAGES.length - i) * 7]);
    }
    for (const key of ['lucas', 'ines']) {
      const other = ids[key];
      await q(`INSERT INTO friendships (user_id, friend_id, status) VALUES ($1, $2, 'accepted')`, [other, ids.demo]);
      const list = DIRECT_MESSAGES[key];
      for (const [i, [from, content, read]] of list.entries()) {
        const fromId = ids[from], toId = from === 'demo' ? other : ids.demo;
        await q(
          `INSERT INTO direct_messages (cid, from_user, to_user, content, read, created_at)
           VALUES ($1, $2, $3, $4, $5, NOW() - make_interval(mins => $6))`,
          [cid(ids.demo, other), fromId, toId, content, read, (list.length - i) * 5]);
      }
    }

    await q('COMMIT');
    const gone = Object.entries(removed).filter(([, n]) => n).map(([k, n]) => `${k} ${n}`).join(', ');
    console.log(`[review] compte démo prêt : ${DEMO_EMAIL} (id ${ids.demo}), équipe « ${TEAM_NAME} » (id ${team.id}),`
      + ` amis Lucas (id ${ids.lucas}) et Inès (id ${ids.ines}).`);
    console.log(`[review] contenu étranger supprimé : ${gone || 'aucun'}.`);
  } catch (e) {
    await q('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

main().catch(e => { console.error('[review] échec :', e.message); process.exitCode = 1; }).finally(() => pool.end());
