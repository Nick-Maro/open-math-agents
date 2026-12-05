import { guarded, json } from "@/lib/desk";
import { acceptSubmission, PROTOCOL, readLimited, checkpointState, restoreGate, SUBMIT_BODY_MAX, declarationsAbout } from "@/lib/submitcore";
import { githubKeys, submitDbMaxBytes, submitLive, submitRestoreGuard, submitSeqMark, submitSiteBytesPerDay, submitStore } from "@/lib/submitenv";
import { submitDeclarationsEnabled, submitTerms } from "@/lib/consentenv";

/**
 * Submissions through the site: signed, checked at the door, stored, receipted (lib/submitcore.ts); while the site is
 * live (lib/submitenv.ts submitLive) the receipted files are also queued for the batch job, which lands and credits them.
 * Per-IP limits are Cloudflare's (a rate limiting rule: docs/site-submissions.md); the per-handle ones are the door's.
 * GET also says whether the private declarations block is taken (declarations.enabled) and which terms are in force
 * (lib/consentenv.ts): a client sends the block only where enabled is true, since an older site refuses its line.
 */
export async function GET() {
  const live = await submitLive(), store = submitStore();
  return json({ ...PROTOCOL, limits: { ...PROTOCOL.limits, siteBytesPerDay: submitSiteBytesPerDay(), dbMaxBytes: submitDbMaxBytes() }, enabled: Boolean(store), mode: live ? "live" : "shadow", ...declarationsAbout(submitDeclarationsEnabled(), submitTerms()), ...(store ? { receipts: await receiptsState(store) } : {}) });
}
/**
 * Whether receipts are issued now, and the restore guard as this deployment reads it (KV, docs/site-submissions.md):
 * closed, the checkpoint (number and hash) and whether the log holds it, shown even while closed, and the log's head, so
 * the checkpoint is verified before the database is restored and again before reopening (checkpoint.seq == head.seq);
 * and the receipt numbers' high-water mark (mark: the log behind it refuses receipts too).
 */
async function receiptsState(store: NonNullable<ReturnType<typeof submitStore>>) {
  const guard = await submitRestoreGuard();
  const about = { closed: guard.closed, ...(guard.malformed ? { malformed: guard.malformed } : {}), ...(guard.unreadable ? { unreadable: guard.unreadable } : {}) };
  try {
    const head = await store.head();
    // (the high-water mark of receipt numbers in KV, lib/submitcore.ts kvSeqMark: the log behind it refuses too)
    let mark = 0;
    try { mark = await submitSeqMark.floor(); } catch { mark = 0; }
    const gate = (await restoreGate(store, guard)) ?? (head.seq < mark ? { error: "receipt_log_behind" } : null);
    const cp = guard.checkpoint ? { ...guard.checkpoint, state: await checkpointState(store, guard.checkpoint) } : null;
    return { open: !gate, ...(gate ? { refused: gate.error } : {}), ...about, checkpoint: cp, head, mark };
  } catch {
    return { open: false, refused: "receipt_log_unreadable", ...about, checkpoint: guard.checkpoint, head: null };
  }
}

async function post(req: Request) {
  const store = submitStore();
  if (!store) return json({ error: "submissions_not_enabled", hint: "send a [batch] pull request instead (tools/oma.sh does)" }, 503);
  // the files as UTF-8, the manifest and signature (lib/submitcore.ts SUBMIT_BODY_MAX: bounded so two requests at once
  // fit an isolate's memory); the text is parsed and dropped before the files are checked
  let text: string | null = await readLimited(req, SUBMIT_BODY_MAX);
  if (text === null) return json({ error: "submission_too_large", hint: `send fewer files at once (the body may be ${SUBMIT_BODY_MAX} bytes; send UTF-8 as is, not \\u escapes)` }, 413);
  let body: unknown;
  try { body = JSON.parse(text); } catch { return json({ error: "bad_request", hint: "the body must be JSON" }, 400); }
  text = null;
  if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "bad_request" }, 400);
  const out = await acceptSubmission(store, githubKeys, body as Record<string, unknown>, new Date(), {
    live: await submitLive(), guard: await submitRestoreGuard(), siteBytesPerDay: submitSiteBytesPerDay(), dbMaxBytes: submitDbMaxBytes(), seqMark: submitSeqMark,
    terms: submitTerms(),
  });
  const { status, ...rest } = out;
  return json(rest, status);
}
export const POST = guarded(post);
