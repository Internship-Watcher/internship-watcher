import type { NextRequest } from "next/server";
import { POSTED, parseFilters } from "@/lib/feed";
import { selectFeed } from "@/lib/feed-selection";
import { userCompanies } from "@/lib/companies";
import { readFeedIndex } from "@/lib/posting-index";
import { reopenSeen } from "@/lib/listing-status";
import { publicFeed } from "@/lib/public-feed";
import { createClient, createViewerClient } from "@/lib/supabase/server";
import { createRateLimiter, rejectIfLimited } from "@/lib/rate-limit";
import { readBounded } from "@/lib/read-bounded";
import { lateWatchFrom, lateWatchHits, pageWatchHits } from "@/lib/watch-poll";
import { postingKind } from "@/lib/job-kind";
import { roleId } from "@/lib/feed-groups";
import { identityFilters } from "@/lib/feed-tracking";
import { cleanListing } from "@/lib/listing-text";
import { readPublicationHeads } from "@/lib/publication-heads";
import { parseWatchGeneration, watchGeneration } from "@/lib/watch-gate";
import { isLegacyWatchId, WATCH_ID_BATCH_SIZE, type WatchHit } from "@/lib/watch-state";

// New watches treat the last few minutes as baseline: those matches are returned and marked seen,
// while jobs first seen in that span but still absent from the cached snapshot can alert later.
const BASELINE_MS = 15 * 60_000;
const headers = { "Cache-Control": "private, no-store" };
// A full batch of WATCH_ID_BATCH_SIZE ids at 512 ASCII characters each is under 260 KB.
const MAX_BODY_BYTES = 512 * 1024;
// The poll runs about every five minutes across open tabs; this leaves room for several tabs.
const limiter = createRateLimiter({ limit: 120, windowMs: 60_000 });

// Resolve browser-local v1.1.0 watch state before requesting grouped results.
export async function POST(request: NextRequest) {
  const limited = rejectIfLimited(limiter, request);
  if (limited) return limited;
  const text = await readBounded(request, MAX_BODY_BYTES).catch(() => "");
  if (text === null) return new Response(null, { status: 413, headers });
  let ids: unknown = null;
  try { ids = JSON.parse(text); } catch { /* Not JSON: rejected below. */ }
  if (!Array.isArray(ids) || ids.length > WATCH_ID_BATCH_SIZE ||
    !ids.every(id => typeof id === "string" && id.length <= 512 && isLegacyWatchId(id))) {
    return new Response(null, { status: 400, headers });
  }
  try {
    const wanted = new Set(ids);
    const snapshot = await publicFeed();
    const aliases: [string, string][] = [];
    for (const job of snapshot.jobs) {
      if (wanted.delete(job.id)) aliases.push([job.id, roleId(job)]);
    }
    if (wanted.size) {
      // A closed or superseded opening can be absent from the public feed view.
      const db = await createClient();
      for (const filter of identityFilters([...wanted])) {
        const { data, error } = await db.from("jobs").select("id,company,title").filter("id", "in", `(${filter})`);
        if (error) throw error;
        for (const job of data) aliases.push([job.id, roleId(cleanListing({ ...job, terms: null, kind: postingKind(job.id) }))]);
      }
    }
    return Response.json(aliases, { headers });
  } catch {
    return new Response(null, { status: 503, headers });
  }
}

/**
 * Lightweight poll for the saved search watch: GET /api/feed/watch?<feed filters>[&since=<unix ms>][&known=<version>].
 * Returns 204 without searching while the published version is still `known`.
 * Returns only id, company, title and firstSeen for matches first seen after `since`, oldest first, with an optional (firstSeen, id) cursor.
 * Reuses the shared public snapshot and in-memory filtering; never touches tracker rows.
 */
export async function GET(request: NextRequest) {
  const limited = rejectIfLimited(limiter, request);
  if (limited) return limited;
  const params = new URL(request.url).searchParams;
  const now = Date.now();
  // The watch boundary replaces the posted window, so an old watch still sees every new match.
  const filters = { ...parseFilters(params), posted: "45d" as const };
  const raw = params.get("since");
  const requested = raw === null ? now - BASELINE_MS : Number(raw);
  if (filters.forYou || (raw !== null && !/^\d{1,16}$/.test(raw)) || !Number.isSafeInteger(requested) || requested > now + 86_400_000) {
    return new Response(null, { status: 400, headers });
  }
  const since = Math.max(requested, now - POSTED["45d"]);
  const firstSeen = params.get("cursorFirstSeen");
  const id = params.get("cursorId");
  if ((firstSeen === null) !== (id === null) || (firstSeen !== null && (!Number.isFinite(Date.parse(firstSeen)) || !id || id.length > 512 || Date.parse(firstSeen) > now + 86_400_000))) return new Response(null, { status: 400, headers });
  const cursor = firstSeen && id ? { firstSeen, id } : null;
  const rawIndexAt = params.get("indexAt");
  if (rawIndexAt !== null && !/^\d{1,16}$/.test(rawIndexAt)) return new Response(null, { status: 400, headers });
  const indexAt = rawIndexAt === null ? null : Number(rawIndexAt);
  // Where a recheck of late matches got to; absent on its first page.
  const lateFirstSeen = params.get("lateFirstSeen");
  const lateId = params.get("lateId");
  const lateIndex = params.get("lateIndex");
  if (lateFirstSeen !== null || lateId !== null || lateIndex !== null) {
    if (!lateFirstSeen || !Number.isFinite(Date.parse(lateFirstSeen)) || !lateId || lateId.length > 512 || !/^\d{1,16}$/.test(lateIndex ?? "")) {
      return new Response(null, { status: 400, headers });
    }
  }
  const signals = Boolean(filters.pay || filters.sponsor);
  const known = parseWatchGeneration(params.get("known"));
  // Without a published version, search what this server has.
  const [head, posting] = await readPublicationHeads(now).catch(() => [null, null] as const);
  if (known && known === watchGeneration(head?.version, posting)) return new Response(null, { status: 204, headers });
  const viewer = params.get("viewer");
  try {
    // Identity is only needed for the personal top-company list.
    let personal: string[] | null = null;
    if (filters.top) {
      const { db, user, error } = await createViewerClient();
      if (error && error.name !== "AuthSessionMissingError") throw error;
      if (viewer !== null && (viewer || null) !== (user?.id ?? null)) {
        return new Response(null, { status: 409, headers });
      }
      if (user) personal = await userCompanies(db, user.id);
    }
    const [snapshot, status] = await Promise.all([
      publicFeed(head?.version),
      // Closed-listing data is a nicety without posting filters; with them, missing data must fail.
      signals ? readFeedIndex(now, posting ?? undefined) : readFeedIndex(now, posting ?? undefined).catch(() => null),
    ]);
    const feedIndex = status && reopenSeen(status, snapshot.jobs);
    // Without the posting index nothing can be judged; 503 keeps the client from recording a check.
    if (signals && !feedIndex?.index) return new Response(null, { status: 503, headers });
    const updated = signals ? feedIndex?.index?.updated ?? null : null;
    const fullUpdated = feedIndex?.index?.fullUpdated ?? null;
    const from = cursor ? Math.min(Date.parse(cursor.firstSeen), lateWatchFrom(since, indexAt, updated, fullUpdated) ?? Infinity) : since;
    const { jobs } = selectFeed(snapshot.jobs, filters, {
      now, topCompanies: personal ?? snapshot.companies, closed: feedIndex?.closed, listings: feedIndex?.index?.jobs, lastVisit: null,
    }, from);
    const all: WatchHit[] = jobs.map(job => ({ id: job.roleId, company: job.company, title: job.title, firstSeen: job.first_seen }));
    const { hits, more, tip } = pageWatchHits(all, since, cursor);
    // A rebuilt index can add matches behind the continuation, so start that recheck over.
    const after = lateFirstSeen && lateId && Number(lateIndex) === updated ? { firstSeen: lateFirstSeen, id: lateId } : null;
    const { late, lateMore } = updated === null ? { late: [], lateMore: false } : lateWatchHits(all, since, cursor, indexAt, updated, after, fullUpdated);
    return Response.json({ now, since, hits, more, tip, late, lateMore, indexAt: updated,
      generation: watchGeneration(snapshot.version, status?.generation), generationUntil: status?.generationUntil ?? null,
    }, { headers });
  } catch {
    return new Response(null, { status: 503, headers });
  }
}
