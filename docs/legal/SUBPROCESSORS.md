# Subprocessors

Third parties that process customer data for the **hosted** Billconcile hub and website. Self-run Billconcile (CLI,
GitHub Action, MCP server, a hub you host) sends nothing to Billconcile's operator, so none of these process your data
on our behalf in that case (your own CI, hosting and billing provider are your choice).

Last reviewed: December 2026. Changes are announced as the [data processing agreement](DATA_PROCESSING_AGREEMENT.md)
says. Locations marked *to confirm* have not been verified against the vendor's current documentation and contract.

| Subprocessor | Purpose | Data it receives | Location | When |
|---|---|---|---|---|
| Render Services, Inc. | Runs the hub's application containers; keeps platform logs | Everything the hub processes passes through it; hub logs (request ids, routes, statuses, redacted errors); the platform's own access logs (may include IP addresses) | United States (Virginia region, `render.yaml`) | Always |
| Neon, Inc. | Managed Postgres: the hub's database and its point-in-time restore history | Everything the hub stores (see [DATA_INVENTORY.md](DATA_INVENTORY.md)); credentials only as ciphertext | United States (AWS US East, N. Virginia, per `docs/deploy.md`; *to confirm for each deployment*) | Always |
| Resend, Inc. | Sends email | Recipient email address; sign-in links; alert and digest contents (customer IDs, amounts, finding titles) | *To confirm* | Always |
| Cloudflare, Inc. | Serves the website (static pages) | Visitors' requests to the website (IP address, user agent) as part of serving them | Global network | Website visits |
| Stripe, Inc. | The hosted Stripe scan reads the customer's own Stripe account through the Billconcile Stripe App | OAuth exchange; read requests | Stripe's infrastructure | Only if the customer connects Stripe |
| Google LLC | "Continue with Google" sign-in | OpenID Connect requests; Google returns the person's identifier and email | Google's infrastructure | Only if a person uses it |
| Microsoft Corporation | "Continue with Microsoft" sign-in | As for Google | Microsoft's infrastructure | Only if a person uses it |
| WorkOS, Inc. | Single sign-on and directory sync | SSO requests; directory events (people's names, emails, group membership) for the customer's directory | *To confirm* | Only for organizations that turn on single sign-on |
| Slack Technologies, LLC | Delivers alerts | Alert text (customer IDs, amounts) | Slack's infrastructure | Only to a webhook an admin adds |
| *Form service, to be chosen* | Early-access form on the website | Email address and interest | *To confirm* | Only once `VITE_SIGNUP_ENDPOINT` is configured |

Notes:
- Stripe, Google, Microsoft and Slack act on the customer's or person's own account with them; whether each is a
  subprocessor of Billconcile or an independent provider chosen by the customer is a question for counsel. They are
  listed so the data flow is visible.
- Before adding a service here, complete the review in [DEVELOPMENT_SAFETY_RULES.md](DEVELOPMENT_SAFETY_RULES.md)
  rule 10, check the vendor's DPA and transfer mechanism, and update the privacy policy.
