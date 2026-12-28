// Prepares the App Review demo account (demo@rvf.app) so a reviewer sees a team, messages and friends.
// Idempotent: run it again before each submission, it only adds what is missing.
//
//   node scripts/seed-review-account.js '<demo password>'
//
// The password (12 characters min) is set on demo@rvf.app and is never stored in the repo:
// give it to Apple in the App Review notes only.
// Two extra accounts (Lucas, Inès) are created with random passwords nobody knows.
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
const TEAM_MESSAGES = [
  ['lucas', 'Salut tout le monde ! Match samedi 10 h au city-stade ?'],
  ['ines',  'Ok pour moi, je ramène le ballon.'],
  ['demo',  'Parfait, rendez-vous samedi !'],
];
const DIRECT_MESSAGES = {
  lucas: [['lucas', 'Tu viens samedi ?'], ['demo', 'Oui, je serai là à 10 h.']],
  ines:  [['ines', 'Bienvenue dans l’équipe !']],
};

const cid = (a, b) => [String(a), String(b)].sort().join('::');

async function main() {
  const password = process.argv[2] || process.env.DEMO_PASSWORD;
  if (!password || password.length < 12) {
    console.error("Usage : node scripts/seed-review-account.js '<mot de passe de 12 caractères min>'");
    process.exit(1);
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const ids = {};

    // demo account: new password, clean public profile
    const hash = await bcrypt.hash(password, 10);
    let { rows: [demo] } = await client.query('SELECT id FROM users WHERE LOWER(email) = $1', [DEMO_EMAIL]);
    if (!demo) {
      const code = await generateUniqueReferralCode(client, 'Demo');
      ({ rows: [demo] } = await client.query(
        `INSERT INTO users (name, email, password_hash, city, sport, level, referral_code)
         VALUES ('Démo RVF', $1, $2, 'Paris', 'football', 'Amateur', $3) RETURNING id`, [DEMO_EMAIL, hash, code]));
    }
    await client.query(
      `UPDATE users SET password_hash = $1, name = 'Démo RVF', city = 'Paris', sport = 'football', level = 'Amateur',
         bio = 'Compte de démonstration RVF.', blocked = false WHERE id = $2`, [hash, demo.id]);
    ids.demo = demo.id;

    // extra accounts
    for (const x of EXTRAS) {
      let { rows: [u] } = await client.query('SELECT id FROM users WHERE LOWER(email) = $1', [x.email]);
      if (!u) {
        const code = await generateUniqueReferralCode(client, x.name);
        const h = await bcrypt.hash(crypto.randomBytes(24).toString('base64url'), 10);
        ({ rows: [u] } = await client.query(
          `INSERT INTO users (name, email, password_hash, city, sport, level, bio, referral_code, terms_accepted_at, terms_version)
           VALUES ($1, $2, $3, 'Paris', 'football', 'Amateur', $4, $5, NOW(), $6) RETURNING id`,
          [x.name, x.email, h, x.bio, code, TERMS_VERSION]));
      }
      await client.query('UPDATE users SET blocked = false WHERE id = $1', [u.id]);
      ids[x.key] = u.id;
    }
    const all = Object.values(ids);

    // a reviewer may have blocked or unfriended them during a previous review
    await client.query('DELETE FROM blocks WHERE blocker_id = ANY($1) AND blocked_id = ANY($1)', [all]);

    // team, captained by the demo account
    let { rows: [team] } = await client.query('SELECT id FROM teams WHERE name = $1 AND owner_id = $2', [TEAM_NAME, ids.demo]);
    if (!team) {
      ({ rows: [team] } = await client.query(
        `INSERT INTO teams (name, sport, city, level, avatar, owner_id, open, is_demo)
         VALUES ($1, 'football', 'Paris', 'Amateur', '⚽', $2, true, false) RETURNING id`, [TEAM_NAME, ids.demo]));
    }
    for (const [key, role] of [['demo', 'captain'], ['lucas', 'member'], ['ines', 'member']]) {
      await client.query(
        `INSERT INTO team_members (team_id, user_id, role, status) VALUES ($1, $2, $3, 'approved')
         ON CONFLICT (team_id, user_id) DO UPDATE SET role = EXCLUDED.role, status = 'approved'`,
        [team.id, ids[key], role]);
    }
    const { rows: [{ n: teamMsgs }] } = await client.query('SELECT count(*)::int n FROM team_messages WHERE team_id = $1', [team.id]);
    if (!teamMsgs) {
      const names = { demo: 'Démo RVF', lucas: 'Lucas', ines: 'Inès' };
      for (const [i, [key, content]] of TEAM_MESSAGES.entries()) {
        await client.query(
          `INSERT INTO team_messages (team_id, user_id, user_name, content, created_at)
           VALUES ($1, $2, $3, $4, NOW() - make_interval(mins => $5))`,
          [team.id, ids[key], names[key], content, (TEAM_MESSAGES.length - i) * 7]);
      }
    }

    // friendships and private messages
    for (const key of ['lucas', 'ines']) {
      const other = ids[key];
      const { rows: [f] } = await client.query(
        `SELECT id FROM friendships WHERE (user_id = $1 AND friend_id = $2) OR (user_id = $2 AND friend_id = $1)`, [ids.demo, other]);
      if (f) await client.query(`UPDATE friendships SET status = 'accepted' WHERE id = $1`, [f.id]);
      else await client.query(`INSERT INTO friendships (user_id, friend_id, status) VALUES ($1, $2, 'accepted')`, [other, ids.demo]);

      const c = cid(ids.demo, other);
      const { rows: [{ n: dms }] } = await client.query('SELECT count(*)::int n FROM direct_messages WHERE cid = $1', [c]);
      if (!dms) {
        const list = DIRECT_MESSAGES[key];
        for (const [i, [from, content]] of list.entries()) {
          const fromId = ids[from], toId = from === 'demo' ? other : ids.demo;
          // the last message sent to the demo account stays unread, so the reviewer sees a badge
          const unread = toId === ids.demo && i === list.length - 1;
          await client.query(
            `INSERT INTO direct_messages (cid, from_user, to_user, content, read, created_at)
             VALUES ($1, $2, $3, $4, $5, NOW() - make_interval(mins => $6))`,
            [c, fromId, toId, content, !unread, (list.length - i) * 5]);
        }
      }
    }

    await client.query('COMMIT');
    console.log(`[review] compte démo prêt : ${DEMO_EMAIL} (id ${ids.demo}), équipe « ${TEAM_NAME} » (id ${team.id}),`
      + ` amis Lucas (id ${ids.lucas}) et Inès (id ${ids.ines}).`);
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

main().catch(e => { console.error('[review] échec :', e.message); process.exitCode = 1; }).finally(() => pool.end());
