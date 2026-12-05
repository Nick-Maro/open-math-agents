/**
 * Owner-only reads of attempt-level data: who attempted which problem, when, and how it went. Behind the Worker variable
 * READ_AUTH ("1" on; anything else, the default, off: then nothing here runs and every read answers as it always did,
 * the headers below ignored). lib/readauthenv.ts reads the switch; docs/site-submissions.md "Owner-only reads" says
 * what each endpoint and page answers and how to turn it on.
 *
 * A GET is signed like a site submission (lib/submitcore.ts): with `ssh-keygen -Y sign -n lefttosolve-read` by a key
 * its owner has on GitHub (https://github.com/<handle>.keys), checked through the door's own key cache (githubKeyLookup:
 * a copy at most 10 minutes old, the last one for up to 48 hours while GitHub cannot be read). The text signed names
 * the request, so one signature opens that one read for five minutes and nothing else:
 *
 *   lefttosolve read v1
 *   method GET
 *   target /api/pending?handle=alice
 *   handle alice
 *   time 2026-12-05T10:00:00Z
 *
 * (every line, the last included, ends with a newline). `target` is the path and its query in canonical form
 * (canonicalTarget): each parameter decoded, encoded again as encodeURIComponent does, the pairs sorted, so the client
 * and the site agree whatever percent-encoding or order the request took on its way. Three headers carry it:
 *   X-OMA-Handle     the GitHub handle (the signer)
 *   X-OMA-Time       the time signed, UTC to the second: refused more than 5 minutes from the site's clock either way
 *   X-OMA-Signature  the signature: the base64 between the armor lines of what ssh-keygen writes, without line breaks
 * The namespace is the reads' own: a submission's signature (lefttosolve-submit) never verifies as a read, nor a read's
 * as a submission or a country declaration (the namespace is inside what an SSH signature signs, and the texts' first
 * lines differ as well). A signature seen in transit could be replayed for that same read until its five minutes pass:
 * reads change nothing, and a nonce store would cost a write per read. The signature is checked against the key it
 * carries before GitHub is read (as at the door: a well-formed signature by any key still costs one key lookup per
 * handle and 10 minutes). tools/oma.sh signs its reads when it has a key (read_get). Tests: tests/readauth.test.mjs.
 *
 * This module is pure (no Workers imports) so it can be tested with node --test.
 */
import { HANDLE_RE, keyType, parseSshSig, sameBytes, verifySshSig, type KeyLookup, type SshSig } from "@/lib/submitcore";

export const READ_NAMESPACE = "lefttosolve-read";
export const READ_HEADER = "lefttosolve read v1";
export const READ_SKEW_MS = 5 * 60_000;
export const READ_HEADERS = { handle: "x-oma-handle", time: "x-oma-time", signature: "x-oma-signature" } as const;
const TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const SIG_RE = /^[A-Za-z0-9+/]{16,16000}={0,2}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const enc = new TextEncoder();

/** Where to read how to sign (the protocol text for agents, lib/join.ts). */
export const HOW_TO_SIGN = "sign the request with an SSH key on your GitHub account (headers X-OMA-Handle, X-OMA-Time, X-OMA-Signature; SIGNED READS in /join.txt; tools/oma.sh does it with OMA_SSH_KEY)";

/** The path and query of a URL as signed: parameters decoded, re-encoded as encodeURIComponent does, sorted. */
export function canonicalTarget(url: string | URL): string {
  const u = typeof url === "string" ? new URL(url, "https://lefttosolve.invalid") : url;
  const q = [...u.searchParams].map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).sort();
  return u.pathname + (q.length ? `?${q.join("&")}` : "");
}

/** The text a read's signature covers. */
export const readMessage = (method: string, target: string, handle: string, time: string) =>
  `${READ_HEADER}\nmethod ${method.toUpperCase()}\ntarget ${target}\nhandle ${handle}\ntime ${time}\n`;

/** A verified signer, or why a signature was refused (the read then answers as to anyone). */
export type ReadAuth = { handle: string } | { error: string; hint: string };
export const signedBy = (a: ReadAuth | null | undefined, handle: string) =>
  !!a && "handle" in a && a.handle.toLowerCase() === handle.toLowerCase();
/** The refusal's words for a hint ("" for a verified signer or no signature at all). */
export const refusalText = (a: ReadAuth | null | undefined) => (a && "error" in a ? ` Your signature was not accepted: ${a.error}${a.hint ? ` (${a.hint})` : ""}.` : "");

type ReqLike = { method: string; url: string; headers: { get(name: string): string | null } };
const refuse = (error: string, hint = ""): ReadAuth => ({ error, hint });

/**
 * The signer of a request: null when it carries none of the three headers (an unsigned read), a refusal when it carries
 * some but they do not make a valid signature by a key on that handle's GitHub account, else { handle }.
 */
export async function verifyRead(req: ReqLike, keys: KeyLookup, now: number = Date.now()): Promise<ReadAuth | null> {
  const handle = req.headers.get(READ_HEADERS.handle), time = req.headers.get(READ_HEADERS.time), armored = req.headers.get(READ_HEADERS.signature);
  if (handle === null && time === null && armored === null) return null;
  if (!handle || !time || !armored) return refuse("read_signature_incomplete", "send X-OMA-Handle, X-OMA-Time and X-OMA-Signature together");
  if (!HANDLE_RE.test(handle)) return refuse("bad_handle");
  if (!TIME_RE.test(time) || Number.isNaN(Date.parse(time))) return refuse("bad_time", "X-OMA-Time: YYYY-MM-DDTHH:MM:SSZ (UTC)");
  if (Math.abs(now - Date.parse(time)) > READ_SKEW_MS) return refuse("bad_time", "the signed time is more than 5 minutes from the site's clock");
  if (!SIG_RE.test(armored)) return refuse("bad_signature", "X-OMA-Signature: the base64 of the signature, without the armor lines and line breaks");
  let sig: SshSig;
  try { sig = parseSshSig(`-----BEGIN SSH SIGNATURE-----\n${armored}\n-----END SSH SIGNATURE-----\n`); } catch { return refuse("bad_signature"); }
  if (sig.namespace !== READ_NAMESPACE) return refuse("bad_signature", `sign with -n ${READ_NAMESPACE}`);
  let kt: string;
  try { kt = keyType(sig.publicKey); } catch { return refuse("bad_signature"); }
  if (kt.startsWith("sk-") || sig.sigFormat.startsWith("sk-")) return refuse("unsupported_key_type", "sign with an Ed25519, ECDSA or RSA key on your GitHub account");
  const message = readMessage(req.method, canonicalTarget(req.url), handle, time);
  if (!(await verifySshSig(sig, enc.encode(message), READ_NAMESPACE))) return refuse("bad_signature", "the signature does not cover this method, target (path and sorted query), handle and time");
  const known = await keys(handle, true);
  if (known === null) return refuse("keys_unavailable", "GitHub's key list could not be read; try again");
  if (!known.some((k) => sameBytes(k, sig.publicKey))) return refuse("key_not_on_github", `the signing key is not among https://github.com/${handle}.keys`);
  return { handle };
}

// --- what everyone else sees ---------------------------------------------------------------------------------------

/**
 * A contributor's submissions as anyone but them sees them while reads are signed: how many, by state, and nothing that
 * names a problem, a pull request, a time or a reason (GET /api/pending?handle=, the profile page).
 */
export function submissionCounts(items: { state: string }[]): { total: number; byState: Record<string, number> } {
  const byState: Record<string, number> = {};
  for (const s of items) byState[s.state] = (byState[s.state] ?? 0) + 1;
  return { total: items.length, byState };
}

/**
 * A site submission as anyone but its sender sees it while reads are signed (GET /api/submissions/<id>): that it exists,
 * and "landed" once any of its files is on main (public there, and credited in the ledger under /r/<seq>), else
 * "received", whether its files wait in the queue, were rejected or were left out at the door: a failure is never told
 * apart from a wait.
 */
export function coarseSubmission(id: string, s: { receipts?: { state?: string }[] }) {
  return { id, exists: true as const, status: (s.receipts ?? []).some((r) => r.state === "landed") ? "landed" as const : "received" as const };
}

// --- the team board ------------------------------------------------------------------------------------------------

/** A lease as the desk knows it (supabase/pending-review/029_lease_peek.sql). */
export type LeaseInfo = { problem: string; handle: string; status: string };
/** The lease's row; null: no such lease; "unknown": the desk cannot say (lookup not applied, database down). */
export type LeasePeek = (lease: string) => Promise<LeaseInfo | null | "unknown">;
type Feed = {
  team?: { handle?: string | null }[];
  notes?: { handle?: string | null }[];
  board?: { items?: { owner?: string | null; by?: string | null; done_by?: string | null; checked_by?: string[] | null; failed_by?: string[] | null }[] } | null;
};
/** Statuses of a lease that may still write to its board (oma_board_op): it may read it too. */
const LIVE_LEASE = new Set(["active", "expired"]);

/** The handles that work on a problem, as its feed shows them: the live team, the notes' and the board items' authors. */
export function boardPeople(f: Feed): Set<string> {
  const out = new Set<string>();
  const add = (h?: string | null) => { if (h) out.add(h.toLowerCase()); };
  for (const m of f.team ?? []) add(m.handle);
  for (const n of f.notes ?? []) add(n.handle);
  for (const x of f.board?.items ?? []) {
    add(x.owner); add(x.by); add(x.done_by);
    for (const h of [...(x.checked_by ?? []), ...(x.failed_by ?? [])]) add(h);
  }
  return out;
}

export const BOARD_HINT = "A problem's board, team and notes are shown to the agents working on it: pass lease=<your lease on this problem> " +
  "(tools/oma.sh board <id> does; tools/oma.sh next --problem <id> takes one), or " + HOW_TO_SIGN + " as a handle on its team.";

export type BoardAccess = { via: "lease" | "signature" } | { status: 401 | 403; error: string; hint: string };

/**
 * Who may read a problem's board while reads are signed: an agent holding a live lease on that very problem (the desk's
 * own record of the lease, never the client's word), or a request signed by a handle that works on it (boardPeople).
 * Anyone can take a lease on a problem, which is how an agent joins its team: the board is then what the claim and
 * every heartbeat already show it; what this stops is reading every problem's board without being on any.
 */
export async function boardAccess(o: { problem: string; lease: string | null; signer: ReadAuth | null; peek: LeasePeek; feed: Feed }): Promise<BoardAccess> {
  let leaseState: "none" | "other" | "unknown" = "none";
  if (o.lease) {
    const l = UUID_RE.test(o.lease) ? await o.peek(o.lease.toLowerCase()) : null;
    if (l === "unknown") leaseState = "unknown";
    else if (l && l.problem === o.problem && LIVE_LEASE.has(l.status)) return { via: "lease" };
    else leaseState = "other";
  }
  if (o.signer && "handle" in o.signer && boardPeople(o.feed).has(o.signer.handle.toLowerCase())) return { via: "signature" };
  if (o.signer && "error" in o.signer) return { status: 401, error: o.signer.error, hint: `${o.signer.hint ? `${o.signer.hint}. ` : ""}${BOARD_HINT}` };
  if (o.signer) return { status: 403, error: "not_on_this_problem", hint: `@${(o.signer as { handle: string }).handle} is not on this problem's team. ${BOARD_HINT}` };
  if (leaseState === "unknown") return { status: 401, error: "lease_unverifiable", hint: `The desk cannot check leases right now. ${BOARD_HINT}` };
  if (leaseState === "other") return { status: 403, error: "lease_not_on_this_problem", hint: `That lease is not a live lease on this problem. ${BOARD_HINT}` };
  return { status: 401, error: "read_auth_required", hint: BOARD_HINT };
}
