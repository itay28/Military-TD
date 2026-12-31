# Issue tracker: GitHub

Issues and specs for this repo live as GitHub issues. Use the `gh` CLI for all operations.

## Conventions

- **Create an issue**: `gh issue create --title "..." --body "..."`. Use a heredoc for multi-line bodies.
- **Read an issue**: `gh issue view <number> --json number,title,body,labels,comments`.
- **List issues**: `gh issue list --state open --json number,title,body,labels,comments --jq '[.[] | {number, title, body, labels: [.labels[].name], comments: [.comments[].body]}]'` with appropriate `--label` and `--state` filters.
- **Make an issue a sub-issue of a parent**: `gh issue create --parent <parent> ...`, or `gh issue edit <parent> --add-sub-issue <child>` afterwards (`gh` 2.94+). Older `gh`: `gh api --method POST repos/<owner>/<repo>/issues/<parent>/sub_issues -F sub_issue_id=<child-db-id>` (database id, as in **Blocking** below). Without sub-issues, put `Part of #<parent>` at the top of the child body.
- **Comment on an issue**: `gh issue comment <number> --body "..."`
- **Apply / remove labels**: `gh issue edit <number> --add-label "..."` / `--remove-label "..."`
- **Close**: `gh issue close <number> --comment "..."`

Infer the repo from `git remote -v`; `gh` does this automatically when run inside a clone.

## Pull requests as a triage surface

**PRs as a request surface: no.** _(Set to `yes` if this repo treats external PRs as feature requests; `/triage` reads this flag.)_

When set to `yes`, PRs run through the same labels and states as issues, using the `gh pr` equivalents:

- **Read a PR**: `gh pr view <number> --comments` and `gh pr diff <number>` for the diff.
- **List external PRs for triage**: `gh api --paginate 'repos/{owner}/{repo}/pulls?state=open' --jq '.[] | select(.author_association | IN("OWNER","MEMBER","COLLABORATOR") | not) | {number, title, author: .user.login, author_association, labels: [.labels[].name]}'`.
- **Comment / label / close**: `gh pr comment`, `gh pr edit --add-label`/`--remove-label`, `gh pr close`.

GitHub shares one number space across issues and PRs, so a bare `#42` may be either: resolve with `gh pr view 42` and fall back to `gh issue view 42`.

## When a skill says "publish to the issue tracker"

Create a GitHub issue.

## When a skill says "fetch the relevant ticket"

Read it as in **Read an issue** above.

## Project board

Status lives on the **Military-TD Roadmap** project: https://github.com/users/itay28/projects/4 (owner `itay28`, number `4`).

**Status columns**

| Status | Means |
| --- | --- |
| Backlog | Not startable yet: open blockers, a later milestone, or game work with no milestone |
| Ready | Current milestone (or `area:infra` with no milestone), `ready-for-agent`, no open blockers, unassigned |
| In progress | Someone is working on it (assigned), including while its PR is a draft |
| In review | A PR that closes it is ready for review (not a draft) |
| Done | Closed |

**Other fields:** Area (`core`, `towers`, `units`, `ui`, `art`, `infra`, matching the `area:*` label), Priority and Size, as defined below. Set all three on new issues **as labels**: `area:<area>`, `priority:P0…P3` and `size:XS…XL`. *Board sync* copies them to the fields, then removes `size:*` and `priority:*` (the board stays the one source of truth) and keeps `area:*` (used for filtering). Two size labels: the bigger wins; two priority labels: the less urgent wins; two different area labels: Area is left alone; an unknown value is ignored and its label stays. Changing a field later works the same way: add the new label (#205).

**Priority**: how much the issue matters to its milestone. Judge it against the milestone, not the whole game.

| Priority | Means |
| --- | --- |
| P0 | Urgent: the build, CI, a release or the game is broken, or it blocks most other Ready work. Do it before anything else |
| P1 | Needed: the milestone can't ship without it |
| P2 | Wanted: makes the milestone better, but it can ship without it |
| P3 | Someday: polish or ideas with no milestone commitment. Fine to leave in Backlog indefinitely |

**Size**: how much work one agent session needs, counting tests and docs.

| Size | Means |
| --- | --- |
| XS | Minutes: a one-line fix, a typo, a config value |
| S | Under an hour or two: one small change in one area, a few tests |
| M | Up to about a day: a feature slice touching a few files, with new tests |
| L | Several days, or several areas or systems at once. Consider splitting |
| XL | Too big for one PR. Split into sub-issues before it goes to Ready; never start an XL issue as is (auto-start hands a ready XL to the split agent, #560) |

When unsure between two levels, pick the bigger Size and the less urgent Priority.

**Automations** (project ⋯ → Workflows):
- Auto-add: open issues in this repo, and sub-issues, land on the board on their own.
- Item closed, PR merged → *Done*.
- *Pull request linked to issue* is **off on purpose**: it moves the card when a draft PR is opened, which is too early. No built-in workflow fires on "ready for review".

**Board sync** (`.github/workflows/board-sync.yml` → `scripts/board-sync.ts`): a GitHub Action, so it works the same whether a session runs locally, over Remote Control, in the cloud, or the change comes from the GitHub UI. It runs on every PR open/edit/ready/draft/close, on issue assign/reopen/close/label/milestone changes, every hour (which also catches "blocked by" edits, which have no event), and on demand (Actions → *Board sync* → Run workflow). Each run first copies field labels to the board (**Other fields** above), then reconciles every open issue on the board:

| The issue has | Card goes to |
| --- | --- |
| a PR merged into `main` | stays where it is (closing the issue moves it to *Done*; #258) |
| an open PR ready for review, or a stacked PR merged into its parent branch | *In review* |
| only draft PRs, or no PR but an assignee | *In progress* |
| no PR, no assignee (any card but *Done*): current milestone (or `area:infra` with no milestone) + `ready-for-agent` + no open blockers | *Ready* |
| the same, when any of those three doesn't hold | *Backlog* |

A card left *In progress* or *In review* with no PR and no assignee (a session stopped, a PR was closed) is stale: it follows the same rule back to *Ready* or *Backlog*, and the log line says `(stale: no assignee, no PR)` (#560).

The current milestone is the open one with the earliest due date, else the lowest version.

**Stale manual claims (#489, `scripts/stale-claims.ts`):** after the moves, every run (with or without `AUTO_SPAWN`) looks for open issues that are assigned, have no `auto-agent` label, no open PR and no activity for 3 days (issue update, comment, or a commit on a `*/<n>-*` branch), in the current or next milestone or milestone-less `area:infra`. Epics and issues already `needs-you`, `needs-info` or `hold` are skipped. Each one gets, once, a comment (`<!-- stale-claim -->`): "Assigned with no PR and no activity for 3 days. Unassign to let auto-start take it, or carry on.", and `needs-you`, so *Notify* pushes it. *Pipeline idle* lists it under **waiting on you** like any `needs-you` issue. Removing `needs-you` doesn't flag it again; the marker stays.

**Missed schedules (#328):** GitHub drops most `schedule` runs under load. Measured 2026-10-26 → 11-05, an hourly cron reached PR steward 42 times and Board sync 39 times in ~10 days (median gap 5.6 h and 6.5 h, max 12 h). So both workflows fire the cron three times an hour (`1,21,41` and `3,23,43`), and on a `schedule` event the debounce job (`scripts/schedule-gate.ts`) skips the sweep when another run of the workflow started in the last 20 min, so the extra firings cost nothing when a sweep just ran. The job also logs a `::warning::` when the last `schedule` run is over 2 h old. Even so, expect gaps of a few hours; an event (comment, label, push) always sweeps at once.

**API quota (#293):** `PROJECT_TOKEN` is the maintainer's own classic PAT, so Board sync, PR steward and every other workflow that uses it share one hourly GitHub quota (REST and GraphQL points). To keep a burst of events from spending it:
- **Debounce (#417):** every run of Board sync or PR steward first passes a `debounce` job (`scripts/debounce.ts`, with `GITHUB_TOKEN`). It sweeps at once when no other run of the workflow is active, yields to a newer run that will sweep (that run reads the board after this event), and waits while an older run is still active. A burst (a relabel, an agent's pushes and comments, CI and the review finishing together) ends in the sweep already running plus one more. There's no fixed wait, nothing is cancelled (GitHub shows a cancelled run as a red ✗ next to a PR's green checks), and two sweeps never overlap. A yielded run passes green and its sweep job shows as skipped.
- **Fewer, cheaper queries:** the retry check reads every claimed issue in one GraphQL call, and PR steward reads 5 open issues per milestone (enough to tell whether only the release issue is left) rather than 100, which was most of its query cost.
- **Measured:** each run ends with a log line: `GitHub API: <n> REST + <n> GraphQL requests. Quota left: core …, graphql … (fell by <n> during the run).` (`scripts/rate-limit.ts`). Check it in the run log before cutting more.
- **Fail soft:** once GitHub answers with a rate limit, the run sends no more GitHub requests, logs a warning with the reset time and passes green (no red run, no failure report). The next scheduled run catches up.

**Sizing backfill (#225):** every run also looks for open `ready-for-agent` issues that lack a Size, or are game work (not `area:infra`) with no milestone, leaving out trackers and `hold`/`needs-info`/`needs-you`. For up to 3 of them per run it dispatches *Size issue* and leaves a `<!-- size-issue:requested -->` comment, so each issue is asked about once. This catches issues labelled before the sizing agent existed, or whose label event was missed.

"Closes" means GitHub's link **or** `Closes/Fixes/Resolves #n` in the PR body: GitHub only links PRs that target `main`, so stacked PRs rely on the body. *Done* cards and trackers (release issues, epics) are never touched. It uses the `PROJECT_TOKEN` secret; a missing token or an API error fails the run, so a board that isn't syncing shows up red. Check by hand: `PROJECT_TOKEN=… node scripts/board-sync.ts --dry-run`.

**Auto-start** (`scripts/auto-start.ts`, ADR-0008): when the repo variable `AUTO_SPAWN` is `on`, each *Board sync* run then starts cloud agents:
- **Startable:** no PR, no assignee, `ready-for-agent`, no `hold` label, not a tracker, Size XS–L, no open blockers, and in the milestone being worked on (below). In the current milestone that's the *Ready* column. **Milestones (#225):** game work must have a milestone, and one without it is never started (the sizing agent gives it one). An `area:infra` issue with no milestone isn't tied to a game version: it's startable in every run, next to the milestone's issues, and goes to *Ready*. An infra issue that has a milestone follows it. With `AUTO_STACK` set to `on`, an issue whose open blockers are all closed by open PRs on one chain of branches (the stack-next rule) is startable too, based on the chain's tip branch.
- **XL → split (#560):** a startable issue sized XL isn't started: auto-start labels it `needs-split` (then comments why), which runs the split agent (below). It uses no slot, and a run that only splits isn't "nothing to start". Its parts are sized XS–L and start normally; a failed split is retried as below.
- **Skip log (#560):** every `ready-for-agent` issue in scope (current and next milestone, milestone-less infra, and game work with no milestone) that a run doesn't start or split gets one log line, `#n: not started: <reason>`: parked (`hold`, `needs-info`, `needs-you`, `needs-split`), assigned, open PR (its branch), card is *In progress*/*In review*, feature freeze, blocked by #n (not stackable with `AUTO_STACK`), no Size, Size not XS–L, not in scope (later milestone; the current one has work), no slot (cap or look-ahead cap), game work with no milestone. When the Size came from the board alone (no `size:` label), the line says so: `(board Size XL, no \`size:\` label)`.
- **Feature freeze (#84):** while the repo variable `FEATURE_FREEZE` is `true` (from v0.8.0's release until v1.0.0 ships, flipped by the maintainer), `enhancement` issues aren't startable; `bug` and `area:infra` issues still are, even when also labelled `enhancement`. The same freeze fails `feat:` PR titles unless the PR has the `freeze-exception` label: `docs/agents/workflow.md` → **Feature freeze**.
- **Order and cap:** Priority (P0 first, none last), then issue number, across the milestone's issues and milestone-less infra; at most `AUTO_MAX_AGENTS` (repo variable, 5 when unset) `auto-agent` issues *In progress* **with a live session**: parked ones (`needs-info`, `needs-you`, `needs-split` (#486), `hold`) keep their claim (nothing else starts them) but use no slot (#423). When the current milestone has nothing startable, the next milestone's issues are used (milestone-less infra doesn't count toward that); that look-ahead may fill at most `cap − 1` slots (counting look-ahead issues already running, and at least 1 so a cap of 1 isn't starved), so a later milestone never blocks the current one. A resume (#319) or dead-session retry fires before the cap is checked and may go over it; once `needs-info` is off it counts as running, so new starts wait for a free slot.
- **Claim, then fire:** assign `itay28`, add `auto-agent`, then fire the implement scheduled task (XS/S → `ROUTINE_SONNET_*`, M/L → `ROUTINE_OPUS_*`) with the issue number and base branch. If the fire fails, the claim is undone. A temporary refusal (HTTP 429, a 5xx or no answer: usage or rate limit) is quiet: the run stays green, auto-start stops for this run, and a later run tries again. Any other refusal (a bad token, a deleted routine) also adds `needs-you` and a comment to the issue, which pushes to the maintainer, and the run goes red; the issue isn't started again until `needs-you` is removed (#200). The task follows `docs/agents/prompts/implement.md`.
- **Dead sessions are fired again (#201).** After each fire auto-start posts `<!-- auto-start:fired -->` on the issue (with the session link and a hidden `<!-- auto-start:fire-meta model=… base=… -->` line); the implement agent posts `<!-- auto-start:done -->` when it ends, by marking its PR ready or by asking a `needs-info` question. An `auto-agent` issue whose latest fired marker has no done marker after it, and with no activity for 1 h (a maintainer-identity comment on the issue, or a commit or comment on its draft PR), is dead: the same model is fired again on the same base, with `Branch:` and `PR: #n` added to the payload when they exist, and the agent continues from the issue's comments. The claim and the slot stay. **One retry, then give up (#303):** a session gets two fires since the latest done marker. When the retry dies too, auto-start posts `<!-- auto-start:gave-up -->` and labels the issue `needs-split`, which starts the **split agent** (`.github/workflows/split-issue.yml`, Opus, `docs/agents/prompts/split.md`): it splits the issue into 2–4 smaller `split-part` issues under the same epic, chained by "blocked by", hands the dead session's draft PR to the first part, and closes the original. When the work can't be split, it adds `needs-you` instead. **A failed split is retried (#486).** While it waits for the split agent, a `needs-split` issue is parked and uses no slot. Each *Split issue* run is named `Split issue #<n>`, so Board sync (`scripts/split-retry.ts`) can tell which issue it was for. When no run since the label went on succeeded or is still going, and the last attempt (the label or the latest run) is more than 1 h old, Board sync dispatches *Split issue* again, at most 3 per run, like the sizing backfill. A dispatch refused for now (a rate limit or server error) is quietly tried next run. After 2 failed runs, Board sync comments on the issue with links to them and swaps `needs-split` for `needs-you` (which pushes). A `split-part` whose retry dies too goes straight to `needs-you`, never split again. A setup error on the re-fire hands off with `needs-you`, as above. Never retried: `needs-info`, `needs-you`, `hold`, or a ready PR (the steward's). Board sync's cron fires three times an hour (see **Missed schedules**), so a dead session waits about 1–2 h. **Answered questions resume (#319).** An agent that stops on a question keeps its claim, so neither a start nor a retry would pick it up again. Once `needs-info` is off and a maintainer comment (one by the owner or a collaborator, with no hidden `<!--` marker) follows the done marker, auto-start fires the same model on the same base at once, with `Resume:` in the payload; from that fire on, the usual dead-session rules apply. Removing `needs-info` runs Board sync, so answer first, then take the label off. **Only the maintainer's comments count (#602).** The repo is public, so anyone can comment. Auto-start and the agents post as the owner, so every marker and answer above is read only from comments whose author GitHub calls owner, member or collaborator (`authorAssociation`, `isMaintainerRole` in `scripts/comment-window.ts`); everyone else's are ignored. The role is used, not the login, because a login can change. Adding a collaborator lets them start agents too. When they take up the latest 100 comments, Board sync reads older ones (`scripts/comment-window.ts`), and leaves an issue alone when it still can't find its state.
- **No Size, or game work with no milestone:** the **sizing agent** usually handles it first: `.github/workflows/size-issue.yml` runs when an issue is labelled `ready-for-agent`, when *Board sync* dispatches it (the backfill above), or on demand (Actions → *Size issue*). If the issue has no Size on the board and no `size:*` label, or is game work with no milestone, it runs Claude on Sonnet with `docs/agents/prompts/size.md`. The agent adds one `size:*` and one `priority:*` label when the issue needs a Size. When it needs a milestone, the agent picks one from `docs/PLAN.md` and the milestone descriptions, or adds `needs-info` with a question when it can't tell. It never moves an existing milestone, and never gives an infra issue one. It explains what it set in a one-line comment, then dispatches *Board sync*, which copies them and can start the issue in the same run. It uses `CLAUDE_CODE_OAUTH_TOKEN` and `PROJECT_TOKEN` (to read the board). Otherwise auto-start posts one comment asking for a Size; it starts once a `size:*` label (or Size) is set. XL never starts: auto-start hands it to the split agent (#560).
- **Pipeline idle (#226):** a run that plans no start, split (#560) or retry while no `auto-agent` issue is *In progress* means the pipeline is **starved**. Board sync then opens one issue, *Pipeline is idle* (`needs-you` + `area:infra`, under the Infra epic, `<!-- pipeline-starved -->` in the body; logic and tests in `scripts/pipeline-idle.ts`), listing what would unblock it: **waiting on you** (`needs-you`/`needs-info` issues and PRs, `needs-split` issues the split agent hasn't split (#486), `ready-for-human` in the current milestone), **needs triage** (`needs-triage` counts in the current and next milestone), **not startable** (`ready-for-agent` issues there, or with no milestone, that have no Size, are XL, are game work with no milestone, are **frozen** by the feature freeze, or are blocked: each blocker with its PR or "no PR", and whether `AUTO_STACK` being off kept it from stacking), and **nothing left** (neither milestone has an open `ready-for-agent` issue). While it's open, later starved runs update the list without a push; when the set of reasons changes, it also comments and re-adds `needs-you`, which pushes again. The first run that starts an agent comments, removes `needs-you` and closes it. Board sync writes with `PROJECT_TOKEN`, so its labels start *Notify* on their own.
- **No stacking (#537).** Work starts from `main`, never from another open PR's branch: an issue with an open blocker waits until the blocker's PR merges, so a merge never forces rebases down a chain. The `AUTO_STACK` repo variable (`stack` in `planStarts`) is the only way to turn stacking on and stays unset. Parallelism comes from splitting: the **data / contract part goes first** as its own small issue (it merges quickly), then the parts that use it start from `main` in parallel. Parts that edit the same file are chained with native "blocked by" links, or split by file instead. Existing stacked PRs are rebased onto `main` once their parent merges (the steward does this); no new ones.
- **Off switch:** set `AUTO_SPAWN` to anything but `on`, or add `hold` to one issue. `--dry-run` logs what it would start.
- **Setup errors:** with `AUTO_SPAWN` on and a `ROUTINE_*` secret missing, the board still syncs but auto-start is skipped and the run goes red.

**Auto-start setup** (maintainer, once, in the browser). The two scheduled tasks `implement-sonnet` (model Sonnet) and `implement-opus` (model Opus) already exist at [claude.ai/code/routines](https://claude.ai/code/routines), disabled. Their prompt is: *Read `docs/agents/prompts/implement.md` in the itay28/Military-TD repository and follow it. The issue number and base branch to use are in the `<routine-fire-payload>` block of this message; act on them.* For each one:
1. **Edit**: under Repository, add `itay28/Military-TD`; keep your usual cloud environment; add the GitHub connector if your account has one. Don't skip this: a routine made through the API or by an agent starts with no repository, and only the browser can add one. Without it, the fire succeeds and the Action stays green, but the session can't clone or call GitHub (403) and exits after a push notification; the doctor's *no GitHub access* line names it.
2. **Trigger → + → API**: copy the **Fire URL**, click **Generate token**, and copy the token (shown once).
3. In GitHub → Settings → Secrets and variables → Actions → **Secrets**, add `ROUTINE_SONNET_URL` / `ROUTINE_SONNET_TOKEN` (or `ROUTINE_OPUS_…`) with those two values. The token can only start that one task: it has no GitHub or account access. Claims and comments use the existing `PROJECT_TOKEN`.
4. Turn the task on.

Then set the variable `AUTO_SPAWN` = `on` (leave `AUTO_STACK` unset, see below; `FEATURE_FREEZE` = `true` for the feature freeze, and `AUTO_MAX_AGENTS` to cap how many agents work at once; 5 when unset), and check with Actions → *Board sync* → Run workflow; the log's auto-start lines say what started. Each start opens a session in the task's **History**.

**PR steward** (`.github/workflows/pr-steward.yml` → `scripts/pr-steward.ts`, ADR-0008): gets each PR to merged. It runs after CI and the CI review finish, on every PR comment and review from the owner or a collaborator (others don't start it, #221; the same goes for `@claude` in `claude.yml`), on each push to `main`, when a PR turns draft or ready or closes, when an issue is labelled, unlabelled, milestoned, demilestoned or closed, on the maintainer's comment on a `needs-info` issue (#419), every hour and on demand, and looks at every open PR:

| The PR | Steward does |
| --- | --- |
| from a fork, labelled `hold`, a draft that isn't stranded (below), or `needs-you`/`needs-approval` with no maintainer comment since the hand-off | nothing |
| mergeability still computing (under 1 h since the latest commit or comment), a round in flight (no done marker yet, under 1 h old), checks running (CI, CI review), or an *Update snapshots* run for the PR going (#471: found by its `run-name`, `Update snapshots #<pr>`, in one runs request per sweep; held up to 30 min, then the normal decision; a conflict isn't held) | waits |
| a conflict (before the round below, or before handing off a conflict a round left) where every conflicting file has a mechanical rule (#474) | merges the base in itself, without an agent, with `scripts/auto-resolve.ts`: a normal merge commit in a temporary worktree, pushed with `PROJECT_TOKEN` (so CI runs), with a `<!-- pr-steward:auto-resolved -->` comment that lists the files. Nothing is fired and no round is counted. The rules: **`assets/manifest.json`** is a 3-way merge of `packs` keyed by `id`, **`GLOSSARY.md`** a 3-way merge of the table rows keyed by the bold term (both sides' additions kept; the same id or term changed both ways aborts), **`CREDITS.md`** is regenerated from the merged manifest, and **screenshot baselines** (`tests/e2e/*.spec.ts-snapshots/*.png`) take the base's version, after which it adds `update-snapshots` to remake them. Any other file, aria snapshots (`*.aria.yml`, which need a browser) included, a clash or a branch that moved meanwhile aborts with nothing pushed, and the steward goes on as below |
| a conflict, a failing check, a CI review with findings or a maintainer comment newer than the last done marker, or unresolved review threads (a review that ends with `<!-- code-review:clean -->` has nothing to answer and starts no round, #303) | fires a **round** of the `pr-steward` task, which fixes what it can and ends with a `<!-- pr-steward:done -->` comment |
| mergeability reported `UNKNOWN` by the list query (GitHub computes it lazily) | fetches the PR over REST (`GET pulls/{n}`, which starts the computation; re-read up to 3 times, 3 s apart) and acts on the real answer: `dirty` is a conflict, `behind` is behind (#547). Only `UNKNOWN` PRs get the extra request |
| mergeability **still `UNKNOWN` after that fetch and 1 h** (#487) and the PR is behind | merges the base in (like for a PR that is only behind) and posts `<!-- pr-steward:unknown-update -->`, so GitHub computes it again and CI runs on the merged code |
| mergeability still `UNKNOWN` 1 h after that, or the PR isn't behind | hands off: `needs-you` + a comment |
| the same, after 2 rounds since the latest maintainer comment, or a conflict a round couldn't resolve | hands off: `needs-you` label + a summary comment |
| a **stranded draft** (#326): a failing check and no commit or comment for 1 h | fires a `ci` round like for a ready PR (only `ci`: a draft never gets review, conflict or merge handling), then **marks it ready** once the round has ended with every check green and no conflict. Active drafts, and drafts that are green or have checks running, are left alone |
| the steward's trigger refuses the fire with a setup error (any 4xx but 429: bad token, deleted routine) | hands off the same way, naming the HTTP status and the secrets to check; the run goes red |
| behind or conflicting while another PR is at the front of the **merge queue** (below) | waits (`waiting: queue`): no base merge, no round, no merge. A conflict with main or with a PR ahead holds its rounds and its merge; only being behind holds only the base merge |
| only behind its base, at the front of the merge queue (or outside it) | merges the base in itself (no agent, not a round) |
| a round's done comment carries `<!-- pr-steward:update-snapshots -->` (only stale screenshot baselines are red, change intended and explained, #472) | starts *Update snapshots* itself: a comment with `<!-- pr-steward:update-snapshots-started -->`, then the `update-snapshots` label with `PROJECT_TOKEN` (any stale label removed first). One request starts one run; the round makes no label or dispatch call of its own, as those are often denied in its session |
| no CI review comment yet | adds `review-again` itself, once per head commit, with a comment saying so (#209): a PR marked ready while it had a conflict never started the review, as GitHub runs no PR workflow on a conflicted PR. Then waits (add `review-again` to ask again) |
| closes an issue that is still blocked by open issues, or labelled `needs-info` | waits |
| closes an issue in a later milestone than the current one (auto-start's look-ahead) | merges like any other PR (#536): milestones decide what a release contains, not when code lands on `main`. Content the player would see before its milestone ships stays out of play (`NOT_IN_PLAY` or a similar switch) until its rollout issue |
| green, review answered, threads resolved, targets `main`, but it changes a **critical path** (#206) and no maintainer `/approve` came after the latest commit that isn't a merge (a round that only merges the base in, like a conflict round, keeps an approval: #556) | hands off for approval: `needs-approval` + a comment listing the paths. Comment `/approve` to merge it, or comment what to change (that fires a round, and it asks again after). Critical paths (`CRITICAL_PATHS` in `scripts/pr-steward.ts`): the pipeline and the checks that gate merging (`.github/`, `.claude/`, `.husky/`, `CLAUDE.md`, `docs/agents/`, `scripts/` except `scenario.ts` and `itch-build.ts`, the lint/TS/Vite/Playwright configs), the release-please config and manifest, `docs/adr/`, `package.json` and its lockfile, `assets/manifest.json` and `LICENSE`; a file renamed away from a critical path (old paths come from the REST file list; a rename whose old path can't be read counts too) and a PR with more than 100 files count too |
| any PR that would merge (the release and milestone report PRs too) while `ci` or `e2e` failed on `main`'s head commit (#220) | waits (`main CI is failing (#n)`), unless it closes the open *Failure report* issue for CI: that PR is the fix and merges. Rounds and base merges still run. Pair it with branch protection's *Require branches to be up to date before merging* on `main`, so every merge was tested against the current `main` |
| green, review answered, threads resolved, targets `main` | squash-merges it with the PR title (+ ` (#n)`) and body; if GitHub refuses with HTTP 405 for merge conflicts (another PR merged first), posts a `pr-steward:merge-conflict` marker and leaves it for the next run's conflict round or base merge (#556); the 3rd such refusal since the last maintainer comment (a conflict round or base merge doesn't reset the count) hands off; any other refusal hands off |
| release-please's release PR | no rounds and no review needed. It merges only when its version is the current milestone's (`v0.2.0 — …` → `release 0.2.0`), once its checks are green; merging publishes the release, and the release push tells you. A patch release (`release 0.1.2`) waits for you to merge it by hand (#187). Its checks only run with the `RELEASE_PLEASE_TOKEN` secret (`docs/agents/releasing.md`); without it, it waits for you |
| the milestone report PR (`chore/release-0.N.0`) | no rounds and no review needed: merges once `0.N.0` is the current milestone's version, the milestone is done (only its release issue is open), the body ends with `Release-As: 0.N.0` and its checks are green. The squash commit message is the PR body, so the footer stays last. Add `hold` to read the audit and write Notes first |

- **Merge queue (#473).** Each merge to `main` breaks the other open PRs again, so a round spent on a PR that `main` then moves under is thrown away. The steward ranks the PRs that can merge into `main` (not a draft, fork, `hold`, hand-off, stacked, release or report PR, and no issue it closes is blocked or `needs-info`; a later milestone doesn't count): green first (checks passed, CI review answered, threads resolved; a conflict doesn't count), then Priority (a `priority:*` label on the PR or the board Priority of an issue it closes, P0 first), then the oldest PR. The order is total, so it's stable between sweeps. Then:
  - **Conflict map.** The steward job checks out full history and fetches `main` plus every queued PR's head once per sweep (`pull/<n>/head`). Then `git merge-tree --write-tree` runs for each PR against `main` and for each pair of PRs. GitHub's own `CONFLICTING` counts too. A pair git can't read counts as no conflict, with a warning.
  - **Only the front PR gets base merges** and the rounds `main` moving causes. A PR behind it that conflicts with `main` or with any PR ahead waits as `queued`: no round, hand-off or merge. An only-behind PR waits for the front too, because `main`'s branch protection requires branches to be up to date (`strict`). So the front PR is updated and then merged as soon as its checks pass, which leaves no window for a new conflict. A PR that overlaps nothing ahead keeps the normal rules, so unrelated PRs still get rounds and merge in parallel.
  - **Free rounds at the front.** A front-PR round fired only for a conflict and/or failing checks doesn't count toward the 2 when checks fail on a head that merged `main` in. Its meta line carries `free=1`. One free round per base: once a free round has finished on the same `main` head, the next one counts. Failures in the PR's own code count as before. Semantic breaks that `git merge-tree` can't see (a list that must name every enemy kind) show up as red CI once the front PR is updated, and get this free round.
  - Every run logs the queue order and the conflict map (`Merge queue: #a → #b`, `Conflict map: #b ↔ main, #a ↔ #c`), `--dry-run` included.
- Stacked PRs are stewarded but merged only once GitHub retargets them to `main` (after their parent merges).
- **Out of tokens is never a failure (#200).** A round whose session ends without its done marker (most likely the usage limit) is retried once it's 1 h old, as the same round number. Only the first dead round since the latest maintainer comment is free; every later one counts toward the 2, so a PR whose rounds keep dying is handed off (#303). The conflict hand-off doesn't look at dead rounds. A fire refused for now (HTTP 429, a 5xx or no answer) posts nothing and counts nothing: the next run (at least every 20 min when GitHub delivers the cron) fires it again, and the run stays green. A session with no GitHub access isn't counted either, but it pushes to the maintainer itself (prompt step 0) each time it's retried.
- A round fired only for a conflict doesn't count toward the 2: conflicts come from the base moving (a PR below it merged), not from a failed attempt. If a round fired for a conflict (alone or together with other reasons) ends with the conflict still there on the same base, the agent couldn't resolve it, so the PR is handed off at once (`needs-you`). The round marker carries a hidden `<!-- pr-steward:round-meta reasons=… base=<sha> -->` line for this.
- Each check counts by its latest run: a cancelled run is ignored once another run of the same check finished (a re-run, or a CI run cancelled by a newer push). A check whose only run was cancelled counts as failing.
- Checks that don't test the code are ignored: `board-sync`, `release-issue`, and `claude-review` (the review counts by its comment).
- **Whose comments count (#602).** The repo is public, so the steward drops every comment that isn't by the maintainer (owner, member or collaborator, the same `isMaintainerRole`) or the pipeline's bots (`claude[bot]` for the CI review, `github-actions[bot]`) before it decides anything, markers included (`isTrusted`). A review thread counts only when one of them opened it. An open thread by someone else starts no round; if branch protection then refuses the merge, the PR is handed to the maintainer.
- State lives in comments on the PR: `<!-- pr-steward:round -->` (round fired, with the session link), `<!-- pr-steward:done -->` (round finished), `<!-- pr-steward:stuck -->` (handed off), `<!-- pr-steward:review-requested sha=… -->` (CI review requested for that commit). A **maintainer comment** is one by the owner or a collaborator without a marker and without the *Generated by Claude Code* footer. Agents post as the maintainer's identity, so they must sign with the footer. A maintainer comment gives the PR 2 fresh rounds and takes a handed-off PR back; one that starts with `/approve` fires no round, it only approves a PR that changes a critical path. Agents never post `/approve`.
- **Switches** (repo variables, off unless `on`): `AUTO_STEWARD` fires rounds, updates branches and hands off; `AUTO_MERGE` merges. Off, each run only logs what it would do. `hold` keeps one PR out.
- The implement agent stops once its PR is ready; the CI review is the steward's first round.
- **Status labels (#419):** every run gives each open PR exactly one status label for the decision it made, and removes any other, so the PR list shows why each one waits. Drafts, forks and `hold` PRs get none. It runs with the switches off too (labelling is reporting, not acting), only writes when a label changes (a run with no changes makes no label calls; see the `GitHub API:` line), and creates any missing label with its colour (one request each, once). `needs-you` and `needs-approval` stay as they are; the status label mirrors them. Logic: `statusLabel` in `scripts/pr-steward.ts`. Bookmark: `is:pr is:open label:"waiting: you"`.

  | Label | Means |
  | --- | --- |
  | `waiting: you` (red) | handed off (`needs-you`, `needs-approval`), its issue is `needs-info`, or a release PR to merge by hand (or a report PR missing its `Release-As` footer, or for another milestone's version) |
  | `waiting: main CI` (orange) | would merge, but CI on `main` is failing |
  | `waiting: agent` (yellow) | a round fired or in flight, checks or the CI review running or requested, a base merge, mergeability computing |
  | `waiting: parent PR` (grey) | stacked on a branch other than `main` |
  | `waiting: blocker` (grey) | its issue is still blocked by open issues (a report PR: its milestone isn't done) |
  | `waiting: queue` (grey) | behind or conflicting while another PR is at the front of the merge queue |
  | `ready to merge` (green) | green and answered: merges now, or waits for `AUTO_MERGE` |

  `waiting: milestone` is retired (#536): no PR waits for its milestone, and the steward removes the label from any PR that still has it.

  Labels follow within one run: the `pull_request` (`converted_to_draft`, `ready_for_review`, `closed`) and `issues` (`labeled`, `unlabeled`, `milestoned`, `demilestoned`, `closed`) triggers, plus maintainer comments on `needs-info` issues, cover a draft toggle, an answered question, a milestone or label change and a blocker closed by hand. It doesn't run on `pull_request: labeled`, since its own label writes would wake it again.
- Check by hand: `PROJECT_TOKEN=… node scripts/pr-steward.ts --dry-run` (it logs label changes too, and writes none).

**PR steward setup** (maintainer, once). The scheduled task `pr-steward` (model Sonnet) exists at [claude.ai/code/routines](https://claude.ai/code/routines), disabled, with the prompt *Read `docs/agents/prompts/pr-steward.md` in the itay28/Military-TD repository and follow it. The PR number and reasons are in the `<routine-fire-payload>` block of this message; act on them.* As for the implement tasks: add the repository (and the GitHub connector), add an **API** trigger, and save its Fire URL and token as the secrets `ROUTINE_STEWARD_URL` and `ROUTINE_STEWARD_TOKEN`. Turn the task on, then set `AUTO_STEWARD` = `on`, and `AUTO_MERGE` = `on` when you want merging. `main`'s branch protection must not require an approving review, or every merge is refused and handed off.

So agents move cards by hand only:
- **Release issues**: only if a run warned or failed. Every move is a GitHub Action (see **Milestone release** in `docs/agents/releasing.md`).
- To fix a card when a *Board sync* run failed; or re-run it.

**Release issues** (label `release`) are the exception to the Status definitions above. Each one stands in for its milestone (milestones can't be cards) and moves with the milestone, not with assignees or closing PRs; see **Milestone release** in `docs/agents/releasing.md`. They have Area `infra` and no Priority or Size (they're trackers, not work), and no `ready-for-agent`, so they never go to *Ready*. The **Releases** view (filter `label:release`) shows them with their Status and Milestone. The other views include them.

**Token:** the repo's `gh` login is a fine-grained token scoped to this repo, and fine-grained tokens can't edit user-owned Projects. Board edits need a classic token with `project` and `repo` scopes, passed only for that call via `GH_TOKEN`. Never print or commit it. If you don't have one, ask the human; don't skip the board update silently. Agents don't need it any more: *Board sync* moves Status and copies Area, Priority and Size from labels, so agents set labels instead (**Other fields** above). The commands below are for fixing the board by hand. Where each environment gets it: `docs/agents/tooling.md` → **Environments**.

```sh
# with GH_TOKEN set to the classic token
gh project field-list 4 --owner itay28 --format json            # field and option ids
gh project item-add 4 --owner itay28 --url <issue-url> --format json   # returns the item id; safe to repeat
gh project item-edit --project-id <project-id> --id <item-id> \
  --field-id <status-field-id> --single-select-option-id <option-id>
```

`gh project view 4 --owner itay28 --format json` gives the project id.

## Hand-off

The maintainer isn't watching the board. They get an [ntfy](https://ntfy.sh) phone push when they're needed, and the **Needs you** board view (filter `label:needs-you,needs-approval,needs-info`) lists what's waiting on them.

| Push | When | Clicks through to |
| --- | --- | --- |
| *Military-TD vX.Y.Z released*, with the changelog link | release-please publishes a release (`notify` job in `release-please.yml`) | the GitHub Release |
| *PR #n needs your approval*, with the paths | a PR that changes a critical path is otherwise ready to merge and gets `needs-approval` (#206, #417); comment `/approve` | the PR |
| *PR #n is stuck*, with the steward's summary | a PR gets `needs-you`: the PR steward gave up after 2 rounds, or its trigger has a setup error | the PR |
| *Issue #n needs you*, with auto-start's summary | an issue gets `needs-you`: auto-start's trigger has a setup error (#200) | the issue |
| *Question on #n*, with the issue title | an issue gets `needs-info`: an agent asked a question (`docs/agents/prompts/implement.md`) | the issue |
| *Issue #n needs you*, with the idle summary | Board sync finds the pipeline starved: nothing to start and no agent working (#226); again when the reasons change | the *Pipeline is idle* issue |
| *<workflow> failing: issue #n* | CI on `main`, Release or Deploy fails and `failure-report.yml` opens its issue (#207) | the issue |

- **Labels:** `needs-you` goes on a stuck PR or an issue auto-start couldn't start, `needs-approval` on a PR waiting for `/approve`, `needs-info` on an issue with an open question. Removing the label takes the item out of the view; closing the PR or issue removes `needs-you` and `needs-approval` (*Board sync*'s `clear-hand-off` job, #417). `hold` on the item means no push. For PRs, the `waiting: you` status label (**PR steward** → **Status labels**) shows the same thing in the PR list, and also catches a PR held by a `needs-info` issue or a release PR to merge by hand.
- **Restart a handed-off issue (#539):** reply on an `auto-agent` issue labelled `needs-you` with `/retry` (also plain `retry` or `try again`; the whole comment, any case) to try again, `/retry opus` to try again on the bigger model, or `/split` to have the split agent split it. Like `/approve` on a PR, only a comment by the maintainer counts: no hidden marker and no *Generated by Claude Code* footer, after the latest hand-off comment. Board sync's next run removes `needs-you` and posts a `<!-- auto-start:reset -->` comment; `planRetries` treats it like a new fire (fires at once, the give-up marker and earlier fires no longer count). `/split` posts the give-up marker and adds `needs-split`. Hand-off comments end with the commands. Logic in `scripts/auto-start.ts` (`planRestarts`, `applyRestart`).
- **Steward summary:** the PR steward posts its summary as a PR comment that starts with `<!-- pr-steward:stuck -->`, then adds `needs-you` (`needs-approval` for an approval request); auto-start does the same on an issue with `<!-- auto-start:stuck -->`. The push carries the latest such comment, or the title when there's none.
- **Failure reports:** `.github/workflows/failure-report.yml` (logic and tests in `scripts/failure-report.ts`) runs when `CI` (on `main`), `Release` or `Deploy` completes. Its job is skipped for CI and Release runs off `main`, so PR CI costs no Actions minutes (#217). A failure opens `fix: <workflow> failing on main` (`… failing for <tag>` for Deploy) labelled `bug`, `needs-triage`, `area:infra`, a sub-issue of the open Infra epic (`scripts/epic.ts` finds it; none or a full one logs a warning and leaves it without a parent) in the current milestone, and pushes. It is `needs-triage`, not `ready-for-agent`, so a human or `/triage` decides first. The body carries `<!-- failure-report:<workflow> -->`: while that issue is open, later failures add a comment instead, and a green run comments that it's green again (the fixing PR closes the issue). `Deploy` is also called by the release workflow, and a called workflow raises no `workflow_run` of its own: a failed deploy after a release shows up as a `Release` failure; only a manual Deploy dispatch takes the `Deploy` path.
- **How:** `.github/workflows/notify.yml` runs on those labels; logic and tests in `scripts/notify.ts`. Labels added with `GITHUB_TOKEN` don't start workflows, so an Action that labels that way runs `node scripts/notify.ts pr <n>` (or `issue <n>`) itself. A missing `NTFY_TOPIC` secret or an ntfy error fails the run.

**Hand-off setup** (maintainer, once):
1. Pick a long random topic name (it's the only secret: anyone who knows it can read and send), e.g. `openssl rand -hex 16` → `mtd-<hex>`.
2. GitHub → Settings → Secrets and variables → Actions → **Secrets**: add `NTFY_TOPIC` with that name.
3. Install the ntfy app (Android or iOS), tap **+**, and subscribe to that topic on `ntfy.sh`.
4. Project board → **New view** (table) named **Needs you**, filter `label:needs-you,needs-approval,needs-info`.
5. Check: Actions → *Notify* runs when you add `needs-info` to a test issue; the phone shows *Question on #n*.

## Wayfinding operations

Used by `/wayfinder`. The **map** is a single issue with **child** issues as tickets.

- **Map**: a single issue labelled `wayfinder:map`, holding the Notes / Decisions-so-far / Fog body. `gh issue create --label wayfinder:map`.
- **Child ticket**: an issue linked to the map as a GitHub sub-issue (see **Make an issue a sub-issue of a parent**). Where sub-issues aren't enabled, add the child to a task list in the map body and put `Part of #<map>` at the top of the child body. Labels: `wayfinder:<type>` (`research`/`prototype`/`grilling`/`task`). Once claimed, the ticket is assigned to the driving dev.
- **Blocking**: GitHub's **native issue dependencies**, the canonical, UI-visible representation. Add an edge with `gh api --method POST repos/<owner>/<repo>/issues/<child>/dependencies/blocked_by -F issue_id=<blocker-db-id>`, where `<blocker-db-id>` is the blocker's numeric **database id** (`gh api repos/<owner>/<repo>/issues/<n> --jq .id`, _not_ the `#number` or `node_id`). GitHub reports `issue_dependencies_summary.blocked_by` (open blockers only, the live gate). Where dependencies aren't available, fall back to a `Blocked by: #<n>, #<n>` line at the top of the child body. A ticket is unblocked when every blocker is closed.
- **Frontier query**: list the map's open children (`gh issue list --state open`, scoped to the map's sub-issues / task list), drop any with an open blocker (`issue_dependencies_summary.blocked_by > 0`, or an open issue in the `Blocked by` line) or an assignee; first in map order wins.
- **Claim**: `gh issue edit <n> --add-assignee @me`, the session's first write.
- **Resolve**: `gh issue comment <n> --body "<answer>"`, then `gh issue close <n>`, then append a context pointer (gist + link) to the map's Decisions-so-far.

## Epic rollover

An epic holds at most 100 sub-issues. When one reaches 100, open `Epic: <name> (n+1)` labelled `epic` plus its area label, move the old epic's open sub-issues there (`POST /issues/<new>/sub_issues` with `replace_parent=true`), comment on the old epic, and close it as completed. Scripts find the current epic by name and the `epic` label (`scripts/epic.ts` → `currentEpic`), so none hardcodes an epic number; the new title must start with the area's epic name (`Epic: Infra & testing (2)`).
