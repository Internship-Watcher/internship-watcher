import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { moduleUrl, testHooks } from "./test-hooks.ts";

type Element = { type: unknown; props: Record<string, unknown> };
type Effect = () => void | (() => void);
const react = moduleUrl(`
  export let effects = [];
  const componentState = new WeakMap();
  let slots = [], cursor = 0;
  export function render(component, props, reset) {
    if (reset || !componentState.has(component)) componentState.set(component, []);
    slots = componentState.get(component);
    effects = []; cursor = 0;
    return component(props);
  }
  export const useState = value => {
    const index = cursor++;
    const state = slots;
    if (!(index in state)) state[index] = typeof value === "function" ? value() : value;
    return [state[index], next => { state[index] = typeof next === "function" ? next(state[index]) : next; }];
  };
  export const useRef = value => { const index = cursor++; return slots[index] ??= { current: value }; };
  export const useEffect = effect => effects.push(effect);
  export const useMemo = make => make();
  export const useId = () => "fixture-id";
  export const useCallback = fn => fn;
  export const Fragment = "fragment";
  export const jsx = (type, props, key) => ({ type, props, key });
  export const jsxs = jsx;
`);
const client = moduleUrl(`
  export const state = {};
  export const createClient = () => state.db;
  export const loadClient = async () => state.db;
  export const createPageClient = loadClient;
  export const getPageViewer = async () => ({ viewer: { id: "a" }, error: null });
  export const router = { refresh: () => state.calls.push("refresh"), push: path => state.calls.push(path) };
  export const useRouter = () => router;
  export const redirect = path => { throw new Error(path); };
`);
const component = (name: string) => moduleUrl(`export const ${name} = "${name}";`);
const hooks = testHooks({
  react, "react/jsx-runtime": react, "next/navigation": client,
  "@/lib/supabase/client": client, "@/lib/supabase/lazy-client": client, "@/lib/supabase/server": client,
  "@/components/app-link": moduleUrl('export default "a";'),
  "@/components/feed/company-mark": component("CompanyMark"),
  "@/components/settings/alerts-section": component("AlertsSection"),
  "@/components/settings/company-list": component("CompanyList"),
  "@/lib/public-feed": moduleUrl("export const publicFeed = async () => ({ jobs: [] });"),
  "@/styles/settings.css": moduleUrl(""), "@/styles/tracker.css": moduleUrl(""),
});

const { SettingsPage } = await import("../components/settings/settings-page.tsx");
const { DiscordRow } = await import("../components/settings/discord-row.tsx");
const { DeleteAccount } = await import("../components/settings/delete-account.tsx");
const { PrivateViewer } = await import("../components/private-viewer.tsx");
const { UserMenu } = await import("../components/shell/user-menu.tsx");
const { saveBeforeSignOut } = await import("./sign-out.ts");
const { TrackerTable } = await import("../components/tracker/tracker-table.tsx");
const { default: Settings } = await import("../app/settings/page.tsx");
const { default: Tracker } = await import("../app/tracker/page.tsx");
const ui = await import(react) as {
  effects: Effect[];
  render: <T>(component: (props: T) => unknown, props: T, reset?: boolean) => Element | null;
};
const { state } = await import(client) as { state: { db: object; calls: unknown[] } };
hooks.deregister();

function find(tree: unknown, match: (element: Element) => boolean): Element | undefined {
  if (Array.isArray(tree)) return tree.map(child => find(child, match)).find(Boolean);
  if (!tree || typeof tree !== "object") return;
  const element = tree as Element;
  return match(element) ? element : find(element.props?.children, match);
}
function action(tree: unknown, match: (element: Element) => boolean, name = "onClick") {
  const element = find(tree, match);
  assert.ok(element, "control is rendered");
  return element.props[name] as (...args: unknown[]) => unknown;
}
const id = (value: string) => (element: Element) => element.props.id === value;
const button = (text: string) => (element: Element) => element.type === "button" &&
  (element.props.children === text || (Array.isArray(element.props.children) && element.props.children[0] === text));

const settle = () => new Promise(resolve => setImmediate(resolve));
const session = (account: string | null) => account ? { user: { id: account } } : null;
function browser(account: string | null = "a") {
  state.calls = [];
  const doc = new EventTarget();
  const win = new EventTarget();
  Object.assign(globalThis, {
    document: Object.assign(doc, { visibilityState: "visible", hidden: false }),
    window: Object.assign(win, { location: { origin: "https://site.test", search: "", reload: () => state.calls.push("reload"),
      assign: (path: string) => state.calls.push(path), replace: (path: string) => state.calls.push(path) } }),
  });
  let listen: ((event: string, value: ReturnType<typeof session>) => void) | undefined;
  const emit = (event: string, viewer: string | null) => listen?.(event, session(viewer));
  const auth = {
    getSession: async () => ({ data: { session: session(account) }, error: null as Error | null }),
    getUser: async () => ({ data: { user: session(account)?.user ?? null }, error: null as Error | null }),
    onAuthStateChange: (callback: NonNullable<typeof listen>) => {
      listen = callback;
      return { data: { subscription: { unsubscribe: () => { listen = undefined; } } } };
    },
    signOut: async (options?: unknown) => { state.calls.push(["signOut", options]); emit("SIGNED_OUT", null); return { error: null }; },
    linkIdentity: async (options: unknown) => { state.calls.push(["link", options]); return { error: null }; },
  };
  state.db = { auth };
  return { doc, win, auth, emit };
}

test("Settings private contents clear once on a changed account, including a restored page", async t => {
  const { doc, win, auth, emit } = browser();
  state.db = { ...state.db, from: () => ({ select: () => ({ eq: () => ({
    order: () => ({ range: async () => ({ data: [], error: null }) }),
  }) }) }) };
  const tree = await Settings({ searchParams: Promise.resolve({}) }) as unknown as Element & { key?: string };
  assert.notEqual(tree.type, SettingsPage, "Settings must mount behind the private viewer boundary");
  assert.equal(tree.key, "a");
  const render = (reset = false) => ui.render(tree.type as (props: Element["props"]) => unknown, tree.props, reset);
  const mount = async () => {
    render(true);
    const clean = ui.effects.map(effect => effect());
    await settle();
    return () => clean.forEach(fn => fn?.());
  };
  const clean = await mount();
  emit("INITIAL_SESSION", "other");
  assert.ok(render(), "the server already verified the initial session");
  t.mock.method(auth, "getSession", async () => ({ data: { session: null }, error: new Error("offline") }));
  doc.dispatchEvent(new Event("visibilitychange"));
  await settle();
  assert.ok(render(), "an offline check keeps the page");
  assert.deepEqual(state.calls, []);
  emit("SIGNED_IN", "other");
  emit("SIGNED_OUT", null);
  assert.equal(render(), null);
  ui.effects[0]();
  assert.deepEqual(state.calls, ["reload"]);
  clean();

  const restored = await mount();
  t.mock.method(auth, "getSession", async () => ({ data: { session: null }, error: null }));
  win.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: false }));
  await settle();
  assert.ok(render());
  win.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
  await settle();
  assert.equal(render(), null);
  restored();
});

test("the menu refreshes a stale account and signs out only the matching local session", async () => {
  browser("b");
  const props = { userId: "a", name: "Viewer", email: "" };
  await action(ui.render(UserMenu, props, true), button("Sign out"))();
  assert.deepEqual(state.calls, ["refresh"]);

  browser("a");
  await action(ui.render(UserMenu, props, true), button("Sign out"))();
  assert.deepEqual(state.calls, [["signOut", { scope: "local" }], "/"]);
});

test("Tracker uses the same viewer boundary and local sign-out leaves for the feed", async t => {
  const { auth, emit } = browser();
  const query = { select: () => query, eq: () => query, order: () => query,
    range: async () => ({ data: [], count: 0, error: null }) };
  state.db = { ...state.db, from: () => query };
  const page = await Tracker() as unknown as Element & { key?: string };
  assert.equal(page.type, PrivateViewer);
  assert.equal(page.key, "a");
  const render = (reset = false) => ui.render(PrivateViewer, page.props as Parameters<typeof PrivateViewer>[0], reset);
  render(true);
  const cleanup = ui.effects.map(effect => effect());
  await settle();

  let complete!: () => void;
  t.mock.method(auth, "signOut", async (options: unknown) => {
    state.calls.push(["signOut", options]);
    emit("SIGNED_OUT", null);
    await new Promise<void>(resolve => { complete = resolve; });
    return { error: null };
  });
  const menu = ui.render(UserMenu, { userId: "a", name: "Viewer", email: "" }, true);
  const leave = action(menu, button("Sign out"))();
  await settle();
  assert.equal(render(), null);
  ui.effects[0]();
  assert.deepEqual(state.calls, [["signOut", { scope: "local" }]]);
  complete();
  await leave;
  assert.deepEqual(state.calls, [["signOut", { scope: "local" }], "/"]);
  cleanup.forEach(fn => fn?.());
});

function settings(t: TestContext) {
  const { doc } = browser();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const writes: { table: string; patch: unknown }[] = [];
  let save = async () => ({ data: [{ user_id: "a" }], error: null as Error | null });
  const from = (table: string) => ({
    select: () => ({ eq: () => ({
      eq: () => ({ limit: async () => ({ data: [], error: null }) }),
      single: async () => ({ data: table === "profiles" ? { display_name: "Before" } : {
        roles: ["old role"], locations: ["old location"], terms: [], exclude_roles: [], categories: [],
        keep_unknown_terms: true, only_top_companies: false, follow_up_days: 14,
      }, error: null }),
    }) }),
    update: (patch: unknown) => ({ eq: () => ({ select: () => { writes.push({ table, patch }); state.calls.push("save"); return save(); } }) }),
  });
  state.db = { ...state.db, from };
  const props = { userId: "a", email: "", hiddenRoles: [], knownCompanies: [], discordReady: true };
  const render = (reset = false) => ui.render(SettingsPage, props, reset);
  const ready = async () => {
    render(true);
    const cleanup = ui.effects.map(effect => effect());
    await settle();
    return () => cleanup.forEach(fn => fn?.());
  };
  const editName = (value: string) => action(render(), id("st-display-name"), "onChange")({ target: { value } });
  const editDays = (value: string) => action(render(), id("st-follow-up-days"), "onChange")({ target: { value } });
  const toggle = (value: string) => action(render(), id(value))();
  return { doc, render, ready, editName, editDays, toggle, writes, setSave: (fn: typeof save) => { save = fn; } };
}

test("Settings saves toggles immediately and flushes text on hide and unmount", async t => {
  const s = settings(t);
  const cleanup = await s.ready();
  s.toggle("st-only-top-companies");
  await settle();
  assert.equal(s.writes.length, 1, "toggle writes without waiting for the debounce");
  s.editName("On hide");
  assert.equal(s.writes.length, 1);
  Object.assign(s.doc, { visibilityState: "hidden", hidden: true });
  s.doc.dispatchEvent(new Event("visibilitychange"));
  await settle();
  assert.equal(s.writes.length, 2, "hiding the document sends the text change");
  s.editName("On unmount");
  cleanup();
  await settle();
  assert.deepEqual(s.writes.at(-1)?.patch, { display_name: "On unmount" });
});

test("Settings flushes the last edit before signing out", async t => {
  const s = settings(t);
  const cleanup = await s.ready();
  s.editName("Before sign-out");
  action(s.render(), button("Sign out"))();
  await settle();
  assert.deepEqual(state.calls, ["save", ["signOut", { scope: "local" }], "/"]);
  cleanup();
});

test("a save that never finishes doesn't stop signing out", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  browser();
  const unregister = saveBeforeSignOut("a", () => new Promise(() => {}));
  const menu = ui.render(UserMenu, { userId: "a", name: "A", email: "" }, true);
  action(menu, button("Sign out"))();
  await settle();
  assert.deepEqual(state.calls, []);
  t.mock.timers.tick(4000);
  await settle();
  assert.deepEqual(state.calls, [["signOut", { scope: "local" }], "/"]);
  unregister();
});

test("Settings flushes pending text before connecting Discord", async t => {
  const s = settings(t);
  const cleanup = await s.ready();
  s.editName("Before Discord");
  const row = find(s.render(), element => element.type === DiscordRow)!;
  const discord = ui.render(DiscordRow, row.props as Parameters<typeof DiscordRow>[0], true);
  action(discord, button("Connect Discord"))();
  await settle();
  assert.equal(state.calls[0], "save");
  assert.equal((state.calls[1] as unknown[])[0], "link");
  cleanup();
});

test("deletion pauses pending saves through hide and unmount", async t => {
  const s = settings(t);
  const cleanup = await s.ready();
  s.editName("Discarded on deletion");
  action(s.render(), element => element.type === DeleteAccount, "pauseSaves")();
  Object.assign(s.doc, { visibilityState: "hidden", hidden: true });
  s.doc.dispatchEvent(new Event("visibilitychange"));
  cleanup();
  t.mock.timers.tick(800);
  await settle();
  assert.deepEqual(s.writes, []);
});

test("confirmed deletion clears private content and still navigates to the feed", async t => {
  const { auth, emit } = browser();
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 204 }));
  const privateProps = { userId: "a", children: "private" };
  ui.render(PrivateViewer, privateProps, true);
  const cleanup = ui.effects.map(effect => effect());
  await settle();
  const props = { userId: "a", pauseSaves: () => () => {} };
  const render = (reset = false) => ui.render(DeleteAccount, props, reset);
  render(true);
  action(render(), element => element.type === "input", "onChange")({ target: { value: "DELETE" } });
  t.mock.method(auth, "signOut", async () => {
    emit("SIGNED_OUT", null);
    assert.equal(ui.render(PrivateViewer, privateProps), null);
    ui.effects[0]();
    return { error: null };
  });
  action(render(), element => element.type === "form", "onSubmit")({ preventDefault() {} });
  await settle();
  assert.deepEqual(state.calls, ["/"]);
  cleanup.forEach(fn => fn?.());
});

test("a Settings save includes just the edited preference", async t => {
  const s = settings(t);
  const cleanup = await s.ready();
  s.editDays("7");
  t.mock.timers.tick(800);
  await settle();
  assert.deepEqual(s.writes, [{ table: "user_preferences", patch: { follow_up_days: 7 } }]);
  cleanup();
});

test("Settings saves serialize and keep failed fields for the next write", async t => {
  const s = settings(t);
  const cleanup = await s.ready();
  let fail!: () => void;
  s.setSave(() => new Promise(resolve => { fail = () => resolve({ data: [], error: new Error("offline") }); }));
  s.editDays("7");
  t.mock.timers.tick(800);
  await settle();
  s.editName("While saving");
  t.mock.timers.tick(800);
  await settle();
  assert.equal(s.writes.length, 1, "a second table must wait for the in-flight save");
  s.setSave(async () => ({ data: [{ user_id: "a" }], error: null }));
  fail();
  await settle();
  s.toggle("st-keep-unknown-terms");
  t.mock.timers.tick(800);
  await settle();
  const last = s.writes.filter(write => write.table === "user_preferences").at(-1);
  assert.deepEqual(last?.patch, { follow_up_days: 7, keep_unknown_terms: false });
  assert.ok(s.writes.some(write => write.table === "profiles"));
  cleanup();
});

test("loading All restores the Tracker total and status counts without using filtered totals", async () => {
  browser();
  const saved = { job_id: "job", status: "saved", updated_at: "2026-12-31T00:00:00Z", jobs: {
    company: "Acme", title: "Intern", url: "https://example.test", identity: "job", closed_at: null,
  } };
  const calls: string[] = [];
  state.db = { from: (table: string) => {
    let rows: unknown[] = table === "user_jobs" ? [saved] : [];
    const query = {
      select: (columns: string) => { calls.push(columns); return query; },
      eq: (key: string, value: string) => { if (key === "status" && value !== "saved") rows = []; return query; },
      order: () => query, filter: () => query, in: () => query,
      range: async () => ({ data: rows, count: rows.length, error: null }),
    };
    return query;
  } };
  const props = { userId: "a", initialPage: { rows: [], total: 0 }, initialStatusCounts: {
    saved: 0, applied: 0, interviewing: 0, offer: 0, rejected: 0, withdrawn: 0,
  } };
  const render = (reset = false) => ui.render(TrackerTable, props, reset);
  await action(render(true), button("All"))();
  const all = render();
  assert.equal((find(all, element => element.props.className === "tr-row-count mono")?.props.children as unknown[])[0], "1");
  assert.equal((find(all, button("Saved"))?.props.children as Element[]).at(-1)?.props.children, 1);
  assert.ok(find(all, element => element.type === "a" && String(element.props.href).replace(/\/$/, "") === "https://example.test"));
  calls.length = 0;
  await action(all, button("Applied"))();
  const filtered = render();
  assert.ok(find(filtered, element => element.props.className === "tr-no-matches"));
  assert.equal((find(filtered, button("All"))?.props.children as Element[]).at(-1)?.props.children, 1);
  assert.equal(calls.length, 1, "a filtered load does not recount the tracker");
});

test("Discord shows the fixed callback message on its row", () => {
  const props = { userId: "a", user: null, linkResult: "cancelled" as const, beforeConnect: async () => {} };
  const row = ui.render(DiscordRow, props, true);
  assert.match(String(find(row, element => element.props.role === "alert")?.props.children), /cancelled/i);
});
