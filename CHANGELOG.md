# Changelog

Changes that matter to someone using Billconcile: the CLI, the packages, the report format and the hub. Versions
follow [semantic versioning](https://semver.org/); before 1.0, a minor version may change behaviour.

## Unreleased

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

### Changed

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

### Added

- **Delete your own hub account** (Account → Delete your account): your sign-in, sessions, passkeys, linked accounts
  and security history go; what you did in organizations stays without your name. Refused while you are an
  organization's only owner. Migration `035_account_deletion.sql`.
- The hub's retention purge also removes failed-run messages and unusual-usage alerts past the organization's
  retention.
- **One-off charges on invoices** (new category `unexpected_charge`): a Stripe invoice item or an OpenMeter manual line
  on an invoice that bills your plan's usage is reported to investigate, with its amount. It may have been agreed (a
  setup fee, services), so it is never counted as exposure.
- **Billed usage your records mark as not billable** (new category `non_billable_usage`): an event your ledger holds
  with `billable = false` (a failed job, internal traffic) that the provider counted is now a confirmed finding. It
  was reported before as `not_in_ledger` to investigate, which said the event was missing from your records.
- **`STRIPE_API_URL` and `METRONOME_API_URL`** send the CLI's Stripe or Metronome requests to another address (a proxy,
  a local stand-in), as `ORB_API_URL` and `LAGO_API_URL` already do; the CLI says so on stderr. Both clients now
  refuse an address that is not https (plain http only for localhost) before sending the key.
- **Identifiers shared across meters** (Stripe and Metronome profiles, new meter setting `identifiersAcrossMeters`):
  an event for another meter in the send log now takes its identifier, so a later event of this meter that repeats it
  is reported as dropped (missing usage). Before, it was reported as billed but not in the ledger. Stripe's
  account-wide identifiers are verified across customers, not yet across meters.
- **Provider rules provenance table** (`docs/provider-rules.yaml`, `providerRules()` in `@billconcile/core`, `npm run
  provenance`). One row per provider rule Billconcile models: the modelled value, the meter field that overrides it,
  the verification level (experiment, provider source, provider docs, per account, none), the sources (recorded run,
  documentation URL, repository at a commit) and the date last checked. Generated from the provider matrix; a test
  fails when they disagree and when a rule claims evidence it does not carry. Documentation claims re-read on
  2026-12-08.
- **Provider check jobs** (`docs/provider-checks/`): scheduled jobs for an AI agent with web access that compare the
  provider model with each provider's documentation, changelog and source (weekly, monthly, quarterly), with the URLs,
  what to look for, the quote seen last, what would count as a contradiction, and a prompt and report format. Read
  only, public pages only. A test fails when a rule has no job or a job states a value other than the one modelled.
- **Identifier scope across meters** is now a matrix fact for every modelled provider. Stripe's
  (`identifiersAcrossMeters: true`) is marked unknown: its docs give no scope and no probe has sent one identifier to
  two meters. Lago, Orb, OpenMeter and Polar deduplicate across meters while their profiles compare within each meter;
  each says so as a `model_gap`. Stripe's duplicate rule no longer says "account-wide", which was measured only across
  customers on one meter.
- **Pricing engine review** (`docs/pricing-engine.md`). Property-based tests (fast-check, dev only) compare thousands
  of generated invoices with an independent exact oracle. `calculateInvoice` now checks its invariants on every
  invoice (total = sum of lines, total never negative, credit applied ≤ credit available, billable ≤ capped ≤ total
  usage) and throws instead of returning a broken one.
- `npm run test:reference`: a detection-accuracy suite that injects billing faults into synthetic PostHog,
  Trigger.dev and QuestDB usage and scores the findings against an independent billing oracle
  (`docs/testing/reference-workloads.md`).

## 0.2.0

### Fixed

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

- `createUsageLedger({ durable: true })` forces each line to the disk (fsync) before `record()` resolves, and
  `ledger.sync()` does it on demand. Without either, `record()` resolves when the operating system has accepted the
  line: that survives the process dying, not a power loss. The package README says what survives which crash.
- `billconcile record --control-token <token>` (or `BILLCONCILE_RECORDER_TOKEN`; `controlToken` in
  `startRecordingServer`): the control endpoints (`/__billconcile/*`) then need `Authorization: Bearer <token>`. A
  command run under `record` gets the token in `BILLCONCILE_RECORDER_TOKEN`.

### Changed

- **`billconcile record --host` beyond this machine needs a decision.** The control endpoints (reset, clock, bill,
  expect) take no sign-in, and `--host 0.0.0.0` used to start with only a warning. It now refuses to start unless
  `--control-token` is set or `--allow-remote-control` accepts the exposure (`startRecordingServer`: `controlToken`,
  `allowRemoteControl`; otherwise it throws `RecorderExposureError`). The default, 127.0.0.1, is unchanged. On any
  interface, a control request from a web page of another origin is refused.
- **Hub: sessions and sign-in links have new prefixes** (`bcs_`, `bcl_`). Everyone is signed out once when a hub is
  upgraded, and sign-in links sent before the upgrade no longer work.
- **Hub: the Enterprise Edition (`apps/hub/src/ee/`, single sign-on and directory sync) is loaded only when
  `HUB_WORKOS_*` is set.** A hub without those variables runs MIT code only.
- Hub: an unhandled error is logged with its message (addresses and URLs removed) and where it was thrown, not only
  its name.
- Hub: configuration problems are all reported at start, not one per attempt.

## 0.1.0

First version: the `billconcile` CLI (`run`, `record`, `assure`, `scan`, `ledger`, `stripe`), the engine and provider
adapters as `@billconcile/*` packages, the GitHub Action, the MCP server and the hub.
