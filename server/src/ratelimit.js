// Simple in-memory per-IP rate limiter. One Render instance, so a Map is enough.

export function createRateLimiter({ limit = 10, windowMs = 60 * 60 * 1000, now = () => Date.now() } = {}) {
  const hits = new Map();

  function middleware(req, res, next) {
    const key = req.ip || req.socket?.remoteAddress || 'unknown';
    const t = now();
    const list = (hits.get(key) || []).filter((ts) => t - ts < windowMs);
    if (list.length >= limit) {
      const retryAfterSec = Math.max(1, Math.ceil((list[0] + windowMs - t) / 1000));
      res.set('Retry-After', String(retryAfterSec));
      return res.status(429).json({
        error: {
          code: 'RATE_LIMITED',
          message: `Too many uploads from your network. Try again in ${Math.ceil(retryAfterSec / 60)} minute(s).`,
          retryAfterSeconds: retryAfterSec,
        },
      });
    }
    list.push(t);
    hits.set(key, list);

    // Small cleanup so the Map does not grow forever.
    if (hits.size > 5000) {
      for (const [ip, stamps] of hits) {
        if (!stamps.some((ts) => t - ts < windowMs)) hits.delete(ip);
      }
    }
    return next();
  }

  middleware.reset = () => hits.clear();
  return middleware;
}
