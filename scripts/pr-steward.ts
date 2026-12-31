import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { classifyFireError, fireRoutine, github, type Fetch, type Routine } from './auto-start.ts';
import { currentMilestone, graphql, milestoneOrder } from './board-sync.ts';
import { COMMENT_PAGE, fillCommentWindow, PAGE_INFO, type CommentPage } from './comment-window.ts';
import { ApiMeter, softFail } from './rate-limit.ts';
import { autoResolve, type AutoResolveResult } from './auto-resolve.ts';
import { markerFor } from './failure-report.ts';
import { isMilestoneDone, releaseVersion } from './milestone-report.ts';

// The PR steward (docs/agents/issue-tracker.md → PR steward, ADR-0008): run by
// .github/workflows/pr-steward.yml after CI and the CI review, on PR comments and reviews, on a
// push to main and on a schedule. Each run reconciles every open PR: fire a steward round (a
// cloud task that fixes conflicts, CI, review findings and comments), merge the base into a PR
// that is only behind, hand a stuck PR to the maintainer, or squash-merge a finished one.
// `decide` is pure; `act` and the CLI at the bottom do the writing.

/** Starts the CI review's comment (.github/workflows/claude-code-review.yml). */
export const REVIEW_HEADING = '## Code review (mattpocock-skills:code-review)';
/** Ends a CI review with no findings on either axis: nothing to answer, so no steward round (#303). */
export const CLEAN_REVIEW_MARKER = '<!-- code-review:clean -->';
/**
 * Posted by the Action when it asks for a missing CI review (#209), with the head commit it asked
 * for: a PR marked ready while it conflicts never starts the review workflow, as GitHub runs no
 * `pull_request` workflow on a conflicted PR. One request per head commit, so a failing review job
 * doesn't loop.
 */
export const REVIEW_REQUEST_MARKER = '<!-- pr-steward:review-requested';
export const reviewRequestMarker = (sha: string) => `${REVIEW_REQUEST_MARKER} sha=${sha} -->`;
/** Re-runs the CI review (.github/workflows/claude-code-review.yml). */
const REVIEW_AGAIN_LABEL = 'review-again';
/** Posted by the Action when it fires a round. */
export const ROUND_MARKER = '<!-- pr-steward:round -->';
/** Posted by the steward (or implement) agent when it has finished a round. */
export const DONE_MARKER = '<!-- pr-steward:done -->';

/**
 * A round puts this in its done comment when the only red checks are screenshot baselines that
 * changed on purpose (#472). The script then starts *Update snapshots*, so it doesn't depend on
 * what the session is allowed to call.
 */
export const SNAPSHOTS_MARKER = '<!-- pr-steward:update-snapshots -->';
/** Posted by the Action when it starts the run: answers the latest request, so one request starts one run. */
export const SNAPSHOTS_STARTED_MARKER = '<!-- pr-steward:update-snapshots-started -->';
const SNAPSHOTS_LABEL = 'update-snapshots';

const ROUND_META = '<!-- pr-steward:round-meta';
/**
 * The hidden line under a round marker: why the round fired, and the base branch's head then
 * (#183). `free=1` marks a front-of-queue round that main moving caused (#473): it doesn't count.
 */
export const roundMeta = (reasons: readonly Reason[], baseSha: string, free = false) =>
  `${ROUND_META} reasons=${reasons.join(',')} base=${baseSha}${free ? ' free=1' : ''} -->`;
const parseRoundMeta = (body: string) => {
  const m = new RegExp(`${ROUND_META} reasons=([\\w,]*) base=(\\S+?)( free=1)? -->`).exec(body);
  return m ? { reasons: m[1]!.split(','), base: m[2]!, free: !!m[3] } : null;
};

/**
 * Whether a round (its marker) finished: a done marker came after it, before the next round
 * marker. A round that didn't died, most likely out of tokens; it's retried (#200), and only the
 * first dead round is free (#303).
 */
function finishedRound(comments: readonly PrComment[]): (round: PrComment) => boolean {
  const times = (marker: string) => comments.filter((c) => c.body.includes(marker)).map((c) => Date.parse(c.createdAt));
  const rounds = times(ROUND_MARKER);
  const dones = times(DONE_MARKER);
  return (round) => {
    const t = Date.parse(round.createdAt);
    const next = Math.min(...rounds.filter((r) => r > t));
    return dones.some((d) => d > t && d < next);
  };
}

/**
 * Rounds that count toward MAX_ROUNDS among `rounds` (round markers): finished ones, and every dead
 * one after the first, so a PR whose rounds keep dying is handed off (#303). A
 * round fired only for a conflict is free too: conflicts come from the base moving, and one the
 * agent can't resolve hands off at once (see `unresolvedConflict`). A marker without a meta line counts.
 */
function countedRounds(rounds: readonly PrComment[], finished: (round: PrComment) => boolean): number {
  const counted = rounds.filter((r) => {
    const meta = parseRoundMeta(r.body);
    return finished(r) && !(meta && (meta.free || (meta.reasons.length === 1 && meta.reasons[0] === 'conflict')));
  }).length;
  const dead = rounds.filter((r) => !finished(r)).length;
  return counted + Math.max(0, dead - 1);
}

/** Whether the latest round finished, was fired for a conflict on this same base, and the conflict is still there. */
function unresolvedConflict(
  rounds: readonly PrComment[],
  baseSha: string,
  finished: (round: PrComment) => boolean,
): boolean {
  const latest = rounds.at(-1);
  const meta = latest && finished(latest) ? parseRoundMeta(latest.body) : null;
  return !!meta && meta.reasons.includes('conflict') && meta.base === baseSha;
}
/** Posted by the Action when it hands a PR off. */
export const STUCK_MARKER = '<!-- pr-steward:stuck -->';
/** Posted when the steward merges the base in because mergeability stayed UNKNOWN (#487). */
export const UNKNOWN_UPDATE_MARKER = '<!-- pr-steward:unknown-update -->';
/** How long GitHub may report mergeability as UNKNOWN before the steward acts (#487). */
const UNKNOWN_MS = 60 * 60 * 1000;
/** Posted when GitHub refused a merge for conflicts (#556): the next run starts a conflict round. */
export const MERGE_CONFLICT_MARKER = '<!-- pr-steward:merge-conflict -->';
/** Merge refusals for conflicts, with no maintainer comment between, before the steward hands off. */
export const MERGE_CONFLICT_LIMIT = 3;
/** Posted next to the stuck marker when the hand-off asks for the maintainer's `/approve` (#206). */
export const APPROVAL_MARKER = '<!-- pr-steward:approval -->';
/** A maintainer comment starting with this lets a PR that touches a critical path merge. */
const APPROVE_COMMAND = /^\/approve\b/;
/**
 * Changes that are the maintainer's call, not an agent's (#206): the pipeline and the checks that
 * gate merging (so an agent can't loosen its own leash), architecture decisions, dependencies and
 * licences. A PR touching one merges only after a maintainer `/approve`. Entries ending in `/` are
 * folders; the rest are exact paths. A new script is gated until it's added to UNGATED_PATHS.
 */
export const CRITICAL_PATHS = [
  '.github/',
  '.claude/',
  '.husky/',
  'CLAUDE.md',
  'docs/agents/',
  'docs/adr/',
  'scripts/',
  'release-please-config.json',
  '.release-please-manifest.json',
  'eslint.config.js',
  'tsconfig.json',
  'vite.config.ts',
  'playwright.config.ts',
  'package.json',
  'package-lock.json',
  'assets/manifest.json',
  'LICENSE',
] as const;
/** The scripts the game uses, so feature PRs that touch them don't wait. */
const UNGATED_PATHS = ['scripts/scenario.ts', 'scripts/itch-build.ts'];

/** The changed files that are on a critical path, in their order. */
export const criticalFiles = (files: readonly string[]): string[] =>
  files.filter(
    (f) => !UNGATED_PATHS.includes(f) && CRITICAL_PATHS.some((p) => (p.endsWith('/') ? f.startsWith(p) : f === p)),
  );
/** The footers agents add to what they post; they tell them apart from the maintainer, whose identity they use. */
const AGENT_FOOTERS = ['Generated by [Claude Code]', 'Generated with [Claude Code]'];
const HOLD_LABEL = 'hold';
/** release-please's branch: its PR only bumps the version and changelog (docs/agents/releasing.md). */
const RELEASE_BRANCH = 'release-please--';
/** release-please's PR title: `chore(main): release 0.2.0`. */
const RELEASE_TITLE = /^chore\(main\): release (\d+\.\d+\.\d+)$/;
/** The milestone report PR's branch (scripts/milestone-report.ts): `chore/release-0.2.0`. */
const REPORT_BRANCH = /^chore\/release-(\d+\.\d+\.\d+)$/;
const NEEDS_YOU_LABEL = 'needs-you';
/** The approval hand-off's own label (#417), so "approve this" and "the steward gave up" read apart. */
const NEEDS_APPROVAL_LABEL = 'needs-approval';
/** The labels a hand-off leaves: the PR waits on the maintainer while it has one. */
const HAND_OFF_LABELS = [NEEDS_YOU_LABEL, NEEDS_APPROVAL_LABEL] as const;
/** Rounds a PR gets before it's handed off; a maintainer comment gives it fresh ones (#165). */
export const MAX_ROUNDS = 2;
/** A round with no done marker after this long has died (e.g. its session hit a usage limit) and is retried, not counted (#200). Real rounds take minutes (#196). */
const ROUND_TIMEOUT_MS = 60 * 60 * 1000;
/** An Update snapshots run is waited on this long; after that it counts as hung, and the normal decision applies (#471). */
export const SNAPSHOTS_TIMEOUT_MS = 30 * 60 * 1000;
/** A draft that is red and has had no commit or comment for this long is stranded, and gets a round (#326). */
export const DRAFT_IDLE_MS = 60 * 60 * 1000;
/** Checks that report on bookkeeping, not on the PR's code; the CI review is judged by its comment. */
const IGNORED_CHECKS = ['board-sync', 'release-issue', 'claude-review', 'pr-steward'];
const MAINTAINER_ASSOCIATIONS = ['OWNER', 'MEMBER', 'COLLABORATOR'];
/** The bots the pipeline posts as: the CI review and the Actions. */
const PIPELINE_BOTS = ['claude', 'github-actions'];

/**
 * Whether a comment or review thread counts (#602). The repo is public, so anyone can comment on a PR,
 * but only the maintainer's comments (which the steward and its agents post as) and the pipeline's
 * bots may start a round, answer one or approve. `toStewardPr` drops the rest, so no rule below sees them.
 */
export const isTrusted = (c: Pick<PrComment, 'author' | 'bot' | 'association'>): boolean =>
  c.bot ? PIPELINE_BOTS.includes(c.author.replace(/\[bot\]$/, '')) : MAINTAINER_ASSOCIATIONS.includes(c.association);

export interface PrComment {
  readonly author: string;
  readonly bot: boolean;
  readonly association: string;
  readonly body: string;
  readonly createdAt: string;
}

export interface Check {
  readonly name: string;
  readonly state: 'pending' | 'success' | 'failure' | 'cancelled';
  /** When a check run finished (ISO time); orders re-runs of the same check. */
  readonly completedAt?: string;
}

export interface MilestoneRef {
  readonly number: number;
  readonly title: string;
}

/** The milestone agents work on, with the open milestones ranked after it. */
export interface CurrentMilestone extends MilestoneRef {
  readonly after: readonly number[];
  /** Every issue in it is closed except its open release issue (isMilestoneDone in milestone-report.ts). */
  readonly done: boolean;
}

/**
 * One result per check name (#179): a re-triggered check leaves its older run on the commit, often
 * cancelled. A check is pending while any run is; otherwise its latest finished run counts, skipping
 * cancelled runs when another run finished. A check whose runs were all cancelled counts as failing.
 */
export function currentChecks(checks: readonly Check[]): { name: string; state: 'pending' | 'success' | 'failure' }[] {
  const byName = new Map<string, Check[]>();
  for (const c of checks) byName.set(c.name, [...(byName.get(c.name) ?? []), c]);
  return [...byName].map(([name, runs]) => {
    if (runs.some((r) => r.state === 'pending')) return { name, state: 'pending' as const };
    const latest = runs
      .filter((r) => r.state !== 'cancelled')
      .sort((a, b) => (b.completedAt ?? '').localeCompare(a.completedAt ?? ''))[0];
    return { name, state: latest ? (latest.state as 'success' | 'failure') : ('failure' as const) };
  });
}

/** An open PR, with what the steward reads. */
export interface StewardPr {
  /** GraphQL node id, for marking a draft ready. */
  readonly id: string;
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly isDraft: boolean;
  readonly fork: boolean;
  readonly base: string;
  /** The base branch's head commit. */
  readonly baseSha: string;
  readonly head: string;
  readonly headSha: string;
  readonly labels: readonly string[];
  readonly mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN';
  /** Behind its base branch (GitHub's merge state `BEHIND`). */
  readonly behind: boolean;
  /** Checks on the head commit. */
  readonly checks: readonly Check[];
  /** Open review threads started by a trusted author (`isTrusted`). */
  readonly unresolvedThreads: number;
  /** The issues it closes: still blocked by open issues, or waiting on an answer (`needs-info`). */
  readonly closes: readonly {
    readonly number: number;
    readonly blocked: boolean;
    readonly needsInfo: boolean;
    readonly milestone?: MilestoneRef | null;
    /** Its board Priority (`P0`…`P3`), which orders the merge queue (#473). */
    readonly priority?: string | null;
  }[];
  /** Changed paths; null when the PR has more files than were read. */
  readonly files: readonly string[] | null;
  /** Renamed files: the new path, and the old one (null when it couldn't be read, so it's gated: #206, #417). */
  readonly renamed: readonly Rename[];
  /** When the latest commit that isn't a merge was made: an approval must come after it. */
  readonly codeCommittedAt: string | null;
  /** When the latest commit of any kind was made (a draft's activity, #326). */
  readonly lastCommitAt: string | null;
  /** When the earliest active Update snapshots run for this PR started (#471); its push will fix the red check. */
  readonly snapshotRunSince: string | null;
  /** Conversation comments by a trusted author (`isTrusted`), oldest first. */
  readonly comments: readonly PrComment[];
}

/** Why a round is needed, in the order they're listed. */
export type Reason = 'conflict' | 'ci' | 'review' | 'comment' | 'threads';

/**
 * What a `wait` waits on, so its status label (#419) doesn't depend on the wording of `why`:
 * an agent or automation (`mergeability`, `round`, `checks`, `snapshots`, `review`), the maintainer
 * (`needs-info`, `release`: a release PR to merge by hand, or a broken report PR), CI on main
 * (`main-ci`), or something queued ahead of it (`stacked`, `blocked`). A milestone never holds a
 * merge (#536): milestones decide what a release contains, not when code lands on main.
 */
export type WaitCause =
  | 'mergeability'
  | 'round'
  | 'checks'
  | 'snapshots'
  | 'review'
  | 'stacked'
  | 'blocked'
  | 'needs-info'
  | 'main-ci'
  | 'release'
  /** Behind or conflicting while another PR is at the front of the merge queue (#473). */
  | 'queued';

export type Decision =
  | { readonly kind: 'skip'; readonly why: string }
  | { readonly kind: 'wait'; readonly cause: WaitCause; readonly why: string }
  /** `unknown`: mergeability stayed UNKNOWN for over an hour (#487), so a marker comment goes with the merge. */
  | { readonly kind: 'update'; readonly unknown?: boolean }
  /** A draft whose steward round ended green (#326): mark it ready for review. */
  | { readonly kind: 'ready' }
  /** No CI review ever ran on this PR: add `review-again` to start one (#209). */
  | { readonly kind: 'review' }
  | {
      readonly kind: 'steward';
      readonly reasons: readonly Reason[];
      readonly round: number;
      /** The latest round died without its done marker; this one fires it again (#200). */
      readonly retry: boolean;
      /** A maintainer comment restarted a handed-off PR: the hand-off labels to remove. */
      readonly clearHandOff: readonly string[];
      /** The front of the merge queue, fixing what main moving broke: it doesn't count toward MAX_ROUNDS (#473). */
      readonly free?: boolean;
    }
  | {
      readonly kind: 'stuck';
      readonly reasons: readonly Reason[];
      /** A conflict round didn't resolve the conflict. */
      readonly conflict?: boolean;
      /** Mergeability is still UNKNOWN an hour after the steward merged the base in (#487). */
      readonly unknown?: boolean;
    }
  | { readonly kind: 'merge' }
  /** Ready to merge, but it touches a critical path (#206): hand off for the maintainer's `/approve`. */
  | { readonly kind: 'approval'; readonly paths: readonly string[] };

/** CI on the default branch is red (#220), with the open *Failure report* issue for it, if any. */
export interface MainRed {
  readonly issue: number | null;
}

/** The CI workflow's jobs; a failed one on the default branch's head means main is red. */
const MAIN_CI_JOBS = ['ci', 'e2e'];
export const mainCiRed = (checks: readonly Check[]): boolean =>
  checks.some((c) => MAIN_CI_JOBS.includes(c.name) && c.state === 'failure');

/** From main's head checks and the open bugs: red, with the CI failure report (failure-report.ts) if open. */
export const mainRedFrom = (
  checks: readonly Check[],
  openBugs: readonly { readonly number: number; readonly body: string }[],
): MainRed | null =>
  mainCiRed(checks) ? { issue: openBugs.find((i) => i.body.includes(markerFor('CI')))?.number ?? null } : null;

/** A merge waits while main is red, unless the PR closes the issue that tracks it: that PR is the fix. */
function heldByRedMain(pr: StewardPr, decision: Decision, mainRed: MainRed | null): Decision {
  if (decision.kind !== 'merge' || !mainRed) return decision;
  if (mainRed.issue !== null && pr.closes.some((i) => i.number === mainRed.issue)) return decision;
  const issue = mainRed.issue === null ? '' : ` (#${mainRed.issue})`;
  return { kind: 'wait', cause: 'main-ci', why: `main CI is failing${issue}: merges once main is green` };
}

const isMaintainer = (c: PrComment) =>
  !c.bot &&
  MAINTAINER_ASSOCIATIONS.includes(c.association) &&
  !AGENT_FOOTERS.some((footer) => c.body.includes(footer)) &&
  !c.body.includes('<!-- pr-steward:');
const isApproval = (c: PrComment) => isMaintainer(c) && APPROVE_COMMAND.test(c.body.trim());

/**
 * What to do with one open PR. In order: skip drafts, forks, `hold`, and `needs-you` PRs the
 * maintainer hasn't answered; hand release and milestone report PRs to decideRelease / decideReport; wait while mergeability is unknown or a round is in flight; fire a
 * round for a conflict, a failed check, an unanswered CI review or maintainer comment, or
 * unresolved threads (hand off as stuck after MAX_ROUNDS, or at once when a round left a conflict
 * on the same base); update a PR that is only behind; wait
 * for running checks and the CI review, requesting a review that never ran (#209); then merge, if
 * it targets the default branch, no issue it closes is blocked or waiting on an answer (look-ahead
 * work for a later milestone merges too, #536), and, when it touches a critical path, a
 * maintainer `/approve` came after the latest round (#206). While `mainRed`, no merge happens except
 * the fix's (#220). At the `front` of the merge queue (#473), a round for what main moving broke is
 * free (see `freeRound`).
 */
export function decide(
  pr: StewardPr,
  now: Date,
  defaultBranch = 'main',
  current: CurrentMilestone | null = null,
  mainRed: MainRed | null = null,
  front = false,
): Decision {
  return heldByRedMain(pr, decideIgnoringMain(pr, now, defaultBranch, current, front), mainRed);
}

/** The checks that count toward a PR's state: the latest run of each, minus the ones that never gate it. */
const relevantChecks = (pr: StewardPr) => currentChecks(pr.checks).filter((c) => !IGNORED_CHECKS.includes(c.name));

/** The time of the latest comment matching `test`, or 0. */
const lastCommentAt = (pr: StewardPr, test: (c: PrComment) => boolean) =>
  Math.max(0, ...pr.comments.filter(test).map((c) => Date.parse(c.createdAt)));

/** Every check that counts passed, none is still running, and the PR merges cleanly. */
const checksGreen = (pr: StewardPr) => {
  const relevant = relevantChecks(pr);
  return (
    relevant.length > 0 &&
    relevant.every((c) => c.state === 'success') &&
    !currentChecks(pr.checks).some((c) => c.state === 'pending') &&
    pr.mergeable === 'MERGEABLE'
  );
};

/**
 * The whole draft rule (#326), in one place: a draft never reaches review, update or merge. It is
 * left alone while someone may be working on it. It is `stranded` when a check fails and nothing
 * was committed or commented for DRAFT_IDLE_MS: the normal flow then fires a `ci` round, and only
 * `ci` (decideIgnoringMain keeps no other reason for a draft). A draft whose steward round ended
 * with everything green is marked ready.
 */
function draftStage(pr: StewardPr, now: Date): Decision | 'stranded' {
  const skip: Decision = { kind: 'skip', why: 'draft' };
  if (HAND_OFF_LABELS.some((l) => pr.labels.includes(l))) return skip;
  const lastRound = lastCommentAt(pr, (c) => c.body.includes(ROUND_MARKER));
  const lastDone = lastCommentAt(pr, (c) => c.body.includes(DONE_MARKER));
  if (lastRound > 0 && lastDone >= lastRound && checksGreen(pr)) return { kind: 'ready' };
  const lastActivity = Math.max(
    lastCommentAt(pr, () => true),
    pr.lastCommitAt ? Date.parse(pr.lastCommitAt) : 0,
  );
  const red = relevantChecks(pr).some((c) => c.state === 'failure');
  return red && now.getTime() - lastActivity >= DRAFT_IDLE_MS ? 'stranded' : skip;
}

/** The head is a merge of the base, so main moved into it since its last code commit. */
const headIsBaseMerge = (pr: StewardPr) =>
  !!pr.lastCommitAt && !!pr.codeCommittedAt && Date.parse(pr.lastCommitAt) > Date.parse(pr.codeCommittedAt);

/**
 * Whether the front PR's round is one main moving caused (#473): only a conflict and failing
 * checks, and checks only fail on a head that merged the base in. One per base: once a free round
 * finished on this base, the next one counts, so a failure it couldn't fix ends in a hand-off.
 */
function freeRound(
  pr: StewardPr,
  reasons: readonly Reason[],
  rounds: readonly PrComment[],
  finished: (round: PrComment) => boolean,
): boolean {
  if (!reasons.every((r) => r === 'conflict' || r === 'ci')) return false;
  if (reasons.includes('ci') && !headIsBaseMerge(pr)) return false;
  return !rounds.some((r) => {
    const meta = parseRoundMeta(r.body);
    return finished(r) && meta?.free && meta.base === pr.baseSha;
  });
}

function decideIgnoringMain(
  pr: StewardPr,
  now: Date,
  defaultBranch: string,
  current: CurrentMilestone | null,
  front: boolean,
): Decision {
  if (pr.fork) return { kind: 'skip', why: 'fork' };
  if (pr.labels.includes(HOLD_LABEL)) return { kind: 'skip', why: HOLD_LABEL };
  if (pr.isDraft) {
    const stage = draftStage(pr, now);
    if (stage !== 'stranded') return stage;
  }
  if (pr.head.startsWith(RELEASE_BRANCH)) return decideRelease(pr, current);
  const report = REPORT_BRANCH.exec(pr.head)?.[1];
  if (report) return decideReport(pr, current, report);
  const checks = currentChecks(pr.checks);

  const last = (test: (c: PrComment) => boolean) => lastCommentAt(pr, test);
  const lastMaintainer = last(isMaintainer);
  const lastDone = last((c) => c.body.includes(DONE_MARKER));
  const lastRound = last((c) => c.body.includes(ROUND_MARKER));
  const lastReview = last((c) => c.body.startsWith(REVIEW_HEADING));
  // A review with no findings needs no answer, so it starts no round (#303).
  const lastFindings = last((c) => c.body.startsWith(REVIEW_HEADING) && !c.body.includes(CLEAN_REVIEW_MARKER));

  const clearHandOff = HAND_OFF_LABELS.filter((l) => pr.labels.includes(l));
  if (clearHandOff.length) {
    const lastStuck = last((c) => c.body.includes(STUCK_MARKER));
    if (!lastStuck || lastMaintainer <= lastStuck)
      return { kind: 'skip', why: 'handed off, waiting on the maintainer' };
  }
  if (pr.mergeable === 'UNKNOWN') {
    // Waiting forever hides a PR GitHub never recomputes (#487): after an hour, merge the base in
    // (that makes GitHub compute it again), and after another hour hand it off.
    const lastActivity = Math.max(
      lastCommentAt(pr, () => true),
      pr.lastCommitAt ? Date.parse(pr.lastCommitAt) : 0,
    );
    if (now.getTime() - lastActivity < UNKNOWN_MS)
      return { kind: 'wait', cause: 'mergeability', why: 'GitHub is computing mergeability' };
    const updated = last((c) => c.body.includes(UNKNOWN_UPDATE_MARKER)) > lastMaintainer;
    if (pr.behind && !updated) return { kind: 'update', unknown: true };
    return { kind: 'stuck', reasons: [], unknown: true };
  }
  if (lastRound > lastDone && now.getTime() - lastRound < ROUND_TIMEOUT_MS)
    return { kind: 'wait', cause: 'round', why: 'a steward round is in flight' };

  const relevant = relevantChecks(pr);
  const conflict = pr.mergeable === 'CONFLICTING';
  const pending =
    relevant.some((c) => c.state === 'pending') ||
    checks.some((c) => c.name === 'claude-review' && c.state === 'pending');
  // Running checks may still fail or post a review: wait so one round handles it all, unless
  // there's a conflict, which no check result changes.
  if (pending && !conflict) return { kind: 'wait', cause: 'checks', why: 'checks are running' };

  // A hand-started Update snapshots run pushes the baselines that fix a red e2e (#471). Like
  // `checks`, it never holds a conflict; a run past SNAPSHOTS_TIMEOUT_MS is taken as hung.
  if (pr.snapshotRunSince && !conflict && now.getTime() - Date.parse(pr.snapshotRunSince) < SNAPSHOTS_TIMEOUT_MS)
    return { kind: 'wait', cause: 'snapshots', why: 'an Update snapshots run is going' };

  const reasons: Reason[] = [];
  if (conflict) reasons.push('conflict');
  if (relevant.some((c) => c.state === 'failure')) reasons.push('ci');
  if (lastFindings > lastDone && lastFindings === lastReview) reasons.push('review');
  if (last((c) => isMaintainer(c) && !isApproval(c)) > lastDone) reasons.push('comment');
  if (pr.unresolvedThreads > 0) reasons.push('threads');
  // A draft only ever gets a `ci` round (see draftStage).
  if (pr.isDraft) reasons.splice(0, reasons.length, ...reasons.filter((r) => r === 'ci'));
  if (reasons.length) {
    const since = pr.comments.filter((c) => c.body.includes(ROUND_MARKER) && Date.parse(c.createdAt) > lastMaintainer);
    const finished = finishedRound(pr.comments);
    if (conflict && unresolvedConflict(since, pr.baseSha, finished))
      return { kind: 'stuck', reasons: ['conflict'], conflict: true };
    const used = countedRounds(since, finished);
    const latest = since.at(-1);
    const retry = !!latest && !finished(latest);
    if (front && freeRound(pr, reasons, since, finished))
      return { kind: 'steward', reasons, round: Math.min(used + 1, MAX_ROUNDS), retry, clearHandOff, free: true };
    return used >= MAX_ROUNDS
      ? { kind: 'stuck', reasons }
      : { kind: 'steward', reasons, round: used + 1, retry, clearHandOff };
  }
  if (pr.isDraft) return { kind: 'skip', why: 'draft' };
  if (pr.behind) return { kind: 'update' };
  if (!lastReview)
    return pr.comments.some((c) => c.body.includes(reviewRequestMarker(pr.headSha)))
      ? {
          kind: 'wait',
          cause: 'review',
          why: 'no CI review yet (requested for this commit; add `review-again` to ask again)',
        }
      : { kind: 'review' };
  if (pr.base !== defaultBranch)
    return { kind: 'wait', cause: 'stacked', why: `stacked on ${pr.base}: merges after its parent` };
  const held = pr.closes.find((i) => i.blocked || i.needsInfo);
  if (held)
    return {
      kind: 'wait',
      cause: held.blocked ? 'blocked' : 'needs-info',
      why: held.blocked
        ? `#${held.number} is still blocked by open issues`
        : `#${held.number} has an open question (needs-info)`,
    };
  const paths = [
    ...(pr.files ? criticalFiles(pr.files) : ['(more files than were read)']),
    ...renamedCritical(pr.renamed),
  ];
  // An approval stands until new code lands (a non-merge commit). A round that only merged the base in
  // (a conflict round, #556) adds none, so it keeps the approval; any other round pushes code and so moves it.
  const approvedAfter = pr.codeCommittedAt ? Date.parse(pr.codeCommittedAt) : lastRound;
  if (paths.length && last(isApproval) <= approvedAfter) return { kind: 'approval', paths };
  return { kind: 'merge' };
}

/** release-please reads `Release-As` only from the commit's last paragraph (docs/agents/releasing.md). */
const lastParagraph = (text: string) =>
  text
    .trim()
    .split(/\n\s*\n/)
    .at(-1)
    ?.trim();

/** The version release-please's PR or the milestone report PR ships, against the current milestone's. */
function wrongVersion(
  name: string,
  version: string,
  current: CurrentMilestone | null,
  cause: WaitCause,
): Decision | null {
  if (current && version === releaseVersion(current.title)) return null;
  return {
    kind: 'wait',
    cause,
    why: `${name} ${version}: ${current ? `ships with ${current.title}` : 'no open milestone'}; merge it by hand to release now`,
  };
}

/** A generated PR merges once its checks are green (some must have run), and is brought up to date when behind. */
function whenGreen(pr: StewardPr, name: string, unmergeable: string): Decision {
  const relevant = relevantChecks(pr);
  if (pr.mergeable !== 'MERGEABLE') return { kind: 'wait', cause: 'mergeability', why: `${name}: ${unmergeable}` };
  if (!relevant.length) return { kind: 'wait', cause: 'checks', why: `${name}: no checks ran on it` };
  if (relevant.some((c) => c.state !== 'success'))
    return { kind: 'wait', cause: 'checks', why: `${name}: checks running or failing` };
  if (pr.behind) return { kind: 'update' };
  return { kind: 'merge' };
}

/**
 * release-please's PR is generated, so no agent works on it and the CI review doesn't hold it. It
 * ships the current milestone only (#187): it merges when its version is the milestone's, so a
 * patch release waits for the maintainer to merge it by hand.
 */
function decideRelease(pr: StewardPr, current: CurrentMilestone | null): Decision {
  const version = RELEASE_TITLE.exec(pr.title)?.[1];
  if (!version) return { kind: 'wait', cause: 'release', why: 'release PR: no version in its title' };
  return (
    wrongVersion('release PR', version, current, 'release') ??
    whenGreen(pr, 'release PR', 'waiting for release-please to refresh it')
  );
}

/**
 * The milestone report PR (scripts/milestone-report.ts) is generated too (#187): it merges once its
 * version is the current milestone's, the milestone is done and its body ends with the `Release-As`
 * footer. Merging it switches release-please's PR to the milestone's version.
 */
function decideReport(pr: StewardPr, current: CurrentMilestone | null, version: string): Decision {
  const name = `report PR ${version}`;
  const wrong = wrongVersion('report PR', version, current, 'release');
  if (wrong) return wrong;
  if (!current) return { kind: 'wait', cause: 'release', why: `${name}: no open milestone` };
  // Its milestone's open issues block it, like an issue's blockers (#536).
  if (!current.done) return { kind: 'wait', cause: 'blocked', why: `${name}: ${current.title} still has open issues` };
  if (lastParagraph(pr.body) !== `Release-As: ${version}`)
    return {
      kind: 'wait',
      cause: 'release',
      why: `${name}: its body doesn't end with Release-As: ${version}`,
    };
  return whenGreen(pr, 'report PR', 'not mergeable');
}

// The merge queue (#473). With many PRs open, each merge to main breaks the others again, and a
// round spent on a PR that main then moves under is thrown away. So the PRs that can merge are
// ranked, and only the front one gets base merges and the rounds main moving causes. A PR that
// conflicts with main or with a PR ahead of it waits (`queued`). One that overlaps nothing ahead
// goes on as before, so unrelated PRs still get rounds and merge in parallel. main's branch
// protection requires branches to be up to date, so the front PR is updated, then merged once green.

/** Whether merging `a` and `b` gives a textual conflict (commits or refs). The CLI's is `gitConflicts`. */
export type Conflicts = (a: string, b: string) => boolean;

/** Who conflicts with what: PR numbers that conflict with main, and conflicting pairs (lower number first). */
export interface ConflictMap {
  readonly main: readonly number[];
  readonly pairs: readonly (readonly [number, number])[];
}

/**
 * `git merge-tree --write-tree a b` in `cwd`: exit 0 merges cleanly, 1 conflicts. Anything else (a
 * commit that isn't there, an old git) throws, so the caller decides what an unknown means.
 */
export function gitConflicts(a: string, b: string, cwd?: string): boolean {
  try {
    execFileSync('git', ['merge-tree', '--write-tree', a, b], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    return false;
  } catch (error) {
    // A conflict exits 1 and still prints the merged tree; a bad commit exits 1 with only an error.
    const { status, stdout } = error as { status?: number; stdout?: Buffer };
    if (status === 1 && /^[0-9a-f]{40,64}\b/.test(String(stdout ?? ''))) return true;
    throw error;
  }
}

/** Each PR against main (GitHub's own `CONFLICTING` counts too) and each pair of PRs, through `conflicts`. */
export function conflictMap(prs: readonly StewardPr[], conflicts: Conflicts, baseSha: string): ConflictMap {
  const main = prs.filter((p) => p.mergeable === 'CONFLICTING' || conflicts(baseSha, p.headSha)).map((p) => p.number);
  const pairs: [number, number][] = [];
  for (const [i, a] of prs.entries())
    for (const b of prs.slice(i + 1))
      if (conflicts(a.headSha, b.headSha))
        pairs.push(a.number < b.number ? [a.number, b.number] : [b.number, a.number]);
  return {
    main: main.sort((x, y) => x - y),
    pairs: pairs.sort((x, y) => x[0] - y[0] || x[1] - y[1]),
  };
}

/**
 * A PR that can merge into the default branch once it's green: no draft, fork, `hold`, hand-off,
 * stacked, release or report PR, and nothing it closes is blocked or waiting on an answer (a later
 * milestone doesn't count, #536). Only these take a place in the queue, so the front is always a PR
 * that can merge.
 */
export function inQueue(pr: StewardPr, defaultBranch: string): boolean {
  if (pr.isDraft || pr.fork || pr.base !== defaultBranch) return false;
  if ([HOLD_LABEL, ...HAND_OFF_LABELS].some((l) => pr.labels.includes(l))) return false;
  if (pr.head.startsWith(RELEASE_BRANCH) || REPORT_BRANCH.test(pr.head)) return false;
  return !pr.closes.some((i) => i.blocked || i.needsInfo);
}

/** Green for the queue: every check passed, the CI review answered, threads resolved. Mergeability doesn't count. */
function queueGreen(pr: StewardPr): boolean {
  const relevant = relevantChecks(pr);
  const lastDone = lastCommentAt(pr, (c) => c.body.includes(DONE_MARKER));
  const lastFindings = lastCommentAt(
    pr,
    (c) => c.body.startsWith(REVIEW_HEADING) && !c.body.includes(CLEAN_REVIEW_MARKER),
  );
  return (
    relevant.length > 0 &&
    relevant.every((c) => c.state === 'success') &&
    !currentChecks(pr.checks).some((c) => c.state === 'pending') &&
    pr.unresolvedThreads === 0 &&
    lastCommentAt(pr, (c) => c.body.startsWith(REVIEW_HEADING)) > 0 &&
    lastFindings <= lastDone
  );
}

/** 0 for P0 … 3 for P3, from the PR's `priority:*` label or its issues' board Priority; 4 for none. */
function priorityRank(pr: StewardPr): number {
  const values = [
    ...pr.labels.filter((l) => l.startsWith('priority:')).map((l) => l.slice('priority:'.length)),
    ...pr.closes.map((i) => i.priority ?? ''),
  ];
  return Math.min(4, ...values.map((v) => /^P([0-3])$/.exec(v)).map((m) => (m ? Number(m[1]) : 4)));
}

/** The queue order: green first, then priority, then the oldest (lowest number). A total order, so it's stable. */
export function queueOrder(prs: readonly StewardPr[]): number[] {
  const key = (p: StewardPr) => [queueGreen(p) ? 0 : 1, priorityRank(p), p.number] as const;
  return [...prs]
    .sort((a, b) => {
      const [x, y] = [key(a), key(b)];
      return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
    })
    .map((p) => p.number);
}

/** Decisions a waiting queue PR can't make: they'd spend a round or a CI run that the PRs ahead throw away. */
const QUEUE_HELD: readonly Decision['kind'][] = ['steward', 'stuck', 'update', 'merge'];

/**
 * Every PR's decision with the queue applied. The front gets `decideFor(pr, true)`. A PR behind it
 * waits `queued` instead of a base merge, and instead of a round, a hand-off or a merge when it
 * conflicts with main or with a PR ahead of it. PRs outside the queue are decided as before.
 */
export function mergeQueue(
  prs: readonly StewardPr[],
  options: {
    readonly map: ConflictMap;
    readonly decideFor: (pr: StewardPr, front: boolean) => Decision;
    readonly defaultBranch?: string;
  },
): { order: number[]; decisions: Map<number, Decision> } {
  const { map, decideFor, defaultBranch = 'main' } = options;
  const order = queueOrder(prs.filter((p) => inQueue(p, defaultBranch)));
  const decisions = new Map<number, Decision>();
  for (const p of prs) if (!order.includes(p.number)) decisions.set(p.number, decideFor(p, false));
  const [front] = order;
  for (const [i, n] of order.entries()) {
    const p = prs.find((x) => x.number === n)!;
    const decision = decideFor(p, n === front);
    if (n === front || !QUEUE_HELD.includes(decision.kind)) {
      decisions.set(n, decision);
      continue;
    }
    const ahead = order.slice(0, i);
    const blockers = ahead.filter((a) => map.pairs.some(([x, y]) => (x === a && y === n) || (x === n && y === a)));
    const why = map.main.includes(n)
      ? `conflicts with main: its round comes at the front of the merge queue (#${front} is first)`
      : blockers.length
        ? `conflicts with ${blockers.map((b) => `#${b}`).join(', ')} ahead in the merge queue: waits for ${blockers.length === 1 ? 'it' : 'them'} to merge`
        : decision.kind === 'update'
          ? `behind main: brought up to date at the front of the merge queue (#${front} is first)`
          : null;
    decisions.set(n, why ? { kind: 'wait', cause: 'queued', why } : decision);
  }
  return { order, decisions };
}

/** The queue and its conflicts, for the run log. */
export const describeQueue = (order: readonly number[], map: ConflictMap): string[] => [
  `Merge queue: ${order.length ? order.map((n) => `#${n}`).join(' → ') : 'empty'}`,
  `Conflict map: ${
    [...map.main.map((n) => `#${n} ↔ main`), ...map.pairs.map(([a, b]) => `#${a} ↔ #${b}`)].join(', ') || 'none'
  }`,
];

/**
 * One fetch per sweep (#293): main and every queued PR's head, so `git merge-tree` can read them.
 * Returns the seam the conflict map uses; a pair git can't merge counts as no conflict (today's
 * behaviour), with a warning. With no git history (the fetch failed), only GitHub's own mergeability counts.
 */
function fetchedConflicts(prs: readonly StewardPr[], defaultBranch: string): Conflicts {
  try {
    execFileSync(
      'git',
      ['fetch', '--no-tags', '--quiet', 'origin', defaultBranch, ...prs.map((p) => `pull/${p.number}/head`)],
      {
        stdio: ['ignore', 'ignore', 'inherit'],
      },
    );
  } catch (error) {
    console.log(
      `::warning::couldn't fetch the PR heads, so the conflict map only has GitHub's mergeability: ${String(error)}`,
    );
    return () => false;
  }
  return (a, b) => {
    try {
      return gitConflicts(a, b);
    } catch (error) {
      console.log(`::warning::git merge-tree ${a} ${b} failed, counted as no conflict: ${String(error)}`);
      return false;
    }
  };
}

/** AUTO_STEWARD fires rounds and updates branches; AUTO_MERGE merges. */
export interface StewardSettings {
  readonly steward?: Routine;
  readonly merge: boolean;
  /** Tries to merge the base in without an agent before a conflict round (#474, scripts/auto-resolve.ts). */
  readonly autoResolve?: (pr: StewardPr) => Promise<AutoResolveResult>;
}

/** On the comment for a conflict resolved without an agent: not a round, so it counts as none. */
export const AUTO_RESOLVED_MARKER = '<!-- pr-steward:auto-resolved -->';
const UPDATE_SNAPSHOTS_LABEL = 'update-snapshots';

/**
 * Before a conflict round or a conflict hand-off: merge the base in with scripts/auto-resolve.ts.
 * True when it pushed the merge, so no agent is needed; the next run decides on the new head.
 * A conflict it has no rule for, or any failure, leaves the PR to the round as before.
 */
async function resolvedMechanically(pr: StewardPr, settings: StewardSettings, token: string, fetchFn: Fetch) {
  let result: AutoResolveResult;
  try {
    result = await settings.autoResolve!(pr);
  } catch (error) {
    result = { kind: 'aborted', why: String(error) };
  }
  if (result.kind === 'aborted') {
    console.log(`#${pr.number}: no mechanical resolution (${result.why}), so an agent takes the conflict`);
    return false;
  }
  const files = result.files.map((f) => `\`${f}\``).join(', ');
  const snapshots = result.baselines
    ? ` The screenshot baselines took \`${pr.base}\`'s version, so I added \`${UPDATE_SNAPSHOTS_LABEL}\` to remake them.`
    : '';
  await github(fetchFn, token, 'POST', `issues/${pr.number}/comments`, {
    body: `PR steward: merged \`${pr.base}\` in and resolved the conflicts without an agent (#474), so no round was needed: ${files}.${snapshots}\n\n${AUTO_RESOLVED_MARKER}`,
  });
  if (result.baselines)
    await github(fetchFn, token, 'POST', `issues/${pr.number}/labels`, { labels: [UPDATE_SNAPSHOTS_LABEL] });
  return true;
}

const REASON_TEXT: Readonly<Record<Reason, string>> = {
  conflict: 'merge conflict',
  ci: 'failing checks',
  review: 'CI review findings',
  comment: 'maintainer comment',
  threads: 'unresolved review threads',
};
const describeReasons = (reasons: readonly Reason[]) => reasons.map((r) => REASON_TEXT[r]).join(', ');

/** The fire `text`: what the steward prompt (docs/agents/prompts/pr-steward.md) reads. */
export const stewardText = (pr: StewardPr, reasons: readonly Reason[], round: number) =>
  `PR: #${pr.number}\nBranch base: ${pr.base}\nReasons: ${reasons.join(', ')}\nRound: ${round} of ${MAX_ROUNDS}\nRepository: itay28/Military-TD`;

/** The hand-off comment for a PR the steward can't finish. */
function stuckReason(d: { reasons: readonly Reason[]; conflict?: boolean; unknown?: boolean }): string {
  if (d.conflict) return "The steward couldn't resolve the merge conflict: it's still there on the same base.";
  if (d.unknown) return 'GitHub still reports mergeability as unknown, even after merging the base in.';
  return `${MAX_ROUNDS} steward rounds didn't finish it. Still open: ${describeReasons(d.reasons)}.`;
}
const stuckBody = (summary: string) =>
  `**PR steward: handing this PR to you.** ${summary}\n\nComment on the PR to give it ${MAX_ROUNDS} more steward rounds, or fix it yourself.\n\n${STUCK_MARKER}`;

const isMergeConflictRefusal = (error: unknown) =>
  (error as { status?: number }).status === 405 && /merge conflict|not mergeable/i.test(String(error));

async function handOff(
  pr: StewardPr,
  body: string,
  token: string,
  fetchFn: Fetch,
  label: (typeof HAND_OFF_LABELS)[number] = NEEDS_YOU_LABEL,
): Promise<void> {
  // Summary first: the hand-off push (scripts/notify.ts) reads it when the label lands.
  await github(fetchFn, token, 'POST', `issues/${pr.number}/comments`, { body });
  await github(fetchFn, token, 'POST', `issues/${pr.number}/labels`, { labels: [label] });
}

/** Whether a decision's switch is on: AUTO_MERGE for merging and asking to merge, AUTO_STEWARD for the rest. */
export const switchedOn = (kind: Decision['kind'], settings: StewardSettings): boolean =>
  kind === 'merge' || kind === 'approval'
    ? settings.merge
    : kind === 'skip' || kind === 'wait' || settings.steward !== undefined;

/** Carry out a decision. With its switch off, an action is only logged. */
export async function act(
  pr: StewardPr,
  decision: Decision,
  token: string,
  settings: StewardSettings,
  fetchFn: Fetch = fetch,
): Promise<void> {
  const n = pr.number;
  if (!switchedOn(decision.kind, settings)) return;
  if (
    (decision.kind === 'steward' || decision.kind === 'stuck') &&
    decision.reasons.includes('conflict') &&
    settings.autoResolve &&
    (await resolvedMechanically(pr, settings, token, fetchFn))
  )
    return;
  switch (decision.kind) {
    case 'steward': {
      let session: string | undefined;
      try {
        session = await fireRoutine(settings.steward!, stewardText(pr, decision.reasons, decision.round), fetchFn);
      } catch (error) {
        // Out of tokens or rate-limited: nothing is posted or counted, and a later run fires it (#200).
        if (classifyFireError(error) === 'temporary') {
          console.log(`#${n}: the fire was refused for now (usage or rate limit); retrying next run`);
          return;
        }
        await handOff(
          pr,
          stuckBody(
            `The steward's API trigger refused the fire (HTTP ${(error as { status?: number }).status}): check the ROUTINE_STEWARD_URL and ROUTINE_STEWARD_TOKEN secrets and the pr-steward routine at claude.ai/code/routines.`,
          ),
          token,
          fetchFn,
        );
        throw new Error(`#${n}: firing the PR steward failed, handed off: ${String(error)}`, { cause: error });
      }
      for (const label of decision.clearHandOff) await github(fetchFn, token, 'DELETE', `issues/${n}/labels/${label}`);
      const retry = decision.retry
        ? ' (a retry: the last round ended without reporting, most likely out of tokens)'
        : '';
      const free = decision.free
        ? " (front of the merge queue, fixing what main moving broke: it doesn't count toward the limit)"
        : '';
      await github(fetchFn, token, 'POST', `issues/${n}/comments`, {
        body: `PR steward round ${decision.round}/${MAX_ROUNDS} started${retry}${free} for: ${describeReasons(decision.reasons)}.${session ? ` Session: ${session}` : ''}\n\n${ROUND_MARKER}\n${roundMeta(decision.reasons, pr.baseSha, decision.free)}`,
      });
      return;
    }
    case 'stuck':
      await handOff(pr, stuckBody(stuckReason(decision)), token, fetchFn);
      return;
    case 'approval': {
      const paths = decision.paths.map((p) => `\`${p}\``).join(', ');
      await handOff(
        pr,
        `**PR steward: this PR needs your approval.** It's green and answered, but it changes files that are your call (#206): ${paths}.

Comment \`/approve\` to merge it, or comment what to change for a steward round.

${STUCK_MARKER}
${APPROVAL_MARKER}`,
        token,
        fetchFn,
        NEEDS_APPROVAL_LABEL,
      );
      return;
    }
    case 'review':
      await github(fetchFn, token, 'POST', `issues/${n}/comments`, {
        body: `PR steward: no CI review ran on this PR, so I added \`${REVIEW_AGAIN_LABEL}\` to start one. GitHub runs no PR workflow while a PR has a merge conflict, so marking it ready then doesn't start the review.\n\n${reviewRequestMarker(pr.headSha)}`,
      });
      await github(fetchFn, token, 'POST', `issues/${n}/labels`, { labels: [REVIEW_AGAIN_LABEL] });
      return;
    case 'ready':
      await graphql(
        token,
        'mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { clientMutationId } }',
        {
          id: pr.id,
        },
      );
      await github(fetchFn, token, 'POST', `issues/${n}/comments`, {
        body: `PR steward: the round ended green, so I marked this draft ready for review. That starts the CI review.`,
      });
      return;
    case 'update':
      if (decision.unknown)
        await github(fetchFn, token, 'POST', `issues/${n}/comments`, {
          body: `PR steward: GitHub has reported mergeability as unknown for over an hour, so I'm merging the base in to make it compute again.\n\n${UNKNOWN_UPDATE_MARKER}`,
        });
      await github(fetchFn, token, 'PUT', `pulls/${n}/update-branch`, { expected_head_sha: pr.headSha });
      return;
    case 'merge':
      try {
        await github(fetchFn, token, 'PUT', `pulls/${n}/merge`, {
          merge_method: 'squash',
          commit_title: `${pr.title} (#${n})`,
          commit_message: pr.body,
          sha: pr.headSha,
        });
      } catch (error) {
        // The head moved since this run read it (e.g. a steward push): the next run decides again.
        if ((error as { status?: number }).status === 409) return;
        // Another PR merged first and this one now conflicts: normal on a busy main (#556). The next run
        // re-reads mergeability and starts a conflict round, unless it keeps happening.
        if (isMergeConflictRefusal(error)) {
          const lastMaintainer = Math.max(0, ...pr.comments.filter(isMaintainer).map((c) => Date.parse(c.createdAt)));
          const refused = pr.comments.filter(
            (c) => c.body.includes(MERGE_CONFLICT_MARKER) && Date.parse(c.createdAt) > lastMaintainer,
          ).length;
          if (refused + 1 < MERGE_CONFLICT_LIMIT) {
            await github(fetchFn, token, 'POST', `issues/${n}/comments`, {
              body: `PR steward: GitHub refused the merge because the PR now conflicts with \`${pr.base}\` (another PR merged first). Leaving it for the next run to resolve (${refused + 1} of ${MERGE_CONFLICT_LIMIT - 1}).\n\n${MERGE_CONFLICT_MARKER}`,
            });
            return;
          }
        }
        await handOff(
          pr,
          stuckBody(`It's green and answered, but GitHub refused the merge: ${String(error)}`),
          token,
          fetchFn,
        );
      }
      return;
    case 'skip':
    case 'wait':
      return;
  }
}

/**
 * The status labels (#419): every open PR that isn't a draft, a fork or on `hold` carries exactly
 * one, so the PR list shows why each PR waits. Red needs the maintainer, orange is main's CI,
 * yellow is an agent or a check at work, grey is queued behind something else, green is mergeable.
 * They mirror the hand-off labels (`needs-you`, `needs-approval`) and never replace them.
 */
export const STATUS_LABELS = {
  'waiting: you': {
    color: 'b60205',
    description: 'PR steward: waiting on the maintainer (an answer, an approval or a hand-off)',
  },
  'waiting: main CI': { color: 'd93f0b', description: "PR steward: ready, but main's CI is failing" },
  'waiting: agent': { color: 'fbca04', description: 'PR steward: an agent, a check or the CI review is at work' },
  'waiting: parent PR': { color: 'cfd3d7', description: 'PR steward: stacked, merges after its parent PR' },
  'waiting: blocker': {
    color: 'cfd3d7',
    description: "PR steward: its issue is still blocked by open issues (a report PR: its milestone isn't done)",
  },
  'waiting: queue': {
    color: 'cfd3d7',
    description: 'PR steward: behind or conflicting, waits for its turn at the front of the merge queue',
  },
  'ready to merge': { color: '0e8a16', description: 'PR steward: green and answered, merges next' },
} as const satisfies Record<string, { color: string; description: string }>;
export type StatusLabel = keyof typeof STATUS_LABELS;
const STATUS_LABEL_NAMES = Object.keys(STATUS_LABELS) as StatusLabel[];
/** Status labels no decision gives any more, removed from any PR that still carries one. */
const RETIRED_STATUS_LABELS = ['waiting: milestone'] as const;

const WAIT_LABEL: Readonly<Record<WaitCause, StatusLabel>> = {
  'needs-info': 'waiting: you',
  release: 'waiting: you',
  'main-ci': 'waiting: main CI',
  mergeability: 'waiting: agent',
  round: 'waiting: agent',
  checks: 'waiting: agent',
  snapshots: 'waiting: agent',
  review: 'waiting: agent',
  stacked: 'waiting: parent PR',
  blocked: 'waiting: blocker',
  queued: 'waiting: queue',
};

/** The status label a PR gets for this decision: none for a draft, a fork or a `hold` PR. */
export function statusLabel(decision: Decision, pr: StewardPr): StatusLabel | null {
  if (pr.isDraft || pr.fork || pr.labels.includes(HOLD_LABEL)) return null;
  switch (decision.kind) {
    // The only skip left once drafts, forks and `hold` are out: a hand-off the maintainer hasn't answered.
    case 'skip':
    case 'stuck':
    case 'approval':
      return 'waiting: you';
    case 'wait':
      return WAIT_LABEL[decision.cause];
    case 'steward':
    case 'update':
    case 'review':
    case 'ready':
      return 'waiting: agent';
    case 'merge':
      return 'ready to merge';
  }
}

/** The label writes that take a PR from `labels` to the status `label`: nothing when it's already right. */
export function labelChanges(
  labels: readonly string[],
  label: StatusLabel | null,
): { add: StatusLabel | null; remove: string[] } {
  return {
    add: label && !labels.includes(label) ? label : null,
    remove: [...STATUS_LABEL_NAMES, ...RETIRED_STATUS_LABELS].filter((l) => l !== label && labels.includes(l)),
  };
}

/** Rethrows `error` unless it is a GitHub API error with this HTTP status. */
function ignoreStatus(error: unknown, status: number): void {
  if ((error as { status?: number }).status !== status) throw error;
}

/** Whether a round asked for *Update snapshots* and no run was started for that request yet (#472). */
export function snapshotsRequested(pr: StewardPr): boolean {
  if (pr.fork || pr.labels.includes(HOLD_LABEL)) return false;
  // Only the maintainer's identity (which the steward posts as) can ask: the label starts a workflow that commits.
  const latest = (marker: string) =>
    lastCommentAt(pr, (c) => !c.bot && MAINTAINER_ASSOCIATIONS.includes(c.association) && c.body.includes(marker));
  const asked = latest(SNAPSHOTS_MARKER);
  return asked > 0 && asked > latest(SNAPSHOTS_STARTED_MARKER);
}

/**
 * Starts *Update snapshots* for a PR: the comment first (so a failed label call is retried as a
 * fresh run, not looped on), then the label, removed first because a label left from a hand-started
 * run adds no event (#470). Written with PROJECT_TOKEN, so the label starts the workflow.
 */
export async function startSnapshots(pr: StewardPr, token: string, fetchFn: Fetch = fetch): Promise<void> {
  const n = pr.number;
  await github(fetchFn, token, 'POST', `issues/${n}/comments`, {
    body: `PR steward: the round found only screenshot baselines that changed on purpose, so I added \`${SNAPSHOTS_LABEL}\` to remake them. Check the new PNGs show the intended change.\n\n${SNAPSHOTS_STARTED_MARKER}`,
  });
  try {
    await github(fetchFn, token, 'DELETE', `issues/${n}/labels/${SNAPSHOTS_LABEL}`);
  } catch (error) {
    ignoreStatus(error, 404);
  }
  await github(fetchFn, token, 'POST', `issues/${n}/labels`, { labels: [SNAPSHOTS_LABEL] });
}

/**
 * Gives a PR its status label and removes the stale one. No request when it's already right, so a
 * run with no changes makes no label calls (#293). Two separate writes rather than one `PUT` of the
 * whole set, which would undo a label someone changed since the PR was read. Returns whether it wrote.
 */
export async function applyStatusLabel(
  pr: StewardPr,
  label: StatusLabel | null,
  token: string,
  fetchFn: Fetch = fetch,
): Promise<boolean> {
  const { add, remove } = labelChanges(pr.labels, label);
  if (add) await github(fetchFn, token, 'POST', `issues/${pr.number}/labels`, { labels: [add] });
  for (const stale of remove) {
    try {
      await github(fetchFn, token, 'DELETE', `issues/${pr.number}/labels/${encodeURIComponent(stale)}`);
    } catch (error) {
      // Someone removed it since the PR was read.
      ignoreStatus(error, 404);
    }
  }
  return add !== null || remove.length > 0;
}

/** Creates the status labels the repo lacks (`existing` comes from PR_QUERY), so they get their colours. */
export async function ensureStatusLabels(
  existing: readonly string[],
  token: string,
  fetchFn: Fetch = fetch,
): Promise<void> {
  for (const name of STATUS_LABEL_NAMES.filter((l) => !existing.includes(l))) {
    try {
      await github(fetchFn, token, 'POST', 'labels', { name, ...STATUS_LABELS[name] });
    } catch (error) {
      // 422: it exists (a list cut short at 100 labels, or another run made it).
      ignoreStatus(error, 422);
    }
  }
}

/**
 * The steward's settings from the environment. A missing steward secret with AUTO_STEWARD on is an
 * error, so a misconfigured steward fails loudly.
 */
export function settingsFromEnv(env: Readonly<Record<string, string | undefined>>): StewardSettings {
  const merge = env['AUTO_MERGE']?.trim() === 'on';
  if (env['AUTO_STEWARD']?.trim() !== 'on') return { merge };
  const read = (name: string) => {
    const value = env[name]?.trim();
    if (!value)
      throw new Error(
        `AUTO_STEWARD is on but the repo secret ${name} is not set (docs/agents/issue-tracker.md → PR steward).`,
      );
    return value;
  };
  return { steward: { url: read('ROUTINE_STEWARD_URL'), token: read('ROUTINE_STEWARD_TOKEN') }, merge };
}

const AUTHOR = 'author { login __typename } authorAssociation';
const PR_COMMENTS = `${PAGE_INFO} nodes { ${AUTHOR} body createdAt }`;
/** The page of a PR's comments before a cursor, when the latest ones aren't enough (#602). */
const OLDER_COMMENTS_QUERY = `query($owner: String!, $name: String!, $pr: Int!, $before: String!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $pr) { comments(last: ${COMMENT_PAGE}, before: $before) { ${PR_COMMENTS} } }
  }
}`;

// Read every open PR in one call. A milestone's open issues only show whether it is done (only its
// release issue left), so a few are enough: more than that is never done. Reading 100 per
// milestone was most of this query's cost, run on every CI result and comment (#293).
export const PR_QUERY = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    labels(first: 100) { nodes { name } }
    defaultBranchRef { name target { ... on Commit { statusCheckRollup { contexts(first: 100) { nodes { ...Context } } } } } }
    issues(states: OPEN, labels: ["bug"], first: 50) { nodes { number body } }
    milestones(states: OPEN, first: 50) {
      nodes { number title dueOn issues(states: OPEN, first: 5) { pageInfo { hasNextPage } nodes { labels(first: 20) { nodes { name } } } } }
    }
    pullRequests(states: OPEN, first: 50) {
      totalCount
      nodes {
        id number title body isDraft isCrossRepository baseRefName baseRefOid headRefName headRefOid mergeable mergeStateStatus
        baseRef { target { oid } }
        labels(first: 20) { nodes { name } }
        reviewThreads(first: 100) { nodes { isResolved comments(first: 1) { nodes { ${AUTHOR} } } } }
        closingIssuesReferences(first: 10) {
          nodes {
            number labels(first: 20) { nodes { name } } issueDependenciesSummary { blockedBy } milestone { number title }
            projectItems(first: 5) { nodes { priority: fieldValueByName(name: "Priority") { ... on ProjectV2ItemFieldSingleSelectValue { name } } } }
          }
        }
        comments(last: ${COMMENT_PAGE}) { ${PR_COMMENTS} }
        files(first: 100) { totalCount nodes { path changeType } }
        recentCommits: commits(last: 20) { nodes { commit { committedDate parents { totalCount } } } }
        commits(last: 1) {
          nodes {
            commit {
              statusCheckRollup {
                contexts(first: 100) { nodes { ...Context } }
              }
            }
          }
        }
      }
    }
  }
}

fragment Context on StatusCheckRollupContext {
  __typename
  ... on CheckRun { name status conclusion completedAt }
  ... on StatusContext { context state }
}`;

interface ContextNode {
  __typename: string;
  name?: string;
  status?: string;
  conclusion?: string | null;
  completedAt?: string | null;
  context?: string;
  state?: string;
}

interface AuthorNode {
  author: { login: string; __typename: string } | null;
  authorAssociation: string;
}
interface CommentNode extends AuthorNode {
  body: string;
  createdAt: string;
}

/** Who wrote a comment, as `isTrusted` reads it. */
const authorOf = (node: AuthorNode) => ({
  author: node.author?.login ?? '',
  bot: node.author?.__typename === 'Bot',
  association: node.authorAssociation,
});

interface PrNode {
  id: string;
  number: number;
  title: string;
  body: string;
  isDraft: boolean;
  isCrossRepository: boolean;
  baseRefName: string;
  baseRefOid: string;
  /** The base branch now; null once it's deleted. */
  baseRef: { target: { oid: string } | null } | null;
  headRefName: string;
  headRefOid: string;
  mergeable: StewardPr['mergeable'];
  mergeStateStatus: string;
  labels: { nodes: { name: string }[] };
  reviewThreads: { nodes: { isResolved: boolean; comments: { nodes: AuthorNode[] } }[] };
  closingIssuesReferences: {
    nodes: {
      number: number;
      labels: { nodes: { name: string }[] };
      issueDependenciesSummary: { blockedBy: number } | null;
      milestone: MilestoneRef | null;
      projectItems?: { nodes: { priority: { name?: string } | null }[] } | null;
    }[];
  };
  comments: CommentPage<CommentNode>;
  files: ChangedFiles | null;
  recentCommits: { nodes: RecentCommit[] };
  commits: { nodes: { commit: { statusCheckRollup: { contexts: { nodes: ContextNode[] } } | null } }[] };
}

interface ChangedFiles {
  totalCount: number;
  nodes: { path: string; changeType: string }[];
}

interface RecentCommit {
  commit: { committedDate: string; parents: { totalCount: number } };
}

/** A PR's changed paths, or null when GitHub has more than were read or the field didn't come back. */
export const changedFiles = (files: ChangedFiles | null): string[] | null =>
  files && files.totalCount <= files.nodes.length ? files.nodes.map((f) => f.path) : null;

/** A renamed file. GraphQL gives only its new path; `from` comes from the REST file list (#417). */
export interface Rename {
  readonly path: string;
  readonly from: string | null;
}

/** The files a PR renames, by their new path; their old paths aren't known yet. */
export const renamedFiles = (files: ChangedFiles | null): Rename[] =>
  (files?.nodes ?? []).filter((f) => f.changeType === 'RENAMED').map((f) => ({ path: f.path, from: null }));

/** One entry of REST `GET pulls/{n}/files`. */
export interface RestFile {
  readonly filename: string;
  readonly status: string;
  readonly previous_filename?: string;
}

/** Fills in each rename's old path from the REST file list; one it doesn't list stays unknown. */
export const renameSources = (renamed: readonly Rename[], rest: readonly RestFile[]): Rename[] =>
  renamed.map((r) => ({
    path: r.path,
    from: rest.find((f) => f.filename === r.path && f.status === 'renamed')?.previous_filename ?? r.from,
  }));

/** The renames that need an approval: away from a critical path, or from a path that isn't known. */
const renamedCritical = (renamed: readonly Rename[]): string[] =>
  renamed.flatMap((r) =>
    r.from === null
      ? [`${r.path} (renamed: its old path is unknown)`]
      : criticalFiles([r.from]).length
        ? [`${r.path} (renamed from ${r.from})`]
        : [],
  );

/** The REST fields of a PR that tell its mergeability (#547). */
export interface RestMergeability {
  mergeable: boolean | null;
  mergeable_state: string;
}

/** REST mergeability as the steward reads it; null while GitHub is still computing it. */
export function restMergeability(rest: RestMergeability): Pick<StewardPr, 'mergeable' | 'behind'> | null {
  if (rest.mergeable_state === 'dirty') return { mergeable: 'CONFLICTING', behind: false };
  if (rest.mergeable === null) return null;
  return { mergeable: rest.mergeable ? 'MERGEABLE' : 'CONFLICTING', behind: rest.mergeable_state === 'behind' };
}

const MERGEABILITY_TRIES = 3;
const MERGEABILITY_WAIT_MS = 3000;

/**
 * GitHub computes mergeability lazily, so the list query reports UNKNOWN for a PR nobody asked
 * about since the base moved (#547). A REST fetch of that PR starts the computation; it is re-read
 * a few times after a short wait. Still unknown (or a failed fetch) leaves the PR as it was, and
 * `decide` keeps waiting; the next run asks again.
 */
export async function settleMergeability(
  pr: StewardPr,
  token: string,
  fetchFn: Fetch = fetch,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<StewardPr> {
  if (pr.mergeable !== 'UNKNOWN') return pr;
  try {
    for (let i = 0; i < MERGEABILITY_TRIES; i++) {
      if (i) await sleep(MERGEABILITY_WAIT_MS);
      const res = await github(fetchFn, token, 'GET', `pulls/${pr.number}`);
      const settled = restMergeability((await res.json()) as RestMergeability);
      if (settled) return { ...pr, ...settled };
    }
  } catch (error) {
    console.log(`#${pr.number}: couldn't fetch its mergeability: ${String(error)}`);
  }
  return pr;
}

/** Reads the old paths of a PR's renames (one request, only for a PR that renames something). */
async function withRenameSources(pr: StewardPr, token: string): Promise<StewardPr> {
  if (!pr.renamed.length) return pr;
  try {
    const res = await github(fetch, token, 'GET', `pulls/${pr.number}/files?per_page=100`);
    return { ...pr, renamed: renameSources(pr.renamed, (await res.json()) as RestFile[]) };
  } catch (error) {
    console.log(`#${pr.number}: couldn't read the renamed files' old paths, so they stay gated: ${String(error)}`);
    return pr;
  }
}

/**
 * When the latest commit (oldest first) that isn't a merge was made, or the latest commit's time if
 * all are merges. Merging the base brings in reviewed code, so it keeps an approval; new code doesn't.
 */
export const codeCommittedAt = (commits: readonly RecentCommit[]): string | null =>
  (commits.findLast((c) => c.commit.parents.totalCount === 1) ?? commits.at(-1))?.commit.committedDate ?? null;

interface PrData {
  repository: {
    labels: { nodes: { name: string }[] };
    defaultBranchRef: {
      name: string;
      target: { statusCheckRollup: { contexts: { nodes: ContextNode[] } } | null } | null;
    };
    issues: { nodes: { number: number; body: string }[] };
    milestones: {
      nodes: {
        number: number;
        title: string;
        dueOn: string | null;
        issues: { pageInfo: { hasNextPage: boolean }; nodes: { labels: { nodes: { name: string }[] } }[] };
      }[];
    };
    pullRequests: { totalCount: number; nodes: PrNode[] };
  };
}

function toCheck(node: ContextNode): Check {
  if (node.__typename === 'CheckRun') {
    if (node.status !== 'COMPLETED') return { name: node.name ?? '', state: 'pending' };
    const passed = ['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(node.conclusion ?? '');
    const state = node.conclusion === 'CANCELLED' ? 'cancelled' : passed ? 'success' : 'failure';
    return { name: node.name ?? '', state, ...(node.completedAt ? { completedAt: node.completedAt } : {}) };
  }
  const state =
    node.state === 'SUCCESS'
      ? 'success'
      : node.state === 'PENDING' || node.state === 'EXPECTED'
        ? 'pending'
        : 'failure';
  return { name: node.context ?? '', state };
}

export function toStewardPr(node: PrNode, snapshotRunSince: string | null = null): StewardPr {
  return {
    id: node.id,
    number: node.number,
    title: node.title,
    body: node.body,
    isDraft: node.isDraft,
    fork: node.isCrossRepository,
    base: node.baseRefName,
    // baseRefOid only moves when the head is pushed, so a later merge into the base would look
    // like a conflict a round already failed to resolve (#296). Use the base branch's tip.
    baseSha: node.baseRef?.target?.oid ?? node.baseRefOid,
    head: node.headRefName,
    headSha: node.headRefOid,
    labels: node.labels.nodes.map((l) => l.name),
    mergeable: node.mergeable,
    behind: node.mergeStateStatus === 'BEHIND',
    checks: (node.commits.nodes[0]?.commit.statusCheckRollup?.contexts.nodes ?? []).map(toCheck),
    unresolvedThreads: node.reviewThreads.nodes.filter(
      (t) => !t.isResolved && t.comments.nodes.slice(0, 1).some((c) => isTrusted(authorOf(c))),
    ).length,
    closes: node.closingIssuesReferences.nodes.map((i) => ({
      number: i.number,
      blocked: (i.issueDependenciesSummary?.blockedBy ?? 0) > 0,
      needsInfo: i.labels.nodes.some((l) => l.name === 'needs-info'),
      milestone: i.milestone,
      priority: i.projectItems?.nodes.find((item) => item.priority?.name)?.priority?.name ?? null,
    })),
    files: changedFiles(node.files),
    renamed: renamedFiles(node.files),
    codeCommittedAt: codeCommittedAt(node.recentCommits.nodes),
    lastCommitAt: node.recentCommits.nodes.at(-1)?.commit.committedDate ?? null,
    snapshotRunSince,
    comments: node.comments.nodes
      .map((c) => ({ ...authorOf(c), body: c.body, createdAt: c.createdAt }))
      .filter(isTrusted),
  };
}

/** From a milestone's open issues: only its release issue is left. A truncated list (more pages) is never done. */
export const milestoneDone = (open: readonly { labels: { nodes: { name: string }[] } }[], truncated = false): boolean =>
  !truncated && isMilestoneDone(open.map((i) => ({ state: 'open', labels: i.labels.nodes.map((l) => l.name) })));

interface WorkflowRun {
  display_title: string;
  status: string;
  run_started_at?: string | null;
}

/**
 * PR number → start of its earliest active (queued, in progress or waiting) Update snapshots run
 * (#471). The workflow's `run-name` is `Update snapshots #<pr>`: a hand-started run isn't linked
 * to the PR, so the title is the only way to match it.
 */
export function activeSnapshotRuns(runs: readonly WorkflowRun[]): Map<number, string> {
  const active = new Map<number, string>();
  for (const run of runs) {
    if (!['queued', 'in_progress', 'waiting'].includes(run.status) || !run.run_started_at) continue;
    const number = /^Update snapshots #(\d+)$/.exec(run.display_title)?.[1];
    if (!number) continue;
    const prev = active.get(Number(number));
    if (!prev || run.run_started_at < prev) active.set(Number(number), run.run_started_at);
  }
  return active;
}

/** One request per sweep. A failure only means no PR is held (it hands off as before). */
async function readSnapshotRuns(token: string): Promise<Map<number, string>> {
  try {
    const res = await github(fetch, token, 'GET', 'actions/workflows/update-snapshots.yml/runs?per_page=50');
    return activeSnapshotRuns(((await res.json()) as { workflow_runs: WorkflowRun[] }).workflow_runs);
  } catch (error) {
    console.log(`Couldn't read the Update snapshots runs, so none holds a PR: ${String(error)}`);
    return new Map();
  }
}

/**
 * The PRs with older comments added where other people's took up a PR's latest page (#602). A PR where
 * that didn't work out is left out, so nothing is decided for it. Forks are never stewarded: read as they are.
 */
async function withOlderComments(nodes: readonly PrNode[], token: string): Promise<PrNode[]> {
  const filled: PrNode[] = [];
  for (const node of nodes) {
    if (node.isCrossRepository) {
      filled.push(node);
      continue;
    }
    const comments = await fillCommentWindow(
      node.comments,
      (c) => isTrusted(authorOf(c)),
      async (before) =>
        (
          await graphql<{ repository: { pullRequest: Pick<PrNode, 'comments'> } }>(token, OLDER_COMMENTS_QUERY, {
            owner: 'itay28',
            name: 'Military-TD',
            pr: node.number,
            before,
          })
        ).repository.pullRequest.comments,
    );
    if (comments) filled.push({ ...node, comments: { nodes: comments } });
    else console.log(`::warning::#${node.number}: too many comments by others to find its state, so it was left alone`);
  }
  return filled;
}

async function reconcileOpenPrs(token: string, settings: StewardSettings, dryRun: boolean): Promise<void> {
  const { repository } = await graphql<PrData>(token, PR_QUERY, { owner: 'itay28', name: 'Military-TD' });
  const { nodes, totalCount } = repository.pullRequests;
  if (totalCount > nodes.length)
    console.log(`::warning::${totalCount} open PRs, only the first ${nodes.length} were read. Paginate PR_QUERY.`);
  const now = new Date();
  const failures: string[] = [];
  const currentNumber = currentMilestone(repository.milestones.nodes);
  const current = repository.milestones.nodes.find((m) => m.number === currentNumber) ?? null;
  const mainChecks = (repository.defaultBranchRef.target?.statusCheckRollup?.contexts.nodes ?? []).map(toCheck);
  const mainRed = mainRedFrom(currentChecks(mainChecks), repository.issues.nodes);
  if (mainRed) console.log(`${repository.defaultBranchRef.name} CI is failing: only its fix merges (#220).`);
  // Labelling is reporting, not acting: it runs with AUTO_STEWARD and AUTO_MERGE off too (#419).
  // A failure here is recorded, never allowed to stop the PRs from being acted on.
  if (!dryRun) {
    try {
      await ensureStatusLabels(
        repository.labels.nodes.map((l) => l.name),
        token,
      );
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error));
    }
  }
  let relabelled = 0;
  const defaultBranch = repository.defaultBranchRef.name;
  const milestone: CurrentMilestone | null = current && {
    number: current.number,
    title: current.title,
    after: milestoneOrder(repository.milestones.nodes).filter((n) => n !== current.number),
    done: milestoneDone(current.issues.nodes, current.issues.pageInfo.hasNextPage),
  };
  const snapshotRuns = await readSnapshotRuns(token);
  const prs = await Promise.all(
    (await withOlderComments(nodes, token)).map(async (node) =>
      settleMergeability(
        await withRenameSources(toStewardPr(node, snapshotRuns.get(node.number) ?? null), token),
        token,
      ),
    ),
  );
  const queued = prs.filter((p) => inQueue(p, defaultBranch));
  const map = queued.length
    ? conflictMap(queued, fetchedConflicts(queued, defaultBranch), queued[0]!.baseSha)
    : { main: [], pairs: [] };
  const { order, decisions } = mergeQueue(prs, {
    map,
    defaultBranch,
    decideFor: (pr, front) => decide(pr, now, defaultBranch, milestone, mainRed, front),
  });
  for (const line of describeQueue(order, map)) console.log(line);
  for (const pr of prs) {
    const decision = decisions.get(pr.number)!;
    const switchedOff = !switchedOn(decision.kind, settings);
    const detail =
      decision.kind === 'skip' || decision.kind === 'wait'
        ? decision.why
        : decision.kind === 'steward'
          ? `round ${decision.round}${decision.free ? ' (free)' : ''}: ${describeReasons(decision.reasons)}`
          : decision.kind === 'stuck'
            ? describeReasons(decision.reasons)
            : decision.kind === 'approval'
              ? decision.paths.join(', ')
              : '';
    const note = dryRun ? ' (dry run)' : switchedOff ? ' (switched off)' : '';
    const label = statusLabel(decision, pr);
    const { add, remove } = labelChanges(pr.labels, label);
    const relabel =
      add || remove.length ? `; label ${add ?? 'none'}${remove.length ? `, was ${remove.join(', ')}` : ''}` : '';
    console.log(`#${pr.number}: ${decision.kind}${detail ? ` (${detail})` : ''}${note}${relabel}`);
    if (dryRun) continue;
    // A merge about to happen closes the PR, so its label would be a wasted write.
    if (!(decision.kind === 'merge' && settings.merge)) {
      try {
        if (await applyStatusLabel(pr, label, token)) relabelled++;
      } catch (error) {
        failures.push(error instanceof Error ? error.message : String(error));
      }
    }
    try {
      await act(pr, decision, token, settings);
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error));
    }
    if (settings.steward && snapshotsRequested(pr)) {
      try {
        await startSnapshots(pr, token);
        console.log(`#${pr.number}: started Update snapshots`);
      } catch (error) {
        failures.push(error instanceof Error ? error.message : String(error));
      }
    }
  }
  console.log(`Status labels: ${relabelled} PR${relabelled === 1 ? '' : 's'} relabelled.`);
  if (failures.length) throw new Error(failures.join('\n'));
}

// CLI: `node scripts/pr-steward.ts [--dry-run]`, with PROJECT_TOKEN (classic PAT, project + repo
// scopes), AUTO_STEWARD / AUTO_MERGE and the ROUTINE_STEWARD_* secrets. Errors fail the run, except
// an exhausted API quota (#293): that logs the reset time and passes, and the next run catches up.
// Every run ends with the requests it made and the quota left.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const token = process.env['PROJECT_TOKEN']?.trim();
  const meter = new ApiMeter();
  globalThis.fetch = meter.wrap(globalThis.fetch) as typeof fetch;
  try {
    if (!token) throw new Error('PROJECT_TOKEN is not set, so no PR was checked.');
    const settings = settingsFromEnv(process.env);
    // The Action's checkout keeps no credentials, so the merge is pushed with PROJECT_TOKEN and starts CI.
    const remote = `https://x-access-token:${token}@github.com/${process.env['GITHUB_REPOSITORY'] ?? 'itay28/Military-TD'}.git`;
    await reconcileOpenPrs(
      token,
      { ...settings, autoResolve: (pr) => autoResolve({ dir: process.cwd(), remote, head: pr.head, base: pr.base }) },
      process.argv.includes('--dry-run'),
    );
  } catch (error) {
    if (!softFail(meter)) {
      console.log(`::error::${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
  }
  console.log(meter.summary());
}
