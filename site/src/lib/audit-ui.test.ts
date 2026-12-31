import { test } from "node:test";
import assert from "node:assert/strict";
import type { NextRequest } from "next/server";
import { DEFAULT_FILTERS, type FeedFilters } from "./feed.ts";
import { parseWatch, startWatch, type Watch } from "./watch-state.ts";
import { moduleUrl, reactStub, testHooks } from "./test-hooks.ts";

type Element = { type: unknown; props: Record<string, unknown> & { children?: unknown } };

const feedModule = moduleUrl("export const data = { jobs: [] }; export const publicFeed = async () => ({ jobs: data.jobs, companies: [] });");
const indexModule = moduleUrl(
  "export const state = { index: null }; export const readFeedIndex = async () => ({ index: state.index, closed: [] });",
);
const serverModule = moduleUrl(`export const viewer = { user: null, owner: false };
  export const createClient = async () => ({ auth: { getUser: async () => ({ data: { user: viewer.user } }) },
    rpc: async name => name === "is_site_owner" ? { data: viewer.owner, error: null } : { data: null, error: { message: "unexpected " + name } } });
  export const createPageClient = createClient;
  export const createViewerClient = async () => ({ db: await createClient(), user: viewer.user, error: null });`);
const hooks = testHooks({
  react: reactStub, "react/jsx-runtime": reactStub,
  "next/navigation": moduleUrl(`export const useRouter = () => ({ refresh() {} });
    export const redirect = to => { throw new Error("redirect " + to); };
    export const notFound = () => { throw new Error("not found"); };`),
  "@/lib/public-feed": feedModule, "@/lib/posting-index": indexModule,
  "@/lib/supabase/server": serverModule,
});
const { SearchWatch } = await import("../components/feed/search-watch.tsx");
const { default: Status } = await import("../app/status/page.tsx");
const { GET } = await import("../app/api/feed/watch/route.ts");
const { effects } = await import(reactStub) as { effects: (() => unknown)[] };
const { data: snapshot } = await import(feedModule) as { data: { jobs: unknown[] } };
const { state } = await import(indexModule) as { state: { index: unknown } };
const { viewer } = await import(serverModule) as { viewer: { user: object | null; owner: boolean } };
hooks.deregister();

const store = new Map<string, string>();
const quiet = { addEventListener() {}, removeEventListener() {} };
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => { store.set(key, value); },
  removeItem: (key: string) => { store.delete(key); },
} });
// Timers are inert: each test runs a check by mounting the component.
Object.assign(globalThis, {
  window: { ...quiet, dispatchEvent: () => true, setTimeout: () => 0, clearTimeout() {} },
  document: { ...quiet, visibilityState: "visible", hasFocus: () => true },
});

const KEY = "intrn:watch:v1:anon";
const stored = () => parseWatch(store.get(KEY) ?? null, query => query)!;
const save = (watch: Watch) => { store.clear(); store.set(KEY, JSON.stringify(watch)); };

function render(filters: FeedFilters, showToggle: boolean, pageNow = Date.now()) {
  effects.length = 0;
  const navigated: FeedFilters[] = [];
  const tree = SearchWatch({ account: null, viewerSignal: new AbortController().signal, filters, pageNow, showToggle, navigate: next => { navigated.push(next); } });
  return { tree: tree as unknown as Element, mounted: [...effects], navigated };
}

function find(node: unknown, match: (element: Element) => boolean): Element | undefined {
  if (Array.isArray(node)) return node.map(child => find(child, match)).find(Boolean);
  if (!node || typeof node !== "object") return undefined;
  const element = node as Element;
  return match(element) ? element : find(element.props?.children, match);
}

const unreadWatch = () => ({
  ...startWatch("/", 1000, [], false, false),
  unread: [{ id: "role", firstSeen: new Date(2000).toISOString(), company: "Acme", title: "Intern" }],
});

test("#13 only a loaded Latest list clears the watch's unread alerts", () => {
  const clear = (filters: FeedFilters, showToggle: boolean) => {
    save(unreadWatch());
    render(filters, showToggle).mounted.at(-1)!();
    return stored().unread.length;
  };
  assert.equal(clear({ ...DEFAULT_FILTERS, forYou: true }, false), 1, "For you");
  assert.equal(clear(DEFAULT_FILTERS, false), 1, "Latest that did not load its list");
  assert.equal(clear(DEFAULT_FILTERS, true), 0, "loaded Latest");
});

test("#13 Show keeps the alerts until the watched list has loaded", () => {
  save(unreadWatch());
  const { tree, navigated } = render({ ...DEFAULT_FILTERS, q: "other" }, true);
  (find(tree, element => element.props.children === "Show")!.props.onClick as () => void)();
  assert.equal(navigated.length, 1);
  assert.equal(stored().unread.length, 1);
});

test("#14 a pay watch drains every late match before moving past the newer index", async () => {
  const now = Date.now();
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string) => GET(new Request("https://example.test" + url) as NextRequest)) as typeof fetch;
  try {
    for (const [total, checks] of [[101, 1], [650, 2]]) {
      const listings: Record<string, { pay: string }> = {};
      snapshot.jobs = Array.from({ length: total }, (_, i) => {
        const id = `simplify:${String(i).padStart(4, "0")}`, seen = new Date(now - 30 * 60_000 + i).toISOString();
        listings[id] = { pay: "$25/hour" };
        return { id, title: `Software Engineering Intern ${i}`, company: "Acme", location: "Seattle, WA", identity: id,
          member_identities: [id], url: "https://example.test/" + i, source: "simplify", terms: [], category: null,
          first_seen: seen, last_seen: seen };
      });
      state.index = { updated: now, checked: total, total, jobs: listings };
      // The cursor is already past every role, which an older index could not price.
      save({ ...startWatch("/?pay=1", now - 3600_000, [], false, false), indexAt: now - 20 * 60_000,
        cursor: { firstSeen: new Date(now - 60_000).toISOString(), id: "zzz" } });
      const check = async () => {
        store.delete(KEY + ":polled");
        const before = store.get(KEY);
        const { mounted } = render(DEFAULT_FILTERS, false);
        mounted[1](); // the poller
        for (let i = 0; i < 1000 && store.get(KEY) === before; i++) await new Promise(resolve => setImmediate(resolve));
      };
      await check();
      if (checks === 2) {
        assert.equal(stored().seen.length, 500);
        assert.equal(stored().indexAt, now - 20 * 60_000, "not advanced until drained");
        await check();
      }
      assert.equal(new Set(stored().seen).size, total);
      assert.equal(stored().indexAt, now);
    }
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("only a signed-in site owner can open the status page", async () => {
  const realFetch = globalThis.fetch;
  let fetched = 0;
  globalThis.fetch = async () => { fetched++; return Response.json({}); };
  try {
    Object.assign(viewer, { user: null, owner: false });
    await assert.rejects(async () => Status(), /redirect \/login\?next=%2Fstatus/);
    Object.assign(viewer, { user: { id: "someone" }, owner: false });
    await assert.rejects(async () => Status(), /not found/);
    assert.equal(fetched, 0);
    viewer.owner = true;
    await Status();
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("#26 an old operational status shows as unknown", async () => {
  Object.assign(viewer, { user: { id: "owner" }, owner: true });
  const realFetch = globalThis.fetch;
  const text = async (node: unknown): Promise<string> => {
    if (Array.isArray(node)) return (await Promise.all(node.map(text))).join(" ");
    if (typeof node === "string" || typeof node === "number") return String(node);
    if (!node || typeof node !== "object") return "";
    const { type, props } = node as Element;
    if (typeof type === "function") return type.name === "StatusRefresh" ? "" : text(await type(props));
    return text(props.children);
  };
  const page = async (age: number) => {
    const at = new Date(Date.now() - age).toISOString();
    globalThis.fetch = async () => Response.json({ generated_at: at, last_check_at: at, components: [
      { id: "pipeline", name: "Pipeline", state: "operational", last_run_at: at, last_success_at: at, stale: false, detail: "Last run succeeded" },
    ] });
    return text(await Status());
  };
  try {
    assert.match(await page(60_000), /All systems operational/);
    const old = await page(6 * 3600_000);
    assert.doesNotMatch(old, /All systems operational|Good things are running|Last run succeeded/);
    assert.match(old, /Status is being confirmed/);
    assert.match(old, /Unknown/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("returning to a hidden watch tab immediately checks the marker and skips an unchanged search", async t => {
  save({ ...startWatch("/", Date.now() - 300_000, [], false, false), generation: "1:2:3" });
  let visibilityChanged: (() => void) | undefined;
  let queued: (() => void) | undefined;
  let delay = -1;
  Object.defineProperty(document, "hidden", { configurable: true, writable: true, value: true });
  t.after(() => { Reflect.deleteProperty(document, "hidden"); });
  t.mock.method(document, "addEventListener", (_name: string, callback: () => void) => { visibilityChanged = callback; });
  t.mock.method(window, "setTimeout", (callback: () => void, ms: number) => { queued = callback; delay = ms; return 1; });
  const fetch = t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    assert.equal(url, "/api/feed/generation");
    assert.equal(init?.credentials, "omit");
    return new Response("1:2:3");
  });
  const { mounted } = render(DEFAULT_FILTERS, true);
  const cleanup = mounted[1]() as () => void;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(delay, 540_000);
  assert.equal(fetch.mock.callCount(), 1);
  Object.defineProperty(document, "hidden", { configurable: true, writable: true, value: false });
  visibilityChanged!();
  assert.equal(delay, 0);
  queued!();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal(delay, 480_000);
  cleanup();
});

test("a watch page in flight cannot save its cursor after the account changes in another tab", async t => {
  const controller = new AbortController();
  const since = Date.now() - 15_000;
  save(startWatch("/", since, [], false, false));
  let watchResponse: ((response: Response) => void) | undefined;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url === "/api/feed/generation") return new Response("1:2:3");
    return new Promise<Response>(resolve => { watchResponse = resolve; });
  });
  effects.length = 0;
  SearchWatch({ account: null, viewerSignal: controller.signal, filters: DEFAULT_FILTERS,
    pageNow: since, showToggle: true, navigate() {} });
  const cleanup = effects[1]() as () => void;
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(watchResponse);
  controller.abort();
  watchResponse(Response.json({ since, generation: "1:2:3",
    hits: [{ id: "new", firstSeen: new Date(since + 1000).toISOString(), company: "Acme", title: "Intern" }] }));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(stored().seen, []);
  assert.equal(stored().generation, undefined);
  cleanup();
});


test("the private watch rejects an account switch before reading the new account’s company list", async () => {
  viewer.user = { id: "new-account" };
  const response = await GET(new Request("https://example.test/api/feed/watch?top=1&viewer=old-account") as NextRequest);
  assert.equal(response.status, 409);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
});
