import { runDonationSync } from "../../lib/donation-sync-live";
import { requireEnv } from "../../lib/env";
import { SYNC_TOKEN_HEADER, isSyncTokenValid } from "../../lib/sync-trigger";

export const config = { background: true };

export default async (request: Request) => {
  if (process.env.DONATION_SYNC_ENABLED !== "1" || request.method !== "POST") return;
  if (!isSyncTokenValid(request.headers.get(SYNC_TOKEN_HEADER), requireEnv("STRIPE_API_KEY"), "donation-sync")) return;
  try {
    console.log("Donation checkouts submitted (including replays):", await runDonationSync());
  } catch {
    // Stripe and CRM errors may include checkout details. Retry without logging them.
    throw new Error("Donation sync failed; check settings, service availability and run duration");
  }
};
