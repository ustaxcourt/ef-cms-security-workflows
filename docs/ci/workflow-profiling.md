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

**Result:** The payment portal is the largest single stage identified. `run-local.sh` already honors `SKIP_PAYMENT_PORTAL=true`.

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

`efcms-local` is used once, for one `docker run`. Running that in the base image with the checkout mounted (`npm ci`, then the tests) would avoid the copy and export: **~2 min per PR**. Not yet tried.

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

**Follow-up jobs:** ~8 runner-min per PR across 11 jobs, much of it installing dependencies.

## Before moving to `ef-cms`

- [ ] **Remove `ReduceTypeErrors` from the required status checks on `ef-cms` `staging`** (needs admin access to the branch rules), at the time the change merges. The workflow is deleted, so if the rule stays, PRs will wait forever for a check that never reports.

## Pending

- Exact per-stage times for `init-local.sh`: needs timestamps in the script and a CI run.
- For suites that need the portal: start it alongside the other stages instead of blocking on it.
- `pdfs`: run the tests from a mounted checkout instead of building `efcms-local`.
- Historical test timing lookup: ~500 API calls per shard when no artifact exists (hit the rate limit on fork PR 1).
- TypeScript: merged checks and shallow checkout need a CI run.
- Cache-miss `npm ci` cost.
- Follow-up jobs: avoid the dependency install, or fold into fewer jobs.
