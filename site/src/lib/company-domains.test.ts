import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import domains from "./company-domains.json" with { type: "json" };

test("company names are unique after normalization and resolve to bundled PNGs", () => {
  const names = new Set<string>();
  for (const [name, domain] of Object.entries(domains)) {
    const key = name.trim().toLowerCase();
    assert.ok(key && !names.has(key), name);
    names.add(key);
    assert.match(domain, /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/);
    const png = readFileSync(new URL(`../../public/companies/${domain}.png`, import.meta.url));
    assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", domain);
  }
});
