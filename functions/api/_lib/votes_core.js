// Core Cloudflare Pages Functions logic for /api/votes and /api/consensus.
// Zero personal identifiers stored: only card_id, choice, user-declared flag emoji, and tallies.
// Contract: swipepanic/.agent/specs/CONSENSUS_CONTRACT.md

export const MIN_SAMPLE_GLOBAL = 30;
export const MIN_SAMPLE_COUNTRY = 15;
export const MAX_VOTES_PER_CARD_PER_DAY = 500;
export const MAX_VOTES_PER_IP_PER_HOUR = 120;
export const MAX_BATCH_SIZE = 25;

export const FLAG_PATTERN = /^[\u{1F1E6}-\u{1F1FF}]{2}$/u;
export const IMPOSSIBLE_ID_PATTERN = /^impossible_[a-z0-9_-]{1,64}$/;
export const UGC_PREFIXES = ['ugc_', 'custom_', 'ephemeral_'];
export const PUBLISHABLE_SOURCES = ['live_votes', 'web_votes'];

export const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

export function jsonResponse(payload, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

export function isUgcCardId(cardId) {
  return UGC_PREFIXES.some((prefix) => cardId.startsWith(prefix));
}

export function isKnownPublicCardId(cardId, knownCardIds) {
  if (!cardId || typeof cardId !== 'string') return false;
  if (isUgcCardId(cardId)) return false;
  if (IMPOSSIBLE_ID_PATTERN.test(cardId)) return true;
  if (knownCardIds && typeof knownCardIds.has === 'function') {
    return knownCardIds.has(cardId);
  }
  return false;
}

export function validateVote(raw, knownCardIds) {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, reason: 'invalid_payload' };
  }
  const cardId = String(raw.card_id || '').trim();
  const choice = String(raw.choice || '').trim();
  const country = String(raw.country || '').trim();
  const lang = String(raw.lang || '').trim().toLowerCase().slice(0, 8);

  if (!cardId || isUgcCardId(cardId)) {
    return { ok: false, reason: 'ugc_or_empty_rejected' };
  }
  if (!isKnownPublicCardId(cardId, knownCardIds)) {
    return { ok: false, reason: 'unknown_card' };
  }
  if (choice !== 'accept' && choice !== 'reject') {
    return { ok: false, reason: 'invalid_choice' };
  }
  if (country && !FLAG_PATTERN.test(country)) {
    return { ok: false, reason: 'invalid_country' };
  }

  return {
    ok: true,
    vote: {
      card_id: cardId,
      choice,
      country,
      lang,
    },
  };
}

export async function hashIp(ip, salt = 'swipepanic_v2_public_salt') {
  const input = `${salt}:${ip || 'unknown'}`;
  const data = new TextEncoder().encode(input);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', data);
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < 16; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export function buildConsensusFromTallies(cardRows, countryRows = [], fallbackNowIso) {
  const countriesByCard = new Map();
  for (const row of countryRows) {
    const cardId = String(row.card_id || '');
    const country = String(row.country || '');
    const acceptCount = Number(row.accept_count || 0);
    const rejectCount = Number(row.reject_count || 0);
    const total = acceptCount + rejectCount;
    if (!cardId || !FLAG_PATTERN.test(country) || total < MIN_SAMPLE_COUNTRY) {
      continue;
    }
    const acceptPct = Math.round((acceptCount / total) * 100);
    if (!countriesByCard.has(cardId)) {
      countriesByCard.set(cardId, {});
    }
    countriesByCard.get(cardId)[country] = {
      accept: acceptPct,
      reject: 100 - acceptPct,
      sample_size: total,
    };
  }

  const consensus = {};
  const nowIso = fallbackNowIso || new Date().toISOString();

  for (const row of cardRows) {
    const cardId = String(row.card_id || '');
    if (!cardId || IMPOSSIBLE_ID_PATTERN.test(cardId)) continue;
    const acceptCount = Number(row.accept_count || 0);
    const rejectCount = Number(row.reject_count || 0);
    const total = acceptCount + rejectCount;
    if (total < MIN_SAMPLE_GLOBAL) continue;

    const acceptPct = Math.round((acceptCount / total) * 100);
    const parsedTime = Date.parse(row.last_voted_at || '');
    const measuredAt = Number.isNaN(parsedTime)
      ? nowIso
      : new Date(parsedTime).toISOString();
    const countries = countriesByCard.get(cardId);

    consensus[cardId] = {
      accept: acceptPct,
      reject: 100 - acceptPct,
      sample_size: total,
      measured_at: measuredAt,
      source: 'web_votes',
      ...(countries && Object.keys(countries).length > 0 ? { countries } : {}),
    };
  }

  return consensus;
}

export function buildDailyImpossibleRates(cardRows) {
  const rates = {};
  for (const row of cardRows) {
    const cardId = String(row.card_id || '');
    if (!IMPOSSIBLE_ID_PATTERN.test(cardId)) continue;
    const a = Number(row.accept_count || 0);
    const b = Number(row.reject_count || 0);
    const total = a + b;
    if (total < 5) continue;
    const rateA = Math.max(1, Math.min(99, Math.round((a / total) * 100)));
    rates[cardId] = {
      accept: rateA,
      reject: 100 - rateA,
      sample_size: total,
    };
  }
  return rates;
}

export function mergeConsensusMaps(existing = {}, incoming = {}) {
  const merged = { ...existing };

  for (const [cardId, fresh] of Object.entries(incoming)) {
    const current = existing[cardId];
    const currentIsMeasured =
      current &&
      Number.isInteger(current.sample_size) &&
      current.sample_size > 0 &&
      PUBLISHABLE_SOURCES.includes(current.source);

    if (!currentIsMeasured) {
      merged[cardId] = fresh;
      continue;
    }

    const sources = {
      ...(current.sources || { [current.source]: current.sample_size }),
    };
    sources.web_votes = (sources.web_votes || 0) + fresh.sample_size;

    const totalSample = Object.values(sources).reduce((s, n) => s + n, 0);
    const currentAccepts = Math.round((current.accept / 100) * current.sample_size);
    const freshAccepts = Math.round((fresh.accept / 100) * fresh.sample_size);
    const accept = Math.round(((currentAccepts + freshAccepts) / totalSample) * 100);
    const dominant = Object.entries(sources).sort((a, b) => b[1] - a[1])[0][0];

    merged[cardId] = {
      ...current,
      accept,
      reject: 100 - accept,
      sample_size: totalSample,
      measured_at: fresh.measured_at,
      source: dominant,
      sources,
      ...(fresh.countries
        ? { countries: { ...(current.countries || {}), ...fresh.countries } }
        : {}),
    };
  }

  return merged;
}

export async function parseVoteBatchFromRequest(request) {
  const contentType = (request.headers.get('Content-Type') || '').toLowerCase();
  const rawBody = await request.text();
  if (!rawBody || !rawBody.trim()) return [];

  if (contentType.includes('application/x-www-form-urlencoded')) {
    const params = new URLSearchParams(rawBody);
    const cardId = params.get('card_id') || '';
    const choice = params.get('choice') || '';
    const country = params.get('country') || '';
    const lang = params.get('lang') || '';
    if (!cardId) return [];
    return [{ card_id: cardId, choice, country, lang }];
  }

  try {
    const parsed = JSON.parse(rawBody);
    if (Array.isArray(parsed)) return parsed;
    if (parsed && Array.isArray(parsed.votes)) return parsed.votes;
    if (parsed && typeof parsed === 'object') return [parsed];
    return [];
  } catch (_) {
    return [];
  }
}

export async function loadKnownCardIdsFromAssets(requestUrl, env) {
  if (!env || !env.ASSETS || typeof env.ASSETS.fetch !== 'function') {
    return null;
  }
  try {
    const url = new URL('/official_card_catalog.json', requestUrl);
    const res = await env.ASSETS.fetch(url.toString());
    if (!res.ok) return null;
    const catalog = await res.json();
    return new Set(Object.keys(catalog.cards_by_id || {}));
  } catch (_) {
    return null;
  }
}

export async function handleVotesRequest(request, env, options = {}) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405);
  }
  if (!env || !env.VOTES_DB) {
    return jsonResponse({ error: 'votes_db_not_configured' }, 503);
  }

  const rawBatch = await parseVoteBatchFromRequest(request);
  if (rawBatch.length === 0) {
    return jsonResponse({ error: 'empty_payload' }, 400);
  }
  if (rawBatch.length > MAX_BATCH_SIZE) {
    return jsonResponse({ error: 'batch_too_large', max: MAX_BATCH_SIZE }, 400);
  }

  const now = options.now instanceof Date ? options.now : new Date();
  const nowIso = now.toISOString();
  const dayUtc = nowIso.slice(0, 10);
  const hourBucket = nowIso.slice(0, 13);

  const clientIp =
    request.headers.get('CF-Connecting-IP') ||
    request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim() ||
    'unknown';
  const ipHash = await hashIp(clientIp, env.RATE_LIMIT_SALT);

  const maxIpPerHour = options.maxVotesPerIpPerHour ?? MAX_VOTES_PER_IP_PER_HOUR;
  const maxCardPerDay = options.maxVotesPerCardPerDay ?? MAX_VOTES_PER_CARD_PER_DAY;

  const existingIpRow = await env.VOTES_DB.prepare(
    'SELECT vote_count FROM ip_rate_limits WHERE ip_hash = ?1 AND hour_bucket = ?2',
  )
    .bind(ipHash, hourBucket)
    .first();
  const ipUsed = Number(existingIpRow?.vote_count || 0);
  if (ipUsed >= maxIpPerHour) {
    return jsonResponse(
      { error: 'rate_limit_exceeded', retry_after_seconds: 3600 },
      429,
      { 'Retry-After': '3600' },
    );
  }

  const knownCardIds =
    options.knownCardIds ?? (await loadKnownCardIdsFromAssets(request.url, env));
  if (!knownCardIds) {
    return jsonResponse({ error: 'catalog_unavailable' }, 503);
  }

  const acceptedVotes = [];
  const dropped = {
    invalidPayload: 0,
    ugcOrEmpty: 0,
    unknownCard: 0,
    invalidChoice: 0,
    invalidCountry: 0,
    dailyCap: 0,
    ipCap: 0,
  };

  for (const item of rawBatch) {
    const verdict = validateVote(item, knownCardIds);
    if (!verdict.ok) {
      if (verdict.reason === 'ugc_or_empty_rejected') dropped.ugcOrEmpty++;
      else if (verdict.reason === 'unknown_card') dropped.unknownCard++;
      else if (verdict.reason === 'invalid_choice') dropped.invalidChoice++;
      else if (verdict.reason === 'invalid_country') dropped.invalidCountry++;
      else dropped.invalidPayload++;
      continue;
    }

    if (ipUsed + acceptedVotes.length >= maxIpPerHour) {
      dropped.ipCap++;
      continue;
    }

    const vote = verdict.vote;
    const capRow = await env.VOTES_DB.prepare(
      'SELECT vote_count FROM card_daily_caps WHERE card_id = ?1 AND day_utc = ?2',
    )
      .bind(vote.card_id, dayUtc)
      .first();
    const cardToday = Number(capRow?.vote_count || 0);
    if (cardToday >= maxCardPerDay) {
      dropped.dailyCap++;
      continue;
    }

    const incAccept = vote.choice === 'accept' ? 1 : 0;
    const incReject = vote.choice === 'reject' ? 1 : 0;

    await env.VOTES_DB.prepare(
      `INSERT INTO card_tallies (card_id, accept_count, reject_count, last_voted_at)
       VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(card_id) DO UPDATE SET
         accept_count = accept_count + excluded.accept_count,
         reject_count = reject_count + excluded.reject_count,
         last_voted_at = excluded.last_voted_at`,
    )
      .bind(vote.card_id, incAccept, incReject, nowIso)
      .run();

    if (vote.country) {
      await env.VOTES_DB.prepare(
        `INSERT INTO card_country_tallies (card_id, country, accept_count, reject_count)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(card_id, country) DO UPDATE SET
           accept_count = accept_count + excluded.accept_count,
           reject_count = reject_count + excluded.reject_count`,
      )
        .bind(vote.card_id, vote.country, incAccept, incReject)
        .run();
    }

    await env.VOTES_DB.prepare(
      `INSERT INTO card_daily_caps (card_id, day_utc, vote_count)
       VALUES (?1, ?2, 1)
       ON CONFLICT(card_id, day_utc) DO UPDATE SET
         vote_count = vote_count + 1`,
    )
      .bind(vote.card_id, dayUtc)
      .run();

    acceptedVotes.push(vote);
  }

  if (acceptedVotes.length > 0) {
    await env.VOTES_DB.prepare(
      `INSERT INTO ip_rate_limits (ip_hash, hour_bucket, vote_count)
       VALUES (?1, ?2, ?3)
       ON CONFLICT(ip_hash, hour_bucket) DO UPDATE SET
         vote_count = vote_count + excluded.vote_count`,
    )
      .bind(ipHash, hourBucket, acceptedVotes.length)
      .run();
  }

  return jsonResponse(
    {
      ok: true,
      accepted: acceptedVotes.length,
      dropped,
    },
    acceptedVotes.length > 0 ? 202 : 200,
  );
}

export async function handleConsensusRequest(request, env, options = {}) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (request.method !== 'GET') {
    return jsonResponse({ error: 'method_not_allowed' }, 405);
  }

  let staticConsensus = options.staticConsensus ?? {};
  if (!options.staticConsensus && env?.ASSETS?.fetch) {
    try {
      const staticUrl = new URL('/data/live_consensus.json', request.url);
      const staticRes = await env.ASSETS.fetch(staticUrl.toString());
      if (staticRes.ok) {
        staticConsensus = await staticRes.json();
      }
    } catch (_) {}
  }

  if (!env || !env.VOTES_DB) {
    return jsonResponse(staticConsensus, 200, {
      'Cache-Control': 'public, max-age=300',
      'X-Consensus-Source': 'static-fallback',
    });
  }

  const cardRowsRes = await env.VOTES_DB.prepare(
    'SELECT card_id, accept_count, reject_count, last_voted_at FROM card_tallies',
  ).all();
  const countryRowsRes = await env.VOTES_DB.prepare(
    'SELECT card_id, country, accept_count, reject_count FROM card_country_tallies',
  ).all();

  const cardRows = cardRowsRes?.results || [];
  const countryRows = countryRowsRes?.results || [];
  const liveFromD1 = buildConsensusFromTallies(
    cardRows,
    countryRows,
    options.nowIso,
  );
  const merged = mergeConsensusMaps(staticConsensus, liveFromD1);

  return jsonResponse(merged, 200, {
    'Cache-Control': 'public, max-age=300',
    'X-Consensus-Source': 'd1-merged',
  });
}
