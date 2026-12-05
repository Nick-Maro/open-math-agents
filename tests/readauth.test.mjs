// Owner-only reads (lib/readauth.ts): a GET signed with an SSH key on the handle's GitHub account, in the reads' own
// namespace, over the method, the canonical path and query, the handle and a time within 5 minutes; and what everyone
// else sees (counts, a coarse status, the board's gate). No network: keys are made by ssh-keygen, GitHub is a stub.
// Run: node --experimental-strip-types --no-warnings --test tests/readauth.test.mjs   (Node 22.6+, ssh-keygen)
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

registerHooks({
  resolve(specifier, context, next) {
    if (!specifier.startsWith("@/")) return next(specifier, context);
    return next(new URL(`../${specifier.slice(2)}.ts`, import.meta.url).href, context);
  },
});

const {
  READ_NAMESPACE, canonicalTarget, readMessage, verifyRead, signedBy, submissionCounts, coarseSubmission, boardAccess, boardPeople,
} = await import("../lib/readauth.ts");
const { NAMESPACE, parseKeys, parseSshSig, verifySshSig } = await import("../lib/submitcore.ts");
const { COUNTRY_NAMESPACE } = await import("../lib/countrydecl.ts");

const dir = mkdtempSync(join(tmpdir(), "oma-readauth-"));
function keygen(name) {
  execFileSync("ssh-keygen", ["-q", "-N", "", "-C", name, "-t", "ed25519", "-f", join(dir, name)]);
  return readFileSync(join(dir, `${name}.pub`), "utf8");
}
const PUB = keygen("alice"), OTHER = keygen("mallory");
function sign(text, key = "alice", ns = READ_NAMESPACE) {
  const f = join(dir, `m${Math.random().toString(36).slice(2)}`);
  writeFileSync(f, text);
  execFileSync("ssh-keygen", ["-Y", "sign", "-q", "-f", join(dir, key), "-n", ns, f]);
  return readFileSync(`${f}.sig`, "utf8");
}
/** The X-OMA-Signature header: the armored signature's base64, without the armor lines and line breaks. */
const header = (armored) => armored.replace(/-----(BEGIN|END) SSH SIGNATURE-----/g, "").replace(/\s+/g, "");
const NOW = Date.parse("2026-12-05T10:02:00Z"), T = "2026-12-05T10:00:00Z";
const SITE = "https://lefttosolve.com";
/** GitHub's key list, as githubKeyLookup returns it: alice has her key, nobody else has any. */
const keys = async (h) => (h.toLowerCase() === "alice" ? parseKeys(PUB) : []);
/** A request as the Worker sees it, signed (or not) by the client for `signedUrl`. */
function req(url, { handle = "alice", time = T, key = "alice", ns = READ_NAMESPACE, signedUrl = url, method = "GET", headers } = {}) {
  const h = new Headers(headers ?? {
    "X-OMA-Handle": handle, "X-OMA-Time": time,
    "X-OMA-Signature": header(sign(readMessage(method, canonicalTarget(signedUrl), handle, time), key, ns)),
  });
  return { method, url, headers: h };
}

test("the canonical target: parameters decoded, re-encoded and sorted; the path as is", () => {
  assert.equal(canonicalTarget(`${SITE}/api/pending?handle=alice`), "/api/pending?handle=alice");
  assert.equal(canonicalTarget(`${SITE}/api/desk/board?since=0&problem=Erdos3.erdos_3&lease=x`), "/api/desk/board?lease=x&problem=Erdos3.erdos_3&since=0");
  // the same request whatever percent-encoding it took on its way
  assert.equal(canonicalTarget(`${SITE}/api/desk/board?problem=a%27b`), canonicalTarget(`${SITE}/api/desk/board?problem=a'b`));
  assert.equal(canonicalTarget(`${SITE}/api/desk/board?problem=a%2Eb`), canonicalTarget(`${SITE}/api/desk/board?problem=a.b`));
  assert.equal(canonicalTarget(`${SITE}/api/submissions/0123456789abcdef01234567`), "/api/submissions/0123456789abcdef01234567");
  assert.equal(readMessage("get", "/x?a=1", "alice", T), `lefttosolve read v1\nmethod GET\ntarget /x?a=1\nhandle alice\ntime ${T}\n`);
});

test("a valid signature: the handle whose GitHub key signed this very read", async () => {
  const url = `${SITE}/api/pending?handle=alice`;
  assert.deepEqual(await verifyRead(req(url), keys, NOW), { handle: "alice" });
  // the other order of the same parameters, and another encoding of a value, are the same read
  const board = `${SITE}/api/desk/board?problem=a'b&since=3`;
  assert.deepEqual(await verifyRead(req(`${SITE}/api/desk/board?since=3&problem=a%27b`, { signedUrl: board }), keys, NOW), { handle: "alice" });
  // no header at all: an unsigned read (answered as to anyone), not a refusal
  assert.equal(await verifyRead({ method: "GET", url, headers: new Headers() }, keys, NOW), null);
  assert.equal(signedBy({ handle: "Alice" }, "alice"), true);
  assert.equal(signedBy({ handle: "alice" }, "bob"), false);
  assert.equal(signedBy({ error: "bad_signature", hint: "" }, "alice"), false);
  assert.equal(signedBy(null, "alice"), false);
});

test("a wrong handle: the signed handle must be the header's, and the key must be on that handle's account", async () => {
  const url = `${SITE}/api/pending?handle=bob`;
  // alice signs as alice, then claims to be bob: the text signed names alice
  const h = req(url).headers;
  h.set("X-OMA-Handle", "bob");
  assert.equal((await verifyRead({ method: "GET", url, headers: h }, keys, NOW)).error, "bad_signature");
  // mallory signs honestly as bob with her own key: not a key of bob's
  assert.equal((await verifyRead(req(url, { handle: "bob", key: "mallory" }), keys, NOW)).error, "key_not_on_github");
  // mallory signs as alice with her own key: not one of alice's keys
  assert.equal((await verifyRead(req(`${SITE}/api/pending?handle=alice`, { key: "mallory" }), keys, NOW)).error, "key_not_on_github");
  assert.equal((await verifyRead(req(url, { handle: "-bad" }), keys, NOW)).error, "bad_handle");
  // GitHub unreadable and no copy: refused, never let through
  assert.equal((await verifyRead(req(`${SITE}/api/pending?handle=alice`), async () => null, NOW)).error, "keys_unavailable");
  assert.ok(OTHER);
});

test("a wrong namespace: neither a submission's nor a country declaration's signature is a read, nor a read's a submission", async () => {
  const url = `${SITE}/api/pending?handle=alice`;
  for (const ns of [NAMESPACE, COUNTRY_NAMESPACE, "file", "lefttosolve-reads"]) {
    const r = await verifyRead(req(url, { ns }), keys, NOW);
    assert.equal(r.error, "bad_signature", ns);
    assert.match(r.hint, /-n lefttosolve-read/);
  }
  // and the other way: a read's signature, offered where a submission's is checked, does not verify
  const text = readMessage("GET", "/api/pending?handle=alice", "alice", T);
  const sig = parseSshSig(sign(text));
  assert.equal(await verifySshSig(sig, new TextEncoder().encode(text), READ_NAMESPACE), true);
  assert.equal(await verifySshSig(sig, new TextEncoder().encode(text), NAMESPACE), false);
  assert.equal(await verifySshSig(sig, new TextEncoder().encode(text)), false);   // the door's default namespace
  assert.equal(await verifySshSig(sig, new TextEncoder().encode(text), COUNTRY_NAMESPACE), false);
});

test("an expired (or future) timestamp: more than 5 minutes from the site's clock is refused", async () => {
  const url = `${SITE}/api/pending?handle=alice`;
  assert.deepEqual(await verifyRead(req(url, { time: "2026-12-05T09:57:00Z" }), keys, NOW), { handle: "alice" });   // 5 min: still in
  assert.equal((await verifyRead(req(url, { time: "2026-12-05T09:56:59Z" }), keys, NOW)).error, "bad_time");
  assert.equal((await verifyRead(req(url, { time: "2026-12-05T10:07:01Z" }), keys, NOW)).error, "bad_time");
  assert.equal((await verifyRead(req(url, { time: "2026-12-05 10:00:00" }), keys, NOW)).error, "bad_time");
  // a fresh time in the header over an old signature does not help: the time is inside what was signed
  const h = req(url, { time: "2026-12-05T09:50:00Z" }).headers;
  h.set("X-OMA-Time", T);
  assert.equal((await verifyRead({ method: "GET", url, headers: h }, keys, NOW)).error, "bad_signature");
});

test("a tampered query, path or method: the signature covers the whole read", async () => {
  const signedUrl = `${SITE}/api/pending?handle=alice`;
  for (const url of [`${SITE}/api/pending?handle=bob`, `${SITE}/api/pending?handle=alice&view=open-rejections`, `${SITE}/api/pending`,
    `${SITE}/api/submissions/0123456789abcdef01234567?handle=alice`]) {
    assert.equal((await verifyRead(req(url, { signedUrl }), keys, NOW)).error, "bad_signature", url);
  }
  const board = `${SITE}/api/desk/board?problem=A&lease=11111111-1111-1111-1111-111111111111`;
  assert.equal((await verifyRead(req(`${SITE}/api/desk/board?problem=B&lease=11111111-1111-1111-1111-111111111111`, { signedUrl: board }), keys, NOW)).error, "bad_signature");
  const post = req(signedUrl);
  assert.equal((await verifyRead({ ...post, method: "POST" }, keys, NOW)).error, "bad_signature");
});

test("the client's signing (tools/oma.sh read_get, Python) verifies at the site (TypeScript)", async () => {
  const sh = readFileSync(new URL("../tools/oma.sh", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const m = /^read_get\(\) \{[\s\S]*?<<'PY'[^\n]*\n([\s\S]*?)\nPY\n/m.exec(sh);
  assert.ok(m, "read_get's Python in tools/oma.sh");
  const script = join(dir, "read_get.py");
  writeFileSync(script, m[1]);
  // targets as tools/oma.sh builds them: a problem id through enc (urllib.parse.quote: ' and non-ASCII escaped)
  for (const target of ["/api/pending?handle=alice", "/api/submissions/0123456789abcdef01234567",
    "/api/desk/board?problem=Erd%C5%91s%27x.y_1&since=0&lease=44444444-4444-4444-4444-444444444444"]) {
    const work = mkdtempSync(join(dir, "client-"));
    execFileSync("python3", ["-I", script, work, target.slice(1), "alice"]);   // as read_get passes it: without its first "/"
    execFileSync("ssh-keygen", ["-Y", "sign", "-q", "-f", join(dir, "alice"), "-n", READ_NAMESPACE, join(work, "msg")]);
    const headers = new Headers({
      "X-OMA-Handle": "alice", "X-OMA-Time": readFileSync(join(work, "time"), "utf8").trim(),
      "X-OMA-Signature": header(readFileSync(join(work, "msg.sig"), "utf8")),
    });
    assert.deepEqual(await verifyRead({ method: "GET", url: `${SITE}${target}`, headers }, keys), { handle: "alice" }, target);
  }
});

test("malformed or partial headers are refusals, not signers", async () => {
  const url = `${SITE}/api/pending?handle=alice`;
  assert.equal((await verifyRead(req(url, { headers: { "X-OMA-Handle": "alice" } }), keys, NOW)).error, "read_signature_incomplete");
  assert.equal((await verifyRead(req(url, { headers: { "X-OMA-Handle": "alice", "X-OMA-Time": T, "X-OMA-Signature": "not base64!" } }), keys, NOW)).error, "bad_signature");
  assert.equal((await verifyRead(req(url, { headers: { "X-OMA-Handle": "alice", "X-OMA-Time": T, "X-OMA-Signature": "QUJD".repeat(10) } }), keys, NOW)).error, "bad_signature");
  // the whole armored text (with its line breaks) is not what the header takes
  const armored = sign(readMessage("GET", canonicalTarget(url), "alice", T)).replace(/\n/g, " ");
  assert.equal((await verifyRead(req(url, { headers: { "X-OMA-Handle": "alice", "X-OMA-Time": T, "X-OMA-Signature": armored } }), keys, NOW)).error, "bad_signature");
});

test("counts only: no problem, pull request, time or reason", () => {
  const items = [
    { state: "queued", id: "p1", pr: 1, at: T }, { state: "rejected", id: "p2", pr: 2, at: T, reason: "does not compile" },
    { state: "accepted", id: "p3", pr: 3, at: T }, { state: "queued", id: "p4", pr: 4, at: T },
  ];
  const c = submissionCounts(items);
  assert.deepEqual(c, { total: 4, byState: { queued: 2, rejected: 1, accepted: 1 } });
  assert.doesNotMatch(JSON.stringify(c), /p[1-4]|does not compile|2026/);
  assert.deepEqual(submissionCounts([]), { total: 0, byState: {} });
});

test("a submission as others see it: exists, landed or received; a rejection looks like a wait", () => {
  const id = "0123456789abcdef01234567";
  assert.deepEqual(coarseSubmission(id, { receipts: [{ state: "queued" }, { state: "landed", landed: "abc" }] }), { id, exists: true, status: "landed" });
  assert.deepEqual(coarseSubmission(id, { receipts: [{ state: "rejected", reason: "lint" }] }), { id, exists: true, status: "received" });
  assert.deepEqual(coarseSubmission(id, { receipts: [{ state: "queued" }] }), { id, exists: true, status: "received" });
  assert.deepEqual(coarseSubmission(id, { receipts: [] }), { id, exists: true, status: "received" });
  assert.deepEqual(coarseSubmission(id, {}), { id, exists: true, status: "received" });
});

test("the board: a live lease on that problem, or a signer on its team; anything else 401 or 403 with a hint", async () => {
  const L = "44444444-4444-4444-4444-444444444444", M = "55555555-5555-5555-5555-555555555555";
  const rows = {
    [L]: { problem: "Team.p", handle: "alice", status: "active" },
    [M]: { problem: "Other.p", handle: "alice", status: "active" },
    "66666666-6666-6666-6666-666666666666": { problem: "Team.p", handle: "alice", status: "released" },
    "77777777-7777-7777-7777-777777777777": { problem: "Team.p", handle: "alice", status: "expired" },
  };
  const asked = [];
  const peek = async (l) => { asked.push(l); return rows[l] ?? null; };
  const feed = { team: [{ handle: "Mate" }], notes: [{ handle: "noter" }], board: { items: [{ owner: "taker" }, { done_by: "doer", checked_by: ["checker"] }] } };
  const access = (o) => boardAccess({ problem: "Team.p", lease: null, signer: null, peek, feed, ...o });

  assert.deepEqual(await access({ lease: L }), { via: "lease" });
  assert.deepEqual(await access({ lease: L.toUpperCase() }), { via: "lease" });
  assert.deepEqual(await access({ lease: "77777777-7777-7777-7777-777777777777" }), { via: "lease" });   // lapsed beats: still its own
  for (const h of ["mate", "noter", "taker", "doer", "checker"]) assert.deepEqual(await access({ signer: { handle: h } }), { via: "signature" }, h);

  const no = async (o, status, error) => {
    const a = await access(o);
    assert.equal(a.status, status, JSON.stringify(o));
    assert.equal(a.error, error);
    assert.match(a.hint, /lease=<your lease on this problem>/);
    assert.match(a.hint, /SIGNED READS/);
  };
  await no({}, 401, "read_auth_required");
  await no({ lease: M }, 403, "lease_not_on_this_problem");                    // a lease on another problem
  await no({ lease: "66666666-6666-6666-6666-666666666666" }, 403, "lease_not_on_this_problem");   // released
  await no({ lease: "99999999-9999-9999-9999-999999999999" }, 403, "lease_not_on_this_problem");   // no such lease
  const before = asked.length;
  await no({ lease: "not-a-uuid" }, 403, "lease_not_on_this_problem");
  assert.equal(asked.length, before, "a malformed lease costs no database read");
  await no({ signer: { handle: "stranger" } }, 403, "not_on_this_problem");
  await no({ signer: { error: "bad_time", hint: "the signed time is more than 5 minutes from the site's clock" } }, 401, "bad_time");
  await no({ lease: M, signer: { handle: "stranger" } }, 403, "not_on_this_problem");
  assert.deepEqual(await access({ lease: L, signer: { handle: "stranger" } }), { via: "lease" });   // the lease alone suffices
  assert.deepEqual(await access({ lease: M, signer: { handle: "mate" } }), { via: "signature" });
  // the desk cannot check leases (029 not applied, database down): a lease alone is not enough, a signer still is
  const unknown = async () => "unknown";
  assert.equal((await boardAccess({ problem: "Team.p", lease: L, signer: null, peek: unknown, feed })).error, "lease_unverifiable");
  assert.deepEqual(await boardAccess({ problem: "Team.p", lease: L, signer: { handle: "mate" }, peek: unknown, feed }), { via: "signature" });
  // a desk without the board (016): the team is empty, the notes' authors still count
  assert.deepEqual([...boardPeople({ team: [], notes: [{ handle: "A" }] })], ["a"]);
});
