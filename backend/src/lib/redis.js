import { createClient } from "redis";

let pubClient = null;
let subClient = null;

/**
 * Connects Redis pub/sub clients used by both:
 * 1. `@socket.io/redis-adapter` (cross-instance Socket.IO broadcast & room routing)
 * 2. Shared application state (presence ZSET in Feature 2, rate limits in Feature 3)
 *
 * Why two clients?
 * In Redis, once a connection enters pub/sub SUBSCRIBE mode (`subClient`), it can only
 * execute pub/sub commands. A separate `pubClient` handles PUBLISH and normal commands
 * like ZADD, ZRANGE, INCR, and EXPIRE.
 */
export async function connectRedis() {
  const redisUrl = process.env.REDIS_URL;
  if (!redisUrl) {
    console.warn(
      "[Redis] REDIS_URL is not set — running in single-instance in-memory fallback mode."
    );
    return { pubClient: null, subClient: null };
  }

  pubClient = createClient({ url: redisUrl });
  subClient = pubClient.duplicate();

  // Always attach "error" listeners so transient network drops don't throw uncaught exceptions
  pubClient.on("error", (err) => {
    console.error("[Redis pubClient] Error:", err.message);
  });
  subClient.on("error", (err) => {
    console.error("[Redis subClient] Error:", err.message);
  });

  await Promise.all([pubClient.connect(), subClient.connect()]);
  console.log("[Redis] Connected (pubClient + subClient)");

  return { pubClient, subClient };
}

export function getRedisClient() {
  return pubClient?.isReady ? pubClient : null;
}

export async function disconnectRedis() {
  const tasks = [];
  if (pubClient?.isOpen) tasks.push(pubClient.quit());
  if (subClient?.isOpen) tasks.push(subClient.quit());
  await Promise.allSettled(tasks);
}
