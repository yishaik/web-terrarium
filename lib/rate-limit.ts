/**
 * In-memory fixed-window rate limiter for public, quota-burning endpoints.
 *
 * Limitation: state lives in this server instance's memory. On serverless
 * platforms each warm instance keeps its own counters, so the effective
 * limit is (limit x live instances) and counters reset on cold starts.
 * This is an abuse guardrail that stops a single client from draining
 * crawler/AI/storage quotas in a loop — it is not a distributed quota
 * system. Move to a shared store (e.g. Upstash/Cloudflare) if hard
 * global limits are ever required.
 */

export type RateLimitResult = {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSeconds: number;
};

type Bucket = { count: number; resetAt: number };

const buckets = new Map<string, Bucket>();
const MAX_BUCKETS = 10_000;

function prune(now: number) {
  for (const [key, bucket] of buckets) {
    if (bucket.resetAt <= now) buckets.delete(key);
  }
  // Hard cap so a flood of distinct keys cannot grow memory unboundedly.
  while (buckets.size > MAX_BUCKETS) {
    const oldest = buckets.keys().next().value;
    if (oldest === undefined) break;
    buckets.delete(oldest);
  }
}

export function checkRateLimit(
  key: string,
  limit: number,
  windowMs = 60_000,
  now = Date.now(),
): RateLimitResult {
  let bucket = buckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    if (buckets.size >= MAX_BUCKETS) prune(now);
    bucket = { count: 0, resetAt: now + windowMs };
    buckets.set(key, bucket);
  }
  bucket.count += 1;
  const allowed = bucket.count <= limit;
  return {
    allowed,
    limit,
    remaining: Math.max(0, limit - bucket.count),
    retryAfterSeconds: allowed ? 0 : Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)),
  };
}

export function clientIp(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first.slice(0, 64);
  }
  const realIp = request.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp.slice(0, 64);
  return "unknown";
}

/** Returns a result the route can turn into a 429 when `allowed` is false. */
export function enforceRateLimit(request: Request, bucket: string, limit: number, windowMs = 60_000): RateLimitResult {
  return checkRateLimit(`${bucket}:${clientIp(request)}`, limit, windowMs);
}

export function rateLimitHeaders(result: RateLimitResult): Record<string, string> {
  return {
    "retry-after": String(result.retryAfterSeconds),
    "x-ratelimit-limit": String(result.limit),
    "x-ratelimit-remaining": String(result.remaining),
  };
}

/** Test helper: clears all counters. */
export function resetRateLimits() {
  buckets.clear();
}
