import { test } from "node:test";
import assert from "node:assert/strict";
import { payPreview, roleHighlights } from "./role-highlights.ts";

test("pay keeps ranges and periods without confusing perks with wages", () => {
  const text = "Benefits valued at $90K. Relocation stipend $3,000. Pay is competitive.\nCompensation: $18 - $20 per hour\n40 hours a week";
  assert.deepEqual(roleHighlights(text).Pay.map(item => item.text), ["Compensation: $18 - $20 per hour"]);
  assert.equal(roleHighlights("Last summer's interns made $45/hr. This role is unpaid.").Pay[0].text, "This role is unpaid.");
});

test("work authorization quotes keep conditions without inferring permission", () => {
  const policy = "We cannot offer visa sponsorship now or in the future, except for renewals.";
  const text = "We sponsor hackathons. Applicants may opt in.\n" + policy + "\nStudents on OPT are eligible.";
  assert.deepEqual(roleHighlights(text)["Work authorization"].map(item => item.text), [policy, "Students on OPT are eligible."]);
  assert.equal(roleHighlights("We do not discriminate on the basis of citizenship.")["Work authorization"].length, 0);
  for (const term of ["U.S. citizens only", "Must be a U.S. citizen.", "Current F-1 visa required.", "H-1B transfer only."]) {
    assert.equal(roleHighlights(term)["Work authorization"].length, 1, term);
  }
});

test("education preserves enrollment and graduation windows with original offsets", () => {
  const first = "Graduating between December 2026 and August 2027.";
  const second = "Enrolled full-time through May 2027; co-op students excepted.";
  const text = "🟠 Engineering\n\n  " + first + "\n" + second;
  const { Education } = roleHighlights(text);
  assert.deepEqual(Education.map(item => item.text), [first, second]);
  for (const item of Education) assert.equal(text.slice(item.start, item.start + item.text.length), item.text);
  assert.equal(roleHighlights("We build software for education.").Education.length, 0);
});

test("no matches are distinguishable from confirmations", () => {
  assert.deepEqual(roleHighlights("A mission-driven team."), { Pay: [], Education: [], "Work authorization": [] });
});

test("keeps the feed brief without dropping competing pay statements", () => {
  const pay = (text: string) => payPreview(roleHighlights(text).Pay);
  assert.equal(pay("We raised $40M and pay attention to detail."), null);
  assert.equal(pay("• $25 an hour plus relocation."), "$25 an hour plus relocation.");
  assert.equal(pay("CA: $35/hr.\nNY: $38/hr."), "Pay details");
  assert.equal(roleHighlights("Open enrollment starts this fall.").Education.length, 0);
  assert.equal(roleHighlights("Sponsorship is not available.")["Work authorization"].length, 1);
});
