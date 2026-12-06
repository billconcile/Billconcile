# The Billconcile Stripe App

Lets a hosted hub's users **Connect Stripe** instead of pasting a key. It is a backend-only app: no UI inside
Stripe's dashboard. It uses OAuth 2.0 and asks for **read** permissions only, so Stripe itself refuses any write
from it. The customer approves the permissions in Stripe and can uninstall the app there at any time.

Source: Stripe's docs, read 2026-12-03 — [OAuth for Stripe Apps](https://docs.stripe.com/stripe-apps/api-authentication/oauth),
[permissions](https://docs.stripe.com/stripe-apps/reference/permissions), [publishing](https://docs.stripe.com/stripe-apps/publish-app),
[review requirements](https://docs.stripe.com/stripe-apps/review-requirements), [testing](https://docs.stripe.com/stripe-apps/test-app).

## What it reads

| Permission | Why |
|---|---|
| `invoice_read` | Finalized invoices and their usage lines |
| `plan_read` | The prices on those lines (Stripe calls the price permission `plan_*`) |
| `billing_meter_read` | The meters behind those prices |
| `billing_meter_event_read` | Each meter's usage totals for the period (event summaries) |

Nothing else: no customers, no payment methods, no write permission of any kind. These are exactly the calls the
hosted scan makes (`packages/stripe/src/scan.ts`); add a permission here only when the scan needs a new read.
Unverified: whether event summaries need `billing_meter_event_read` or are covered by `billing_meter_read`. Check
it in a sandbox before submitting and drop the one that is not needed.

## Set it up (you, once)

1. Activate your Stripe account (an account can publish one app). Install the Stripe CLI (1.43.3 or later; follow
   the Stripe Apps docs for any extra CLI setup they ask for).
2. `stripe apps create billconcile`, then replace its `stripe-app.json` with the one here. Keep `id` unique to you,
   and replace the placeholder in `allowed_redirect_uris` (`hub.billconcile.dev` is not a real host yet) with your hub's `https://<host>/stripe/connected` (HTTPS, no localhost: Stripe
   rejects those at review). The first URI is the default.
3. Add an `icon.png` (at least 300×300). `stripe apps upload`.
4. In the Dashboard, the app's **Settings** tab shows the client id (`ca_...`) and the install links.
5. Create a restricted key in **your** account with Write on **Connect OAuth** and nothing else. It is only used
   to exchange codes and refresh tokens.
6. Run the hub with:

   ```
   HUB_HOSTED_SCAN=1
   HUB_ENCRYPTION_KEY=...                 # already required
   HUB_STRIPE_APP_CLIENT_ID=ca_...
   HUB_STRIPE_APP_KEY=rk_live_...         # the Connect OAuth key from step 5
   ```

## Test before review

Stripe's public install links only work once the app is published. Before that:

- Set `sandbox_install_compatible: true` (already set) and use the **External test** tab: up to 25 testers, each an
  admin of a sandbox or test-only account. Links from a sandbox upload work with sandbox accounts only.
- Point the hub at the test install link with `HUB_STRIPE_APP_AUTHORIZE_URL`, and use the matching key for the
  exchange: the docs say a test link is exchanged with the developer account's test key, a sandbox link with the
  app's sandbox key.

## Submit for review

Run the check first. It checks the app definition, the icon, the privacy and support pages, and the hub reviewers
will use. It then writes the listing text and reviewer instructions to `apps/stripe-app/review/listing.md`:

```
npm run stripe-app:review -- --hub https://<your hub> --site https://<your website> [--contact <support email>]
```

Fill in the placeholders in `apps/website/privacy/` and `apps/website/support/` first (operator name, contact
email, hosting provider): the check fails while any are left.

Listing needs: a name (35 characters or fewer; it cannot contain "Stripe", "app", "free" or "paid"), the icon, an
about section, honest pricing (no surprise fees after install), a privacy policy URL, a support contact, and test
credentials for a hub account the reviewers can sign in to (test data only: Stripe does not allow real accounts in
review). Stripe answers by email in about 4 business days. Any change to the app or listing is reviewed again.

## Not in Stripe's docs (verify in a sandbox, do not promise)

- Whether uninstalling the app stops the refresh token at once, and whether any webhook says it happened. The hub
  assumes nothing: a refused refresh (`invalid_grant`) clears the connection and shows "Connect Stripe again".
- Whether one install covers test and live mode, or each needs its own.
- The access token's format. The hub sends it as a Bearer token, takes the mode from the token response's
  `livemode`, and reads with GET only whatever the token turns out to be.
