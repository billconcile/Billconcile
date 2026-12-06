# Security questionnaire answers (draft)

> DRAFT. Answers to what CAIQ-Lite and SIG Lite ask, grouped by topic, taken from what Billconcile's code does. Copy
> them into the customer's own form, under its question numbers. Fill in every `[YOU: …]` and do not send an answer
> that is not true for your deployment. Not legal advice.

**Start every review with this:** Billconcile can run entirely in the customer's own infrastructure (open source, MIT).
Self-hosted, no data reaches the vendor and most of this questionnaire does not apply. The answers below are for the
hosted hub.

## Company and compliance

| Question | Answer |
|---|---|
| Independent audit reports (SOC 2, ISO 27001)? | Not yet. `[YOU: plans and dates.]` The source code is public, so controls can be inspected, and a self-hosted option removes the vendor from the data flow. |
| Security policies? | `[YOU: list the policies you have adopted, e.g. information security, access control, incident response.]` |
| Named security contact? | `[YOU: contact email]`. Vulnerabilities: see SECURITY.md. |
| Cyber and E&O insurance? | `[YOU: insurer and limits, or "not yet".]` |
| Penetration test? | `[YOU: date and firm, or "not yet".]` |

## Data

| Question | Answer |
|---|---|
| What customer data is stored? | Revenue assurance reports: findings with the customer's own customer IDs (as in their billing provider), amounts, invoice and meter IDs, and run summaries. Hub users' email addresses. Never usage exports, raw events or payment details. |
| Is data classified and minimized? | Yes: the CLI computes findings on the customer's machine and only the report is uploaded. The report names sources by file name, never local paths. Usage events reach the hub only when the customer opts in to storing evidence packs (`--upload-evidence`): one customer per pack, checked against its SHA-256, insert-only, deleted with its run at the retention limit, and every read is in the audit log. |
| Where is data stored? | `[YOU: hosting provider and region.]` |
| Encryption in transit? | HTTPS only, with HSTS. The CLI refuses to send a token over plain HTTP except to localhost. |
| Encryption at rest? | Stored credentials: AES-256-GCM under a key outside the database, rotatable without re-entering credentials (previous keys decrypt only; a rotation command re-encrypts everything and is audited). Sign-in links, sessions and API tokens: stored only as SHA-256 hashes. `[YOU: storage and database encryption of the host.]` |
| Retention? | Set per organization: 30 days to 10 years, 400 days by default, purged daily. |
| Can the customer export and delete their data? | Yes, the owner can do both from Settings at any time: a full JSON export, and deletion of the organization and everything it holds. |
| Data shared with third parties? | Only the sub-processors listed in the DPA (hosting, email delivery, and Stripe or Slack only if the customer connects them). No sale of data, no advertising, no model training. |

## Access control

| Question | Answer |
|---|---|
| How do users sign in? | Passwordless links by email: single use, valid 15 minutes. Sessions end after 7 days without use, and 30 days after sign-in at most; users can sign out on all their devices at once. `[YOU: SSO/SAML is on request, if you add it.]` |
| MFA? | Sign-in requires access to the user's email account. `[YOU: MFA on your own admin and infrastructure accounts.]` |
| Roles? | Owner, admin, member and viewer per organization. API tokens are limited to one project, can be revoked, and are shown once. |
| Brute force protection? | Sign-in is rate limited per address (5 links per 15 minutes, 20 a day) and per IP, and the response never says whether an account exists. |
| Who at the vendor can access customer data? | `[YOU: who, how, and how it is logged.]` |

## Application security

| Question | Answer |
|---|---|
| Separation between customers? | Postgres row-level security on every table with customer data; queries run under a role that only sees one organization per transaction. Tested on every change. |
| Web protections? | CSRF tokens and origin checks on forms; a Content-Security-Policy that allows no scripts; all report content escaped; HttpOnly, Secure, SameSite cookies; CSV exports neutralize spreadsheet formulas. |
| Secure development? | Every change runs typechecking and over 700 automated tests, with a coverage gate. An accuracy benchmark checks the calculations. `[YOU: code review and dependency scanning, e.g. Dependabot.]` |
| Access to the customer's billing provider? | Read-only. Live accounts are only ever read; the client refuses anything but GET requests for live keys. Connect Stripe uses read-only app permissions, so Stripe itself refuses writes, and the customer can revoke it in Stripe. Nothing is ever written to a live billing account automatically. |
| Logging and monitoring? | Structured logs (request IDs, routes, statuses, durations) without secrets, emails or report contents, plus an append-only audit log of administrative and finance actions, hash-chained so changes are detectable, with a read-only auditor role. `[YOU: alerting and log retention.]` |
| Vulnerability disclosure? | SECURITY.md describes how to report privately. |

## Operations

| Question | Answer |
|---|---|
| Backups and restore tests? | `[YOU]` |
| Business continuity and disaster recovery? | `[YOU]` |
| Incident response, and how fast are customers told? | `[YOU: process; notification within e.g. 72 hours, as in the DPA.]` |
| Uptime commitment? | `[YOU: none during early access, or the SLA.]` |
| Sub-processors? | See the DPA, section 6. |
