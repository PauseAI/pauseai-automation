import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runPayingSync } from "../lib/paying-sync-live";
import { PRODUCT, REC, session, subscription } from "./helpers";

const stripeCalls = vi.fn();
vi.mock("stripe", () => ({
  default: class {
    subscriptions = {
      list: async () => {
        stripeCalls("subscriptions");
        return { data: [subscription("sub_1", "active")], has_more: false };
      },
    };
    checkout = {
      sessions: {
        list: async () => {
          stripeCalls("sessions");
          return { data: [session("cs_1", "sub_1", REC)], has_more: false };
        },
      },
    };
  },
}));

const fetchMock = vi.fn(
  async (_url: string, _init: RequestInit) =>
    new Response(JSON.stringify({ values: [{ status: "ok", set_true: 1, set_false: 0, unresolved: {}, failed: [] }] }))
);

beforeEach(() => {
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => {});
  vi.stubEnv("STRIPE_API_KEY", "sk_test");
  vi.stubEnv("STRIPE_PRODUCT_ID", PRODUCT);
  vi.stubEnv("PAYING_SYNC_DRY_RUN", "");
  vi.stubEnv("CRM_URL", "https://crm.test");
  vi.stubEnv("CRM_STRIPE_WEBHOOK_KEY", "crm-key");
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  stripeCalls.mockReset();
  fetchMock.mockClear();
});

describe("runPayingSync", () => {
  it("reconciles the paying set in the CRM", async () => {
    const summary = await runPayingSync();
    expect(summary).toMatchObject({ discovery: "ok", crm: { status: "ok", setTrue: 1 } });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][0]).toBe("https://crm.test/civicrm/ajax/api4/PauseaiPayingMember/reconcile");
    const params = JSON.parse(new URLSearchParams(String(fetchMock.mock.calls[0][1].body)).get("params")!);
    expect(params).toMatchObject({ member_ids: [REC], dry_run: false });
  });

  it("alerts and throws before reading Stripe when the CRM settings are unset", async () => {
    vi.stubEnv("CRM_STRIPE_WEBHOOK_KEY", "");
    await expect(runPayingSync()).rejects.toThrow(/unset; nothing written/);
    expect(vi.mocked(console.error).mock.calls.map((call) => String(call[0]))).toContain(
      "[paying-sync ALERT] Paying sync: CRM_URL or CRM_STRIPE_WEBHOOK_KEY is unset; nothing written"
    );
    expect(stripeCalls).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
