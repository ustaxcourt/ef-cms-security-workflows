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

**Not yet tested:** that those suites pass without the portal. Dashboards may call it indirectly.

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

## Pending

- Exact per-stage times for `init-local.sh`: needs timestamps in the script and a CI run.
- Test `SKIP_PAYMENT_PORTAL=true` on the three suites above.
- For suites that need the portal: start it alongside the other stages instead of blocking on it.
- `pdfs`: run the tests from a mounted checkout instead of building `efcms-local`.
- Historical test timing lookup: ~500 API calls per shard when no artifact exists (hit the rate limit on fork PR 1).
- Shallow checkout: the splitter scripts show no git calls, but the timing download needs 501 commits, so depth 1 would break it.
- TypeScript workflows: measure duration.
- Cache-miss `npm ci` cost; small aggregator jobs.
