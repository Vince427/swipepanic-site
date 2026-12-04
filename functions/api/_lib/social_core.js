// Cloudflare Workers / Pages Functions logic for direct friends & duel inbox.

export const SOCIAL_CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Panic-Secret',
};

const FRIEND_CODE_RE = /^PANIC-[A-Z0-9]{4,8}$/;
const ALLOWED_GAMES = new Set(['MIN', 'RPS', 'MEM', 'HLO', 'QZM']);
const MAX_FRIENDS = 30;

function socialJson(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...SOCIAL_CORS_HEADERS,
    },
  });
}

function normalizeCode(raw) {
  const c = String(raw || '').trim().toUpperCase();
  return FRIEND_CODE_RE.test(c) ? c : null;
}

function sanitizeDisplayName(raw) {
  const cleaned = String(raw || '')
    .replace(/[\r\n\t<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 18);
  if (cleaned.length < 2) return 'Joueur';
  return cleaned;
}

async function hashSecret(secret, salt = 'swipepanic_v2_public_salt') {
  const data = new TextEncoder().encode(`${salt}:${secret}`);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', data);
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

async function readJsonBody(request) {
  try {
    const raw = await request.text();
    if (!raw || !raw.trim()) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (_) {
    return null;
  }
}

async function authenticateProfile(db, code, secret, salt) {
  if (!secret || String(secret).length < 16) {
    return { ok: false, status: 401, error: 'missing_secret' };
  }
  const row = await db
    .prepare('SELECT friend_code, secret_hash, display_name FROM social_profiles WHERE friend_code = ?1')
    .bind(code)
    .first();
  if (!row) {
    return { ok: false, status: 404, error: 'profile_not_found' };
  }
  const expected = await hashSecret(String(secret), salt);
  if (row.secret_hash !== expected) {
    return { ok: false, status: 403, error: 'invalid_secret' };
  }
  return { ok: true, profile: row };
}

export async function handleSocialRequest(request, env, subPathOverride = null) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: SOCIAL_CORS_HEADERS });
  }
  if (!env || !env.VOTES_DB) {
    return socialJson({ ok: false, error: 'db_not_configured' }, 503);
  }

  const db = env.VOTES_DB;
  const salt = env.RATE_LIMIT_SALT || 'swipepanic_v2_public_salt';
  const url = new URL(request.url);
  const path = subPathOverride ?? url.pathname;
  const secret = request.headers.get('X-Panic-Secret') || '';
  const nowIso = new Date().toISOString();

  // ── 1. POST /api/friends/register ──────────────────────────────────────────
  if (request.method === 'POST' && path === '/api/friends/register') {
    const body = await readJsonBody(request);
    if (!body) return socialJson({ ok: false, error: 'invalid_json' }, 400);
    const code = normalizeCode(body.friend_code);
    if (!code) return socialJson({ ok: false, error: 'invalid_friend_code' }, 400);
    if (!secret || secret.length < 16) {
      return socialJson({ ok: false, error: 'missing_secret' }, 401);
    }

    const displayName = sanitizeDisplayName(body.display_name);
    const secretHash = await hashSecret(secret, salt);
    const existing = await db
      .prepare('SELECT friend_code, secret_hash, display_name FROM social_profiles WHERE friend_code = ?1')
      .bind(code)
      .first();

    if (!existing) {
      await db
        .prepare(
          `INSERT INTO social_profiles (friend_code, secret_hash, display_name, created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?4)`,
        )
        .bind(code, secretHash, displayName, nowIso)
        .run();
      return socialJson({
        ok: true,
        profile: { friend_code: code, display_name: displayName },
      });
    }

    if (existing.secret_hash !== secretHash) {
      return socialJson({ ok: false, error: 'invalid_secret' }, 403);
    }
    await db
      .prepare('UPDATE social_profiles SET display_name = ?1, updated_at = ?2 WHERE friend_code = ?3')
      .bind(displayName, nowIso, code)
      .run();
    return socialJson({
      ok: true,
      profile: { friend_code: code, display_name: displayName },
    });
  }

  // ── 2. GET /api/friends/state?code=PANIC-... ───────────────────────────────
  if (request.method === 'GET' && path === '/api/friends/state') {
    const code = normalizeCode(url.searchParams.get('code'));
    if (!code) return socialJson({ ok: false, error: 'invalid_friend_code' }, 400);

    const auth = await authenticateProfile(db, code, secret, salt);
    if (!auth.ok) return socialJson({ ok: false, error: auth.error }, auth.status);

    // Opportunistic cleanup of completed duels older than 14 days
    const cutoffIso = new Date(Date.now() - 14 * 24 * 3600 * 1000).toISOString();
    await db
      .prepare("DELETE FROM direct_duels WHERE status = 'completed' AND completed_at < ?1")
      .bind(cutoffIso)
      .run();

    const relRows = await db
      .prepare(
        `SELECT f.requester_code, f.addressee_code, f.status, f.updated_at,
                rp.display_name AS requester_name,
                ap.display_name AS addressee_name
         FROM friendships f
         JOIN social_profiles rp ON rp.friend_code = f.requester_code
         JOIN social_profiles ap ON ap.friend_code = f.addressee_code
         WHERE f.requester_code = ?1 OR f.addressee_code = ?1
         ORDER BY f.updated_at DESC`,
      )
      .bind(code)
      .all();

    const friends = [];
    const incomingRequests = [];
    const outgoingRequests = [];

    for (const r of relRows?.results || []) {
      const isRequester = r.requester_code === code;
      const otherCode = isRequester ? r.addressee_code : r.requester_code;
      const otherName = isRequester ? r.addressee_name : r.requester_name;
      if (r.status === 'accepted') {
        friends.push({ friend_code: otherCode, display_name: otherName });
      } else if (r.status === 'pending') {
        if (isRequester) {
          outgoingRequests.push({ friend_code: otherCode, display_name: otherName });
        } else {
          incomingRequests.push({ friend_code: otherCode, display_name: otherName });
        }
      }
    }

    const inDuelRows = await db
      .prepare(
        `SELECT d.id, d.from_code, d.to_code, d.game, d.seed, d.challenger_score,
                d.responder_score, d.challenge_code, d.status, d.created_at, d.completed_at,
                fp.display_name AS from_name, tp.display_name AS to_name
         FROM direct_duels d
         JOIN social_profiles fp ON fp.friend_code = d.from_code
         JOIN social_profiles tp ON tp.friend_code = d.to_code
         WHERE d.to_code = ?1 AND d.status = 'pending'
         ORDER BY d.created_at DESC
         LIMIT 20`,
      )
      .bind(code)
      .all();

    const outDuelRows = await db
      .prepare(
        `SELECT d.id, d.from_code, d.to_code, d.game, d.seed, d.challenger_score,
                d.responder_score, d.challenge_code, d.status, d.created_at, d.completed_at,
                fp.display_name AS from_name, tp.display_name AS to_name
         FROM direct_duels d
         JOIN social_profiles fp ON fp.friend_code = d.from_code
         JOIN social_profiles tp ON tp.friend_code = d.to_code
         WHERE d.from_code = ?1 OR (d.to_code = ?1 AND d.status = 'completed')
         ORDER BY d.created_at DESC
         LIMIT 20`,
      )
      .bind(code)
      .all();

    return socialJson({
      ok: true,
      profile: {
        friend_code: auth.profile.friend_code,
        display_name: auth.profile.display_name,
      },
      friends,
      incoming_requests: incomingRequests,
      outgoing_requests: outgoingRequests,
      incoming_duels: inDuelRows?.results || [],
      outgoing_duels: outDuelRows?.results || [],
    });
  }

  // ── 3. POST /api/friends/request ───────────────────────────────────────────
  if (request.method === 'POST' && path === '/api/friends/request') {
    const body = await readJsonBody(request);
    if (!body) return socialJson({ ok: false, error: 'invalid_json' }, 400);
    const code = normalizeCode(body.friend_code);
    const targetCode = normalizeCode(body.target_code);
    if (!code || !targetCode) {
      return socialJson({ ok: false, error: 'invalid_friend_code' }, 400);
    }
    if (code === targetCode) {
      return socialJson({ ok: false, error: 'cannot_add_self' }, 400);
    }
    const auth = await authenticateProfile(db, code, secret, salt);
    if (!auth.ok) return socialJson({ ok: false, error: auth.error }, auth.status);

    const target = await db
      .prepare('SELECT friend_code, display_name FROM social_profiles WHERE friend_code = ?1')
      .bind(targetCode)
      .first();
    if (!target) {
      return socialJson({ ok: false, error: 'user_not_found' }, 404);
    }

    const acceptedCountRow = await db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM friendships
         WHERE status = 'accepted' AND (requester_code = ?1 OR addressee_code = ?1)`,
      )
      .bind(code)
      .first();
    if (Number(acceptedCountRow?.cnt || 0) >= MAX_FRIENDS) {
      return socialJson({ ok: false, error: 'friend_limit_reached' }, 400);
    }

    const reverse = await db
      .prepare('SELECT status FROM friendships WHERE requester_code = ?1 AND addressee_code = ?2')
      .bind(targetCode, code)
      .first();
    if (reverse) {
      if (reverse.status === 'accepted') {
        return socialJson({ ok: true, status: 'already_friends', friend: target });
      }
      await db
        .prepare("UPDATE friendships SET status = 'accepted', updated_at = ?1 WHERE requester_code = ?2 AND addressee_code = ?3")
        .bind(nowIso, targetCode, code)
        .run();
      return socialJson({ ok: true, status: 'accepted', friend: target });
    }

    const forward = await db
      .prepare('SELECT status FROM friendships WHERE requester_code = ?1 AND addressee_code = ?2')
      .bind(code, targetCode)
      .first();
    if (forward) {
      return socialJson({ ok: true, status: forward.status, friend: target });
    }

    await db
      .prepare(
        `INSERT INTO friendships (requester_code, addressee_code, status, created_at, updated_at)
         VALUES (?1, ?2, 'pending', ?3, ?3)`,
      )
      .bind(code, targetCode, nowIso)
      .run();
    return socialJson({ ok: true, status: 'pending', friend: target });
  }

  // ── 4. POST /api/friends/respond ───────────────────────────────────────────
  if (request.method === 'POST' && path === '/api/friends/respond') {
    const body = await readJsonBody(request);
    if (!body) return socialJson({ ok: false, error: 'invalid_json' }, 400);
    const code = normalizeCode(body.friend_code);
    const otherCode = normalizeCode(body.other_code);
    const action = String(body.action || '').trim().toLowerCase();
    if (!code || !otherCode || !['accept', 'decline', 'remove'].includes(action)) {
      return socialJson({ ok: false, error: 'invalid_payload' }, 400);
    }
    const auth = await authenticateProfile(db, code, secret, salt);
    if (!auth.ok) return socialJson({ ok: false, error: auth.error }, auth.status);

    if (action === 'accept') {
      await db
        .prepare(
          `UPDATE friendships SET status = 'accepted', updated_at = ?1
           WHERE requester_code = ?2 AND addressee_code = ?3 AND status = 'pending'`,
        )
        .bind(nowIso, otherCode, code)
        .run();
      return socialJson({ ok: true, status: 'accepted' });
    }

    await db
      .prepare(
        `DELETE FROM friendships
         WHERE (requester_code = ?1 AND addressee_code = ?2)
            OR (requester_code = ?2 AND addressee_code = ?1)`,
      )
      .bind(code, otherCode)
      .run();
    return socialJson({ ok: true, status: 'removed' });
  }

  // ── 5. POST /api/duels/send ────────────────────────────────────────────────
  if (request.method === 'POST' && path === '/api/duels/send') {
    const body = await readJsonBody(request);
    if (!body) return socialJson({ ok: false, error: 'invalid_json' }, 400);
    const code = normalizeCode(body.friend_code);
    const toCode = normalizeCode(body.to_code);
    const game = String(body.game || '').trim().toUpperCase();
    const seed = Number(body.seed);
    const challengerScore = Number(body.challenger_score);
    const challengeCode = String(body.challenge_code || '').trim().toUpperCase();
    if (
      !code ||
      !toCode ||
      !ALLOWED_GAMES.has(game) ||
      !Number.isInteger(seed) ||
      !Number.isInteger(challengerScore) ||
      challengerScore < 0 ||
      challengerScore > 9999 ||
      challengeCode.length < 10 ||
      challengeCode.length > 64
    ) {
      return socialJson({ ok: false, error: 'invalid_payload' }, 400);
    }

    const auth = await authenticateProfile(db, code, secret, salt);
    if (!auth.ok) return socialJson({ ok: false, error: auth.error }, auth.status);

    const friendship = await db
      .prepare(
        `SELECT status FROM friendships
         WHERE status = 'accepted'
           AND ((requester_code = ?1 AND addressee_code = ?2)
             OR (requester_code = ?2 AND addressee_code = ?1))`,
      )
      .bind(code, toCode)
      .first();
    if (!friendship) {
      return socialJson({ ok: false, error: 'not_friends' }, 403);
    }

    const duelId = globalThis.crypto.randomUUID();
    await db
      .prepare(
        `INSERT INTO direct_duels (id, from_code, to_code, game, seed, challenger_score, challenge_code, status, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'pending', ?8)`,
      )
      .bind(duelId, code, toCode, game, seed, challengerScore, challengeCode, nowIso)
      .run();
    return socialJson({ ok: true, duel_id: duelId });
  }

  // ── 6. POST /api/duels/complete ────────────────────────────────────────────
  if (request.method === 'POST' && path === '/api/duels/complete') {
    const body = await readJsonBody(request);
    if (!body) return socialJson({ ok: false, error: 'invalid_json' }, 400);
    const code = normalizeCode(body.friend_code);
    const duelId = String(body.duel_id || '').trim();
    const responderScore = Number(body.responder_score);
    if (!code || !duelId || !Number.isInteger(responderScore) || responderScore < 0 || responderScore > 9999) {
      return socialJson({ ok: false, error: 'invalid_payload' }, 400);
    }

    const auth = await authenticateProfile(db, code, secret, salt);
    if (!auth.ok) return socialJson({ ok: false, error: auth.error }, auth.status);

    const duel = await db
      .prepare('SELECT id, to_code, status FROM direct_duels WHERE id = ?1')
      .bind(duelId)
      .first();
    if (!duel || duel.to_code !== code) {
      return socialJson({ ok: false, error: 'duel_not_found' }, 404);
    }
    if (duel.status === 'completed') {
      return socialJson({ ok: true, status: 'completed' });
    }

    await db
      .prepare(
        `UPDATE direct_duels
         SET responder_score = ?1, status = 'completed', completed_at = ?2
         WHERE id = ?3`,
      )
      .bind(responderScore, nowIso, duelId)
      .run();
    return socialJson({ ok: true, status: 'completed' });
  }

  // ── 7. POST /api/friends/delete-account ────────────────────────────────────
  if (request.method === 'POST' && path === '/api/friends/delete-account') {
    const body = await readJsonBody(request);
    if (!body) return socialJson({ ok: false, error: 'invalid_json' }, 400);
    const code = normalizeCode(body.friend_code);
    if (!code) return socialJson({ ok: false, error: 'invalid_friend_code' }, 400);

    const auth = await authenticateProfile(db, code, secret, salt);
    if (!auth.ok) return socialJson({ ok: false, error: auth.error }, auth.status);

    await db.prepare('DELETE FROM direct_duels WHERE from_code = ?1 OR to_code = ?1').bind(code).run();
    await db.prepare('DELETE FROM friendships WHERE requester_code = ?1 OR addressee_code = ?1').bind(code).run();
    await db.prepare('DELETE FROM social_profiles WHERE friend_code = ?1').bind(code).run();
    return socialJson({ ok: true, deleted: true });
  }

  return socialJson({ ok: false, error: 'not_found' }, 404);
}
