import { checkRateLimit } from "../lib/rateLimit.js";

const DEFAULT_MAX_MESSAGES = Number(process.env.MESSAGE_RATE_LIMIT_MAX) || 5;
const DEFAULT_WINDOW_SEC = Number(process.env.MESSAGE_RATE_LIMIT_WINDOW_SEC) || 5;

/**
 * Express middleware that rate-limits message sends per authenticated user
 * using a Redis counter with TTL.
 */
export async function messageRateLimiter(req, res, next) {
  try {
    const userId = req.user?._id?.toString();
    if (!userId) return next();

    const result = await checkRateLimit({
      key: `ratelimit:message:user:${userId}`,
      max: DEFAULT_MAX_MESSAGES,
      windowSec: DEFAULT_WINDOW_SEC,
    });

    res.set("X-RateLimit-Limit", String(result.limit));
    res.set("X-RateLimit-Remaining", String(result.remaining));
    res.set("X-RateLimit-Reset", String(result.retryAfterSec));

    if (!result.allowed) {
      res.set("Retry-After", String(result.retryAfterSec));
      return res.status(429).json({
        message: `You're sending messages too fast. Please wait ${result.retryAfterSec}s before trying again.`,
        retryAfter: result.retryAfterSec,
      });
    }

    next();
  } catch (error) {
    // Fail open on unexpected Redis errors so a cache outage doesn't block all chat traffic
    console.error("Rate limiter error (failing open):", error);
    next();
  }
}
