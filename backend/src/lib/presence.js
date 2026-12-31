import { getRedisClient } from "./redis.js";

const PRESENCE_ZSET_KEY = "presence:sockets";
// Heartbeat every 20s from clients; expire sockets after 45s of silence (>2x heartbeat interval)
// so a single delayed packet never causes false offline flickers.
export const PRESENCE_TTL_MS = 45_000;

// Fallback store used ONLY when REDIS_URL is not configured (local single-instance dev).
// Maps `${userId}|${socketId}` -> expiresAtMs
const memoryPresence = new Map();

function makeMember(userId, socketId) {
  return `${userId}|${socketId}`;
}

function extractUserIds(members) {
  const userIds = new Set();
  for (const member of members) {
    // Use lastIndexOf so userId extraction is safe regardless of socketId characters
    const sepIndex = member.lastIndexOf("|");
    if (sepIndex > 0) {
      userIds.add(member.slice(0, sepIndex));
    }
  }
  return Array.from(userIds);
}

/**
 * Registers or refreshes a socket's presence TTL in Redis.
 *
 * Why store per-socket members (`userId|socketId`) in a Sorted Set (ZSET)?
 * 1. Multi-tab safe: closing Tab 1 only removes Tab 1's socket entry; the user stays online
 *    while Tab 2 is still connected.
 * 2. Crash safe: if a server instance dies abruptly without firing `disconnect`, the socket's
 *    expiration score stops refreshing and gets pruned automatically after PRESENCE_TTL_MS.
 * 3. Reconnect-race safe: a stale socket disconnecting only removes its own `socketId`,
 *    never a newly opened socket for the same user.
 */
export async function markSocketOnline(userId, socketId) {
  if (!userId || !socketId) return;
  const expiresAt = Date.now() + PRESENCE_TTL_MS;
  const member = makeMember(userId, socketId);

  const redis = getRedisClient();
  if (redis) {
    await redis.zAdd(PRESENCE_ZSET_KEY, { score: expiresAt, value: member });
    return;
  }

  memoryPresence.set(member, expiresAt);
}

/**
 * Removes a specific socket on clean disconnect.
 */
export async function markSocketOffline(userId, socketId) {
  if (!userId || !socketId) return;
  const member = makeMember(userId, socketId);

  const redis = getRedisClient();
  if (redis) {
    await redis.zRem(PRESENCE_ZSET_KEY, member);
    return;
  }

  memoryPresence.delete(member);
}

/**
 * Prunes any expired socket heartbeats and returns the count removed.
 * Only the instance that actually removes >= 1 expired entry needs to broadcast "onlineUsers".
 */
export async function pruneExpiredPresence() {
  const now = Date.now();
  const redis = getRedisClient();

  if (redis) {
    return await redis.zRemRangeByScore(PRESENCE_ZSET_KEY, "-inf", now);
  }

  let removed = 0;
  for (const [member, expiresAt] of memoryPresence.entries()) {
    if (expiresAt <= now) {
      memoryPresence.delete(member);
      removed += 1;
    }
  }
  return removed;
}

/**
 * Returns the deduplicated list of currently online user IDs across all server instances.
 */
export async function getOnlineUserIds() {
  await pruneExpiredPresence();

  const redis = getRedisClient();
  if (redis) {
    const members = await redis.zRange(PRESENCE_ZSET_KEY, 0, -1);
    return extractUserIds(members);
  }

  return extractUserIds(memoryPresence.keys());
}
