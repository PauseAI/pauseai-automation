import { createHmac, timingSafeEqual } from "node:crypto";

// The background function's URL is public. The scheduled function proves it
// is the caller with a token derived from STRIPE_API_KEY, which both have, so
// no extra secret is needed and the key itself never travels.
export const SYNC_TOKEN_HEADER = "x-paying-sync-token";

export type SyncJob = "paying-sync" | "donation-sync";

export function syncToken(stripeApiKey: string, job: SyncJob): string {
  return createHmac("sha256", stripeApiKey).update(job).digest("hex");
}

export function isSyncTokenValid(received: string | null, stripeApiKey: string, job: SyncJob): boolean {
  const expected = new TextEncoder().encode(syncToken(stripeApiKey, job));
  const actual = new TextEncoder().encode(received ?? "");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/**
 * Scheduled functions stop after 30 seconds, so they only start the job's
 * background function, which may run for 15 minutes.
 */
export async function startBackground(job: SyncJob, stripeApiKey: string, siteUrl: string | undefined): Promise<Response> {
  const response = await fetch(`${siteUrl}/.netlify/functions/${job}-background`, {
    method: "POST",
    redirect: "error",
    headers: { [SYNC_TOKEN_HEADER]: syncToken(stripeApiKey, job) },
  });
  console.log(`${job} started: HTTP ${response.status}`);
  return new Response(null, { status: response.ok ? 200 : 500 });
}
