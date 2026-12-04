import { CORS_HEADERS, handleVotesRequest } from './_lib/votes_core.js';

export function onRequestOptions() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export function onRequestPost(context) {
  return handleVotesRequest(context.request, context.env);
}
