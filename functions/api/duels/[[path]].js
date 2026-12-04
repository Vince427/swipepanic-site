import { SOCIAL_CORS_HEADERS, handleSocialRequest } from '../_lib/social_core.js';

export function onRequestOptions() {
  return new Response(null, { status: 204, headers: SOCIAL_CORS_HEADERS });
}

export function onRequestGet(context) {
  return handleSocialRequest(context.request, context.env);
}

export function onRequestPost(context) {
  return handleSocialRequest(context.request, context.env);
}
