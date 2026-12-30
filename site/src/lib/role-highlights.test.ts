import { test } from "node:test";
import assert from "node:assert/strict";
import { payPreview, roleHighlights, listingSignals, matchesSignals } from "./role-highlights.ts";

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

test("pay listed requires an amount, including when combined with sponsorship", () => {
  const both = { pay: true, sponsor: "welcome" } as const;
  assert.equal(matchesSignals(undefined, both), false);
  assert.equal(listingSignals("This internship is unpaid.").pay, undefined);
  assert.equal(listingSignals("Housing stipend of $500 per month.").pay, undefined);
  const signals = listingSignals("Compensation: USD 24 per hour\nCandidates requiring visa sponsorship are welcome to apply.");
  assert.equal(matchesSignals(signals, both), true);
  assert.equal(matchesSignals(signals, { ...both, sponsor: "mentioned" }), true);
  assert.equal(matchesSignals(listingSignals("We offer visa sponsorship."), both), false);
});

test("sponsorship mentions preserve uncertainty and negatives", () => {
  for (const line of ["Visa sponsorship is not available.", "We offer visa sponsorship only to graduates.",
    "Visa sponsorship is available. We cannot provide sponsorship for this role."]) {
    const signals = listingSignals(line);
    assert.equal(signals.sponsorship, "mentioned");
    assert.equal(matchesSignals(signals, { sponsor: "welcome", pay: false }), false);
  }
  assert.deepEqual(listingSignals("Must be authorized to work."), {});
});

test("a direct refusal for interns or this role beats a general sponsorship welcome", () => {
  for (const refusal of [
    "We do not sponsor interns.",
    "We don't sponsor interns.",
    "We do not sponsor candidates for this position.",
    "Interns are not eligible for visa sponsorship.",
    "For this position, we can't sponsor work visas.",
    "No visa sponsorship for this role.",
  ]) {
    const welcome = "We offer visa sponsorship for full-time roles.";
    for (const text of [`${welcome} ${refusal}`, `${refusal} ${welcome}`]) {
      assert.equal(listingSignals(text).sponsorship, "mentioned", text);
    }
  }
  assert.equal(listingSignals("We offer visa sponsorship. We do not sponsor conferences.").sponsorship, "welcome");
  assert.equal(listingSignals("We offer visa sponsorship. For this role, we do not sponsor conferences.").sponsorship, "welcome");
});

test("application fees are excluded from pay, even when a real wage appears alongside them", () => {
  for (const text of [
    "We will never ask you to pay a $50 application fee.",
    "Applicants must pay an application fee of USD 50.",
    "Please pay the $50 application processing fee.",
    "You don't have to pay a $50 fee to apply.",
  ]) {
    assert.equal(listingSignals(text).pay, undefined, text);
    assert.deepEqual(roleHighlights(text).Pay, [], text);
  }
  assert.equal(listingSignals("Pay is $25 per hour. The application fee is $50.").pay, "Pay is $25 per hour.");
  assert.equal(listingSignals("Pay is $25 per hour, and we will never ask you to pay a $50 application fee.").pay,
    "Pay details");
  assert.equal(listingSignals("Pay is $25 per hour with no application fee.").pay, "Pay details");
});

test("a parenthetical fee leaves wages intact and does not supply the pay amount", () => {
  for (const note of ["no application fee", "$50 application fee waived", "application fee of $50"]) {
    const text = `Pay is $25/hour (${note}).`;
    assert.equal(listingSignals(text).pay, "Pay details", text);
    assert.deepEqual(roleHighlights(text).Pay, [{ start: 0, text }]);
  }
  for (const text of [
    "Pay is competitive ($50 application fee).",
    "Pay is competitive (application fee of $50.75).",
    "We will never ask you to pay a $50 application fee.",
  ]) {
    assert.equal(listingSignals(text).pay, undefined, text);
    assert.deepEqual(roleHighlights(text).Pay, [], text);
  }
});

test("intern sponsorship ineligibility overrides a welcome for full-time employees", () => {
  for (const refusal of [
    "Interns are ineligible for sponsorship.",
    "Interns are not eligible for sponsorship.",
    "Interns do not qualify for sponsorship.",
  ]) {
    const text = `Visa sponsorship is available for full-time employees. ${refusal}`;
    assert.equal(listingSignals(text).sponsorship, "mentioned", text);
  }
});

test("an internship noun modifier does not turn a welcome into a refusal", () => {
  for (const target of ["internship fairs", "internship events", "internship programs at schools"]) {
    const text = `We offer visa sponsorship. We do not sponsor ${target}.`;
    assert.equal(listingSignals(text).sponsorship, "welcome", text);
  }
  assert.equal(listingSignals("We offer visa sponsorship. We do not sponsor this internship.").sponsorship, "mentioned");
});
