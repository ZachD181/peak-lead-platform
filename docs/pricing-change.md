# USD29.99 monthly price transition

Requested December 4, 2026: USD29.99 per month for new subscriptions and existing subscriptions at their next renewal. Keep the 14-day trial and included team invitations. Retire the USD99 introductory offer.

## Publishing sequence

1. In the connected live Stripe account, create an active USD2999-cent monthly licensed price for the existing Peak product `prod_V9giQnRLFRSeVg`. Lookup key: `peak_standard_usd_monthly_2999_v1`. Preserve existing tax settings.
2. Set production STRIPE_PRICE_ID to the new price ID and STRIPE_INTRO_OFFER_ENABLED=false. A normal deployment activates these settings. Do not replace a deployment build command with billing mutations.
3. Publish the prepared wording together with the checkout configuration. /api/plan must report amount2999, USD, month, intervalCount1 and trialDays14. New Checkout line items must reference the new price and have no introductory discount.
4. Update each existing single-item Peak subscription to that price with proration_behavior=none and billing_cycle_anchor=unchanged. Preserve trial_end, cancellation settings and billing dates. Remove only the retired introductory discount, retaining unrelated discounts. Flag subscriptions with custom schedules or unusual items for individual review.
5. Expire open Peak checkout sessions that still reference the old price, so a saved checkout cannot start a new USD200 subscription. Do not cancel completed subscriptions or change unrelated products.
6. Verify the next invoice/renewal total and the live pricing, signup, billing, homepage FAQ and comparison pages.

## Current verification

All176 tests pass, including USD29.99 display, removal of the retired offer at the new price, migration idempotency, trial/billing-date preservation, no proration, and custom-schedule safeguards. Completed December 4, 2026: production STRIPE_PRICE_ID now points to price_1Uj45uCBMBxLQBDxodlZLzHS and STRIPE_INTRO_OFFER_ENABLED=false. The normal production deployment is ready and /api/plan returns 2999 USD monthly with a 14-day trial. The existing subscriber was updated through the Stripe dashboard with the user submitting the final change. Verified subscription amount2999, no discounts, unchanged trial end and billing anchor, next invoice USD29.99 on December17, 2026. The update generated a zero-dollar invoice; no immediate charge.

The explicit CLI maintenance script defaults to a dry run. It is never invoked by a normal deploy or a web request. Stripe's connected tools can perform the same scoped updates without exporting production credentials.
