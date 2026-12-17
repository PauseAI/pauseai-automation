import Stripe from "stripe";
import { callCrm, crmConfigFromEnv } from "./crm";
import { listDonations, type Donation } from "./donation-sync";
import { requireEnv } from "./env";

const DAY = 86400;
// Bank debits (SEPA, Bacs, ACH) can settle days after checkout; the CRM ignores repeats.
const OVERLAP_DAYS = 35;

/** Carries only the job's own fixed wording, so it is safe to log. */
export class DonationSyncError extends Error {}

/** Null before the approved start day, so enabling ahead of it is quiet. Never reaches before the start. */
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
  for await (const gift of gifts) {
    if (Date.now() >= deadline) throw new DonationSyncError(`Timed out after ${submitted} submitted, ${failed} failed`);
    try {
      if ((await send(gift)).status === "ok") submitted++;
      else failed++;
    } catch {
      failed++;
    }
  }
  if (failed > 0) throw new DonationSyncError(`${failed} checkouts failed, ${submitted} submitted`);
  return submitted;
}

export async function runDonationSync(): Promise<number> {
  if (process.env.DONATION_SYNC_ENABLED !== "1") return 0;
  const crm = crmConfigFromEnv();
  if (!crm) throw new DonationSyncError("CRM_URL or CRM_STRIPE_WEBHOOK_KEY is unset");
  const now = Date.now();
  const window = checkoutWindow(requireEnv("DONATION_SYNC_START"), now, process.env.DONATION_BACKFILL === "1");
  if (!window) return 0;
  const deadline = now + 12 * 60_000;
  const stripe = new Stripe(requireEnv("STRIPE_API_KEY"), {
    apiVersion: "2025-04-30.basil" as Stripe.LatestApiVersion,
    timeout: 20_000,
    maxNetworkRetries: 2,
  });
  const gifts = listDonations(stripe, requireEnv("STRIPE_DONATION_PRODUCT_ID"), window, deadline);
  return deliverDonations(gifts, gift => callCrm(crm, "PauseaiPayingMember/donate", gift, 30_000), deadline);
}
