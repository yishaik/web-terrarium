import { NextResponse } from "next/server";
import { answerLivingDocumentQuestion } from "@/lib/document/ask";
import { loadPublicLivingDocument } from "@/lib/document/load";
import { enforceRateLimit, rateLimitHeaders } from "@/lib/rate-limit";

export const runtime = "nodejs";
export const maxDuration = 30;

export async function POST(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  // Public AI Q&A: cap per-IP so a loop cannot drain AI quota.
  const limit = enforceRateLimit(request, "ask", 20);
  if (!limit.allowed) {
    return NextResponse.json({ error: "Too many questions. Please wait a minute and try again." }, { status: 429, headers: rateLimitHeaders(limit) });
  }
  const body = await request.json().catch(() => null) as { question?: unknown } | null;
  const question = typeof body?.question === "string" ? body.question.trim() : "";
  if (!question || question.length > 320) return NextResponse.json({ error: "Ask a question of up to 320 characters." }, { status: 400 });

  const loaded = await loadPublicLivingDocument(slug).catch(() => null);
  if (!loaded) return NextResponse.json({ error: "Living document not found." }, { status: 404 });

  const token = request.headers.get("x-vercel-oidc-token") || process.env.VERCEL_OIDC_TOKEN || process.env.AI_GATEWAY_API_KEY;
  const answer = await answerLivingDocumentQuestion({ question, document: loaded.document, token });
  return NextResponse.json(answer, { headers: { "cache-control": "no-store" } });
}
