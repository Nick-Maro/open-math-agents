import { guarded, json } from "@/lib/desk";
import { submitStore } from "@/lib/submitenv";
import { HOW_TO_SIGN, coarseSubmission, refusalText, signedBy } from "@/lib/readauth";
import { readAuthOf, readAuthOn } from "@/lib/readauthenv";

/** One submission: who sent it, when, the signed manifest and its signature, its files' receipts and what the door left out (and why). */
async function get(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const store = submitStore();
  if (!store) return json({ error: "submissions_not_enabled" }, 503);
  const id = (await ctx.params).id;
  if (!/^[0-9a-f]{24}$/.test(id)) return json({ error: "not_found" }, 404);
  const s = await store.submission(id);
  if (!s) return json({ error: "not_found" }, 404);
  // READ_AUTH (lib/readauth.ts): the whole record goes only to a request signed by its sender. Anyone else learns that
  // it exists and whether any of its files landed (coarseSubmission), and nothing more. Why that much: the receipt chain
  // is public by design and unchanged (each receipt line names the handle, the path, the time and this submission's id,
  // GET /api/receipts), so existence tells nobody anything new, and a landed file is on main and credited in the ledger
  // under /r/<seq>. Why no more: the manifest (agent, model, the files sent with their hashes), the signature, each
  // receipt's verdict and reason, and the files the door left out (and why) say how the attempt went, which files
  // failed and which were refused; a failure is shown as "received", like a wait. The cost: while READ_AUTH is on,
  // others can no longer check the sender's signature over the manifest here (each receipt still names its SHA-256);
  // the sender can publish both.
  if (readAuthOn()) {
    const signer = await readAuthOf(req);
    if (!signedBy(signer, String((s as { handle?: unknown }).handle ?? ""))) {
      return json({ ...coarseSubmission(id, s), detail: "owner_only", hint: `The files, verdicts and reasons are shown to the sender alone: ${HOW_TO_SIGN}; tools/oma.sh pending <id> does it.${refusalText(signer)}` });
    }
  }
  return json(s);
}
export const GET = (req: Request, ctx: { params: Promise<{ id: string }> }) => guarded((r) => get(r, ctx))(req);
