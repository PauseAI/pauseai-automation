import { expect, it, vi } from "vitest";
import type Stripe from "stripe";
import { donationFromSession, listDonations } from "../lib/donation-sync";
import { checkoutWindow, deliverDonations, donationProductIds, runDonationSync } from "../lib/donation-sync-live";
import { isSyncTokenValid, syncToken } from "../lib/sync-trigger";

function checkout() {
  return {
    id: "cs_test", status: "complete", mode: "payment", payment_status: "paid",
    customer_details: { email: " donor@example.org " }, client_reference_id: "newsletter-42",
    amount_total: 500, created: 1,
    line_items: { has_more: false, data: [{ price: { product: "gift" } }] },
    payment_intent: { latest_charge: { status: "succeeded", captured: true, refunded: false, created: 86400 } },
  };
}

const read = (input: unknown) => donationFromSession(input as Stripe.Checkout.Session, new Set(["gift", "gift_custom"]));
const expected = { checkoutId: "cs_test", email: "donor@example.org", donatedOn: "1970-01-02" };

it("returns only the checkout key, email and UTC charge day", () => {
  expect(read(checkout())).toEqual(expected);
});

it.each([{ mode: "subscription" }, { status: "open" }, { payment_status: "unpaid" },
  { customer_details: { email: " " } }, { line_items: { data: [{ price: { product: "other" } }] } },
  { line_items: { ...checkout().line_items, has_more: true } },
])("skips ineligible checkouts %j", (change) => {
  expect(read({ ...checkout(), ...change })).toBeNull();
});

it("accepts any of the configured gift products", () => {
  expect(read({ ...checkout(), line_items: { has_more: false, data: [{ price: { product: { id: "gift_custom" } } }] } })).toEqual(expected);
});

it("reads a comma-separated product list and refuses anything else", () => {
  expect([...donationProductIds("prod_A1, prod_B2,")]).toEqual(["prod_A1", "prod_B2"]);
  expect(() => donationProductIds("prod_A1 prod_B2")).toThrow(/comma-separated/);
  expect(() => donationProductIds(", ")).toThrow(/comma-separated/);
});

it("skips fully refunded charges and surfaces missing expansions", () => {
  const session = checkout();
  session.payment_intent.latest_charge.refunded = true;
  expect(read(session)).toBeNull();
  expect(() => read({ ...session, payment_intent: "pi_test" })).toThrow(/charge/);
  expect(() => read({ ...session, line_items: undefined })).toThrow(/line items/);
});

it("paginates past unrelated sessions with a fixed checkout window", async () => {
  const list = vi.fn()
    .mockResolvedValueOnce({ data: [{ id: "first", mode: "subscription" }], has_more: true })
    .mockResolvedValueOnce({ data: [checkout()], has_more: false });
  const stripe = { checkout: { sessions: { list } } } as unknown as Stripe;
  const created = { gte: 0, lt: 90000 };
  const gifts = [];
  for await (const gift of listDonations(stripe, new Set(["gift"]), created, Infinity)) gifts.push(gift);
  expect(gifts).toEqual([expected]);
  expect(list.mock.calls[1][0]).toMatchObject({ starting_after: "first", created });
});

it("bounds the nightly overlap and makes historical replay explicit", async () => {
  const now = Date.parse("2026-12-18T00:00:00Z");
  const start = "2026-12-02";
  expect(checkoutWindow("2026-01-01", now, false)?.gte).toBe(now / 1000 - 35 * 86400);
  expect(checkoutWindow(start, now, true)?.gte).toBe(Date.parse(start) / 1000);
  expect(checkoutWindow("2026-12-17", now, false)?.gte).toBe(now / 1000 - 86400);
  expect(checkoutWindow("2026-12-19", now, false)).toBeNull();
  expect(() => checkoutWindow("2026-02-31", now, true)).toThrow(/YYYY-MM-DD/);
});

it("posts only the minimal donation and keeps going past a failed one", async () => {
  async function* rows() { yield expected; yield expected; yield expected; }
  const ok = vi.fn().mockResolvedValue({ status: "ok" });
  expect(await deliverDonations(rows(), ok, Infinity)).toBe(3);
  expect(ok).toHaveBeenCalledWith(expected);
  const mixed = vi.fn()
    .mockRejectedValueOnce(new Error("CiviCRM PauseaiPayingMember/donate answered HTTP 500"))
    .mockResolvedValueOnce({ status: "refused" })
    .mockResolvedValueOnce({ status: "ok" });
  await expect(deliverDonations(rows(), mixed, Infinity)).rejects.toThrow("2 checkouts failed, 1 submitted");
  expect(mixed).toHaveBeenCalledTimes(3);
});

it("stays disabled by default and separates the two scheduled jobs", async () => {
  vi.stubEnv("DONATION_SYNC_ENABLED", undefined);
  try {
    expect(await runDonationSync()).toBe(0);
    expect(isSyncTokenValid(syncToken("test", "paying-sync"), "test", "donation-sync")).toBe(false);
    expect(isSyncTokenValid(syncToken("test", "donation-sync"), "test", "donation-sync")).toBe(true);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("refuses a missing product list in its own words, even before the start date", async () => {
  vi.stubEnv("DONATION_SYNC_ENABLED", "1");
  vi.stubEnv("CRM_URL", "https://crm.example");
  vi.stubEnv("CRM_STRIPE_WEBHOOK_KEY", "key");
  vi.stubEnv("DONATION_SYNC_START", "2999-01-01");
  vi.stubEnv("STRIPE_DONATION_PRODUCT_IDS", undefined);
  try {
    await expect(runDonationSync()).rejects.toThrow(/STRIPE_DONATION_PRODUCT_IDS must be comma-separated/);
    vi.stubEnv("STRIPE_DONATION_PRODUCT_IDS", "prod_A1");
    expect(await runDonationSync()).toBe(0);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("reports a failed Stripe listing in its own words, without Stripe's message", async () => {
  async function* rows(): AsyncGenerator<typeof expected> { yield expected; throw new Error("No such checkout: donor@example.org"); }
  const ok = vi.fn().mockResolvedValue({ status: "ok" });
  await expect(deliverDonations(rows(), ok, Infinity)).rejects.toThrow("Listing from Stripe failed or ran past the deadline after 1 submitted");
});

it("the background function does nothing when disabled, even with no Stripe key set", async () => {
  vi.stubEnv("DONATION_SYNC_ENABLED", undefined);
  vi.stubEnv("STRIPE_API_KEY", undefined);
  try {
    const { default: handler } = await import("../netlify/functions/donation-sync-background.mjs");
    await expect(handler(new Request("http://x", { method: "POST" }))).resolves.toBeUndefined();
  } finally {
    vi.unstubAllEnvs();
  }
});
