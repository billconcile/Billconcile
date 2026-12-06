# Architecture review

December 2026. Covers the whole repository: about 12,000 lines of TypeScript source in 9 packages and 2 apps,
with 500 tests.

## The shape of the system

```
                 ┌──────────────── apps/website (Vite; Try it page runs core in the browser)
                 │
pricing-engine ◀─┴─ core ◀─┬─ stripe ──────┐
 (exact money,      (meter │  metronome ───┤
  no floats)        rules, │  providers ───┼─▶ cli (billconcile: init, assure, ledger check, record, run, stripe …)
                    reconc-│  (Lago, Orb)  │        │ --upload (report only, never keys or usage)
                    iliation,  recorder ───┘        ▼
                    reports)                    apps/hub (Hono + Postgres with row-level security)
```

- **Dependencies point one way.** Every package depends on `core` (and `core` only on `pricing-engine`);
  provider adapters never depend on each other; the CLI and the hub are the only places that combine them. There
  are no cycles.
- **`core` is pure.** It has no network and no file system in its browser entry point. That is what lets the
  website's Try it page run the same engine as the CLI, and lets every rule be tested without mocks.
- **The data contract is the report.** `assure` produces a versioned JSON report (`version: 1`). The hub
  validates it with a schema and stores it; the GitHub workflow and the Markdown output read it. Usage data and
  keys never leave the machine that ran `assure`.
- **Four layers, one engine.** Your records, what was sent, what the provider counted, and what was invoiced are
  normalized by adapters (files, Stripe, Metronome, Lago, Orb) into the same shapes, then reconciled by one
  function. Adding a provider means writing a reader. The engine doesn't change.

## What holds up well

| Area | Why it is sound |
|---|---|
| Money | Integer minor units everywhere, `decimal.js` for quantities and prices, rounding stated per plan. No floating point in any amount. |
| Safety with live data | Each client enforces read-only access itself: Stripe live keys are GET-only and full secret keys are refused; Metronome allows GET plus two named query POSTs; Lago and Orb allow GET only. All of them require explicit consent (`allowLiveRead`) and redact the key from every error. |
| Tenant isolation | The hub runs every tenant query inside `db.tenant(orgId)` as a role without bypass, with Postgres row-level security on every table. A missing `where org_id` cannot leak data. |
| Secrets in the hub | API tokens and login links stored as hashes; Slack webhooks encrypted (AES-256-GCM) with a key kept outside the database. |
| Confidence | "Confirmed" requires two independent sources to agree (for example your records and the provider's count). A model's prediction is never confirmed on its own. |
| Background jobs | Alerts, missed-run checks and the weekly digest claim their work with one atomic `update … returning`, so two hub instances never send the same email twice. |
| Tests | 500 tests, including stress (200,000 shuffled events against an independent tally), property-style edge cases, end-to-end CLI runs against fake provider APIs, and hub tests on a real Postgres engine (PGlite) with RLS. |

## Findings

Severity: **High** can produce a wrong result or a security gap; **Medium** costs reliability or makes
mistakes likely; **Low** is about maintainability.

| # | Finding | Severity | Status |
|---|---|---|---|
| 1 | **No retries on rate limits or outages.** A nightly run over thousands of customers makes thousands of requests. A single 429 or 503 failed the whole run. | High | **Fixed.** `withRetries` in core: reads retry on 429/502/503/504, honour `Retry-After`, and back off exponentially (4 retries). Writes are never retried. Tested. |
| 2 | **The per-address sign-in limit trusted `X-Forwarded-For`.** A client could set that header itself to dodge the limit (the per-email limit still held). | Medium | **Fixed.** The header is used only with `HUB_TRUST_PROXY=1`; otherwise the socket's address is used. Tested both ways. |
| 3 | **The CLI was one 1,130-line file**, and `assure` was a 300-line closure inside it. Two inputs were added to the config and never reached the run (`customerPlans` was missing from the config; earlier, rules and units skipped one path). | Medium | **Fixed.** `assure` lives in `cli/src/assure.ts`, the hub client in `hub-client.ts`, IO in `io.ts`. Every `assure` option is one row in `cli/src/assure-options.ts` (flag, help, and where it can live in `assure:`); the command's flags and the merge with the config are built from it. The compiler refuses a row without a typed option or the other way round, and a test checks the rows against the config schema. That found one more gap: `--previous` was documented as settable in `assure:` but was not; it is now. |
| 4 | **`reconcileRevenue` was one 850-line function** in a 1,280-line file. It was well tested, but hard to change safely. | Medium | **Fixed.** Split by layer into `core/src/engine/`: `ledger.ts` (layer 1), `events.ts` (layer 2, event by event), `totals.ts` (totals against what was billed), `invoices.ts` (layer 4: collect, then check), `pricing.ts` (the waterfall and recovery advice) and `ids.ts`, sharing one context (`context.ts`). `reconcileRevenue` is now a 118-line outline of the layers. Checked byte for byte: eight input combinations (about 31,000 findings) produce identical reports before and after, and every test passes unchanged. Four places that built lists by copying them on every addition (quadratic for a customer with many events) now append. |
| 5 | **The whole usage export is held in memory.** Measured: 1,000,000 rows took 13.2 s, with 515 MB of live data and a 970 MB peak. | Medium | **Improved.** The parser makes one pass with no intermediate objects, stores each customer ID once, and keeps only the columns the run reads; ISO-8601 UTC timestamps skip the regular expression. Now 5.2 s (parse 1.5 s, reconcile 3.3 s), 240 MB live, 440 MB peak: after the split (#4), each layer's working data is freed when it finishes. Totals runs now sum while reading (`compact`), with or without a pricing dimension and for `sum` or `count` aggregation: a 1,000,000-row export with a `model` dimension holds 15,000 rows, 18 MB live instead of 301 MB, and a randomized test checks the report is identical to reading every row. Still in memory: runs that match events one by one (`--recording`), split by a price change, write evidence packs, or use `max`/`last`/`unique` aggregation. For tens of millions of rows in those, the next step is matching on disk. |
| 6 | **Three HTTP clients with the same safety rules** (Stripe, Metronome, generic). | Low | The new `providers` package has one generic read-only client; Lago and Orb use it. Metronome can move onto it by allowing its two query POSTs. Stripe keeps its own client because it alone also writes in test mode (the probe). |
| 7 | **Provider facts not checked against a real account.** The Metronome, Lago, Orb, OpenMeter, Polar and Chargebee readers are built from API references and SDKs and tested against fakes shaped like those. Only Stripe is verified in a real test-mode account. | Medium | **Partly addressed.** Lago is now verified against a real, self-hosted instance (v1.57.0). Lago, OpenMeter and Polar were checked against their own open-source server code. That found and fixed three defects the specifications hid ([open-source verification](open-source-verification.md)). Still verify each reader against a real sandbox before telling customers it is supported. |
| 8 | **Scheduling in the hub uses `setInterval` in the web process.** It is correct because of the atomic claims (see above), but a restart loses an hour's check at most. | Low | **Fixed.** Jobs are claimed in Postgres (`scheduler.ts`, table `scheduled_jobs`): once per period across any number of hub processes, kept across restarts, with a lease another process takes over if one dies mid-job. No new service: it runs the same on PGlite. `HUB_SCHEDULER=0` keeps jobs off web-only processes. Tested on PGlite and Postgres 16 and 17. |
| 9 | **Report version 1 has no migration path written down.** | Low | Before changing the report shape, add `version: 2` handling to the hub's schema and keep accepting 1 for a release. |

## How a new billing provider is added

1. **A reader in `packages/providers/src/<name>.ts`.** It has two functions:
   - one returns usage totals per customer (and per pricing value, when the plan has a dimension);
   - one returns `NormalizedInvoice[]` with each line's kind, quantity, amount in minor units and service period.

   It uses `ReadOnlyClient`, which brings consent, GET-only access, redaction, HTTPS and retries.
2. **A plan link in the config:** `plans.<name>.<provider>: { billableMetric }`.
3. **The source names in `assure.usage` / `assure.invoices`,** plus two flags.
4. **Event rules in `meter.ts`** (`meter.profile`), if the recorder and the model should know its deduplication and
   age limits.
5. **Tests with a fake shaped like its API reference,** plus an end-to-end `assure` run.

No change to the engine, the report or the hub is needed. That is the main test of the architecture, and Lago,
Orb, OpenMeter, Polar and Chargebee were all added this way: one reader each, plus an entry in
`cli/src/providers.ts`. The one engine change was for Polar, whose invoices show usage amounts without
quantities. Those are now priced at the provider's count, and the report says so.
