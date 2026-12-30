'use strict';
// Only the live site may touch live licences or live payments. Vercel test versions receive the same
// database settings, so everything that is not "production" needs its own database
// (UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN) and can only use PayPal's sandbox.
const isLive = env => env.VERCEL_ENV === 'production';
const host = url => { try { return new URL(url).hostname; } catch { return ''; } };

function database(env) {
  // The address and token always come from the same pair.
  if (env.UPSTASH_REDIS_REST_URL) {
    // The live address entered by mistake in a test version is refused too.
    if (!isLive(env) && host(env.UPSTASH_REDIS_REST_URL) === host(env.KV_REST_API_URL)) return {};
    return { url: env.UPSTASH_REDIS_REST_URL, token: env.UPSTASH_REDIS_REST_TOKEN };
  }
  if (!isLive(env)) return {};
  return { url: env.KV_REST_API_URL, token: env.KV_REST_API_TOKEN };
}
const paypalMode = env => env.PAYPAL_ENV === 'live' && isLive(env) ? 'live' : 'sandbox';

module.exports = { database, paypalMode };
