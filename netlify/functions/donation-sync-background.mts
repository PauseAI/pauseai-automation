import { alert } from "../../lib/alert";
import { DonationSyncError } from "../../lib/donation-sync";
import { runDonationSync } from "../../lib/donation-sync-live";
import { requireEnv } from "../../lib/env";
import { SYNC_TOKEN_HEADER, isSyncTokenValid } from "../../lib/sync-trigger";

export const config = { background: true };

export default async (request: Request) => {
  // Off means inert: return before reading any credential, even for a direct POST.
  if (process.env.DONATION_SYNC_ENABLED !== "1" || request.method !== "POST") return;
  if (!isSyncTokenValid(request.headers.get(SYNC_TOKEN_HEADER), requireEnv("STRIPE_API_KEY"), "donation-sync")) return;
  try {
    console.log("Donation checkouts submitted (including replays):", await runDonationSync());
  } catch (error) {
    // Stripe and CRM errors may include checkout details, so only the job's own wording is logged.
    alert(error instanceof DonationSyncError ? error.message : "Stripe or CRM error, details withheld", "donation-sync");
    throw new Error("Donation sync failed");
  }
};
