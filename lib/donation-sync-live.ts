import Stripe from "stripe";
import { callCrm, crmConfigFromEnv } from "./crm";
import { listDonations, type Donation } from "./donation-sync";
import { requireEnv } from "./env";

const DAY = 86400;

// Overlap for delayed payments and outages. Never reach before the approved start.
export function checkoutWindow(start: string, now: number, backfill: boolean) {
  const first = Date.parse(start + "T00:00:00Z");
  if (!Number.isFinite(first) || new Date(first).toISOString().slice(0, 10) !== start || first >= now) {
    throw new Error("Invalid donation start date");
  }
  const lt = Math.floor(now / 1000);
  return { gte: backfill ? first / 1000 : Math.max(first / 1000, lt - 7 * DAY), lt };
}

export async function deliverDonations(
  gifts: AsyncIterable<Donation>,
  send: (gift: Donation) => Promise<Record<string, unknown>>,
  deadline: number
): Promise<number> {
  let submitted = 0;
  for await (const gift of gifts) {
    if (Date.now() >= deadline) throw new Error("Donation sync timed out");
    if ((await send(gift)).status !== "ok") throw new Error("Donation refused");
    submitted++;
  }
  return submitted;
}

export async function runDonationSync(): Promise<number> {
  if (process.env.DONATION_SYNC_ENABLED !== "1") return 0;
  const crm = crmConfigFromEnv();
  if (!crm) throw new Error("Missing donation CRM settings");
  const now = Date.now();
  const window = checkoutWindow(requireEnv("DONATION_SYNC_START"), now, process.env.DONATION_BACKFILL === "1");
  const deadline = now + 12 * 60_000;
  const stripe = new Stripe(requireEnv("STRIPE_API_KEY"), { timeout: 20_000, maxNetworkRetries: 2 });
  const gifts = listDonations(stripe, requireEnv("STRIPE_DONATION_PRODUCT_ID"), window, deadline);
  return deliverDonations(gifts, gift => callCrm(crm, "PauseaiPayingMember/donate", gift, 30_000), deadline);
}
