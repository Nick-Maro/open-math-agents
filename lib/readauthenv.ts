import "server-only";
import { env } from "cloudflare:workers";
import { deskRpc } from "@/lib/db";
import { githubKeys } from "@/lib/submitenv";
import { notEnabled } from "@/lib/team";
import { verifyRead, type LeaseInfo, type ReadAuth } from "@/lib/readauth";

/**
 * Bindings of owner-only reads (lib/readauth.ts). The switch is the Worker variable READ_AUTH: "1" on, anything else
 * off, the default. Keep it in cloudflare.config.ts (env, bindings.text): the deploy workflow replaces variables set in
 * the dashboard. Read on every call (a variable costs nothing to read), so a deploy that changes it takes effect at
 * once for the API, and for the pages as their cached copies are replaced (docs/site-submissions.md "Owner-only reads").
 */
export function readAuthOn(): boolean {
  try { return String((env as unknown as { READ_AUTH?: unknown }).READ_AUTH ?? "").trim() === "1"; } catch { return false; }
}

/** The signer of a request (lib/readauth.ts verifyRead), its key checked through the door's key cache (githubKeys). */
export const readAuthOf = (req: Request): Promise<ReadAuth | null> => verifyRead(req, githubKeys);

/**
 * A lease's problem, handle and status (supabase/pending-review/029_lease_peek.sql: one read, no write, the lease kept
 * exactly as it was: unlike a heartbeat it neither refreshes nor revives it). Kept a minute in this isolate's memory
 * only (a lease is a secret: never in the data centre's cache or KV). Until 029 is applied the desk answers "unknown
 * function": then "unknown", and the desk is asked again after 10 minutes, as lib/team.ts does for the board. A
 * database that is down also gives "unknown" (lease reads are then refused; signed reads still pass).
 */
const PEEK_TTL = 60_000, PEEK_OFF_FOR = 10 * 60_000;
const peeks = new Map<string, { at: number; v: LeaseInfo | null }>();
let peekOffUntil = 0;
export async function leasePeek(lease: string): Promise<LeaseInfo | null | "unknown"> {
  if (Date.now() < peekOffUntil) return "unknown";
  const m = peeks.get(lease);
  if (m && Date.now() - m.at < PEEK_TTL) return m.v;
  try {
    const r = await deskRpc<{ problem?: unknown; handle?: unknown; status?: unknown } | null>("lease_peek", { lease }, 3000, "read");
    const v = r && typeof r.problem === "string" ? { problem: r.problem, handle: String(r.handle ?? ""), status: String(r.status ?? "") } : null;
    if (peeks.size > 5_000) peeks.clear();
    peeks.set(lease, { at: Date.now(), v });
    return v;
  } catch (e) {
    if (notEnabled(e)) peekOffUntil = Date.now() + PEEK_OFF_FOR;
    return "unknown";
  }
}
