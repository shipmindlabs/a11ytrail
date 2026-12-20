/**
 * The edges of the rules the library enforces: the date a claim is made as of,
 * the day evidence ages out, the scopes a claim is narrowed to, and what the
 * statement prints when a criterion fails on one page and nobody opened
 * another.
 *
 * Every case here sits one day or one scope either side of a decision. That is
 * where an off-by-one stops being a wrong number in a report and starts being
 * published as a compliance status.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  assess,
  criteriaFor,
  Evidence,
  fromScanner,
  InvalidAssessment,
  InvalidCheck,
  statement,
  toMarkdown,
  UnsupportedClaim,
  type Check,
  type Organisation,
  type ScannerRun,
} from "../src/index.ts";

const asOf = new Date("2026-08-16T00:00:00Z");
const ALL = criteriaFor("AA").length;

const CONTRAST_NOTE = "the promo banner price text sits at 3.1:1";
const FOOTER_NOTE = "the footer legal text sits at 4.1:1";

/** An organisation that has answered everything only it can answer. */
const decided: Organisation = {
  name: "Example Ltd",
  service: "the Example web shop",
  feedbackContact: "accessibility@example.com",
  enforcementProcedure: "Complaints go to the national enforcement body.",
  assessmentMethod: "self-assessment against recorded evidence",
  lastReviewedOn: "2026-08-16",
  disproportionateBurden: [],
  outOfScope: [],
};

const run: ScannerRun = {
  scope: "checkout",
  tool: "axe-core 4.10",
  checkedAt: "2026-08-05",
};

function check(overrides: Partial<Check> & Pick<Check, "criterion">): Check {
  return {
    outcome: "passed",
    method: "manual",
    checkedAt: "2026-08-01",
    checkedBy: "auditor",
    scope: "home",
    ...overrides,
  };
}

/** A pass on every criterion at AA, recorded once per scope given. */
function passing(scopes: readonly string[], overrides: Partial<Check> = {}): Evidence {
  const evidence = new Evidence();
  for (const criterion of criteriaFor("AA")) {
    for (const scope of scopes) {
      evidence.add(check({ criterion: criterion.id, scope, ...overrides }));
    }
  }
  return evidence;
}

// Naming a scope is how a claim says what it covers, so a scope with no
// evidence behind it has to open a gap rather than quietly drop out of the
// list.
test("a scope the claim covers and nobody opened is a gap, not an omission", () => {
  const claim = assess(passing(["home"]), { asOf, scopes: ["home", "account"] });

  assert.deepEqual(claim.scopes, ["home", "account"]);
  assert.equal(claim.status, "incomplete");
  assert.equal(claim.unevaluated.length, ALL);
  assert.deepEqual(claim.unevaluated[0].unevaluatedScopes, ["account"]);
  assert.match(claim.reasons.join(" "), new RegExp(`${ALL} of ${ALL} criteria`));
  assert.throws(() => statement(claim, decided, asOf), UnsupportedClaim);
});

// A page named twice is one page. Taken as given it would be assessed twice,
// counted twice among the gaps, and declared twice in the published statement,
// which reads as a wider examination than anybody made.
test("a scope listed twice is covered once, where it was first named", () => {
  const gap = assess(passing(["home"]), { asOf, scopes: ["home", "account", "home"] });

  assert.deepEqual(gap.scopes, ["home", "account"]);
  assert.deepEqual(gap.unevaluated[0].unevaluatedScopes, ["account"]);
  assert.match(
    gap.reasons.join(" "),
    /1 of the scopes asked about appear in no check at all \(account\)/,
  );

  const s = statement(assess(passing(["home"]), { asOf, scopes: ["home", "home"] }), decided, asOf);

  assert.deepEqual(s.coverage, ["home"]);
  assert.ok(toMarkdown(s).includes("This status is based on an examination of: home."));
});

// An empty list of scopes says nothing was examined, which is a claim. A blank
// name inside the list says nothing at all.
test("a scope with no name is refused rather than assessed as a page", () => {
  const evidence = passing(["home"]);

  assert.throws(() => assess(evidence, { asOf, scopes: ["home", "   "] }), InvalidAssessment);
  assert.throws(() => assess(evidence, { asOf, scopes: [""] }), /a scope with no name/);
  assert.equal(assess(evidence, { asOf, scopes: [] }).status, "incomplete");
});

test("a claim asked to cover no scope at all supports nothing", () => {
  const evidence = passing(["home"]);
  assert.ok(evidence.checks.length > 0);

  const claim = assess(evidence, { asOf, scopes: [] });

  assert.deepEqual(claim.scopes, []);
  assert.equal(claim.status, "incomplete");
  assert.deepEqual(claim.reasons, ["no evidence has been recorded"]);
  assert.throws(() => statement(claim, decided, asOf), UnsupportedClaim);
});

// Narrowing the scopes is allowed and changes the answer, which is exactly why
// the statement has to print what was examined next to the status.
test("narrowing the scopes narrows the claim, and the coverage line says so", () => {
  const evidence = passing(["checkout", "home"]);
  evidence.add(
    check({
      criterion: "1.4.3",
      scope: "checkout",
      outcome: "failed",
      checkedAt: "2026-08-05",
      note: CONTRAST_NOTE,
    }),
  );

  const whole = assess(evidence, { asOf });
  assert.equal(whole.status, "partially-conformant");
  assert.deepEqual(whole.scopes, ["checkout", "home"]);

  const narrowed = assess(evidence, { asOf, scopes: ["home"] });
  assert.equal(narrowed.status, "conformant");

  const s = statement(narrowed, decided, asOf);
  assert.equal(s.status, "fully compliant");
  assert.deepEqual(s.coverage, ["home"]);

  const markdown = toMarkdown(s);
  assert.ok(markdown.includes("This status is based on an examination of: home."));
  assert.ok(
    !markdown.includes("1.4.3"),
    "the failure is outside the claim, and the coverage line is what keeps that honest",
  );
});

test("a check dated the day the claim is made as of is still known", () => {
  const evidence = passing(["home"], { checkedAt: "2026-08-16" });

  const sameDay = assess(evidence, { asOf });
  assert.equal(sameDay.status, "conformant");
  assert.ok(!sameDay.reasons.some((reason) => /set aside/.test(reason)));

  evidence.add(
    check({ criterion: "1.4.3", outcome: "failed", checkedAt: "2026-08-17", note: CONTRAST_NOTE }),
  );

  const nextDay = assess(evidence, { asOf });
  assert.equal(nextDay.status, "conformant", "tomorrow's result cannot decide today's claim");
  assert.match(nextDay.reasons.join(" "), /1 checks are dated after 2026-08-16 and were set aside/);
});

test("evidence ages out the day after the window closes, not the day it closes", () => {
  const onTheDay = assess(passing(["home"], { checkedAt: "2025-08-16" }), { asOf });
  assert.deepEqual(onTheDay.stale, []);
  assert.ok(!onTheDay.reasons.some((reason) => /older than/.test(reason)));

  const dayBefore = assess(passing(["home"], { checkedAt: "2025-08-15" }), { asOf });
  assert.equal(dayBefore.status, "conformant", "stale evidence still says what somebody found");
  assert.equal(dayBefore.stale.length, ALL);
  assert.match(dayBefore.reasons.join(" "), /older than 365 days/);

  // The same boundary moves with the window the caller asks for.
  const window = { asOf, staleAfterDays: 30 };
  assert.deepEqual(assess(passing(["home"], { checkedAt: "2026-07-17" }), window).stale, []);
  assert.equal(assess(passing(["home"], { checkedAt: "2026-07-16" }), window).stale.length, ALL);
  assert.match(
    assess(passing(["home"], { checkedAt: "2026-07-16" }), window).reasons.join(" "),
    /older than 30 days/,
  );
});

test("a staleness window that is not a number of days is refused", () => {
  const evidence = passing(["home"]);

  assert.throws(
    () => assess(evidence, { asOf, staleAfterDays: Number.POSITIVE_INFINITY }),
    InvalidAssessment,
  );
  assert.throws(() => assess(evidence, { asOf, staleAfterDays: Number.NaN }), InvalidAssessment);
});

test("a failure at AA leaves a claim made at level A alone", () => {
  const evidence = passing(["home"]);
  evidence.add(
    check({ criterion: "1.4.3", outcome: "failed", checkedAt: "2026-08-05", note: CONTRAST_NOTE }),
  );

  const aa = assess(evidence, { asOf });
  assert.equal(aa.status, "partially-conformant");

  const a = assess(evidence, { asOf, level: "A" });
  assert.equal(a.status, "conformant");
  assert.equal(a.results.length, criteriaFor("A").length);
  assert.ok(!a.results.some((result) => result.criterion.id === "1.4.3"));
});

// Two checks on one day happen: a defect found in the morning and fixed after
// lunch. The trail keeps both, and the one recorded later is the current one —
// not the better outcome, and not the worse one.
test("of two checks on the same day, the one recorded later is current", () => {
  const fixed = new Evidence()
    .add(check({ criterion: "1.4.3", outcome: "failed", checkedAt: "2026-08-05", note: CONTRAST_NOTE }))
    .add(check({ criterion: "1.4.3", checkedAt: "2026-08-05", note: "restyled the same afternoon" }));

  assert.equal(fixed.for("1.4.3").length, 2);
  assert.deepEqual(
    fixed.latestPerScope("1.4.3").map((c) => [c.outcome, c.note]),
    [["passed", "restyled the same afternoon"]],
  );

  const regressed = new Evidence()
    .add(check({ criterion: "1.4.3", checkedAt: "2026-08-05" }))
    .add(check({ criterion: "1.4.3", outcome: "failed", checkedAt: "2026-08-05" }));

  assert.equal(regressed.latestPerScope("1.4.3")[0].outcome, "failed");
});

test("one barrier described twice is declared once, and two descriptions are joined", () => {
  const shared = passing(["checkout", "home"]);
  for (const scope of ["checkout", "home"]) {
    shared.add(
      check({
        criterion: "1.4.3",
        scope,
        outcome: "failed",
        checkedAt: "2026-08-05",
        note: CONTRAST_NOTE,
      }),
    );
  }

  const one = statement(assess(shared, { asOf }), decided, asOf);
  assert.deepEqual(one.nonAccessibleContent[0].failingScopes, ["checkout", "home"]);
  assert.equal(one.nonAccessibleContent[0].reason, CONTRAST_NOTE);

  const separate = passing(["checkout", "home"]);
  separate.add(
    check({
      criterion: "1.4.3",
      scope: "checkout",
      outcome: "failed",
      checkedAt: "2026-08-05",
      note: CONTRAST_NOTE,
    }),
  );
  separate.add(
    check({
      criterion: "1.4.3",
      scope: "home",
      outcome: "failed",
      checkedAt: "2026-08-05",
      note: FOOTER_NOTE,
    }),
  );

  const both = statement(assess(separate, { asOf }), decided, asOf);
  assert.equal(both.nonAccessibleContent[0].reason, `${CONTRAST_NOTE}; ${FOOTER_NOTE}`);
  assert.deepEqual(
    both.pending.map((item) => item.id),
    ["alternative:1.4.3"],
  );
});

// The hardest line in the statement to get right: the criterion is declared as
// non-accessible because of the page that failed, and the page nobody opened is
// unknown rather than covered by the same sentence.
test("a criterion that fails on one page and was never checked on another says both", () => {
  const evidence = new Evidence();
  for (const criterion of criteriaFor("AA")) {
    for (const scope of ["checkout", "home"]) {
      if (criterion.id === "1.4.3" && scope === "checkout") continue;
      const fails = criterion.id === "1.4.3";
      evidence.add(
        check({
          criterion: criterion.id,
          scope,
          outcome: fails ? "failed" : "passed",
          ...(fails ? { note: CONTRAST_NOTE } : {}),
        }),
      );
    }
  }

  const claim = assess(evidence, { asOf });
  assert.equal(claim.status, "partially-conformant");
  assert.equal(claim.results.find((r) => r.criterion.id === "1.4.3")!.status, "partial");
  assert.deepEqual(claim.unevaluated, []);

  const s = statement(claim, decided, asOf);
  const item = s.nonAccessibleContent[0];

  assert.deepEqual(item.failingScopes, ["home"]);
  assert.deepEqual(item.uncheckedScopes, ["checkout"]);
  assert.deepEqual(
    s.pending.map((entry) => entry.id),
    ["alternative:1.4.3"],
  );

  const markdown = toMarkdown(s);
  assert.ok(markdown.includes("fails on: home"));
  assert.ok(
    markdown.includes("Not checked at all on: checkout — unknown rather than working."),
    "a page nobody opened must not be read as a page that works",
  );
  assert.ok(markdown.includes("decided on part of the covered scopes only"));
});

test("an alternative offered for a criterion that holds is not published", () => {
  const evidence = passing(["home"]);
  evidence.add(
    check({
      criterion: "2.1.1",
      outcome: "failed",
      checkedAt: "2026-08-05",
      note: "the date picker is mouse-only",
    }),
  );

  const s = statement(assess(evidence, { asOf }), {
    ...decided,
    alternatives: { "1.4.3": "the prices are also in the printed catalogue" },
  }, asOf);

  assert.equal(s.nonAccessibleContent.length, 1);
  assert.equal(s.nonAccessibleContent[0].alternative, undefined);
  assert.deepEqual(
    s.pending.map((item) => item.id),
    ["alternative:2.1.1"],
  );

  const markdown = toMarkdown(s);
  assert.ok(!markdown.includes("printed catalogue"));
  assert.ok(markdown.includes("Name the accessible alternative for 2.1.1 Keyboard"));
});

test("a rule that carries two criterion tags produces a check for each", () => {
  const checks = fromScanner(
    { violations: [{ id: "image-alt", tags: ["wcag2a", "wcag111", "wcag143"] }] },
    run,
  );

  assert.deepEqual(
    checks.map((entry) => [entry.criterion, entry.outcome]),
    [
      ["1.1.1", "failed"],
      ["1.4.3", "failed"],
    ],
  );

  assert.deepEqual(
    fromScanner({ passes: [{ tags: ["wcag143", "wcag143"] }] }, run).map((e) => e.criterion),
    ["1.4.3"],
    "the same criterion named twice by one rule is still one check",
  );
});

// The fallback is not cosmetic: a blank name is refused as evidence, so without
// it the import would hand back a check that cannot be recorded.
test("a run that names a blank actor is attributed to the tool, and is accepted", () => {
  const [imported] = fromScanner({ passes: [{ tags: ["wcag143"] }] }, { ...run, checkedBy: "   " });

  assert.equal(imported.checkedBy, "axe-core 4.10");
  assert.equal(new Evidence().add(imported).checks.length, 1);
  assert.throws(
    () => new Evidence().add({ ...imported, checkedBy: "   " }),
    InvalidCheck,
  );
});
