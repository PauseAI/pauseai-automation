import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reconcilePayingInCrm, type ReconcileResult } from "../lib/crm";
import { memberIdsBySubscription, paginate, syncPaying, type Page, type SyncDeps } from "../lib/paying-sync";
import { MEM, MEM2, PRODUCT, REC, REC2, TALLY, TALLY2, session, subscription } from "./helpers";

async function* from<T>(items: T[]) {
  yield* items;
}

const NONE = { not_found: [], invalid: [], erased: 0, trashed: 0, not_a_member: 0 };
const okReconcile = (fields: Partial<ReconcileResult> = {}): ReconcileResult => ({
  status: "ok",
  setTrue: 0,
  setFalse: 0,
  unresolved: NONE,
  failed: [],
  answer: {},
  ...fields,
});

function deps(overrides: Partial<SyncDeps> = {}) {
  const reconcile = vi.fn(async (_ids: string[], _options: { dryRun: boolean; deadline: number }) => okReconcile());
  const alert = vi.fn();
  const d: SyncDeps = {
    productId: PRODUCT,
    listSubscriptions: () =>
      from([
        subscription("sub_1", "active"),
        subscription("sub_2", "canceled"),
        subscription("sub_3", "active"),
        subscription("sub_4", "active", ["prod_other"]),
      ]),
    listSessions: () =>
      from([session("cs_1", "sub_1", REC), session("cs_2", "sub_2", REC2), session("cs_3", "sub_3", MEM), session("cs_4", "sub_4", MEM2)]),
    reconcile,
    dryRun: false,
    deadline: Infinity,
    alert,
    ...overrides,
  };
  return { d, reconcile, alert };
}

beforeEach(() => {
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

const logged = (level: "log" | "warn") => vi.mocked(console[level]).mock.calls.map((call) => String(call[0]));

describe("paginate and memberIdsBySubscription", () => {
  it("maps subscriptions to member ids across pages", async () => {
    const pages: Record<string, Page<ReturnType<typeof session>>> = {
      start: { data: [session("cs_1", "sub_1", REC), session("cs_2", null, REC2)], has_more: true },
      cs_2: { data: [session("cs_3", "sub_3", null), session("cs_4", "sub_4", MEM)], has_more: true },
      cs_4: { data: [session("cs_5", "sub_5", MEM2)], has_more: false },
    };
    const fetchPage = vi.fn(async (startingAfter: string | undefined) => pages[startingAfter ?? "start"]);
    const map = await memberIdsBySubscription(paginate(fetchPage));
    expect(fetchPage.mock.calls.map((call) => call[0])).toEqual([undefined, "cs_2", "cs_4"]);
    expect([...map]).toEqual([
      ["sub_1", [REC]],
      ["sub_4", [MEM]],
      ["sub_5", [MEM2]],
    ]);
  });

  it("keeps every distinct id a subscription's sessions name, in order", async () => {
    const map = await memberIdsBySubscription(
      from([session("cs_1", "sub_1", TALLY), session("cs_2", "sub_1", REC), session("cs_3", "sub_1", TALLY)])
    );
    expect([...map]).toEqual([["sub_1", [TALLY, REC]]]);
  });
});

describe("syncPaying", () => {
  it("sends the whole paying set, record and signup ids alike, to the CRM", async () => {
    const { d, reconcile, alert } = deps();
    const summary = await syncPaying(d);
    expect(reconcile).toHaveBeenCalledOnce();
    expect(reconcile.mock.calls[0][0].sort()).toEqual([MEM, REC].sort());
    expect(reconcile.mock.calls[0][1]).toMatchObject({ dryRun: false, unmappedPaying: 0 });
    expect(alert).not.toHaveBeenCalled();
    expect(summary.discovery).toBe("ok");
    expect(logged("log").some((line) => /3 members, 2 paying/.test(line))).toBe(true);
  });

  it("in a dry run calls reconcile with dry_run and logs the CRM's answer", async () => {
    const { d, reconcile } = deps({ dryRun: true });
    await syncPaying(d);
    expect(reconcile.mock.calls[0][1]).toMatchObject({ dryRun: true });
    expect(logged("log").some((line) => line.includes("CiviCRM answer:"))).toBe(true);
  });

  it("writes nothing and alerts when listing from Stripe runs past the deadline", async () => {
    let now = 0;
    const pages = vi.fn(async () => {
      now += 400_000;
      return { data: [subscription("sub_1", "active")], has_more: true };
    });
    const { d, reconcile, alert } = deps({
      deadline: 1_000_000,
      listSubscriptions: (deadline) => paginate(pages, deadline, () => now),
    });
    const summary = await syncPaying(d);
    expect(pages).toHaveBeenCalledTimes(3);
    expect(summary.discovery).toBe("failed");
    expect(reconcile).not.toHaveBeenCalled();
    expect(alert).toHaveBeenCalledOnce();
  });

  it("writes nothing and alerts when the last Stripe page arrives past the deadline", async () => {
    let now = 0;
    const pages = vi.fn(async () => {
      now += 1_100_000;
      return { data: [subscription("sub_1", "active")], has_more: false };
    });
    const { d, reconcile, alert } = deps({
      deadline: 1_000_000,
      now: () => now,
      listSubscriptions: (deadline) => paginate(pages, deadline, () => now),
    });
    const summary = await syncPaying(d);
    expect(summary.discovery).toBe("failed");
    expect(reconcile).not.toHaveBeenCalled();
    expect(alert).toHaveBeenCalledOnce();
  });

  it("writes nothing and alerts when listing from Stripe fails", async () => {
    const { d, reconcile, alert } = deps({
      listSessions: () =>
        paginate(async () => {
          throw new Error("stripe down");
        }),
    });
    await syncPaying(d);
    expect(reconcile).not.toHaveBeenCalled();
    expect(alert).toHaveBeenCalledOnce();
  });

  it("alerts on a CRM refusal", async () => {
    const { d, alert, reconcile } = deps();
    reconcile.mockResolvedValueOnce(okReconcile({ status: "refused", reason: "too_many_removals" }));
    await syncPaying(d);
    expect(alert.mock.calls[0][0]).toMatch(/CiviCRM refused \(too_many_removals\)/);
  });

  it("alerts when the CRM call fails", async () => {
    const { d, alert, reconcile } = deps();
    reconcile.mockRejectedValueOnce(new Error("timeout"));
    await syncPaying(d);
    expect(alert.mock.calls[0][0]).toMatch(/CiviCRM failed/);
  });

  it("reports and alerts unmapped paying subscriptions", async () => {
    const { d, alert } = deps({
      listSubscriptions: () => from([subscription("sub_1", "active"), subscription("sub_lost", "active")]),
    });
    await syncPaying(d);
    expect(vi.mocked(d.reconcile).mock.calls[0][1]).toMatchObject({ unmappedPaying: 1 });
    expect(logged("log").some((line) => /1 unmapped subscriptions, 1 of them paying \["sub_lost"\]/.test(line))).toBe(true);
    expect(alert.mock.calls[0][0]).toMatch(/1 paying subscriptions without a member id/);
  });

  it("logs the full unresolved on every run and alerts when any id is unresolved", async () => {
    const { d, alert, reconcile } = deps();
    const unresolved = { ...NONE, not_found: [MEM], trashed: 1 };
    reconcile.mockResolvedValueOnce(okReconcile({ unresolved }));
    await syncPaying(d);
    expect(logged("log")).toContain(`Paying sync: CiviCRM unresolved: ${JSON.stringify(unresolved)}`);
    expect(alert.mock.calls[0][0]).toMatch(/could not resolve/);
  });

  it.each([{ erased: 1 }, { not_a_member: 2 }, { invalid: ["x"] }])("alerts on unresolved %o", async (fields) => {
    const { d, alert, reconcile } = deps();
    reconcile.mockResolvedValueOnce(okReconcile({ unresolved: { ...NONE, ...fields } }));
    await syncPaying(d);
    expect(alert).toHaveBeenCalledOnce();
  });

  it("alerts on failed CiviCRM writes", async () => {
    const { d, alert, reconcile } = deps();
    reconcile.mockResolvedValueOnce(okReconcile({ failed: [{ contact_id: 5, reason: "exception" }] }));
    await syncPaying(d);
    expect(alert.mock.calls[0][0]).toMatch(/1 CiviCRM writes failed/);
  });

  it("writes when only canceled subscriptions name Tally ids, logging each as unmapped", async () => {
    const { d, reconcile, alert } = deps({
      listSubscriptions: () =>
        from([subscription("sub_1", "active"), subscription("sub_2", "canceled"), subscription("sub_3", "canceled")]),
      listSessions: () => from([session("cs_1", "sub_1", REC), session("cs_2", "sub_2", TALLY), session("cs_3", "sub_3", TALLY2)]),
    });
    const summary = await syncPaying(d);
    expect(summary.discovery).toBe("ok");
    expect(reconcile.mock.calls[0][0]).toEqual([REC]);
    expect(reconcile.mock.calls[0][1]).toMatchObject({ unmappedPaying: 0 });
    expect(logged("warn")).toContain("Paying sync: subscription sub_2 has no member id");
    expect(logged("warn")).toContain(`Paying sync: member id of no known shape: "${TALLY}"`);
    expect(alert).not.toHaveBeenCalled();
  });

  it("logs a subscription whose sessions name different ids", async () => {
    const { d, reconcile } = deps({
      listSubscriptions: () => from([subscription("sub_1", "active")]),
      listSessions: () => from([session("cs_1", "sub_1", REC), session("cs_2", "sub_1", REC2)]),
    });
    await syncPaying(d);
    expect(reconcile.mock.calls[0][1]).toMatchObject({ unmappedPaying: 1 });
    expect(logged("warn")).toContain(`Paying sync: subscription sub_1: checkout sessions name different ids ["${REC}","${REC2}"]`);
    expect(logged("warn")).not.toContain("Paying sync: subscription sub_1 has no member id");
    expect(logged("log").some((line) => /0 paying, 1 with conflicting ids/.test(line))).toBe(true);
  });

  it("warns once about member_id metadata of no known shape, truncated, and leaves the subscription unmapped", async () => {
    const bad = subscription("sub_1", "active");
    bad.metadata = { member_id: "x".repeat(100) };
    const { d, reconcile } = deps({ listSubscriptions: () => from([bad]), listSessions: () => from([session("cs_1", "sub_1", REC)]) });
    await syncPaying(d);
    expect(reconcile.mock.calls[0][0]).toEqual([]);
    const warnings = logged("warn").filter((line) => line.includes("sub_1") || line.includes("xxx"));
    expect(warnings).toEqual([`Paying sync: subscription sub_1: member_id metadata of no known shape: "${"x".repeat(63)}`]);
  });
});

describe("a malformed CRM credential", () => {
  const SECRET = "leaked-value";
  const config = (override: Partial<Record<"key" | "clientId" | "clientSecret", string>>) => {
    const v = { key: "test-key", clientId: "test-id.access", clientSecret: "test-secret", ...override };
    return { url: "https://crm.pauseai.info", key: v.key, cfAccess: { clientId: v.clientId, clientSecret: v.clientSecret } };
  };
  // Everything console.error would print, the stack and any cause included.
  const printed = () => vi.mocked(console.error).mock.calls.map((call) => inspect(call, { depth: 10 })).join("\n");

  afterEach(() => vi.unstubAllGlobals());

  it.each(["key", "clientId", "clientSecret"] as const)("in the %s fails the reconcile without logging the value", async (bad) => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { d, alert } = deps({ reconcile: (ids, options) => reconcilePayingInCrm(config({ [bad]: `${SECRET}\nX-Injected: 1` }), ids, { ...options, unmappedPaying: 0 }) });
    await syncPaying(d);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(printed()).toContain("control character");
    expect(printed()).not.toContain(SECRET);
    expect(alert).toHaveBeenCalled();
  });

  it("keeps a fetch error that quotes a header out of the log", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        const secret = (init.headers as Record<string, string>)["CF-Access-Client-Secret"];
        throw new TypeError(`Headers.append: "${secret}" is an invalid header value`, { cause: new Error(secret) });
      })
    );
    const { d } = deps({ reconcile: (ids, options) => reconcilePayingInCrm(config({ clientSecret: SECRET }), ids, { ...options, unmappedPaying: 0 }) });
    await syncPaying(d);
    expect(printed()).toContain("request failed: TypeError");
    expect(printed()).not.toContain(SECRET);
  });
});
