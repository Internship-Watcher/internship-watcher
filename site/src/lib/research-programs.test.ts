import assert from "node:assert/strict";
import { test } from "node:test";
import { mainLinks } from "./main-links.ts";
import { openPrograms, RESEARCH_CHECKED, RESEARCH_PROGRAMS } from "./research-programs.ts";
import { moduleUrl, reactStub, testHooks } from "./test-hooks.ts";

const hooks = testHooks({ react: reactStub, "react/jsx-runtime": reactStub,
  "next/link": moduleUrl('export default "a";'), "@/components/app-link": moduleUrl('export default "a";') });
const { default: Research } = await import("../app/research/page.tsx");
hooks.deregister();

const at = Date.parse("2027-01-07T12:00:00Z");
const text = (node: unknown): string => Array.isArray(node) ? node.map(text).join("")
  : node === null || typeof node !== "object" ? (typeof node === "string" || typeof node === "number" ? String(node) : "")
    : text((node as { props: { children?: unknown } }).props.children);

test("every program has a real deadline, an https link and no repeats", () => {
  for (const program of RESEARCH_PROGRAMS) {
    assert.match(program.closes, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/, program.name);
    assert.ok(Date.parse(program.closes) > Date.parse(RESEARCH_CHECKED), program.name);
    if (program.letters) assert.equal(new Date(program.letters).toISOString().slice(0, 10), program.letters, program.name);
    assert.equal(new URL(program.url).protocol, "https:", program.name);
  }
  assert.equal(new Set(RESEARCH_PROGRAMS.map(program => program.url)).size, RESEARCH_PROGRAMS.length);
});

test("a listed closing time matches when the program drops off", () => {
  for (const { name, closes, time } of RESEARCH_PROGRAMS) {
    if (!time) continue;
    const [, hour, minute = "00", half] = time.match(/^(\d+)(?::(\d\d))? (AM|PM)/)!;
    assert.equal(closes.slice(11, 16), `${String(Number(hour) % 12 + (half === "PM" ? 12 : 0)).padStart(2, "0")}:${minute}`, name);
  }
});

test("open programs come soonest first and closed ones drop off", () => {
  const open = openPrograms(at);
  assert.ok(!open.some(program => /SULI|CCI/.test(program.name)), "closed January 6");
  assert.match(open[0].name, /WAVE/);
  assert.deepEqual(open.map(program => Date.parse(program.closes)), open.map(program => Date.parse(program.closes)).sort((a, b) => a - b));
  assert.equal(openPrograms(Date.parse("2028-01-01")).length, 0);
});

test("deadlines read in the program's own time", () => {
  const base = { ...RESEARCH_PROGRAMS[0], letters: undefined, time: "5 PM ET" };
  const show = (change: object, now = at) => openPrograms(now, [{ ...base, closes: "2027-01-20T17:00:00-05:00", ...change }])[0];
  assert.equal(show({}).due, "Jan 20, 5 PM ET");
  assert.equal(show({ time: undefined }).due, "Jan 20");
  assert.equal(show({}).left, "13 days left");
  assert.equal(show({ closes: "2027-03-01T17:00:00-05:00" }).left, null);
  assert.equal(show({ closes: "2027-01-08T20:00:00-05:00" }).left, "1 day left");
  assert.equal(show({ closes: "2027-01-07T17:00:00-05:00" }).left, "Closes within a day");
  assert.equal(show({}).letters, null);
  assert.equal(show({ letters: "2027-01-20" }).letters, "Letters are due by then too");
  assert.equal(show({ letters: "2027-01-29" }).letters, "Letters due Jan 29");
});

test("the page lists open programs, and says so when none are", t => {
  t.mock.timers.enable({ apis: ["Date"], now: at });
  const page = text(Research());
  assert.match(page, /WAVE Fellows/);
  assert.doesNotMatch(page, /Community College Internships/);
  t.mock.timers.setTime(Date.parse("2028-01-01"));
  assert.match(text(Research()), /No programs are open/);
});

test("Research is in the menu signed in or out", () => {
  assert.deepEqual(mainLinks(false).map(link => link.href), ["/", "/research"]);
  assert.deepEqual(mainLinks(true).map(link => link.href), ["/", "/research", "/tracker", "/settings"]);
});
