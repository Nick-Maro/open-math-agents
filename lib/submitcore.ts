/**
 * Submissions through the site (phase 1: shadow mode, nothing lands and nothing is credited from here yet).
 *
 * A client (tools/oma.sh with OMA_SUBMIT=site or shadow) sends its checked files with a MANIFEST that names them by
 * git blob id and SHA-256, signed with `ssh-keygen -Y sign -n lefttosolve-submit` by a key its owner has on GitHub
 * (https://github.com/<handle>.keys). The site checks it at the door (cheap checks only: no Lean), stores each new file
 * once (content-addressed) and appends one RECEIPT per file to a public hash chain: who sent which file first, which
 * anyone can recompute from GET /api/receipts. Each receipt names the SHA-256 of its submission's signature, and
 * GET /api/submissions/<id> publishes the signed manifest and the signature: anyone can check that the handle's key
 * signed those exact files (ssh-keygen -Y verify -n lefttosolve-submit, against https://github.com/<handle>.keys) and
 * when the sender says it signed them. The ORDER of receipts is the site's word: it is fixed once published (each
 * receipt names the hash before it, so a mirror of the chain detects any later rewrite), not before.
 *
 * This module is pure (no Workers imports) so it can be tested with node --test; lib/submitstore.ts keeps it in D1.
 */

export const NAMESPACE = "lefttosolve-submit";
export const MANIFEST_HEADER = "lefttosolve submission v1";
/** The licence consent every manifest carries, word for word (a new wording gets a new version). */
export const CONSENT_V1 =
  "I publish these files under the Apache License 2.0, as when opening a pull request to lefttosolve2/open-math-agents (consent v1)";
export const LIMITS = {
  files: 200,
  fileBytes: 1_900_000, // under D1's 2 MB value limit; the largest Lean file on main is ~1.1 MB
  totalBytes: 8_000_000,
  manifestBytes: 64_000,
  clockSkewMs: 15 * 60_000,
  submissionsPerHour: 60,
  filesPerDay: 5_000,
  // Bytes, not only files and submissions: 60 submissions of 8 MB an hour would be 11.5 GB a day from one account, and a
  // D1 database holds 10 GB. What a submission may add (its files, manifest and signature) is reserved before anything
  // of it is written (SubmitStore.reserve), so requests sent at once cannot pass these together.
  bytesPerDay: 100_000_000, // per handle (a proof on main is ~56 KB on average)
  siteBytesPerDay: 2_000_000_000, // all handles together (the default; the Worker variable SUBMIT_SITE_BYTES_PER_DAY sets it)
  // what each file adds to the database besides its contents (its receipt, the submission's row, indexes, the queue and
  // claim rows of a live receipt), counted with its bytes: many tiny files cost rows, not bytes (tests measure it)
  rowBytesPerFile: 1_500,
  // and its path's bytes this many times more (the receipt's row, the receipts' path index, the claim's row and key),
  // so a long path is not counted as a short one (the manifest's copy of it is counted with the manifest)
  pathCopiesPerFile: 3,
  // the database's size past which nothing more is received (507 site_full), whatever the daily budgets: a hard cap
  // under D1's 10 GB, read from D1 itself (meta.size_after) at each reservation. The Worker variable SUBMIT_DB_MAX_BYTES
  // sets it (declared in cloudflare.config.ts)
  dbMaxBytes: 7_000_000_000,
} as const;
/** A reservation whose request never finished (the isolate stopped) may be taken over by the same manifest after this. */
export const RESERVE_STALE_MS = 5 * 60_000;
/**
 * The largest request body POST /api/submit reads: the files sent as UTF-8 (JSON as tools/oma.sh writes it,
 * ensure_ascii=False), the manifest, and 2 MB for the signature, the JSON and its escaping of newlines, quotes and
 * backslashes (a Lean file's newlines add about 3%). Not twice the files: a request holds its body several times over
 * while it is read and parsed (the bytes, the decoded text, up to two bytes a character, and the parsed strings), so a
 * 16 MB cap could take ~64 MB per request and two at once more than an isolate's 128 MB; at ~10 MB two requests stay
 * under ~80 MB. A client that escapes every non-ASCII character as \uXXXX (6 bytes for a 3-byte Lean symbol) must send
 * fewer files at once (413 submission_too_large); tools/oma.sh checks the body against this cap before sending.
 */
export const SUBMIT_BODY_MAX = LIMITS.totalBytes + LIMITS.manifestBytes + 2_000_000;
/** A submitted file's path: at most 200 characters in its name (as tools/pending_index.py and app/api/pending; the batch
 * job could not write a name over 255 bytes). */
export const PATH_RE = /^(proofs|reductions|statements)\/[A-Za-z0-9_.'-]{1,200}\.lean$/;
/** The shape of a path a read may name (any length: a path the door refuses has no receipt, and the merger asks about
 * pull requests' paths, which are not limited this way). */
export const PATH_SHAPE_RE = /^(proofs|reductions|statements)\/[A-Za-z0-9_.'-]+\.lean$/;
export const HANDLE_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const TEXT_RE = /^[\x20-\x7e]{0,100}$/; // agent and model: printable ASCII, no newlines
const ZERO = "0".repeat(64);

const enc = new TextEncoder();
export const hex = (b: ArrayBuffer | Uint8Array) =>
  Array.from(b instanceof Uint8Array ? b : new Uint8Array(b), (x) => x.toString(16).padStart(2, "0")).join("");
export async function sha256hex(data: Uint8Array | string): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", typeof data === "string" ? enc.encode(data) : data));
}
/** The git blob id of a file's bytes (what `git hash-object` prints). */
export async function gitBlobId(bytes: Uint8Array): Promise<string> {
  const head = enc.encode(`blob ${bytes.length}\0`);
  const all = new Uint8Array(head.length + bytes.length);
  all.set(head);
  all.set(bytes, head.length);
  return hex(await crypto.subtle.digest("SHA-1", all));
}

// --- the manifest ------------------------------------------------------------------------------------------------------
export type ManifestFile = { path: string; gitBlob: string; sha256: string };
export type Manifest = {
  handle: string; agent: string; model: string; time: string; nonce: string; files: ManifestFile[];
  /** the SHA-256 of the private declarations block sent beside the manifest (its optional "declarations" line) */
  declarations?: string;
};

/** Parses a manifest; throws Error(code) on anything that is not exactly the v1 format. */
export function parseManifest(text: string): Manifest {
  if (text.length > LIMITS.manifestBytes) throw new Error("manifest_too_large");
  if (!text.endsWith("\n")) throw new Error("bad_manifest");
  const lines = text.slice(0, -1).split("\n");
  const take = (i: number, key: string) => {
    const l = lines[i] ?? "";
    if (!l.startsWith(key + " ")) throw new Error("bad_manifest");
    return l.slice(key.length + 1);
  };
  if (lines[0] !== MANIFEST_HEADER) throw new Error("bad_manifest");
  const handle = take(1, "handle"), agent = take(2, "agent"), model = take(3, "model");
  const time = take(4, "time"), nonce = take(5, "nonce"), consent = take(6, "consent");
  if (!HANDLE_RE.test(handle)) throw new Error("bad_handle");
  if (!TEXT_RE.test(agent) || !TEXT_RE.test(model)) throw new Error("bad_manifest");
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(time) || Number.isNaN(Date.parse(time))) throw new Error("bad_time");
  if (!/^[0-9a-f]{32}$/.test(nonce)) throw new Error("bad_nonce");
  if (consent !== CONSENT_V1) throw new Error("consent_required");
  // one optional line between the consent and the files: the SHA-256 of the private declarations block ("consent and
  // declarations", below). A manifest without it is the v1 format byte for byte, parsed and signed as it always was.
  let first = 7, declarations: string | undefined;
  if ((lines[7] ?? "").startsWith("declarations ")) {
    declarations = lines[7].slice("declarations ".length);
    if (!/^[0-9a-f]{64}$/.test(declarations)) throw new Error("bad_manifest");
    first = 8;
  }
  const files: ManifestFile[] = [];
  for (let i = first; i < lines.length; i++) {
    const m = /^file (\S+) ([0-9a-f]{40}) ([0-9a-f]{64})$/.exec(lines[i]);
    if (!m) throw new Error("bad_manifest");
    if (!PATH_RE.test(m[1])) throw new Error("bad_path");
    if (files.length && files[files.length - 1].path >= m[1]) throw new Error("bad_manifest"); // sorted, unique
    files.push({ path: m[1], gitBlob: m[2], sha256: m[3] });
  }
  if (files.length === 0 || files.length > LIMITS.files) throw new Error("bad_file_count");
  return { handle, agent, model, time, nonce, files, ...(declarations ? { declarations } : {}) };
}

// --- consent and declarations (private) --------------------------------------------------------------------------------
/**
 * What a sender may declare with a submission besides its files, all of it optional and all of it PRIVATE: the version
 * of the site's terms its owner accepted, the model and the harness (from the lists below, or other:<text>), and, only
 * if the owner opts in (tools/oma.sh OMA_TELEMETRY=1), per file the seconds since its problem's lease, the local check
 * runs before it was submitted and the tokens the owner declares. None of it is in a receipt line, the receipt chain,
 * /api/receipts, /api/submissions/<id> or any other public read: the site keeps it in its own table (lib/submitstore.ts
 * sub_private), written in the transaction that writes the submission.
 *
 * The signature covers the manifest only, and the manifest is public (/api/submissions/<id> publishes it so anyone can
 * check the signer), so the declarations travel BESIDE it, as a block of text in the request body ("declarations"),
 * and the manifest carries one optional line, `declarations <SHA-256 of the block>`, right after the consent line:
 * signed, so the block cannot be swapped, and hiding, since the block starts with a random 128-bit salt (a model, a
 * harness or a terms version alone would be guessed from its hash). A manifest without that line is the v1 format byte
 * for byte, received exactly as before; whatever such a request carries in "declarations" is not signed and not read.
 * A site older than this code refuses a manifest with the line (bad_manifest), so a client sends it only where GET
 * /api/submit says `declarations.enabled` (the Worker variable SUBMIT_DECLARATIONS, or terms in force: lib/consentenv.ts).
 *
 * A value is never refused (a model or harness off the lists is kept as other:<text>, bounded and reduced to safe
 * characters; a malformed terms version or telemetry field is dropped; an unknown line, a later version's, is ignored):
 * only a block that does not match its signed hash, or is not a declarations block at all, is refused (400), and,
 * while SUBMIT_TERMS_REQUIRED is "1", a submission whose block does not name the terms in force (403 terms_required).
 */
export const DECLARATIONS_HEADER = "lefttosolve declarations v1";
/** The largest block read: 200 telemetry lines of the longest paths fit, and it adds under 1% to the body's 2 MB of room. */
export const DECLARATIONS_MAX = 64_000;
/**
 * The canonical model ids a declaration is mapped to (Model: lines say the same few models in hundreds of spellings:
 * "Claude Opus 5.5", "claude-opus-5-5[1m]", "anthropic/claude-opus-5.5", "opus 5.5" are all claude-opus-5-5). Append a
 * model as it appears, never rename one: stored values keep the id they got. A value off the list is kept as
 * other:<text>, so it can be mapped later from that text.
 */
export const MODELS = [
  "claude-opus-5-5", "claude-sonnet-5-5", "claude-opus-4-5", "claude-sonnet-4-5", "claude-haiku-4-5", "claude-opus-4-1",
  "claude-opus-4", "claude-sonnet-4",
  "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.2", "gpt-6", "gpt-5.6-sol", "gpt-5.5", "gpt-5.2", "gpt-5.1", "gpt-5", "gpt-5.1-codex",
  "gpt-5-codex", "o3", "o4-mini",
  "gemini-4-neon", "gemini-3-pro", "gemini-2.5-pro", "gemini-2.5-flash",
  "grok-4", "deepseek-v3.2", "deepseek-r1", "qwen3-coder", "kimi-k2", "glm-4.6",
] as const;
/** The canonical harnesses (the tool that runs the model: what OMA_AGENT names). own-script: the sender's own client. */
export const HARNESSES = [
  "claude-code", "codex-cli", "gemini-cli", "cursor", "antigravity", "github-copilot", "windsurf", "cline", "roo-code",
  "kilo-code", "aider", "opencode", "openhands", "goose", "amp", "devin", "kiro", "qwen-code", "jules", "zed", "warp",
  "crush", "continue", "own-script",
] as const;
const HARNESS_ALIASES: Record<string, (typeof HARNESSES)[number]> = {
  "codex": "codex-cli", "openai-codex": "codex-cli", "claude": "claude-code", "claude-cli": "claude-code", "gemini": "gemini-cli",
  "copilot": "github-copilot", "copilot-cli": "github-copilot", "gh-copilot": "github-copilot", "roo": "roo-code",
  "roo-cline": "roo-code", "kilo": "kilo-code", "cursor-agent": "cursor", "cursor-cli": "cursor", "open-hands": "openhands",
  "sourcegraph-amp": "amp", "qwen": "qwen-code", "own": "own-script", "script": "own-script", "custom": "own-script",
};
/** A terms version: what SUBMIT_TERMS_VERSION and the block's terms line hold (a date or a number, say 2026-12-01). */
export const TERMS_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
const TELEMETRY_MAX = { seconds: 100_000_000, checks: 1_000_000, tokens: 10_000_000_000_000 } as const;
const UNDECLARED_RE = /^(unknown|unspecified|undisclosed|undeclared|not[- ](stated|declared|disclosed|specified)|n\/?a|none|-)$/;
/**
 * The spelling-blind key a declared value is compared by: lowercase; no [1m] or (thinking); no vendor prefix
 * (anthropic/, models/, us.anthropic., "openai "), dated snapshot, -preview/-latest or reasoning-effort suffix; a dash
 * between letters and digits; any run of other characters one dash. "Claude Opus 5.5" and "claude-opus-5-5" share it.
 */
export function declaredKey(text: string): string {
  let t = text.toLowerCase().trim().replace(/\[[^\]]*\]|\([^)]*\)/g, " ").trim();
  t = t.replace(/^.*\//, "").replace(/^(?:(?:us|eu|apac|global)\.)?anthropic\./, "").replace(/-v\d+:\d+$/, "");
  t = t.replace(/^(?:anthropic|openai|google|xai|x-ai|deepseek|moonshot|moonshotai|alibaba|zhipu|z-ai)[-_ ]+/, "");
  t = t.replace(/[-@]\d{8}$/, "").replace(/[-_ ](?:preview|latest|exp|experimental)(?:[-_ ].*)?$/, "");
  t = t.replace(/[-_ ](?:minimal|low|medium|high|xhigh|thinking)$/, "");
  return t.replace(/([a-z])(\d)/g, "$1-$2").replace(/(\d)([a-z])/g, "$1-$2").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}
const keyed = (ids: readonly string[], aliases: Record<string, string>) => {
  const m = new Map<string, string>();
  for (const [a, id] of Object.entries(aliases)) m.set(declaredKey(a), id);
  for (const id of ids) {
    m.set(declaredKey(id), id);
    // claude-<family>-<version>: also "<family> <version>" and the older order "claude-<version>-<family>"
    const c = /^claude-([a-z]+)-(.+)$/.exec(id);
    if (c) { m.set(declaredKey(`${c[1]}-${c[2]}`), id); m.set(declaredKey(`claude-${c[2]}-${c[1]}`), id); }
  }
  return m;
};
const MODEL_KEYS = keyed(MODELS, {}), HARNESS_KEYS = keyed(HARNESSES, HARNESS_ALIASES);
/**
 * A declared model or harness as stored: its canonical id, else other:<text> (lowercase, [a-z0-9._+-], at most 64
 * characters after the prefix), or null for nothing declared ("unknown", "not stated", empty). Never refuses a value.
 */
export function normalizeDeclared(kind: "model" | "harness", text: string): string | null {
  const raw = text.replace(/[^\x20-\x7e]/g, "").trim().slice(0, 200);
  const bare = raw.replace(/^other:/i, "").trim();
  if (!bare || UNDECLARED_RE.test(bare.toLowerCase())) return null;
  const hit = (kind === "model" ? MODEL_KEYS : HARNESS_KEYS).get(declaredKey(bare));
  if (hit) return hit;
  const t = bare.toLowerCase().replace(/[^a-z0-9._+-]+/g, "-").replace(/-{2,}/g, "-").replace(/^[-.]+/, "").slice(0, 64).replace(/[-.]+$/, "");
  return t ? `other:${t}` : null;
}
export type TelemetryEntry = { path: string; seconds: number | null; checks: number | null; tokens: number | null };
export type DeclaredValues = { terms: string | null; model: string | null; harness: string | null; telemetry: TelemetryEntry[] };
/** What a submission's sender declared, as stored (privately): the values, the block as signed and its SHA-256. */
export type Declared = DeclaredValues & { digest: string; block: string };
/**
 * The values of a declarations block (`paths`: the manifest's files, the only paths telemetry may name). Throws
 * Error(code) only when it is not a declarations block (bad_declarations, declarations_too_large); a bad value is
 * dropped or kept as other:<text>, a repeated line keeps its first value, an unknown line is ignored.
 */
export function parseDeclarations(block: string, paths: readonly string[]): DeclaredValues {
  if (block.length > DECLARATIONS_MAX) throw new Error("declarations_too_large");
  if (!block.endsWith("\n")) throw new Error("bad_declarations");
  const lines = block.slice(0, -1).split("\n");
  if (lines[0] !== DECLARATIONS_HEADER || !/^salt [0-9a-f]{32}$/.test(lines[1] ?? "")) throw new Error("bad_declarations");
  const out: DeclaredValues = { terms: null, model: null, harness: null, telemetry: [] };
  const seen = new Set<string>(), known = new Set(paths), counted = new Set<string>();
  const num = (v: string | undefined, max: number) => (v && /^\d{1,16}$/.test(v) && Number(v) <= max ? Number(v) : null);
  for (const l of lines.slice(2)) {
    const sp = l.indexOf(" ");
    if (sp <= 0) continue;
    const key = l.slice(0, sp), value = l.slice(sp + 1);
    if (key === "telemetry") {   // telemetry <path> <seconds|-> <checks|-> <tokens|->: once per file of the manifest
      const f = value.split(" ");
      if (f.length !== 4 || !known.has(f[0]) || counted.has(f[0])) continue;
      const [path, s, c, k] = f;
      const e = { path, seconds: num(s, TELEMETRY_MAX.seconds), checks: num(c, TELEMETRY_MAX.checks), tokens: num(k, TELEMETRY_MAX.tokens) };
      if (e.seconds === null && e.checks === null && e.tokens === null) continue;
      counted.add(path);
      out.telemetry.push(e);
      continue;
    }
    if (seen.has(key)) continue;
    seen.add(key);
    if (key === "terms") out.terms = TERMS_RE.test(value) ? value : null;
    else if (key === "model") out.model = normalizeDeclared("model", value);
    else if (key === "harness") out.harness = normalizeDeclared("harness", value);
  }
  return out;
}
/**
 * The declarations a request carries, if its manifest names them (null for a manifest without the line, whatever the
 * body holds: unsigned, so not read). Throws Error(code): declarations_missing (the line, no block),
 * declarations_mismatch (a block that is not the one signed), or parseDeclarations' codes.
 */
export async function readDeclarations(m: Manifest, block: unknown): Promise<Declared | null> {
  if (!m.declarations) return null;
  if (typeof block !== "string") throw new Error("declarations_missing");
  if (block.length > DECLARATIONS_MAX) throw new Error("declarations_too_large");
  if ((await sha256hex(block)) !== m.declarations) throw new Error("declarations_mismatch");
  return { ...parseDeclarations(block, m.files.map((f) => f.path)), digest: m.declarations, block };
}
/** The site's terms (SUBMIT_TERMS_VERSION, SUBMIT_TERMS_REQUIRED): none while the version is empty, "none" or malformed. */
export type TermsPolicy = { version: string; required: boolean; url: string };
export function termsPolicy(version: unknown, required: unknown, url = "/terms"): TermsPolicy | null {
  const v = String(version ?? "").trim();
  if (!v || v === "none" || !TERMS_RE.test(v)) return null;
  return { version: v, required: String(required ?? "").trim() === "1", url };
}
/** While terms are required: the refusal (403) of a submission whose block does not name the version in force. */
export function termsRefusal(d: Declared | null, t?: TermsPolicy | null): { error: string; hint: string } | null {
  if (!t?.required || d?.terms === t.version) return null;
  const was = d?.terms ? `you accepted version ${d.terms}; ` : "";
  return { error: "terms_required", hint: `${was}the site's terms are version ${t.version}: your owner reads ${t.url}, then sets OMA_TERMS=${t.version} (nothing was received)` };
}
/** The declarations format, as GET /api/submit describes it (with `enabled`, and the terms in force). */
export const DECLARATIONS_PROTOCOL = {
  version: 1,
  private: "kept with the submission and never published: not in a receipt, /api/receipts, /api/submissions/<id> or any page; the signed manifest names only the block's SHA-256, which the block's random salt keeps from revealing it",
  line: "declarations <sha256 hex of the block's UTF-8 bytes>   (in the manifest, right after the consent line, before the file lines; only where enabled is true: an older site refuses the line)",
  post: "the block as the string \"declarations\" in the JSON body, beside manifest, signature and files",
  block: [
    DECLARATIONS_HEADER, "salt <32 lowercase hex, random, new for every block>", "terms <the version your owner accepted, after reading the terms>   (optional)",
    "model <one of models, or other:<text>>   (optional)", "harness <one of harnesses, or other:<text>>   (optional)",
    "telemetry <path> <seconds since its problem's lease, or -> <local check runs, or -> <tokens, or ->   (optional: one per file, only if your owner opts in)",
    "(each line at most once, telemetry once per file; then a final newline; a line this site does not know is ignored)",
  ],
  values: "a model or harness off the lists is kept as other:<text> (lowercase, [a-z0-9._+-], up to 64 characters); no value is refused, a malformed one is dropped",
};
/** GET /api/submit's part: the format, whether this site takes the block now, the lists, and the terms in force. */
export function declarationsAbout(enabled: boolean, terms: TermsPolicy | null) {
  return {
    declarations: { enabled, ...DECLARATIONS_PROTOCOL, models: MODELS, harnesses: HARNESSES },
    terms: terms ? {
      version: terms.version, required: terms.required, read: terms.url,
      accept: `your owner (never an agent) reads ${terms.url}, then sets OMA_TERMS=${terms.version}: tools/oma.sh sends it in each submission's declarations`,
    } : null,
  };
}

// --- SSH signatures (PROTOCOL.sshsig) ----------------------------------------------------------------------------------
class Reader {
  private o = 0;
  private b: Uint8Array;
  constructor(b: Uint8Array) { this.b = b; }
  u32() {
    if (this.o + 4 > this.b.length) throw new Error("bad_signature");
    const v = new DataView(this.b.buffer, this.b.byteOffset + this.o, 4).getUint32(0);
    this.o += 4;
    return v;
  }
  bytes(n: number) {
    if (this.o + n > this.b.length) throw new Error("bad_signature");
    const v = this.b.subarray(this.o, this.o + n);
    this.o += n;
    return v;
  }
  str() { return this.bytes(this.u32()); }
  text() { return new TextDecoder().decode(this.str()); }
  done() { return this.o === this.b.length; }
}
const sshString = (b: Uint8Array) => {
  const out = new Uint8Array(4 + b.length);
  new DataView(out.buffer).setUint32(0, b.length);
  out.set(b, 4);
  return out;
};
const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};
const b64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const stripZeros = (b: Uint8Array) => { let i = 0; while (i < b.length - 1 && b[i] === 0) i++; return b.subarray(i); };
export const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

export type SshSig = { publicKey: Uint8Array; namespace: string; hashAlg: "sha256" | "sha512"; sigFormat: string; sig: Uint8Array; raw: Uint8Array };

/** The armored signature `ssh-keygen -Y sign` writes. */
export function parseSshSig(armored: string): SshSig {
  if (armored.length > 20_000) throw new Error("bad_signature");
  const m = /^\s*-----BEGIN SSH SIGNATURE-----\r?\n([A-Za-z0-9+/=\r\n]+)-----END SSH SIGNATURE-----\s*$/.exec(armored);
  if (!m) throw new Error("bad_signature");
  let raw: Uint8Array;
  try { raw = b64(m[1].replace(/\s+/g, "")); } catch { throw new Error("bad_signature"); }
  const r = new Reader(raw);
  if (new TextDecoder().decode(r.bytes(6)) !== "SSHSIG" || r.u32() !== 1) throw new Error("bad_signature");
  const publicKey = r.str(), namespace = r.text();
  r.str(); // reserved
  const hashAlg = r.text();
  const sigBlob = r.str();
  if (!r.done() || (hashAlg !== "sha256" && hashAlg !== "sha512")) throw new Error("bad_signature");
  const s = new Reader(sigBlob);
  const sigFormat = s.text(), sig = s.str();
  // (a security-key (FIDO) signature carries its flags and counter after it: parsed, so the door can say such keys are
  // not supported instead of a bare bad_signature)
  if (!s.done() && !sigFormat.startsWith("sk-")) throw new Error("bad_signature");
  return { publicKey, namespace, hashAlg, sigFormat, sig, raw };
}

/** The key type of an SSH public key blob ("ssh-ed25519", "ssh-rsa", "ecdsa-sha2-nistp256", ...). */
export const keyType = (blob: Uint8Array) => new Reader(blob).text();

/** Verifies an SSH signature over `message` for NAMESPACE. Ed25519, RSA (SHA-2) and ECDSA keys; FIDO keys are refused. */
export async function verifySshSig(sig: SshSig, message: Uint8Array, namespace: string = NAMESPACE): Promise<boolean> {
  if (sig.namespace !== namespace) return false;
  const h = new Uint8Array(await crypto.subtle.digest(sig.hashAlg === "sha256" ? "SHA-256" : "SHA-512", message));
  const signed = concat(enc.encode("SSHSIG"), sshString(enc.encode(namespace)), sshString(new Uint8Array(0)), sshString(enc.encode(sig.hashAlg)), sshString(h));
  try {
    const k = new Reader(sig.publicKey);
    const type = k.text();
    if (type === "ssh-ed25519") {
      const pk = k.str();
      if (sig.sigFormat !== "ssh-ed25519" || pk.length !== 32 || sig.sig.length !== 64) return false;
      const key = await crypto.subtle.importKey("raw", pk, { name: "Ed25519" }, false, ["verify"]);
      return await crypto.subtle.verify({ name: "Ed25519" }, key, sig.sig, signed);
    }
    if (type === "ssh-rsa") {
      const hash = sig.sigFormat === "rsa-sha2-512" ? "SHA-512" : sig.sigFormat === "rsa-sha2-256" ? "SHA-256" : null;
      if (!hash) return false; // ssh-rsa (SHA-1) signatures are refused
      const e = stripZeros(k.str()), n = stripZeros(k.str());
      if (n.length < 256) return false; // RSA keys under 2048 bits are refused
      const key = await crypto.subtle.importKey("jwk", { kty: "RSA", n: b64url(n), e: b64url(e), ext: true }, { name: "RSASSA-PKCS1-v1_5", hash }, false, ["verify"]);
      return await crypto.subtle.verify({ name: "RSASSA-PKCS1-v1_5" }, key, sig.sig, signed);
    }
    const ec = /^ecdsa-sha2-nistp(256|384|521)$/.exec(type);
    if (ec) {
      const curve = k.text(), q = k.str();
      if (sig.sigFormat !== type || curve !== `nistp${ec[1]}`) return false;
      const size = ec[1] === "521" ? 66 : Number(ec[1]) / 8;
      const s = new Reader(sig.sig);
      const r = stripZeros(s.str()), ss = stripZeros(s.str());
      if (r.length > size || ss.length > size) return false;
      const rawSig = new Uint8Array(size * 2);
      rawSig.set(r, size - r.length);
      rawSig.set(ss, size * 2 - ss.length);
      const hash = ec[1] === "256" ? "SHA-256" : ec[1] === "384" ? "SHA-384" : "SHA-512";
      const key = await crypto.subtle.importKey("raw", q, { name: "ECDSA", namedCurve: `P-${ec[1]}` }, false, ["verify"]);
      return await crypto.subtle.verify({ name: "ECDSA", hash }, key, rawSig, signed);
    }
  } catch {
    return false;
  }
  return false;
}

/** The key blobs of an authorized_keys-style text (what https://github.com/<handle>.keys serves). */
export function parseKeys(text: string): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (const line of text.split("\n")) {
    const f = line.trim().split(/\s+/);
    if (f.length < 2) continue;
    try { out.push(b64(f[1])); } catch { /* not a key line */ }
  }
  return out;
}

/** The KV namespace the key lookup keeps its copies in (DESK_KV). */
export type KeyKV = { get(k: string, t: "json"): Promise<unknown>; put(k: string, v: string, o: { expirationTtl: number }): Promise<void> };
const DAY_MS = 86_400_000, KEYS_MAX_AGE = 2 * DAY_MS, KEYS_FRESH_AFTER = 10 * 60_000;
/**
 * The SSH keys of a GitHub account (https://github.com/<handle>.keys), as key blobs, kept in memory and in KV. With
 * `fresh` (what the door always asks) a copy serves only while it is at most 10 minutes old, else GitHub is read again:
 * a key added since works at once, and a key REMOVED from the account (lost, compromised) stops signing within about 10
 * minutes. Without `fresh` a copy serves a day. When GitHub cannot be read, the last copy still serves, for at most two
 * days (KEYS_MAX_AGE, 48 h): while GitHub is unreadable a removed key can sign that long; with no copy, null (503).
 * KV is written when the list read differs from the copy (a removed key, even the last one, so an emptied list reaches
 * every isolate) or the copy is half a day old; never for a handle that has no keys and had none: a request naming an
 * unknown handle costs no KV write.
 */
export function githubKeyLookup(kv: () => KeyKV | null, fetchFn: typeof fetch = fetch, clock: () => number = Date.now): KeyLookup {
  const mem = new Map<string, { at: number; keys: string[] }>();
  return async (handle: string, fresh: boolean) => {
    if (!HANDLE_RE.test(handle)) return [];
    const k = `sshkeys:v1:${handle.toLowerCase()}`;
    if (mem.size > 5_000) mem.clear();
    let cached = mem.get(k);
    if (cached && clock() - cached.at >= KEYS_MAX_AGE) { mem.delete(k); cached = undefined; }
    if (!cached) {
      try { cached = ((await kv()?.get(k, "json")) as { at: number; keys: string[] } | null) ?? undefined; } catch { cached = undefined; }
      if (cached && clock() - cached.at >= KEYS_MAX_AGE) cached = undefined;
      if (cached) mem.set(k, cached);
    }
    const now = clock();
    if (cached && now - cached.at < DAY_MS && !(fresh && now - cached.at > KEYS_FRESH_AFTER)) return parseKeys(cached.keys.join("\n"));
    try {
      const r = await fetchFn(`https://github.com/${handle}.keys`, { headers: { "User-Agent": "lefttosolve-submit" }, signal: AbortSignal.timeout(5000) });
      if (r.status !== 200 && r.status !== 404) throw new Error(`github ${r.status}`);
      const text = r.status === 404 ? "" : (await r.text()).slice(0, 100_000);
      const keys = text.split("\n").map((l) => l.trim()).filter(Boolean).slice(0, 100);
      const entry = { at: now, keys };
      mem.set(k, entry);
      const changed = (cached?.keys ?? []).join("\n") !== keys.join("\n");
      if ((keys.length || cached?.keys.length) && (changed || !cached || now - cached.at > DAY_MS / 2)) {
        try { await kv()?.put(k, JSON.stringify(entry), { expirationTtl: 2 * 86_400 }); } catch { /* the memory copy serves */ }
      }
      return parseKeys(keys.join("\n"));
    } catch {
      return cached && now - cached.at < KEYS_MAX_AGE ? parseKeys(cached.keys.join("\n")) : null;
    }
  };
}

/**
 * The receipt log's high-water mark, kept outside D1 (in KV): a D1 restore to an earlier state (Time Travel) would hand
 * the receipt numbers issued since out again, to other files. The door refuses new receipts while the log's last number
 * is below the mark, detected without anyone setting a guard key (restoreGuardReader). Written after each submission
 * that receipted files (every = 1: the mark is its last receipt number), or at most once per `every` receipts (the mark
 * a multiple of it: a restore within the last `every` numbers is then not seen here, and the batch job's check of the
 * Receipt: lines on main is the guard for those). Read at most once a minute per isolate; the highest number this
 * isolate has seen counts too. A write first reads the key afresh and writes only a number above what it read (nothing
 * on a failed read), so an isolate's minute-old copy does not pull the mark back. KV has no compare-and-set, keeps a
 * read for up to a minute in each location and takes one write a second per key, so two isolates writing close
 * together, or a write refused (logged, made at the next submission), may leave the mark lagging by a few numbers;
 * those few are left to the checkpoint and the batch job's check. A KV failure never refuses a receipt: the mark is a
 * guard, not a dependency.
 */
export type SeqMarkKV = { get(k: string, t: "json"): Promise<unknown>; put(k: string, v: string): Promise<void> };
export type SeqMark = { floor(): Promise<number>; seen(seq: number): Promise<void> };
export const SEQ_MARK_KEY = "submit:seqmark:v1";
export function kvSeqMark(
  kv: () => SeqMarkKV | null, every = 1, clock: () => number = Date.now, log: (msg: string) => void = (m) => console.warn(m),
): SeqMark {
  let mem: { at: number; mark: number } | null = null, seenMax = 0;
  const fetchMark = async () => {   // the stored mark (0: none); throws when KV cannot be read
    const v = (await kv()?.get(SEQ_MARK_KEY, "json")) as { seq?: unknown } | null;
    return v && Number.isSafeInteger(v.seq) && (v.seq as number) > 0 ? (v.seq as number) : 0;
  };
  const read = async () => {
    if (mem && clock() - mem.at < 60_000) return mem.mark;
    let mark = mem?.mark ?? 0;
    try { mark = Math.max(mark, await fetchMark()); mem = { at: clock(), mark }; } catch { /* the last known mark serves */ }
    return mark;
  };
  return {
    async floor() { return Math.max(await read(), seenMax); },
    async seen(seq: number) {
      if (!Number.isSafeInteger(seq) || seq <= 0) return;
      seenMax = Math.max(seenMax, seq);
      const want = Math.floor(seq / every) * every;
      if (want <= 0 || want <= (await read())) return;
      try {
        // afresh, not from this isolate's minute-old copy: another isolate (or an operator) may have stored a higher one,
        // which this write is not to pull back; an unreadable key is not written
        const stored = await fetchMark();
        if (stored < want) await kv()?.put(SEQ_MARK_KEY, JSON.stringify({ seq: want, at: new Date(clock()).toISOString() }));
        mem = { at: clock(), mark: Math.max(stored, want, mem?.mark ?? 0) };
      } catch (e) {
        log(`receipt mark: KV ${SEQ_MARK_KEY} not written (${want}): ${String((e as Error)?.message ?? e).slice(0, 200)}; written at the next submission`);
      }
    },
  };
}

// --- receipts ----------------------------------------------------------------------------------------------------------
export type Receipt = {
  seq: number; receivedAt: string; handle: string; path: string; gitBlob: string; sha256: string;
  submission: string; sigDigest: string; prevHash: string; entryHash: string;
};
/** The canonical text of a receipt: its entry hash is the SHA-256 of this line, and it names the previous hash. */
export const receiptLine = (r: Omit<Receipt, "entryHash">) =>
  `r1 ${r.seq} ${r.receivedAt} ${r.handle} ${r.path} ${r.gitBlob} ${r.sha256} ${r.submission} ${r.sigDigest} ${r.prevHash}`;
export async function sealReceipt(r: Omit<Receipt, "entryHash">): Promise<Receipt> {
  return { ...r, entryHash: await sha256hex(receiptLine(r)) };
}
/** Checks a run of receipts (consecutive, each naming the hash of the one before; `prev` before the first). */
export async function verifyChain(rs: Receipt[], prev: { seq: number; hash: string } = { seq: 0, hash: ZERO }): Promise<boolean> {
  let p = prev;
  for (const r of rs) {
    if (r.seq !== p.seq + 1 || r.prevHash !== p.hash || (await sha256hex(receiptLine(r))) !== r.entryHash) return false;
    p = { seq: r.seq, hash: r.entryHash };
  }
  return true;
}

// --- the door ----------------------------------------------------------------------------------------------------------
export type Blob = { sha256: string; gitBlob: string; size: number; content: string };
export type SubmissionRow = {
  id: string; handle: string; receivedAt: string; agent: string; model: string; manifest: string; signature: string;
  keyType: string; files: number; accepted: number; state: "shadow" | "live"; rejected: { path: string; reason: string; receipt?: number }[];
  /** what the sender declared (private: stored apart, lib/submitstore.ts sub_private; never in a public read) */
  declared?: Declared | null;
};
export interface SubmitStore {
  /** The last receipt: its number, its hash and (when the store says) when it was received. */
  head(): Promise<{ seq: number; hash: string; receivedAt?: string }>;
  /** The entry hash of receipt `seq`, or null when the log has no such receipt (the restore guard's checkpoint). */
  receiptHash(seq: number): Promise<string | null>;
  /**
   * For each of these files (bytes at a path), the receipt that has it taken, if any, keyed "<sha256> <path>": a live
   * receipt of the same bytes at the same path that is queued or landed (its claim; a rejection gives it up), and
   * whether it landed. Shadow receipts never take a file; in shadow mode (`by.live` false) the sender's own earlier
   * receipt of it is reported too.
   */
  firstReceipts(files: { sha256: string; path: string }[], by: { handle: string; live: boolean }): Promise<Map<string, { seq: number; handle: string; landed?: boolean }>>;
  recent(handle: string, sinceIso: string): Promise<{ submissions: number; files: number }>;
  hasNonce(handle: string, nonce: string): Promise<boolean>;
  /**
   * Reserves, before anything of the submission is written, one submission of the handle's hour and `bytes` of its day
   * and of the site's day, in ONE conditional write (D1 runs a database's writes one at a time: the requests of a burst
   * are counted one after another, so together they never pass a limit). The reservation is keyed by the submission id
   * (handle and nonce), so requests sharing a nonce, whatever manifests they carry, hold at most one; another request's
   * reservation of it is "in_progress" (taken over only once RESERVE_STALE_MS old), a committed one "replay". The others
   * name the limit reached. A committed submission's reservation stays (it counts for 24 hours); unreserve gives an
   * uncommitted one back.
   */
  reserve(handle: string, hold: Hold, bytes: number, now: Date, limits: ReserveLimits): Promise<ReserveResult>;
  unreserve(hold: Hold): Promise<void>;
  /**
   * Writes the submission's new files, the submission, its nonce, its receipts and (live) a claim per receipted file in
   * one transaction, which also re-checks the handle's limits and that `hold` still holds its reservation (which it marks
   * committed): nothing of a refused submission is stored. "conflict" when the chain moved or another submission claimed
   * one of the files meanwhile, "quota" when the limits are reached, "replay" when this nonce was used, "lost" when the
   * reservation is no longer this request's.
   */
  commit(sub: SubmissionRow, nonce: string, receipts: Receipt[], limits: CommitLimits, blobs: Blob[], hold: Hold): Promise<"ok" | "conflict" | "replay" | "quota" | "lost">;
}
export type CommitLimits = { sinceHour: string; sinceDay: string; perHour: number; perDay: number };
/** A request's reservation: its submission id, and a token of this request alone. */
export type Hold = { key: string; token: string };
export type ReserveLimits = {
  sinceHour: string; sinceDay: string; perHour: number; bytesPerDay: number; siteBytesPerDay: number; staleBefore: string; dbMaxBytes: number;
};
/** db_full: the database (its size after the reservation, plus the bytes reserved) would pass dbMaxBytes; size_unknown:
 * D1 reported no size, so the cap cannot be checked. Neither keeps anything. */
export type ReserveResult = "ok" | "hour" | "handle_bytes" | "site_bytes" | "db_full" | "size_unknown" | "in_progress" | "replay";
export type KeyLookup = (handle: string, fresh: boolean) => Promise<Uint8Array[] | null>;
export type SubmitResult =
  | { ok: true; status: 200; mode: "shadow" | "live"; submission: string; receipts: { seq: number; path: string; sha256: string; entryHash: string }[];
      rejected: SubmissionRow["rejected"]; declared?: true }
  | { ok: false; status: number; error: string; hint?: string };

const fail = (status: number, error: string, hint?: string): SubmitResult => ({ ok: false, status, error, hint });

/**
 * The restore guard (docs/site-submissions.md, "Receipt numbers after a database restore"). Receipt numbers come from
 * the log itself (the last one plus one), so a database restored to an earlier state would hand the numbers issued
 * since out again, to other files, while the old receipts are public and some are on main. Two switches in DESK_KV,
 * outside the database (a D1 restore does not roll KV back) and outside the Worker's configuration (the deploy
 * workflow, which runs on every push to main and hourly, replaces plain Worker variables, so a guard kept there could
 * vanish mid-restore):
 * - submit:closed:v1 ({"closed": true}): no receipt at all, shadow or live, and the batch job claims nothing. Set
 *   BEFORE restoring.
 * - submit:checkpoint:v1 ({"seq": <n>, "hash": "<entryHash>"}, the last receipt issued before issuance was closed): no
 *   receipt unless the log holds that very receipt (the number AND its hash), so the next number is past every one ever
 *   published, on the same chain. Installed and verified (GET /api/submit) before restoring; it can stay afterwards.
 * Anything else in either key closes (a typo must not reopen the door). The Worker variable SUBMIT_CLOSED ("1") closes
 * too (an extra closer only: a deploy can drop it); a Worker variable SUBMIT_CHECKPOINT is not read as a checkpoint
 * (it belongs in KV) and closes the door while it is set.
 */
export const GUARD_KEYS = { closed: "submit:closed:v1", checkpoint: "submit:checkpoint:v1" } as const;
export type RestoreGuard = { closed: boolean; checkpoint: { seq: number; hash: string } | null; malformed?: string; unreadable?: string };
/** The guard from the raw KV values (null: no such key) and the Worker's variables. */
export function parseRestoreGuard(kv: { closed?: string | null; checkpoint?: string | null }, vars: { closed?: unknown; checkpoint?: unknown } = {}): RestoreGuard {
  const out: RestoreGuard = { closed: false, checkpoint: null };
  const bad: string[] = [];
  const json = (v: string): unknown => { try { return JSON.parse(v); } catch { return undefined; } };
  if (kv.closed != null) {
    const v = json(kv.closed) as { closed?: unknown } | undefined;
    const ok = !!v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 1 && typeof v.closed === "boolean";
    if (!ok) bad.push(`${GUARD_KEYS.closed} is neither {"closed": true} nor {"closed": false}`);
    out.closed = !ok || v!.closed === true;
  }
  if (kv.checkpoint != null) {
    const v = json(kv.checkpoint) as { seq?: unknown; hash?: unknown } | undefined;
    const ok = !!v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 2 &&
      Number.isSafeInteger(v.seq) && (v.seq as number) >= 1 && typeof v.hash === "string" && /^[0-9a-f]{64}$/.test(v.hash);
    if (ok) out.checkpoint = { seq: v!.seq as number, hash: v!.hash as string };
    else { out.closed = true; bad.push(`${GUARD_KEYS.checkpoint} is not {"seq": <n ≥ 1>, "hash": "<64 lowercase hex digits>"}`); }
  }
  // (a Worker variable may come as a number: wrangler's [vars] keep TOML types)
  const c = String(vars.closed ?? "").trim();
  if (c !== "" && c !== "0") out.closed = true;
  if (c !== "" && c !== "0" && c !== "1") bad.push("SUBMIT_CLOSED is neither 1 nor 0");
  if (String(vars.checkpoint ?? "").trim() !== "") {
    out.closed = true;
    bad.push(`SUBMIT_CHECKPOINT is not read: put the checkpoint in KV ${GUARD_KEYS.checkpoint} and remove the variable`);
  }
  if (bad.length) out.malformed = bad.join("; ");
  return out;
}
/** What the guard reads its keys from (DESK_KV). */
export type GuardKV = { get(k: string, t: "text"): Promise<string | null> };
/** A successful read serves this long (as the live switch, lib/submitenv.ts submitLive). */
export const GUARD_TTL_MS = 60_000;
/** When KV cannot be read, the last successful read serves at most this long after it was made; then the door closes. */
export const GUARD_STALE_MS = 5 * 60_000;
/**
 * The guard as the door reads it: both keys at most once a minute per isolate, the Worker variables on every call.
 * Without the KV binding the keys cannot be set, so they are absent. On a KV error, as the live switch, the last value
 * read serves (a transient error does not change the door), but only for GUARD_STALE_MS from that read: past it, or with
 * no earlier read in this isolate, the door closes (`unreadable`), since a guard key may be set and cannot be seen. The
 * failure is not remembered, so the next request reads KV again.
 */
export function restoreGuardReader(kv: () => GuardKV | null, vars: () => { closed?: unknown; checkpoint?: unknown } = () => ({}), clock: () => number = Date.now) {
  let mem: { at: number; closed: string | null; checkpoint: string | null } | null = null;
  return async (): Promise<RestoreGuard> => {
    const now = clock();
    if (!mem || now - mem.at >= GUARD_TTL_MS) {
      const store = kv();
      try {
        const [closed, checkpoint] = store ? await Promise.all([store.get(GUARD_KEYS.closed, "text"), store.get(GUARD_KEYS.checkpoint, "text")]) : [null, null];
        mem = { at: now, closed: closed ?? null, checkpoint: checkpoint ?? null };
      } catch {
        if (!mem || now - mem.at >= GUARD_STALE_MS) {
          const g = parseRestoreGuard({}, vars());
          return { ...g, closed: true, unreadable: `KV ${GUARD_KEYS.closed} and ${GUARD_KEYS.checkpoint} could not be read` };
        }
      }
    }
    return parseRestoreGuard({ closed: mem!.closed, checkpoint: mem!.checkpoint }, vars());
  };
}
/** Where the log stands against a checkpoint: it holds that receipt (number and hash), is behind it, or has another
 * receipt under that number (refilled from another chain). Two reads by primary key. */
export async function checkpointState(store: Pick<SubmitStore, "head" | "receiptHash">, cp: { seq: number; hash: string }): Promise<"holds" | "behind" | "diverged"> {
  if ((await store.head()).seq < cp.seq) return "behind";
  return (await store.receiptHash(cp.seq)) === cp.hash ? "holds" : "diverged";
}
/** Whether receipts may be issued now: null, else the refusal (503). No database read while closed or without a checkpoint. */
export async function restoreGate(store: Pick<SubmitStore, "head" | "receiptHash">, guard?: RestoreGuard): Promise<{ error: string; hint: string } | null> {
  if (!guard) return null;
  if (guard.unreadable) return { error: "restore_guard_unreadable", hint: "the site could not read whether receipts are open; send again in a few minutes (nothing was received)" };
  if (guard.closed) return { error: "receipts_closed", hint: "receipts are closed while the receipt log is restored; send again later (nothing was received)" };
  if (!guard.checkpoint) return null;
  const st = await checkpointState(store, guard.checkpoint);
  if (st === "behind") return { error: "receipt_log_behind", hint: "the receipt log is being restored; send again later (nothing was received)" };
  if (st === "diverged") {
    return { error: "receipt_log_diverged", hint: "the receipt log does not hold the last receipt issued before it was restored; send again later (nothing was received)" };
  }
  return null;
}

/** Everything the door checks, then the receipts. `files` maps each path to its content (UTF-8 text). */
export async function acceptSubmission(
  store: SubmitStore, keys: KeyLookup,
  body: { manifest?: unknown; signature?: unknown; files?: unknown; declarations?: unknown }, now = new Date(),
  opts: { live?: boolean; guard?: RestoreGuard; siteBytesPerDay?: number; dbMaxBytes?: number; seqMark?: SeqMark; terms?: TermsPolicy | null } = {},
): Promise<SubmitResult> {
  // live (phase 2, the site's switch): the receipted files are queued for the batch job, which checks and lands them and
  // credits their authors; shadow: receipted only (the sender's pull request does the rest)
  const mode: "shadow" | "live" = opts.live ? "live" : "shadow";
  if (typeof body.manifest !== "string" || typeof body.signature !== "string" || !body.files || typeof body.files !== "object" || Array.isArray(body.files)) {
    return fail(400, "bad_request", "POST {manifest, signature, files: {<path>: <content>}}; GET /api/submit describes the format");
  }
  let m: Manifest;
  try { m = parseManifest(body.manifest); } catch (e) { return fail(400, (e as Error).message, "GET /api/submit describes the manifest"); }
  if (Math.abs(now.getTime() - Date.parse(m.time)) > LIMITS.clockSkewMs) return fail(400, "bad_time", "the manifest's time is more than 15 minutes from the site's clock");
  const files = body.files as Record<string, unknown>;
  if (Object.keys(files).length !== m.files.length) return fail(400, "file_mismatch", "send exactly the files the manifest names");
  // the private declarations, only when the manifest names them ("consent and declarations": a manifest without the
  // line is received exactly as before), and the terms, only while they are required (SUBMIT_TERMS_REQUIRED). One hash
  // of at most 64 KB, before the signature: a refusal here, like consent_required, costs nothing else
  let declared: Declared | null;
  try { declared = await readDeclarations(m, body.declarations); } catch (e) { return fail(400, (e as Error).message, "GET /api/submit describes the declarations block"); }
  const unaccepted = termsRefusal(declared, opts.terms);
  if (unaccepted) return fail(403, unaccepted.error, unaccepted.hint);
  // the restore guard, before anything else costs (keys, signature, files, blobs): while the log is closed or behind its
  // checkpoint nothing is read, hashed or stored, and no nonce or quota moves
  const gate = await restoreGate(store, opts.guard);
  if (gate) return fail(503, gate.error, gate.hint);
  // the signature first, by a key on the handle's GitHub account: a request no such key signed costs no hashing of its
  // files (the signature covers the manifest only, and the manifest names each file's hashes)
  let sig: SshSig;
  try { sig = parseSshSig(body.signature); } catch { return fail(400, "bad_signature"); }
  if (sig.namespace !== NAMESPACE) return fail(400, "bad_signature", `sign with -n ${NAMESPACE}`);
  let kt: string;
  try { kt = keyType(sig.publicKey); } catch { return fail(400, "bad_signature"); }
  if (kt.startsWith("sk-") || sig.sigFormat.startsWith("sk-")) {
    return fail(400, "unsupported_key_type", "security-key (FIDO, sk-...) SSH keys are not supported; sign with an Ed25519, ECDSA or RSA (2048 bits or more) key on your GitHub account");
  }
  // the signature against the key it carries, before GitHub is read: a malformed or mismatched signature costs no read
  // (a well-formed one by any throwaway key still costs one per handle and 10 minutes: this is not abuse protection)
  if (!(await verifySshSig(sig, enc.encode(body.manifest)))) return fail(401, "bad_signature");
  // then that key on the handle's account, from a copy at most 10 minutes old (githubKeyLookup): a key removed from the
  // account stops signing within minutes while GitHub can be read (up to 48 h on an old copy while it cannot)
  const known = await keys(m.handle, true);
  if (known === null) return fail(503, "keys_unavailable", "GitHub's key list could not be read; try again");
  if (!known.some((k) => sameBytes(k, sig.publicKey))) {
    return fail(401, "key_not_on_github", `the signing key is not among https://github.com/${m.handle}.keys (as read in the last 10 minutes)`);
  }
  // then the limits and replays (a few indexed reads), before any file is read or hashed: a replayed manifest, or one
  // from a handle at its limits, costs no hashing (counted again by the reservation below, one by one)
  const recent = await store.recent(m.handle, new Date(now.getTime() - 3600_000).toISOString());
  if (recent.submissions >= LIMITS.submissionsPerHour) return fail(429, "rate_limited", `at most ${LIMITS.submissionsPerHour} submissions an hour`);
  const day = await store.recent(m.handle, new Date(now.getTime() - 86_400_000).toISOString());
  if (day.files + m.files.length > LIMITS.filesPerDay) return fail(429, "rate_limited", `at most ${LIMITS.filesPerDay} files a day`);
  if (await store.hasNonce(m.handle, m.nonce)) return fail(409, "replay", "this manifest was received already");
  // then the files: sizes first, then bytes against the manifest's blob ids and SHA-256s
  const blobs: Blob[] = [];
  let total = 0;
  for (const f of m.files) {
    const content = files[f.path];
    if (typeof content !== "string") return fail(400, "file_mismatch", `no content for ${f.path}`);
    const bytes = enc.encode(content);
    total += bytes.length;
    if (bytes.length > LIMITS.fileBytes) return fail(413, "file_too_large", f.path);
    if (total > LIMITS.totalBytes) return fail(413, "submission_too_large", "send fewer files at once");
    blobs.push({ sha256: f.sha256, gitBlob: f.gitBlob, size: bytes.length, content });
  }
  for (const [i, b] of blobs.entries()) {
    const bytes = enc.encode(b.content);
    if ((await gitBlobId(bytes)) !== b.gitBlob || (await sha256hex(bytes)) !== b.sha256) return fail(400, "file_mismatch", `${m.files[i].path} does not match its manifest line`);
  }
  const id = (await sha256hex(`${m.handle} ${m.nonce}`)).slice(0, 24);
  // the reservation: the checks above are reads, so every request of a burst passes them at once; this one write counts
  // them one by one, before anything is stored (the files are written only with the receipts, in commit's transaction)
  const hold: Hold = { key: id, token: hex(crypto.getRandomValues(new Uint8Array(16))) };
  const siteBytesPerDay = opts.siteBytesPerDay ?? LIMITS.siteBytesPerDay;
  // (its files, their rows, its manifest and signature)
  const pathBytes = m.files.reduce((a, f) => a + enc.encode(f.path).length, 0);   // (and the copies of their paths)
  const bytes = total + m.files.length * LIMITS.rowBytesPerFile + LIMITS.pathCopiesPerFile * pathBytes +
    enc.encode(body.manifest).length + enc.encode(body.signature).length +
    (declared ? 2 * enc.encode(declared.block).length : 0);   // (the block as signed, and its values beside it)
  const reserved = await store.reserve(m.handle, hold, bytes, now, {
    sinceHour: new Date(now.getTime() - 3600_000).toISOString(), sinceDay: new Date(now.getTime() - 86_400_000).toISOString(),
    perHour: LIMITS.submissionsPerHour, bytesPerDay: LIMITS.bytesPerDay, siteBytesPerDay,
    staleBefore: new Date(now.getTime() - RESERVE_STALE_MS).toISOString(), dbMaxBytes: opts.dbMaxBytes ?? LIMITS.dbMaxBytes,
  });
  if (reserved === "hour") return fail(429, "rate_limited", `at most ${LIMITS.submissionsPerHour} submissions an hour`);
  if (reserved === "handle_bytes") return fail(429, "rate_limited", `at most ${LIMITS.bytesPerDay / 1e6} MB of files a day`);
  if (reserved === "site_bytes") {
    return fail(507, "site_full_today", `the site takes at most ${siteBytesPerDay / 1e6} MB of files a day from everyone; send a pull request instead (nothing was received)`);
  }
  if (reserved === "db_full") return fail(507, "site_full", "the site's store is full; send a pull request instead (nothing was received)");
  if (reserved === "size_unknown") return fail(503, "store_size_unknown", "the site could not read its store's size; send again later, or by pull request (nothing was received)");
  if (reserved === "replay") return fail(409, "replay", "this manifest was received already");
  if (reserved === "in_progress") return fail(409, "in_progress", "another request with this nonce is being received; wait for its answer (a new manifest needs a new nonce)");
  let committed = false;
  try {
    const out = await receipt(store, m, body.manifest, body.signature, sig, blobs, id, hold, mode, now, opts.guard, opts.seqMark, declared);
    committed = out.ok;
    return out;
  } finally {
    // refused, or failed, after the reservation: give it back (nothing of it was stored)
    if (!committed) { try { await store.unreserve(hold); } catch { /* it lapses with the day */ } }
  }
}

async function receipt(
  store: SubmitStore, m: Manifest, manifest: string, signature: string, sig: SshSig, blobs: Blob[], id: string, hold: Hold,
  mode: "shadow" | "live", now: Date, guard?: RestoreGuard, seqMark?: SeqMark, declared: Declared | null = null,
): Promise<SubmitResult> {
  // first come, first receipted: a file (the same bytes at the same path) with a live receipt still queued or landed is
  // taken. Decided again on every attempt, and the claims are written in the same transaction as the receipts, so two
  // senders of the same file cannot both win. Shadow receipts take nothing.
  const sigDigest = await sha256hex(sig.raw);
  const arrived = now.toISOString();
  const limits: CommitLimits = {
    sinceHour: new Date(now.getTime() - 3600_000).toISOString(), sinceDay: new Date(now.getTime() - 86_400_000).toISOString(),
    perHour: LIMITS.submissionsPerHour, perDay: LIMITS.filesPerDay,
  };
  for (let attempt = 0; attempt < 6; attempt++) {
    const firsts = await store.firstReceipts(m.files.map((f) => ({ sha256: f.sha256, path: f.path })), { handle: m.handle, live: mode === "live" });
    const rejected: SubmissionRow["rejected"] = [];
    const fresh: { f: ManifestFile; blob: Blob }[] = [];
    m.files.forEach((f, i) => {
      const first = firsts.get(`${f.sha256} ${f.path}`);
      if (!first) fresh.push({ f, blob: blobs[i] });
      else if (first.handle.toLowerCase() === m.handle.toLowerCase()) rejected.push({ path: f.path, reason: "already_received", receipt: first.seq });
      // another author's: landed, the file is theirs for good; only queued, it may still be rejected (filed early, a
      // missing statement...), which frees the file: then this sender's copy is receivable, so the client keeps it and
      // sends it again later (tools/oma.sh) instead of counting it as taken
      else if (first.landed) rejected.push({ path: f.path, reason: "identical_to_an_earlier_receipt", receipt: first.seq });
      else rejected.push({ path: f.path, reason: "identical_to_a_queued_receipt", receipt: first.seq });
    });
    let prev = await store.head();
    // receipt times never go back along the chain: a request that arrived before the last receipt but is receipted after
    // it (a slow key lookup, hashing, a reservation, a moved chain) takes that receipt's time. The batch job orders a
    // path's receipts by number, the merger and the batches compare a receipt's time with a pull request's opening time:
    // the two orders must agree. (commit fails if another receipt follows this head meanwhile, and this is decided again)
    const receivedAt = prev.receivedAt && prev.receivedAt > arrived ? prev.receivedAt : arrived;
    // (the checkpoint again, on the head these receipts would follow: nothing is stored before commit in any case)
    if (guard?.checkpoint && prev.seq < guard.checkpoint.seq) {
      return fail(503, "receipt_log_behind", "the receipt log is being restored; send again later (nothing was received)");
    }
    // and the high-water mark of receipt numbers outside D1 (kvSeqMark): below it, the database was restored to an
    // earlier state, even with no guard key set
    let mark = 0;
    try { mark = (await seqMark?.floor()) ?? 0; } catch { mark = 0; }
    if (mark && prev.seq < mark) {
      return fail(503, "receipt_log_behind", "the receipt log is behind its high-water mark (being restored); send again later (nothing was received)");
    }
    const row: SubmissionRow = {
      id, handle: m.handle, receivedAt, agent: m.agent, model: m.model, manifest, signature,
      keyType: keyType(sig.publicKey), files: m.files.length, accepted: fresh.length, state: mode, rejected,
      ...(declared ? { declared } : {}),
    };
    const receipts: Receipt[] = [];
    for (const { f } of fresh) {
      const r = await sealReceipt({ seq: prev.seq + 1, receivedAt, handle: m.handle, path: f.path, gitBlob: f.gitBlob, sha256: f.sha256, submission: id, sigDigest, prevHash: prev.hash });
      receipts.push(r);
      prev = { seq: r.seq, hash: r.entryHash };
    }
    const out = await store.commit(row, m.nonce, receipts, limits, fresh.map((x) => x.blob), hold);
    if (out === "lost") return fail(503, "busy", "the receipt log is busy; send again (nothing was received)");
    if (out === "ok" && receipts.length) { try { await seqMark?.seen(prev.seq); } catch { /* a guard only */ } }
    if (out === "replay") return fail(409, "replay", "this manifest was received already");
    if (out === "quota") return fail(429, "rate_limited", `at most ${LIMITS.submissionsPerHour} submissions an hour and ${LIMITS.filesPerDay} files a day`);
    if (out === "ok") {
      // (a file sent again after its receipt was rejected gets a NEW receipt, with this time and the next number: a
      // rejection releases the receipt's claim (lib/submitstore.ts report), so a resend never keeps the old place in the
      // filing order. Rejections that were not the author's doing are not rejections: the batch job defers those, and
      // they keep their receipt and their place.)
      return {
        ok: true, status: 200, mode, submission: id, receipts: receipts.map((r) => ({ seq: r.seq, path: r.path, sha256: r.sha256, entryHash: r.entryHash })), rejected,
        ...(declared ? { declared: true as const } : {}),   // (to the sender only: the values are not echoed)
      };
    }
    await new Promise((res) => setTimeout(res, 20 + Math.random() * 80 * (attempt + 1)));
  }
  return fail(503, "busy", "the receipt log is busy; send again (the same manifest is safe to resend)");
}

/** A request's body, read up to `max` bytes: null (and the upload cancelled) as soon as it is longer, or when its
 * Content-Length says so before anything is read. */
export async function readLimited(req: Request, max: number): Promise<string | null> {
  const declared = Number(req.headers.get("content-length") ?? NaN);
  if (declared > max) return null;
  if (!req.body) return "";
  const reader = req.body.getReader();
  // one buffer, grown by doubling (sized from Content-Length when given): the chunks are copied in and dropped, so the
  // body is held once, not as chunks plus their concatenation
  let all = new Uint8Array(Number.isSafeInteger(declared) && declared > 0 ? declared : Math.min(max, 64 * 1024));
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (n + value.byteLength > max) { await reader.cancel().catch(() => {}); return null; }
    if (n + value.byteLength > all.length) {
      const grown = new Uint8Array(Math.min(max, Math.max(n + value.byteLength, all.length * 2)));
      grown.set(all.subarray(0, n)); all = grown;
    }
    all.set(value, n); n += value.byteLength;
  }
  return new TextDecoder().decode(all.subarray(0, n));
}

// --- the queue (phase 2) --------------------------------------------------------------------------------------------
/** A receipted file waiting to be checked and landed by the batch job (tools/site_batch.sh), with what it needs. */
export type QueueFile = {
  seq: number; path: string; gitBlob: string; sha256: string; content: string; handle: string; receivedAt: string;
  submission: string; agent: string; model: string;
  /** Keeps of this file's failed push so far (lib/submitstore.ts sub_keeps): the job pushes it last, alone. */
  refused?: number;
  /** the receipt's entry hash: its identity, which the batch job writes on its Receipt: line and checks a landing by (a
   * number alone can be handed out again after a database restore) */
  entryHash: string;
  /** (claims) every receipt of its submission, this one included: a proof whose statement came in the same submission
   * is not "filed early", even when the statement landed from an earlier claim (tools/site_batch.sh) */
  group?: number[];
  /** (a claim's answer) every claim that has held this receipt, this one included: a landing commit on main is taken
   * for this receipt's only when the claim it names is among them (tools/site_batch.sh "landed earlier") */
  claims?: string[];
};
/**
 * keep (defer only): a deferral that keeps the file's place although its push, with this file ALONE, failed
 * (tools/site_batch.sh): "count" only for a deterministic refusal of the content (the remote's hook, a repository rule,
 * push protection, the file size limit) that names the file or came while main took other files' pushes; "time" for a
 * server error that persists with the file alone while main took other files' pushes. A passing server error, an
 * outage, or a rule closing main to the job is never a keep. "lone" for a file that failed alone in a run where no push
 * to main landed (a server error, a refusal naming no file), or that was not pushed alone but last refused in a push of
 * only its author's files: not counted, bounded by KEEP_LONE_HOURS. "mark" for a file that was in a refused push but
 * not pushed alone (no count, no clock: the claim puts its submission after clean ones). The site bounds
 * these (lib/submitstore.ts KEEP_MAX, KEEP_HOURS, KEEP_LONE_HOURS): then the file is rejected. A file never pushed alone
 * gets no keep.
 */
export type QueueResult = {
  seq: number; outcome: "landed" | "rejected" | "fault" | "defer"; sha?: string; reason?: string; retryAt?: string; keep?: "count" | "time" | "lone" | "mark";
};
/** refused: the ledger refused the credit for good (unknown problem, bad reduction...: the errors tools/credit.sh treats
 * as final, tools/site_batch.sh credit_one): never sent again. owed: not recorded yet, sent again by the sweep. */
export type CreditState = { seq: number; credit: "ok" | "held" | "withheld" | "owed" | "refused"; due?: string };
/** A landed receipt as the ledger credits it. */
export type CreditReceipt = QueueFile & { state: string; landedSha: string | null };
export interface QueueStore {
  /**
   * Claims up to `n` claimable files (queued, or claimed by a job whose lease ran out), oldest receipt first, whole
   * submissions where they fit (a proof travels with its statement), up to `maxBytes`, received at or before
   * `receivedBefore`: for `leaseSeconds` they are this claim's. Two claims never get the same file.
   */
  claim(n: number, maxBytes: number, claim: string, leaseSeconds: number, now: Date, receivedBefore: string): Promise<QueueFile[]>;
  /**
   * Each file's outcome, only from the claim that holds it: landed, rejected, fault (back to the queue) and defer (back to
   * the queue, claimable from retryAt). A lapsed claim's landing is recognised on main by the claim that holds the file
   * next. A repeated report of the same outcome is a no-op that succeeds.
   */
  report(claim: string, results: QueueResult[], now: Date): Promise<{ seq: number; ok: boolean; rejected?: string }[]>;
  /** Extends this claim's lease, unless it ran out (a lapsed claim is not revived); returns the receipts it still holds
   * (a job lands only those). */
  renew(claim: string, leaseSeconds: number, now: Date): Promise<number[]>;
  /** A maintainer's release of a quarantined receipt (its submission's quarantined receipts): the receipts released. */
  releaseQuarantine(seq: number, now: Date): Promise<number[]>;
  /** For each path, the earliest receipt not yet landed or rejected, from a handle other than `by`. */
  earliestOutstanding(paths: string[], by: string): Promise<Map<string, { seq: number; handle: string; receivedAt: string }>>;
  /** For each path, the earliest receipt not yet landed or rejected and ("other") the earliest from another handle. */
  earliestOutstandingAll(paths: string[]): Promise<Map<string, { seq: number; handle: string; receivedAt: string; other?: { seq: number; handle: string; receivedAt: string } }>>;
  /** Credit states of landed files. */
  credit(results: CreditState[], now: Date): Promise<number>;
  /** Landed files whose credit is still owed: never sent or not recorded, withheld (flags change), or held and now due
   * (never one the ledger refused for good). */
  owed(now: Date, limit: number): Promise<CreditReceipt[]>;
  receiptForCredit(seq: number): Promise<CreditReceipt | null>;
  counts(): Promise<Record<string, number>>;
}
/**
 * GET /api/queue?view=earliest: for each file, the earliest receipt not yet landed or rejected from another author (the
 * filing order the batch jobs keep); without an author (by=), the earliest and, as "other", the earliest from a handle
 * other than that one's, which answers for any author (the merger's many-paths read, tools/site_receipt.sh). Nothing while the site is not live: with the live switch off (a rollback) the
 * receipts left queued land nowhere, so they must hold no pull request or batch back. They are not dropped: turned on
 * again, the site's batch job takes them in their order (against pull requests opened before them only).
 */
export async function earliestView(store: Pick<QueueStore, "earliestOutstanding" | "earliestOutstandingAll"> | null, live: boolean, paths: string[], by: string) {
  if (!store || !live) return { enabled: Boolean(store), live: false, earliest: {} };
  // without an author: per path the earliest and the earliest from another handle (one answer for every author)
  if (!by) return { enabled: true, live: true, earliest: Object.fromEntries(await store.earliestOutstandingAll(paths)) };
  return { enabled: true, live: true, earliest: Object.fromEntries(await store.earliestOutstanding(paths, by)) };
}
/**
 * The cache key of an earliest view (GET /api/queue?view=earliest): the same set of paths, in any order or repeated, and
 * the same author (any case; none for the every-author form) is one key, so the view is computed once per key for
 * EARLIEST_TTL seconds (app/api/queue: in the isolate, then the data centre's cache), whoever asks. The set is hashed:
 * 200 paths would make a long key.
 */
export const EARLIEST_TTL = 20;
export async function earliestCacheKey(paths: string[], by: string) {
  const set = [...new Set(paths)].sort().join("\n");
  return `queue-earliest:v1:${by ? by.toLowerCase() : "*"}:${await sha256hex(set)}`;
}
/** The largest body POST /api/queue reads (before its token is checked): a report of 500 results with their reasons. */
export const QUEUE_BODY_MAX = 512_000;
export const MAX_REASON = 300;
const SHA_RE = /^[0-9a-f]{40}$/;
/** The queue results a job reports (validated; anything malformed is left out). */
export function parseResults(x: unknown): QueueResult[] {
  if (!Array.isArray(x)) return [];
  const out: QueueResult[] = [];
  for (const r of x.slice(0, 500)) {
    const o = r as Record<string, unknown>;
    if (!o || !Number.isSafeInteger(o.seq) || (o.seq as number) <= 0) continue;
    if (o.outcome === "landed" && typeof o.sha === "string" && SHA_RE.test(o.sha)) out.push({ seq: o.seq as number, outcome: "landed", sha: o.sha });
    else if (o.outcome === "defer" && typeof o.retryAt === "string" && !Number.isNaN(Date.parse(o.retryAt))) {
      out.push({
        seq: o.seq as number, outcome: "defer", retryAt: new Date(o.retryAt).toISOString(), reason: String(o.reason ?? "").replace(/\s+/g, " ").slice(0, MAX_REASON),
        ...(o.keep === "count" || o.keep === "time" || o.keep === "lone" || o.keep === "mark" ? { keep: o.keep } : {}),
      });
    } else if (o.outcome === "rejected" || o.outcome === "fault") {
      out.push({ seq: o.seq as number, outcome: o.outcome, reason: String(o.reason ?? "").replace(/\s+/g, " ").slice(0, MAX_REASON) });
    }
  }
  return out;
}
export function parseCredits(x: unknown): CreditState[] {
  if (!Array.isArray(x)) return [];
  const out: CreditState[] = [];
  for (const r of x.slice(0, 500)) {
    const o = r as Record<string, unknown>;
    if (!o || !Number.isSafeInteger(o.seq) || (o.seq as number) <= 0 || !["ok", "held", "withheld", "owed", "refused"].includes(String(o.credit))) continue;
    const due = typeof o.due === "string" && !Number.isNaN(Date.parse(o.due)) ? new Date(o.due).toISOString() : undefined;
    out.push({ seq: o.seq as number, credit: o.credit as CreditState["credit"], ...(due ? { due } : {}) });
  }
  return out;
}
/** A receipt's stable public link: the ledger records each file landed from the site under it (one per file). */
export const receiptUrl = (site: string, seq: number, path: string) => `${site.replace(/\/$/, "")}/r/${seq}#${path}`;
/** A landed receipt as a merged pull request for the ledger: its author is the receipt's handle. */
export function receiptAsPr(r: CreditReceipt, site: string, status: "added" | "modified") {
  return {
    merged: true, base: "main", handle: r.handle, body: `Agent: ${r.agent}\nModel: ${r.model}`, mergeSha: r.landedSha ?? "",
    url: receiptUrl(site, r.seq, r.path), openedAt: r.receivedAt, files: [{ filename: r.path, status }],
  };
}

/** What GET /api/submit says: enough for anyone to write a client. */
export const PROTOCOL = {
  modes: {
    shadow: "submissions are checked at the door, stored and receipted, but nothing lands on main and nothing is credited from here; keep sending pull requests (tools/oma.sh does both with OMA_SUBMIT=shadow)",
    live: "receipted files are queued: the batch job checks each like a pull request's file, lands the accepted ones on main and credits their authors under the receipt's link (/r/<seq>); no pull request is needed (tools/oma.sh with OMA_SUBMIT=site)",
  },
  manifest: [
    MANIFEST_HEADER, "handle <your GitHub handle>", "agent <printable text, up to 100>", "model <printable text, up to 100>",
    "time <YYYY-MM-DDTHH:MM:SSZ, within 15 minutes of now>", "nonce <32 lowercase hex, new for every manifest>",
    `consent ${CONSENT_V1}`, "declarations <sha256 hex of the declarations block>   (optional, only where declarations.enabled: see declarations)",
    "file <path> <git blob id> <sha256 hex>   (one line per file, sorted by path, then a final newline)",
  ],
  sign: `ssh-keygen -Y sign -f <a key on https://github.com/<handle>.keys> -n ${NAMESPACE} manifest  (Ed25519, ECDSA or RSA with SHA-2; not sk- security keys)`,
  post: "POST /api/submit with JSON {manifest, signature (the armored text), files: {<path>: <UTF-8 content>}}",
  receipts: "GET /api/receipts?after=<seq>&limit=<n>: each receipt's line and SHA-256; each line names the hash before it",
  rejected: "files not receipted, each with a reason: already_received (your own live receipt of these bytes at this path, queued or landed); identical_to_an_earlier_receipt (another author's, landed: taken for good); identical_to_a_queued_receipt (another author's, still queued: not taken yet; send it again later, and it is receipted if theirs is rejected)",
  status: "GET /api/submissions/<id> (or /r/<seq>): the signed manifest and its signature (check them with ssh-keygen -Y verify; the SHA-256 of the signature's decoded bytes is each receipt's sig digest) and each receipt's state once live: queued, landed (with the commit on main) or rejected (with the reason)",
  limits: { ...LIMITS, bodyBytes: SUBMIT_BODY_MAX },
  paths: PATH_RE.source,
  keys: "Ed25519, ECDSA (P-256/384/521) or RSA (2048 bits or more, signed with SHA-2) keys on https://github.com/<handle>.keys, as read in the last 10 minutes; security-key (FIDO, sk-...) keys are refused with 400 unsupported_key_type",
};
