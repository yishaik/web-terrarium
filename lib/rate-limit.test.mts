import assert from "node:assert/strict";
import test from "node:test";
import { checkRateLimit, clientIp, resetRateLimits } from "./rate-limit.ts";
import { sanitizeShareRun } from "../shared/share-run.ts";

test("rate limiter allows up to the limit then blocks with retry-after", () => {
  resetRateLimits();
  const now = 1_000_000;
  for (let i = 0; i < 5; i += 1) {
    assert.equal(checkRateLimit("research:1.2.3.4", 5, 60_000, now).allowed, true);
  }
  const blocked = checkRateLimit("research:1.2.3.4", 5, 60_000, now);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.remaining, 0);
  assert.ok(blocked.retryAfterSeconds > 0 && blocked.retryAfterSeconds <= 60);
});

test("rate limiter windows reset and keys are independent", () => {
  resetRateLimits();
  const now = 2_000_000;
  assert.equal(checkRateLimit("ask:a", 1, 60_000, now).allowed, true);
  assert.equal(checkRateLimit("ask:a", 1, 60_000, now).allowed, false);
  assert.equal(checkRateLimit("ask:b", 1, 60_000, now).allowed, true);
  assert.equal(checkRateLimit("ask:a", 1, 60_000, now + 60_001).allowed, true);
});

test("clientIp prefers first x-forwarded-for entry", () => {
  const request = new Request("https://example.com", {
    headers: { "x-forwarded-for": "203.0.113.7, 10.0.0.1", "x-real-ip": "198.51.100.2" },
  });
  assert.equal(clientIp(request), "203.0.113.7");
  assert.equal(clientIp(new Request("https://example.com")), "unknown");
});

const validRun = {
  query: "durable agents",
  provider: "fastcrw",
  mode: "live",
  note: "Fresh results.",
  sources: [{ title: "A source", url: "https://example.com/a", description: "About agents.", domain: "example.com" }],
  brief: {
    headline: "Agents",
    summary: "A summary.",
    highlights: [{ title: "Point", detail: "Detail." }],
    executiveSummary: { takeaway: "Takeaway.", points: [{ title: "Point", detail: "Detail." }] },
    citations: [{ claim: "Claim.", url: "https://example.com/a" }],
    hypotheses: ["Maybe."],
    nextQuestions: ["What next?"],
  },
};

test("sanitizeShareRun accepts a normal run and strips unknown fields", () => {
  const sanitized = sanitizeShareRun({ ...validRun, evil: "x".repeat(10_000) });
  assert.ok(sanitized);
  assert.equal(sanitized.query, "durable agents");
  assert.equal((sanitized as Record<string, unknown>).evil, undefined);
});

test("sanitizeShareRun rejects oversized or malformed payloads", () => {
  assert.equal(sanitizeShareRun(null), null);
  assert.equal(sanitizeShareRun({ ...validRun, query: "x".repeat(241) }), null);
  assert.equal(sanitizeShareRun({ ...validRun, sources: Array(13).fill(validRun.sources[0]) }), null);
  assert.equal(
    sanitizeShareRun({ ...validRun, sources: [{ ...validRun.sources[0], description: "x".repeat(1001) }] }),
    null,
  );
  assert.equal(
    sanitizeShareRun({ ...validRun, brief: { ...validRun.brief, summary: "x".repeat(3001) } }),
    null,
  );
  assert.equal(sanitizeShareRun({ ...validRun, provider: "other" }), null);
});
