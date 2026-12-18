import { NextResponse } from "next/server";
import { enforceRateLimit, rateLimitHeaders } from "@/lib/rate-limit";
import { workerRequest } from "@/lib/worker";
import { MAX_SHARE_BODY_BYTES, sanitizeShareRun } from "@/shared/share-run";

export async function POST(request: Request) {
  // Unauthenticated and stored in Durable Objects: rate-limit and bound size.
  const limit = enforceRateLimit(request, "shares", 10);
  if (!limit.allowed) {
    return NextResponse.json({ error: "Too many share links. Please wait a minute and try again." }, { status: 429, headers: rateLimitHeaders(limit) });
  }
  const declaredLength = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declaredLength) && declaredLength > MAX_SHARE_BODY_BYTES) {
    return NextResponse.json({ error: "That research result is too large to share." }, { status: 413 });
  }
  const text = await request.text().catch(() => "");
  if (new TextEncoder().encode(text).length > MAX_SHARE_BODY_BYTES) {
    return NextResponse.json({ error: "That research result is too large to share." }, { status: 413 });
  }
  let body: { run?: unknown } | null = null;
  try { body = JSON.parse(text) as { run?: unknown }; } catch { body = null; }
  const run = sanitizeShareRun(body?.run);
  if (!run) return NextResponse.json({ error: "Choose a research result to share." }, { status: 400 });
  const id = crypto.randomUUID();
  try {
    await workerRequest(`/shares/${id}`, { method: "POST", body: JSON.stringify({ run }) });
    return NextResponse.json({ id, url: new URL(`/s/${id}`, request.url).toString() }, { status: 201 });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Could not create a share link." }, { status: 503 });
  }
}
