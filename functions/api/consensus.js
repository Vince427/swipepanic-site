import { CORS_HEADERS, handleConsensusRequest } from './_lib/votes_core.js';

export function onRequestOptions() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export function onRequestGet(context) {
  return handleConsensusRequest(context.request, context.env);
}
