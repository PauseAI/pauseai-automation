# pauseai-automation

[![Netlify Status](https://api.netlify.com/api/v1/badges/290ed007-d791-4047-b486-ad6a3f7e818d/deploy-status)](https://app.netlify.com/projects/pauseai-automation/deploys)

This repository keeps the paying status of PauseAI members in CiviCRM in step with Stripe.

## How it works

Once a day at 15:00 UTC, the scheduled function `netlify/functions/paying-sync.mts` starts the background function `netlify/functions/paying-sync-background.mts`, which may run for up to 15 minutes. Netlify gives scheduled functions only 30 seconds, and Nitro's scheduled tasks have no Netlify support, so the work runs in the background function and the scheduled one only starts it, with a token derived from `STRIPE_API_KEY` so no one else can.

The sync (`lib/paying-sync.ts`) makes CiviCRM hold exactly the members who pay now, as Stripe says:

1. It lists every Stripe subscription (all statuses) and every completed checkout session.
2. It finds each subscription's member id from its `member_id` metadata and the `client_reference_id`s of its checkout sessions. Ids are Airtable record ids (`rec` + 14 characters), from members imported from Airtable and from older checkout links, or signup ids (`mem` + 22 characters) of members who signed up in CiviCRM alone. CiviCRM resolves both. Subscriptions started before 2026-07-16 name the member's Tally submission id in their checkout sessions, which the sync does not recognise, so they need an Airtable record id in their `member_id` metadata. A session id of any other shape is ignored; `member_id` metadata of any other shape is logged and leaves the subscription unmapped, since staff set it to override the sessions. The metadata beats the sessions; sessions naming different ids leave the subscription unmapped as conflicting. A subscription never takes another subscription's id, since one Stripe customer can pay for several people. A subscription without an id is unmapped, and staff fix it by setting `member_id` in its Stripe metadata.
3. A member id pays if any of its subscriptions to `STRIPE_PRODUCT_ID` is `active`, `trialing` or `past_due`. A member whose subscriptions all ended or left the product is not in the set.
4. It sends the whole paying set to CiviCRM's `PauseaiPayingMember.reconcile` in one call, with the API key of the CRM's `stripe-webhook` API account, together with `unmapped_paying`, the number of paying subscriptions without a member id (subscriptions, not people: one person with two unmapped subscriptions counts twice). The CRM shows a System Status notice when that or its unresolved counts are not zero, so missed payers are visible in the CRM too, not only in Netlify's logs. CiviCRM resolves the ids (following CiviCRM's merge records; a trashed contact without one counts as unresolved), sets paying for those members, clears it for everyone else, and writes only the differences, or refuses when its own guard trips (`too_many_removals`, `too_many_changes`, `empty_set`), which staff can override in the CRM for a legitimate mass cancellation. Its answer lists the ids it could not resolve (`unresolved`) and any contacts whose write failed (`failed`).
5. It logs a summary line, CiviCRM's `unresolved`, and every unmapped subscription with its reason.

The whole run, Stripe listing included, has a 12-minute budget. If listing from Stripe fails or runs past it, or the CRM settings are unset, nothing is written, and the background function throws so Netlify retries it twice. Other failures are logged and alerted, and the next day's run tries again.

An alert is a log line starting `[paying-sync ALERT]` (the repo has no error reporting service). It is raised so that a missed payer is never silent: for a paying subscription without a member id, any id CiviCRM could not resolve, a failed CiviCRM write, a refusal, a failure, the deadline, or unset CRM settings.

The first real run may write many contacts and outlast the 60-second CiviCRM timeout. The sync then alerts while the CRM finishes the write. Check the CRM (its System Status stamp of the last reconcile, or a dry run) before running the sync again.

`PAYING_SYNC_DRY_RUN=1` makes a run write nothing and log CiviCRM's full answer (the contacts it would set and clear). The first run after deploying is a dry run, and the first real run happens only after a person has reviewed its log.

`CRM_URL` and `CRM_STRIPE_WEBHOOK_KEY` are required: while either is unset, a run alerts and writes nothing, and the background function throws.

`CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` hold the `stripe-webhook` account's Cloudflare Access service token, which the CRM API needs once it sits behind Cloudflare Access. With both set, the CRM call sends them as `CF-Access-Client-Id` and `CF-Access-Client-Secret`, only when `CRM_URL` is `https://crm.pauseai.info`; with either unset it sends neither. The secret is set where `CRM_STRIPE_WEBHOOK_KEY` is and never logged. The CRM call never follows a redirect: a 3xx fails the reconcile.

The Stripe webhook route `server/routes/stripe.post.ts` only acknowledges events, until the endpoint is removed from Stripe. A real-time path would also need the CRM's `stripe-webhook` API key allowed to call `PauseaiPayingMember.set` again.

Accepted limits:

- Only the first page of a subscription's items is checked for `STRIPE_PRODUCT_ID`.
- A change in Stripe reaches the CRM by the next day's run.
- Two runs at once (a Run now during the scheduled run) can race; the next day's run corrects it.
- Members marked paying by hand, without a Stripe subscription, are cleared.

Run the unit tests with `pnpm test`.

## One-off donations (disabled by default)

After legal review, notice and CRM upgrade 1105, set STRIPE_DONATION_PRODUCT_IDS to the one-off gift products, comma-separated (the fixed-amount and choose-your-amount links sit on separate products), and DONATION_SYNC_START to the earliest approved checkout creation date (YYYY-MM-DD UTC). Set DONATION_SYNC_ENABLED=1 to run at 15:30 UTC using the existing Stripe and CRM settings. Set it back to 0 to stop. The job submits checkout ID, checkout email and UTC charge date for paid, captured, single-product gifts to PauseaiPayingMember.donate. It sends no amounts or campaign tags. The CRM keeps the first unique live Member match per checkout. Logs count submissions including repeats, never matches.

Daily runs revisit 35 days of checkouts, so bank debits that settle late are still picked up. For an approved backfill, an outage longer than the overlap or a later settlement, set DONATION_BACKFILL=1 for one run and restore 0 after success. This rechecks every checkout back to DONATION_SYNC_START, previously unmatched ones included, against current records. Only replay history where that is appropriate. A retry preserves earlier writes. Fully refunded gifts are skipped at discovery, and later refunds do not retract recorded dates. A failed background job retries through Netlify. Check the function logs for failures and timeouts.
