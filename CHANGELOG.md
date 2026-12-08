# Changelog

Changes that matter to someone using Billconcile: the CLI, the packages, the report format and the hub. Versions
follow [semantic versioning](https://semver.org/); before 1.0, a minor version may change behaviour.

## Unreleased

### Changed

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
