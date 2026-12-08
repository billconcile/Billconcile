# Billconcile (working name)

**Find the revenue your usage billing is losing, and test your integration so it stops.**

Billconcile compares the usage your app recorded with what Stripe, Metronome, Lago, Orb, OpenMeter, Polar or
Chargebee counted and invoiced, customer by customer, and puts an amount on each gap it finds: usage that was never sent, dropped,
counted twice, or invoiced at the wrong price. It only reads (GET only; live data needs a restricted key and
`--allow-live-read`), never sends fixes, and runs where your data is. Money is exact decimal arithmetic.

> Status: pre-1.0, not yet published to npm. What has been checked against real providers, and how to re-run it, is in
> [docs/verification.md](docs/verification.md).

## Quick start

_Not published to npm yet. From this repo, use `npm run build && npm run billconcile -- <command>`._

**Find what is leaking now.**

```bash
npx billconcile scan              # no config: a year of Stripe meters vs. invoices (test key, or rk_live_ with --allow-live-read)
npx billconcile init              # set up billconcile.yml for your provider, asking a few questions
npx billconcile ledger check      # check your usage export before the first run
npx billconcile assure            # reconcile your ledger with what was sent, counted and invoiced
```

Every discrepancy gets a stable ID, a confidence, a priced impact and its evidence; `--upload` sends the report to the
hub for history and alerts. Run it daily from CI ([Run it every day](apps/website/guides/run-it-every-day/index.html))
or before switching providers (`billconcile migrate compare`).

**Stop it coming back: test your integration.** Billing bugs start in code: a retry sent twice, an event after the
cutoff, a tier boundary, rounding. Record what your app sends while its own tests run, and check the invoice it
produces, locally or in CI. No account, no network, deterministic results.

```bash
npx billconcile record -o recordings/usage.jsonl -- npm test   # stand in for Stripe or Metronome during your tests
npx billconcile init --tests      # or start from 16 prebuilt scenarios in billing-tests.yml
npx billconcile run               # exits 1 if any scenario fails
```

When a scenario fails, the output says why:

```
✗ webhook retry should be billed once (simple)
    usage: expected 140, got 200 (+60)
    total: expected 1.40, got 2.00 (+0.60)
    → Events evt_9f1, evt_a07 have the same customer, quantity and timestamp but different
      identifiers, so all were counted. If they are retries of one request, send the same idempotencyKey.
    → 1 event(s) arrived after the period's billing cutoff and were not billed: evt_late.
```

## Commands

| Command | Purpose |
|---|---|
| `billconcile init [--provider name] [--force]` | Set up `billconcile.yml` for revenue assurance with any of the seven providers (asks a few questions in a terminal) |
| `billconcile init --tests` or `billconcile init <file>` | Write a starter scenario file |
| `billconcile run [file] [-f text\|json\|junit] [-o path] [--only name...] [-v]` | Run scenarios. With `-o`, a text summary still goes to stdout. |
| `billconcile run ... -b baseline.json [-u] [-t percent]` | Compare against a saved baseline (see below) |
| `billconcile run ... -f markdown` | Markdown report (the same one the GitHub Action posts) |
| `billconcile simulate [file] -p <plan> -u <usage> [-c credits] [--json]` | Show a plan's invoice for a given usage quantity, line by line |
| `billconcile scan [--days n] [--allow-live-read]` | No config: read Stripe (GET only), the past year by default, and find usage the meters counted but finalized invoices did not bill, and meters that went silent |
| `billconcile scan --upload` | The same, and send the findings to the hub (one report per currency; never the key) |
| `billconcile drafts [--test-clock id]` | Stripe's draft invoices and the time left before Stripe finalizes each, from Stripe's own schedule (GET only) |
| `billconcile assure --ledger <file> -c <file> --start <iso> --end <iso> [--recording] [--provider-usage \| --usage-from <provider>] [--invoices \| --invoices-from <provider>] [--previous] [-o]` | Revenue assurance: reconcile ledger, sent usage, provider totals and invoices (see below). `--usage-from`/`--invoices-from` take stripe, metronome, lago, orb, openmeter, polar or chargebee |
| `billconcile ledger export --table <name> [--dialect postgres\|bigquery\|snowflake]` | Run the `ledger sql` query read-only and save the usage as CSV: Postgres in a read-only transaction, BigQuery after a dry run that refuses anything but one SELECT, Snowflake one statement. Credentials from the environment only |
| `billconcile migrate map --from stripe --to metronome [-o map.csv]` | Pair customers between the two providers for `migrate compare`, through the fields with the most exact one-to-one matches (never ambiguous values, never names unless asked) |
| `billconcile migrate compare --from <provider\|file> --to <provider\|file> --map map.csv [--period 2026-11]` | Switching billing providers: compare both providers' invoices per customer before cutting over, and write a sign-off report (`-f markdown`). Read-only; exit 1 until every customer matches |
| `billconcile customers suggest [ledger] [--from stripe\|metronome] [-o map.csv]` | Find which field on the provider's customers holds your customer IDs and write the map |
| `billconcile drift [--from stripe\|metronome\|lago]` | Check that the provider's prices still charge what the plans say, at every tier boundary |
| `billconcile import --from metronome\|lago --plan name=<ref>` | Write plans into the config from a Metronome rate card or a Lago plan (Stripe: `billconcile stripe import`) |

Exit codes: `0` all passed · `1` scenario failed or errored, or a baseline change exceeded the tolerance · `2` invalid config or arguments · `3` internal error.

JUnit output (`-f junit -o results.xml`) works with the GitHub Actions, GitLab, Jenkins and CircleCI test reporters.

## Regression baselines

Expectations check what you *decided* a scenario should cost. A baseline catches what you *didn't* decide: any change to computed totals or usage across every scenario and customer.

```bash
billconcile run -b billing-baseline.json -u      # create it, then commit the file
billconcile run -b billing-baseline.json         # in CI: fails if anything drifted
```

```
Baseline changes vs billing-baseline.json:
  ✗ customer exceeds free allowance › cus_a total: 44.00 → 47.00 (+3.00, +6.82%)
  ✗ usage crosses a graduated tier boundary › cus_a total: 127.00 → 145.00 (+18.00, +14.17%)
2 change(s) exceed the 0% tolerance. If intended, accept them with --update-baseline.
```

- `-t/--tolerance <percent>` allows small changes. A change away from zero always fails.
- `-u/--update-baseline` accepts the current results. Combined with `--only`, it updates only those scenarios and keeps the rest. Scenarios deleted from the config are removed from the baseline.
- New or removed scenarios and customers are reported but don't fail the run.
- The baseline file is sorted, stable JSON that doesn't include timings, so its git diffs are easy to review. JSON and JUnit reports include the comparison, with a separate `billconcile.baseline` suite in JUnit.

## GitHub Action

```yaml
- uses: billconcile/action@v1
  with:
    config: billing-tests.yml
    baseline: billing-baseline.json
```

The action fails the check on failing scenarios or baseline drift, writes a job summary and annotations, and keeps one PR comment updated ("2 invoices changed, largest +14.17%"). See [packages/github-action](packages/github-action/README.md).

> `billconcile/action@v1` is not published yet: it goes out together with the CLI on npm, and then the example above
> works as written. For the daily revenue check no action is needed: a scheduled workflow runs `npx billconcile assure` (see
> [Run it every day](apps/website/guides/run-it-every-day/index.html)).

GitLab: [examples/gitlab-ci](examples/gitlab-ci/README.md) runs the billing tests on every merge request (with `--faults flaky-network`, results as a JUnit report) and the daily `assure` job on a schedule.

The whole story, from lost usage to the test that prevents it: [examples/demo-company](examples/demo-company/README.md) (`node examples/demo-company/demo.mjs`).

## Scenario file

```yaml
version: 1
meter:
  eventName: api_call
  aggregation: sum              # sum | count | last
plans:
  pro:
    currency: usd
    baseFee: "29"
    includedUnits: 10000
    usage:
      type: graduated           # per_unit | package | graduated | volume
      tiers:
        - { upTo: 90000, unitPrice: "0.001" }
        - { upTo: inf, unitPrice: "0.0008" }
scenarios:
  - name: retried request is billed once
    plan: pro
    period: { start: "2026-01-01T00:00:00Z", end: "2026-02-01T00:00:00Z" }
    defaults: { customer: cus_a }
    credits: { cus_a: "5" }      # optional
    events:
      - { id: evt_1, idempotencyKey: req_1, quantity: 100, timestamp: "2026-01-05T10:00:00Z" }
      - { id: evt_2, idempotencyKey: req_1, quantity: 100, timestamp: "2026-01-05T10:00:00Z", receivedAt: "2026-01-05T10:00:30Z" }
    expect:
      usage: 100                 # or per customer: customers: { cus_a: { usage, billableUnits, total } }
      total: "29.00"
      events: { counted: 1, duplicate: 1 }   # also: rejected, outside_period, late
      eventStatus: { evt_2: duplicate }      # exact outcome per event; a list for repeated IDs
```

With `expect.customers`, usage attributed to any customer *not* listed fails the scenario. Unknown keys are rejected, so a typo such as `expected:` instead of `expect:` causes an error instead of being silently ignored. Timestamps must include a timezone.

### Event semantics (meter)

These are applied in arrival order (`receivedAt`, which defaults to `timestamp`):

| Rule | Default | Source of default |
|---|---|---|
| Dedupe on `idempotencyKey` (falls back to `id`) within `dedupeWindowHours`, inclusive, **account-wide** (across customers) | 24h (`null` = forever) | Stripe meter `identifier` |
| Reject when the timestamp is older than `maxEventAgeDays` relative to arrival | 35 days | Stripe |
| Reject when the timestamp is more than `maxFutureSkewMinutes` ahead of arrival | 5 min | Stripe |
| Reject non-numeric quantities; subtract negatives if `allowNegative`, else reject; reject fractions if `integerOnly` | `stripe`: negatives subtracted | Stripe: verified in test mode |
| Billing period is `[start, end)` | — | — |
| Events arriving after `end + lateArrivalGraceSeconds` are `late` and not billed | 0s; `stripe`: 1h | Stripe's documented finalization grace period (1 hour by default, up to 72); set it to your account's |
| `batchAtomic`: one invalid event (bad timestamp, too old, too far ahead, identifier too long) refuses every event with the same `batch` label | off | Metronome: 400 for the whole request |
| `maxIdLength`: reject identifiers longer than this | none | Metronome: 128 |
| `metricActiveFrom`: events *arriving* before it are stored but never counted, and still use up their identifier | unset | Metronome streaming metrics do not backfill |

`meter.profile: metronome` switches the defaults to Metronome's documented rules: 34-day `transaction_id` dedupe, 34-day backdating, 24 hours of future skew, all-or-nothing requests (`batchAtomic`) and 128-character IDs. Label the events of one ingest request with `event.batch`; they must share a `receivedAt`. Timestamps are validated as real calendar instants, so `2026-02-29` is rejected instead of rolling over to March 1.

Dedupe runs before period assignment, because identifiers are global and not per period. A rejected event does not reserve its identifier. Any meter setting can be overridden for a single scenario with `scenario.meter`.

### Test what your app actually sends

Hand-written events test your billing rules. Recorded events test your **code**. The recommended setup puts the
billing assertions in your app's own tests, next to the code that produced the usage, in any language.

`billconcile record` starts a local server that stands in for Stripe or Metronome. Run your tests under it, with the
SDK's base URL pointed at it, and give it the file holding your meter and plans:

```bash
npx billconcile record -o recordings/usage.jsonl --config billing-tests.yml -- pytest
```

The command gets `BILLCONCILE_RECORDER_URL` (default `http://127.0.0.1:12111`). Set the SDK's base URL from it:

| SDK | Setting |
|---|---|
| Python | `stripe.api_base = url` · `Metronome(base_url=url)` |
| Ruby | `Stripe.api_base = url` |
| Go | `stripe.GetBackendWithConfig(stripe.APIBackend, &stripe.BackendConfig{URL: stripe.String(url)})` |
| Java | `Stripe.overrideApiBase(url)` |
| PHP | `new \Stripe\StripeClient(['api_key' => $key, 'api_base' => $url])` |

Then a test injects the failure it is about, drives your code, and asks what the provider would bill:

```python
def test_retry_after_a_lost_response_is_billed_once(self):
    post("/__billconcile/reset", {"loseResponses": [2]})        # Stripe accepts request 2; the response is lost
    reporter.record_request("cus_a", "r1", units=1)
    reporter.record_request("cus_a", "r2", units=2)
    result = post("/__billconcile/expect", {"expect": {"customers": {"cus_a": {"usage": 3, "total": "0.15"}}}})
    assert result["passed"], result["report"]
```

A failure appears in your normal test output with Billconcile's explanation:

```
✗ test_retry_after_a_lost_response_is_billed_once (api)
    customers.cus_a.usage: expected 3, got 5 (+2)
    → cus_a's excess of 2 equals one event that repeats an earlier quantity seconds later under a new
      identifier: ... If these are retries, the identifier must stay the same across attempts.
```

| Endpoint | Purpose |
|---|---|
| `POST /__billconcile/reset` | Start a fresh session, as if against a new account. Optional body `{"loseResponses": [n], "failRequests": [n], "timeoutRequests": [n], "rateLimitRequests": [n], "delayRequests": {"n": seconds}, "outages": [{"from": iso, "to": iso}], "preset": "flaky-network"}`, numbered from the session's first usage request. Presets: `lost-response`, `server-error`, `timeout`, `rate-limited`, `late-delivery`, `flaky-network`. |
| `POST /__billconcile/expect` | Body `{"expect": {...}}`, the same shape as a scenario's `expect`; optional `plan`, `period`, `name`. Returns `passed`, `mismatches`, `hints` and a printable `report`. |
| `GET /__billconcile/bill` | What each customer would be billed so far, and why any event was not counted. `?plan=&start=&end=` optional. |
| `PUT /__billconcile/clock` | `{"now": "<ISO>"}`: for tests that fake time, so arrival times match the timestamps your app sends. |

The server listens on 127.0.0.1, where these endpoints need no sign-in. To listen elsewhere (`--host 0.0.0.0` in a
container), choose: `--control-token <token>` (or `BILLCONCILE_RECORDER_TOKEN`), and every `/__billconcile/*` request
must send `Authorization: Bearer <token>` (your command gets the token in `BILLCONCILE_RECORDER_TOKEN`); or
`--allow-remote-control`, which leaves them open to anyone who can reach the port. Without one of the two, `record`
does not start on that interface.

The session's requests are priced exactly as a scenario with `eventsFile` would price them. With no period, the
whole session is one billing period. `--customer-key`, `--value-key` and `--quantity-property` set the payload
fields if your meter uses other names. A file with only a meter and plans is valid; `billconcile stripe import`
writes one.

A lost response closes the connection after recording, which SDKs treat as a network error (the official Python
SDK retries it with the same body, as Stripe's would). Any other request gets a 404 that names it, so nothing is
silently faked. The server binds to 127.0.0.1 only. The command's exit code is your test run's.

**Alternatively, assert in the scenario file.** The recording is also written to the `-o` file, and a scenario can
read it:

```yaml
scenarios:
  - name: every request is billed once
    plan: api
    period: { start: "2026-01-01T00:00:00Z", end: "2026-02-01T00:00:00Z" }
    eventsFile: recordings/usage.jsonl   # relative to this file; or { path, customerKey, valueKey, quantityProperty }
    expect:
      customers: { cus_a: { usage: 6 } }
      events: { duplicate: 1 }
```

This keeps the expectation away from the test that produced the traffic, so the two must be kept in sync by hand.
Node apps can also record in-process: give `createRecorder({ file, loseResponses })`'s `fetch` from
`@billconcile/recorder` to the Stripe or Metronome SDK.

Examples with three bugs each catches: [examples/recorder-demo-python](examples/recorder-demo-python/README.md)
(assertions in the app's own tests) and [examples/recorder-demo](examples/recorder-demo/README.md) (Node, scenario
file).

### Your usage ledger

`billconcile assure` (above) compares the usage your application recorded with what the provider counted and
invoiced, customer by customer. The ledger is CSV with a header (`customer`, `quantity`, optional `timestamp`; common
aliases accepted), tab-separated (as `mysql --batch` writes it) or JSON Lines; columns with other names are mapped
with `ledgerColumns` (below). `billconcile ledger check` reports problems in a ledger before the first run.

### Providers

| | Stripe | Metronome | Lago | Orb | OpenMeter | Polar | Chargebee |
|---|---|---|---|---|---|---|---|
| `assure`: usage totals read from the API | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| `assure`: invoices read from the API | ✓ | ✓ | ✓ | ✓ | ✓ (OpenMeter Billing) | ✓ (orders; no quantities) | ✓ |
| Test data recognised without consent | test keys | — | — | — | — | sandbox | `-test` sites |
| Recorder and send log | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | — |
| Event rules (`meter.profile`) | ✓, confirmed in test mode | ✓, from docs | ✓, measured on a real Lago | ✓, from docs | ✓, from source | ✓, from source | — |
| Verified against a real account | ✓ test mode | — | ✓ self-hosted | — | — | — | — |

Set the source in the config (`assure: { usage: lago, invoices: lago }`) or with `--usage-from <provider>` and
`--invoices-from <provider>`, and link each plan to where its usage is counted:

```yaml
plans:
  pro:
    currency: usd
    usage: { type: per_unit, unitPrice: "0.002" }
    lago: { billableMetric: api_calls }            # or: orb: { billableMetric: <id> }
                                                   #     openmeter: { meter: tokens }
                                                   #     polar: { meter: <meter id>, price: <metered price id> }
                                                   #     chargebee: { itemPrice: tokens-USD-monthly }
```

Keys come from the environment: `LAGO_API_KEY` (+ `LAGO_API_URL` self-hosted), `ORB_API_KEY`,
`OPENMETER_API_KEY` (+ `OPENMETER_URL` self-hosted), `POLAR_ACCESS_TOKEN` (`POLAR_API_URL=https://sandbox-api.polar.sh`
for the sandbox), `CHARGEBEE_API_KEY` and `CHARGEBEE_SITE`. All five readers send GET requests only, need
`allowLiveRead` unless the address proves test data, retry rate limits, and never print the key.

These five readers are built from each provider's published OpenAPI specification or official SDK and tested
against fakes of those shapes; each file states what it inferred. Verify one against your own sandbox before
relying on it. Polar orders show usage charges without quantities, so they are priced at what Polar's meter
counted. Lago, OpenMeter, Polar and Chargebee key customers by your own IDs; Orb by `external_customer_id`.

### Webhook failures: `billconcile stripe webhooks`

Stripe delivers each event at least once, in any order, and retries until it gets a 2xx. This command plays Stripe
against your endpoint in a test environment, signing events with the endpoint's test secret
(`STRIPE_WEBHOOK_SECRET`), and checks:
- signed events are accepted, quickly;
- forged signatures, tampered bodies and replayed old signatures are refused;
- event types the handler doesn't know are still acknowledged.

With two test-only endpoints of your app, a state URL (what the handler did, as JSON) and a reset URL, it also
checks that a duplicate delivery, a redelivery after a timeout, and an older subscription update arriving late
change nothing.

```bash
STRIPE_WEBHOOK_SECRET=whsec_... npx billconcile stripe webhooks --url http://localhost:4242/webhooks \
  --state-url http://localhost:4242/test/state --reset-url http://localhost:4242/test/reset
```

Each failure comes with the fix. Only local and private addresses are accepted unless you pass
`--test-environment`, because signed events can trigger real side effects. [examples/webhook-handler](examples/webhook-handler/app.mjs)
is a dependency-free handler that passes every check; `NAIVE=1` shows the mistakes it catches.

### Revenue assurance: `billconcile assure`

> **Guides:** quick starts for Stripe and Metronome, exporting usage (with SQL), mapping customer IDs, the config
> reference, running it daily, the production send log and troubleshooting are on the website under `/guides/`
> (source: `apps/website/guides/`).

`assure` reconciles four layers of the same usage for one billing period and lists each discrepancy it finds with a
stable ID, a confidence, a priced impact and its evidence:

1. **usage**: your ledger (`--ledger`, as above, plus optional `id` and `billable` columns)
2. **sent**: what your app sent (`--recording`); with ledger IDs equal to the provider identifiers, events are matched one by one
3. **counted**: what the provider counted (`--provider-usage` file, `--stripe-usage` or `--metronome-usage`)
4. **invoiced**: invoices as normalized JSON (`--invoices`, amounts in integer minor units), `--stripe-invoices` or
   `--metronome-invoices`. Stripe lines are matched to plans through their `stripe` links, and each line keeps its
   own period, since Stripe bills usage in arrears and fees in advance on the same invoice. Two invoices are reported
   as duplicates only when they bill the same subscription (`subscription`, optional) and the same price on each
   line (`priceRef`), with the same quantities, amounts and periods: give them in an `--invoices` file if a customer
   can have two subscriptions that bill alike.

Put the sources in the config and a run needs no flags:

```yaml
# billconcile.yml
assure:
  ledger: usage.csv                         # your export: customer, quantity, timestamp, id
  period: last-month                        # or closing, this-month, 2026-01, 2026-01-15, 2026-01-01..2026-02-01 (UTC)
  usage: stripe                             # what the provider counted: stripe, metronome or { file: ... }
  invoices: stripe
  customers: { stripeMetadata: account_id } # your IDs → Stripe's (or { file: customers.csv })
  allowLiveRead: true                       # consent to read live data, read-only
  failOn: confirmed
```

```bash
npx billconcile ledger check      # before the first run: columns, IDs, timestamps, period, mapping
npx billconcile assure            # reads billconcile.yml; flags such as --period 2026-01 override it
```

**Before the first run,** `billconcile ledger check` reads the export the way `assure` will and lists what would
weaken or break a reconciliation:
- which column each field comes from;
- rows without IDs, and identifiers shared by several rows;
- quantities that aren't numbers, and timestamps without a timezone or in milliseconds;
- rows outside the period;
- customers missing from the map, and values with no plan;
- with Stripe, its meter limits: values with more than 15 significant digits (Stripe rejects them from API version
  2026-04-22.preview) and customers with more than 100 dimension combinations on one meter.

When it cannot find a field, it suggests a `ledgerColumns` mapping from the column names and values, to check and
paste into the config. The mapping reads any schema without changing the export; each field is a column or a small
expression, evaluated in exact decimals and never run as code:

```yaml
ledgerColumns:
  customer: tenant_uuid                  # or payload.account: a field inside a JSON column
  quantity: input_tokens + output_tokens # + - * /; a division that never ends is rounded half-even to 12 places
  timestamp: ms(event_ts)                # or seconds(col), or a time column
  id: '"req_" + request_id'              # the identifier exactly as your app sends it
  billable: not(is_internal)
```

`billconcile ledger sql --dialect postgres|bigquery|snowflake|mysql --table <name> --period last-month` then writes the
export query: the columns the mapping reads, the period filtered in UTC with exact bounds, and times as ISO-8601 in
UTC. It prints the query and how to run it; it runs nothing. The Postgres and MySQL queries are tested against real
servers in another timezone; BigQuery and Snowflake follow their documentation.

`billconcile providers [name]` prints the provider verification matrix: for each provider, what counts as a duplicate, the
time limits, batches, cancellation, when the invoice closes and what Billconcile reads, each marked verified, from
source, from docs, per account or unknown. A test keeps it in step with the meter profiles; the site renders it at `/providers/`.

With a recording, it also reports what share of your IDs were actually sent. It exits 1 when something must be
fixed.

**Customer IDs.** Usage recorded under your own IDs (account, user, workspace) is compared through a map: a CSV
(`--customer-map`, columns such as `account_id,stripe_customer_id`), or a metadata key on each Stripe customer
that holds your ID (`--stripe-customer-metadata account_id`). Findings use your IDs. A customer with usage but no
provider customer is reported as `unmapped_customer` to investigate, never as a confirmed loss.

All the same settings are flags as well, for example:

```bash
npx billconcile assure --ledger ledger.csv -c billing.yml --period 2026-01 \
  --recording recording.jsonl --provider-usage provider-usage.csv --invoices invoices.json -o report.json
```

It finds missing usage (never sent, or dropped by the provider), duplicates, wrong quantities, usage billed to the
wrong customer, late usage, usage billed but not in the ledger, invoice quantities that differ from the provider's
count, invoices priced differently from the plan, unbilled overages and missing invoices.

- **Confidence.** `confirmed` is provable from the inputs (an event never sent, an invoice that differs). `potential`
  relies on Billconcile's model of the provider's rules or a heuristic match, until the provider's own totals confirm
  it. `investigate` is a difference nothing explains: it is sized but never counted as exposure.
- **Money.** Each customer's usage findings are priced one after another from the billed usage, so tiers apply where
  the units fall and the parts add up exactly to `price(ledger) − price(billed)`. The method is written on each finding.
- **Live data, read-only.** `--allow-live-read` lets the commands that only read (`assure`, `scan`, `drafts`,
  `stripe drift`, `stripe import`) read live data. Stripe: only a restricted `rk_live_` key (Read on Billing Meters,
  Invoices and Prices); a live secret key is always refused, and anything but GET is refused before it is sent.
  Metronome (`METRONOME_API_TOKEN`): tokens look the same in sandbox and production, so every token needs the flag;
  only GETs and the usage query are sent. Plans link with `metronome: { billableMetric, product }`, and ledger
  customers are matched by ingest alias. Nothing writes to a live account, and nothing is sent to Billconcile.
- **In production, event by event.** Tests have recordings; production can have a send log. Wrap the provider
  SDK's fetch with `createSendLog` from `@billconcile/recorder`:

  ```js
  import { createSendLog } from '@billconcile/recorder';
  const stripe = new Stripe(key, { httpClient: Stripe.createFetchHttpClient(createSendLog({ file: 'logs/usage-{date}.jsonl' })) });
  ```

  Each usage request appends one line with its identifier, customer, value, timestamp and the outcome
  (accepted, rejected, failed, unknown). It records no keys, no headers and no other fields. Pass the log as
  `--recording` (or `assure.recording`): refused and failed requests are left out, and every finding names its
  event. Apps in other languages can write the same JSON Lines format.
- **Events Stripe refused.** Stripe validates meter events after accepting them and reports invalid ones
  asynchronously (`v1.billing.meter.error_report_triggered` and `v1.billing.meter.no_meter_found`, through a
  Workbench event destination). Save the fetched events (JSON or JSON Lines) and pass them as
  `--stripe-meter-errors` (or `assure.stripeMeterErrors`). Each event in your send log whose identifier Stripe
  reported is marked rejected with Stripe's code and message, and becomes a **confirmed** finding with Stripe's
  report as the evidence, where Billconcile's model would have predicted it counted. Error reports carry samples
  only; for every invalid event, export Stripe Sigma's or Data Pipeline's invalid-events table as CSV with
  `identifier` and `error_code` columns and pass that instead. Only attempts up to the end of a report's
  validation window are marked, so a corrected resend under the same identifier is not. (Based on Stripe's
  documentation; not yet checked against a live error report.)
- **Chain coverage.** Every report says which links of the chain it checked (recorded → sent, sent → counted,
  counted → invoiced, before the invoice closes), as "3 of 4 links checked, 1 in part". A clean report with one
  link checked says much less than one with four.
- **Outcomes.** Settled findings are reported by outcome, the measures a revenue-assurance team reports upward:
  prevented (usage corrected before the invoice), billed after the invoice, credited back and written off.
  Recovered amounts are what people recorded as actually recovered; written-off money counts confirmed findings
  only. Billed after and credited count as recovered only with the provider's document: the invoice, invoice item
  or credit note ID (`reference` on the resolution). Without one they are listed apart, as recorded without a
  document, and not counted. Prevented needs none and stays an estimate. The four totals are never added.
- **How to recover, and by when.** Every finding says what to do and, when there is a cheap path, its deadline:
  - **resend:** send the usage again before the period's invoice closes and before the provider's age limit
    (Stripe 35 days);
  - **cancel:** cancel a duplicate within Stripe's 24 hours;
  - **otherwise:** bill it by hand (an invoice item) or credit the customer.

- **Before the invoice closes.** Providers bill a period's usage only if it arrives before the period's invoice is
  finalized (Stripe: one hour after the period ends by default, up to 72 hours; Lago, Orb, Metronome: the account's
  grace period, set with `meter.lateArrivalGraceSeconds`). After that, usage sent for the period is never billed and
  every fix is by hand. So each report says:
  - **when the invoice closes,** and how long is left;
  - **what can still be fixed the normal way** before then (events to send, duplicates to cancel), soonest deadline
    first. A customer whose invoice is already finalized (a first invoice, a mid-period one) is left out, since
    usage sent for it now is not billed;
  - **events not in the send log yet:** an event newer than the send log's last event, and younger than the slowest
    delivery seen, may still be on its way. It is reported as potential ("not yet sent"), never as a confirmed loss;
  - **delivery time to the provider:** median, 95th percentile and slowest, from when the usage happened to when
    the provider received it. When 5% of events take longer than the grace period, it says how much of each period's
    usage is routinely too late for its invoice, and how to fix it.

  `--period closing` picks the month whose invoice closes next: last month until its invoice closes, then this
  month. Scheduled every hour (or every 15 minutes in the grace hour), `assure --period closing --upload` catches
  lost usage while it can still be sent, and the hub emails each fixable finding once with its deadline.
- **The corrections, written out.** `--corrections out/` (or `assure.corrections`) writes them as files to review:
  `resend.jsonl` holds the events to send again, each line exactly the request body the provider's ingest API
  takes (Stripe, Metronome, Orb, Polar, OpenMeter), with its ledger ID as the identifier, so sending it twice
  bills once. `cancel.jsonl` holds Stripe cancellations, and `charges.csv` the amounts to bill or credit by hand.
  `CORRECTIONS.md` gives the totals, the deadlines and the result of checking the resend file against the
  provider's rules as if sent now. Only confirmed findings become corrections; potential ones are listed to
  confirm first, because acting on a wrong prediction can bill twice. **Billconcile sends nothing.** Lago needs the
  subscription for each event, which the ledger lacks, so Lago resends are listed to do by hand. On the hub,
  **Charges to bill (CSV)** gives finance the same `charges.csv` for all open, confirmed findings; resends come only
  from the CLI, since the hub never holds usage data.
- **In your words.** Set `meter.unit` ("tokens", "GPU-hours") and every sentence uses it. Add a `name` column to
  the export or the customer map and findings show "Acme Robotics (acct_1)"; names are for display only and are
  never sent anywhere. The report states what it compared, and what it didn't, under the summary. Each finding
  based on the provider's rules says whether those rules are confirmed in test mode (Stripe) or come from
  documentation.
- **Try it without installing:** the website's Try it page runs the same engine on your files in the browser.
- **Grouped by cause.** One bug usually produces many findings. Each finding records what produced it, such as
  `never_sent`, `shared_identifier`, `retry_new_identifier` or `dropped:rejected:too_old`. Findings with the same
  cause form one group, and the report leads with the groups, largest money first. Each group has a title
  ("13 identifiers were each used by several events, so the extra events were dropped"), its confirmed and potential
  totals, and advice on the fix. The JSON report has `groups`; each finding has `cause` and `group`.
- **Priced per model or tier.** Add a `dimension` section to the config (`key: model`, and a plan per value) and
  each value is reconciled with its own plan, provider totals and invoice lines. The key is a ledger column, and
  in recordings a Metronome property, a Stripe payload key or `event_name` (one Stripe meter per value).
  Metronome totals are read grouped by the key, and Stripe totals from each value's meter. Findings name the value.
- **Plans per customer.** Each customer is priced with the plan its Stripe invoices bill, or the one given in
  `--customer-plans plans.csv` (`customer,plan`); others use `--plan`. One currency per run.
- **Tracking.** `--previous report.json` keeps each finding's status (`resolved`, `ignored`, `investigating`), marks
  new findings and lists open findings that went away. A customer who had usage in the previous report, has none
  now and is still invoiced gets a `usage_stopped` finding to investigate: an export or meter that went quiet. No
  usage at all while customers are invoiced is a warning on its own. A finding marked resolved as **usage corrected** that the
  provider still bills wrongly (its count still differs from your ledger) is **reopened**: it is listed first under
  "Marked fixed, but still not billed", and the hub emails about it once. Only the provider's own count decides this:
  a resend made outside your send log never shows in the recording, so without provider usage Billconcile keeps it
  resolved and warns that it can't check. `--fail-on confirmed|potential|investigate|never` sets when
  it exits 1. `--markdown report.md` writes a summary for a CI job summary, an issue or an email.
- **Read-only MCP server.** `npx @billconcile/mcp --report report.json` (or `--hub` with the hub's URL and token)
  lets an assistant list findings, read revenue at risk and explain a finding in Billconcile's own words. It never
  computes an amount or raises a confidence, and it changes nothing. See [packages/mcp](packages/mcp/README.md).
- **Hub (hosted, early access).** `--upload` sends the report, and only the report, to the Billconcile hub
  (`BILLCONCILE_HUB_URL`, `BILLCONCILE_HUB_TOKEN`). The hub keeps run history and a revenue-at-risk dashboard (confirmed and potential kept apart, each open finding on one recovery path: before the invoice closes, confirm first, bill by hand, credit back; every number links to its findings; `GET /api/v1/exposure` returns the same numbers), emails new confirmed
  findings, and applies statuses set there to the next run. A run that fails before uploading is reported to the
  hub, a project that stops receiving reports raises a missing-run alert, findings that can still be fixed before
  the invoice closes are emailed once with their deadline (and shown on the overview), and alerts also go to Slack. See
  [apps/hub](apps/hub/README.md). Also opt-in: `--evidence <dir> --upload-evidence` stores the evidence packs in
  the hub (one per customer, checked against their SHA-256, never changed, every read audited). That sends those
  customers' usage events, which `--upload` alone never does. Optional, off by default: the **hosted scan**, where the hub scans Stripe itself.
  Live accounts connect through the Billconcile Stripe App (OAuth, read-only permissions the customer approves and can
  revoke in Stripe; the hub keeps only an encrypted refresh token); a pasted key is accepted for test mode only. See
  [apps/stripe-app](apps/stripe-app/README.md).
- **On a schedule.** [scheduled-reconciliation.yml](examples/revenue-assurance/scheduled-reconciliation.yml) runs it
  daily in GitHub Actions, keeps statuses between runs and opens an issue when new confirmed discrepancies appear.

See [examples/revenue-assurance](examples/revenue-assurance/README.md): four planted faults worth $300 under-billed
and $120 over-billed (confirmed), plus $180 of potential over-billing.

### Getting the data in

- **Write the ledger from your app** instead of exporting it: `createUsageLedger` (in `@billconcile/recorder`) appends
  one line per billable event, before it is sent, with the identifier you send. With the production send log beside
  it, `assure` matches records and requests by ID with no export query and no customer map. A crash between the two
  writes shows up as "never sent". `record()` resolves when the operating system has the line, which survives your
  process dying; pass `durable: true` (or call `ledger.sync()`) to force lines to the disk so they survive a power
  loss too. A write that fails rejects `record()`, and `flush()` after it.

  ```js
  import { createSendLog, createUsageLedger } from '@billconcile/recorder';
  const ledger = createUsageLedger({ file: 'logs/ledger-{month}.jsonl' });
  await ledger.record({ id, customer: 'acct_42', quantity: '1500' }); // then send it with identifier: id
  // billconcile.yml: assure: { ledger: "logs/ledger-{month}.jsonl", recording: "logs/usage-{month}.jsonl" }
  ```
- **Or export it from your database:** `billconcile ledger export --table usage_events` runs the `ledger sql` query
  read-only: Postgres in a read-only transaction (checked against a real Postgres 16), BigQuery after a free dry run that
  refuses anything but a single SELECT, Snowflake as one statement (both tested against the drivers' interfaces, not yet
  a live warehouse; `npm install @google-cloud/bigquery` or `snowflake-sdk`). For MySQL, `ledger sql` prints the query.
  Use a user with read access to that table only.
- **Customer IDs:** `billconcile customers suggest` compares your IDs with every field on the provider's customers
  (Stripe metadata, email, name; Metronome ingest aliases, external IDs) and prints the config line or writes the map.
  It prints field names and counts, never emails or names.
- **Stripe's refused events:** `assure.stripeMeterErrors: stripe` reads Stripe's meter error reports from the API (GET
  only) instead of a saved file.
- **Large exports:** the ledger is read from disk in chunks. A run without a send log sums rows while reading, so
  memory follows the number of customers: 5 million rows (242 MB) took 20 s and 196 MB.

### Several meters, price changes and discounts

- **Several meters** (input and output tokens, requests): `dimension: { key: event_name, plans: { api_tokens: tokens,
  api_requests: requests } }`, one plan per meter with its own provider link. Stripe reads one meter per plan;
  Metronome one billable metric per plan, and each event type's quantity from its own metric. Your ledger needs an
  `event_name` column. Each meter is priced on its own.
- **A price change during a period:** `priceChanges: [{ from: "2026-12-15T00:00:00Z", plan: v2 }]` (midnight UTC).
  Usage is split by event time and each part priced with the plan in force, as Metronome bills a rate change
  (verified in a sandbox: one invoice line per rate). Supported with Metronome and files; refused with Stripe, whose
  billing across a price change is not verified yet.
- **Agreed discounts:** `--customer-terms terms.csv` (`customer,discount_percent`) checks the invoices' discount lines
  against each customer's agreed percentage of their charges. A difference is **potential**, since a coupon may apply
  to some lines only.
- **Prepaid credit:** `--credits credits.csv` (`customer,balance[,expires_at]`, balance at the start of the period in
  major units) checks that invoices use the balance on usage charges, after discounts, up to the balance. More is
  `credit_overapplied` (revenue given away), less is `credit_not_applied` (the customer paid for covered usage). Both
  **potential**: credit granted during the period, or limited to some prices, can explain them.
- **Evidence packs:** `--evidence packs/` writes per customer a Markdown summary (usage by day, sent, counted, every
  invoice line, the differences) and a CSV of every event with its SHA-256. One customer per file, other customers' IDs
  masked: ready for a customer who disputes a charge. `--evidence-for acme` limits it to some customers.
- **Audit trail:** every report records what it was made from, so someone else (a controller, an auditor) can
  re-perform it: each input with its SHA-256 and record count (files by name, API reads by what was read, never a
  local path), the parameters (period, plan, rules, Billconcile version), control totals, and ties that check the
  per-customer rows add up to the totals. In `audit` in the JSON, an Audit section in Markdown, one line in the text
  report. A failing tie is shown, never hidden: don't rely on the report until it is explained.
- **Accuracy:** `npm run accuracy` measures Billconcile on generated billing months with planted faults and writes
  [docs/accuracy.md](docs/accuracy.md); CI fails if the results get worse.

### Out-of-order delivery, backfills and corrections

`billconcile record --delay-requests 2=3600` (or `"delayRequests": {"2": 3600}` on `/__billconcile/reset`) delivers a
request an hour late, so later requests overtake it. An event with `cancels: <identifier>` is a correction
(Stripe's meter event adjustment, which the recorder also records): it removes the earlier event's usage if it
arrives within `cancelWindowHours` (24 on the Stripe profile, from Stripe's docs, not yet confirmed in test mode)
and before the invoice cutoff. [examples/backfill-and-corrections](examples/backfill-and-corrections/billing-tests.yml)
covers the cases: which copy wins when delivery is reordered, gauges, the 35-day backfill limit, closed periods,
backfill re-runs inside and outside the dedupe window, and corrections that are on time, too late or after the
invoice closed.

### Import plans from Stripe

Instead of copying prices into the scenario file, import them:

```bash
npx billconcile stripe import --plan api=price_123 --base-price api=price_base   # or api=<lookup key>
```

It reads (GET only, test mode) each price, its meter and the optional flat base price, and writes the plans into
`billing-tests.yml`, creating it with a starter scenario if it does not exist. An existing file is edited in place:
comments, other plans and scenarios are kept, and so are settings a Stripe price cannot express (`rounding`,
`minimumCharge`, `maxBillableUnits`). A graduated price whose first tier is free is written as `includedUnits`.
Each plan gets its `stripe` link, so the drift check below works immediately. `--dry-run` prints the result
instead of writing it. Re-run it when a price change is intended, like updating a baseline.

The file is then left holding only what Stripe cannot know: what each customer should owe.

### Check for pricing drift

Plans in the scenario file are written by hand. If someone edits a price in the Stripe dashboard, every
scenario keeps passing against the old numbers. Link each plan to its Stripe price:

```yaml
plans:
  api:
    currency: usd
    includedUnits: 1000
    usage: { type: per_unit, unitPrice: "0.01" }
    stripe: { lookupKey: api_usage, basePrice: price_base }   # or { price: price_... }
```

`billconcile stripe drift billing-tests.yml` reads (GET only) those prices and the meter they bill from, and fails
when they disagree with the file:

- **Structure:** the price is metered, active and in the same currency. The meter is active, and its event name,
  aggregation and payload keys match what your app sends (the `eventsFile` `customerKey`/`valueKey`). The base
  fee matches `basePrice`.
- **Charges:** the usage charge is computed for the file's plan and for the Stripe price at 0, 1, a fraction, every
  tier boundary and its neighbours, and far above. Equivalent shapes agree (`includedUnits: 1000` equals a $0
  first tier up to 1,000); each quantity where they differ is listed.

```
✗ api → price_1Qx (meter mtr_1)
    ✗ usage charges differ at 4 of 11 quantities
        at 1001 units: file 0.01, Stripe 0.02
```

Exit code 1 on drift, so it can run in CI next to the scenarios. Recordings do not need to exist. `minimumCharge`
and `maxBillableUnits` are not part of a Stripe price and are listed as not checked. Both sides are priced by
Billconcile's engine, so this finds configuration drift, not differences in Stripe's own rounding.

It checks the test-mode catalog by default. To check the live catalog, use a restricted `rk_live_` key with read
access to Prices and Billing meters and pass `--allow-live-read`.

### Verify against Stripe test mode

`billconcile stripe probe` sends edge-case meter events to your Stripe **test-mode** account. It compares what Stripe records with this model and then cleans up. It reads `STRIPE_SECRET_KEY` and refuses live keys. A restricted `rk_test_` key is best. Results: [docs/stripe-verification.md](docs/stripe-verification.md).

## Pricing semantics

Applied in this order:

1. `maxBillableUnits` caps usage. Units above the cap are reported as `unitsOverLimit` and not billed.
2. The `includedUnits` allowance is subtracted. **Tiers measure the billable units left after the allowance.** If you want tiers to count from total usage, use a `$0` first tier instead.
3. Usage price:
   - **graduated:** each tier prices only the units that fall inside it.
   - **volume:** the tier that contains the total prices *all* units. Bounds are inclusive.
   - Tier flat fees are charged only when billable units are greater than 0.
4. `baseFee` is added.
5. Each line is rounded to minor units separately (`half_up` by default, `half_even` optional).
6. `minimumCharge` adds a top-up line if the subtotal falls short.
7. `credits` are applied last. The total never goes below 0.

Money math uses an isolated `decimal.js` instance and never uses floats. Every invoice line includes `exactAmount` (before rounding).

## Not yet supported

- **Mid-cycle plan changes on Stripe (upgrade/downgrade proration).** Deliberately deferred: proration and metered-usage behavior on price changes is platform-specific, so it will be modeled after verifying against a Stripe sandbox instead of guessing. Metronome rate changes are supported (`priceChanges`).
- **Prepaid credits and commitments** are shown as amounts on the report, not checked against a balance.
- **Carrying tiers across meters or price periods:** each part is priced on its own.
- **Testing your application's event emission.** Scenarios currently describe the events directly.

## Layout

```
packages/
  pricing-engine/   deterministic pricing calculator
  core/             meter semantics, scenario schema/runner, baselines, reports (`/browser` entry has no Node deps)
  cli/              `billconcile` binary (commander)
  github-action/    GitHub Action (bundled to dist/index.cjs; committed)
apps/website/      marketing site + in-browser playground (Vite; `npm run site`)
examples/basic-usage/   billing-tests.yml + billing-baseline.json
examples/edge-cases/    17 P0 edge cases (retries, replays, collisions, DST, leap years, rounding)
examples/metronome-rules/     13 Metronome ingestion rules (future limit, batches, IDs, no backfill)
examples/metronome-tutorial/  9 scenarios for Metronome's tutorial app, with IDs from its own generator
examples/vbilling/            12 failure-handling scenarios from vBilling, a production Metronome pipeline
examples/recorder-demo/       a small app whose real Stripe requests are recorded and asserted on
docs/coverage-audit.md  scenario coverage audit and remaining gaps
docs/reference-integrations.md  what the three reference repositories showed, with findings
docs/reference-runs.md          real integrations run against Billconcile and reconciled with assure (examples/reference-runs)
docs/stripe-verification.md  results of `billconcile stripe probe` against Stripe test mode
docs/metronome-verification.md  what was checked in a Metronome sandbox: late events, tiers, rate changes, two meters
packages/stripe/   Stripe client (test mode; live read-only with --allow-live-read) and probe
packages/metronome/ Read-only Metronome client: usage totals and invoices for `assure`
packages/recorder/ records the usage requests an app sends, for `eventsFile`
.github/workflows/ci.yml  tests, bundle freshness check, runs the action on the example
```

## Develop

```bash
npm install
npm test          # vitest; runs against sources, no build needed
npm run coverage  # the same with coverage; fails below 94% of lines or 80% of branches
npm run build     # tsc project references
npm run test:live # read real provider sandboxes and check the response shapes Billconcile depends on
                  # (STRIPE_SECRET_KEY test key, METRONOME_API_TOKEN, LAGO_API_KEY + LAGO_API_URL; each optional)
HUB_TEST_DATABASE_URL=postgres://... npx vitest run apps/hub   # the hub's tests on a real Postgres
```

`packages/core/test/invariants.test.ts` checks properties over 150 generated billing months (a consistent month has
no findings; row order changes nothing; a send log copied too early never creates a confirmed loss; one customer's
data never changes another's findings; confirmed never includes potential).

Requires Node 22 or newer.

## Contributing and licence

How to report a wrong finding, work on the code and send a change: [CONTRIBUTING.md](CONTRIBUTING.md). Security
problems: [SECURITY.md](SECURITY.md). Changes between versions: [CHANGELOG.md](CHANGELOG.md).

MIT ([LICENSE](LICENSE)), except the hub's single sign-on and directory sync in `apps/hub/src/ee/`, which are under the
Business Source License 1.1 and loaded only when you configure them ([apps/hub/README.md](apps/hub/README.md)).
