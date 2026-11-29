import type Stripe from "stripe";
import { hasUnresolved, type ReconcileOptions, type ReconcileResult } from "./crm";
import { buildPayingSet, type PayingSet } from "./payment-status";

export interface Page<T> {
  data: T[];
  has_more: boolean;
}

/** Every item of a Stripe list, page by page; rejects once the deadline has passed. */
export async function* paginate<T extends { id: string }>(
  fetchPage: (startingAfter: string | undefined) => Promise<Page<T>>,
  deadline = Infinity,
  now: () => number = Date.now
): AsyncGenerator<T> {
  let startingAfter: string | undefined;
  for (;;) {
    if (now() >= deadline) throw new Error("Deadline passed while listing from Stripe");
    const page = await fetchPage(startingAfter);
    yield* page.data;
    if (!page.has_more || page.data.length === 0) return;
    startingAfter = page.data[page.data.length - 1].id;
  }
}

type SessionRef = Pick<Stripe.Checkout.Session, "id" | "subscription" | "client_reference_id">;

/** Subscription id to the distinct `client_reference_id`s of the checkout sessions that created it. */
export async function memberIdsBySubscription(sessions: AsyncIterable<SessionRef>): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>();
  for await (const session of sessions) {
    const subscription = typeof session.subscription === "string" ? session.subscription : session.subscription?.id;
    const memberId = session.client_reference_id;
    if (!subscription || !memberId) continue;
    const ids = map.get(subscription) ?? [];
    if (!ids.includes(memberId)) map.set(subscription, [...ids, memberId]);
  }
  return map;
}

export interface SyncDeps {
  productId: string;
  /** Both list from Stripe and must reject once `deadline` has passed (see paginate). */
  listSubscriptions: (deadline: number) => AsyncIterable<Stripe.Subscription>;
  listSessions: (deadline: number) => AsyncIterable<SessionRef>;
  reconcile: (memberIds: string[], options: ReconcileOptions) => Promise<ReconcileResult>;
  dryRun: boolean;
  deadline: number;
  alert: (message: string) => void;
  now?: () => number;
}

export interface SyncSummary {
  dryRun: boolean;
  discovery: "ok" | "failed";
  set?: PayingSet;
  /** `skipped` when listing from Stripe failed. */
  crm: ReconcileResult | "skipped" | "failed";
}

/**
 * Makes CiviCRM hold exactly the members who pay now, as Stripe says: the
 * whole paying set goes to the CRM in one reconcile. If listing from Stripe
 * fails or runs past the deadline, nothing is written.
 */
export async function syncPaying(deps: SyncDeps): Promise<SyncSummary> {
  const tag = deps.dryRun ? "Paying sync (dry run)" : "Paying sync";
  let set: PayingSet;
  try {
    const subscriptions: Stripe.Subscription[] = [];
    for await (const subscription of deps.listSubscriptions(deps.deadline)) subscriptions.push(subscription);
    const sessionIds = await memberIdsBySubscription(deps.listSessions(deps.deadline));
    // paginate checks the deadline before each page, so a last page can still end past it.
    if ((deps.now ?? Date.now)() >= deps.deadline) throw new Error("Deadline passed listing from Stripe");
    set = buildPayingSet(subscriptions, sessionIds, deps.productId);
  } catch (error) {
    console.error(`${tag}: listing from Stripe failed, nothing written:`, error);
    deps.alert(`${tag}: listing from Stripe failed or ran past the deadline; nothing written`);
    return { dryRun: deps.dryRun, discovery: "failed", crm: "skipped" };
  }
  for (const { subscription, ids } of set.conflicting) {
    console.warn(`${tag}: subscription ${subscription}: checkout sessions name different ids ${JSON.stringify(ids)}`);
  }
  const truncated = (id: string) => JSON.stringify(id).slice(0, 64);
  for (const { subscription, id } of set.invalidMetadata) {
    console.warn(`${tag}: subscription ${subscription}: member_id metadata of no known shape: ${truncated(id)}`);
  }
  const explained = new Set([
    ...set.conflicting.map(({ subscription }) => subscription),
    ...set.invalidMetadata.map(({ subscription }) => subscription),
  ]);
  for (const id of set.unmapped) if (!explained.has(id)) console.warn(`${tag}: subscription ${id} has no member id`);
  const metadataIds = new Set(set.invalidMetadata.map(({ id }) => id));
  for (const id of set.invalid) if (!metadataIds.has(id)) console.warn(`${tag}: member id of no known shape: ${truncated(id)}`);

  const crm = await deps
    .reconcile([...set.paying], {
      dryRun: deps.dryRun,
      deadline: deps.deadline,
      unmappedPaying: set.unmappedPaying.length,
    })
    .catch((error) => {
      console.error(`${tag}: CiviCRM reconcile failed:`, error);
      return "failed" as const;
    });

  const crmLine =
    typeof crm === "string"
      ? crm
      : `${crm.status}${crm.reason ? ` (${crm.reason})` : ""}, ${crm.setTrue} set paying, ${crm.setFalse} cleared, ` +
        `${crm.failed.length} failed`;
  console.log(
    `${tag}: ${set.members} members, ${set.paying.size} paying, ${set.conflicting.length} with conflicting ids, ` +
      `${set.unmapped.length} unmapped subscriptions, ${set.unmappedPaying.length} of them paying ` +
      `${JSON.stringify(set.unmappedPaying)}, ${set.invalid.length} invalid ids. CiviCRM: ${crmLine}.`
  );
  if (typeof crm === "object") {
    console.log(`${tag}: CiviCRM unresolved: ${JSON.stringify(crm.unresolved)}`);
    if (crm.failed.length > 0) console.error(`${tag}: CiviCRM failed writes: ${JSON.stringify(crm.failed)}`);
  }
  // Everything a person needs to review before the first real run.
  if (deps.dryRun && typeof crm === "object") console.log(`${tag}: CiviCRM answer: ${JSON.stringify(crm.answer)}`);

  // A payer the CRM does not record must never be silent.
  const problems = [
    ...(set.unmappedPaying.length > 0 ? [`${set.unmappedPaying.length} paying subscriptions without a member id`] : []),
    ...(crm === "failed" ? ["CiviCRM failed"] : []),
    ...(typeof crm === "object" && crm.status !== "ok" ? [`CiviCRM ${crm.status} (${crm.reason})`] : []),
    ...(typeof crm === "object" && hasUnresolved(crm.unresolved) ? ["CiviCRM could not resolve some paying ids"] : []),
    ...(typeof crm === "object" && crm.failed.length > 0 ? [`${crm.failed.length} CiviCRM writes failed`] : []),
  ];
  if (problems.length > 0) deps.alert(`${tag}: ${problems.join("; ")}`);
  return { dryRun: deps.dryRun, discovery: "ok", set, crm };
}
