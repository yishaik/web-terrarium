/**
 * Validation/sanitization for share payloads, shared by the Next.js
 * /api/shares route and the Cloudflare Worker share handler.
 *
 * Shares are created unauthenticated and stored in Durable Objects, so the
 * payload must be bounded: known fields only, capped counts and lengths.
 * Oversized input is rejected (null) rather than silently truncated, so a
 * legitimate client bug surfaces instead of storing a mangled run.
 * Caps are generous relative to what research() actually produces
 * (<=6 sources, title <=100, description <=230, summary <=1400).
 */

export type ShareSource = { title: string; url: string; description: string; domain: string };

export type ShareBrief = {
  headline: string;
  summary: string;
  highlights: Array<{ title: string; detail: string }>;
  executiveSummary?: { takeaway: string; points: Array<{ title: string; detail: string }> };
  citations?: Array<{ claim: string; url: string }>;
  hypotheses?: string[];
  nextQuestions?: string[];
  changeSummary?: string;
  aiModel?: string;
  newSources?: number;
};

export type ShareRun = {
  query: string;
  provider?: "fastcrw" | "firecrawl";
  mode?: "live" | "demo";
  note?: string;
  sources: ShareSource[];
  brief?: ShareBrief;
  contextQuery?: string;
  recordedAt?: string;
};

export const MAX_SHARE_SOURCES = 12;
/** Reject share request bodies larger than this before parsing/storing. */
export const MAX_SHARE_BODY_BYTES = 64 * 1024;

function cappedString(value: unknown, max: number): string | null {
  return typeof value === "string" && value.length <= max ? value : null;
}

function optionalCappedString(value: unknown, max: number): string | undefined | null {
  if (value === undefined) return undefined;
  return cappedString(value, max);
}

function pointArray(value: unknown, maxItems: number): Array<{ title: string; detail: string }> | null {
  if (!Array.isArray(value) || value.length > maxItems) return null;
  const points: Array<{ title: string; detail: string }> = [];
  for (const item of value) {
    if (!item || typeof item !== "object") return null;
    const title = cappedString((item as Record<string, unknown>).title, 200);
    const detail = cappedString((item as Record<string, unknown>).detail, 1500);
    if (title === null || detail === null) return null;
    points.push({ title, detail });
  }
  return points;
}

function stringArray(value: unknown, maxItems: number, maxLength: number): string[] | undefined | null {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > maxItems) return null;
  const items: string[] = [];
  for (const item of value) {
    const text = cappedString(item, maxLength);
    if (text === null) return null;
    items.push(text);
  }
  return items;
}

function sanitizeBrief(value: unknown): ShareBrief | undefined | null {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const headline = cappedString(raw.headline, 300);
  const summary = cappedString(raw.summary, 3000);
  const highlights = pointArray(raw.highlights, 12);
  if (headline === null || summary === null || highlights === null) return null;

  let executiveSummary: ShareBrief["executiveSummary"];
  if (raw.executiveSummary !== undefined) {
    if (!raw.executiveSummary || typeof raw.executiveSummary !== "object") return null;
    const exec = raw.executiveSummary as Record<string, unknown>;
    const takeaway = cappedString(exec.takeaway, 2000);
    const points = pointArray(exec.points, 12);
    if (takeaway === null || points === null) return null;
    executiveSummary = { takeaway, points };
  }

  let citations: ShareBrief["citations"];
  if (raw.citations !== undefined) {
    if (!Array.isArray(raw.citations) || raw.citations.length > 20) return null;
    citations = [];
    for (const item of raw.citations) {
      if (!item || typeof item !== "object") return null;
      const claim = cappedString((item as Record<string, unknown>).claim, 800);
      const url = cappedString((item as Record<string, unknown>).url, 2048);
      if (claim === null || url === null) return null;
      citations.push({ claim, url });
    }
  }

  const hypotheses = stringArray(raw.hypotheses, 12, 500);
  const nextQuestions = stringArray(raw.nextQuestions, 12, 500);
  const changeSummary = optionalCappedString(raw.changeSummary, 1000);
  const aiModel = optionalCappedString(raw.aiModel, 100);
  if (hypotheses === null || nextQuestions === null || changeSummary === null || aiModel === null) return null;
  const newSources = raw.newSources === undefined
    ? undefined
    : typeof raw.newSources === "number" && Number.isFinite(raw.newSources) && raw.newSources >= 0 && raw.newSources <= 1000
      ? raw.newSources
      : null;
  if (newSources === null) return null;

  return { headline, summary, highlights, executiveSummary, citations, hypotheses, nextQuestions, changeSummary, aiModel, newSources };
}

/** Returns a sanitized run with only known, bounded fields, or null if invalid/oversized. */
export function sanitizeShareRun(value: unknown): ShareRun | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const query = cappedString(raw.query, 240);
  if (!query || !query.trim()) return null;
  if (!Array.isArray(raw.sources) || raw.sources.length > MAX_SHARE_SOURCES) return null;

  const sources: ShareSource[] = [];
  for (const item of raw.sources) {
    if (!item || typeof item !== "object") return null;
    const record = item as Record<string, unknown>;
    const title = cappedString(record.title, 200);
    const url = cappedString(record.url, 2048);
    const description = cappedString(record.description, 1000);
    const domain = cappedString(record.domain, 255);
    if (title === null || url === null || description === null || domain === null) return null;
    sources.push({ title, url, description, domain });
  }

  const provider = raw.provider === undefined ? undefined
    : raw.provider === "fastcrw" || raw.provider === "firecrawl" ? raw.provider : null;
  const mode = raw.mode === undefined ? undefined
    : raw.mode === "live" || raw.mode === "demo" ? raw.mode : null;
  if (provider === null || mode === null) return null;

  const note = optionalCappedString(raw.note, 1000);
  const contextQuery = optionalCappedString(raw.contextQuery, 240);
  const recordedAt = optionalCappedString(raw.recordedAt, 64);
  const brief = sanitizeBrief(raw.brief);
  if (note === null || contextQuery === null || recordedAt === null || brief === null) return null;

  return { query, provider, mode, note, sources, brief, contextQuery, recordedAt };
}
