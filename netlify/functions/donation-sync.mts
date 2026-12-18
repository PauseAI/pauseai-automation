import { requireEnv } from "../../lib/env";
import { startBackground } from "../../lib/sync-trigger";

// UTC, after the paying sync and clear of the CRM's nightly import and merge.
export const config = { schedule: "30 15 * * *" };

export default async (_request: Request, context: { site?: { url?: string } }) => {
  if (process.env.DONATION_SYNC_ENABLED !== "1") return new Response(null, { status: 204 });
  return startBackground("donation-sync", requireEnv("STRIPE_API_KEY"), context.site?.url ?? process.env.URL);
};
