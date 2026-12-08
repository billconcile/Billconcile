# Development safety rules

These rules apply to every change to Billconcile, whoever or whatever writes it: maintainers, contributors and AI
coding agents (`AGENTS.md` points here). They exist because Billconcile reads customers' billing data, and a mistake
can cost a customer money, expose their data, or make a promise the product cannot keep.

Billconcile identifies and explains **potential** billing discrepancies. Customers validate findings and make every
financial decision. Billconcile is not a payment processor, an accounting authority or a billing execution system.

A rule marked **enforced** fails the build when broken. The others are checked in review, using the questions in the
merge request template (`.gitlab/merge_request_templates/Default.md`, `.github/PULL_REQUEST_TEMPLATE.md`). "Approval"
below means written approval from the project owner in the merge request, after the review the rule names. A test
allowlist may be widened only with that approval recorded in the merge request.

| # | Rule | How it is enforced |
|---|---|---|
| 1 | **No automatic invoice modification.** Nothing creates, finalizes, voids, pays, sends or edits an invoice, invoice item or credit note at a billing provider. | **Enforced**: `packages/core/test/safety-rules.test.ts` fails on any such Stripe endpoint in source. Corrections are files a person reviews and sends (`core/src/corrections.ts`). |
| 2 | **No automatic payment collection or refunds.** Nothing calls charge, payment intent, refund, payout, transfer or balance endpoints. | **Enforced**: same test. |
| 3 | **No write-capable billing provider integration without explicit approval.** Provider clients default to read-only. Live data is GET only (Metronome: GET plus the listed read-only POST queries). Test-mode writes (`stripe probe`) need a test key. A new write path needs a separate security and legal review first. | **Enforced**: the Stripe and Metronome clients refuse writes before sending (`packages/stripe/src/client.ts`, `packages/metronome/src/client.ts`, with tests); `safety-rules.test.ts` lists every file allowed to send a non-GET request and fails on a new one; the Stripe App manifest may hold only `*_read` permissions; the Metronome read-only POST list is pinned. |
| 4 | **No plaintext credentials.** Stored credentials are encrypted with authenticated encryption bound to their row (`apps/hub/src/secrets.ts`, AES-256-GCM v2) or stored as a hash. Never returned in an API response, page or export; shown only as a hint. | **Enforced**: `safety-rules.test.ts` checks every credential-shaped column is `_hash`, `_encrypted` or `_hint`; `apps/hub/test/legal-safeguards.test.ts` dumps every table and every response and fails on a plaintext secret. |
| 5 | **No secrets in logs.** Log only IDs, routes, statuses and durations. Error text goes through `errorText()` (`apps/hub/src/log.ts`), which takes out credential shapes, emails and URLs. A new credential type is added to `SECRET_SHAPES` there and to `redact()` in the provider client. | **Enforced** for the shapes listed: `legal-safeguards.test.ts` and `log.test.ts`. Review for new log calls. |
| 6 | **No cross-tenant access.** Tenant data is read and written only through `db.tenant()` (row-level security). `db.system()` is for the cross-tenant lookups listed in `apps/hub/src/db.ts`, never for one organization's findings, runs or settings. Another organization's object is "not found", never "forbidden". | **Enforced**: `hub.test.ts` (every tenant table has RLS and a policy; the app role owns none) and `legal-safeguards.test.ts` (every page, export, change and API object of another tenant). Add a new route to that matrix. |
| 7 | **No unsupported financial guarantees.** Never present an inferred discrepancy as a confirmed loss, never count potential or investigate amounts as confirmed, never imply a customer is legally owed an amount. Every export carries `DIAGNOSTIC_NOTICE` (`packages/core/src/notice.ts`). | **Enforced** in part: core invariants and `notice.test.ts` (no confirmed finding without provider data; notice in every report); `safety-rules.test.ts` bans guarantee wording on the website. Review copy in the CLI, hub and docs. |
| 8 | **No unsupported security or compliance claims.** No "SOC 2", "GDPR compliant", "certified by Stripe" or similar unless it is true and documented. Describe only controls that are implemented and tested. | **Enforced** for the website wording in `safety-rules.test.ts`. Review everything else (README, docs, sales material). |
| 9 | **No customer data retention without a documented purpose.** Every new table or stored field holding customer data has a purpose and a retention rule in `docs/legal/DATA_INVENTORY.md`, and is reached by the retention purge (`purgeExpired`, `apps/hub/src/orgs.ts`), organization deletion and, for personal data, account deletion. | Review; `legal-safeguards.test.ts` checks the purge reaches each customer-data table it knows. Add new tables to it. |
| 10 | **No new external data processor without privacy and security review.** A new service that receives customer or personal data is added to `docs/legal/SUBPROCESSORS.md` and the privacy policy before it ships, and customers are told as the DPA says. | Review. |
| 11 | **No new collection of personal information without a data inventory update.** | Review. |
| 12 | **No changes to legal terms without documenting the reason and the review.** Changes to `docs/legal/` customer-facing documents and the website's privacy, trust and pricing pages say why in the merge request and whether counsel reviewed them. | Review. |
| 13 | **No licensing changes without explicit authorization.** The MIT `LICENSE`, the Business Source License in `apps/hub/src/ee/LICENSE`, which code sits in `ee/`, and the licence statements on the website and in package metadata change only with the owner's written approval. | **Enforced**: `safety-rules.test.ts` pins the hash of both licence texts (inline, so `vitest -u` cannot accept a change) and `licence-boundary.test.ts` keeps MIT code from importing `ee/`. |

## Supporting checks already in CI

- Secret scanning: gitleaks on every pipeline and the full history weekly (`.gitleaks.toml`, `ci/security.gitlab-ci.yml`).
- Static analysis: Semgrep (TypeScript, Node.js, OWASP Top 10 rules).
- Dependency scanning: `npm audit --omit=dev` (blocking), osv-scanner, Renovate; container image: Trivy.
- Coverage floors (`vitest.config.ts`) and mutation testing for pricing.

## When a rule seems to be in the way

Ask before working around it. A feature that needs to write to a billing provider, keep a new kind of data, or send
data to a new service may still be the right thing to build; it needs the review first, and the rule's enforcement is
then changed in the same merge request, with the approval recorded there.
