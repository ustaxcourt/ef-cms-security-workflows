# PR Workflow Profiling

## 1. DAWSON setup step

**Question:** Where do the ~122s of "Setup and Start DAWSON" go?
**Source:** `e2e_cypress (20, 0)`, staging run 47410720314, 2026-12-04. One shard.

| Sub-step | Time |
|---|---|
| `setup-opensearch` (download 3s, extract 6s, start 23s) | 38.7s |
| Prepare Postgres (migrate, contract, seed) | 22.1s |
| Wait for API at `:4000/api/swagger` | 60.6s |
| **Total** | **~121s** |

Nearby: checkout 49.5s, cache restore 15.8s, Postgres service 24s.

**Result:** The wait is app boot, not setup. The API boots through `run-local.sh` → `init-local.sh`, which does far more than start a server.

## 2. Does Postgres prep depend on OpenSearch?

**Question:** Can migrations overlap with OpenSearch startup?
**Source:** Code reading.

- `migration:postgres` and `:contract`: no OpenSearch dependency.
- `seed:postgres`: indexes into OpenSearch. Failures are caught and logged, never thrown.
- OpenSearch indices are created later, by `seed:opensearch` in `init-local.sh`.

**Result:** Overlap is safe for migrations only. The seed in the setup action runs before the indices exist.

## 3. Is Postgres prep run twice?

**Question:** Do the setup action and the app boot both migrate and seed?
**Source:** `client-integration` run 50225028242, 2026-12-18, branch `10574-fine-tuning`. Job log from shard 4; DAWSON log from shard 0.

| Where | Evidence |
|---|---|
| Setup action, `Prepare Postgres` | Job log: migrate 6.3s, contract 5.7s, seed 10.6s. **22.8s.** |
| App boot, `init-local.sh` | DAWSON log: "Running migrations and seeding Postgres", then "Database data seeded successfully!" |

**Result:** **Confirmed.** Same three commands, run twice per shard. The second run follows index creation. The setup action's run is redundant, at ~23s per shard (~14 runner-min per PR across 37 app shards).

**Tested:** step deleted in fork PR 1 (`a67e4281cd`). All app suites passed, and the client-integration shard 0 DAWSON log shows one seed, which succeeded.

| `Setup and Start DAWSON` | `ef-cms` (3 successful PR runs per suite) | Fork PR 1 (1 run) |
|---|---|---|
| Median, all app shards | 110s (n=114) | 92s (n=38) |
| Mean | 112s | 93s |
| API wait, mean (client-integration, run 50225028242 vs 50329690152) | 60s | 61s |

**Result:** ~18s saved per shard, ~11 runner-min per PR. The saving did not move into the API wait. Total job times are not comparable: the fork had no timing history to balance shards.

## 4. Where does the API wait go?

**Question:** How long does each `init-local.sh` stage take in CI?
**Source:** `client-integration` run 50225028242, all 6 shards. Job-log step times, matched to clock times inside the DAWSON logs (portal Postgres start, Cognito start). DAWSON logs have no per-line timestamps, so stages between those anchors are estimates.

| Measured, per shard | Range (s) |
|---|---|
| `setup-opensearch` | 30–45 |
| Setup action, `Prepare Postgres` | 15–23 |
| API wait (`start:all:ci` to API up) | 50–67 |
| API wait: start → portal Postgres ready | 13–20 |
| API wait: portal Postgres ready → Cognito up | 30–43 |
| API wait: Cognito up → API up | 7–10 |

| Estimated stage | About (s) | Basis |
|---|---|---|
| Payment portal (image pull, its Postgres, migrations, server) | 20 | 10–13 polls, 2s apart |
| S3 (includes 4s of fixed `sleep`) | 6 | poll count (shard 0) |
| Cognito (includes 2s fixed `sleep`) | 4–5 | poll count (shard 0) |
| OpenSearch indices + Postgres prep, together | not separable | remainder |
| `build:assets` and npm startup | a few | remainder (shard 0) |

**Result:** The payment portal (~20s) was the largest single stage in this estimate; exact timings further down show OpenSearch setup and the Postgres seed are larger. `run-local.sh` already honors `SKIP_PAYMENT_PORTAL=true`.

Specs that drive a payment are under `filingFee/` and `paymentStatus/` in `cypress/local-only/tests/` (`e2e-cypress`, `e2e-cypress-accessibility`) and `cypress/deployed-and-local/integration/` (`e2e-cypress-smoketests-local`). A search of the public Cypress specs and Cerebral integration tests found none. So skipping the portal in `client-integration` (6), `client-integration-public` (2) and `e2e-cypress-public` (1) is a candidate: ~20s × 9 shards, ~3 runner-min per PR.

Tested below.

**Tested in CI** (`f93137892d`): all checks passed; the one DAWSON log checked (client-integration shard 0) shows no portal start or `localhost:8080` calls.

| Mean API wait | Before (`a61b4cc9cb`) | After | Change |
|---|---|---|---|
| `client-integration` (6) | 60s | 50s | -10s |
| `client-integration-public` (2) | 63s | 55s | -8s |
| `e2e-cypress-public` (1) | 65s | 55s | -10s |
| `e2e-cypress`, unchanged control (6 sampled) | 56s | 62s | +6s |

About 10s per shard, half the 20s estimate: ~1.5 runner-min per PR. One run each, and the control moved by 6s, so treat the size as rough.

**Stage timings, measured.** `client-integration` (6 shards) and `client-integration-public` (2 shards), run 52349065825 and 52349065614, commit `917b106726`. Temporary `[stage-timing]` lines in `init-local.sh` (since removed) printed the time before each stage. These suites skip the payment portal.

| Stage | Median (s) | Range |
|---|---|---|
| OpenSearch setup (`ankane/setup-opensearch`, blocks before DAWSON starts) | 27–37 | one `e2e-cypress` shard 27, one `client-integration` shard 37.5 |
| `build:assets` | 1 | 1–3 |
| Docker dependencies, waiting for OpenSearch and Postgres | 0 | 0–1 |
| `seed:opensearch` | 3 | 3–4 |
| S3 start and seed (includes 4s of fixed `sleep`) | 7 | 6–7 |
| **Postgres migrate and seed** | **23** | 19–30 |
| Cognito seed and start (includes 2s of fixed `sleep`) | 5 | 4–5 |
| `init-local.sh` in total | ~39 | 34–48 |
| API and client start after `init-local.sh` | ~7 | |
| **`Setup and Start DAWSON`** | **~85** | 70–92 |

**Result:** OpenSearch setup and the Postgres migrate and seed are about 70% of the setup. The stages run one after another.

Dependencies, from the code: `seed:postgres` syncs into OpenSearch, so it needs OpenSearch running and the indices from `seed:opensearch`. The migrations, the S3 seed and the Cognito seed do not depend on OpenSearch, Postgres or each other.

## 5. Are Docker images built twice?

**Question:** What does building the same images in `pdfs` and `security-containers` cost?
**Source:** Workflow code; `Verify PDFS` run 50329689765 (fork PR 1); four `ef-cms` `Security - Containers` PR runs; `staging` merge history since 2026-09-18.

- `pdfs` builds the base image and `efcms-local` on every PR. `security-containers` builds only the base image, and only when a Dockerfile or the scan tooling changes.
- Image paths changed in 15 of 62 merges into `staging`.
- Base build in `security-containers`: 81–100s.

**Result:** The duplicate is ~95s on about a quarter of PRs, or ~25 runner-seconds per PR on average. Passing a multi-GB image between workflows is unlikely to be faster than rebuilding it. **Not worth changing.**

**Found on the way, in `pdfs`** (one run, 942s job):

| Step | Time |
|---|---|
| Base image build | ~2 min |
| `efcms-local` build: copy 11s, `npm ci` 50s, image export 103s | ~3 min |
| Document generation tests | 614s |

`efcms-local` is used once, for one `docker run`. Running that in the base image with the checkout mounted (`npm ci`, then the tests) would avoid the copy and export: **~2 min per PR**.

Re-measured (jobs API): build step 335s on `ef-cms` (run 52315322371), 271s and 207s on the fork. The tests step varies from 463s to 727s between runs, as large as the saving, so one before-and-after pair would not settle it. Buildx layer caching of the base image (~1–1.5 min on a cache hit) is the alternative, about as good for more risk. The two builds cannot run at once, because `efcms-local` is built `FROM` the base image. A change was drafted (pass `build_local: 'false'` and `docker run` with the checkout mounted) but **not applied or run**.

## 6. Can checkout fetch less?
**We were checking out historical file contents in the template, and not using them. Dropping the content (but keeping the history) takes the checkout from 1.5 GB down to 222 MB.**

**Question:** Do the test-splitting scripts need git history, and what is the cheapest checkout that works?
**Source:** Code search; `git fetch` of `ef-cms` timed once each on a macOS laptop (not CI).

- The splitter scripts make no git calls. The timing download runs `git rev-list --max-count=501 HEAD`: it needs commit IDs, not file history. No other git use found in the test jobs.
- With `fetch_depth: 0`, checkout fetches every branch and tag with full history: 51s in CI (`client-integration` run 50225028242, shard 0).

| Fetch (laptop) | Time | `.git` size | 501 commits available |
|---|---|---|---|
| Full history, all branches and tags (today; fetch only) | 94s | 1.5 GB | yes |
| `--depth=501`, one branch | 89s | 1.3 GB | yes |
| `--filter=tree:0`, all branches and tags, plus checkout | 18s | 222 MB | yes |
| `--depth=1`, one branch | 9s | 179 MB | no |

**Result:** A depth limit of 501 barely helps. A partial clone (`filter: tree:0` on `actions/checkout`, keeping `fetch-depth: 0`) keeps all commits and was ~5x faster. Scaled to CI that suggests ~30-40s saved per shard, or 20+ runner-min per PR. (Estimate made before the CI test below.) Leave `security-sast` and `security-secrets` alone: history scanning would refetch files one by one.

**Tested in CI** (fork PR 1, `a61b4cc9cb`): all checks passed (78 passed, 5 skipped).

| 41 test shards | Before (`a67e4281cd`) | After (`a61b4cc9cb`) |
|---|---|---|
| `Checkout Current Branch`, median (range) | 39s (29–107) | 9s (7–16) |

| Whole-shard runner-minutes, one run each | Total |
|---|---|
| `ef-cms`, before either change | 567 |
| Fork, Postgres change only (no timing history) | 568 |
| Fork, both changes | 542 |

Checkout saves ~20 runner-min per PR by step time. Whole-shard totals fell ~25 min against `ef-cms`, less than the ~31 expected from both changes; test-time variation between runs is about that large, so the step timings are the better measure.

## 7. TypeScript workflows and small follow-up jobs

**Question:** What do these cost, and is any of it duplicated?
**Source:** Fork PR 1 run at `a61b4cc9cb`; workflow and script code.

| Jobs | Count | Total | Mostly |
|---|---|---|---|
| `ReduceTypeErrors` | 1 | 134s | two uncached `npm` installs, two `tsc` runs |
| `CheckAllFilesForTypeErrorCount` | 1 | 139s | same, plus a 35s full-history checkout |
| `persist-test-file-times` | 7 | 269s | checkout, `npm` install (~24s each) |
| `check-coverage` | 4 | 222s | checkout, `npm` install (~30s each) |

**Decision:** one job. `CheckAllFilesForTypeErrorCount` now also prints the totals and fails if `tsc` crashes; `ReduceTypeErrors` is removed. Both now compare with the PR's base branch only.

**TypeScript:** both jobs type-check the PR branch and the base. If no file gained errors (`CheckAllFiles...`), the total cannot have gone up (`ReduceTypeErrors`). For PRs into `staging` the second check adds nothing: **~134s per PR**.

- Keep `CheckAllFiles...`, but first copy over `validateTscResult` from the other script. Without it, a crashed `tsc` produces no errors and the check passes.
- `ReduceTypeErrors` always compares with `staging`, `CheckAllFiles...` with the PR's base. They differ for PRs into other branches.
- Neither script uses git history, so `fetch-depth: 0` can go: ~30s.
- Check branch protection for a required `ReduceTypeErrors` before removing it.

**Tested** (fork PR 1, run at `237bcd5f62`): `Typescript File Check` passed in 2.3 min, and `ReduceTypeErrors` no longer runs. Before: 2.9 + 1.9 min on `ef-cms`.

**Follow-up jobs:** earlier estimate ~8 runner-min per PR. Measured per job (fork run 50374113226 and siblings): 7 `persist-test-file-times` jobs 29–62s each (~270s in total) and 4 `check-coverage` jobs 46–54s (~200s in total), with 2–4s of real work each.

- `persist-test-file-times`: `dawson-node-bootstrap` restores a 903 MB cache (16–25s) for a script that only needs `ts-node`.
- `check-coverage`: it restores a cache with a `node_modules`-only path, but the cache that exists was saved with three paths. Cache versions depend on the paths, so every run misses and does a full `npm ci --ignore-scripts` (20–30s). This is inferred from the cache list and step times, not from a log line.

**Result:** realistic saving ~2–3.5 runner-min per PR, not ~8. Only a fix for the `check-coverage` cache (~0.5 runner-min) was drafted, and not applied.

## 8. Postgres service container health check

**Question:** Why does "Initialize containers" take ~23s?
**Source:** Fork run 50374113226 (before) and 52349065493 (after), 19 successful shards each.

The job log shows Postgres "ready to accept connections" about 1s after the container started, but the job saw "healthy" ~12s later. The service container used `--health-interval 10s`, so the first check ran 10s in.

**Changed** (`331e5cd6fc`, `template_app-parallel.yml` and `template_app.yml`): `--health-interval 2s`, `--health-retries 25` (the same ~50s allowance as before).

| "Initialize containers" | Before | After |
|---|---|---|
| Median | 23s (20–26) | 12s (8–15) |

**Result:** ~11s per job, ~7 runner-min per PR across ~38 jobs, and every job starts ~11s sooner. No shard failed the health check. `security-dast.yml` has the same setting and was not changed (not part of the `ef-cms` PR checks).

## 9. Whole-run totals

**Question:** What do all the changes add up to?
**Source:** four `ef-cms` PR runs Dec 16–18 (before) against fork run 50374113226 on `237bcd5f62` (after, security workflows left out). Runner-minutes are the sum of job durations; wall-clock is the first job start to the last job end.

| | Before (4 `ef-cms` runs) | After (1 fork run) |
|---|---|---|
| Runner-min | 641 (630–649) | ~567 |
| Wall-clock | 24.9 min (23.4–28.9) | ~22 min |

**Result:** ~74 runner-min saved by this comparison, against ~34 from adding up the individual changes (plus ~7 from the health check). Treat the real figure as 60–75: one fork run against four baseline runs, and test-time variation is large. Wall-clock is about the same, because the slowest `e2e-cypress` shard sets it and the savings are fixed costs on every shard (~30–60s).

**Risk seen:** one shard failed at checkout with `fatal: could not fetch ... from promisor remote` after a network error (run 50374113226, shard 15). A partial clone fetches missing objects while checking out, which may not be retried. One failure in about 80 checkouts is too few to size. If it recurs, use `fetch-depth: 1` or retry the step.

## 10. Shard balancing and shard count

**Question:** Is the splitter balanced, and is 20 the right number of `e2e-cypress` shards?
**Source:** Timing artifact from `f93137892d`; `ef-cms` runs 50565161459, 50451129896 and 50397994548; fork run 50374113226.

- `split-tests.helpers.ts` does longest-first bin packing by historical time per spec file. On real timings it gives 13.9–14.1 min per shard (ideal 14.0).
- Actual "Run tests" times were 12–18 min per shard. The gap is variation in how long specs take on the runner, not bad packing. The largest spec is 7.7–9.7 min.
- A new spec with no history is weighted by line count (~100–500) against history in milliseconds, so it counts as nearly free.
- Each shard writes timings only on success, and persist runs only if all shards pass, so one failed shard leaves no artifact for that commit.
- Fixed setup per shard is ~205s (`ef-cms`, before our changes).

Model (estimated, ±30%):

| `e2e-cypress` shards | 16 | 20 | 24 | 28 | 32 | 40 |
|---|---|---|---|---|---|---|
| Slowest job (min) | 26.4 | **22.7** | 20.4 | 18.7 | 17.7 | 16.2 |
| Runner-min | 373 | 388 | 403 | 418 | 433 | 463 |

**Result:** 20 is near the knee. 24 saves ~2.3 min for +4 concurrent jobs, and 28 saves ~4 min for +8. A shared spec queue (dynamic assignment) could cut ~3 min but needs an external coordinator. No other sharded workflow is on the critical path. A PR run already needs 41 test-shard jobs at once; the runner concurrency limit is not known. No change made.

## 11. Timing lookup API calls

**Question:** Can the ~500 artifact API calls per shard be avoided?
**Source:** `ef-cms` artifacts API; `download-historical-test-file-times.helpers.ts`.

The artifacts `?name=` filter only matches an exact name (`...-shard-0` returned 21 artifacts, the prefix returned 0), and `ef-cms` has ~66,000 artifacts, so listing by prefix does not work.

**Drafted:** list successful workflow runs once (newest first, up to 3 pages), keep runs whose `head_sha` is an ancestor of `HEAD`, then do the existing exact-name lookup for up to 5 of them. Calls per shard: ~2 when an artifact is a few commits back, 1–3 when none exists, against up to 500 now. Checked against 100 real `client-integration.yml` runs, and with 16 unit tests in a scratch copy. **Not applied to this branch.** The repo's own test suite and ESLint were not run on it.

## 12. Drafted or considered and not worth doing

- **Start OpenSearch in the background** (~20–25s per shard, ~13–16 runner-min per PR): a new action replacing `ankane/setup-opensearch` for the two app templates, overlapping its start with `npm` install. Not worth it: ~2–3% of runner-minutes and ~20s of a ~22 min wait, in exchange for owning a copy of a third-party action's download and config. Not applied.
- **Merge the single and parallel templates:** step 1 would move `e2e-cypress-public` onto `template_app-parallel.yml` with `ci_node_index: 0` and `ci_node_total: 1` (keeps the check name `e2e_cypress_public / run`) and allow deleting `template_app.yml` (~131 lines). Not applied. Required check names are literal strings in two rulesets on `ef-cms`, so a matrix of size 1 (`X (1, 0) / run`) or a renamed job would break them.
- **Docker image dedupe:** see section 5.

## 13. A spec failing on `ef-cms` `staging` (not caused by these changes)

`cypress/local-only/tests/integration/statusReportOrder/edit-status-report-order.cy.ts` fails 4 of its 7 tests, each after a 60s timeout waiting for the signing UI. It failed in fork PR 1 after merging `staging` (shard 7, run 52349065493, and again on re-run).

- **Cause:** the document-ID check added in `e48ec23003` rejects the "file" call the client makes when editing a draft Status Report Order (400, "One or more supplied document ids are already in use"). `ef-cms` PR 10682 (draft) fixes it.
- **Evidence:** every non-skipped `ef-cms` `E2E Cypress` run since Dec 21 failed (12 of 12; last success Dec 20 on `c8235aab`). Of 60 failed `ef-cms` runs (Nov 13 to Dec 28), 17 had this spec fail, on unrelated branches.
- **Effect here:** fork PR 1's `E2E Cypress` shows red until PR 10682 merges and `staging` is merged in again.

## Before moving to `ef-cms`

- [ ] **Remove `ReduceTypeErrors` from the required status checks on `ef-cms` `staging`** (needs admin access to the branch rules), at the time the change merges. The workflow is deleted, so if the rule stays, PRs will wait forever for a check that never reports.
- [ ] Wait for `ef-cms` PR 10682 (or an equivalent) to land on `staging`, then merge `staging` into the branch and confirm `E2E Cypress` passes (section 13).
- [x] Temporary `[stage-timing]` lines removed from `init-local.sh`.
- [ ] Tidy the commit history: a few messages are working notes (for example "Test deleting what appears to be a duplicate postgres setup step").

## Pending

Ideas with the most value first. Sections 8 to 12 give the numbers.

- Historical test timing lookup (section 11): drafted and tested in a scratch copy, not applied. It fixes rate-limit failures, which cost more than any of the savings below.
- `persist-test-file-times` and `check-coverage` installs (section 7): ~2–3.5 runner-min per PR.
- `pdfs`: run the tests from a mounted checkout instead of building `efcms-local` (section 5): ~2 min on that job, not on the critical path. Not tried.
- Persist timings from the successful shards even if one fails, so one flaky shard does not drop a commit's history; weight a spec with no history by the median time instead of line count.
- Run S3 and Cognito setup alongside the Postgres seed (~10s per shard). The code allows it (section 4) but it was not drafted.
- `e2e-cypress` at 24–28 shards (section 10): 2–4 min of wall-clock for 15–30 more runner-min. Optional.
- Template merge, step 1 (section 12).
- Checkout retry, if the `tree:0` promisor failure recurs (section 9).
