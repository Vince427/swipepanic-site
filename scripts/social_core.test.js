'use strict';

/**
 * Automated unit + integration tests for Cloudflare D1 Friends & Duels API
 * (`functions/api/_lib/social_core.js`).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

let socialCorePromise;
function loadSocialCore() {
  if (!socialCorePromise) {
    socialCorePromise = (async () => {
      const srcPath = path.join(
        __dirname,
        '..',
        'functions',
        'api',
        '_lib',
        'social_core.js',
      );
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-social-'));
      const mjsPath = path.join(tmpDir, 'social_core.mjs');
      fs.copyFileSync(srcPath, mjsPath);
      return import(pathToFileURL(mjsPath).href);
    })();
  }
  return socialCorePromise;
}

function createInMemorySocialD1() {
  const profiles = new Map(); // friend_code -> { friend_code, secret_hash, display_name, created_at, updated_at }
  const friendships = []; // { requester_code, addressee_code, status, created_at, updated_at }
  const duels = []; // { id, from_code, to_code, game, seed, challenger_score, responder_score, challenge_code, status, created_at, completed_at }

  function normSql(sql) {
    return sql.replace(/\s+/g, ' ').trim();
  }

  return {
    profiles,
    friendships,
    duels,
    prepare(rawSql) {
      const sql = normSql(rawSql);
      let args = [];
      const stmt = {
        bind(...params) {
          args = params;
          return stmt;
        },
        async first() {
          const res = await stmt.all();
          return res.results[0] || null;
        },
        async all() {
          if (sql.startsWith('SELECT friend_code, secret_hash, display_name FROM social_profiles WHERE friend_code = ?1')) {
            const p = profiles.get(args[0]);
            return { results: p ? [{ ...p }] : [] };
          }
          if (sql.startsWith('SELECT friend_code, display_name FROM social_profiles WHERE friend_code = ?1')) {
            const p = profiles.get(args[0]);
            return {
              results: p
                ? [{ friend_code: p.friend_code, display_name: p.display_name }]
                : [],
            };
          }
          if (sql.includes('FROM friendships f JOIN social_profiles rp')) {
            const code = args[0];
            const results = friendships
              .filter((f) => f.requester_code === code || f.addressee_code === code)
              .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
              .map((f) => ({
                requester_code: f.requester_code,
                addressee_code: f.addressee_code,
                status: f.status,
                updated_at: f.updated_at,
                requester_name: profiles.get(f.requester_code)?.display_name || 'Joueur',
                addressee_name: profiles.get(f.addressee_code)?.display_name || 'Joueur',
              }));
            return { results };
          }
          if (sql.includes("WHERE d.to_code = ?1 AND d.status = 'pending'")) {
            const code = args[0];
            const results = duels
              .filter((d) => d.to_code === code && d.status === 'pending')
              .sort((a, b) => b.created_at.localeCompare(a.created_at))
              .slice(0, 20)
              .map((d) => ({
                ...d,
                from_name: profiles.get(d.from_code)?.display_name || 'Joueur',
                to_name: profiles.get(d.to_code)?.display_name || 'Joueur',
              }));
            return { results };
          }
          if (sql.includes("WHERE d.from_code = ?1 OR (d.to_code = ?1 AND d.status = 'completed')")) {
            const code = args[0];
            const results = duels
              .filter(
                (d) =>
                  d.from_code === code ||
                  (d.to_code === code && d.status === 'completed'),
              )
              .sort((a, b) => b.created_at.localeCompare(a.created_at))
              .slice(0, 20)
              .map((d) => ({
                ...d,
                from_name: profiles.get(d.from_code)?.display_name || 'Joueur',
                to_name: profiles.get(d.to_code)?.display_name || 'Joueur',
              }));
            return { results };
          }
          if (sql.startsWith('SELECT COUNT(*) AS cnt FROM friendships')) {
            const code = args[0];
            const cnt = friendships.filter(
              (f) =>
                f.status === 'accepted' &&
                (f.requester_code === code || f.addressee_code === code),
            ).length;
            return { results: [{ cnt }] };
          }
          if (sql.startsWith('SELECT status FROM friendships WHERE requester_code = ?1 AND addressee_code = ?2')) {
            const found = friendships.find(
              (f) => f.requester_code === args[0] && f.addressee_code === args[1],
            );
            return { results: found ? [{ status: found.status }] : [] };
          }
          if (sql.startsWith("SELECT status FROM friendships WHERE status = 'accepted'")) {
            const found = friendships.find(
              (f) =>
                f.status === 'accepted' &&
                ((f.requester_code === args[0] && f.addressee_code === args[1]) ||
                  (f.requester_code === args[1] && f.addressee_code === args[0])),
            );
            return { results: found ? [{ status: found.status }] : [] };
          }
          if (sql.startsWith('SELECT id, to_code, status FROM direct_duels WHERE id = ?1')) {
            const found = duels.find((d) => d.id === args[0]);
            return {
              results: found
                ? [{ id: found.id, to_code: found.to_code, status: found.status }]
                : [],
            };
          }
          throw new Error(`Unhandled SELECT in mock D1: ${sql}`);
        },
        async run() {
          if (sql.startsWith('INSERT INTO social_profiles')) {
            profiles.set(args[0], {
              friend_code: args[0],
              secret_hash: args[1],
              display_name: args[2],
              created_at: args[3],
              updated_at: args[3],
            });
            return { success: true };
          }
          if (sql.startsWith('UPDATE social_profiles SET display_name = ?1')) {
            const p = profiles.get(args[2]);
            if (p) {
              p.display_name = args[0];
              p.updated_at = args[1];
            }
            return { success: true };
          }
          if (sql.startsWith("DELETE FROM direct_duels WHERE status = 'completed' AND completed_at < ?1")) {
            for (let i = duels.length - 1; i >= 0; i--) {
              if (duels[i].status === 'completed' && duels[i].completed_at < args[0]) {
                duels.splice(i, 1);
              }
            }
            return { success: true };
          }
          if (sql.startsWith("UPDATE friendships SET status = 'accepted'")) {
            for (const f of friendships) {
              if (
                f.requester_code === args[1] &&
                f.addressee_code === args[2] &&
                (!sql.includes("status = 'pending'") || f.status === 'pending')
              ) {
                f.status = 'accepted';
                f.updated_at = args[0];
              }
            }
            return { success: true };
          }
          if (sql.startsWith('INSERT INTO friendships')) {
            friendships.push({
              requester_code: args[0],
              addressee_code: args[1],
              status: 'pending',
              created_at: args[2],
              updated_at: args[2],
            });
            return { success: true };
          }
          if (sql.startsWith('DELETE FROM friendships WHERE (requester_code = ?1 AND addressee_code = ?2)')) {
            for (let i = friendships.length - 1; i >= 0; i--) {
              const f = friendships[i];
              if (
                (f.requester_code === args[0] && f.addressee_code === args[1]) ||
                (f.requester_code === args[1] && f.addressee_code === args[0])
              ) {
                friendships.splice(i, 1);
              }
            }
            return { success: true };
          }
          if (sql.startsWith('INSERT INTO direct_duels')) {
            duels.push({
              id: args[0],
              from_code: args[1],
              to_code: args[2],
              game: args[3],
              seed: args[4],
              challenger_score: args[5],
              responder_score: null,
              challenge_code: args[6],
              status: 'pending',
              created_at: args[7],
              completed_at: null,
            });
            return { success: true };
          }
          if (sql.startsWith('UPDATE direct_duels SET responder_score = ?1')) {
            const d = duels.find((row) => row.id === args[2]);
            if (d) {
              d.responder_score = args[0];
              d.status = 'completed';
              d.completed_at = args[1];
            }
            return { success: true };
          }
          if (sql.startsWith('DELETE FROM direct_duels WHERE from_code = ?1 OR to_code = ?1')) {
            for (let i = duels.length - 1; i >= 0; i--) {
              if (duels[i].from_code === args[0] || duels[i].to_code === args[0]) {
                duels.splice(i, 1);
              }
            }
            return { success: true };
          }
          if (sql.startsWith('DELETE FROM friendships WHERE requester_code = ?1 OR addressee_code = ?1')) {
            for (let i = friendships.length - 1; i >= 0; i--) {
              if (
                friendships[i].requester_code === args[0] ||
                friendships[i].addressee_code === args[0]
              ) {
                friendships.splice(i, 1);
              }
            }
            return { success: true };
          }
          if (sql.startsWith('DELETE FROM social_profiles WHERE friend_code = ?1')) {
            profiles.delete(args[0]);
            return { success: true };
          }
          throw new Error(`Unhandled RUN in mock D1: ${sql}`);
        },
      };
      return stmt;
    },
  };
}

function makeReq(method, pathStr, body = null, secret = '') {
  const headers = new Headers();
  if (secret) headers.set('X-Panic-Secret', secret);
  if (body != null) headers.set('Content-Type', 'application/json');
  return new Request(`https://swipepanic.app${pathStr}`, {
    method,
    headers,
    body: body != null ? JSON.stringify(body) : undefined,
  });
}

test('friends register enforces code, secret, sanitization & secret ownership', async () => {
  const { handleSocialRequest } = await loadSocialCore();
  const db = createInMemorySocialD1();
  const env = { VOTES_DB: db, RATE_LIMIT_SALT: 'test_salt' };

  const badCode = await handleSocialRequest(
    makeReq('POST', '/api/friends/register', { friend_code: 'BAD', display_name: 'Alex' }, 'super_long_secret_1234'),
    env,
  );
  assert.equal(badCode.status, 400);

  const shortSecret = await handleSocialRequest(
    makeReq('POST', '/api/friends/register', { friend_code: 'PANIC-ALICE1', display_name: 'Alice' }, 'short'),
    env,
  );
  assert.equal(shortSecret.status, 401);

  const ok = await handleSocialRequest(
    makeReq('POST', '/api/friends/register', { friend_code: 'panic-alice1', display_name: '<Alice>\tPro' }, 'alice_secret_12345678'),
    env,
  );
  assert.equal(ok.status, 200);
  const okJson = await ok.json();
  assert.equal(okJson.profile.friend_code, 'PANIC-ALICE1');
  assert.equal(okJson.profile.display_name, 'Alice Pro');

  const wrongSecret = await handleSocialRequest(
    makeReq('POST', '/api/friends/register', { friend_code: 'PANIC-ALICE1', display_name: 'Hacker' }, 'wrong_secret_12345678'),
    env,
  );
  assert.equal(wrongSecret.status, 403);

  const renamed = await handleSocialRequest(
    makeReq('POST', '/api/friends/register', { friend_code: 'PANIC-ALICE1', display_name: 'Alice V2' }, 'alice_secret_12345678'),
    env,
  );
  assert.equal(renamed.status, 200);
  assert.equal((await renamed.json()).profile.display_name, 'Alice V2');
});

test('friends request, accept, remove, self-add block & 30-friend limit', async () => {
  const { handleSocialRequest } = await loadSocialCore();
  const db = createInMemorySocialD1();
  const env = { VOTES_DB: db, RATE_LIMIT_SALT: 'test_salt' };

  await handleSocialRequest(
    makeReq('POST', '/api/friends/register', { friend_code: 'PANIC-ALICE1', display_name: 'Alice' }, 'alice_secret_12345678'),
    env,
  );
  await handleSocialRequest(
    makeReq('POST', '/api/friends/register', { friend_code: 'PANIC-BOB222', display_name: 'Bob' }, 'bobbob_secret_12345678'),
    env,
  );

  // Self-add blocked
  const selfReq = await handleSocialRequest(
    makeReq('POST', '/api/friends/request', { friend_code: 'PANIC-ALICE1', target_code: 'PANIC-ALICE1' }, 'alice_secret_12345678'),
    env,
  );
  assert.equal(selfReq.status, 400);

  // Unknown target 404
  const unknownReq = await handleSocialRequest(
    makeReq('POST', '/api/friends/request', { friend_code: 'PANIC-ALICE1', target_code: 'PANIC-NONE99' }, 'alice_secret_12345678'),
    env,
  );
  assert.equal(unknownReq.status, 404);

  // Alice -> Bob request
  const sent = await handleSocialRequest(
    makeReq('POST', '/api/friends/request', { friend_code: 'PANIC-ALICE1', target_code: 'PANIC-BOB222' }, 'alice_secret_12345678'),
    env,
  );
  assert.equal((await sent.json()).status, 'pending');

  // Bob sees incoming request and accepts
  const bobStateBefore = await (
    await handleSocialRequest(
      makeReq('GET', '/api/friends/state?code=PANIC-BOB222', null, 'bobbob_secret_12345678'),
      env,
    )
  ).json();
  assert.equal(bobStateBefore.incoming_requests.length, 1);
  assert.equal(bobStateBefore.incoming_requests[0].friend_code, 'PANIC-ALICE1');

  const acceptRes = await handleSocialRequest(
    makeReq('POST', '/api/friends/respond', { friend_code: 'PANIC-BOB222', other_code: 'PANIC-ALICE1', action: 'accept' }, 'bobbob_secret_12345678'),
    env,
  );
  assert.equal((await acceptRes.json()).status, 'accepted');

  // Enforce 30 accepted friends cap
  for (let i = 1; i < 30; i++) {
    const fc = `PANIC-FR${String(i).padStart(2, '0')}`;
    db.profiles.set(fc, { friend_code: fc, secret_hash: 'h', display_name: `Friend ${i}`, created_at: '2026-01-01', updated_at: '2026-01-01' });
    db.friendships.push({ requester_code: 'PANIC-ALICE1', addressee_code: fc, status: 'accepted', created_at: '2026-01-01', updated_at: '2026-01-01' });
  }
  await handleSocialRequest(
    makeReq('POST', '/api/friends/register', { friend_code: 'PANIC-EXTRA9', display_name: 'Extra' }, 'extra_secret_12345678'),
    env,
  );
  const capped = await handleSocialRequest(
    makeReq('POST', '/api/friends/request', { friend_code: 'PANIC-ALICE1', target_code: 'PANIC-EXTRA9' }, 'alice_secret_12345678'),
    env,
  );
  assert.equal(capped.status, 400);
  assert.equal((await capped.json()).error, 'friend_limit_reached');

  // Remove cleans friendship
  await handleSocialRequest(
    makeReq('POST', '/api/friends/respond', { friend_code: 'PANIC-ALICE1', other_code: 'PANIC-BOB222', action: 'remove' }, 'alice_secret_12345678'),
    env,
  );
  const bobStateAfter = await (
    await handleSocialRequest(
      makeReq('GET', '/api/friends/state?code=PANIC-BOB222', null, 'bobbob_secret_12345678'),
      env,
    )
  ).json();
  assert.equal(bobStateAfter.friends.length, 0);
});

test('direct duels send, complete, validate allowed games & delete account cascades cleanly', async () => {
  const { handleSocialRequest } = await loadSocialCore();
  const db = createInMemorySocialD1();
  const env = { VOTES_DB: db, RATE_LIMIT_SALT: 'test_salt' };

  await handleSocialRequest(
    makeReq('POST', '/api/friends/register', { friend_code: 'PANIC-ALICE1', display_name: 'Alice' }, 'alice_secret_12345678'),
    env,
  );
  await handleSocialRequest(
    makeReq('POST', '/api/friends/register', { friend_code: 'PANIC-BOB222', display_name: 'Bob' }, 'bobbob_secret_12345678'),
    env,
  );
  await handleSocialRequest(
    makeReq('POST', '/api/friends/register', { friend_code: 'PANIC-STRNGR', display_name: 'Stranger' }, 'stranger_secret_123456'),
    env,
  );

  // Non-friend duel blocked 403
  const notFriends = await handleSocialRequest(
    makeReq(
      'POST',
      '/api/duels/send',
      {
        friend_code: 'PANIC-ALICE1',
        to_code: 'PANIC-STRNGR',
        game: 'QZM',
        seed: 12345,
        challenger_score: 4,
        challenge_code: 'QUIZ-12345-ABCDEF',
      },
      'alice_secret_12345678',
    ),
    env,
  );
  assert.equal(notFriends.status, 403);

  // Befriend Alice and Bob
  await handleSocialRequest(
    makeReq('POST', '/api/friends/request', { friend_code: 'PANIC-ALICE1', target_code: 'PANIC-BOB222' }, 'alice_secret_12345678'),
    env,
  );
  await handleSocialRequest(
    makeReq('POST', '/api/friends/respond', { friend_code: 'PANIC-BOB222', other_code: 'PANIC-ALICE1', action: 'accept' }, 'bobbob_secret_12345678'),
    env,
  );

  // Disallowed game code rejected
  const badGame = await handleSocialRequest(
    makeReq(
      'POST',
      '/api/duels/send',
      {
        friend_code: 'PANIC-ALICE1',
        to_code: 'PANIC-BOB222',
        game: 'XXX',
        seed: 12345,
        challenger_score: 4,
        challenge_code: 'DUEL-12345-ABCDEF',
      },
      'alice_secret_12345678',
    ),
    env,
  );
  assert.equal(badGame.status, 400);

  // Send valid QZM duel
  const sendOk = await handleSocialRequest(
    makeReq(
      'POST',
      '/api/duels/send',
      {
        friend_code: 'PANIC-ALICE1',
        to_code: 'PANIC-BOB222',
        game: 'QZM',
        seed: 98765,
        challenger_score: 5,
        challenge_code: 'QUIZ-98765-ABCD',
      },
      'alice_secret_12345678',
    ),
    env,
  );
  assert.equal(sendOk.status, 200);
  const { duel_id: duelId } = await sendOk.json();
  assert.ok(duelId);

  // Bob completes duel; second complete is idempotent
  const completeOk = await handleSocialRequest(
    makeReq('POST', '/api/duels/complete', { friend_code: 'PANIC-BOB222', duel_id: duelId, responder_score: 3 }, 'bobbob_secret_12345678'),
    env,
  );
  assert.equal(completeOk.status, 200);
  const replay = await handleSocialRequest(
    makeReq('POST', '/api/duels/complete', { friend_code: 'PANIC-BOB222', duel_id: duelId, responder_score: 9 }, 'bobbob_secret_12345678'),
    env,
  );
  assert.equal(replay.status, 200);
  assert.equal(db.duels.find((d) => d.id === duelId).responder_score, 3);

  // Alice deletes account with wrong secret -> 403, then right secret -> cascades
  const badDel = await handleSocialRequest(
    makeReq('POST', '/api/friends/delete-account', { friend_code: 'PANIC-ALICE1' }, 'wrong_secret_12345678'),
    env,
  );
  assert.equal(badDel.status, 403);

  const okDel = await handleSocialRequest(
    makeReq('POST', '/api/friends/delete-account', { friend_code: 'PANIC-ALICE1' }, 'alice_secret_12345678'),
    env,
  );
  assert.equal(okDel.status, 200);
  assert.equal(db.profiles.has('PANIC-ALICE1'), false);
  assert.equal(db.duels.length, 0);
  assert.equal(db.friendships.length, 0);
});
