# Changelog

Changes that matter to someone using Billconcile: the CLI, the packages, the report format and the hub. Versions
follow [semantic versioning](https://semver.org/); before 1.0, a minor version may change behaviour.

## 0.2.0

### Security

- **The hub serves this machine only, unless told otherwise.** It listens on `127.0.0.1` (it listened on every
  interface before), and `compose.yaml` publishes it on `127.0.0.1` (it published on every interface). A local hub
  also refuses requests for another host name (DNS rebinding). **Breaking:** a hub that other machines reach (Render,
  a server behind a proxy, a tunnel) must now set `HUB_REMOTE_ACCESS=1`, which requires an https `HUB_BASE_URL`; it
  refuses to start otherwise. `render.yaml` sets it. New: `HUB_HOST`, `HUB_PUBLISH_ADDRESS` (compose).
- **Request limits.** API calls and uploads per project (whichever of its tokens is used), failed API tokens per
  client address, and exports, hosted scans, settings and account changes per person or organization, with 429 and
  `Retry-After`. Kept in Postgres and shared across hub processes (migration `036_rate_limit_counters.sql`); each can
  be changed with `HUB_RATE_LIMIT_<NAME>`.
- **The logger sanitizes every field.** Structured log fields are written only if their name is on an allowlist and
  their value fits its kind; nested objects, arrays and errors are handled the same way. More credential formats are
  recognized in error text (Resend, Google, Microsoft, JWTs, database URLs, private keys, Slack webhooks, encryption keys).
- **Credential encryption.** Slack webhooks are now encrypted bound to their channel, like Stripe credentials;
  `rotate-keys` rewrites older ones. A key that is not random enough is refused. At start, the hub says how many stored
  credentials its keys cannot decrypt.
- **Account deletion** runs in one transaction (a failure leaves everything as it was), and can also remove the text
  of your comments. **Ownership transfer** (Settings → Ownership): an owner can now hand an organization to another
  admin or member, which an owner must do before deleting their account. Admins can remove the text of a comment
  that holds personal information. One owner per organization is now enforced by the database (migration
  `037_account_privacy.sql`). Expired sign-in links are purged daily.
- **Backups:** `scripts/backup/backup.sh` (encrypted, with a manifest and retention) and `scripts/backup/restore.sh`
  (into an empty database, then `verify-restore`), tested end to end in CI. See `docs/security/BACKUP_AND_RECOVERY.md`.
  The database password goes to `pg_dump`, `psql` and `pg_restore` in the environment, never on a command line, where
  other users of the machine could read it.
- **A Stripe form key can no longer change the process that reads it.** A meter event whose form keys were
  `__proto__[x]` or `constructor[prototype][x]` set a property on every object of the process that decoded it: the
  recording server, the in-process recorder (your test process) and `createSendLog`. Such keys are now kept as
  data. 0.1.0 has this too. A recording server on 127.0.0.1 could be reached this way only from the same machine;
  one started with `--host` beyond it takes usage requests from anyone who can reach the port.
- **Hub: a passkey counts for an organization's sign-in rule only once that organization approved it.** Adding a
  passkey needs only an email confirmation, so whoever could read a member's mailbox could add a passkey of their
  own and meet a "passkey" rule (or, as the owner, "single sign-on only"). A passkey now counts where an admin
  approved it (Settings → Security, while the organization requires passkeys or single sign-on), where the admin
  turning the rule on had just used it, where it was added in a session opened by that organization's single
  sign-on, or when it was added just after using an approved passkey. A member whose passkey is waiting is told so.
  Adding or removing a passkey sends the person an email. Migration `038_passkey_trust.sql`: existing passkeys are
  not approved by it, so with a passkey rule already on, an admin approves them once. An admin who loses their only
  approved passkey needs another admin to approve the replacement: keep a second approved passkey or a second admin.

### Fixed
- **A wrong quantity was written as a resend under the same identifier**, which the provider drops as a duplicate
  (or, where identifiers are not compared, counts on top). It is now an amendment for Orb and, for other
  providers, a line to do by hand with the difference to send under a new identifier.
- **Hub: amounts kept apart by confidence and direction.** The Customers page added confirmed and potential findings
  into one "open impact" and netted not billed against over-billed (a customer 120.00 confirmed and 180.00 potential
  over-billed showed −300.00); it now has a column for each, and counts this period only, as the page says. The close
  page's ageing table added not billed and over-billed into one "confirmed amount"; the overview's "fixable before
  invoice close" added both directions too. The overview now shows potential over-billing, which it left out.
- **Hub: a potential finding's next step** is "Confirm with the provider", not the credit or charge it would need
  once confirmed, on the overview, the issues list and the ticket text.
- **Hub: the finding page** said "Your data proves this difference" twice.
- **Recorder: a request the provider cannot read no longer breaks the test's billing checks.** After a Metronome
  body wrapped in an object, an Orb or Metronome event without a timestamp, a Polar or Lago body without its events,
  or text that is not JSON, `/__billconcile/bill`, `/__billconcile/expect`, `recorder.bill()` and a scenario reading
  the file stopped with an error for the whole session. The request is now listed as not counted, with the reason;
  its line in the file carries `"unreadable"`. A file without that mark is read as before.
- **Recorder: a Stripe timestamp must be whole unix seconds.** An ISO-8601 timestamp on a v1 meter event was
  answered 200 and billed, so a test could pass on a request Stripe refuses. It now gets a 400 and is not billed,
  like milliseconds and fractions, and the message says what Stripe takes (it said the timestamp "must be ISO-8601
  with a timezone"). From Stripe's API reference; the format was not measured. v2 requests keep ISO-8601.
- **A gap in the send log is no longer a confirmed loss.** `assure` reported an event that your ledger had and the
  send log lacked as "Confirmed · never sent", even when the provider had counted it. The send log is written after
  each request and can miss lines (a crash, a failed write, a sender that does not log). Such an event is now
  confirmed only as far as the provider's count, or the invoice, is short by it too; when the provider counted
  everything, nothing is reported as lost and a warning names the gap; when the count is short by less than the
  missing events, they are potential. With a send log and nothing from the provider, the result is unchanged. An
  invoice counts as such evidence only when its usage lines carry quantities and lie inside the period: a
  month-to-date draft read for one day, or an invoice that shows amounts without quantities, changes nothing.
- **Pricing by dimension, or a price change in the period: discounts, credits and commitments are checked once, on
  the whole invoice.** Each value's part of the run saw only its own usage lines, so `--customer-terms` and
  `--credits` compared an agreed discount or a credit balance with no discount or credit lines at all, once per
  value. They, credit notes and postpaid commitments are now checked once per run against the invoices as issued, and
  their findings carry no value.
- **With a customer map, a customer's plan read from Metronome, Lago, Orb or another provider's invoices is used.**
  It was stored under the provider's customer ID and looked up under yours, so the customer was priced with the
  default plan. (Stripe's were already translated.)
- **A send log that cannot be read stops `assure` and `ledger check` with a message**, not a stack trace.
- **Stripe's 100-character identifier limit is applied to the identifier sent.** An event sent without one, and a
  cancellation, are known inside Billconcile by an id that holds the send log's path; in a long path that id was
  measured and the event reported as refused. A Metronome event without `transaction_id`, or an Orb event without
  `idempotency_key`, is now refused in the bill as it is in the recorder's reply.
- **A recording is judged by its own provider's rules.** A Metronome, Lago, Orb, OpenMeter or Polar recording read by
  a file with no `meter.profile` was judged by Stripe's rules. The provider is now taken from the recording, and a
  `meter.profile` naming another provider is an error (in `run`, in the recorder's `/bill` and `/expect`, and in
  `assure`, where an unset profile means Stripe).
- **Lago: a batch holding a repeated `transaction_id` is refused whole in the bill too.** The recorder answered 422,
  as Lago does, but the bill still counted the other events of that request.
- **A recording with several sessions is not read as one.** Each `reset` is a separate account; read together, the
  sessions showed duplicates that never happened. `eventsFile` now needs `{ path, session }` for such a file. `assure`
  and `ledger check` take `--recording-session <name>` (or `assure.recordingSession`). A send log holding requests
  for two providers is read for the run's provider (`meter.profile`), with a warning naming what was left out.
  Without `meter.profile`, `assure` judges a recording by the rules of the provider it was sent to (with two, the
  one `--usage-from` or `--invoices-from` reads), as `eventsFile` does.


- **Requests to billing providers have time limits.** A Stripe, Metronome, Lago, Orb, OpenMeter, Polar, Chargebee or
  3scale server that accepted a connection and never answered, or stopped part-way through an answer, used to hang the
  run for ever. Each request now has 60 seconds to answer completely (`timeoutMs`), and a read with its retries and
  waits 180 seconds in all (`deadlineMs`); both are options of `StripeClient`, `MetronomeClient` and the provider
  clients, which also take an `AbortSignal` (`signal`). A timeout is an `HttpTimeoutError` and a cancelled request an
  `HttpAbortError` (both from `@billconcile/core`), no longer a "Network error". Writes are still sent once: a write
  that times out says it may or may not have been applied.
- A retry no longer waits longer than its deadline allows: when the wait Stripe asks for (`Retry-After`) would use up
  the rest, the last answer (the 429 or 503) is reported at once.
- `StripeClient` removes its own key or OAuth access token from every error, whatever the token looks like (before,
  only text shaped like `sk_…`/`rk_…` keys was removed).
- The hub's own outbound requests (Slack, email, Google and Microsoft sign-in, WorkOS), the CLI's upload to the hub,
  the MCP server and the GitHub Action have time limits too.
- **Amounts are exact or refused, never rounded.** Minor-unit amounts are JSON integers, exact up to
  9,007,199,254,740,991. Sums that passed that (many large findings or customers) were rounded silently; so were
  BIGINT values and SQL sums read by the hub. Now every sum is checked and every value read from a provider or the
  database is converted exactly, and anything out of range is an error that names the amount
  (`MinorUnitRangeError`). The hub refuses a report whose amounts do not fit when added up. `calculateInvoice`
  refuses a whole number above 2^53 − 1 passed as a JavaScript number (pass it as a decimal string, which is exact
  at any size). Results for amounts within the range are unchanged, and so is the format of reports and of the API.
- **Hub: a passkey's signature counter can no longer go backwards.** Two sign-ins with one passkey at the same moment
  could leave the older count stored. The counter is now only ever raised, in one statement; both sign-ins succeed.
  A passkey removed while its sign-in is being verified no longer signs anyone in.

- **Every provider adapter reads money by one rule.** Lago, Chargebee and Polar amounts (integer cents in JSON) went
  into the comparison as they were parsed: a fraction, a `null`, or a number past 2^53 − 1 (already rounded by the
  time it is parsed) was carried along. They are now checked where they are read, like Orb's and OpenMeter's decimal
  strings and Stripe's and Metronome's integers: exact, or the run stops and names the invoice and line. Lines and
  invoices that each fit but add up past the limit stop the run too, in the adapters and in the invoice checks.
- **Two invoices are duplicates only if they bill the same thing.** The duplicate-invoice check matched on currency,
  quantities, amounts and periods: two subscriptions, or two products, billed the same amount for the same period
  were reported as one invoice and a duplicate, and the second was left out of every other check. The match now also
  needs the same price on each line (`priceRef`) and the same subscription. Normalized invoices have a new optional
  `subscription` field; the Stripe, Metronome (contract), Lago, Orb, Chargebee and Polar readers fill it, and an
  `--invoices` file may. A match between invoices that name neither a subscription nor the price of their usage lines
  is still reported, but the finding's method and a warning say it rests on amounts alone.
- **Hub: a scheduled job that outlives its lease can no longer release another instance's lease.** A job was released
  by its name alone, so an instance that stalled past its lease, then finished, cleared the lease of the instance
  that had taken the job over, and a third could start the job beside it. Each claim now writes a token
  (migration 034) and only the holder of that token can renew or release the lease or record the outcome. A running
  job renews its lease, so a job slower than its lease is not started twice; a job is told (an `AbortSignal`) when it
  has lost its lease.
- **MCP server: requests to the hub cannot hang or grow without bound.** One limit covers a whole request, a stalled
  answer included (`BILLCONCILE_HUB_TIMEOUT_MS`, default 30000), and an answer larger than
  `BILLCONCILE_HUB_MAX_RESPONSE_BYTES` (default 64 MiB) is refused instead of read into memory. A failed read of the
  answer, and an error message the hub echoes, can no longer show the token.
- **Usage ledger (`createUsageLedger`): `flush()` no longer hides a failed write.** It resolved even when earlier
  writes had failed. It now rejects with `UsageLedgerWriteError` (each failure is reported once). After a write that
  was cut short, the next line starts on a new line, so the fragment cannot swallow the record after it.

### Added
- **Hub: CI uploads without a stored token.** A GitHub Actions or GitLab CI job shows the hub the short-lived ID
  token its CI gives it and gets a project token that ends after 30 minutes, so no long-lived token sits in CI
  variables. An admin trusts a repository, and optionally a branch, tag or environment, for a project (Settings → API
  access); the job sets `BILLCONCILE_HUB_PROJECT` to that project's id and leaves `BILLCONCILE_HUB_TOKEN` unset, and
  `--upload` does the exchange (`POST /api/v1/ci/token`). The hub checks the token's signature against the CI
  provider's published keys, its issuer, audience (the hub's own address) and expiry, and reads only the named
  project's rules, so a rule another organization wrote for the same repository neither receives the upload nor
  blocks it. The repository's and its owner's ids are fixed at the first upload; a GitLab rule naming a branch
  needs it protected, and one naming only an environment needs a protected environment (a job on any branch can
  name an unprotected one); a GitHub rule naming an environment must name the branch too. Self-managed GitLab and GitHub Enterprise Server: `HUB_CI_ISSUERS`. Migration
  `039_ci_trust.sql`. Tested against faked issuers; not yet run from a real GitHub or GitLab job.
- **Usage summed in the warehouse.** `ledger sql --totals` and `ledger export --totals` write and run a query that
  sums per customer (and pricing dimension value) in the database, so the usage rows never leave it. `assure
  --ledger` reads the result and gives the same totals and findings as from the rows, exact repeats included (still
  potential, never confirmed). For meters that sum or count, with the customer in one column and the quantity in one
  column, optionally times or divided by a number; other mappings are refused with the reason. `--customers
  <ids...>` and `--customers-from <report.json>` export only named customers' rows: the detail behind the findings.
  The Postgres query runs in the tests against an embedded Postgres; BigQuery and Snowflake share its shape and
  have not been run against a live warehouse.
- **`ledger provider-sql`**: the query that reads what the provider counted, per customer, from the provider's own
  export in your warehouse (Stripe Data Pipeline, Metronome data export, Orb data export), for `--provider-usage`.
  Written from each provider's documentation, and each query says so; not run against a real export.
- **Corrections shaped for the provider's own fix.** For Orb, `--corrections` writes `backfill.jsonl` (events
  older than the grace period, as backfills of at most 31 days per customer) and `amend.jsonl` (events counted with
  the wrong quantity), and writes duplicates as deprecations. For Metronome it writes `preview.jsonl`: the missing
  events as bodies for the preview endpoint, to price a draft invoice before anything is sent. Recovery advice names
  Stripe's invoice revision and Metronome's void-and-regenerate where an invoice has closed. `CORRECTIONS.md` lists
  the provider's tools with their limits and sources. From documentation; not sent to a sandbox. Billconcile still
  sends nothing.

- **`billconcile explain [id] -r report.json`**: one finding of a saved report in full (what happened, how sure, the
  amount and its calculation, the evidence, what to do), from the first characters of its ID; without an ID, the
  findings one line each. Reads the file only.
- **What the terminal shows of `assure`.** `--customer <ids...>` prints only those customers' findings, `--summary`
  the totals and causes only, and `--limit n` caps the findings printed per cause (default 20, `0` for all). Files,
  the upload and the exit code still cover every customer. A report with open findings ends with `Next:`, the flags
  worth running that this run did not use.
- **Hub.** The Integrations page writes its config, keys and daily workflow for the provider picked (all eight). A
  finding page offers the finding as Markdown for an issue tracker, and links a confirmed bill-by-hand or credit
  finding to the customer in the Stripe Dashboard. The Customers page sorts, searches and shows invoiced minus
  expected.
- **`ledger check`** names a number column it did not pick because it is named like money (`amount`), and how to use
  it if it counts usage.
- **Recorder: what was sent.** `GET /__billconcile/requests` (in process, `recorder.journal()`) lists every usage
  request of the session and what happened to it: recorded, refused, lost, replayed, or a fault that kept it from the
  provider, with its status, arrival time, customers and the body as sent; filtered by `customer`, `outcome` and
  `limit`. `GET /__billconcile/requests/unmatched` lists the requests that were not usage requests.
- **Recorder: the route a near miss meant.** A request a few characters from a usage request, or sent with the wrong
  method, gets a 404 that says which: `Did you mean POST /v1/billing/meter_events?`.
- **pytest plugin and Python client** (`clients/python`, package `billconcile-recorder`, standard library only; not on
  PyPI yet). Each test gets its own session as the `billconcile` fixture, faults from
  `@pytest.mark.billconcile(lose_responses=[2])`, `assert_billed` failing with Billconcile's report, and a failure when
  its code sent a request that is not a usage request. It starts a recording server for the run from
  `billconcile_config`, or uses the one the run is under.
- **Go client** (`clients/go`, standard library only; not tagged yet). `billconcile.Main` in `TestMain` starts a
  recording server for the run, or uses the one the run is under. `billconcile.Start(t, WithFaults(...))` gives each
  test its own session, `AssertBilled` fails with Billconcile's report, and the test fails at cleanup when its code
  sent a request that is not a usage request.
- **`useRecorder` for Node test suites** (`@billconcile/recorder`): one recorder per file, reset before each test
  through the framework's `beforeEach`, and `assertBilled`, which throws `BillingAssertionError` with the report.
- **`assertSent` / `assert_sent` / `AssertSent`** (Node, Python and Go): how many usage requests a test sent, for a customer or with an
  outcome, like a mock server's `verify(exactly(n))`. A wrong count lists every request the test sent.
- **The recording server as a container** (`packages/recorder/Dockerfile`, not published yet): listens on 0.0.0.0
  with the control token required, reads the scenario file from `/config`, writes to `/recordings`, and reports its
  health. docs/recorder.md has a Testcontainers recipe (checked with testcontainers-python 4.15).
  `scripts/verify.sh recorder-image` builds it and checks it end to end, with Docker or Podman.
- **Recorder: sessions for parallel tests.** Every recorded line carries its session's label. A test names its own
  session in the base URL (`$BILLCONCILE_RECORDER_URL/session/<name>`) or with `X-Billconcile-Session`, and gets its
  own identifiers, fault numbering and clock.
- **Recorder: `Idempotency-Key`.** A Stripe request repeated with the same key and body gets its first successful
  answer again and is not ingested twice; a refused request saves no answer, so its retry is judged again. As Stripe
  documents for idempotent requests (not measured for meter events).
- **Recorder: `--forward http://127.0.0.1:<port>`** passes requests that are not usage requests to a mock on the
  same machine instead of answering 404. Only local addresses are accepted.
- **`createRecorder`: `reset()`, `bill()` and `expect()`**, with `billing: { file }`, for assertions in a Node test
  with no server. `/expect` and `expect()` take `credits`, `meter` and `eventName`.
- **Several meters in one file:** `dimension: { key: event_name, plans }` lists meters beyond `meter.eventName`. A
  check of one meter leaves the others' events out, and `/bill` returns them under `meters`.
- **Baselines keep event counts** (counted, duplicate, rejected, …) per scenario. A change in a count is a
  regression even when no total moved. Baselines written before this still compare, on totals.
- **The send log records Stripe's v2 API** (`/v2/billing/meter_event_stream`, `/v2/billing/meter_events`), one line
  per request, and `assure` reads it. The recorder does not simulate v2.
- **`billconcile providers <name>`** says what the recorder answers in that provider's place, what it does not
  simulate, and whether that was measured.


- **Metronome contracts in `assure`.** With `invoices: metronome`, each customer's contracts are read (one more
  read-only query, `POST /v2/contracts/list`, approved under rule 2). An overwrite, multiplier or tiered override on
  the plan's product, or on one of its tags (read from the product only when an override uses tags), that covers the
  period becomes the customer's price. An override Billconcile cannot model makes the
  price unknown (new report input `priceUnknown`): price comparisons become *investigate* and amounts priced with the
  plan are left out, so a contract term is never reported as a confirmed loss. That includes an override on a product
  when the plan names no `metronome.product`, and any override in a run priced by dimension or across a price
  change, where the contract is read against every plan of the run. Prepaid commits and credits become
  the balances that applied-commit lines are checked against (`--credits` still replaces them). Read from
  Metronome's API reference, and checked end to end in a sandbox (`scripts/verify.sh metronome-contracts`):
  overrides, a credit, and a prepaid commit across a finalized invoice and the next period's draft.
- **Metronome postpaid commitments.** When a minimum-spend commitment's term ends in the period, the true-up billed
  is checked against the commitment less the usage in its term (usage lines on its product that end by the term's
  end; a line that runs across the term's end leaves it unchecked, and the report says so); a missing or wrong true-up is a potential
  `commitment_shortfall` finding (new report input `commitments`). A commitment's "applied" line, which is not in
  the invoice total, is no longer read as a credit. Checked end to end in a sandbox, with and without a true-up.
- **Stripe credit notes.** Read from each invoice's `pre_payment_credit_notes_amount` and
  `post_payment_credit_notes_amount` (never the credit notes API) into the new invoice field `creditNotesMinor`.
  Shown as a `credit_note` finding to investigate, and named on any over-billing finding for the same customer.
  Checked end to end in test mode (`scripts/verify.sh stripe-credit-notes`).
- `billconcile assure --help` lists `--customer-terms`, `--credits`, `--evidence-for` and `--upload-evidence` under
  "Less common options"; a test keeps every less common option listed.
- `createUsageLedger({ durable: true })` forces each line to the disk (fsync) before `record()` resolves, and
  `ledger.sync()` does it on demand. Without either, `record()` resolves when the operating system has accepted the
  line: that survives the process dying, not a power loss. The package README says what survives which crash.
- `billconcile record --control-token <token>` (or `BILLCONCILE_RECORDER_TOKEN`; `controlToken` in
  `startRecordingServer`): the control endpoints (`/__billconcile/*`) then need `Authorization: Bearer <token>`. A
  command run under `record` gets the token in `BILLCONCILE_RECORDER_TOKEN`.
- **Delete your own hub account** (Account → Delete your account): your sign-in, sessions, passkeys, linked accounts
  and security history go; what you did in organizations stays without your name. Refused while you own an
  organization: transfer ownership or delete it first (see Security, above). Migration `035_account_deletion.sql`.
- The hub's retention purge also removes failed-run messages and unusual-usage alerts past the organization's
  retention.
- **One-off charges on invoices** (new category `unexpected_charge`): a Stripe invoice item or an OpenMeter manual line
  on an invoice that bills your plan's usage is reported to investigate, with its amount. It may have been agreed (a
  setup fee, services), so it is never counted as exposure. Stripe's proration lines are the subscription's own and are
  not reported; nor is a charge on an invoice in another currency than the plan's, which is reported as a whole.
- **Billed usage your records mark as not billable** (new category `non_billable_usage`): an event your ledger holds
  with `billable = false` (a failed job, internal traffic) that the provider counted is now a confirmed finding. It
  was reported before as `not_in_ledger` to investigate, which said the event was missing from your records.
- **`STRIPE_API_URL` and `METRONOME_API_URL`** send the CLI's Stripe or Metronome requests to another address (a proxy,
  a local stand-in), as `ORB_API_URL` and `LAGO_API_URL` already do; the CLI says so on stderr. Both clients now
  refuse an address that is not https (plain http only for localhost) before sending the key.
- **Identifiers shared across meters** (Stripe and Metronome profiles, new meter setting `identifiersAcrossMeters`):
  an event for another meter in the send log now takes its identifier, so a later event of this meter that repeats it
  is reported as dropped (missing usage). Before, it was reported as billed but not in the ledger. Stripe's
  account-wide identifiers are verified in test mode, across customers and across meters.
- **Provider rules provenance table** (`docs/provider-rules.yaml`, `providerRules()` in `@billconcile/core`, `npm run
  provenance`). One row per provider rule Billconcile models: the modelled value, the meter field that overrides it,
  the verification level (experiment, provider source, provider docs, per account, none), the sources (recorded run,
  documentation URL, repository at a commit) and the date last checked. Generated from the provider matrix; a test
  fails when they disagree and when a rule claims evidence it does not carry. Documentation claims re-read on
  2026-12-08.
- **Provider matrix: Stripe, Metronome, Lago and Orb filled in** from their documentation (read 2026-12-09) and a
  second run against Lago v1.57.0 (`examples/reference-runs/lago-rules/run-live.sh`,
  `docs/open-source-verification.md`). Measured on Lago: no limit on a `transaction_id`'s length, the same ID refused
  on a second metric of one subscription, no way to change or delete a sent event, and usage sent after a period was
  billed counted nowhere (the invoice, `past_usage` and the open period all unchanged). Measured in Stripe test mode:
  an identifier already used on another meter is refused, and so is one longer than 100 characters. Measured in a
  Metronome sandbox: a `transaction_id` already used for another billable metric is dropped, 128 characters accepted
  and 129 refused, 23 hours ahead accepted and 25 refused, and a negative value subtracted. Documented, not measured:
  Stripe's 24-hour limit on cancelling; Orb's grace periods, negative values, and deprecating or amending an event.
  Still unknown, and said so: cancelling an event in Metronome, batches and identifier length in Orb.
- **Metronome ingest probe** (`scripts/verify/metronome-probe.mjs`, the `metronome` check of `scripts/verify.sh`)
  checks nine rules, up from five; it needs the fixture's second billable metric.
- **`billconcile stripe probe` has four more cases**: one identifier sent to two meters, identifiers of 100 and 101
  characters, and cancelling an event with a meter event adjustment. Test mode only, as before; it now makes a second
  meter and needs write access to meter event adjustments. All 15 cases matched Stripe on 2026-12-09
  (`docs/stripe-verification.md`).
- **Provider check jobs** (`docs/provider-checks/`): scheduled jobs for an AI agent with web access that compare the
  provider model with each provider's documentation, changelog and source (weekly, monthly, quarterly), with the URLs,
  what to look for, the quote seen last, what would count as a contradiction, and a prompt and report format. Read
  only, public pages only. A test fails when a rule has no job or a job states a value other than the one modelled.
- **Identifier scope across meters** is now a matrix fact for every modelled provider. Stripe's
  (`identifiersAcrossMeters: true`) is verified: its docs give no scope, and the probe sent one identifier to two
  meters (the second was refused). Lago, Orb, OpenMeter and Polar deduplicate across meters while their profiles
  compare within each meter; each says so as a `model_gap`.
- **Pricing engine review** (`docs/pricing-engine.md`). Property-based tests (fast-check, dev only) compare thousands
  of generated invoices with an independent exact oracle. `calculateInvoice` now checks its invariants on every
  invoice (total = sum of lines, total never negative, credit applied ≤ credit available, billable ≤ capped ≤ total
  usage) and throws instead of returning a broken one.
- `npm run test:reference`: a detection-accuracy suite that injects billing faults into synthetic PostHog,
  Trigger.dev and QuestDB usage and scores the findings against an independent billing oracle
  (`docs/testing/reference-workloads.md`).

### Changed
- **Hub: clearer pages, after a design review.** The hub says *issue* and *reconciliation* everywhere (it used to mix
  in "finding", "discrepancy" and "run"); alert emails follow, so subjects now read "3 new confirmed billing issues".
  Amounts carry no plus or minus sign: the direction is a word (not billed, over-billed, less, more). Billing periods
  are written by name ("January 2026"). The overview adds confirmed money not billed as a share of invoiced, what
  changed since the reconciliation before, and what was recovered. **Settings is now one page per subject**
  (Organization, Members, API access, Alerts, Review rules, Stripe scan, Data): bookmarks to `/settings#tokens` and
  the like land on the first page, and the forms' addresses are unchanged. On a phone the navigation is a menu, the
  decision on an issue sits under its recommended action, and wide tables no longer widen the page. Addresses, the
  API, CSV columns and the report format are unchanged.

- **Orb: an old event is no longer written to `resend.jsonl`.** Orb refuses events older than its grace period on
  normal ingestion, so those are now in `backfill.jsonl`.
- **One spelling for prices.** `billconcile drift --from stripe` and `billconcile import --from stripe` (with
  `--base-price`) run the same code as `stripe drift` and `stripe import`, which stay as aliases; advice and set-up
  text use the first.
- **`init` marks what you must fill in** with `# PLACEHOLDER`, and `assure` refuses a config that still has one (or
  `eventName: your_event_name`), naming each line, instead of pricing a run with a made-up price.
- **Shorter terminal report.** The provider's note about correcting a finalized invoice is printed once, not under
  every finding. With fewer than 20 events, delivery is described by counts and the slowest event ("1 of 7 events
  took longer than..."), not by a 95th percentile, in the CLI and the hub.
- 3scale is listed with the other providers in the README, the provider matrix and the hub.
- **`billconcile record` fails a run whose code sent requests that are not usage requests.** They were answered 404
  and the run passed, so a usage request sent to the wrong path went unnoticed when the app swallowed the error. Now
  `record` exits 1 when the command succeeded, listing them with the route each likely meant. `--allow-unexpected`
  restores the old behaviour; requests passed to `--forward` do not count.
- **The recorder answers as the provider does. Breaking for tests that relied on a 200.** Stripe: HTTP 400 for an
  identifier it already holds ("An event already exists with identifier …"), a timestamp over 35 days old or over 5
  minutes ahead, and an identifier over 100 characters; with `--config`, also for an event name that is none of the
  file's meters and for a missing or non-numeric value. Metronome: 400 for the whole request when one event is out of
  range. Orb: 400 listing the failing events (from its documentation). Before, all of these got a 200 and only the
  bill showed the refusal. Refused requests are still written to the file, now with the `status` they got. A retry
  after a lost response therefore gets Stripe's 400 unless it carries the same `Idempotency-Key`: treat that 400 as
  delivered. Not simulated: an unknown customer (Stripe's 404), a payload without the customer key, and Stripe's v2
  stream. See `docs/recorder.md`.
- **`billconcile record` needs no `-o`:** it writes `recordings/usage.jsonl` unless told otherwise, so
  `billconcile record -- npm test` runs as written.
- `GET /__billconcile/health` and `POST /__billconcile/reset` also return the session's label.


- **`stripe` and `orb` meter profiles follow the providers' documentation more closely.** `stripe`: an identifier
  longer than 100 characters is refused (`maxIdLength: 100`). `orb`: a negative value is subtracted, not refused
  (`allowNegative: true`), and usage arriving up to 12 hours after the period ends is still on its invoice
  (`lateArrivalGraceSeconds: 43200`, Orb's documented default; it was 0). Override any of them under `meter:`. Orb's
  12-hour limit on an event's age is documented too, but the profile does not apply it yet: set `maxEventAgeDays: 0.5`
  to model it.
- **`metronome` profile: a negative value is subtracted, not refused** (`allowNegative: true`), as a Metronome sandbox
  did on 2026-12-09 with a sum metric. Before, a correction sent as a negative event was reported as rejected and its
  amount as missing from Metronome's count. Set `allowNegative: false` under `meter:` for the old behaviour.
- **`billconcile record --host` beyond this machine needs a decision.** The control endpoints (reset, clock, bill,
  expect) take no sign-in, and `--host 0.0.0.0` used to start with only a warning. It now refuses to start unless
  `--control-token` is set or `--allow-remote-control` accepts the exposure (`startRecordingServer`: `controlToken`,
  `allowRemoteControl`; otherwise it throws `RecorderExposureError`). The default, 127.0.0.1, is unchanged. On any
  interface, a control request from a web page of another origin is refused. Listening on this machine with no
  control token, a control request must also be addressed to this machine (`127.0.0.1`, `localhost`, `::1`), so a
  web page whose name is made to resolve to `127.0.0.1` (DNS rebinding) cannot read what the tests sent.
- **Hub: sessions and sign-in links have new prefixes** (`bcs_`, `bcl_`). Everyone is signed out once when a hub is
  upgraded, and sign-in links sent before the upgrade no longer work.
- **Hub: the Enterprise Edition (`apps/hub/src/ee/`, single sign-on and directory sync) is loaded only when
  `HUB_WORKOS_*` is set.** A hub without those variables runs MIT code only.
- Hub: an unhandled error is logged with its message (addresses and URLs removed) and where it was thrown, not only
  its name.
- Hub: configuration problems are all reported at start, not one per attempt.
- **Hub: a new look.** A tinted sidebar with Billing and Workspace groups, organization and account avatars, quieter
  cards, small-caps labels over figures and tables, compact controls, and issue titles held to two lines in lists (the
  issue's page shows it whole). Same pages, links, forms and print layout. "Sign out everywhere" moved off the sidebar
  to the Account page, where it already was.
- **Hub: the stylesheet loads faster.** Requested by its content hash, it is cached for a year as immutable, and it
  is served compressed (Brotli or gzip). Pages are still never compressed, so a CSRF token is never compressed beside
  text a request put on the page.

- **Minor-unit digits default to the currency's** (`@billconcile/pricing-engine`: `defaultMinorUnitDigits`). A plan
  without `minorUnitDigits` used 2 for every currency: a JPY plan was priced in hundredths of a yen while Stripe's
  amounts are whole yen, a 100× false difference on every invoice. Now 0 for JPY and Stripe's other zero-decimal
  currencies, 3 for BHD, JOD, KWD, OMR and TND, 2 otherwise (ISK and UGX too, as Stripe writes them; core's migration
  table had UGX as 0). A value set on the plan still wins. One table now serves the engine, core and Stripe drift.
- **Tier descriptions hold for fractional quantities:** `Tier 2 (over 100, up to 500)`, not `Tier 2 (101–500)`, which
  misdescribed 100.5 units. Quantities and amounts are never written in exponent notation.
- **Every report and export says what it is.** Markdown reports and the corrections summary end with a short notice:
  findings are differences between records, not a determination of what a customer owes
  (`DIAGNOSTIC_NOTICE` in `@billconcile/core`). The hub's CSV exports (findings, charges to bill, close) start with
  `#` lines giving when they were made, the organization, project, scope and that notice; add `?preamble=0` for the
  bare table. The organization's JSON export carries the notice and what each confidence level means.
- **Hub logs never carry a credential.** Error text in logs has Stripe keys and refresh tokens, webhook secrets, hub
  API tokens, session secrets and bearer tokens taken out, as emails and URLs already were. Failure messages a run
  uploads are redacted on receipt. `redact()` in `@billconcile/stripe` also covers `rt_` and `whsec_` values.

## 0.1.0

First version: the `billconcile` CLI (`run`, `record`, `assure`, `scan`, `ledger`, `stripe`), the engine and provider
adapters as `@billconcile/*` packages, the GitHub Action, the MCP server and the hub.
