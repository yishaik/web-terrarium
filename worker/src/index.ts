import { DurableObject } from "cloudflare:workers";
import { getWorkspace, withWorkspace, type DurableObjectStorageLike, type WorkspaceHandle } from "@cloudflare/computer";
import { isLivingDocument, type LivingDocument } from "../../shared/document";
import { MAX_SHARE_BODY_BYTES, sanitizeShareRun } from "../../shared/share-run";

type Visibility = "public" | "private";
type Source = { title: string; url: string; description: string; domain: string };
type Brief = {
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
type Run = { query: string; provider?: "fastcrw" | "firecrawl"; mode?: "live" | "demo"; note?: string; sources: Source[]; brief?: Brief; recordedAt?: string };
type StoredRun = Omit<Run, "recordedAt"> & { recordedAt: string };
type Garden = {
  slug: string;
  title: string;
  ownerId: string;
  visibility: Visibility;
  continuousResearchEnabled?: boolean;
  createdAt: string;
  latestRun?: StoredRun;
  history?: StoredRun[];
  watchlist?: string[];
};
type GardenSummary = Pick<Garden, "slug" | "title" | "visibility" | "continuousResearchEnabled" | "createdAt" | "watchlist"> & { latestRun?: Pick<StoredRun, "query" | "recordedAt"> };
type Topic = { query: string; count: number; lastSeen: string };
type Share = { id: string; run: StoredRun; createdAt: string };
type GardenMemory = {
  latestQuery?: string;
  latestSummary?: string;
  previousSourceUrls?: string[];
  watchlist?: string[];
  hypotheses?: string[];
  openQuestions?: string[];
  lastSynthesizedAt?: string;
  watchTopicCursor?: number;
  researchCount: number;
};
type ActiveGarden = {
  slug: string;
  ownerId: string;
  continuousResearchEnabled: boolean;
  latestQuery?: string;
  lastRun?: string;
  watchlist?: string[];
};
type DocumentIndex = { latest: number; versions: number[] };

interface Env { AGENT_WORKSPACE: DurableObjectNamespace; INTERNAL_TOKEN: string; }

export class AgentWorkspace extends withWorkspace(
  class extends DurableObject {},
  (self) => ({ storage: (self as unknown as { ctx: DurableObjectState }).ctx.storage as unknown as DurableObjectStorageLike }),
) {}

function allowedSlug(slug: string) { return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) && slug.length <= 45; }
function unauthorized() { return Response.json({ error: "Unauthorized" }, { status: 401 }); }

async function readGarden(workspace: Awaited<ReturnType<typeof getWorkspace>>): Promise<Garden | null> {
  try { return JSON.parse(await workspace.fs.readFile("/garden.json", "utf8")) as Garden; }
  catch { return null; }
}

async function readMemory(workspace: Awaited<ReturnType<typeof getWorkspace>>): Promise<GardenMemory> {
  try { return JSON.parse(await workspace.fs.readFile("/memory.json", "utf8")) as GardenMemory; }
  catch { return { researchCount: 0, watchTopicCursor: 0 }; }
}

async function readDocument(workspace: Awaited<ReturnType<typeof getWorkspace>>): Promise<LivingDocument | null> {
  try {
    const parsed = JSON.parse(await workspace.fs.readFile("/document.json", "utf8"));
    return isLivingDocument(parsed) ? parsed : null;
  } catch { return null; }
}

async function readDocumentVersion(workspace: Awaited<ReturnType<typeof getWorkspace>>, version: number): Promise<LivingDocument | null> {
  try {
    const parsed = JSON.parse(await workspace.fs.readFile(`/documents/v${version}.json`, "utf8"));
    return isLivingDocument(parsed) ? parsed : null;
  } catch { return null; }
}

async function readDocumentIndex(workspace: Awaited<ReturnType<typeof getWorkspace>>): Promise<DocumentIndex> {
  try {
    const parsed = JSON.parse(await workspace.fs.readFile("/documents/index.json", "utf8")) as Partial<DocumentIndex>;
    return {
      latest: Number.isInteger(parsed.latest) ? parsed.latest as number : 0,
      versions: Array.isArray(parsed.versions) ? parsed.versions.filter((value): value is number => Number.isInteger(value) && value > 0).slice(0, 24) : [],
    };
  } catch { return { latest: 0, versions: [] }; }
}

async function writeDocument(workspace: Awaited<ReturnType<typeof getWorkspace>>, document: LivingDocument) {
  const current = await readDocument(workspace);
  if (current && document.documentVersion < current.documentVersion) {
    throw new Error("Document version would move backwards.");
  }
  await workspace.fs.mkdir("/documents", { recursive: true });
  await workspace.fs.writeFile(`/documents/v${document.documentVersion}.json`, JSON.stringify(document));
  await workspace.fs.writeFile("/document.json", JSON.stringify(document));
  const index = await readDocumentIndex(workspace);
  const versions = [document.documentVersion, ...index.versions.filter((version) => version !== document.documentVersion)]
    .sort((a, b) => b - a)
    .slice(0, 24);
  await workspace.fs.writeFile("/documents/index.json", JSON.stringify({ latest: document.documentVersion, versions } satisfies DocumentIndex));
}

async function readGardenIndex(workspace: Awaited<ReturnType<typeof getWorkspace>>): Promise<GardenSummary[]> {
  try { return JSON.parse(await workspace.fs.readFile("/gardens.json", "utf8")) as GardenSummary[]; }
  catch { return []; }
}

async function updateGardenIndex(env: Env, garden: Garden) {
  const id = env.AGENT_WORKSPACE.idFromName(`owner:${garden.ownerId}`);
  using workspace = await getWorkspace(env.AGENT_WORKSPACE.get(id) as WorkspaceHandle);
  const gardens = await readGardenIndex(workspace);
  const summary: GardenSummary = {
    slug: garden.slug,
    title: garden.title,
    visibility: garden.visibility,
    continuousResearchEnabled: garden.continuousResearchEnabled === true,
    createdAt: garden.createdAt,
    watchlist: garden.watchlist ?? [],
    latestRun: garden.latestRun ? { query: garden.latestRun.query, recordedAt: garden.latestRun.recordedAt } : undefined,
  };
  const position = gardens.findIndex((entry) => entry.slug === garden.slug);
  if (position === -1) gardens.unshift(summary); else gardens[position] = summary;
  await workspace.fs.writeFile("/gardens.json", JSON.stringify(gardens));
}

async function readActiveGardens(workspace: Awaited<ReturnType<typeof getWorkspace>>): Promise<ActiveGarden[]> {
  try { return JSON.parse(await workspace.fs.readFile("/active-gardens.json", "utf8")) as ActiveGarden[]; }
  catch { return []; }
}

async function updateActiveGardenIndex(env: Env, garden: Garden) {
  const id = env.AGENT_WORKSPACE.idFromName("active-gardens");
  using workspace = await getWorkspace(env.AGENT_WORKSPACE.get(id) as WorkspaceHandle);
  const gardens = await readActiveGardens(workspace);
  const active: ActiveGarden = {
    slug: garden.slug,
    ownerId: garden.ownerId,
    continuousResearchEnabled: garden.continuousResearchEnabled === true,
    latestQuery: garden.latestRun?.query,
    lastRun: garden.latestRun?.recordedAt,
    watchlist: garden.watchlist ?? [],
  };
  const position = gardens.findIndex((entry) => entry.slug === garden.slug);
  if (position === -1) gardens.push(active); else gardens[position] = active;
  gardens.sort((a, b) => (a.lastRun ?? "").localeCompare(b.lastRun ?? ""));
  await workspace.fs.writeFile("/active-gardens.json", JSON.stringify(gardens.slice(0, 1000)));
}

async function backfillOwnerActiveGardens(env: Env, ownerId: string, summaries: GardenSummary[]) {
  let backfilled = 0;
  for (const summary of summaries) {
    const id = env.AGENT_WORKSPACE.idFromName(`garden:${summary.slug}`);
    using workspace = await getWorkspace(env.AGENT_WORKSPACE.get(id) as WorkspaceHandle);
    const garden = await readGarden(workspace);
    if (!garden || garden.ownerId !== ownerId) continue;
    await updateActiveGardenIndex(env, garden);
    backfilled += 1;
  }
  return backfilled;
}

async function readTopics(workspace: Awaited<ReturnType<typeof getWorkspace>>): Promise<Topic[]> {
  try { return JSON.parse(await workspace.fs.readFile("/topics.json", "utf8")) as Topic[]; }
  catch { return []; }
}

async function recordTopic(env: Env, query: string) {
  const id = env.AGENT_WORKSPACE.idFromName("public-topics");
  using workspace = await getWorkspace(env.AGENT_WORKSPACE.get(id) as WorkspaceHandle);
  const topics = await readTopics(workspace);
  const normalized = query.trim().toLowerCase();
  const existing = topics.find((topic) => topic.query.toLowerCase() === normalized);
  if (existing) { existing.count += 1; existing.lastSeen = new Date().toISOString(); }
  else topics.push({ query: query.slice(0, 120), count: 1, lastSeen: new Date().toISOString() });
  topics.sort((a, b) => b.count - a.count || b.lastSeen.localeCompare(a.lastSeen));
  await workspace.fs.writeFile("/topics.json", JSON.stringify(topics.slice(0, 40)));
}

function buildMemory(garden: Garden, previous: GardenMemory, run: StoredRun): GardenMemory {
  return {
    latestQuery: run.query,
    latestSummary: run.brief?.summary ?? previous.latestSummary,
    previousSourceUrls: run.sources.map((source) => source.url).slice(0, 20),
    watchlist: garden.watchlist ?? [],
    hypotheses: run.brief?.hypotheses?.slice(0, 12) ?? previous.hypotheses ?? [],
    openQuestions: run.brief?.nextQuestions?.slice(0, 12) ?? previous.openQuestions ?? [],
    lastSynthesizedAt: run.brief?.aiModel ? run.recordedAt : previous.lastSynthesizedAt,
    watchTopicCursor: previous.watchTopicCursor ?? 0,
    researchCount: previous.researchCount + 1,
  };
}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") return Response.json({ ok: true });
    const segments = url.pathname.split("/").filter(Boolean);

    if (request.method === "GET" && url.pathname === "/topics") {
      const id = env.AGENT_WORKSPACE.idFromName("public-topics");
      using workspace = await getWorkspace(env.AGENT_WORKSPACE.get(id) as WorkspaceHandle);
      return Response.json({ topics: (await readTopics(workspace)).slice(0, 8) });
    }

    if (request.method === "GET" && url.pathname === "/active-gardens") {
      if (request.headers.get("x-internal-token") !== env.INTERNAL_TOKEN) return unauthorized();
      const limit = Math.max(1, Math.min(Number(url.searchParams.get("limit") ?? "1") || 1, 10));
      const enabledOnly = url.searchParams.get("enabledOnly") === "1";
      const id = env.AGENT_WORKSPACE.idFromName("active-gardens");
      using workspace = await getWorkspace(env.AGENT_WORKSPACE.get(id) as WorkspaceHandle);
      const actionable = (await readActiveGardens(workspace)).filter((garden) => Boolean(garden.latestQuery || garden.watchlist?.length));
      const gardens = enabledOnly ? actionable.filter((garden) => garden.continuousResearchEnabled === true) : actionable;
      return Response.json({ gardens: gardens.slice(0, limit) });
    }

    if (segments[0] === "shares") {
      const shareId = segments[1];
      if (!shareId || !/^[a-z0-9-]{8,64}$/.test(shareId)) return Response.json({ error: "Not found" }, { status: 404 });
      if (request.method === "GET" && segments.length === 2) {
        const id = env.AGENT_WORKSPACE.idFromName(`share:${shareId}`);
        using workspace = await getWorkspace(env.AGENT_WORKSPACE.get(id) as WorkspaceHandle);
        try { return Response.json(JSON.parse(await workspace.fs.readFile("/share.json", "utf8")) as Share); }
        catch { return Response.json({ error: "Not found" }, { status: 404 }); }
      }
      if (request.method === "POST" && segments.length === 2) {
        if (request.headers.get("x-internal-token") !== env.INTERNAL_TOKEN) return unauthorized();
        const declaredLength = Number(request.headers.get("content-length") ?? "0");
        if (Number.isFinite(declaredLength) && declaredLength > MAX_SHARE_BODY_BYTES) return Response.json({ error: "Share too large" }, { status: 413 });
        const text = await request.text().catch(() => "");
        if (new TextEncoder().encode(text).length > MAX_SHARE_BODY_BYTES) return Response.json({ error: "Share too large" }, { status: 413 });
        let input: Partial<Share> | null = null;
        try { input = JSON.parse(text) as Partial<Share>; } catch { input = null; }
        const run = sanitizeShareRun(input?.run);
        if (!run) return Response.json({ error: "Invalid share" }, { status: 400 });
        const id = env.AGENT_WORKSPACE.idFromName(`share:${shareId}`);
        using workspace = await getWorkspace(env.AGENT_WORKSPACE.get(id) as WorkspaceHandle);
        const share: Share = { id: shareId, createdAt: new Date().toISOString(), run: { ...run, recordedAt: run.recordedAt ?? new Date().toISOString() } };
        await workspace.fs.writeFile("/share.json", JSON.stringify(share));
        await recordTopic(env, share.run.query);
        return Response.json(share, { status: 201 });
      }
      return Response.json({ error: "Not found" }, { status: 404 });
    }

    if (segments[0] === "owners" && request.method === "GET" && segments.length === 3 && segments[2] === "gardens") {
      if (request.headers.get("x-internal-token") !== env.INTERNAL_TOKEN) return unauthorized();
      const ownerId = segments[1];
      const id = env.AGENT_WORKSPACE.idFromName(`owner:${ownerId}`);
      using workspace = await getWorkspace(env.AGENT_WORKSPACE.get(id) as WorkspaceHandle);
      const gardens = await readGardenIndex(workspace);
      const backfilled = await backfillOwnerActiveGardens(env, ownerId, gardens);
      return Response.json({ gardens, backfilled });
    }

    const slug = segments[1];
    if (segments[0] !== "gardens" || (slug && !allowedSlug(slug))) return Response.json({ error: "Not found" }, { status: 404 });
    const tokenAuthorized = request.headers.get("x-internal-token") === env.INTERNAL_TOKEN;
    const isPublicRead = request.method === "GET" && Boolean(slug) && segments.length === 2;
    const isDocumentRead = request.method === "GET" && Boolean(slug) && segments.length === 3 && segments[2] === "document";
    const isContextRead = request.method === "GET" && Boolean(slug) && segments.length === 3 && segments[2] === "context";
    const isStateRead = request.method === "GET" && Boolean(slug) && segments.length === 3 && segments[2] === "state";
    const isVersionRead = request.method === "GET" && Boolean(slug) && segments.length === 4 && segments[2] === "documents";
    if (!isPublicRead && !isDocumentRead && !tokenAuthorized) return unauthorized();

    if (request.method === "POST" && segments.length === 1) {
      const input = await request.json() as Partial<Garden>;
      if (!input.slug || !allowedSlug(input.slug) || !input.title || !input.ownerId) return Response.json({ error: "Invalid garden" }, { status: 400 });
      const id = env.AGENT_WORKSPACE.idFromName(`garden:${input.slug}`);
      using workspace = await getWorkspace(env.AGENT_WORKSPACE.get(id) as WorkspaceHandle);
      if (await readGarden(workspace)) return Response.json({ error: "That garden URL is already taken." }, { status: 409 });
      const garden: Garden = {
        slug: input.slug,
        title: input.title.slice(0, 80),
        ownerId: input.ownerId,
        visibility: input.visibility === "private" ? "private" : "public",
        continuousResearchEnabled: false,
        createdAt: new Date().toISOString(),
        history: [],
        watchlist: [],
      };
      await workspace.fs.writeFile("/garden.json", JSON.stringify(garden));
      await workspace.fs.writeFile("/memory.json", JSON.stringify({ researchCount: 0, watchTopicCursor: 0 } satisfies GardenMemory));
      await updateGardenIndex(env, garden);
      await updateActiveGardenIndex(env, garden);
      return Response.json(garden, { status: 201 });
    }

    if (!slug) return Response.json({ error: "Not found" }, { status: 404 });
    const id = env.AGENT_WORKSPACE.idFromName(`garden:${slug}`);
    using workspace = await getWorkspace(env.AGENT_WORKSPACE.get(id) as WorkspaceHandle);
    const garden = await readGarden(workspace);
    if (!garden) return Response.json({ error: "Not found" }, { status: 404 });

    if (isPublicRead) {
      if (garden.visibility !== "public") return Response.json({ error: "Not found" }, { status: 404 });
      return Response.json(garden);
    }

    if (isDocumentRead) {
      if (garden.visibility !== "public" && !tokenAuthorized) return Response.json({ error: "Not found" }, { status: 404 });
      const document = await readDocument(workspace);
      return document ? Response.json({ document }) : Response.json({ error: "Not found" }, { status: 404 });
    }

    if (isContextRead) {
      if (!tokenAuthorized) return unauthorized();
      return Response.json({
        garden: {
          slug: garden.slug,
          title: garden.title,
          ownerId: garden.ownerId,
          visibility: garden.visibility,
          continuousResearchEnabled: garden.continuousResearchEnabled === true,
          watchlist: garden.watchlist ?? [],
        },
        memory: await readMemory(workspace),
      });
    }

    if (isStateRead) {
      if (!tokenAuthorized) return unauthorized();
      return Response.json({ garden, memory: await readMemory(workspace), document: await readDocument(workspace) });
    }

    if (isVersionRead) {
      if (!tokenAuthorized) return unauthorized();
      const version = Number(segments[3]);
      if (!Number.isInteger(version) || version < 1) return Response.json({ error: "Invalid document version" }, { status: 400 });
      const document = await readDocumentVersion(workspace, version);
      return document ? Response.json({ document }) : Response.json({ error: "Not found" }, { status: 404 });
    }

    if (request.method === "PUT" && segments.length === 3 && segments[2] === "document") {
      const input = await request.json() as { ownerId?: string; document?: unknown };
      if (!input.ownerId || input.ownerId !== garden.ownerId) return Response.json({ error: "Forbidden" }, { status: 403 });
      if (!isLivingDocument(input.document) || input.document.gardenSlug !== garden.slug) return Response.json({ error: "Invalid LivingDocument" }, { status: 400 });
      try { await writeDocument(workspace, input.document); }
      catch (error) { return Response.json({ error: error instanceof Error ? error.message : "Could not store document" }, { status: 409 }); }
      return Response.json({ document: input.document });
    }

    if (request.method === "PATCH" && segments.length === 2) {
      const input = await request.json() as { ownerId?: string; visibility?: Visibility; continuousResearchEnabled?: boolean };
      if (!input.ownerId || input.ownerId !== garden.ownerId) return Response.json({ error: "Forbidden" }, { status: 403 });
      let changed = false;
      if (input.visibility === "public" || input.visibility === "private") {
        garden.visibility = input.visibility;
        changed = true;
      }
      if (typeof input.continuousResearchEnabled === "boolean") {
        garden.continuousResearchEnabled = input.continuousResearchEnabled;
        changed = true;
      }
      if (!changed) return Response.json({ error: "No supported garden setting was provided." }, { status: 400 });
      await workspace.fs.writeFile("/garden.json", JSON.stringify(garden));
      await updateGardenIndex(env, garden);
      await updateActiveGardenIndex(env, garden);
      return Response.json(garden);
    }

    if (request.method === "POST" && segments[2] === "runs" && segments.length === 3) {
      const input = await request.json() as Run & { ownerId?: string; continuousResearch?: boolean };
      if (!input.ownerId || input.ownerId !== garden.ownerId || !input.query || !Array.isArray(input.sources)) return Response.json({ error: "Invalid run" }, { status: 400 });
      if (input.continuousResearch && garden.continuousResearchEnabled !== true) return Response.json({ error: "Continuous research is not enabled for this garden." }, { status: 409 });
      const previousUrls = new Set(garden.latestRun?.sources.map((source) => source.url) ?? []);
      const newSources = input.sources.filter((source) => !previousUrls.has(source.url)).length;
      const run: StoredRun = { query: input.query.slice(0, 240), provider: input.provider, mode: input.mode, note: input.note, sources: input.sources.slice(0, 12), brief: input.brief ? { ...input.brief, newSources } : undefined, recordedAt: new Date().toISOString() };
      await workspace.fs.mkdir("/runs", { recursive: true });
      await workspace.fs.mkdir("/reports", { recursive: true });
      const runId = crypto.randomUUID();
      await workspace.fs.writeFile(`/runs/${runId}.json`, JSON.stringify(run));
      await workspace.fs.writeFile(`/reports/${run.recordedAt.replace(/[:.]/g, "-")}-${runId}.json`, JSON.stringify({
        query: run.query,
        summary: run.brief?.summary,
        takeaway: run.brief?.executiveSummary?.takeaway,
        citations: run.brief?.citations ?? [],
        hypotheses: run.brief?.hypotheses ?? [],
        nextQuestions: run.brief?.nextQuestions ?? [],
        changeSummary: run.brief?.changeSummary,
        recordedAt: run.recordedAt,
      }));
      garden.latestRun = run;
      garden.history = [run, ...(garden.history ?? [])].slice(0, 12);
      const previousMemory = await readMemory(workspace);
      const memory = buildMemory(garden, previousMemory, run);
      if (input.continuousResearch) {
        const topicCount = garden.watchlist?.length ?? 0;
        memory.watchTopicCursor = topicCount > 0 ? ((previousMemory.watchTopicCursor ?? 0) + 1) % topicCount : 0;
      }
      await workspace.fs.writeFile("/memory.json", JSON.stringify(memory));
      await workspace.fs.writeFile("/garden.json", JSON.stringify(garden));
      await updateGardenIndex(env, garden);
      await updateActiveGardenIndex(env, garden);
      if (garden.visibility === "public") await recordTopic(env, run.query);
      return Response.json({ ok: true, run, memory });
    }

    if (request.method === "POST" && segments[2] === "watchlist" && segments.length === 3) {
      const input = await request.json() as { ownerId?: string; query?: string };
      const query = input.query?.trim();
      if (!input.ownerId || input.ownerId !== garden.ownerId || !query || query.length > 240) return Response.json({ error: "Invalid watch topic" }, { status: 400 });
      const current = garden.watchlist ?? [];
      garden.watchlist = current.includes(query) ? current : [query, ...current].slice(0, 12);
      const memory = await readMemory(workspace);
      memory.watchlist = garden.watchlist;
      memory.watchTopicCursor = garden.watchlist.length ? (memory.watchTopicCursor ?? 0) % garden.watchlist.length : 0;
      await workspace.fs.writeFile("/memory.json", JSON.stringify(memory));
      await workspace.fs.writeFile("/garden.json", JSON.stringify(garden));
      await updateGardenIndex(env, garden);
      await updateActiveGardenIndex(env, garden);
      return Response.json({ watchlist: garden.watchlist });
    }

    return Response.json({ error: "Not found" }, { status: 404 });
  },
} satisfies ExportedHandler<Env>;
