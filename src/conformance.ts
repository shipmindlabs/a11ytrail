/**
 * Turning evidence into a conformance claim — including the claim nobody wants
 * to make, which is "we do not know yet".
 *
 * WCAG's own conformance requirement is unforgiving on purpose: a claim at a
 * level means every criterion at that level is satisfied. There is no partial
 * credit and no averaging. So an unevaluated criterion cannot be quietly
 * treated as a pass, and this module refuses to do it.
 */

import { AUTOMATABLE, criteriaFor, type Criterion, type Level } from "./criteria.ts";
import { Evidence } from "./evidence.ts";
import type { Check } from "./evidence.ts";

export type CriterionStatus =
  | "satisfied"
  | "failed"
  /** Fails somewhere, holds or is unchecked elsewhere: a failure with a limit. */
  | "partial"
  | "not-applicable"
  /** Nobody has looked, or nobody has looked everywhere. */
  | "not-evaluated"
  /** Looked at, undecided. */
  | "inconclusive";

/** Why a check no longer says anything about the build being assessed. */
export type StaleReason =
  /** Older than the staleness window. */
  | "aged-out"
  /** Recorded against a build that is not the one being assessed. */
  | "other-build"
  /** Records no build, so it cannot be tied to the one being assessed. */
  | "build-unknown";

export type StaleCheck = {
  readonly check: Check;
  readonly reason: StaleReason;
};

/** One check to re-run, named by what it covers. */
export type Recheck = {
  readonly criterion: Criterion;
  readonly scope: string;
  readonly reason: StaleReason;
  readonly lastCheckedAt: string;
  readonly lastBuild?: string;
};

export type CriterionResult = {
  readonly criterion: Criterion;
  readonly status: CriterionStatus;
  /**
   * The checks the status rests on: the most recent one per covered scope. A
   * claim that cannot show the evidence under it is the kind that collapses
   * when someone asks to see it.
   */
  readonly checks: readonly Check[];
  /** Scopes with no check for this criterion at all. */
  readonly unevaluatedScopes: readonly string[];
  /** Checks that aged out or belong to another build, with which of the two. */
  readonly staleChecks: readonly StaleCheck[];
  /**
   * True when every check behind this status came from a scanner. Automated
   * tools settle roughly a quarter to a third of accessibility problems, so
   * this marks a criterion no person has confirmed — whether it was recorded
   * as a pass or as not applicable.
   */
  readonly automatedOnly: boolean;
  /**
   * True when a scanner alone decided a criterion scanners cannot settle —
   * whether alt text is meaningful, whether focus order makes sense, whether
   * there is a time limit to adjust. This is not weak evidence, it is absent
   * evidence wearing a green tick.
   */
  readonly beyondAutomation: boolean;
};

export type ClaimStatus =
  | "conformant"
  | "partially-conformant"
  | "non-conformant"
  /** Evidence is missing; no claim can be made yet. */
  | "incomplete";

export type Claim = {
  readonly level: Level;
  readonly status: ClaimStatus;
  /** The build the claim is about, when one was named. */
  readonly build?: string;
  /** The builds the evidence under this claim was actually taken on. */
  readonly builds: readonly string[];
  /**
   * The scopes the claim covers: the pages, views and components that were
   * examined, which is not everything the service is made of.
   */
  readonly scopes: readonly string[];
  readonly results: readonly CriterionResult[];
  readonly failed: readonly CriterionResult[];
  readonly unevaluated: readonly CriterionResult[];
  readonly stale: readonly CriterionResult[];
  /** Every criterion and scope whose evidence no longer applies: the work list. */
  readonly recheck: readonly Recheck[];
  /** Settled — passed or marked not applicable — by scanners alone. */
  readonly unconfirmed: readonly CriterionResult[];
  /** Settled by a scanner for a criterion no scanner can settle. */
  readonly overclaimed: readonly CriterionResult[];
  /** Why the claim is what it is, in one sentence per reason. */
  readonly reasons: readonly string[];
};

export type AssessOptions = {
  readonly level?: Level;
  /**
   * Scopes the claim covers. Defaults to every scope in the evidence. A name
   * given twice covers the same part of the service twice, so it is counted
   * once, where it was first named.
   */
  readonly scopes?: readonly string[];
  /** Evidence older than this many days is stale. Defaults to 365. */
  readonly staleAfterDays?: number;
  /**
   * The build the claim is about — a version, a tag, a commit. Given one, a
   * check recorded against another build, or against none, needs re-running:
   * a pass on the release before last says nothing about what ships today.
   */
  readonly build?: string;
  /**
   * The date the assessment is made. Injectable so reports are reproducible,
   * which also decides what the claim may rest on: a check dated after this
   * was not known then and is left out, so the scope falls back to an earlier
   * check or stays unevaluated.
   */
  readonly asOf?: Date;
};

/** The assessment itself cannot be run as asked. */
export class InvalidAssessment extends Error {}

export function assess(evidence: Evidence, options: AssessOptions = {}): Claim {
  const level = options.level ?? "AA";
  const asOf = options.asOf ?? new Date();
  const staleAfterDays = options.staleAfterDays ?? 365;
  const build = options.build;

  validateOptions(build, staleAfterDays, asOf);

  const dated = datedBy(evidence, asOf);
  const setAside = evidence.checks.length - dated.checks.length;
  const scopes = options.scopes === undefined ? dated.scopes : coveredScopes(options.scopes);
  const examined = new Set(dated.scopes);
  const unexamined = scopes.filter((scope) => !examined.has(scope));

  const results = criteriaFor(level).map((criterion) =>
    assessCriterion(criterion, dated, scopes, asOf, staleAfterDays, build),
  );

  const failed = results.filter((r) => r.status === "failed" || r.status === "partial");
  const unevaluated = results.filter(
    (r) => r.status === "not-evaluated" || r.status === "inconclusive",
  );
  const stale = results.filter((r) => r.staleChecks.length > 0);
  const recheck = results.flatMap((result) =>
    result.staleChecks.map((entry) => ({
      criterion: result.criterion,
      scope: entry.check.scope,
      reason: entry.reason,
      lastCheckedAt: entry.check.checkedAt,
      lastBuild: entry.check.build,
    })),
  );
  const unconfirmed = results.filter((r) => r.automatedOnly && settled(r.status));
  const overclaimed = results.filter((r) => r.beyondAutomation && settled(r.status));
  const builds = [
    ...new Set(
      results.flatMap((result) =>
        result.checks.flatMap((check) => (check.build ? [check.build] : [])),
      ),
    ),
  ].sort();
  // A criterion that fails on the checkout page and was never looked at on the
  // account page is decided, but only for what was looked at. Without this the
  // gap would disappear behind the failure it shares a criterion with.
  const partlyCovered = results.filter(
    (r) => r.unevaluatedScopes.length > 0 && r.status !== "not-evaluated",
  );

  const reasons: string[] = [];
  let status: ClaimStatus;
  if (scopes.length === 0) {
    status = "incomplete";
    reasons.push("no evidence has been recorded");
  } else if (unevaluated.length > 0) {
    // The honest answer, and the one most reports skip.
    status = "incomplete";
    reasons.push(
      `${unevaluated.length} of ${results.length} criteria have no conclusive evidence, so conformance cannot be claimed`,
    );
  } else if (failed.length === 0) {
    status = "conformant";
  } else if (failed.length === results.length) {
    status = "non-conformant";
    reasons.push("no criterion is satisfied across the covered scopes");
  } else {
    status = "partially-conformant";
    reasons.push(`${failed.length} criteria are not satisfied across the covered scopes`);
  }

  // Reported per criterion, a scope the evidence never mentions reads as a
  // criterion-shaped gap in the audit, repeated once per criterion — when what
  // happened is that one name matched nothing at all.
  if (unexamined.length > 0) {
    reasons.push(
      `${unexamined.length} of the scopes asked about appear in no check at all (${unexamined.join(", ")}): a mistyped name, or a page nobody opened`,
    );
  }

  if (partlyCovered.length > 0) {
    reasons.push(
      `${partlyCovered.length} criteria are decided on part of the covered scopes only, and the rest is unknown rather than passing`,
    );
  }

  if (setAside > 0) {
    reasons.push(
      `${setAside} checks are dated after ${isoDate(asOf)} and were set aside, so this claim rests only on what was recorded by then`,
    );
  }

  const agedOut = countStale(results, "aged-out");
  if (agedOut > 0) {
    reasons.push(`${agedOut} criteria rest on evidence older than ${staleAfterDays} days`);
  }

  const otherBuild = countStale(results, "other-build");
  if (build !== undefined && otherBuild > 0) {
    reasons.push(
      `${otherBuild} criteria rest on evidence from a build other than ${build}, and need re-checking`,
    );
  }

  const buildUnknown = countStale(results, "build-unknown");
  if (build !== undefined && buildUnknown > 0) {
    reasons.push(
      `${buildUnknown} criteria rest on evidence that does not say which build it was taken on`,
    );
  }

  // Nothing above catches this: with no build to assess against, a check from
  // two releases ago is as current as one from this morning, and the claim ends
  // up describing a state of the product that never shipped.
  if (build === undefined && builds.length > 1) {
    reasons.push(
      `the evidence spans ${builds.length} builds (${builds.join(", ")}) and the claim names none, so it does not describe one state of the product`,
    );
  }

  if (unconfirmed.length > 0) {
    reasons.push(
      `${unconfirmed.length} criteria rest on automated checks alone, which settle only part of WCAG`,
    );
  }

  if (overclaimed.length > 0) {
    reasons.push(
      `${overclaimed.length} criteria are decided by a scanner alone although no scanner can settle them`,
    );
  }

  return {
    level,
    status,
    build,
    builds,
    scopes,
    results,
    failed,
    unevaluated,
    stale,
    recheck,
    unconfirmed,
    overclaimed,
    reasons,
  };
}

/**
 * The scopes a claim is narrowed to, as the caller asked for them.
 *
 * A name given twice is one part of the service, so it is kept once and in the
 * position it was first named: left as given it would be assessed twice,
 * counted twice among the gaps, and declared twice in the published statement,
 * which reads as a wider examination than was made.
 */
function coveredScopes(scopes: readonly string[]): readonly string[] {
  for (const scope of scopes) {
    if (!scope.trim()) {
      throw new InvalidAssessment(
        "the claim is asked to cover a scope with no name: name the part of the service, or pass no scopes at all to say nothing has been examined",
      );
    }
  }
  return [...new Set(scopes)];
}

/**
 * The statuses that close a criterion and let a claim stand on it.
 *
 * Not applicable is one of them, which is why it is checked for the same
 * things a pass is: "the criterion cannot apply here" is a decision about the
 * content, and a rule that matched nothing has not made it.
 */
function settled(status: CriterionStatus): boolean {
  return status === "satisfied" || status === "not-applicable";
}

/**
 * The evidence as it stood on the date being assessed.
 *
 * A check dated after that date was not known then, so letting it decide the
 * claim would make the same call answer differently depending on when it runs —
 * which is the opposite of what asOf is for. The scope it would have spoken for
 * falls back to its last earlier check, or has none and is unevaluated.
 */
function datedBy(evidence: Evidence, asOf: Date): Evidence {
  const known = evidence.checks.filter((check) => Date.parse(check.checkedAt) <= asOf.getTime());
  return known.length === evidence.checks.length ? evidence : new Evidence(known);
}

function isoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function validateOptions(build: string | undefined, staleAfterDays: number, asOf: Date): void {
  if (build !== undefined && !build.trim()) {
    throw new InvalidAssessment(
      "the build to assess against is empty: leave it out to fall back on dates alone, rather than measuring evidence against a build nobody can identify",
    );
  }
  if (!Number.isFinite(staleAfterDays) || staleAfterDays <= 0) {
    throw new InvalidAssessment(
      `staleAfterDays must be a positive number of days, not ${staleAfterDays}: a window that closes at once makes every check stale and none of them informative`,
    );
  }
  if (Number.isNaN(asOf.getTime())) {
    throw new InvalidAssessment(
      "the date of the assessment is unreadable, so nothing can be called stale or current",
    );
  }
}

function countStale(results: readonly CriterionResult[], reason: StaleReason): number {
  return results.filter((r) => r.staleChecks.some((entry) => entry.reason === reason)).length;
}

function assessCriterion(
  criterion: Criterion,
  evidence: Evidence,
  scopes: readonly string[],
  asOf: Date,
  staleAfterDays: number,
  build: string | undefined,
): CriterionResult {
  // Naming a build changes which check speaks for a scope: the one taken on
  // that build, even when a later check exists for another.
  const latest = evidence
    .latestPerScope(criterion.id, build)
    .filter((c) => scopes.includes(c.scope));
  const covered = new Set(latest.map((check) => check.scope));
  const unevaluatedScopes = scopes.filter((scope) => !covered.has(scope));

  const staleBefore = asOf.getTime() - staleAfterDays * 24 * 60 * 60 * 1000;
  const staleChecks: StaleCheck[] = [];
  for (const check of latest) {
    const reason = staleness(check, staleBefore, build);
    if (reason) staleChecks.push({ check, reason });
  }

  const outcomes = new Set(latest.map((check) => check.outcome));
  const automatedOnly =
    latest.length > 0 && latest.every((check) => check.method === "automated");

  // The order matters. A failure anywhere outranks a pass everywhere else: a
  // criterion that fails on the checkout page is not satisfied because it holds
  // on the home page. But a gap in coverage is not a failure — it is a gap, and
  // reporting it as a failure would send someone to fix code that may be fine
  // while the actual answer is "nobody has looked at that page". A gap is not a
  // pass either: passing on the pages that were checked says nothing about the
  // ones that were not, so the criterion stays unevaluated until they are.
  let status: CriterionStatus;
  if (latest.length === 0) {
    status = "not-evaluated";
  } else if (outcomes.has("failed")) {
    status =
      outcomes.has("passed") || outcomes.has("not-applicable") || unevaluatedScopes.length > 0
        ? "partial"
        : "failed";
  } else if (outcomes.has("inconclusive")) {
    status = "inconclusive";
  } else if (unevaluatedScopes.length > 0) {
    status = "not-evaluated";
  } else if (outcomes.size === 1 && outcomes.has("not-applicable")) {
    status = "not-applicable";
  } else {
    status = "satisfied";
  }

  return {
    criterion,
    status,
    checks: latest,
    unevaluatedScopes,
    staleChecks,
    automatedOnly,
    beyondAutomation: automatedOnly && !AUTOMATABLE.has(criterion.id),
  };
}

/**
 * Stale evidence is not voided evidence: it still says what somebody found,
 * and the claim keeps standing on it while saying so. What changes is that the
 * check lands on the list of things to re-run.
 *
 * The build is looked at before the date because when both apply, re-running
 * the check against the current build answers the age question too.
 */
function staleness(
  check: Check,
  staleBefore: number,
  build: string | undefined,
): StaleReason | undefined {
  if (build !== undefined) {
    if (check.build === undefined) return "build-unknown";
    if (check.build !== build) return "other-build";
  }
  if (Date.parse(check.checkedAt) < staleBefore) return "aged-out";
  return undefined;
}
