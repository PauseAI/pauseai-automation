import type Stripe from "stripe";
import { paginate } from "./paying-sync";

export interface Donation {
  checkoutId: string;
  email: string;
  donatedOn: string;
}

type Session = Pick<Stripe.Checkout.Session, "id" | "status" | "mode" | "payment_status" | "customer_details" | "line_items" | "payment_intent">;

/** Carries only the job's own fixed wording, so it is safe to log. */
export class DonationSyncError extends Error {}

/** The successful charge's UTC day, since checkout can start days earlier. */
export function donationFromSession(session: Session, productIds: ReadonlySet<string>): Donation | null {
  if (session.status !== "complete" || session.mode !== "payment" || session.payment_status !== "paid") return null;
  const items = session.line_items;
  if (!items) throw new DonationSyncError("Stripe returned a checkout without expanded line items");
  if (items.has_more || items.data.length !== 1) return null;
  const product = items.data[0].price?.product;
  const productId = typeof product === "string" ? product : product?.id;
  if (!productId || !productIds.has(productId)) return null;
  const intent = session.payment_intent;
  const charge = typeof intent === "object" && intent?.latest_charge;
  if (!charge || typeof charge === "string") throw new DonationSyncError("Stripe returned a checkout without an expanded charge");
  if (charge.status !== "succeeded" || !charge.captured || charge.refunded) return null;
  const email = session.customer_details?.email?.trim();
  if (!email) return null;
  return { checkoutId: session.id, email, donatedOn: new Date(charge.created * 1000).toISOString().slice(0, 10) };
}

/** A caller can replay the window. The receiver must deduplicate by checkoutId. */
export async function* listDonations(stripe: Stripe, productIds: ReadonlySet<string>, created: { gte: number; lt: number }, deadline: number) {
  const sessions = paginate<Stripe.Checkout.Session>(
    (starting_after) => stripe.checkout.sessions.list({
      status: "complete", created, starting_after, limit: 100,
      expand: ["data.line_items", "data.payment_intent.latest_charge"],
    }), deadline
  );
  for await (const session of sessions) {
    const gift = donationFromSession(session, productIds);
    if (gift) yield gift;
  }
}
