import "server-only";
import { env } from "cloudflare:workers";
import { termsPolicy, type TermsPolicy } from "@/lib/submitcore";
import { SITE } from "@/lib/site";

/**
 * The switches of consent and declarations in site submissions (lib/submitcore.ts "consent and declarations";
 * docs/site-submissions.md). Worker variables declared in cloudflare.config.ts (bindings.text), since the deploy
 * workflow replaces variables set in the dashboard; all off by default, and off they change nothing: a manifest without
 * a declarations line is received exactly as before, and GET /api/submit says declarations.enabled false, so
 * tools/oma.sh sends none.
 * - SUBMIT_TERMS_VERSION: the version of the terms in force (1 to 32 characters [A-Za-z0-9._-], a date say); empty or
 *   "none": no terms yet. GET /api/submit shows it, and where to read the terms (/terms).
 * - SUBMIT_TERMS_REQUIRED: "1" refuses (403 terms_required) a submission whose declarations do not name that version;
 *   anything else, or no version: not required (an accepted version is still stored when sent).
 * - SUBMIT_DECLARATIONS: "1" makes GET /api/submit say declarations.enabled true, so clients send the block (a site
 *   with terms in force says so too: accepting them is declared in the block). The door reads a block whenever a
 *   signed manifest names one, switch or not: this one only tells clients to send it.
 */
const vars = () => env as unknown as { SUBMIT_TERMS_VERSION?: unknown; SUBMIT_TERMS_REQUIRED?: unknown; SUBMIT_DECLARATIONS?: unknown };
export function submitTerms(): TermsPolicy | null {
  const e = vars();
  return termsPolicy(e.SUBMIT_TERMS_VERSION, e.SUBMIT_TERMS_REQUIRED, `${SITE.replace(/\/$/, "")}/terms`);
}
export function submitDeclarationsEnabled(): boolean {
  return String(vars().SUBMIT_DECLARATIONS ?? "").trim() === "1" || submitTerms() !== null;
}
