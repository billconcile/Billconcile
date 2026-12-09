# Revenue assurance: `billconcile assure`

Reconcile the usage your application recorded with what was sent, what the provider counted and what it invoiced, for one billing period, and get each discrepancy with a stable ID, a confidence, a priced impact, its evidence and how to recover it. Read-only. Worked example: [examples/revenue-assurance](../examples/revenue-assurance/README.md).

## Start without a config: `billconcile scan`

```bash
npx billconcile scan              # the past year of Stripe meters against finalized invoices
```

Reads Stripe (GET only; a test key, or a restricted `rk_live_` key with `--allow-live-read`) and finds usage the
meters counted but finalized invoices did not bill, and meters that went silent. `--days n` sets the window;
`--upload` sends the findings to the hub (one report per currency; never the key). `billconcile drafts` lists
Stripe's draft invoices and the time left before Stripe finalizes each.

For the full reconciliation against your own records, set up a config with `billconcile init` and run `assure`:

## `billconcile assure`

> **Guides:** quick starts for Stripe and Metronome, exporting usage (with SQL), mapping customer IDs, the config
> reference, running it daily, the production send log and troubleshooting are on
> [billconcile.com/guides](https://billconcile.com/guides/) (source: `apps/website/guides/`).

`assure` reconciles four layers of the same usage for one billing period and lists each discrepancy it finds with a
stable ID, a confidence, a priced impact and its evidence:

1. **usage**: your ledger (`--ledger`: see [Your usage ledger](#your-usage-ledger), plus optional `id` and `billable` columns)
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
  computes an amount or raises a confidence, and it changes nothing. See [packages/mcp](../packages/mcp/README.md).
- **Hub (hosted, early access).** `--upload` sends the report, and only the report, to the Billconcile hub
  (`BILLCONCILE_HUB_URL`, `BILLCONCILE_HUB_TOKEN`). The hub keeps run history and a revenue-at-risk dashboard (confirmed and potential kept apart, each open finding on one recovery path: before the invoice closes, confirm first, bill by hand, credit back; every number links to its findings; `GET /api/v1/exposure` returns the same numbers), emails new confirmed
  findings, and applies statuses set there to the next run. A run that fails before uploading is reported to the
  hub, a project that stops receiving reports raises a missing-run alert, findings that can still be fixed before
  the invoice closes are emailed once with their deadline (and shown on the overview), and alerts also go to Slack. See
  [apps/hub](../apps/hub/README.md). Also opt-in: `--evidence <dir> --upload-evidence` stores the evidence packs in
  the hub (one per customer, checked against their SHA-256, never changed, every read audited). That sends those
  customers' usage events, which `--upload` alone never does. Optional, off by default: the **hosted scan**, where the hub scans Stripe itself.
  Live accounts connect through the Billconcile Stripe App (OAuth, read-only permissions the customer approves and can
  revoke in Stripe; the hub keeps only an encrypted refresh token); a pasted key is accepted for test mode only. See
  [apps/stripe-app](../apps/stripe-app/README.md).
- **On a schedule.** [scheduled-reconciliation.yml](../examples/revenue-assurance/scheduled-reconciliation.yml) runs it
  daily in GitHub Actions, keeps statuses between runs and opens an issue when new confirmed discrepancies appear.

See [examples/revenue-assurance](../examples/revenue-assurance/README.md): four planted faults worth $300 under-billed
and $120 over-billed (confirmed), plus $180 of potential over-billing.

## Your usage ledger

`billconcile assure` compares the usage your application recorded with what the provider counted and
invoiced, customer by customer. The ledger is CSV with a header (`customer`, `quantity`, optional `timestamp`; common
aliases accepted), tab-separated (as `mysql --batch` writes it) or JSON Lines; columns with other names are mapped
with `ledgerColumns` (below). `billconcile ledger check` reports problems in a ledger before the first run.

## Getting the data in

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

## Several meters, price changes and discounts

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
  [docs/accuracy.md](accuracy.md); CI fails if the results get worse.
