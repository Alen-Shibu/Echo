import { getRedisClient } from "./redis.js";

// Atomic fixed-window counter in Redis.
// Why a Lua script instead of separate `INCR` + `EXPIRE` calls?
// If Node crashed right after `INCR` returned 1 and before `EXPIRE` ran,
// the key would live forever with TTL = -1 and permanently block the user.
// Redis executes Lua scripts atomically in a single step, eliminating that race.
const RATE_LIMIT_LUA = `
local current = redis.call("INCR", KEYS[1])
if current == 1 then
  redis.call("EXPIRE", KEYS[1], tonumber(ARGV[1]))
end
local ttl = redis.call("TTL", KEYS[1])
if ttl == -1 then
  redis.call("EXPIRE", KEYS[1], tonumber(ARGV[1]))
  ttl = tonumber(ARGV[1])
end
return { current, ttl }
`;

// In-memory fallback used ONLY when REDIS_URL is not configured.
// Maps key -> { count, expiresAtMs }
const memoryCounters = new Map();

/**
 * Checks and increments a Redis-backed fixed-window rate limit counter.
 *
 * @param {object} params
 * @param {string} params.key - Unique bucket key (e.g., `ratelimit:msg:user:<id>`)
 * @param {number} params.max - Maximum allowed actions in the window
 * @param {number} params.windowSec - Window length / Redis TTL in seconds
 * @returns {Promise<{ allowed: boolean, limit: number, remaining: number, retryAfterSec: number }>}
 */
export async function checkRateLimit({ key, max, windowSec }) {
  const redis = getRedisClient();

  if (redis) {
    const [countRaw, ttlRaw] = await redis.eval(RATE_LIMIT_LUA, {
      keys: [key],
      arguments: [String(windowSec)],
    });

    const count = Number(countRaw);
    const retryAfterSec = Math.max(1, Number(ttlRaw) || windowSec);
    const remaining = Math.max(0, max - count);

    return {
      allowed: count <= max,
      limit: max,
      remaining,
      retryAfterSec,
    };
  }

  // Single-instance in-memory fallback when Redis is unavailable
  const now = Date.now();
  const existing = memoryCounters.get(key);

  if (!existing || existing.expiresAtMs <= now) {
    memoryCounters.set(key, { count: 1, expiresAtMs: now + windowSec * 1000 });
    return {
      allowed: true,
      limit: max,
      remaining: Math.max(0, max - 1),
      retryAfterSec: windowSec,
    };
  }

  existing.count += 1;
  const retryAfterSec = Math.max(1, Math.ceil((existing.expiresAtMs - now) / 1000));

  return {
    allowed: existing.count <= max,
    limit: max,
    remaining: Math.max(0, max - existing.count),
    retryAfterSec,
  };
}
