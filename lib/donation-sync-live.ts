import { DONATE_TIMEOUT_MS, callCrm, crmConfigFromEnv } from "./crm";
import { DonationSyncError, listDonations, type Donation } from "./donation-sync";
import { requireEnv } from "./env";
import { RUN_BUDGET_MS, stripeFromEnv } from "./paying-sync-live";

const DAY = 86400;
// Bank debits (SEPA, Bacs, ACH) can settle days after checkout; the CRM ignores repeats.
const OVERLAP_DAYS = 35;

/** Null before the approved start day, so enabling ahead of it is quiet. */
export function checkoutWindow(start: string, now: number, backfill: boolean) {
  const first = Date.parse(start + "T00:00:00Z");
  if (!Number.isFinite(first) || new Date(first).toISOString().slice(0, 10) !== start) {
    throw new DonationSyncError("DONATION_SYNC_START is not a YYYY-MM-DD date");
  }
  if (first >= now) return null;
  const lt = Math.floor(now / 1000);
  return { gte: backfill ? first / 1000 : Math.max(first / 1000, lt - OVERLAP_DAYS * DAY), lt };
}

/** One failing checkout doesn't stop the others; the run fails at the end with counts only. */
export async function deliverDonations(
  gifts: AsyncIterable<Donation>,
  send: (gift: Donation) => Promise<Record<string, unknown>>,
  deadline: number
): Promise<number> {
  let submitted = 0;
  let failed = 0;
  try {
    for await (const gift of gifts) {
      if (Date.now() >= deadline) throw new DonationSyncError(`Timed out after ${submitted} submitted, ${failed} failed`);
      try {
        if ((await send(gift)).status === "ok") submitted++;
        else failed++;
      } catch {
        failed++;
      }
    }
  } catch (error) {
    if (error instanceof DonationSyncError) throw error;
    throw new DonationSyncError(`Listing from Stripe failed or ran past the deadline after ${submitted} submitted`);
  }
  if (failed > 0) throw new DonationSyncError(`${failed} checkouts failed, ${submitted} submitted`);
  return submitted;
}

/** The fixed-amount and choose-your-amount payment links sit on separate Stripe products. */
export function donationProductIds(list: string): ReadonlySet<string> {
  const ids = new Set(list.split(",").map(id => id.trim()).filter(Boolean));
  if (!ids.size || [...ids].some(id => !/^prod_[A-Za-z0-9]+$/.test(id))) {
    throw new DonationSyncError("STRIPE_DONATION_PRODUCT_IDS must be comma-separated prod_ ids");
  }
  return ids;
}

export async function runDonationSync(): Promise<number> {
  if (process.env.DONATION_SYNC_ENABLED !== "1") return 0;
  const crm = crmConfigFromEnv();
  if (!crm) throw new DonationSyncError("CRM_URL or CRM_STRIPE_WEBHOOK_KEY is unset");
  const productIds = donationProductIds(process.env.STRIPE_DONATION_PRODUCT_IDS ?? "");
  const now = Date.now();
  const window = checkoutWindow(requireEnv("DONATION_SYNC_START"), now, process.env.DONATION_BACKFILL === "1");
  if (!window) return 0;
  const deadline = now + RUN_BUDGET_MS;
  const gifts = listDonations(stripeFromEnv(), productIds, window, deadline);
  return deliverDonations(gifts, gift => callCrm(crm, "PauseaiPayingMember/donate", gift, DONATE_TIMEOUT_MS), deadline);
}
