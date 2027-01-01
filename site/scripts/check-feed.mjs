import { chromium } from "playwright-core";

const origin = process.env.FEED_ORIGIN ?? "http://127.0.0.1:3000";
const timeout = 2_000;
const chromePath = process.env.CHROME_PATH;
const browser = await chromium.launch({
  headless: true,
  ...(chromePath ? { executablePath: chromePath } : { channel: "chrome" }),
});

const page = await browser.newPage({ viewport: { width: 1365, height: 900 } });
const browserErrors = [];
page.on("pageerror", (error) => browserErrors.push(`pageerror: ${error.message}`));
page.on("console", (message) => {
  if (message.type() === "error") browserErrors.push(`console: ${message.text()}`);
});
page.on("requestfailed", (request) => {
  browserErrors.push(`request failed: ${request.method()} ${request.url()} — ${request.failure()?.errorText ?? "unknown error"}`);
});
page.on("response", (response) => {
  if (response.status() >= 400) browserErrors.push(`HTTP ${response.status()}: ${response.url()}`);
});

const normalizeUrl = (value) => {
  const url = new URL(value);
  const query = [...url.searchParams.entries()].sort(([aKey, aValue], [bKey, bValue]) => aKey.localeCompare(bKey) || aValue.localeCompare(bValue));
  return `${url.origin}${url.pathname}${query.length ? `?${new URLSearchParams(query)}` : ""}`;
};

async function roleSnapshot() {
  return page.locator(".job-row").evaluateAll((rows) => rows.map((row) => {
    const title = row.querySelector(".job-title")?.textContent?.trim() ?? "";
    const company = row.querySelector(".job-company")?.textContent?.trim() ?? "";
    return `${company}|${title}`;
  }));
}

function levelForUrl(url) {
  return new URL(url).searchParams.get("level") === "new" ? "new" : "bs";
}

async function waitForCommitted({ href, level, pay }) {
  const expectedUrl = normalizeUrl(href);
  await page.waitForFunction(({ expectedUrl: expected, level: expectedLevel, pay: expectedPay }) => {
    const controls = document.querySelector(".feed-controls");
    const selected = document.querySelector(".degree-tabs .degree-tab[aria-current='page']");
    const selectedLevel = selected ? new URL(selected.href).searchParams.get("level") === "new" ? "new" : "bs" : null;
    const payButton = [...document.querySelectorAll(".feed-controls button")].find((button) => button.textContent?.trim() === "Pay listed");
    const actualUrl = new URL(location.href);
    const params = [...actualUrl.searchParams.entries()].sort(([aKey, aValue], [bKey, bValue]) => aKey.localeCompare(bKey) || aValue.localeCompare(bValue));
    const normalized = `${actualUrl.origin}${actualUrl.pathname}${params.length ? `?${new URLSearchParams(params)}` : ""}`;
    return normalized === expected
      && controls?.getAttribute("aria-busy") === "false"
      && selectedLevel === expectedLevel
      && (expectedPay === null || payButton?.getAttribute("aria-pressed") === String(expectedPay));
  }, { expectedUrl, level, pay }, { timeout });
}

async function waitForDistinctRoles(previous) {
  await page.waitForFunction((before) => {
    const rows = [...document.querySelectorAll(".job-row")];
    const current = rows.map((row) => `${row.querySelector(".job-company")?.textContent?.trim() ?? ""}|${row.querySelector(".job-title")?.textContent?.trim() ?? ""}`);
    return current.length > 0 && current.join("\n") !== before.join("\n");
  }, previous, { timeout });
}

const transitions = [];
let step = "initial load";

try {
  await page.goto(origin, { waitUntil: "domcontentloaded", timeout: 10_000 });
  await page.locator(".feed-controls").waitFor({ timeout });
  const controls = page.locator(".feed-controls");
  if (await controls.getAttribute("aria-busy") !== "false") throw new Error("Feed controls did not settle after initial load");
  const initialTabs = page.locator(".degree-tabs .degree-tab");
  if (await initialTabs.count() !== 2) throw new Error("Expected two degree tabs on the latest feed");
  let activeLevel = levelForUrl(page.url());
  const selectedLevel = await page.locator(".degree-tabs .degree-tab[aria-current='page']").evaluate((anchor) => new URL(anchor.href).searchParams.get("level") === "new" ? "new" : "bs");
  if (selectedLevel !== activeLevel) throw new Error(`Initial URL level (${activeLevel}) does not match selected tab (${selectedLevel})`);
  let previousRoles = await roleSnapshot();
  if (previousRoles.length === 0) throw new Error("Latest feed did not render any job roles");

  for (let index = 0; index < 6; index += 1) {
    activeLevel = activeLevel === "bs" ? "new" : "bs";
    step = `degree ${index + 1}: ${activeLevel}`;
    const anchor = page.locator(".degree-tabs .degree-tab").nth(activeLevel === "new" ? 1 : 0);
    const href = new URL(await anchor.getAttribute("href"), page.url()).href;
    const started = performance.now();
    await anchor.click({ timeout });
    await waitForCommitted({ href, level: activeLevel, pay: null });
    // Until new grad jobs are collected, that tab holds a "coming soon" note and no roles.
    const soon = activeLevel === "new" && await page.locator("#new-grad-title").count() > 0;
    if (!soon) await waitForDistinctRoles(previousRoles);
    const roles = await roleSnapshot();
    transitions.push({ control: `degree:${activeLevel}`, latencyMs: Number((performance.now() - started).toFixed(1)), roles: roles.length, url: page.url() });
    previousRoles = roles;
  }

  const pay = page.getByRole("button", { name: "Pay listed", exact: true });
  if (await pay.count()) {
    let payActive = await pay.getAttribute("aria-pressed") === "true";
    for (let index = 0; index < 4; index += 1) {
      payActive = !payActive;
      step = `pay listed ${index + 1}: ${payActive}`;
      const url = new URL(page.url());
      if (payActive) url.searchParams.set("pay", "1");
      else url.searchParams.delete("pay");
      const started = performance.now();
      await pay.click({ timeout });
      await waitForCommitted({ href: url.href, level: activeLevel, pay: payActive });
      const roles = await roleSnapshot();
      transitions.push({ control: `pay:${payActive}`, latencyMs: Number((performance.now() - started).toFixed(1)), roles: roles.length, url: page.url() });
      previousRoles = roles;
    }
  }

  // Preserve both target entries before appending any history timings.
  const back = transitions.at(-2).url;
  const forward = transitions.at(-1).url;
  for (const [direction, href] of [["back", back], ["forward", forward]]) {
    step = "history " + direction;
    const started = performance.now();
    if (direction === "back") await page.goBack({ timeout });
    else await page.goForward({ timeout });
    const expectedPay = await pay.count() ? new URL(href).searchParams.has("pay") : null;
    await waitForCommitted({ href, level: levelForUrl(href), pay: expectedPay });
    transitions.push({ control: step, latencyMs: Math.round(performance.now() - started), url: page.url() });
  }

  step = "search and clear without losing filters";
  const prior = page.url();
  const search = page.locator("#feed-search");
  await search.fill("PM NYC");
  await search.press("Enter");
  const summary = page.locator(".search-summary");
  await summary.getByText(/PM includes product manager.*New York City/).waitFor({ timeout });
  await summary.getByRole("button", { name: "Clear search" }).click({ timeout });
  await summary.waitFor({ state: "detached", timeout });
  if (normalizeUrl(page.url()) !== normalizeUrl(prior)) throw new Error("Clear search changed other filters");

  // Synthetic account, real UI. Never send feedback to the live database.
  step = "dismissal setup";
  const base = await (await page.request.get(new URL("/api/feed", origin).href)).json();
  const writes = [];
  let hidden = false;
  await page.route("**/rest/v1/recommendation_dismissals*", async route => {
    const method = route.request().method();
    writes.push(method);
    hidden = method === "POST";
    const headers = { "Access-Control-Allow-Origin": "*" };
    // Undo asks for the deleted row back.
    await route.fulfill(method === "DELETE" ? { json: [{ identity: "fixture-0" }], headers } : { status: 204, headers });
  });
  await page.route("**/api/feed?*", async route => {
    const rows = Array.from({ length: 10 }, (_, index) => {
      const key = `fixture-${index + Number(hidden)}`;
      const opening = { ...base.rows[0].openings[0], id: key, tracking: null };
      return { ...base.rows[0], ...opening, roleId: key, openings: [opening], title: key, dismissalKey: key, reasons: ["Sample match"] };
    });
    await route.fulfill({ json: { ...base, userId: "test-viewer", state: "ready", now: Date.now(),
      filters: { ...base.filters, forYou: true }, rows, hasMore: false, digest: null } });
  });
  // The page loaded signed out, so a signed-in response makes it reload itself, as it does when someone
  // signs in from another tab. Give that reload the same synthetic account.
  await page.route(url => url.pathname === "/", async route => {
    if (!route.request().headers().rsc) return route.fallback();
    const response = await route.fetch();
    await route.fulfill({ response, body: (await response.text()).replaceAll('"userId":null', '"userId":"test-viewer"') });
  });
  const forYou = page.getByRole("link", { name: "For you", exact: true }).first();
  const reloaded = page.waitForResponse(response => Boolean(response.request().headers().rsc) && new URL(response.url()).pathname === "/", { timeout: 10_000 });
  await forYou.click({ timeout });
  await reloaded;
  step = "signed-in shortlist";
  await page.getByText("Your signed-in account changed").waitFor({ state: "detached", timeout });
  await forYou.click({ timeout });
  for (const width of [390, 1365]) {
    step = `dismiss and undo at ${width}px`;
    await page.setViewportSize({ width, height: 844 });
    await page.locator(".job-row").first().getByRole("button", { name: "Not interested" }).click({ timeout });
    await page.getByText("fixture-10", { exact: true }).waitFor({ timeout });
    if (await page.locator(".job-row").count() !== 10) throw new Error("Shortlist did not refill");
    await page.getByRole("button", { name: "Undo", exact: true }).click({ timeout });
    await page.getByText("fixture-0", { exact: true }).waitFor({ timeout });
  }
  if (writes.join() !== "POST,DELETE,POST,DELETE") throw new Error("Unexpected dismissal writes");
  console.log("Simulated dismissal, refill and undo passed on mobile and desktop");

  step = "new roles prompt";
  const later = await browser.newPage();
  let asked = 0;
  await later.clock.install();
  await later.route("**/api/feed/watch?*", async route => {
    asked += 1;
    await route.fulfill({ json: { hits: [{ id: "a" }, { id: "b" }], more: false } });
  });
  await later.goto(origin);
  await later.getByRole("button", { name: "Watch search" }).waitFor({ timeout: 10_000 });
  const comeBack = () => later.evaluate(() => window.dispatchEvent(new Event("focus")));
  await later.clock.fastForward("05:00");
  await comeBack();
  await later.waitForTimeout(200);
  if (asked) throw new Error("A recent page checked for new roles");
  await later.clock.fastForward("06:00");
  await comeBack();
  const showNew = later.getByRole("button", { name: "Show 2 new roles" });
  await showNew.waitFor({ timeout });
  await comeBack();
  const loaded = later.waitForResponse(response => new URL(response.url()).pathname === "/api/feed", { timeout: 10_000 });
  await showNew.click({ timeout });
  await loaded;
  await showNew.waitFor({ state: "detached", timeout });
  if (asked !== 1) throw new Error(`Expected one check for new roles, got ${asked}`);
  await later.close();
  console.log("New roles prompt waits ten minutes, shows once and loads the list");

  if (browserErrors.length) throw new Error(`Browser reported errors: ${browserErrors.join("; ")}`);
  console.log(transitions.map(t => t.control + " " + t.latencyMs + "ms").join(", "));
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(JSON.stringify({ ok: false, step, error: message, url: page.url(), browserErrors }, null, 2));
  process.exitCode = 1;
} finally {
  await browser.close();
}
