'use strict';

/**
 * Automated unit + integration tests for Cloudflare D1 public votes & consensus
 * (`functions/api/_lib/votes_core.js`).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

let votesCorePromise;
function loadVotesCore() {
  if (!votesCorePromise) {
    votesCorePromise = (async () => {
      const srcPath = path.join(
        __dirname,
        '..',
        'functions',
        'api',
        '_lib',
        'votes_core.js',
      );
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-votes-'));
      const mjsPath = path.join(tmpDir, 'votes_core.mjs');
      fs.copyFileSync(srcPath, mjsPath);
      return import(pathToFileURL(mjsPath).href);
    })();
  }
  return votesCorePromise;
}

function createInMemoryVotesD1() {
  const cardTallies = new Map(); // card_id -> { card_id, accept_count, reject_count, last_voted_at }
  const countryTallies = new Map(); // `${card_id}|${country}` -> { card_id, country, accept_count, reject_count }
  const cardDailyCaps = new Map(); // `${card_id}|${day_utc}` -> vote_count
  const ipRateLimits = new Map(); // `${ip_hash}|${hour_bucket}` -> vote_count

  function normSql(sql) {
    return sql.replace(/\s+/g, ' ').trim();
  }

  return {
    cardTallies,
    countryTallies,
    cardDailyCaps,
    ipRateLimits,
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
          if (sql.startsWith('SELECT vote_count FROM ip_rate_limits')) {
            const cnt = ipRateLimits.get(`${args[0]}|${args[1]}`);
            return { results: cnt != null ? [{ vote_count: cnt }] : [] };
          }
          if (sql.startsWith('SELECT vote_count FROM card_daily_caps')) {
            const cnt = cardDailyCaps.get(`${args[0]}|${args[1]}`);
            return { results: cnt != null ? [{ vote_count: cnt }] : [] };
          }
          if (sql.startsWith('SELECT card_id, accept_count, reject_count, last_voted_at FROM card_tallies')) {
            return { results: [...cardTallies.values()].map((r) => ({ ...r })) };
          }
          if (sql.startsWith('SELECT card_id, country, accept_count, reject_count FROM card_country_tallies')) {
            return { results: [...countryTallies.values()].map((r) => ({ ...r })) };
          }
          throw new Error(`Unhandled SELECT in mock Votes D1: ${sql}`);
        },
        async run() {
          if (sql.startsWith('INSERT INTO card_tallies')) {
            const [cardId, incA, incR, nowIso] = args;
            const cur = cardTallies.get(cardId) || {
              card_id: cardId,
              accept_count: 0,
              reject_count: 0,
              last_voted_at: nowIso,
            };
            cur.accept_count += incA;
            cur.reject_count += incR;
            cur.last_voted_at = nowIso;
            cardTallies.set(cardId, cur);
            return { success: true };
          }
          if (sql.startsWith('INSERT INTO card_country_tallies')) {
            const [cardId, country, incA, incR] = args;
            const key = `${cardId}|${country}`;
            const cur = countryTallies.get(key) || {
              card_id: cardId,
              country,
              accept_count: 0,
              reject_count: 0,
            };
            cur.accept_count += incA;
            cur.reject_count += incR;
            countryTallies.set(key, cur);
            return { success: true };
          }
          if (sql.startsWith('INSERT INTO card_daily_caps')) {
            const [cardId, dayUtc] = args;
            const key = `${cardId}|${dayUtc}`;
            cardDailyCaps.set(key, (cardDailyCaps.get(key) || 0) + 1);
            return { success: true };
          }
          if (sql.startsWith('INSERT INTO ip_rate_limits')) {
            const [ipHash, hourBucket, inc] = args;
            const key = `${ipHash}|${hourBucket}`;
            ipRateLimits.set(key, (ipRateLimits.get(key) || 0) + inc);
            return { success: true };
          }
          throw new Error(`Unhandled RUN in mock Votes D1: ${sql}`);
        },
      };
      return stmt;
    },
  };
}

test('validateVote rejects UGC, unknown cards, invalid choice & bad flags while accepting official and impossible cards', async () => {
  const { validateVote } = await loadVotesCore();
  const known = new Set(['dating_001', 'office_003']);

  assert.equal(validateVote({ card_id: 'ugc_123', choice: 'accept' }, known).ok, false);
  assert.equal(validateVote({ card_id: 'custom_9', choice: 'reject' }, known).ok, false);
  assert.equal(validateVote({ card_id: 'ephemeral_x', choice: 'accept' }, known).ok, false);
  assert.equal(validateVote({ card_id: 'unknown_1', choice: 'accept' }, known).ok, false);
  assert.equal(validateVote({ card_id: 'dating_001', choice: 'maybe' }, known).ok, false);
  assert.equal(validateVote({ card_id: 'dating_001', choice: 'accept', country: 'FR' }, known).ok, false);

  const okOfficial = validateVote({ card_id: 'dating_001', choice: 'accept', country: '🇫🇷', lang: 'FR' }, known);
  assert.equal(okOfficial.ok, true);
  assert.equal(okOfficial.vote.lang, 'fr');

  const okImpossible = validateVote({ card_id: 'impossible_2026_12_05', choice: 'reject' }, known);
  assert.equal(okImpossible.ok, true);
});

test('handleVotesRequest filters batches, enforces MAX_BATCH_SIZE=25, card daily cap & IP hourly cap', async () => {
  const { handleVotesRequest } = await loadVotesCore();
  const db = createInMemoryVotesD1();
  const env = { VOTES_DB: db, RATE_LIMIT_SALT: 'salt_v' };
  const known = new Set(['dating_001', 'dating_002']);
  const fixedNow = new Date('2026-12-05T12:00:00.000Z');

  // Batch > 25 fails 400
  const oversize = Array.from({ length: 26 }, () => ({ card_id: 'dating_001', choice: 'accept' }));
  const tooLarge = await handleVotesRequest(
    new Request('https://swipepanic.app/api/votes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '1.2.3.4' },
      body: JSON.stringify({ votes: oversize }),
    }),
    env,
    { knownCardIds: known, now: fixedNow },
  );
  assert.equal(tooLarge.status, 400);

  // Mixed batch: 2 valid + 1 UGC + 1 unknown -> 202 with dropped counters
  const mixedRes = await handleVotesRequest(
    new Request('https://swipepanic.app/api/votes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '1.2.3.4' },
      body: JSON.stringify({
        votes: [
          { card_id: 'dating_001', choice: 'accept', country: '🇫🇷', lang: 'fr' },
          { card_id: 'ugc_secret', choice: 'accept' },
          { card_id: 'nope_000', choice: 'reject' },
          { card_id: 'dating_002', choice: 'reject', country: '🇫🇷', lang: 'fr' },
        ],
      }),
    }),
    env,
    { knownCardIds: known, now: fixedNow, maxVotesPerCardPerDay: 2, maxVotesPerIpPerHour: 3 },
  );
  assert.equal(mixedRes.status, 202);
  const mixedJson = await mixedRes.json();
  assert.equal(mixedJson.accepted, 2);
  assert.equal(mixedJson.dropped.ugcOrEmpty, 1);
  assert.equal(mixedJson.dropped.unknownCard, 1);

  // 3rd vote from same IP accepted (now dating_001=2, IP=3)
  const thirdOk = await handleVotesRequest(
    new Request('https://swipepanic.app/api/votes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '1.2.3.4' },
      body: JSON.stringify({
        votes: [{ card_id: 'dating_001', choice: 'accept' }],
      }),
    }),
    env,
    { knownCardIds: known, now: fixedNow, maxVotesPerCardPerDay: 2, maxVotesPerIpPerHour: 3 },
  );
  assert.equal((await thirdOk.json()).accepted, 1);

  // Separate IP hits card daily cap = 2 for dating_001
  const cappedRes = await handleVotesRequest(
    new Request('https://swipepanic.app/api/votes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '5.6.7.8' },
      body: JSON.stringify({
        votes: [{ card_id: 'dating_001', choice: 'accept' }],
      }),
    }),
    env,
    { knownCardIds: known, now: fixedNow, maxVotesPerCardPerDay: 2, maxVotesPerIpPerHour: 3 },
  );
  const cappedJson = await cappedRes.json();
  assert.equal(cappedJson.accepted, 0);
  assert.equal(cappedJson.dropped.dailyCap, 1);

  // 4th vote from first IP now returns 429
  const rateLimited = await handleVotesRequest(
    new Request('https://swipepanic.app/api/votes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '1.2.3.4' },
      body: JSON.stringify({ votes: [{ card_id: 'dating_002', choice: 'accept' }] }),
    }),
    env,
    { knownCardIds: known, now: fixedNow, maxVotesPerCardPerDay: 2, maxVotesPerIpPerHour: 3 },
  );
  assert.equal(rateLimited.status, 429);
});

test('buildConsensusFromTallies & handleConsensusRequest respect sample thresholds and exclude impossible_* cards', async () => {
  const { handleConsensusRequest, MIN_SAMPLE_GLOBAL, MIN_SAMPLE_COUNTRY } = await loadVotesCore();
  const db = createInMemoryVotesD1();

  db.cardTallies.set('dating_001', {
    card_id: 'dating_001',
    accept_count: 20,
    reject_count: 10, // total = 30 == MIN_SAMPLE_GLOBAL
    last_voted_at: '2026-12-05T10:00:00.000Z',
  });
  db.cardTallies.set('dating_below', {
    card_id: 'dating_below',
    accept_count: MIN_SAMPLE_GLOBAL - 1,
    reject_count: 0,
    last_voted_at: '2026-12-05T10:00:00.000Z',
  });
  db.cardTallies.set('impossible_daily_1', {
    card_id: 'impossible_daily_1',
    accept_count: 50,
    reject_count: 50,
    last_voted_at: '2026-12-05T10:00:00.000Z',
  });

  db.countryTallies.set('dating_001|🇫🇷', {
    card_id: 'dating_001',
    country: '🇫🇷',
    accept_count: 12,
    reject_count: 3, // total = 15 == MIN_SAMPLE_COUNTRY
  });
  db.countryTallies.set('dating_001|🇺🇸', {
    card_id: 'dating_001',
    country: '🇺🇸',
    accept_count: MIN_SAMPLE_COUNTRY - 1,
    reject_count: 0,
  });

  const res = await handleConsensusRequest(
    new Request('https://swipepanic.app/api/consensus', { method: 'GET' }),
    { VOTES_DB: db },
    { staticConsensus: {}, nowIso: '2026-12-05T12:00:00.000Z' },
  );
  assert.equal(res.status, 200);
  const body = await res.json();

  assert.ok(body.dating_001);
  assert.equal(body.dating_001.accept, 67);
  assert.equal(body.dating_001.reject, 33);
  assert.equal(body.dating_001.sample_size, 30);
  assert.ok(body.dating_001.countries['🇫🇷']);
  assert.equal(body.dating_001.countries['🇫🇷'].accept, 80);
  assert.equal(body.dating_001.countries['🇺🇸'], undefined);

  assert.equal(body.dating_below, undefined);
  assert.equal(body.impossible_daily_1, undefined);
});
