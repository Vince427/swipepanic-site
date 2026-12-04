import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MIN_SAMPLE_GLOBAL,
  MIN_SAMPLE_COUNTRY,
  buildConsensusFromTallies,
  buildDailyImpossibleRates,
  handleVotesRequest,
  handleConsensusRequest,
} from '../functions/api/_lib/votes_core.js';

function createMemoryD1() {
  const cardTallies = new Map();
  const countryTallies = new Map();
  const dailyCaps = new Map();
  const ipLimits = new Map();

  return {
    cardTallies,
    countryTallies,
    prepare(sql) {
      return {
        bind(...args) {
          return {
            async first() {
              if (sql.includes('FROM ip_rate_limits')) {
                const count = ipLimits.get(`${args[0]}|${args[1]}`) || 0;
                return count > 0 ? { vote_count: count } : null;
              }
              if (sql.includes('FROM card_daily_caps')) {
                const count = dailyCaps.get(`${args[0]}|${args[1]}`) || 0;
                return count > 0 ? { vote_count: count } : null;
              }
              return null;
            },
            async run() {
              if (sql.includes('INTO card_tallies')) {
                const [cardId, incAccept, incReject, lastVoted] = args;
                const cur = cardTallies.get(cardId) || {
                  card_id: cardId,
                  accept_count: 0,
                  reject_count: 0,
                  last_voted_at: lastVoted,
                };
                cur.accept_count += incAccept;
                cur.reject_count += incReject;
                cur.last_voted_at = lastVoted;
                cardTallies.set(cardId, cur);
                return { success: true };
              }
              if (sql.includes('INTO card_country_tallies')) {
                const [cardId, country, incAccept, incReject] = args;
                const key = `${cardId}|${country}`;
                const cur = countryTallies.get(key) || {
                  card_id: cardId,
                  country,
                  accept_count: 0,
                  reject_count: 0,
                };
                cur.accept_count += incAccept;
                cur.reject_count += incReject;
                countryTallies.set(key, cur);
                return { success: true };
              }
              if (sql.includes('INTO card_daily_caps')) {
                const key = `${args[0]}|${args[1]}`;
                dailyCaps.set(key, (dailyCaps.get(key) || 0) + 1);
                return { success: true };
              }
              if (sql.includes('INTO ip_rate_limits')) {
                const key = `${args[0]}|${args[1]}`;
                ipLimits.set(key, (ipLimits.get(key) || 0) + args[2]);
                return { success: true };
              }
              return { success: true };
            },
            async all() {
              if (sql.includes('FROM card_tallies')) {
                return { results: [...cardTallies.values()] };
              }
              if (sql.includes('FROM card_country_tallies')) {
                return { results: [...countryTallies.values()] };
              }
              return { results: [] };
            },
          };
        },
        async all() {
          if (sql.includes('FROM card_tallies')) {
            return { results: [...cardTallies.values()] };
          }
          if (sql.includes('FROM card_country_tallies')) {
            return { results: [...countryTallies.values()] };
          }
          return { results: [] };
        },
      };
    },
  };
}

const KNOWN = new Set(['dating_red_1', 'office_001', 'impossible_test_1']);
const FIXED_NOW = new Date('2026-12-04T12:00:00.000Z');

test('POST /api/votes accepts single & batch JSON votes, form-urlencoded, and rejects UGC/unknown/bad country', async () => {
  const db = createMemoryD1();
  const env = { VOTES_DB: db, RATE_LIMIT_SALT: 'test_salt' };

  const resBatch = await handleVotesRequest(
    new Request('https://swipepanic.app/api/votes', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'CF-Connecting-IP': '203.0.113.10',
      },
      body: JSON.stringify({
        votes: [
          { card_id: 'dating_red_1', choice: 'accept', country: '🇫🇷', lang: 'fr' },
          { card_id: 'ugc_secret_99', choice: 'accept', country: '🇫🇷', lang: 'fr' },
          { card_id: 'custom_local_1', choice: 'reject', country: '🇺🇸', lang: 'en' },
          { card_id: 'unknown_card_id', choice: 'accept', country: '🇫🇷', lang: 'fr' },
          { card_id: 'dating_red_1', choice: 'maybe', country: '🇫🇷', lang: 'fr' },
          { card_id: 'dating_red_1', choice: 'reject', country: 'FR', lang: 'fr' },
          { card_id: 'impossible_42', choice: 'accept', country: '🇧🇷', lang: 'pt' },
        ],
      }),
    }),
    env,
    { knownCardIds: KNOWN, now: FIXED_NOW },
  );

  assert.equal(resBatch.status, 202);
  const body = await resBatch.json();
  assert.equal(body.accepted, 2);
  assert.equal(body.dropped.ugcOrEmpty, 2);
  assert.equal(body.dropped.unknownCard, 1);
  assert.equal(body.dropped.invalidChoice, 1);
  assert.equal(body.dropped.invalidCountry, 1);

  const formRes = await handleVotesRequest(
    new Request('https://swipepanic.app/api/votes', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'CF-Connecting-IP': '203.0.113.11',
      },
      body: new URLSearchParams({
        card_id: 'office_001',
        choice: 'reject',
        country: '🇺🇸',
        lang: 'en',
      }).toString(),
    }),
    env,
    { knownCardIds: KNOWN, now: FIXED_NOW },
  );
  assert.equal(formRes.status, 202);
  assert.equal(db.cardTallies.get('office_001').reject_count, 1);
});

test('POST /api/votes enforces IP hourly rate limit (429) and daily per-card cap', async () => {
  const db = createMemoryD1();
  const env = { VOTES_DB: db, RATE_LIMIT_SALT: 'test_salt' };

  // Hit IP cap = 2
  const okRes = await handleVotesRequest(
    new Request('https://swipepanic.app/api/votes', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'CF-Connecting-IP': '198.51.100.7',
      },
      body: JSON.stringify({
        votes: [
          { card_id: 'dating_red_1', choice: 'accept', lang: 'fr' },
          { card_id: 'dating_red_1', choice: 'reject', lang: 'fr' },
        ],
      }),
    }),
    env,
    { knownCardIds: KNOWN, now: FIXED_NOW, maxVotesPerIpPerHour: 2 },
  );
  assert.equal(okRes.status, 202);

  const throttled = await handleVotesRequest(
    new Request('https://swipepanic.app/api/votes', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'CF-Connecting-IP': '198.51.100.7',
      },
      body: JSON.stringify({ card_id: 'dating_red_1', choice: 'accept' }),
    }),
    env,
    { knownCardIds: KNOWN, now: FIXED_NOW, maxVotesPerIpPerHour: 2 },
  );
  assert.equal(throttled.status, 429);

  // Daily per-card cap = 2 from a distinct IP
  const dailyBlocked = await handleVotesRequest(
    new Request('https://swipepanic.app/api/votes', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'CF-Connecting-IP': '198.51.100.8',
      },
      body: JSON.stringify({ card_id: 'dating_red_1', choice: 'accept' }),
    }),
    env,
    { knownCardIds: KNOWN, now: FIXED_NOW, maxVotesPerCardPerDay: 2 },
  );
  assert.equal(dailyBlocked.status, 200);
  const dailyBody = await dailyBlocked.json();
  assert.equal(dailyBody.accepted, 0);
  assert.equal(dailyBody.dropped.dailyCap, 1);
});

test('GET /api/consensus enforces v2 thresholds (30 global, 15 country), merges with live_votes, and falls back when D1 is absent', async () => {
  // Static fallback without VOTES_DB
  const fallbackRes = await handleConsensusRequest(
    new Request('https://swipepanic.app/api/consensus'),
    {},
    {
      staticConsensus: {
        dating_red_1: {
          accept: 50,
          reject: 50,
          sample_size: 40,
          measured_at: '2026-10-01T00:00:00.000Z',
          source: 'live_votes',
        },
      },
    },
  );
  assert.equal(fallbackRes.status, 200);
  assert.equal(fallbackRes.headers.get('X-Consensus-Source'), 'static-fallback');

  const db = createMemoryD1();
  db.cardTallies.set('dating_red_1', {
    card_id: 'dating_red_1',
    accept_count: 30,
    reject_count: 10,
    last_voted_at: FIXED_NOW.toISOString(),
  });
  db.cardTallies.set('office_001', {
    card_id: 'office_001',
    accept_count: MIN_SAMPLE_GLOBAL - 1,
    reject_count: 0,
    last_voted_at: FIXED_NOW.toISOString(),
  });
  db.cardTallies.set('impossible_99', {
    card_id: 'impossible_99',
    accept_count: 7,
    reject_count: 3,
    last_voted_at: FIXED_NOW.toISOString(),
  });
  db.countryTallies.set('dating_red_1|🇫🇷', {
    card_id: 'dating_red_1',
    country: '🇫🇷',
    accept_count: 12,
    reject_count: 3,
  });
  db.countryTallies.set('dating_red_1|🇧🇪', {
    card_id: 'dating_red_1',
    country: '🇧🇪',
    accept_count: MIN_SAMPLE_COUNTRY - 1,
    reject_count: 0,
  });

  const mergedRes = await handleConsensusRequest(
    new Request('https://swipepanic.app/api/consensus'),
    { VOTES_DB: db },
    {
      staticConsensus: {
        dating_red_1: {
          accept: 50,
          reject: 50,
          sample_size: 40,
          measured_at: '2026-10-01T00:00:00.000Z',
          source: 'live_votes',
        },
      },
      nowIso: FIXED_NOW.toISOString(),
    },
  );
  assert.equal(mergedRes.status, 200);
  assert.equal(mergedRes.headers.get('X-Consensus-Source'), 'd1-merged');
  const merged = await mergedRes.json();

  // office_001 (<30) and impossible_99 must NOT leak into consensus
  assert.equal(merged.office_001, undefined);
  assert.equal(merged.impossible_99, undefined);

  // dating_red_1 merges 40 live + 40 web = 80 samples (50% of 40 + 75% of 40 = 50/80 => 63%)
  assert.equal(merged.dating_red_1.sample_size, 80);
  assert.equal(merged.dating_red_1.sources.live_votes, 40);
  assert.equal(merged.dating_red_1.sources.web_votes, 40);
  assert.equal(merged.dating_red_1.accept + merged.dating_red_1.reject, 100);
  assert.equal(merged.dating_red_1.countries['🇫🇷'].sample_size, 15);
  assert.equal(merged.dating_red_1.countries['🇧🇪'], undefined);

  // Daily 50/50 tallies remain separate via buildDailyImpossibleRates
  const impossible = buildDailyImpossibleRates([...db.cardTallies.values()]);
  assert.equal(impossible.impossible_99.accept, 70);
  assert.equal(impossible.impossible_99.reject, 30);

  // Unit check for buildConsensusFromTallies directly
  const rawBuilt = buildConsensusFromTallies(
    [...db.cardTallies.values()],
    [...db.countryTallies.values()],
    FIXED_NOW.toISOString(),
  );
  assert.equal(rawBuilt.dating_red_1.accept, 75);
  assert.equal(rawBuilt.dating_red_1.source, 'web_votes');
});
