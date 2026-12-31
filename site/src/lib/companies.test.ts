import { test } from "node:test";
import assert from "node:assert/strict";
import { addCompany, removeCompany, suggestCompanies, uniqueCompanies } from "./companies.ts";
import type { DB } from "./feed.ts";

type Row = { user_id: string; company: string; action: string };

/** Just enough of the client for this table; every call is limited to the user it names. */
function fakeDb(rows: Row[], fail = false) {
  const error = fail ? { message: "down" } : null;
  const from = (table: string) => {
    assert.equal(table, "user_top_company_overrides");
    return {
      select: () => ({ eq: async (_: string, user: string) => ({ data: fail ? null : rows.filter(r => r.user_id === user), error }) }),
      delete: () => ({ eq: (_: string, user: string) => ({ in: (__: string, names: string[]) => ({ select: async () => {
        const data = rows.filter(row => row.user_id === user && names.includes(row.company));
        for (let i = rows.length - 1; i >= 0; i--) if (rows[i].user_id === user && names.includes(rows[i].company)) rows.splice(i, 1);
        return { data, error };
      } }) }) }),
      upsert: async (row: Row) => {
        if (fail) return { error };
        const old = rows.find(r => r.user_id === row.user_id && r.company === row.company);
        if (old) old.action = row.action; else rows.push(row);
        return { error };
      },
    };
  };
  return { from } as unknown as DB;
}

test("removing a company drops every spelling of it, for that user only", async () => {
  const rows = [["a", "Tesla"], ["a", "tesla"], ["a", "Tesla, Inc."], ["a", "Teslable"], ["b", "Tesla"]]
    .map(([user_id, company]) => ({ user_id, company, action: "add" }));
  await removeCompany(fakeDb(rows), "a", "TESLA");
  assert.deepEqual(rows.map(r => `${r.user_id}:${r.company}`), ["a:Teslable", "b:Tesla"]);
});

test("adding a company replaces an old removal of it", async () => {
  const rows = [{ user_id: "a", company: "Acme", action: "remove" }];
  await addCompany(fakeDb(rows), "a", "Acme");
  assert.deepEqual(rows, [{ user_id: "a", company: "Acme", action: "add" }]);
});

test("a failed write is reported", async () => {
  await assert.rejects(addCompany(fakeDb([], true), "a", "Acme"));
  await assert.rejects(removeCompany(fakeDb([], true), "a", "Acme"));
});

test("a company is listed once and suggestions put names that start with the text first", () => {
  assert.deepEqual(uniqueCompanies(["tesla", "Tesla", "Tesla, Inc.", " ", "Acme"]), ["Acme", "Tesla"]);
  const all = ["Applied Materials", "Rapple", "Apple", "Tesla"];
  assert.deepEqual(suggestCompanies(all, ["tesla"], "app"), ["Apple", "Applied Materials", "Rapple"]);
  assert.deepEqual(suggestCompanies(all, ["Tesla, Inc."], ""), ["Apple", "Applied Materials", "Rapple"]);
  assert.equal(suggestCompanies(Array.from({ length: 30 }, (_, i) => `Co ${i}`), [], "co").length, 10);
});

test("an already removed company only succeeds for the displayed account", async () => {
  for (const id of ["a", "b", null]) {
    const db = { ...fakeDb([]), auth: { getUser: async () => ({ data: { user: id && { id } }, error: null }) } } as unknown as DB;
    const remove = removeCompany(db, "a", "Acme");
    if (id === "a") await remove;
    else await assert.rejects(remove, /account changed/i);
  }
});
