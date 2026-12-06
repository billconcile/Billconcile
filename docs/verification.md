# Verification: what we check, how, and how to run it again

Internal. Every claim Billconcile makes, about its own correctness or about how a billing provider behaves, rests on
one of the checks below. Each one can be re-run with one command: `scripts/verify.sh <check>`. This page says what
each check proves, what it does not, and when it last ran.

## Rules

- **Nothing is stated more strongly than its evidence.** Provider facts carry a basis
  (`packages/core/src/providers-matrix.ts`): *verified* (measured against the real provider), *source* (read in
  the provider's own code, at a pinned commit), *docs*, *account* (set per account) or *unknown*. The website's
  provider pages are rendered from that table.
- **A check whose key is missing is "skipped", never "passed".** `verify.sh` exits 0 only if every check it ran
  passed.
- **Live providers are never written to.** Checks that write (the Stripe probe and fixtures, the Metronome probe)
  refuse anything but test-mode or sandbox credentials. Keys are read from the environment, never passed as arguments,
  written to disk or printed. Errors are redacted.
- **Other projects' code runs in a container** (`reference`), never on the host.
- **A check that fails because the provider changed is a finding, not a flake.** Update the fact, the model and the
  docs together, then the check.

## Quick start

```bash
scripts/verify.sh list                 # every check: what it needs and how long it takes
scripts/verify.sh offline              # typecheck, unit, source facts, release check: no keys
scripts/verify.sh container postgres   # the same from a clean checkout, and the hub on a real Postgres (Podman)
STRIPE_SECRET_KEY=sk_test_… METRONOME_API_TOKEN=… METRONOME_SANDBOX=1 scripts/verify.sh sandbox
scripts/verify.sh all                  # everything but mutation testing (about an hour)
```

Containers use Podman when it is installed (`CONTAINER_ENGINE=docker` to override). The image is
`scripts/verify/Containerfile`: Node 24, Python 3, git, curl and Chromium.

## The checks

| Check | What it proves | What it does not prove | Needs | Evidence |
|---|---|---|---|---|
| `typecheck` | The code compiles, strict TypeScript. | Behavior. | — | — |
| `unit` | ~1,000 tests: pricing engine, reconciliation, readers against fakes shaped like each provider's real answers, CLI, hub (tenant isolation, roles, audit chain). | That providers still answer that way (see `stripe`, `metronome`, `lago`, `drift`). | — | `docs/coverage-audit.md` |
| `e2e` | The hub in a real browser: sign-in, findings, the close with a second approval, materiality, the audit log. | Other browsers than Chromium. | Chromium | `apps/hub/e2e/` |
| `coverage` | Statement and branch coverage (about 95.7% and 81.7%). | That covered code is checked: see `mutation`. | — | `coverage/` |
| `mutation` | The tests notice changed code: 94.0% of mutants killed in the engine (751 of 799, 2026-12-05), 98.2% in pricing (273 of 278, 2026-12-03). | — | 1–2 hours | `reports/mutation/` |
| `accuracy` | On thousands of generated months with planted faults (flat, tiered, minimum, JPY; separate and stacked faults; with and without a send log): every fault found, no finding on clean data, every amount exact. | Real customers' data, which no one has shared yet. | — | `docs/accuracy.md`, `docs/accuracy.json` |
| `release` | The packed npm packages install in an empty folder; the CLI runs the example and finds its 4 planted faults; the MCP server starts. | Publishing (never automatic). | — | `scripts/release.sh` |
| `container` | `typecheck`, `unit` and `e2e` pass from a clean checkout of HEAD (`git archive`), on a fresh machine. | — | Podman | — |
| `postgres` | The hub's tests, tenant isolation by row-level security included, on a real Postgres 16 (the default runs use embedded PGlite). | Other Postgres versions. | Podman | `.github/workflows/ci.yml` hub-postgres |
| `source` | 13 provider facts read in the providers' own code (Lago, OpenMeter, Polar, 3scale) are still there at their pinned commits. Each names the code and what in Billconcile depends on it. | That the code does what it says when run (only Lago is also run: `lago`). | git | `scripts/verify/source-facts.json` |
| `drift` | The same 13 facts on each provider's **current** default branch. A failure means the provider may have changed behavior. | — | git | same |
| `reference` | Other projects' real billing integrations (Metronome's billing tutorial, vBilling for Stripe and Metronome) run against Billconcile's stand-in provider; `assure` finds exactly the losses counted independently. | Behavior of the real providers (stand-ins). | Podman | `docs/reference-runs.md` |
| `lago` | A real Lago (v1.57.0, pinned): the reader's contract, and LiteLLM's exact Lago payloads with one call lost in an outage and one re-sent. `assure` must report bolt 1.50 USD confirmed and acme 0.30 USD to investigate. A fresh Lago each run, removed afterwards. | Lago's ClickHouse event store (Postgres only). | Podman | `docs/open-source-verification.md` §3 |
| `stripe` | Stripe test mode still answers as the readers expect (contract tests), the scale of amounts in JPY, UGX and ISK, and 11 ingest rules measured with `billconcile stripe probe`: duplicate identifiers, decimals, negatives, the 35-day and 5-minute limits. | Live-mode differences (none known). The three-decimal currencies (KWD and four others): the test account cannot use them, so their scale rests on Stripe's documentation. | `STRIPE_SECRET_KEY` (test) | `docs/stripe-verification.md` |
| `stripe-drafts` | 16 results on two test clocks: draft invoices finalize one hour after creation; usage sent during the draft is billed on it, after finalization on nothing; how each `proration_behavior` bills the part before a mid-period price change; and `assure`'s amounts on that account (10.00, 5.00, 4.00 USD). Cleans up. | A changed grace period; a change to a price on another meter; several changes in a period. | `STRIPE_SECRET_KEY` (test) | `docs/stripe-verification.md` (V8, V2) |
| `metronome` | Metronome's sandbox still answers as the readers expect (contract tests), and 5 ingest rules: the 34-day limit, one bad event refusing the whole request, a repeated `transaction_id` keeping the first value, unknown customers accepted silently. | Late usage after an invoice finalizes (needs a billing cycle; checked by hand on 2026-12-03). | `METRONOME_API_TOKEN`, `METRONOME_SANDBOX=1` | `docs/metronome-verification.md` |

### Providers with no running check

| Provider | Basis | Why not run |
|---|---|---|
| Orb | docs, official SDK | Closed source; no sandbox account. |
| Chargebee | docs (OpenAPI spec) | No test site yet. Chargebee test sites are free: the next one to add. |
| 3scale | source (`source` check) | No 3scale account; end of life in 2027. Readers tested with fakes in its exact JSON shapes. |
| OpenMeter, Polar | source (`source` check) | Not run as a service here. OpenMeter can be self-hosted: a candidate for a `lago`-style check. |

## Schedule

| When | What |
|---|---|
| Every push | `offline` (CI does this on GitHub; on GitLab, run it by hand until CI is ported) |
| Weekly | `drift`, `stripe`, `metronome` (the CI schedule runs the contract tests on Mondays) |
| Before a release | `all`, then `mutation` if the engine changed |
| When a provider fact changes | the provider's check, then update `providers-matrix.ts`, the profile, this page and the evidence doc together |

## Last run

2026-12-06 UTC, on Fedora with Podman 5.8, at commit 5e7da8c and earlier this session:

| Check | Result |
|---|---|
| `typecheck`, `unit` | ✓ 997 tests |
| `container` | ✓ 997 tests and 11 browser tests, from a clean checkout in Podman |
| `postgres` | ✓ 164 hub tests on Postgres 16. **It first failed**: test databases migrating in parallel on one server both created the server-wide `hub_app` role. Two hubs starting at once on one server would have hit the same thing. Fixed in `001_init.sql`. CI's hub-postgres job would have caught it but has never run (the repo is on GitLab). |
| `source`, `drift` | ✓ 13 of 13 at the pinned commits; none changed on the providers' current code |
| `lago` | ✓ under Podman: contract test, and `assure` reported bolt 1.50 USD confirmed and acme 0.30 USD to investigate, as recorded |
| `stripe` | ✓ contract tests (3) and probe (11 rules). The amount-scale contract test (a fourth) was added and passed afterwards, on its own |
| `stripe-drafts` | ✓ 16 of 16, the same as 2026-12-05 |
| `metronome` | ✓ contract tests (2) and the new ingest probe (5 of 5, `scripts/verify/metronome-probe.mjs`) |
| `reference` | ✓ 6 of 6 recorded results (tutorial 15 dropped, 1.50 USD; tiers 0.78 USD; vBilling 18.75 USD on Stripe and Metronome, then clean after recovery). **It first passed falsely**: `run.sh` printed results without checking them, and the container ran as root, which ignores the read-only file behind the tutorial's "failed save", so it found 10 dropped images instead of 15. `run.sh` now asserts each recorded result and the container runs as an ordinary user. |
| `accuracy`, `mutation` | last run 2026-12-03 and 2026-12-05 (results above); not re-run this time |

## Known gaps

- **CI runs only on GitHub** (`.github/workflows`); the repo is on GitLab. Until it is mirrored or ported to
  `.gitlab-ci.yml`, `scripts/verify.sh offline` by hand is the only per-change gate.
- **No customer data yet.** Accuracy is measured on generated data with planted faults; a design partner's real data
  is the next proof (roadmap G1).
- **The vBilling planted-bug run** (each retry under a new identifier) needs a hand edit to vBilling and is not in `reference`.
- **Hosted scan through the Stripe App** (OAuth) is tested with fakes only: the app is not published.
- **Chargebee, Orb, 3scale and OpenMeter** are not run against a real instance (table above).
