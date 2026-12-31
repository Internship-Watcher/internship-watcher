import assert from "node:assert/strict";
import { test } from "node:test";
import { roleId } from "./feed-groups.ts";
import { sortHiddenRoles } from "./hidden-roles-order.ts";
import { matchHiddenRoles } from "./hidden-roles.ts";

const job = (company: string, title: string, identity = `${company}:${title}`) => ({ company, title, identity });

test("hidden roles are named by role ID, one row each, sorted by company then title", () => {
  const jobs = [job("Zed", "Intern"), job("acme", "Web Intern"), job("Acme", "Data Intern"), job("Other", "Intern")];
  const ids = [roleId(jobs[0]), roleId(jobs[1]), "gone", roleId(jobs[2])];
  assert.deepEqual(matchHiddenRoles(ids, [...jobs, job("acme", "Web Intern", "second-copy")]), [
    { id: roleId(jobs[2]), company: "Acme", title: "Data Intern" },
    { id: roleId(jobs[1]), company: "acme", title: "Web Intern" },
    { id: roleId(jobs[0]), company: "Zed", title: "Intern" },
    { id: "gone", company: null, title: null },
  ]);
});

test("an older dismissal saved by job identity is still named", () => {
  assert.deepEqual(matchHiddenRoles(["url:1"], [job("Acme", "Intern", "url:1")]), [
    { id: "url:1", company: "Acme", title: "Intern" },
  ]);
});

test("Settings names hides made through a Jobright copy after it merges", () => {
  const jobright = job("Woven", "Internship Software", "jobright-copy");
  const board = {
    ...job("Woven by Toyota", "Software Intern", "board-copy"),
    member_identities: ["board-copy", "jobright-copy"],
    member_role_labels: [{ company: jobright.company, title: jobright.title }],
  };
  for (const id of [jobright.identity, roleId(jobright)]) {
    assert.deepEqual(matchHiddenRoles([id], [board]), [{ id, company: board.company, title: board.title }]);
  }
});

test("a restored row goes back into order without changing the input", () => {
  const rows = [{ id: "gone", company: null, title: null }, { id: "a", company: "Acme", title: "Intern" }];
  assert.deepEqual(sortHiddenRoles(rows).map((row) => row.id), ["a", "gone"]);
  assert.equal(rows[0].id, "gone");
});
