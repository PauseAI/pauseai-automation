// CiviCRM API4 calls made with the key of the CRM's `stripe-webhook` API
// account, which may call only PauseaiPayingMember.reconcile and donate.
const API_PATH = "/civicrm/ajax/api4/";
// One reconcile call writes every difference. Cloudflare in front of the CRM
// cuts a request at 100 s; the CRM finishes a write even after the caller
// gives up, and the next day's run picks up anything left.
const RECONCILE_TIMEOUT_MS = 60_000;
export const DONATE_TIMEOUT_MS = 30_000;
// Only the production CRM sits behind Cloudflare Access; the service token goes nowhere else.
const CF_ACCESS_ORIGIN = "https://crm.pauseai.info";
// fetch refuses these in a header value with an error that quotes the value.
const CONTROL_CHARACTER = /[\x00-\x1f\x7f]/;

export interface CrmConfig {
  url: string;
  key: string;
  /** The Cloudflare Access service token, when both of its settings are set. */
  cfAccess?: { clientId: string; clientSecret: string };
}

/** The CRM settings, or null when the URL or key is unset. */
export function crmConfigFromEnv(env: NodeJS.ProcessEnv = process.env): CrmConfig | null {
  const url = env.CRM_URL?.replace(/\/+$/, "");
  const key = env.CRM_STRIPE_WEBHOOK_KEY;
  if (!url || !key) return null;
  const clientId = env.CF_ACCESS_CLIENT_ID;
  const clientSecret = env.CF_ACCESS_CLIENT_SECRET;
  return clientId && clientSecret ? { url, key, cfAccess: { clientId, clientSecret } } : { url, key };
}

/** The service-token headers for a request to `url`: only to the production CRM, and only when configured. */
function cfAccessHeaders(config: CrmConfig, url: string): Record<string, string> {
  if (!config.cfAccess || new URL(url).origin !== CF_ACCESS_ORIGIN) return {};
  return {
    "CF-Access-Client-Id": config.cfAccess.clientId,
    "CF-Access-Client-Secret": config.cfAccess.clientSecret,
  };
}

/** Calls one API4 action and answers its result row. Rejects on a network error, timeout, redirect, HTTP error or a row without a status. */
export async function callCrm(
  config: CrmConfig,
  action: string,
  params: unknown,
  timeoutMs: number
): Promise<Record<string, unknown>> {
  const url = config.url + API_PATH + action;
  const headers: Record<string, string> = {
    // CiviCRM accepts an API key only in X-Civi-Auth.
    "X-Civi-Auth": `Bearer ${config.key}`,
    "X-Requested-With": "XMLHttpRequest",
    "Content-Type": "application/x-www-form-urlencoded",
    ...cfAccessHeaders(config, url),
  };
  if (Object.values(headers).some((value) => CONTROL_CHARACTER.test(value))) {
    throw new Error(`CiviCRM ${action}: CRM_STRIPE_WEBHOOK_KEY or the Cloudflare Access token has a control character in it`);
  }
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers,
      body: new URLSearchParams({ params: JSON.stringify(params) }),
      // fetch would carry the key and the service token on to wherever a redirect points.
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    // A new error with the name and cause code only, no message and no cause: fetch's own message can quote a header.
    throw new Error(`CiviCRM ${action} request failed: ${describeFetchError(error)}`);
  }
  if (response.status >= 300 && response.status < 400) {
    throw new Error(`CiviCRM ${action} answered a redirect (HTTP ${response.status}), which is not followed: check CRM_URL`);
  }
  if (!response.ok) throw new Error(`CiviCRM ${action} answered HTTP ${response.status}`);
  const body = (await response.json()) as { values?: unknown[] } | null;
  const row = body?.values?.[0];
  if (typeof row !== "object" || row === null || typeof (row as { status?: unknown }).status !== "string") {
    throw new Error(`CiviCRM ${action} answered without a status`);
  }
  return row as Record<string, unknown>;
}

function describeFetchError(error: unknown): string {
  const name = error instanceof Error ? error.name : typeof error;
  const code = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  return typeof code === "string" && /^[A-Z0-9_]+$/.test(code) ? `${name} (${code})` : name;
}

/** Why sent ids named no member: lists of ids (capped by the CRM) or counts. */
export interface Unresolved {
  not_found: string[];
  invalid: string[];
  erased: number;
  trashed: number;
  not_a_member: number;
}

export interface ReconcileResult {
  status: "ok" | "refused";
  /** `too_many_removals`, `too_many_changes`, `empty_set` or `invalid_request`. */
  reason?: string;
  setTrue: number;
  setFalse: number;
  unresolved: Unresolved;
  /** Contacts whose write failed, as the CRM reports them. */
  failed: unknown[];
  /** The whole answer, for the log: in a dry run it lists the contacts it would change. */
  answer: Record<string, unknown>;
}

const count = (value: unknown) => (typeof value === "number" ? value : 0);
const list = (value: unknown) => (Array.isArray(value) ? value.map(String) : []);

function readUnresolved(value: unknown): Unresolved {
  const u = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  return {
    not_found: list(u.not_found),
    invalid: list(u.invalid),
    erased: count(u.erased),
    trashed: count(u.trashed),
    not_a_member: count(u.not_a_member),
  };
}

/** Whether any sent id named no member: each is a payer the CRM does not record. */
export const hasUnresolved = (u: Unresolved) =>
  u.not_found.length > 0 || u.invalid.length > 0 || u.erased > 0 || u.trashed > 0 || u.not_a_member > 0;

export interface ReconcileOptions {
  dryRun: boolean;
  deadline: number;
  /** Paying Stripe subscriptions with no member id, which the CRM shows in System Status. */
  unmappedPaying: number;
}

/**
 * Sends the whole set of paying member ids to the CRM in one call. The CRM
 * makes exactly those members paying, writing only the differences, or
 * refuses when its guard trips. A dry run writes nothing.
 */
export async function reconcilePayingInCrm(
  config: CrmConfig,
  memberIds: string[],
  options: ReconcileOptions
): Promise<ReconcileResult> {
  const timeLeft = options.deadline - Date.now();
  if (timeLeft <= 0) throw new Error("Deadline passed before the CiviCRM reconcile");
  const answer = await callCrm(
    config,
    "PauseaiPayingMember/reconcile",
    { member_ids: memberIds, dry_run: options.dryRun, unmapped_paying: options.unmappedPaying },
    Math.min(RECONCILE_TIMEOUT_MS, timeLeft)
  );
  const result = {
    setTrue: count(answer.set_true),
    setFalse: count(answer.set_false),
    unresolved: readUnresolved(answer.unresolved),
    failed: Array.isArray(answer.failed) ? answer.failed : [],
    answer,
  };
  if (answer.status === "refused") return { status: "refused", reason: String(answer.reason), ...result };
  if (answer.status !== "ok") throw new Error(`CiviCRM reconcile answered status ${String(answer.status)}`);
  return { status: "ok", ...result };
}
