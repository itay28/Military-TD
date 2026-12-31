import { describe, expect, it } from 'vitest';
import {
  closingIssues,
  currentMilestone,
  desiredStatus,
  isStaleMove,
  ownPr,
  planFieldsFromLabels,
  planFieldUpdates,
  planMoves,
  PR_QUERY,
  readRetry,
  retryQuery,
  withFieldUpdates,
  type BoardIssue,
  type PullRequest,
} from '../scripts/board-sync';
import { planStarts, type StartIssue } from '../scripts/auto-start';

// The board-sync workflow keeps each issue's card in step with its PRs and assignees (docs/agents/issue-tracker.md).
describe('closingIssues', () => {
  it.each([
    ['Closes #12', [12]],
    ['closes #12', [12]],
    ['Fixes: #7', [7]],
    ['fixed #7 and resolves #8', [7, 8]],
    ['Resolved #3, close #4', [3, 4]],
    ['Closes https://github.com/itay28/Military-TD/issues/31', [31]],
    ['Closes itay28/Military-TD#31', [31]],
  ])('reads %s', (body, issues) => {
    expect(closingIssues(body, [])).toEqual(issues);
  });

  it('ignores mentions without a closing keyword, and other repos', () => {
    expect(closingIssues('Part of #24, see #30', [])).toEqual([]);
    expect(closingIssues('Closes other/repo#5 and https://github.com/other/repo/issues/6', [])).toEqual([]);
    expect(closingIssues('enclosesed #9', [])).toEqual([]);
  });

  it("merges the body with GitHub's own links, without duplicates", () => {
    expect(closingIssues('Closes #12\nFixes #13', [12, 40])).toEqual([12, 40, 13]);
  });
});

const ready: PullRequest = { isDraft: false, state: 'OPEN', base: 'main', fork: false, issues: [1] };
const draft: PullRequest = { ...ready, isDraft: true };
const issue = (over: Partial<BoardIssue> = {}): BoardIssue => ({
  number: 1,
  status: 'Ready',
  assigned: false,
  tracker: false,
  labelled: true,
  blocked: false,
  milestone: null,
  infra: false,
  ...over,
});

describe('desiredStatus: the Ready rule (no PR, no assignee)', () => {
  const current = 2;
  const startable = issue({ status: 'Backlog', milestone: 2 });

  it('promotes Backlog to Ready: current milestone, ready-for-agent, unblocked', () => {
    expect(desiredStatus(startable, [], 'main', current)).toBe('Ready');
    expect(desiredStatus({ ...startable, status: undefined }, [], 'main', current)).toBe('Ready');
  });

  it('demotes Ready to Backlog when a rule stops holding', () => {
    const readyCard = { ...startable, status: 'Ready' };
    expect(desiredStatus({ ...readyCard, blocked: true }, [], 'main', current)).toBe('Backlog');
    expect(desiredStatus({ ...readyCard, labelled: false }, [], 'main', current)).toBe('Backlog');
    expect(desiredStatus({ ...readyCard, milestone: 3 }, [], 'main', current)).toBe('Backlog');
    expect(desiredStatus({ ...readyCard, milestone: null }, [], 'main', current)).toBe('Backlog');
  });

  it('makes infra work without a milestone Ready, even with no open milestone (#225)', () => {
    const infra = issue({ status: 'Backlog', infra: true });
    expect(desiredStatus(infra, [], 'main', current)).toBe('Ready');
    expect(desiredStatus(infra, [], 'main', null)).toBe('Ready');
    expect(desiredStatus({ ...infra, status: 'Ready', blocked: true }, [], 'main', current)).toBe('Backlog');
    expect(desiredStatus({ ...infra, status: 'Ready', milestone: 3 }, [], 'main', current)).toBe('Backlog');
  });

  it('makes nothing Ready when there is no open milestone', () => {
    expect(desiredStatus({ ...startable, milestone: null }, [], 'main', null)).toBeUndefined();
    expect(desiredStatus({ ...startable, milestone: null, status: 'Ready' }, [], 'main', null)).toBe('Backlog');
  });

  it('files an unset card under Backlog when it is not startable', () => {
    expect(desiredStatus({ ...startable, status: undefined, blocked: true }, [], 'main', current)).toBe('Backlog');
  });

  it('leaves Backlog and Ready cards that are already right', () => {
    expect(desiredStatus({ ...startable, blocked: true }, [], 'main', current)).toBeUndefined();
    expect(desiredStatus({ ...startable, status: 'Ready' }, [], 'main', current)).toBeUndefined();
  });

  it('lets PRs and assignees win over the Ready rule', () => {
    expect(desiredStatus({ ...startable, assigned: true }, [], 'main', current)).toBe('In progress');
    expect(desiredStatus({ ...startable, blocked: true }, [draft], 'main', current)).toBe('In progress');
  });

  it('resets a stale In progress / In review card (no assignee, no PR) by the Ready rule (#560)', () => {
    expect(desiredStatus({ ...startable, status: 'In progress' }, [], 'main', current)).toBe('Ready');
    expect(desiredStatus({ ...startable, status: 'In review' }, [], 'main', current)).toBe('Ready');
    expect(desiredStatus({ ...startable, status: 'In progress', blocked: true }, [], 'main', current)).toBe('Backlog');
  });

  it('keeps an In progress card that is assigned or has a draft PR', () => {
    expect(desiredStatus({ ...startable, status: 'In progress', assigned: true }, [], 'main', current)).toBeUndefined();
    expect(desiredStatus({ ...startable, status: 'In progress' }, [draft], 'main', current)).toBeUndefined();
  });

  it('never moves Done cards or trackers (release issues, epics) by this rule', () => {
    expect(desiredStatus({ ...startable, status: 'Done' }, [], 'main', current)).toBeUndefined();
    expect(desiredStatus({ ...startable, tracker: true, labelled: false }, [], 'main', current)).toBeUndefined();
  });
});

describe('currentMilestone', () => {
  const m = (number: number, title: string, dueOn: string | null = null) => ({ number, title, dueOn });

  it('picks the earliest due date first', () => {
    expect(currentMilestone([m(2, 'v0.2.0'), m(4, 'v0.3.0', '2026-12-01'), m(6, 'v0.5.0', '2026-11-01')])).toBe(6);
  });

  it('else the lowest version, compared as numbers', () => {
    expect(currentMilestone([m(9, 'v0.10.0 — Later'), m(8, 'v0.9.0 — Beta'), m(2, 'v0.2.0 — Combat depth')])).toBe(2);
    expect(currentMilestone([m(9, 'v0.10.0'), m(8, 'v0.9.0')])).toBe(8);
  });

  it('is null without open milestones', () => {
    expect(currentMilestone([])).toBeNull();
  });
});

describe('desiredStatus', () => {
  it('moves the card to In review when a PR is ready, and to In progress while it is a draft', () => {
    expect(desiredStatus(issue(), [ready])).toBe('In review');
    expect(desiredStatus(issue({ status: 'In review' }), [draft])).toBe('In progress');
  });

  it('prefers In review when one PR is ready and another is a draft', () => {
    expect(desiredStatus(issue(), [draft, ready])).toBe('In review');
  });

  it('moves an assigned issue with no open PR to In progress', () => {
    expect(desiredStatus(issue({ assigned: true }), [])).toBe('In progress');
    expect(desiredStatus(issue({ assigned: true, status: 'Backlog' }), [])).toBe('In progress');
    expect(desiredStatus(issue({ assigned: true, status: undefined }), [])).toBe('In progress');
  });

  it('sends the card back to In progress when its PR is closed without merging', () => {
    const closed: PullRequest = { ...ready, state: 'CLOSED' };
    expect(desiredStatus(issue({ assigned: true, status: 'In review' }), [closed])).toBe('In progress');
  });

  it('keeps In review for a stacked PR merged into its parent branch, since the issue only closes on main', () => {
    const stacked: PullRequest = { ...ready, state: 'MERGED', base: 'feat/30-parent' };
    expect(desiredStatus(issue({ assigned: true, status: 'In progress' }), [stacked], 'main')).toBe('In review');
  });

  it('ignores a PR merged into main (closing the issue moves it to Done)', () => {
    const merged: PullRequest = { ...ready, state: 'MERGED' };
    expect(desiredStatus(issue({ status: 'In review' }), [merged], 'main')).toBeUndefined();
  });

  it('leaves the card alone once a PR merged into main, even if assigned or another PR is open (#258)', () => {
    // A run that read the board before the close and the PRs after the merge must not overwrite Done.
    const merged: PullRequest = { ...ready, state: 'MERGED' };
    expect(desiredStatus(issue({ status: 'In review', assigned: true }), [merged], 'main')).toBeUndefined();
    expect(desiredStatus(issue({ status: 'In review' }), [merged, draft], 'main')).toBeUndefined();
    expect(desiredStatus(issue({ status: 'In progress' }), [ready, merged], 'main')).toBeUndefined();
  });

  it('ignores an open PR from a fork, draft or ready, but not a merged one (#604)', () => {
    for (const pr of [ready, draft]) {
      const theirs = { ...pr, fork: true };
      expect(desiredStatus(issue({ status: 'Backlog' }), [theirs])).toBeUndefined();
      expect(desiredStatus(issue({ status: 'In progress', assigned: true }), [theirs])).toBeUndefined();
      expect(desiredStatus(issue({ status: 'In progress', assigned: true }), [theirs, ready])).toBe('In review');
    }
    const merged: PullRequest = { ...ready, state: 'MERGED', fork: true };
    expect(desiredStatus(issue({ status: 'In review' }), [merged], 'main')).toBeUndefined();
  });

  it('never moves Done cards or trackers (release issues, epics)', () => {
    expect(desiredStatus(issue({ status: 'Done' }), [ready])).toBeUndefined();
    expect(desiredStatus(issue({ tracker: true, assigned: true }), [ready])).toBeUndefined();
  });

  it('moves stale In progress and In review cards (no PR, no assignee) back by the Ready rule (#560)', () => {
    expect(desiredStatus(issue({ status: 'In review' }), [])).toBe('Backlog');
    expect(desiredStatus(issue({ status: 'In progress' }), [])).toBe('Backlog');
  });

  it('flags those moves as stale in the log (#560)', () => {
    expect(isStaleMove({ from: 'In progress', to: 'Ready' })).toBe(true);
    expect(isStaleMove({ from: 'In review', to: 'Backlog' })).toBe(true);
    expect(isStaleMove({ from: 'Backlog', to: 'Ready' })).toBe(false);
    expect(isStaleMove({ from: 'In review', to: 'In progress' })).toBe(false);
  });

  it('returns nothing when the card is already right', () => {
    expect(desiredStatus(issue({ status: 'In review' }), [ready])).toBeUndefined();
    expect(desiredStatus(issue({ status: 'In progress', assigned: true }), [])).toBeUndefined();
  });
});

describe('planMoves', () => {
  it('matches PRs to the issues they close and lists only the cards that change', () => {
    const issues = [
      issue({ number: 1, status: 'In progress' }),
      issue({ number: 2, status: 'In progress', assigned: true }),
      issue({ number: 3, status: 'Ready', assigned: true }),
      issue({ number: 4, status: 'Done' }),
    ];
    const prs: PullRequest[] = [
      { ...ready, issues: [1, 4] },
      { ...draft, issues: [2] },
    ];
    expect(planMoves(issues, prs, 'main')).toEqual([
      { issue: 1, from: 'In progress', to: 'In review' },
      { issue: 3, from: 'Ready', to: 'In progress' },
    ]);
  });
});

// Agents set Size and Priority as labels; Board sync copies them (and `area:*`) to the board (#205).
describe('planFieldsFromLabels', () => {
  it('reads size, priority and area labels', () => {
    expect(planFieldsFromLabels(['size:M', 'priority:P1', 'area:ui', 'enhancement']).fields).toEqual({
      Size: 'M',
      Priority: 'P1',
      Area: 'ui',
    });
  });

  it('takes the bigger Size and the less urgent Priority when two labels disagree', () => {
    expect(planFieldsFromLabels(['size:L', 'size:S', 'priority:P0', 'priority:P2']).fields).toEqual({
      Size: 'L',
      Priority: 'P2',
    });
  });

  it('ignores unknown values: not copied, not removed', () => {
    expect(planFieldsFromLabels(['size:XXL', 'priority:urgent', 'area:music'])).toEqual({
      fields: {},
      removeLabels: [],
    });
  });

  it('leaves Area alone when two area labels disagree', () => {
    expect(planFieldsFromLabels(['area:ui', 'area:core']).fields).toEqual({});
  });

  it('removes the size and priority labels it read, never area labels', () => {
    expect(planFieldsFromLabels(['size:S', 'size:M', 'priority:P3', 'area:infra', 'size:XXL']).removeLabels).toEqual([
      'size:S',
      'size:M',
      'priority:P3',
    ]);
  });
});

describe('planFieldUpdates', () => {
  const unset = { Size: undefined, Priority: undefined, Area: undefined };

  it('sets the fields of a labelled issue and removes its labels', () => {
    expect(planFieldUpdates([{ number: 7, labels: ['size:M', 'priority:P1', 'area:ui'], fields: unset }])).toEqual([
      {
        issue: 7,
        set: [
          { field: 'Size', value: 'M' },
          { field: 'Priority', value: 'P1' },
          { field: 'Area', value: 'ui' },
        ],
        removeLabels: ['size:M', 'priority:P1'],
      },
    ]);
  });

  it('only removes the labels when the board already matches', () => {
    expect(
      planFieldUpdates([
        { number: 7, labels: ['size:M', 'priority:P1', 'area:ui'], fields: { Size: 'M', Priority: 'P1', Area: 'ui' } },
      ]),
    ).toEqual([{ issue: 7, set: [], removeLabels: ['size:M', 'priority:P1'] }]);
  });

  it('plans nothing for an issue without field labels, or whose area label already matches', () => {
    expect(
      planFieldUpdates([
        { number: 1, labels: ['enhancement'], fields: unset },
        { number: 2, labels: ['area:core'], fields: { ...unset, Area: 'core' } },
      ]),
    ).toEqual([]);
  });
});

describe('withFieldUpdates', () => {
  const start = (over: Partial<StartIssue> = {}): StartIssue => ({
    number: 9,
    status: 'Ready',
    assigned: false,
    tracker: false,
    labelled: true,
    hold: false,
    infra: false,
    feature: false,
    needsYou: false,
    needsInfo: false,
    needsSplit: false,
    autoAgent: false,
    size: undefined,
    priority: undefined,
    milestone: 2,
    blockedBy: [],
    ...over,
  });

  it('lets auto-start see a Size set from a label in the same run', () => {
    const issues = [start()];
    expect(planStarts(issues, [], [2]).noSize).toEqual([9]);
    const updated = withFieldUpdates(issues, planFieldUpdates([{ number: 9, labels: ['size:S'], fields: {} }]));
    expect(planStarts(updated, [], [2]).starts).toEqual([{ issue: 9, base: 'main', model: 'sonnet' }]);
  });

  it('carries the new Priority and leaves other issues as they were', () => {
    const issues = [start(), start({ number: 10, size: 'M' })];
    const updated = withFieldUpdates(issues, [
      { issue: 9, set: [{ field: 'Priority', value: 'P0' }], removeLabels: [] },
    ]);
    expect(updated[0]).toEqual(start({ priority: 'P0' }));
    expect(updated[1]).toBe(issues[1]);
  });
});

// One GraphQL call for every claimed issue, instead of one each (#293).
// A retry or resume continues an existing PR: only one whose branch is in this repo (#604).
describe('ownPr (#604)', () => {
  const theirs = { ...draft, fork: true, head: 'feat/1-theirs' };
  const ours = { ...draft, head: 'feat/1-ours' };

  it("finds the issue's open PR from this repo, never one from a fork", () => {
    expect(ownPr([theirs, ours], 1)).toBe(ours);
    expect(ownPr([theirs, { ...theirs, isDraft: false }], 1)).toBeUndefined();
  });

  it("skips closed and merged PRs, and other issues' PRs", () => {
    expect(
      ownPr(
        [
          { ...ours, state: 'CLOSED' },
          { ...ours, state: 'MERGED' },
        ],
        1,
      ),
    ).toBeUndefined();
    expect(ownPr([ours], 2)).toBeUndefined();
  });

  it('asks GitHub whether each PR comes from a fork', () => {
    expect(PR_QUERY.match(/nodes \{ number isDraft isCrossRepository /g)).toHaveLength(2);
  });
});

describe('retryQuery', () => {
  it("asks for each issue's comments, and its PR's last comment and commit when it has one", () => {
    const query = retryQuery([{ issue: 12 }, { issue: 34, pr: 56 }]);
    expect(query).toContain(
      'i0: issue(number: 12) { comments(last: 100) { nodes { body createdAt author { login } } } }',
    );
    expect(query).toContain('i1: issue(number: 34)');
    expect(query).toContain(
      'p1: pullRequest(number: 56) { comments(last: 1) { nodes { createdAt } } commits(last: 1) { nodes { commit { committedDate } } } }',
    );
    expect(query).not.toContain('p0:');
  });

  it('reads each issue back by its place in the list', () => {
    const repository = {
      i0: { comments: { nodes: [{ body: 'fired', createdAt: '2026-10-28T00:00:00Z' }] } },
      i1: { comments: { nodes: [] } },
      p1: {
        comments: { nodes: [{ createdAt: '2026-10-28T01:00:00Z' }] },
        commits: { nodes: [{ commit: { committedDate: '2026-10-28T00:30:00Z' } }] },
      },
    };
    expect(readRetry(repository, 0)).toEqual({
      comments: [{ body: 'fired', createdAt: '2026-10-28T00:00:00Z' }],
      activity: [],
    });
    expect(readRetry(repository, 1)).toEqual({
      comments: [],
      activity: ['2026-10-28T01:00:00Z', '2026-10-28T00:30:00Z'],
    });
  });

  it("reads each comment's author login, when there is one (#539)", () => {
    const repository = {
      i0: {
        comments: {
          nodes: [
            { body: '/retry', createdAt: '2026-10-28T00:00:00Z', author: { login: 'itay28' } },
            { body: 'x', createdAt: '2026-10-28T00:01:00Z', author: null },
          ],
        },
      },
    };
    expect(readRetry(repository, 0).comments).toEqual([
      { body: '/retry', createdAt: '2026-10-28T00:00:00Z', author: 'itay28' },
      { body: 'x', createdAt: '2026-10-28T00:01:00Z' },
    ]);
  });

  it('treats a missing issue as one with no comments', () => {
    expect(readRetry({ i0: null }, 0)).toEqual({ comments: [], activity: [] });
  });
});
