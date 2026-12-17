import { test } from "node:test";
import assert from "node:assert/strict";

import { criteriaFor } from "../src/criteria.ts";
import { assess, InvalidAssessment } from "../src/conformance.ts";
import { Evidence, InvalidCheck, type Check } from "../src/evidence.ts";

const asOf = new Date("2026-08-16T00:00:00Z");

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

/** Evidence that passes every criterion at level AA, on one scope. */
function fullPass(scope = "home", checkedAt = "2026-08-01", build?: string): Evidence {
  const evidence = new Evidence();
  for (const criterion of criteriaFor("AA")) {
    evidence.add(check({ criterion: criterion.id, scope, checkedAt, ...(build ? { build } : {}) }));
  }
  return evidence;
}

/** A manual pass everywhere, except that only a scanner decided 2.2.1. */
function scannerDecidedTiming(): Evidence {
  return new Evidence(
    fullPass().checks.map((c) =>
      c.criterion === "2.2.1"
        ? {
            ...c,
            outcome: "not-applicable" as const,
            method: "automated" as const,
            tool: "axe-core",
            checkedBy: "ci",
          }
        : c,
    ),
  );
}

test("a complete pass is conformant", () => {
  const claim = assess(fullPass(), { asOf });
  assert.equal(claim.status, "conformant");
  assert.equal(claim.failed.length, 0);
  assert.equal(claim.unevaluated.length, 0);
});

// The rule the whole module exists to enforce: WCAG gives no partial credit,
// so an unevaluated criterion blocks the claim rather than being assumed fine.
test("one unevaluated criterion makes the claim incomplete, not conformant", () => {
  const withGap = new Evidence(fullPass().checks.filter((c) => c.criterion !== "2.4.7"));

  const claim = assess(withGap, { asOf });
  assert.equal(claim.status, "incomplete");
  assert.equal(claim.unevaluated.length, 1);
  assert.equal(claim.unevaluated[0].criterion.id, "2.4.7");
  assert.match(claim.reasons[0], /cannot be claimed/);
});

test("a failure makes the claim partially conformant", () => {
  const evidence = new Evidence(
    fullPass().checks.map((c) =>
      c.criterion === "1.4.3" ? { ...c, outcome: "failed" as const } : c,
    ),
  );
  const claim = assess(evidence, { asOf });

  assert.equal(claim.status, "partially-conformant");
  assert.deepEqual(
    claim.failed.map((f) => f.criterion.id),
    ["1.4.3"],
  );
});

// A gap in coverage is not a defect. Reporting it as one sends someone to fix
// code that may be fine, when the real answer is that nobody looked.
test("a criterion checked on one page and not another is incomplete, not failed", () => {
  const evidence = fullPass("home");
  for (const criterion of criteriaFor("AA")) {
    if (criterion.id !== "1.4.3") {
      evidence.add(check({ criterion: criterion.id, scope: "checkout" }));
    }
  }

  const claim = assess(evidence, { asOf });
  const result = claim.results.find((r) => r.criterion.id === "1.4.3")!;

  assert.equal(result.status, "not-evaluated");
  assert.deepEqual(result.unevaluatedScopes, ["checkout"]);
  assert.equal(claim.failed.length, 0, "a coverage gap must not be reported as a failure");
  assert.equal(claim.status, "incomplete");
});

test("a failure on one page is not rescued by a pass on another", () => {
  const evidence = fullPass("home");
  for (const criterion of criteriaFor("AA")) {
    evidence.add(
      check({
        criterion: criterion.id,
        scope: "checkout",
        outcome: criterion.id === "2.1.1" ? "failed" : "passed",
      }),
    );
  }

  const claim = assess(evidence, { asOf });
  assert.equal(claim.results.find((r) => r.criterion.id === "2.1.1")!.status, "partial");
  assert.equal(claim.status, "partially-conformant");
});

test("not-applicable satisfies a criterion without pretending it was tested", () => {
  const evidence = new Evidence(
    fullPass().checks.map((c) =>
      c.criterion === "1.2.4"
        ? { ...c, outcome: "not-applicable" as const, note: "no live audio" }
        : c,
    ),
  );
  const claim = assess(evidence, { asOf });

  assert.equal(claim.status, "conformant");
  assert.equal(claim.results.find((r) => r.criterion.id === "1.2.4")!.status, "not-applicable");
});

test("an inconclusive check never counts as a pass", () => {
  const evidence = new Evidence(
    fullPass().checks.map((c) =>
      c.criterion === "1.3.1" ? { ...c, outcome: "inconclusive" as const } : c,
    ),
  );
  const claim = assess(evidence, { asOf });

  assert.equal(claim.status, "incomplete");
  assert.equal(claim.results.find((r) => r.criterion.id === "1.3.1")!.status, "inconclusive");
});

test("a later check supersedes an earlier one for the same scope", () => {
  const evidence = fullPass();
  evidence.add(check({ criterion: "1.4.3", outcome: "failed", checkedAt: "2026-07-01" }));
  // That failure predates the pass recorded by fullPass on 2026-08-01.
  assert.equal(assess(evidence, { asOf }).status, "conformant");

  evidence.add(check({ criterion: "1.4.3", outcome: "failed", checkedAt: "2026-08-10" }));
  assert.equal(assess(evidence, { asOf }).status, "partially-conformant");
});

// What asOf is for: re-running the same report has to give the same answer, so
// a check dated after it cannot decide the claim — it was not known then.
test("a claim as of a date rests only on the checks dated by then", () => {
  const evidence = new Evidence(fullPass().checks.filter((c) => c.criterion !== "2.4.7"));
  evidence.add(check({ criterion: "1.4.3", outcome: "failed", checkedAt: "2026-09-10" }));
  evidence.add(check({ criterion: "2.4.7", checkedAt: "2026-09-10" }));

  const august = assess(evidence, { asOf });

  assert.equal(
    august.results.find((r) => r.criterion.id === "1.4.3")!.status,
    "satisfied",
    "the scope falls back to the last check dated by then",
  );
  assert.deepEqual(
    august.unevaluated.map((r) => r.criterion.id),
    ["2.4.7"],
    "a scope whose only check comes later has nothing to fall back on",
  );
  assert.equal(august.status, "incomplete");
  assert.match(august.reasons.join(" "), /2 checks are dated after 2026-08-16 and were set aside/);

  const september = assess(evidence, { asOf: new Date("2026-09-15T00:00:00Z") });

  assert.equal(september.status, "partially-conformant");
  assert.deepEqual(
    september.failed.map((r) => r.criterion.id),
    ["1.4.3"],
  );
  assert.ok(!september.reasons.some((reason) => /set aside/.test(reason)));
});

// Reported only per criterion, a page the evidence never mentions reads as a
// coverage gap repeated once per criterion, when what happened is that one name
// matched nothing at all.
test("a claimed scope that no check mentions is named in the reasons", () => {
  const claim = assess(fullPass(), { asOf, scopes: ["home", "accunt"] });

  assert.equal(claim.status, "incomplete");
  assert.match(
    claim.reasons.join(" "),
    /1 of the scopes asked about appear in no check at all \(accunt\)/,
  );
});

test("several such scopes are named in the order they were asked about", () => {
  const claim = assess(fullPass(), { asOf, scopes: ["checkout", "home", "account"] });

  assert.match(
    claim.reasons.join(" "),
    /2 of the scopes asked about appear in no check at all \(checkout, account\)/,
  );
});

test("scopes the evidence covers are not reported as unexamined", () => {
  const evidence = fullPass("home");
  for (const criterion of criteriaFor("AA")) {
    evidence.add(check({ criterion: criterion.id, scope: "checkout" }));
  }

  for (const claim of [
    assess(evidence, { asOf }),
    assess(evidence, { asOf, scopes: ["checkout", "home"] }),
  ]) {
    assert.equal(claim.status, "conformant");
    assert.ok(!claim.reasons.some((reason) => /no check at all/.test(reason)));
  }
});

// The claim rests on the evidence as it stood on asOf, so a page whose audit is
// dated next month is as unexamined as one nobody ever opened.
test("a scope whose only checks come later is unexamined as of that date", () => {
  const evidence = fullPass("home");
  for (const criterion of criteriaFor("AA")) {
    evidence.add(check({ criterion: criterion.id, scope: "account", checkedAt: "2026-09-01" }));
  }

  assert.match(
    assess(evidence, { asOf, scopes: ["home", "account"] }).reasons.join(" "),
    /no check at all \(account\)/,
  );
  assert.ok(
    !assess(evidence, {
      asOf: new Date("2026-09-15T00:00:00Z"),
      scopes: ["home", "account"],
    }).reasons.some((reason) => /no check at all/.test(reason)),
  );
});

test("evidence that has aged out is reported without silently voiding the claim", () => {
  const claim = assess(fullPass("home", "2024-01-01"), { asOf, staleAfterDays: 365 });
  assert.equal(claim.status, "conformant");
  assert.ok(claim.stale.length > 0);
  assert.match(claim.reasons.join(" "), /older than 365 days/);
});

// A check from two releases ago is not evidence about today's build.
test("evidence from another build is flagged rather than taken as current", () => {
  const claim = assess(fullPass("home", "2026-08-01", "2026.8.1"), { asOf, build: "2026.9.0" });

  assert.equal(claim.build, "2026.9.0");
  assert.equal(claim.status, "conformant");
  assert.equal(claim.stale.length, claim.results.length);
  assert.match(claim.reasons.join(" "), /build other than 2026\.9\.0/);
});

test("re-checking against the build being assessed clears the flag", () => {
  const claim = assess(fullPass("home", "2026-08-01", "2026.9.0"), { asOf, build: "2026.9.0" });

  assert.deepEqual(claim.stale, []);
  assert.deepEqual(claim.recheck, []);
  assert.ok(!claim.reasons.some((reason) => /build/.test(reason)));
});

// The check that speaks for a build is the one taken on it, not the most recent
// one overall: a result from a branch build answers a different question.
test("a check on the build being assessed outranks a later one from another build", () => {
  const evidence = fullPass("home", "2026-08-01", "2026.9.0");
  evidence.add(
    check({
      criterion: "1.4.3",
      outcome: "failed",
      checkedAt: "2026-08-10",
      build: "2026.8.1",
    }),
  );

  const claim = assess(evidence, { asOf, build: "2026.9.0" });
  assert.equal(claim.status, "conformant");
  assert.deepEqual(claim.stale, []);

  // With no build named, the later check is simply the current one.
  assert.equal(assess(evidence, { asOf }).status, "partially-conformant");
});

test("a scope with no check on the assessed build falls back, and says so", () => {
  const evidence = fullPass("home", "2026-08-01", "2026.9.0");
  for (const criterion of criteriaFor("AA")) {
    evidence.add(
      check({
        criterion: criterion.id,
        scope: "checkout",
        checkedAt: "2026-07-01",
        build: "2026.8.1",
      }),
    );
  }

  const claim = assess(evidence, { asOf, build: "2026.9.0" });

  assert.equal(claim.status, "conformant");
  assert.deepEqual([...new Set(claim.recheck.map((item) => item.scope))], ["checkout"]);
  assert.ok(claim.recheck.every((item) => item.reason === "other-build"));
});

test("a check that does not say which build it applies to cannot be tied to one", () => {
  const claim = assess(fullPass(), { asOf, build: "2026.9.0" });

  assert.ok(claim.recheck.every((item) => item.reason === "build-unknown"));
  assert.match(claim.reasons.join(" "), /does not say which build/);
});

test("the claim names what to re-run, by criterion and scope", () => {
  const evidence = fullPass("home", "2026-08-01", "2026.8.1");
  for (const criterion of criteriaFor("AA")) {
    evidence.add(check({ criterion: criterion.id, scope: "checkout", build: "2026.9.0" }));
  }

  const claim = assess(evidence, { asOf, build: "2026.9.0" });

  assert.deepEqual([...new Set(claim.recheck.map((item) => item.scope))], ["home"]);
  const contrast = claim.recheck.find((item) => item.criterion.id === "1.4.3")!;
  assert.equal(contrast.reason, "other-build");
  assert.equal(contrast.lastBuild, "2026.8.1");
  assert.equal(contrast.lastCheckedAt, "2026-08-01");
});

// Re-running the check against the current build answers the age question too.
test("a build mismatch is reported instead of age when both apply", () => {
  const claim = assess(fullPass("home", "2020-01-01", "2020.1.0"), { asOf, build: "2026.9.0" });

  assert.ok(claim.recheck.every((item) => item.reason === "other-build"));
  assert.ok(!claim.reasons.some((reason) => /older than/.test(reason)));
});

test("without a build to assess against, only age makes evidence stale", () => {
  const claim = assess(fullPass("home", "2020-01-01", "2020.1.0"), { asOf });

  assert.equal(claim.build, undefined);
  assert.ok(claim.recheck.every((item) => item.reason === "aged-out"));
  assert.match(claim.reasons.join(" "), /older than 365 days/);
});

// Nothing else catches this: with no build named, a check from the release
// before last is as current as one from this morning.
test("a claim resting on several builds and naming none is called out", () => {
  const evidence = fullPass("home", "2026-08-01", "2026.8.1");
  for (const criterion of criteriaFor("AA")) {
    evidence.add(check({ criterion: criterion.id, scope: "checkout", build: "2026.9.0" }));
  }

  const claim = assess(evidence, { asOf });

  assert.equal(claim.status, "conformant");
  assert.deepEqual(claim.builds, ["2026.8.1", "2026.9.0"]);
  assert.match(claim.reasons.join(" "), /spans 2 builds \(2026\.8\.1, 2026\.9\.0\)/);
});

test("evidence taken on one build needs no such warning", () => {
  const claim = assess(fullPass("home", "2026-08-01", "2026.9.0"), { asOf });

  assert.deepEqual(claim.builds, ["2026.9.0"]);
  assert.ok(!claim.reasons.some((reason) => /spans/.test(reason)));
});

test("an assessment nobody could reproduce is refused rather than run", () => {
  assert.throws(() => assess(fullPass(), { asOf, build: "  " }), InvalidAssessment);
  assert.throws(() => assess(fullPass(), { asOf, staleAfterDays: 0 }), InvalidAssessment);
  assert.throws(() => assess(fullPass(), { asOf, staleAfterDays: -30 }), InvalidAssessment);
  assert.throws(() => assess(fullPass(), { asOf: new Date("whenever") }), InvalidAssessment);
});

test("an empty build is refused rather than recorded", () => {
  assert.throws(
    () => new Evidence().add(check({ criterion: "1.4.3", build: "  " })),
    InvalidCheck,
  );
  assert.deepEqual(fullPass("home", "2026-08-01", "2026.8.1").builds, ["2026.8.1"]);
});

// A scanner passing "images have alt text" says nothing about whether the alt
// text means anything.
test("a scanner-only pass on a criterion no scanner can settle is called out", () => {
  const evidence = new Evidence();
  for (const criterion of criteriaFor("AA")) {
    evidence.add(
      check({ criterion: criterion.id, method: "automated", tool: "axe-core", checkedBy: "ci" }),
    );
  }

  const claim = assess(evidence, { asOf });
  assert.equal(claim.status, "conformant");
  assert.ok(claim.unconfirmed.length > 40, "most criteria rest on a scanner alone");
  assert.ok(
    claim.overclaimed.some((r) => r.criterion.id === "1.1.1"),
    "1.1.1 cannot be settled by a scanner and must be flagged",
  );
  assert.match(claim.reasons.join(" "), /no scanner can settle them/);
});

// "Nothing here to check" is a verdict too: no rule matched, which is not the
// same as there being no time limit anywhere on the page.
test("a scanner-only not-applicable closes a criterion with nobody confirming it", () => {
  const claim = assess(scannerDecidedTiming(), { asOf });

  assert.equal(claim.status, "conformant");
  assert.equal(claim.results.find((r) => r.criterion.id === "2.2.1")!.status, "not-applicable");
  assert.deepEqual(
    claim.unconfirmed.map((r) => r.criterion.id),
    ["2.2.1"],
  );
  assert.deepEqual(
    claim.overclaimed.map((r) => r.criterion.id),
    ["2.2.1"],
    "no scanner decides whether there is a time limit to adjust",
  );
  assert.match(claim.reasons.join(" "), /no scanner can settle them/);
});

test("a person agreeing the criterion does not apply clears both flags", () => {
  const evidence = scannerDecidedTiming().add(
    check({ criterion: "2.2.1", outcome: "not-applicable", checkedAt: "2026-08-10" }),
  );

  const claim = assess(evidence, { asOf });

  assert.equal(claim.results.find((r) => r.criterion.id === "2.2.1")!.status, "not-applicable");
  assert.deepEqual(claim.unconfirmed, []);
  assert.deepEqual(claim.overclaimed, []);
  assert.ok(!claim.reasons.some((reason) => /scanner/.test(reason)));
});

test("no evidence at all is incomplete, and says so plainly", () => {
  const claim = assess(new Evidence(), { asOf });
  assert.equal(claim.status, "incomplete");
  assert.deepEqual(claim.reasons, ["no evidence has been recorded"]);
});

test("level A claims cover fewer criteria than level AA", () => {
  const a = assess(fullPass(), { asOf, level: "A" }).results.length;
  const aa = assess(fullPass(), { asOf, level: "AA" }).results.length;
  assert.ok(a < aa);
  assert.equal(aa, criteriaFor("AA").length);
});

test("evidence refuses what cannot support a claim", () => {
  const evidence = new Evidence();
  assert.throws(() => evidence.add(check({ criterion: "9.9.9" })), InvalidCheck);
  assert.throws(() => evidence.add(check({ criterion: "1.1.1", checkedBy: " " })), InvalidCheck);
  assert.throws(
    () => evidence.add(check({ criterion: "1.1.1", checkedAt: "whenever" })),
    InvalidCheck,
  );
  assert.throws(() => evidence.add(check({ criterion: "1.1.1", scope: "" })), InvalidCheck);
  // An automated result nobody can reproduce is not evidence.
  assert.throws(
    () => evidence.add(check({ criterion: "1.1.1", method: "automated" })),
    InvalidCheck,
  );
});

test("evidence survives a round trip through JSON", () => {
  const evidence = fullPass("home", "2026-08-01", "2026.8.1");
  const restored = Evidence.fromJSON(JSON.parse(JSON.stringify(evidence)));
  assert.deepEqual(restored.checks, evidence.checks);
});
