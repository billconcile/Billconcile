# Data Processing Agreement (draft)

> DRAFT for review by the operator and their counsel. Not legal advice. Fill in every `[YOU: …]`. It covers the
> hosted Billconcile hub only; self-hosted Billconcile processes nothing on the operator's behalf.

**Between** the customer ("Controller") and `[YOU: legal name and address of the operator]` ("Processor"), under the
Billconcile terms of service (the "Agreement").

## 1. Subject matter and duration

The Processor provides the hosted Billconcile hub: it stores revenue assurance reports the Controller uploads (or, if
the Controller connects Stripe, produces from Stripe), shows them, and sends the alerts the Controller sets up. This
DPA lasts as long as the Agreement.

## 2. Nature and purpose of processing

Storing, displaying and alerting on billing reconciliation findings, and authenticating the Controller's users. No
other purpose: no advertising, no profiling, no sale of data, and no training of models on Controller data.

## 3. Personal data and data subjects

| Data subjects | Personal data |
|---|---|
| The Controller's users of the hub | Email address; role; sign-in times; actions in the audit log; comments they write |
| The Controller's own customers, to the extent they are individuals | Customer IDs as they appear in the Controller's billing provider, and display names only if the Controller's report includes them; usage quantities and amounts per finding; evidence lines (invoice and meter IDs) |

The hub never receives the Controller's usage export, raw usage events or payment details. With Connect Stripe, the
hub reads invoices, prices, billing meters and their usage totals, and stores only the findings.

## 4. Processor obligations

The Processor will:

1. Process personal data only on the Controller's documented instructions (this DPA, the Agreement and the
   Controller's use of the hub's settings).
2. Ensure that anyone authorized to process it is bound by confidentiality.
3. Apply the security measures in Annex 2.
4. Use sub-processors only as in section 6.
5. Help the Controller answer data subject requests: users can be removed by an admin; all of an organization's
   data can be exported (JSON) or deleted by its owner from Settings at any time.
6. Notify the Controller of a personal data breach without undue delay, and within `[YOU: e.g. 72]` hours of
   becoming aware of it, with what is known and updates as more is learned.
7. At the end of the Agreement, delete the Controller's data within `[YOU: e.g. 30]` days, unless the Controller
   exports it first. Owners can delete everything themselves at any time; deletion is immediate in the database
   and leaves backups within `[YOU: backup retention, e.g. 7]` days.
8. Make available the information needed to show compliance with this DPA, and allow audits as in section 7.

## 5. Retention

Reports and findings are deleted after the retention period the Controller sets in the hub (30 days to 10 years;
400 days by default), by a daily purge.

## 6. Sub-processors

The Controller authorizes these sub-processors. The Processor will give `[YOU: e.g. 30]` days' notice of any change,
during which the Controller may object.

| Sub-processor | Purpose | Location |
|---|---|---|
| `[YOU: hosting provider]` | Runs the hub and its database | `[YOU: region]` |
| Resend | Sends sign-in links and alert emails (recipient address and email content) | `[YOU: confirm]` |
| Stripe | Only if the Controller connects Stripe: the hub reads the Controller's own Stripe account | Per Stripe's terms |
| Slack | Only if the Controller adds a Slack webhook: posts the alerts the Controller chose | Per Slack's terms |

## 7. Audits

The Processor will answer the Controller's reasonable security questionnaire once a year, and provides the
documents in the security review pack. `[YOU: add independent audit reports (SOC 2) when you have them, and any
on-site audit terms you accept.]` The hub's source code is public (MIT), so its controls can be inspected directly.

## 8. International transfers

`[YOU: where the hub and its sub-processors run. If personal data leaves the EEA or UK, name the mechanism, e.g. the
EU Standard Contractual Clauses (module 2) and the UK Addendum, attached as Annex 3.]`

## Annex 1: details of processing

As in sections 1 to 3. Frequency: continuous while the Controller uses the hub.

## Annex 2: technical and organizational measures

Taken from the hub's code (`apps/hub`); each can be checked there.

- **Separation of customers.** Every table with an organization's data carries its ID and a Postgres row-level
  security policy; tenant queries run under a role that can only see the organization set for the transaction.
  Tests check that one organization cannot read or write another's rows.
- **Encryption.** In transit: HTTPS only (HSTS). At rest: stored credentials (Slack webhook URLs, Stripe connection
  tokens) are encrypted with AES-256-GCM under a key kept outside the database, Stripe credentials bound to their
  project. `[YOU: disk and database encryption of the hosting provider.]`
- **Authentication.** Passwordless sign-in links (single use, valid 15 minutes); sessions that end after 7 days idle or 30 days at most, with sign-out on all devices; API tokens of
  256 bits. Links, sessions and tokens are stored only as SHA-256 hashes. Sign-in requests are rate limited per
  address and per IP, without revealing whether an account exists.
- **Access control.** Roles (owner, admin, member, viewer) per organization; API tokens limited to one project.
- **Browser security.** HttpOnly, Secure, SameSite=Lax cookies; CSRF tokens and origin checks on every form; a
  Content-Security-Policy that allows no scripts; all report content escaped.
- **Least privilege towards billing providers.** Live billing accounts are only ever read. Connect Stripe uses
  read-only app permissions, so Stripe itself refuses writes; pasted keys are accepted for test mode only.
- **Logging.** Structured logs of request IDs, routes, statuses and durations; never secrets, emails, request bodies
  or report contents. An audit log records uploads, status changes, tokens, members, projects, retention changes and
  Stripe connections.
- **Data minimization.** Only reports (findings and summaries) are stored; never usage exports, raw events or
  payment details.
- **Retention and deletion.** Configurable retention with a daily purge; full export and deletion by the owner.
- **Software assurance.** Automated tests on every change (over 700, including tenant isolation and security
  tests), a coverage gate, a published accuracy benchmark, and weekly read-only checks against provider sandboxes.
- **Organizational.** `[YOU: who has production access and how (MFA on every account), laptop encryption, how
  incidents are handled, backups and restore tests.]`
