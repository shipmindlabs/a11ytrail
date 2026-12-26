/**
 * Where the newer rules meet each other.
 *
 * Setting aside checks from after the claim's date, naming scopes nobody opened,
 * counting builds, and holding a scanner's "not applicable" to the standard of a
 * pass each make sense alone. A real audit triggers several at once, and the
 * failure to look for is one rule hiding what another was meant to report.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  assess,
  criteriaFor,
  Evidence,
  fromScanner,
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

const OLD_BUILD = "2026.8.1";
const NEW_BUILD = "2026.9.0";

const BEFORE = "2026-08-01";
const AFTER = "2026-08-20";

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
  scope: "home",
  tool: "axe-core 4.10",
  checkedAt: "2026-08-05",
};

function check(overrides: Partial<Check> & Pick<Check, "criterion">): Check {
  return {
    outcome: "passed",
    method: "manual",
    checkedAt: BEFORE,
    checkedBy: "auditor",
    scope: "home",
    ...overrides,
  };
}

/** One check per criterion at AA, except the ones left out. */
function audit(overrides: Partial<Check> = {}, except: readonly string[] = []): readonly Check[] {
  return criteriaFor("AA")
    .filter((criterion) => !except.includes(criterion.id))
    .map((criterion) => check({ criterion: criterion.id, ...overrides }));
}

test("evidence that is all from after the claim's date leaves nothing, and says why", () => {
  const claim = assess(new Evidence(audit({ checkedAt: AFTER })), { asOf });

  assert.equal(claim.status, "incomplete");
  assert.deepEqual(claim.scopes, []);
  assert.equal(claim.reasons.length, 2);
  assert.equal(claim.reasons[0], "no evidence has been recorded");
  assert.ok(
    claim.reasons[1].startsWith(`${ALL} checks are dated after 2026-08-16 and were set aside`),
    "without this the claim denies evidence the reader can see in the trail",
  );
  assert.throws(() => statement(claim, decided, asOf), UnsupportedClaim);
});

test("a page first opened after the claim's date is not part of what was examined", () => {
  const evidence = new Evidence([...audit(), ...audit({ scope: "account", checkedAt: AFTER })]);

  const claim = assess(evidence, { asOf });
  assert.equal(claim.status, "conformant");
  assert.deepEqual(claim.scopes, ["home"]);

  const s = statement(claim, decided, asOf);
  assert.deepEqual(s.coverage, ["home"]);
  assert.ok(s.caveats.some((caveat) => caveat.includes("set aside")));
  assert.ok(!toMarkdown(s).includes("account"));

  // Asked for by name, the same page is a gap rather than a silent omission.
  const asked = assess(evidence, { asOf, scopes: ["home", "account"] });
  assert.equal(asked.status, "incomplete");
  assert.equal(asked.unevaluated.length, ALL);
  assert.ok(asked.reasons.some((reason) => reason.includes("no check at all (account)")));
  assert.ok(asked.reasons.some((reason) => reason.includes("set aside")));
});

test("the claim's date is compared to the time of a check, not only to its day", () => {
  const evidence = new Evidence([
    ...audit(),
    check({ criterion: "1.4.3", outcome: "failed", checkedAt: "2026-08-16T12:00:00Z" }),
  ]);

  const midnight = assess(evidence, { asOf });
  assert.equal(midnight.status, "conformant");
  assert.ok(midnight.reasons.some((reason) => reason.includes("set aside")));

  const noon = assess(evidence, { asOf: new Date("2026-08-16T12:00:00Z") });
  assert.equal(noon.status, "partially-conformant");
  assert.ok(!noon.reasons.some((reason) => reason.includes("set aside")));
});

// A check on the assessed build normally wins over any other. It cannot win
// from the future, and what it falls back to is then evidence to redo.
test("a check on the assessed build does not count before it was made", () => {
  const evidence = new Evidence([
    ...audit({ build: OLD_BUILD }),
    check({ criterion: "1.4.3", outcome: "failed", checkedAt: AFTER, build: NEW_BUILD }),
  ]);

  const before = assess(evidence, { asOf, build: NEW_BUILD });
  assert.equal(before.status, "conformant");
  assert.deepEqual(before.builds, [OLD_BUILD]);
  assert.equal(before.recheck.length, ALL);

  const contrast = before.recheck.find((item) => item.criterion.id === "1.4.3");
  assert.equal(contrast?.reason, "other-build");
  assert.equal(contrast?.lastBuild, OLD_BUILD);
  assert.equal(contrast?.lastCheckedAt, BEFORE);

  const later = assess(evidence, { asOf: new Date("2026-08-21T00:00:00Z"), build: NEW_BUILD });
  assert.deepEqual(
    later.failed.map((result) => result.criterion.id),
    ["1.4.3"],
  );
  assert.equal(later.recheck.length, ALL - 1);
});

test("only builds the claim rests on count towards spanning several", () => {
  const spansBuilds = (reasons: readonly string[]) =>
    reasons.some((reason) => reason.includes("the evidence spans"));

  const split = new Evidence([
    ...audit({ build: OLD_BUILD }),
    ...audit({ scope: "checkout", build: NEW_BUILD }),
  ]);
  const whole = assess(split, { asOf });
  assert.deepEqual(whole.builds, [OLD_BUILD, NEW_BUILD]);
  assert.ok(spansBuilds(whole.reasons));

  const narrowed = assess(split, { asOf, scopes: ["home"] });
  assert.deepEqual(narrowed.builds, [OLD_BUILD]);
  assert.ok(!spansBuilds(narrowed.reasons), "the other build belongs to a page outside the claim");

  const reaudited = new Evidence([
    ...audit({ build: OLD_BUILD }),
    ...audit({ checkedAt: "2026-08-10", build: NEW_BUILD }),
  ]);
  const current = assess(reaudited, { asOf });
  assert.deepEqual(reaudited.builds, [OLD_BUILD, NEW_BUILD]);
  assert.deepEqual(current.builds, [NEW_BUILD]);
  assert.ok(!spansBuilds(current.reasons), "superseded checks stay in the trail, not in the claim");
});

test("a scope opened for a single criterion is a gap, not an unknown name", () => {
  const evidence = new Evidence([...audit(), check({ criterion: "1.1.1", scope: "account" })]);
  const claim = assess(evidence, { asOf, scopes: ["home", "account"] });

  assert.equal(claim.status, "incomplete");
  assert.equal(claim.unevaluated.length, ALL - 1);
  assert.ok(!claim.reasons.some((reason) => reason.includes("no check at all")));
});

test("a scope name that differs only in case is reported, not matched", () => {
  const claim = assess(new Evidence(audit()), { asOf, scopes: ["home", "Home"] });

  assert.deepEqual(claim.scopes, ["home", "Home"]);
  assert.equal(claim.status, "incomplete");
  assert.deepEqual(claim.unevaluated[0].unevaluatedScopes, ["Home"]);
  assert.ok(claim.reasons.some((reason) => reason.includes("no check at all (Home)")));
});

test("changing the list of scopes afterwards does not widen the claim", () => {
  const asked = ["home"];
  const claim = assess(new Evidence(audit()), { asOf, scopes: asked });

  asked.push("checkout");

  assert.deepEqual(claim.scopes, ["home"]);
  assert.deepEqual(statement(claim, decided, asOf).coverage, ["home"]);
});

// When every criterion fails somewhere, none is left unevaluated and the claim
// can be published. The page nobody opened must not vanish behind the failures.
test("an unopened page is still named when every criterion already fails", () => {
  const evidence = new Evidence(audit({ outcome: "failed", note: "the page is one flat image" }));
  const claim = assess(evidence, { asOf, scopes: ["home", "account"] });

  assert.equal(claim.status, "non-conformant");
  assert.deepEqual(claim.unevaluated, []);

  const s = statement(claim, decided, asOf);
  assert.equal(s.status, "non-compliant");
  assert.equal(s.nonAccessibleContent.length, ALL);
  for (const item of s.nonAccessibleContent) {
    assert.deepEqual(item.failingScopes, ["home"]);
    assert.deepEqual(item.uncheckedScopes, ["account"]);
  }
  assert.ok(s.caveats.some((caveat) => caveat.includes("no check at all (account)")));
  assert.ok(toMarkdown(s).includes("Not checked at all on: account"));
});

test("a scanner's not applicable is qualified in the statement until a person confirms it", () => {
  const evidence = new Evidence([
    ...audit({}, ["1.2.2", "1.4.3"]),
    ...fromScanner({ inapplicable: [{ tags: ["wcag122"] }, { tags: ["wcag143"] }] }, run),
  ]);

  const scanned = assess(evidence, { asOf });
  assert.equal(scanned.status, "conformant");
  assert.deepEqual(
    scanned.unconfirmed.map((result) => result.criterion.id),
    ["1.2.2", "1.4.3"],
  );
  assert.deepEqual(
    scanned.overclaimed.map((result) => result.criterion.id),
    ["1.2.2"],
    "a scanner can settle contrast, and cannot settle whether there is video to caption",
  );

  const { caveats } = statement(scanned, decided, asOf);
  assert.ok(caveats.some((caveat) => caveat.includes("2 criteria rest on automated checks alone")));
  assert.ok(caveats.some((caveat) => caveat.includes("1 criteria are decided by a scanner alone")));

  for (const criterion of ["1.2.2", "1.4.3"]) {
    evidence.add(check({ criterion, outcome: "not-applicable", checkedAt: "2026-08-06" }));
  }
  const confirmed = assess(evidence, { asOf });
  assert.equal(confirmed.status, "conformant");
  assert.equal(
    confirmed.results.find((result) => result.criterion.id === "1.2.2")?.status,
    "not-applicable",
  );
  assert.deepEqual(confirmed.unconfirmed, []);
  assert.deepEqual(confirmed.overclaimed, []);
  assert.deepEqual(confirmed.reasons, []);
});

test("a scanner that finds a failure has not overclaimed anything", () => {
  const evidence = new Evidence([
    ...audit({}, ["1.1.1"]),
    ...fromScanner({ violations: [{ id: "image-alt", tags: ["wcag111"] }] }, run),
  ]);
  const claim = assess(evidence, { asOf });

  assert.deepEqual(
    claim.failed.map((result) => result.criterion.id),
    ["1.1.1"],
  );
  assert.equal(claim.failed[0].beyondAutomation, true);
  assert.deepEqual(claim.overclaimed, [], "missing alt text is a defect whoever finds it");
  assert.deepEqual(claim.unconfirmed, []);
});

test("a refused check leaves the trail as it was, and the refusal says which kind it is", () => {
  const evidence = new Evidence([check({ criterion: "4.1.2" })]);

  assert.throws(
    () => evidence.add(check({ criterion: "4.1.1" })),
    (error: unknown) =>
      error instanceof InvalidCheck &&
      error.message.includes("4.1.1 Parsing") &&
      !error.message.includes("unknown success criterion"),
  );
  // AAA was never removed; it is outside the catalogue, which is another answer.
  assert.throws(
    () => evidence.add(check({ criterion: "1.4.6" })),
    (error: unknown) =>
      error instanceof InvalidCheck &&
      error.message.includes("unknown success criterion") &&
      !error.message.includes("removed"),
  );

  assert.deepEqual(
    evidence.checks.map((recorded) => recorded.criterion),
    ["4.1.2"],
  );
});

// Older rule sets still tag 4.1.1. Evidence refuses it, so the import has to
// drop it without losing the rest of the run.
test("a scanner rule tagged with a removed criterion does not block the import", () => {
  const checks = fromScanner(
    { violations: [{ id: "duplicate-id-aria", tags: ["wcag2a", "wcag411", "wcag412"] }] },
    run,
  );

  assert.deepEqual(
    new Evidence(checks).checks.map((recorded) => [recorded.criterion, recorded.outcome]),
    [["4.1.2", "failed"]],
  );
});
