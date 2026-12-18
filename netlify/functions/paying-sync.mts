import { requireEnv } from "../../lib/env";
import { startBackground } from "../../lib/sync-trigger";

// UTC, clear of the CRM's nightly import and merge.
export const config = { schedule: "0 15 * * *" };

export default async (_request: Request, context: { site?: { url?: string } }) =>
  startBackground("paying-sync", requireEnv("STRIPE_API_KEY"), context.site?.url ?? process.env.URL);
