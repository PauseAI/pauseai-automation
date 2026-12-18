import Stripe from "stripe";
import { alert } from "./alert";
import { crmConfigFromEnv, reconcilePayingInCrm } from "./crm";
import { requireEnv } from "./env";
import { paginate, syncPaying, type SyncSummary } from "./paying-sync";

// Netlify stops a background function after 15 minutes. The whole run, Stripe
// listing included, stays within this, so it can always log its summary.
export const RUN_BUDGET_MS = 12 * 60_000;

export function stripeFromEnv(): Stripe {
  return new Stripe(requireEnv("STRIPE_API_KEY"), {
    apiVersion: "2025-04-30.basil" as Stripe.LatestApiVersion,
    timeout: 20_000,
    maxNetworkRetries: 2,
  });
}

/** Runs the paying sync against Stripe and CiviCRM, configured from the environment. */
export async function runPayingSync(): Promise<SyncSummary> {
  const deadline = Date.now() + RUN_BUDGET_MS;
  const crm = crmConfigFromEnv();
  if (!crm) {
    const message = "Paying sync: CRM_URL or CRM_STRIPE_WEBHOOK_KEY is unset; nothing written";
    alert(message);
    throw new Error(message);
  }
  const stripe = stripeFromEnv();

  return syncPaying({
    productId: requireEnv("STRIPE_PRODUCT_ID"),
    listSubscriptions: (until) =>
      paginate((starting_after) => stripe.subscriptions.list({ status: "all", limit: 100, starting_after }), until),
    listSessions: (until) =>
      paginate(
        (starting_after) => stripe.checkout.sessions.list({ status: "complete", limit: 100, starting_after }),
        until
      ),
    reconcile: (memberIds, options) => reconcilePayingInCrm(crm, memberIds, options),
    dryRun: process.env.PAYING_SYNC_DRY_RUN === "1",
    deadline,
    alert,
  });
}
