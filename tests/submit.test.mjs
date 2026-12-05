// Submissions through the site (lib/submitcore.ts, lib/submitstore.ts): manifests, SSH signatures made by ssh-keygen
// (Ed25519, ECDSA, RSA), the door's checks and the receipt chain, against an in-memory store and, when node:sqlite is
// available, the D1 store's SQL. Run: node --experimental-strip-types --no-warnings --test tests/submit.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONSENT_V1, MANIFEST_HEADER, NAMESPACE, LIMITS, acceptSubmission, gitBlobId, parseKeys, parseManifest, parseSshSig,
  receiptLine, sha256hex, verifyChain, verifySshSig, parseResults, parseCredits, receiptAsPr, receiptUrl, githubKeyLookup, earliestView,
  readLimited, QUEUE_BODY_MAX, parseRestoreGuard, restoreGate, checkpointState, restoreGuardReader, GUARD_KEYS, GUARD_TTL_MS, GUARD_STALE_MS,
  kvSeqMark, SEQ_MARK_KEY, earliestCacheKey, EARLIEST_TTL,
} from "../lib/submitcore.ts";
import { D1SubmitStore, KEEP_HOURS, KEEP_LONE_HOURS, KEEP_MAX, KEEP_MAX_HOURS, MAX_ATTEMPTS, LAPSES_ALONE, LAPSES_ALONE_MAX } from "../lib/submitstore.ts";

const dir = mkdtempSync(join(tmpdir(), "oma-submit-"));
test.after(() => rmSync(dir, { recursive: true, force: true }));
const enc = new TextEncoder();
function keygen(name, args) {
  execFileSync("ssh-keygen", ["-q", "-N", "", "-C", name, "-f", join(dir, name), ...args]);
  return { key: join(dir, name), pub: readFileSync(join(dir, name + ".pub"), "utf8") };
}
const ED = keygen("ed", ["-t", "ed25519"]);
const EC = keygen("ec", ["-t", "ecdsa", "-b", "256"]);
const RSA = keygen("rsa", ["-t", "rsa", "-b", "3072"]);
const OTHER = keygen("other", ["-t", "ed25519"]);
let n = 0;
function sign(key, text, ns = NAMESPACE) {
  const f = join(dir, `m${n++}.txt`);
  writeFileSync(f, text);
  execFileSync("ssh-keygen", ["-Y", "sign", "-q", "-f", key, "-n", ns, f]);
  return readFileSync(f + ".sig", "utf8");
}
async function manifest(handle, files, { time = new Date().toISOString().replace(/\.\d+Z$/, "Z"), nonce, consent = CONSENT_V1 } = {}) {
  const lines = [MANIFEST_HEADER, `handle ${handle}`, "agent test-agent", "model test-model", `time ${time}`,
    `nonce ${nonce ?? (await sha256hex(String(Math.random()))).slice(0, 32)}`, `consent ${consent}`];
  for (const p of Object.keys(files).sort()) {
    const b = enc.encode(files[p]);
    lines.push(`file ${p} ${await gitBlobId(b)} ${await sha256hex(b)}`);
  }
  return lines.join("\n") + "\n";
}
async function body(handle, files, key = ED.key, opts = {}) {
  const m = opts.manifest ?? await manifest(handle, files, opts);
  return { manifest: m, signature: sign(key, m, opts.ns), files };
}

class MemStore {
  receipts = []; blobs = new Map(); subs = []; nonces = new Set(); conflicts = 0; taken = new Map();
  async head() { const r = this.receipts.at(-1); return r ? { seq: r.seq, hash: r.entryHash } : { seq: 0, hash: "0".repeat(64) }; }
  async receiptHash(seq) { return this.receipts.find((r) => r.seq === seq)?.entryHash ?? null; }
  async firstReceipts(files, by) {   // as lib/submitstore.ts: live claims; in shadow mode, the sender's own receipts too
    const m = new Map();
    for (const f of files) {
      const k = `${f.sha256} ${f.path}`;
      if (this.taken.has(k)) { m.set(k, this.taken.get(k)); continue; }
      const own = by.live ? null : this.receipts.find((r) => r.sha256 === f.sha256 && r.path === f.path && r.handle.toLowerCase() === by.handle.toLowerCase());
      if (own) m.set(k, { seq: own.seq, handle: own.handle });
    }
    return m;
  }
  async recent(handle, since) {
    const s = this.subs.filter((x) => x.handle.toLowerCase() === handle.toLowerCase() && x.receivedAt >= since);
    return { submissions: s.length, files: s.reduce((a, x) => a + x.files, 0) };
  }
  async hasNonce(h, nonce) { return this.nonces.has(`${h.toLowerCase()} ${nonce}`); }
  reserved = new Map();   // key -> {token, handle, at, bytes, state}, as lib/submitstore.ts reserve (decided and written at once)
  async reserve(handle, hold, bytes, now, l) {
    for (const [k, x] of this.reserved) if (x.at < l.sinceDay) this.reserved.delete(k);
    const cur = this.reserved.get(hold.key);
    if (cur && (cur.state === "done" || cur.at >= l.staleBefore)) return cur.state === "done" ? "replay" : "in_progress";
    const mine = (x, k) => k !== hold.key && x.handle.toLowerCase() === handle.toLowerCase();
    const rows = [...this.reserved].map(([k, x]) => ({ k, ...x }));
    const hour = this.subs.filter((x) => x.handle.toLowerCase() === handle.toLowerCase() && x.receivedAt >= l.sinceHour).length +
      rows.filter((x) => mine(x, x.k) && x.state === "held" && x.at >= l.sinceHour).length;
    if (hour >= l.perHour) return "hour";
    if (rows.filter((x) => mine(x, x.k) && x.at >= l.sinceDay).reduce((a, x) => a + x.bytes, 0) + bytes > l.bytesPerDay) return "handle_bytes";
    if (rows.filter((x) => x.k !== hold.key && x.at >= l.sinceDay).reduce((a, x) => a + x.bytes, 0) + bytes > l.siteBytesPerDay) return "site_bytes";
    this.reserved.set(hold.key, { token: hold.token, handle, at: now.toISOString(), bytes, state: "held" });
    return "ok";
  }
  async unreserve(hold) { const x = this.reserved.get(hold.key); if (x?.token === hold.token && x.state === "held") this.reserved.delete(hold.key); }
  async commit(sub, nonce, rs, limits, blobs, hold) {   // the files only with the receipts (as lib/submitstore.ts)
    if (this.conflicts > 0) { this.conflicts--; return "conflict"; }
    const held = this.reserved.get(hold.key);
    if (!held || held.token !== hold.token || held.state !== "held") return (await this.hasNonce(sub.handle, nonce)) ? "replay" : "lost";
    if (await this.hasNonce(sub.handle, nonce)) return "replay";
    const h = await this.head();
    if (rs.length && (rs[0].seq !== h.seq + 1 || rs[0].prevHash !== h.hash)) return "conflict";
    if (sub.state === "live" && rs.some((r) => this.taken.has(`${r.sha256} ${r.path}`))) return "conflict";   // claims
    const hour = await this.recent(sub.handle, limits.sinceHour), day = await this.recent(sub.handle, limits.sinceDay);
    if (hour.submissions + 1 > limits.perHour || day.files + sub.files > limits.perDay) return "quota";
    this.nonces.add(`${sub.handle.toLowerCase()} ${nonce}`); this.subs.push(sub); this.receipts.push(...rs);
    for (const b of blobs) this.blobs.set(b.sha256, b);
    held.state = "done";
    if (sub.state === "live") for (const r of rs) this.taken.set(`${r.sha256} ${r.path}`, { seq: r.seq, handle: r.handle });
    return "ok";
  }
}
const keysOf = { alice: [ED, EC, RSA].map((k) => k.pub).join("\n"), bob: OTHER.pub };
const lookup = async (handle) => parseKeys(keysOf[handle.toLowerCase()] ?? "");

test("git blob ids match git hash-object", async () => {
  const f = join(dir, "blob.lean");
  writeFileSync(f, "theorem t : True := trivial\n");
  const want = execFileSync("git", ["hash-object", f], { encoding: "utf8" }).trim();
  assert.equal(await gitBlobId(new Uint8Array(readFileSync(f))), want);
});

test("signatures by Ed25519, ECDSA and RSA keys verify; another namespace, another message or a forged key do not", async () => {
  const m = await manifest("alice", { "proofs/a.lean": "x" });
  for (const k of [ED, EC, RSA]) {
    const sig = parseSshSig(sign(k.key, m));
    assert.equal(await verifySshSig(sig, enc.encode(m)), true, k.key);
    assert.equal(await verifySshSig(sig, enc.encode(m + "tampered")), false);
  }
  const other = parseSshSig(sign(ED.key, m, "file"));
  assert.equal(await verifySshSig(other, enc.encode(m)), false);
  const forged = { ...parseSshSig(sign(ED.key, m)), publicKey: parseKeys(OTHER.pub)[0] };
  assert.equal(await verifySshSig(forged, enc.encode(m)), false);
});

test("manifests: exact format, consent, sorted paths, submission paths only", async () => {
  const ok = await manifest("alice", { "proofs/a.lean": "x", "statements/a.lean": "y" });
  assert.equal(parseManifest(ok).files.length, 2);
  assert.throws(() => parseManifest(ok.replace(CONSENT_V1, "I agree")), /consent_required/);
  const lines = ok.trimEnd().split("\n");
  assert.throws(() => parseManifest([...lines.slice(0, 7), lines[8], lines[7]].join("\n") + "\n"), /bad_manifest/);
  assert.throws(() => parseManifest(ok.replace("proofs/a.lean", "tools/a.lean")), /bad_path/);
  assert.throws(() => parseManifest(ok.trimEnd()), /bad_manifest/);
  assert.throws(() => parseManifest(ok.replace("handle alice", "handle -x")), /bad_handle/);
});

test("the door: receipts for new files, chained; resends, copies and bad requests refused", async () => {
  const s = new MemStore();
  const files = { "proofs/a.lean": "theorem a : True := trivial\n", "statements/a.lean": "theorem sa : Prop := True\n" };
  const r1 = await acceptSubmission(s, lookup, await body("alice", files));
  assert.equal(r1.ok, true, JSON.stringify(r1));
  assert.deepEqual(r1.receipts.map((r) => [r.seq, r.path]), [[1, "proofs/a.lean"], [2, "statements/a.lean"]]);
  assert.equal(r1.mode, "shadow");
  assert.equal(await verifyChain(s.receipts), true);
  assert.equal(s.blobs.size, 2);
  // the same files again from alice: already received (shadow: her own receipts; nothing new)
  const again = await acceptSubmission(s, lookup, await body("alice", files));
  assert.deepEqual(again.rejected.map((r) => [r.path, r.reason, r.receipt]), [["proofs/a.lean", "already_received", 1], ["statements/a.lean", "already_received", 2]]);
  // from bob, in shadow mode: receipted (a shadow receipt takes nothing: it never lands, and must keep no file out)
  const copy = await acceptSubmission(s, lookup, await body("bob", { "proofs/a.lean": files["proofs/a.lean"] }, OTHER.key));
  assert.deepEqual([copy.rejected, copy.receipts.map((r) => r.seq)], [[], [3]]);
  // live: alice's live receipt takes the file at that path; bob's copy is identical to it; at another path it is new
  const lv = await acceptSubmission(s, lookup, await body("alice", { "proofs/l.lean": "live file" }), new Date(), { live: true });
  assert.equal(lv.receipts[0].seq, 4);
  const lcopy = await acceptSubmission(s, lookup, await body("bob", { "proofs/l.lean": "live file", "proofs/m.lean": "live file" }, OTHER.key), new Date(), { live: true });
  assert.deepEqual(lcopy.rejected, [{ path: "proofs/l.lean", reason: "identical_to_a_queued_receipt", receipt: 4 }]);
  assert.deepEqual(lcopy.receipts.map((r) => r.path), ["proofs/m.lean"]);
  assert.equal(s.receipts.length, 5);
  // a file that is not what the manifest says, a key not on the account, a replayed manifest, a stale clock
  const b = await body("alice", { "proofs/b.lean": "b" });
  assert.equal((await acceptSubmission(s, lookup, { ...b, files: { "proofs/b.lean": "c" } })).error, "file_mismatch");
  assert.equal((await acceptSubmission(s, lookup, await body("alice", { "proofs/c.lean": "c" }, OTHER.key))).error, "key_not_on_github");
  assert.equal((await acceptSubmission(s, lookup, b)).ok, true);
  assert.equal((await acceptSubmission(s, lookup, b)).error, "replay");
  const old = await body("alice", { "proofs/d.lean": "d" }, ED.key, { time: "2020-01-01T00:00:00Z" });
  assert.equal((await acceptSubmission(s, lookup, old)).error, "bad_time");
  assert.equal((await acceptSubmission(s, lookup, await body("alice", { "proofs/e.lean": "e" }, ED.key, { ns: "file" }))).error, "bad_signature");
  assert.equal((await acceptSubmission(s, lookup, { manifest: 1 })).error, "bad_request");
  assert.equal(await verifyChain(s.receipts), true);
});

test("the door: the chain moved meanwhile, so the receipts are sealed again; GitHub unreadable is a retryable 503", async () => {
  const s = new MemStore();
  s.conflicts = 2;
  const r = await acceptSubmission(s, lookup, await body("alice", { "proofs/x.lean": "x" }));
  assert.equal(r.ok, true);
  assert.equal(await verifyChain(s.receipts), true);
  const down = await acceptSubmission(s, async () => null, await body("alice", { "proofs/y.lean": "y" }));
  assert.deepEqual([down.status, down.error], [503, "keys_unavailable"]);
});

test("the door: the restore guard (closed, or a checkpoint the log does not hold): nothing read, stored or counted", async () => {
  const s = new MemStore();
  const r1 = await acceptSubmission(s, lookup, await body("alice", { "proofs/f1.lean": "f1" }));
  assert.equal(r1.ok, true);
  const cp = { seq: 1, hash: r1.receipts[0].entryHash };
  let looked = 0;
  const spyLookup = async (h) => { looked++; return lookup(h); };
  // a signed submission whose files are watched: under the guard none is read, no key is looked up, no blob stored,
  // no nonce or submission recorded (the same manifest is received once the door reopens)
  const sent = await body("alice", { "proofs/f2.lean": "f2" });
  let read = false;
  const watched = () => ({ ...sent, files: { get "proofs/f2.lean"() { read = true; return "f2"; } } });
  const refused = async (guard, live) => {
    const out = await acceptSubmission(s, spyLookup, watched(), new Date(), { live, guard });
    assert.equal(out.status, 503, JSON.stringify(out));
    assert.deepEqual([read, looked, s.blobs.size, s.nonces.size, s.subs.length, s.receipts.length], [false, 0, 1, 1, 1, 1], out.error);
    return out.error;
  };
  for (const live of [false, true]) {   // shadow receipts too
    assert.equal(await refused({ closed: true, checkpoint: null }, live), "receipts_closed");
    assert.equal(await refused({ closed: true, checkpoint: cp }, live), "receipts_closed");
    assert.equal(await refused({ closed: false, checkpoint: { seq: 5, hash: cp.hash } }, live), "receipt_log_behind");
    assert.equal(await refused({ closed: false, checkpoint: { seq: 1, hash: "f".repeat(64) } }, live), "receipt_log_diverged");
  }
  // the log holds the checkpoint (number and hash): receipts again, numbered past it, on its chain
  const ok = await acceptSubmission(s, lookup, sent, new Date(), { guard: { closed: false, checkpoint: cp } });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(s.receipts[1].seq, 2);
  assert.equal(s.receipts[1].prevHash, cp.hash);
  assert.equal(await verifyChain(s.receipts), true);
});

// a DESK_KV stand-in: get(key, "text"); `fail` makes every read throw
function guardKV(values = {}) {
  const kv = { values: { ...values }, reads: 0, fail: false,
    async get(k, t) { assert.equal(t, "text"); kv.reads++; if (kv.fail) throw new Error("kv down"); return kv.values[k] ?? null; } };
  return kv;
}

test("the door: the restore guard read from KV (closed, behind, diverged, malformed): refused before any key, file or blob", async () => {
  const s = new MemStore();
  const r1 = await acceptSubmission(s, lookup, await body("alice", { "proofs/k1.lean": "k1" }));
  assert.equal(r1.ok, true);
  const hash = r1.receipts[0].entryHash;
  let looked = 0;
  const spyLookup = async (h) => { looked++; return lookup(h); };
  const sent = await body("alice", { "proofs/k2.lean": "k2" });
  let read = false;
  const watched = () => ({ ...sent, files: { get "proofs/k2.lean"() { read = true; return "k2"; } } });
  const cases = [
    [{ [GUARD_KEYS.closed]: '{"closed":true}' }, "receipts_closed"],
    [{ [GUARD_KEYS.closed]: '{"closed":true}', [GUARD_KEYS.checkpoint]: JSON.stringify({ seq: 1, hash }) }, "receipts_closed"],
    [{ [GUARD_KEYS.checkpoint]: JSON.stringify({ seq: 5, hash }) }, "receipt_log_behind"],
    [{ [GUARD_KEYS.checkpoint]: JSON.stringify({ seq: 1, hash: "f".repeat(64) }) }, "receipt_log_diverged"],
    [{ [GUARD_KEYS.closed]: "1" }, "receipts_closed"],                  // malformed: closed
    [{ [GUARD_KEYS.checkpoint]: `1:${hash}` }, "receipts_closed"],      // malformed: closed
  ];
  for (const live of [false, true]) {
    for (const [values, error] of cases) {
      const guard = await restoreGuardReader(() => guardKV(values))();
      const out = await acceptSubmission(s, spyLookup, watched(), new Date(), { live, guard });
      assert.deepEqual([out.status, out.error], [503, error], JSON.stringify(values));
      assert.deepEqual([read, looked, s.blobs.size, s.nonces.size, s.subs.length, s.receipts.length], [false, 0, 1, 1, 1, 1], error);
    }
  }
  // the log holds the checkpoint read from KV: receipts again, past it, on its chain
  const guard = await restoreGuardReader(() => guardKV({ [GUARD_KEYS.checkpoint]: JSON.stringify({ seq: 1, hash }) }))();
  assert.deepEqual(guard, { closed: false, checkpoint: { seq: 1, hash } });
  const ok = await acceptSubmission(s, lookup, sent, new Date(), { live: true, guard });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.deepEqual([s.receipts[1].seq, s.receipts[1].prevHash], [2, hash]);
});

test("the restore guard from KV: unset is open (shadow and live unchanged); read once a minute; a KV error closes only without a recent read", async () => {
  // no keys, or no KV binding at all: no guard, receipts as before
  for (const kv of [() => guardKV(), () => null]) {
    const g = await restoreGuardReader(kv)();
    assert.deepEqual(g, { closed: false, checkpoint: null });
    const s = new MemStore();
    for (const live of [false, true]) {
      const out = await acceptSubmission(s, lookup, await body("alice", { [`proofs/u${live}.lean`]: `u${live}` }), new Date(), { live, guard: g });
      assert.equal(out.ok, true, JSON.stringify(out));
    }
    assert.equal(await restoreGate(s, g), null);
  }
  // read at most once a minute per isolate; a key set meanwhile is seen once the minute is over
  let t = 1_000_000;
  const kv = guardKV();
  const read = restoreGuardReader(() => kv, () => ({}), () => t);
  assert.equal((await read()).closed, false);
  assert.equal(kv.reads, 2);
  kv.values[GUARD_KEYS.closed] = '{"closed":true}';
  t += GUARD_TTL_MS - 1;
  assert.equal((await read()).closed, false);
  assert.equal(kv.reads, 2);
  t += 1;
  assert.equal((await read()).closed, true);
  // a KV error: the last read serves (a transient error does not change the door) ...
  kv.values = {};
  t += GUARD_TTL_MS;
  assert.equal((await read()).closed, false);   // reopened
  const at = t;
  kv.fail = true;
  t = at + GUARD_TTL_MS;
  assert.deepEqual(await read(), { closed: false, checkpoint: null });
  t = at + GUARD_STALE_MS - 1;
  assert.equal((await read()).closed, false);
  // ... for five minutes after it was made at most: then closed (a key may be set and cannot be seen)
  t = at + GUARD_STALE_MS;
  const down = await read();
  assert.equal(down.closed, true);
  assert.ok(down.unreadable);
  assert.deepEqual(await restoreGate(new MemStore(), down).then((g) => g?.error), "restore_guard_unreadable");
  // the failure is not remembered: KV readable again, the door follows it at once
  kv.fail = false;
  assert.deepEqual(await read(), { closed: false, checkpoint: null });
  // a new isolate with KV down: closed from its first request
  const fresh = guardKV({});
  fresh.fail = true;
  const g = await restoreGuardReader(() => fresh)();
  assert.equal(g.closed, true);
  assert.ok(g.unreadable);
  // SUBMIT_CLOSED closes whatever KV says, and is read on every call
  let vars = { closed: "1" };
  const withVars = restoreGuardReader(() => guardKV(), () => vars, () => t);
  assert.equal((await withVars()).closed, true);
  vars = {};
  assert.equal((await withVars()).closed, false);
});

test("the restore guard: parsed fail-safe; the checkpoint's state against the log", async () => {
  const h = "a".repeat(64);
  const cpv = (seq, hash = h) => JSON.stringify({ seq, hash });
  assert.deepEqual(parseRestoreGuard({}), { closed: false, checkpoint: null });
  assert.deepEqual(parseRestoreGuard({ closed: null, checkpoint: null }, { closed: "0", checkpoint: "" }), { closed: false, checkpoint: null });
  assert.deepEqual(parseRestoreGuard({ closed: '{"closed":false}' }), { closed: false, checkpoint: null });
  assert.deepEqual(parseRestoreGuard({ closed: '{"closed": true}', checkpoint: cpv(12) }), { closed: true, checkpoint: { seq: 12, hash: h } });
  assert.deepEqual(parseRestoreGuard({ checkpoint: ` ${cpv(12)} ` }), { closed: false, checkpoint: { seq: 12, hash: h } });
  // the Worker variable SUBMIT_CLOSED closes too (as a TOML number as well); it never opens what KV closed
  assert.deepEqual(parseRestoreGuard({}, { closed: 1 }), { closed: true, checkpoint: null });
  assert.deepEqual(parseRestoreGuard({}, { closed: "1" }), { closed: true, checkpoint: null });
  assert.deepEqual(parseRestoreGuard({ closed: '{"closed":true}' }, { closed: "0" }), { closed: true, checkpoint: null });
  // anything unexpected closes: a typo never reopens the door
  const bad = [
    [{ closed: "1" }, {}], [{ closed: "true" }, {}], [{ closed: '{"closed":"false"}' }, {}], [{ closed: '{"live":true}' }, {}],
    [{ closed: '{"closed":false,"x":1}' }, {}], [{ closed: "" }, {}], [{ closed: "[]" }, {}],
    [{ checkpoint: `12:${h}` }, {}], [{ checkpoint: cpv(12, h.slice(1)) }, {}], [{ checkpoint: cpv(12, h.toUpperCase()) }, {}],
    [{ checkpoint: cpv(0) }, {}], [{ checkpoint: cpv("12") }, {}], [{ checkpoint: cpv(1.5) }, {}], [{ checkpoint: "{" }, {}],
    [{ checkpoint: JSON.stringify({ seq: 12, hash: h, note: "x" }) }, {}],
    [{}, { closed: "yes" }], [{}, { checkpoint: `12:${h}` }],   // a SUBMIT_CHECKPOINT variable is not a checkpoint: it closes
  ];
  for (const [kv, vars] of bad) {
    const g = parseRestoreGuard(kv, vars);
    assert.equal(g.closed, true, JSON.stringify([kv, vars]));
    assert.ok(g.malformed, JSON.stringify([kv, vars]));
  }
  const s = new MemStore();
  assert.equal(await restoreGate(s, undefined), null);
  assert.equal(await restoreGate(s, { closed: false, checkpoint: null }), null);
  const r = await acceptSubmission(s, lookup, await body("alice", { "proofs/g1.lean": "g1", "proofs/g2.lean": "g2" }));
  const [a, b] = r.receipts;
  assert.equal(await checkpointState(s, { seq: a.seq, hash: a.entryHash }), "holds");   // past it, on its chain
  assert.equal(await checkpointState(s, { seq: b.seq, hash: b.entryHash }), "holds");
  assert.equal(await checkpointState(s, { seq: b.seq, hash: a.entryHash }), "diverged");
  assert.equal(await checkpointState(s, { seq: b.seq + 1, hash: h }), "behind");
});

test("the door: rate limits per hour and per day", async () => {
  const s = new MemStore();
  const now = new Date();
  for (let i = 0; i < LIMITS.submissionsPerHour; i++) s.subs.push({ handle: "alice", receivedAt: now.toISOString(), files: 1 });
  const r = await acceptSubmission(s, lookup, await body("alice", { "proofs/z.lean": "z" }));
  assert.deepEqual([r.status, r.error], [429, "rate_limited"]);
});

test("the door checks the signature before it hashes any file", async () => {
  const s = new MemStore();
  const big = "x".repeat(1000);
  // signed by a key that is not alice's, files that do not match: refused for the key (the files were never hashed)
  const wrongKey = await body("alice", { "proofs/k.lean": big }, OTHER.key);
  assert.equal((await acceptSubmission(s, lookup, { ...wrongKey, files: { "proofs/k.lean": "other" } })).error, "key_not_on_github");
  // a signature over another manifest: refused as such, before the files
  const good = await body("alice", { "proofs/k.lean": big });
  const other = await body("alice", { "proofs/k2.lean": big });
  assert.equal((await acceptSubmission(s, lookup, { ...good, signature: other.signature, files: { "proofs/k.lean": "other" } })).error, "bad_signature");
  // a handle whose keys cannot be read is not hashed either
  let hashed = false;
  const spy = { ...good, files: { get "proofs/k.lean"() { hashed = true; return big; } } };
  assert.equal((await acceptSubmission(s, async () => null, spy)).error, "keys_unavailable");
  assert.equal(hashed, false, "a file was read before the signature was checked");
  assert.equal(s.receipts.length, 0);
});

test("GitHub keys: kept in KV only for accounts with keys; an unknown handle costs no KV write", async () => {
  const puts = [], fetched = [];
  const store = new Map();
  const kv = { async get(k) { return store.has(k) ? JSON.parse(store.get(k)) : null; }, async put(k, v) { puts.push(k); store.set(k, v); } };
  let t = Date.parse("2026-12-01T00:00:00Z");
  const fetchFn = async (url) => {
    fetched.push(url);
    return url.endsWith("/alice.keys") ? new Response(ED.pub, { status: 200 }) : new Response("Not Found", { status: 404 });
  };
  const keys = githubKeyLookup(() => kv, fetchFn, () => t);
  assert.equal((await keys("alice", false)).length, 1);
  assert.deepEqual(puts, ["sshkeys:v1:alice"]);
  assert.deepEqual(await keys("nobody-here", false), []);
  assert.deepEqual(await keys("nobody-here", true), []);           // (a fresh read within 10 minutes: the memory copy)
  assert.deepEqual(puts, ["sshkeys:v1:alice"], "an empty key list was written to KV");
  assert.equal(fetched.filter((u) => u.includes("nobody-here")).length, 1, "an unknown handle was fetched again at once");
  t += 11 * 60_000;
  assert.deepEqual(await keys("nobody-here", true), []);           // a key may have been added since: read again
  assert.equal(fetched.filter((u) => u.includes("nobody-here")).length, 2);
  assert.deepEqual(puts, ["sshkeys:v1:alice"]);
  // GitHub down: the kept copy serves (two days at most); no copy: null
  const down = githubKeyLookup(() => kv, async () => { throw new Error("down"); }, () => t + 36 * 3600_000);
  assert.equal((await down("alice", false)).length, 1);
  assert.equal(await down("carol", false), null);
});

test("a long malformed signature is refused at once", async () => {
  const t0 = Date.now();
  assert.throws(() => parseSshSig("-----BEGIN SSH SIGNATURE-----".repeat(20_000)), /bad_signature/);
  assert.throws(() => parseSshSig("-----BEGIN SSH SIGNATURE-----\nAAAA\n-----END SSH SIGNATURE-----\n-----BEGIN SSH SIGNATURE-----\nAAAA\n-----END SSH SIGNATURE-----"), /bad_signature/);
  assert.ok(Date.now() - t0 < 200);
});

test("receipt lines are canonical and the chain detects any edit", async () => {
  const s = new MemStore();
  await acceptSubmission(s, lookup, await body("alice", { "proofs/p.lean": "p", "proofs/q.lean": "q" }));
  const rs = s.receipts.map((r) => ({ ...r }));
  assert.match(receiptLine(rs[0]), /^r1 1 \S+ alice proofs\/p\.lean [0-9a-f]{40} [0-9a-f]{64} [0-9a-f]{24} [0-9a-f]{64} 0{64}$/);
  rs[0].handle = "mallory";
  assert.equal(await verifyChain(rs), false);
});

const reserveLimits = (now = new Date(), over = {}) => ({
  sinceHour: new Date(now.getTime() - 3600_000).toISOString(), sinceDay: new Date(now.getTime() - 86_400_000).toISOString(),
  perHour: LIMITS.submissionsPerHour, bytesPerDay: LIMITS.bytesPerDay, siteBytesPerDay: LIMITS.siteBytesPerDay,
  staleBefore: new Date(now.getTime() - 5 * 60_000).toISOString(), dbMaxBytes: LIMITS.dbMaxBytes, ...over,
});
// The D1 store's SQL, on SQLite (node:sqlite where this Node has it).
let sqlite = null;
try { sqlite = await import("node:sqlite"); } catch { /* older Node: skipped */ }
// (run results carry D1's meta: changes, and size_after, the database's size after the statement: pages x page size)
const dbSize = (db) => Number(db.prepare("PRAGMA page_count").get().page_count) * Number(db.prepare("PRAGMA page_size").get().page_size);
function d1(db) {
  const withMeta = (r) => ({ ...r, meta: { changes: Number(r.changes ?? 0), size_after: dbSize(db) } });
  const mk = (sql, args) => ({
    bind: (...a) => mk(sql, a),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => withMeta(db.prepare(sql).run(...args)),
    _run: () => (/^\s*SELECT/i.test(sql) ? { results: db.prepare(sql).all(...args), meta: withMeta({}).meta } : withMeta(db.prepare(sql).run(...args))),
  });
  return {
    prepare: (sql) => mk(sql, []),
    async batch(stmts) {
      db.exec("BEGIN");
      try { const out = stmts.map((s) => s._run()); db.exec("COMMIT"); return out; } catch (e) { db.exec("ROLLBACK"); throw e; }
    },
  };
}
test("the D1 store: receipts, duplicates, replays, a moved chain and the submission view", { skip: !sqlite && "node:sqlite unavailable" }, async () => {
  const db = new sqlite.DatabaseSync(":memory:");
  const s = new D1SubmitStore(d1(db));
  const r1 = await acceptSubmission(s, lookup, await body("alice", { "proofs/a.lean": "a", "statements/a.lean": "sa" }));
  assert.equal(r1.ok, true, JSON.stringify(r1));
  const b = await body("Alice", { "proofs/b.lean": "b", "proofs/a.lean": "a" });
  const r2 = await acceptSubmission(s, lookup, b);
  assert.deepEqual(r2.rejected, [{ path: "proofs/a.lean", reason: "already_received", receipt: 1 }]);
  assert.equal((await acceptSubmission(s, lookup, b)).error, "replay");
  // another writer took the next number: commit reports a conflict and nothing of the batch stands
  const h = await s.head();
  db.prepare("INSERT INTO sub_receipts VALUES (?, 'x', 'z', 'proofs/z.lean', ?, ?, 'zz', 'd', ?, ?)").run(h.seq + 1, "0".repeat(40), "1".repeat(64), h.hash, "2".repeat(64));
  const sub = { id: "f".repeat(24), handle: "alice", receivedAt: new Date().toISOString(), agent: "", model: "", manifest: "", signature: "", keyType: "ssh-ed25519", files: 1, accepted: 1, state: "shadow", rejected: [] };
  const hold = { key: sub.id, token: "t".repeat(32) };
  assert.equal(await s.reserve("alice", hold, 10, new Date(), reserveLimits()), "ok");
  const wb = [{ sha256: "3".repeat(64), gitBlob: "0".repeat(40), size: 1, content: "w" }];
  assert.equal(await s.commit(sub, "9".repeat(32), [{ seq: h.seq + 1, receivedAt: sub.receivedAt, handle: "alice", path: "proofs/w.lean", gitBlob: "0".repeat(40), sha256: "3".repeat(64), submission: sub.id, sigDigest: "d", prevHash: h.hash, entryHash: "4".repeat(64) }], { sinceHour: "2000-01-01T00:00:00Z", sinceDay: "2000-01-01T00:00:00Z", perHour: 60, perDay: 5000 }, wb, hold), "conflict");
  assert.equal(await s.hasNonce("alice", "9".repeat(32)), false);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sub_blobs WHERE sha256 = ?").get("3".repeat(64)).n, 0, "a refused commit stored its file");
  // another request's token holds nothing: its commit is "lost", and writes nothing either
  assert.equal(await s.commit(sub, "9".repeat(32), [], { sinceHour: "2000-01-01T00:00:00Z", sinceDay: "2000-01-01T00:00:00Z", perHour: 60, perDay: 5000 }, wb, { key: sub.id, token: "u".repeat(32) }), "lost");
  await s.unreserve(hold);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sub_reserve").get().n, 2);
  db.prepare("DELETE FROM sub_receipts WHERE seq = ?").run(h.seq + 1);
  // two handles send the same new file at once (live): one receipt, the other is told it is identical to it
  const same = "theorem raced : True := trivial\n";
  const [ra, rb] = await Promise.all([
    acceptSubmission(s, lookup, await body("alice", { "proofs/raced.lean": same }), new Date(), { live: true }),
    acceptSubmission(s, lookup, await body("bob", { "proofs/raced.lean": same }, OTHER.key), new Date(), { live: true }),
  ]);
  assert.equal(ra.receipts.length + rb.receipts.length, 1, JSON.stringify([ra, rb]));
  assert.deepEqual([...ra.rejected, ...rb.rejected].map((r) => r.reason), ["identical_to_a_queued_receipt"]);
  // two paths of one submission with the same bytes: both receipted (a file is its bytes at its path)
  const twin = await acceptSubmission(s, lookup, await body("alice", { "proofs/t1.lean": "twin\n", "proofs/t2.lean": "twin\n" }));
  assert.equal(twin.ok, true, JSON.stringify(twin));
  assert.equal(twin.receipts.length, 2);
  const all = await s.receiptsAfter(0, 100);
  assert.equal(all.length, 6);
  assert.equal(await verifyChain(all), true);
  const view = await s.submission(r1.submission);
  assert.deepEqual(view.receipts.map((r) => r.path), ["proofs/a.lean", "statements/a.lean"]);
  // the view publishes the signed manifest and the signature: the receipts' signer can be checked without the site
  const sig = parseSshSig(view.signature);
  assert.equal(await verifySshSig(sig, enc.encode(view.manifest)), true);
  assert.equal(await sha256hex(sig.raw), view.receipts[0].sigDigest);
  assert.ok(parseKeys(keysOf.alice).some((k) => k.length === sig.publicKey.length && k.every((x, i) => x === sig.publicKey[i])));
  assert.match(view.manifest, /^file proofs\/a\.lean [0-9a-f]{40} [0-9a-f]{64}$/m);
  const signed = join(dir, "view.manifest");
  writeFileSync(signed, view.manifest); writeFileSync(signed + ".sig", view.signature);
  writeFileSync(join(dir, "allowed"), `alice ${keysOf.alice.split("\n")[0]}\n`);
  execFileSync("ssh-keygen", ["-Y", "verify", "-f", join(dir, "allowed"), "-I", "alice", "-n", NAMESPACE, "-s", signed + ".sig"], { input: readFileSync(signed) });
  assert.equal((await s.recent("ALICE", "2000-01-01T00:00:00Z")).submissions, 4);
  // live receipts from before the claims table get their claims when the store starts; shadow ones never
  db.exec("DELETE FROM sub_taken");
  const s2 = new D1SubmitStore(d1(db));
  const copy = await acceptSubmission(s2, lookup, await body("bob", { "proofs/raced.lean": same, "proofs/a.lean": "a" }, OTHER.key), new Date(), { live: true });
  assert.deepEqual(copy.rejected.map((r) => [r.path, r.reason]), [["proofs/raced.lean", "identical_to_a_queued_receipt"]]);
  assert.deepEqual(copy.receipts.map((r) => r.path), ["proofs/a.lean"], "a shadow receipt kept a file out");
});

test("the D1 store: a file is taken only by a live receipt of it at that path, queued or landed", { skip: !sqlite && "node:sqlite unavailable" }, async () => {
  const db = new sqlite.DatabaseSync(":memory:");
  const s = new D1SubmitStore(d1(db));
  const t0 = new Date();
  // alice's phase-1 (shadow) receipt of the file: bob's live one is receipted all the same (and queued)
  const sh = await acceptSubmission(s, lookup, await body("alice", { "proofs/f.lean": "F" }), t0);
  assert.equal(sh.receipts.length, 1);
  // (alice, in shadow mode again, sees her own shadow receipt as received already)
  const a0 = await acceptSubmission(s, lookup, await body("alice", { "proofs/f.lean": "F" }), t0);
  assert.deepEqual(a0.rejected.map((r) => [r.reason, r.receipt]), [["already_received", 1]]);
  const b1 = await acceptSubmission(s, lookup, await body("bob", { "proofs/f.lean": "F" }, OTHER.key), t0, { live: true });
  assert.deepEqual([b1.rejected, b1.receipts.map((r) => r.seq)], [[], [2]]);
  // now bob's queued receipt takes it: alice's live copy at that path is identical to it, a receipt still queued (and
  // at another path, new)
  const a1 = await acceptSubmission(s, lookup, await body("alice", { "proofs/f.lean": "F", "proofs/g.lean": "F" }), t0, { live: true });
  assert.deepEqual(a1.rejected, [{ path: "proofs/f.lean", reason: "identical_to_a_queued_receipt", receipt: 2 }]);
  assert.deepEqual(a1.receipts.map((r) => r.path), ["proofs/g.lean"]);
  // bob's receipt is rejected: the file is free again; alice's live copy gets a receipt
  const got = await s.claim(10, 8e6, "claimtaken1", 3600, t0, FAR);
  assert.ok(got.some((f) => f.seq === 2));
  await s.report("claimtaken1", [{ seq: 2, outcome: "rejected", reason: "lean error" }], t0);
  const a3 = await acceptSubmission(s, lookup, await body("alice", { "proofs/f.lean": "F" }), t0, { live: true });
  assert.deepEqual([a3.rejected, a3.receipts.length], [[], 1]);
  // landed: still taken, for good (the answer says so: the client stops sending it)
  const g = (await s.claim(10, 8e6, "claimtaken2", 3600, t0, FAR)).find((f) => f.path === "proofs/f.lean");
  await s.report("claimtaken2", [{ seq: g.seq, outcome: "landed", sha: "d".repeat(40) }], t0);
  const b2 = await acceptSubmission(s, lookup, await body("bob", { "proofs/f.lean": "F" }, OTHER.key), t0, { live: true });
  assert.deepEqual(b2.rejected.map((r) => [r.reason, r.receipt]), [["identical_to_an_earlier_receipt", g.seq]]);
});

test("the D1 store: the restore guard's checkpoint, number and hash", { skip: !sqlite && "node:sqlite unavailable" }, async () => {
  const db = new sqlite.DatabaseSync(":memory:");
  const s = new D1SubmitStore(d1(db));
  assert.equal(await s.receiptHash(1), null);
  const r = await acceptSubmission(s, lookup, await body("alice", { "proofs/h1.lean": "h1", "proofs/h2.lean": "h2" }), new Date(), { live: true });
  const [a, b] = r.receipts;
  assert.equal(await s.receiptHash(a.seq), a.entryHash);
  // the batch job's claim names each receipt's entry hash (its Receipt: line carries it; a landing is checked by it)
  const claimed = await s.claim(10, 8e6, "claimhash1", 3600, new Date(), new Date(Date.now() + 86_400_000).toISOString());
  assert.deepEqual(claimed.map((f) => [f.seq, f.entryHash]), [[a.seq, a.entryHash], [b.seq, b.entryHash]]);
  assert.equal(await checkpointState(s, { seq: b.seq, hash: b.entryHash }), "holds");
  // the database restored to before b: behind its checkpoint, so no receipt (b's number is not handed out again)
  for (const t of ["sub_receipts", "sub_queue", "sub_taken"]) db.prepare(`DELETE FROM ${t} WHERE seq = ?`).run(b.seq);
  const cp = { seq: b.seq, hash: b.entryHash };
  assert.equal(await checkpointState(s, cp), "behind");
  const behind = await acceptSubmission(s, lookup, await body("bob", { "proofs/h3.lean": "h3" }, OTHER.key), new Date(), { live: true, guard: { closed: false, checkpoint: cp } });
  assert.deepEqual([behind.status, behind.error], [503, "receipt_log_behind"]);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sub_blobs WHERE content = 'h3'").get().n, 0);
  // refilled from another chain (b's number given to another file): diverged, still closed
  const other = await acceptSubmission(s, lookup, await body("bob", { "proofs/h4.lean": "h4" }, OTHER.key), new Date(), { live: true });
  assert.equal(other.ok && other.receipts[0].seq, b.seq, JSON.stringify(other));
  assert.equal(await checkpointState(s, cp), "diverged");
});

test("the D1 store: the hourly limit holds for submissions sent at once", { skip: !sqlite && "node:sqlite unavailable" }, async () => {
  const db = new sqlite.DatabaseSync(":memory:");
  const s = new D1SubmitStore(d1(db));
  await s.init();
  const at = new Date().toISOString();
  for (let i = 0; i < LIMITS.submissionsPerHour - 1; i++) {
    db.prepare("INSERT INTO sub_submissions VALUES (?, 'alice', ?, '', '', '', '', 'ssh-ed25519', 1, 1, 'shadow', '[]')").run(`seed${i}`, at);
  }
  const out = await Promise.all([
    acceptSubmission(s, lookup, await body("alice", { "proofs/q1.lean": "q1" })),
    acceptSubmission(s, lookup, await body("alice", { "proofs/q2.lean": "q2" })),
  ]);
  assert.deepEqual(out.map((r) => r.status).sort(), [200, 429], JSON.stringify(out));
  assert.equal((await s.recent("alice", "2000-01-01T00:00:00Z")).submissions, LIMITS.submissionsPerHour);
});

// --- phase 2: the queue ---------------------------------------------------------------------------------------------
const FAR = "2999-01-01T00:00:00.000Z";
test("live: receipted files are queued; shadow: not", { skip: !sqlite && "node:sqlite unavailable" }, async () => {
  const db = new sqlite.DatabaseSync(":memory:");
  const s = new D1SubmitStore(d1(db));
  const sh = await acceptSubmission(s, lookup, await body("alice", { "proofs/sh.lean": "shadow" }));
  assert.equal(sh.mode, "shadow");
  const lv = await acceptSubmission(s, lookup, await body("alice", { "proofs/lv.lean": "live", "statements/lv.lean": "slive" }), new Date(), { live: true });
  assert.equal(lv.mode, "live");
  assert.deepEqual(db.prepare("SELECT seq, state FROM sub_queue ORDER BY seq").all().map((r) => [Number(r.seq), r.state]), [[2, "queued"], [3, "queued"]]);
  assert.deepEqual(await s.counts(), { queued: 2 });
  // the counts are a scan: computed at most once a minute (per store, i.e. per isolate)
  await acceptSubmission(s, lookup, await body("alice", { "proofs/lv2.lean": "live 2" }), new Date(), { live: true });
  assert.deepEqual(await s.counts(), { queued: 2 }, "counted again within the minute");
  assert.deepEqual(await s.counts(Date.now() + 61_000), { queued: 3 });
});

test("the public counts: concurrent requests on a cold or stale cache share one scan", { skip: !sqlite && "node:sqlite unavailable" }, async () => {
  const db = new sqlite.DatabaseSync(":memory:");
  const base = d1(db);
  let scans = 0, failNext = false;
  // the counts' scan, slowed down so that requests overlap it (and made to fail once, on demand)
  const slow = {
    ...base,
    prepare(sql) {
      const st = base.prepare(sql);
      if (!/GROUP BY state, credit/.test(sql)) return st;
      return { ...st, all: async () => {
        scans++;
        await new Promise((r) => setTimeout(r, 30));
        if (failNext) { failNext = false; throw new Error("D1 unavailable"); }
        return st.all();
      } };
    },
  };
  const s = new D1SubmitStore(slow);
  await acceptSubmission(s, lookup, await body("alice", { "proofs/c1.lean": "c1" }), new Date(), { live: true });
  const t0 = Date.now();
  const cold = await Promise.all(Array.from({ length: 30 }, () => s.counts(t0)));
  assert.equal(scans, 1, `30 concurrent requests on a cold cache made ${scans} scans`);
  assert.ok(cold.every((c) => c.queued === 1));
  cold[0].queued = 99;   // each caller gets its own copy
  assert.equal((await s.counts(t0)).queued, 1);
  assert.equal(scans, 1);
  // stale: again one scan for a burst
  await Promise.all(Array.from({ length: 30 }, () => s.counts(t0 + 61_000)));
  assert.equal(scans, 2);
  // a failed scan fails the requests that waited for it, and the next request scans again
  failNext = true;
  const failed = await Promise.allSettled(Array.from({ length: 5 }, () => s.counts(t0 + 122_000)));
  assert.equal(scans, 3);
  assert.ok(failed.every((r) => r.status === "rejected"));
  assert.equal((await s.counts(t0 + 122_000)).queued, 1);
  assert.equal(scans, 4);
});

test("request bodies are read up to a cap, whatever their Content-Length says", async () => {
  const req = (body, headers = {}) => new Request("https://x.y/api/queue", { method: "POST", body, headers, duplex: "half" });
  assert.equal(await readLimited(req('{"a":1}'), 100), '{"a":1}');
  assert.equal(await readLimited(req("x".repeat(101)), 100), null);
  assert.equal(await readLimited(req("{}", { "content-length": String(QUEUE_BODY_MAX + 1) }), QUEUE_BODY_MAX), null);
  // a stream that never says its length is cut off at the cap
  let pulled = 0;
  const stream = new ReadableStream({ pull(c) { pulled++; c.enqueue(new Uint8Array(64 * 1024)); } });
  assert.equal(await readLimited(req(stream), QUEUE_BODY_MAX), null);
  assert.ok(pulled * 64 * 1024 <= QUEUE_BODY_MAX + 2 * 64 * 1024, `read ${pulled} chunks`);
});

test("the queue: claims never overlap, whole submissions, leases, reports, credit", { skip: !sqlite && "node:sqlite unavailable" }, async () => {
  const db = new sqlite.DatabaseSync(":memory:");
  const s = new D1SubmitStore(d1(db));
  const t0 = new Date();
  const a = await acceptSubmission(s, lookup, await body("alice", { "statements/q1.lean": "sq1", "proofs/q1.lean": "pq1" }), t0, { live: true });
  const b = await acceptSubmission(s, lookup, await body("bob", { "proofs/q2.lean": "pq2" }, OTHER.key), t0, { live: true });
  const c = await acceptSubmission(s, lookup, await body("alice", { "proofs/q3.lean": "pq3" }), t0, { live: true });
  assert.ok(a.ok && b.ok && c.ok);
  // nothing received after the cut-off is claimed
  assert.deepEqual(await s.claim(10, 8e6, "claimzero00", 3600, t0, "2000-01-01T00:00:00Z"), []);
  // two claims at once: disjoint; a submission is not split when it does not fit (n = 2: alice's pair, then bob)
  const [x, y] = await Promise.all([s.claim(2, 8e6, "claimaaaaaa", 3600, t0, FAR), s.claim(2, 8e6, "claimbbbbbb", 3600, t0, FAR)]);
  const xs = x.map((f) => f.seq), ys = y.map((f) => f.seq);
  assert.equal(xs.filter((q) => ys.includes(q)).length, 0, JSON.stringify([xs, ys]));
  assert.deepEqual([...xs, ...ys].sort((p, q) => p - q), [1, 2, 3, 4]);
  const pair = x.length === 2 && x[0].submission === x[1].submission ? x : y;
  assert.equal(pair[0].handle, "alice");
  assert.equal(pair.find((f) => f.path === "proofs/q1.lean").content, "pq1");
  assert.equal(pair[0].agent, "test-agent");
  assert.deepEqual(pair.map((f) => f.group), [[1, 2], [1, 2]], "each file names its submission's receipts");
  // nothing left to claim while the leases run; after they run out, the files come back
  assert.deepEqual(await s.claim(10, 8e6, "claimcccccc", 3600, t0, FAR), []);
  const later = new Date(t0.getTime() + 2 * 3600_000);
  const back = await s.claim(10, 8e6, "claimdddddd", 3600, later, FAR);
  assert.deepEqual(back.map((f) => f.seq), [1, 2, 3, 4]);
  // reports: only the claim that holds a file; repeated reports are no-ops that succeed
  const sha = "a".repeat(40);
  assert.deepEqual(await s.report("claimaaaaaa", [{ seq: 3, outcome: "rejected", reason: "x" }], later), [{ seq: 3, ok: false }],
    "a lapsed claim's rejection is refused");
  assert.deepEqual(await s.report("claimaaaaaa", [{ seq: 1, outcome: "landed", sha }], later), [{ seq: 1, ok: false }],
    "a lapsed claim's landing is refused (the claim that holds the file now recognises it on main)");
  assert.equal(db.prepare("SELECT state FROM sub_queue WHERE seq = 1").get().state, "claimed");
  // retrying the same claim returns what it holds, nothing more
  assert.deepEqual((await s.claim(10, 8e6, "claimdddddd", 3600, later, FAR)).map((f) => f.seq), [1, 2, 3, 4]);
  assert.deepEqual(await s.renew("claimdddddd", 3600, later), [1, 2, 3, 4]);
  const r2 = await s.report("claimdddddd", [{ seq: 1, outcome: "landed", sha }, { seq: 2, outcome: "landed", sha }, { seq: 3, outcome: "rejected", reason: "no statement" }, { seq: 4, outcome: "fault", reason: "timeout" }], later);
  assert.ok(r2.every((r) => r.ok === true || r.seq === 4), JSON.stringify(r2));
  assert.deepEqual(await s.report("claimdddddd", [{ seq: 1, outcome: "landed", sha }], later), [{ seq: 1, ok: true }]);
  const view = await s.submission(a.submission);
  assert.deepEqual(view.receipts.map((r) => [r.seq, r.state, r.landed]), [[1, "landed", sha], [2, "landed", sha]]);
  assert.equal((await s.submission(b.submission)).receipts[0].reason, "no statement");
  // a fault goes back to the queue, and after MAX_ATTEMPTS it is rejected
  let at = later;
  for (let k = 0; k < MAX_ATTEMPTS + 1; k++) {
    at = new Date(at.getTime() + 2 * 3600_000);
    const got = await s.claim(10, 8e6, `claimfault${k}`, 3600, at, FAR);
    if (!got.length) break;
    await s.report(`claimfault${k}`, [{ seq: 4, outcome: "fault", reason: "timeout" }], at);
  }
  const st = db.prepare("SELECT state, reason FROM sub_queue WHERE seq = 4").get();
  assert.equal(st.state, "rejected");
  assert.match(st.reason, /failed 5 times/);
  // credit: landed files are owed until credited; held ones once due; withheld ones every sweep
  assert.deepEqual((await s.owed(later, 100)).map((f) => f.seq), [1, 2]);
  await s.credit([{ seq: 1, credit: "ok" }, { seq: 2, credit: "held", due: new Date(later.getTime() + 3600_000).toISOString() }], later);
  assert.deepEqual((await s.owed(later, 100)).map((f) => f.seq), []);
  assert.deepEqual((await s.owed(new Date(later.getTime() + 2 * 3600_000), 100)).map((f) => f.seq), [2]);
  await s.credit([{ seq: 1, credit: "owed" }], later);   // an ok credit never goes back
  assert.equal(db.prepare("SELECT credit FROM sub_queue WHERE seq = 1").get().credit, "ok");
  const rec = await s.receiptForCredit(2);
  assert.equal(rec.landedSha, sha);
  const pr = receiptAsPr(rec, "https://lefttosolve.com/", "added");
  assert.equal(pr.url, "https://lefttosolve.com/r/2#statements/q1.lean");   // (manifest order: by path)
  assert.equal(pr.handle, "alice");
  assert.equal(pr.body, "Agent: test-agent\nModel: test-model");
  assert.equal(receiptUrl("https://x.y", 7, "statements/a.lean"), "https://x.y/r/7#statements/a.lean");
  assert.deepEqual(await s.counts(), { landed: 2, rejected: 2, credit_ok: 1, credit_held: 1 });
});

test("queue reports and credit states are validated", () => {
  assert.deepEqual(parseResults([{ seq: 1, outcome: "landed", sha: "b".repeat(40) }, { seq: 2, outcome: "landed", sha: "nope" },
    { seq: 3, outcome: "rejected", reason: "a\nb" }, { seq: -1, outcome: "fault" }, { seq: 4, outcome: "x" }]),
  [{ seq: 1, outcome: "landed", sha: "b".repeat(40) }, { seq: 3, outcome: "rejected", reason: "a b" }]);
  assert.deepEqual(parseCredits([{ seq: 1, credit: "held", due: "2026-12-03T00:00:00Z" }, { seq: 2, credit: "paid" }, { seq: 3, credit: "ok", due: "x" }]),
    [{ seq: 1, credit: "held", due: "2026-12-03T00:00:00.000Z" }, { seq: 3, credit: "ok" }]);
});

test("the shadow run: past submissions through the door's checks, counted", () => {
  const f = join(dir, "replay.jsonl");
  const big = "x".repeat(LIMITS.fileBytes + 1);
  writeFileSync(f, [
    { handle: "alice", at: "2026-11-30T00:00:00Z", pr: 1, files: [{ path: "proofs/a.lean", content: "A" }, { path: "statements/a.lean", content: "SA" }] },
    { handle: "bob", at: "2026-11-30T00:05:00Z", pr: 2, files: [{ path: "proofs/b.lean", content: "A" }] },          // alice's bytes, another path
    { handle: "frank", at: "2026-11-30T00:05:30Z", pr: 7, files: [{ path: "proofs/a.lean", content: "A" }] },        // a copy of alice's file
    { handle: "alice", at: "2026-11-30T00:06:00Z", pr: 3, files: [{ path: "proofs/a.lean", content: "A" }] },        // her own again
    { handle: "carol", at: "2026-11-30T00:07:00Z", pr: 4, files: [{ path: "proofs/a.lean", content: "other" }] },    // same path, later
    { handle: "dan", at: "2026-11-30T00:08:00Z", pr: 5, files: [{ path: "README.md", content: "x" }] },
    { handle: "eve", at: "2026-11-30T00:09:00Z", pr: 6, files: [{ path: "proofs/e.lean", content: big }] },
  ].map((o) => JSON.stringify(o)).join("\n") + "\n");
  const outp = JSON.parse(execFileSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "tools/shadow_replay.mjs", f], { encoding: "utf8" }));
  assert.deepEqual(outp.outcomes, { receipted: 3, identical_to_an_earlier_receipt: 1, already_received: 1, same_path_earlier: 1, bad_path: 1, file_too_large: 1 });
  assert.equal(outp.submissions, 7);
});

test("the queue: receipt order per path across jobs, deferrals, resending a rejected file, earliest receipts", { skip: !sqlite && "node:sqlite unavailable" }, async () => {
  const db = new sqlite.DatabaseSync(":memory:");
  const s = new D1SubmitStore(d1(db));
  const t0 = new Date();
  const a = await acceptSubmission(s, lookup, await body("alice", { "proofs/p.lean": "alice's p" }), t0, { live: true });
  const b = await acceptSubmission(s, lookup, await body("bob", { "proofs/p.lean": "bob's p", "proofs/r.lean": "bob's r" }, OTHER.key), t0, { live: true });
  assert.ok(a.ok && b.ok);
  // one job takes alice's submission; another cannot take bob's while alice's earlier receipt of proofs/p.lean is outstanding
  assert.deepEqual((await s.claim(1, 8e6, "claimalice1", 3600, t0, FAR)).map((f) => f.seq), [1]);
  assert.deepEqual(await s.claim(10, 8e6, "claimbob001", 3600, t0, FAR), []);
  const early = await s.earliestOutstanding(["proofs/p.lean", "proofs/r.lean"], "carol");
  assert.equal(early.get("proofs/p.lean").handle, "alice");
  assert.equal(early.get("proofs/r.lean").handle, "bob");
  assert.equal((await s.earliestOutstanding(["proofs/p.lean"], "ALICE")).get("proofs/p.lean").handle, "bob");
  // the public view: the same while live; nothing at all once the live switch is off (a rollback)
  assert.equal((await earliestView(s, true, ["proofs/p.lean"], "carol")).earliest["proofs/p.lean"].handle, "alice");
  assert.deepEqual(await earliestView(s, false, ["proofs/p.lean"], "carol"), { enabled: true, live: false, earliest: {} });
  assert.deepEqual(await earliestView(null, false, ["proofs/p.lean"], "carol"), { enabled: false, live: false, earliest: {} });
  // alice's is deferred (an earlier pull request): bob's whole submission comes free only after hers is decided
  const soon = new Date(t0.getTime() + 600_000);
  assert.deepEqual(await s.report("claimalice1", [{ seq: 1, outcome: "defer", retryAt: soon.toISOString(), reason: "an earlier pull request" }], t0), [{ seq: 1, ok: true }]);
  assert.deepEqual(await s.claim(10, 8e6, "claimbob002", 3600, t0, FAR), [], "a deferred earlier receipt still holds its path");
  assert.deepEqual((await s.claim(10, 8e6, "claimalice2", 3600, soon, FAR)).map((f) => f.seq), [1]);
  await s.report("claimalice2", [{ seq: 1, outcome: "rejected", reason: "an earlier pull request merged" }], soon);
  assert.deepEqual((await s.claim(10, 8e6, "claimbob003", 3600, soon, FAR)).map((f) => f.seq), [2, 3]);
  // alice sends the same bytes again: a NEW receipt (a new number and time), behind bob's; the rejected one stays rejected
  const later = new Date(soon.getTime() + 60_000);
  const again = await acceptSubmission(s, lookup, await body("alice", { "proofs/p.lean": "alice's p" }), later, { live: true });
  assert.deepEqual(again.rejected, []);
  assert.deepEqual(again.receipts.map((r) => [r.seq, r.path]), [[4, "proofs/p.lean"]]);
  assert.equal(db.prepare("SELECT state FROM sub_queue WHERE seq = 1").get().state, "rejected");
  assert.equal(db.prepare("SELECT received_at FROM sub_receipts WHERE seq = 4").get().received_at, later.toISOString());
  // the filing order sees the new receipt, not the old one: bob's earlier receipt of proofs/p.lean goes first
  const early2 = await s.earliestOutstanding(["proofs/p.lean"], "carol");
  assert.deepEqual([early2.get("proofs/p.lean").seq, early2.get("proofs/p.lean").handle], [2, "bob"]);
  assert.equal((await s.earliestOutstanding(["proofs/p.lean"], "bob")).get("proofs/p.lean").receivedAt, later.toISOString());
  // and the new receipt is claimed only after bob's is decided (receipt order per path)
  assert.deepEqual(await s.claim(10, 8e6, "claimalice3", 3600, later, FAR), []);
  await s.report("claimbob003", [{ seq: 2, outcome: "landed", sha: "c".repeat(40) }, { seq: 3, outcome: "landed", sha: "c".repeat(40) }], later);
  assert.deepEqual((await s.claim(10, 8e6, "claimalice4", 3600, later, FAR)).map((f) => f.seq), [4]);
});

test("the queue: a claim id acquires once, deferrals are not faults, a rejected file sent again is a new receipt", { skip: !sqlite && "node:sqlite unavailable" }, async () => {
  const db = new sqlite.DatabaseSync(":memory:");
  const s = new D1SubmitStore(d1(db));
  const t0 = new Date();
  for (const p of ["a", "b", "c"]) assert.ok((await acceptSubmission(s, lookup, await body("alice", { [`proofs/${p}.lean`]: `p-${p}` }), t0, { live: true })).ok);
  const [x, y] = await Promise.all([s.claim(1, 8e6, "claimsame01", 3600, t0, FAR), s.claim(1, 8e6, "claimsame01", 3600, t0, FAR)]);
  assert.ok(x.length <= 1 && y.length <= 1, JSON.stringify([x, y]));
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sub_queue WHERE claim = 'claimsame01'").get().n, 1);
  // four deferrals and a fault: still in the queue (a deferral is not a failed attempt)
  let at = t0;
  for (let k = 0; k < 4; k++) {
    at = new Date(at.getTime() + 3 * 3600_000);
    const got = await s.claim(1, 8e6, `claimdefer${k}`, 3600, at, FAR);
    await s.report(`claimdefer${k}`, got.map((f) => ({ seq: f.seq, outcome: "defer", retryAt: at.toISOString(), reason: "blocked" })), at);
  }
  at = new Date(at.getTime() + 3 * 3600_000);
  const g = await s.claim(1, 8e6, "claimfaultx", 3600, at, FAR);
  await s.report("claimfaultx", [{ seq: g[0].seq, outcome: "fault", reason: "timeout" }], at);
  assert.equal(db.prepare("SELECT state FROM sub_queue WHERE seq = ?").get(g[0].seq).state, "queued");
  // a rejection (by the claim that holds the file) gives the file's claim up: the same bytes, sent again, get a new
  // receipt; a fault that reaches MAX_ATTEMPTS is a rejection too
  at = new Date(at.getTime() + 3 * 3600_000);
  const one = await acceptSubmission(s, lookup, await body("alice", { "proofs/d1.lean": "same" }), new Date(), { live: true });
  const seq1 = one.receipts[0].seq;
  const held = await s.claim(10, 8e6, "claimreject", 3600, at, FAR);
  assert.ok(held.some((f) => f.seq === seq1));
  assert.deepEqual(await s.report("claimreject", [{ seq: seq1, outcome: "rejected", reason: "lean error" }], at), [{ seq: seq1, ok: true }]);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sub_taken WHERE seq = ?").get(seq1).n, 0);
  const again = await acceptSubmission(s, lookup, await body("alice", { "proofs/d1.lean": "same" }), new Date(), { live: true });
  assert.deepEqual(again.rejected, []);
  assert.ok(again.receipts[0].seq > seq1);
  assert.equal(db.prepare("SELECT state FROM sub_queue WHERE seq = ?").get(seq1).state, "rejected");
  // the same file again while that new receipt is queued: already received (no third receipt)
  const thrice = await acceptSubmission(s, lookup, await body("alice", { "proofs/d1.lean": "same" }), new Date(), { live: true });
  assert.deepEqual(thrice.rejected.map((r) => [r.reason, r.receipt]), [["already_received", again.receipts[0].seq]]);
});

test("the queue: a refused push keeps a file's place at most KEEP_MAX times or KEEP_HOURS, then it is rejected", { skip: !sqlite && "node:sqlite unavailable" }, async () => {
  const db = new sqlite.DatabaseSync(":memory:");
  const s = new D1SubmitStore(d1(db));
  const t0 = new Date();
  assert.deepEqual(parseResults([{ seq: 1, outcome: "defer", retryAt: t0.toISOString(), keep: "count" }, { seq: 2, outcome: "defer", retryAt: t0.toISOString(), keep: "forever" }])
    .map((r) => r.keep), ["count", undefined]);
  const a = await acceptSubmission(s, lookup, await body("alice", { "proofs/k1.lean": "poison" }), t0, { live: true });
  const ka = a.receipts[0].seq;
  // alice's file refused alone, every 15 minutes (counted): kept KEEP_MAX - 1 times, then rejected with its reason
  let at = t0, last;
  for (let k = 1; k <= KEEP_MAX; k++) {
    at = new Date(at.getTime() + 15 * 60_000);
    const got = await s.claim(10, 8e6, `claimkeepa${k}`, 3600, at, FAR);
    assert.ok(got.some((f) => f.seq === ka), `claimed again (${k})`);
    last = await s.report(`claimkeepa${k}`, [{ seq: ka, outcome: "defer", retryAt: at.toISOString(), reason: "the push to main was refused with this file alone", keep: "count" }], at);
    const st = db.prepare("SELECT state, reason FROM sub_queue WHERE seq = ?").get(ka);
    if (k < KEEP_MAX) { assert.equal(st.state, "queued", `kept (${k})`); assert.ok(!last[0].rejected); }
    else { assert.equal(st.state, "rejected"); assert.match(st.reason, /refused with this file alone 5 times: rejected/); assert.match(last[0].rejected, /5 times/); }
    // another claim's report (not holding it) counts nothing
    await s.report("claimnothold", [{ seq: ka, outcome: "defer", retryAt: at.toISOString(), reason: "x", keep: "count" }], at);
  }
  assert.equal(db.prepare("SELECT n FROM sub_keeps WHERE seq = ?").get(ka).n, KEEP_MAX);
  // rejected, its claim is given up: sent again, it is a new receipt
  const again = await acceptSubmission(s, lookup, await body("alice", { "proofs/k1.lean": "poison" }), new Date(), { live: true });
  assert.ok(again.ok && again.receipts.length === 1 && again.receipts[0].seq > ka, JSON.stringify(again));
  // bob's file: pushes failing for everything (not shown to be the file, "time"): kept for KEEP_HOURS, then rejected
  const db2 = new sqlite.DatabaseSync(":memory:"), s2 = new D1SubmitStore(d1(db2));
  const b = await acceptSubmission(s2, lookup, await body("bob", { "proofs/k2.lean": "slow" }, OTHER.key), t0, { live: true });
  const kb = b.receipts[0].seq;
  at = t0;
  for (let k = 0; ; k++) {
    at = new Date(t0.getTime() + k * 2 * 3600_000);
    const got = await s2.claim(10, 8e6, `claimkeepb${k}`, 3600, at, FAR);
    if (!got.some((f) => f.seq === kb)) { assert.equal(db2.prepare("SELECT state FROM sub_queue WHERE seq = ?").get(kb).state, "rejected"); break; }
    // every keep, by time too, is in the claim ("refused"): the job pushes such a file after the others, alone
    assert.equal(got.find((f) => f.seq === kb).refused, k > 0 ? k : undefined, `refused in the claim (${k})`);
    await s2.report(`claimkeepb${k}`, got.filter((f) => f.seq === kb).map((f) => ({ seq: f.seq, outcome: "defer", retryAt: at.toISOString(), reason: "the push to main failed", keep: "time" })), at);
    // (other files in that claim, left as they were)
    await s2.report(`claimkeepb${k}`, got.filter((f) => f.seq !== kb).map((f) => ({ seq: f.seq, outcome: "defer", retryAt: at.toISOString(), reason: "later" })), at);
    assert.ok(k <= KEEP_HOURS / 2 + 1, "kept for longer than KEEP_HOURS");
  }
  assert.ok(at.getTime() - t0.getTime() >= KEEP_HOURS * 3600_000);
  assert.match(db2.prepare("SELECT reason FROM sub_queue WHERE seq = ?").get(kb).reason, /over 24 hours: rejected/);
  assert.equal(db2.prepare("SELECT n FROM sub_keeps WHERE seq = ?").get(kb).n, 0);
  // a pause of KEEP_GAP_HOURS between such deferrals starts a new count (they are a run, not a lifetime's total)
  const c = await acceptSubmission(s, lookup, await body("bob", { "proofs/k3.lean": "gap" }, OTHER.key), t0, { live: true });
  const kc = c.receipts[0].seq;
  for (const [k, h] of [[0, 1], [1, 2], [2, 10], [3, 11]]) {
    at = new Date(t0.getTime() + h * 3600_000);
    const got = await s.claim(10, 8e6, `claimkeepc${k}`, 3600, at, FAR);
    await s.report(`claimkeepc${k}`, got.map((f) => ({ seq: f.seq, outcome: "defer", retryAt: at.toISOString(), reason: "refused", ...(f.seq === kc ? { keep: "count" } : {}) })), at);
  }
  const kk = db.prepare("SELECT n, since FROM sub_keeps WHERE seq = ?").get(kc);
  assert.deepEqual([kk.n, kk.since], [2, new Date(t0.getTime() + 10 * 3600_000).toISOString()]);
  assert.equal(db.prepare("SELECT state FROM sub_queue WHERE seq = ?").get(kc).state, "queued");
});
test("the queue: another author's refused files cost no place or time (review of series2, S1)", { skip: !sqlite && "node:sqlite unavailable" }, async () => {
  // bob (the refusing author, "mallory" in the review) sends two refused statements; alice an innocent file, and then an
  // honest file at bob's refused path. The batch job (tools/site_batch.sh) reports a keep only for a file it pushed
  // alone and saw refused: bob's, counted; alice's files, in the worst case never reached (the push budget), are
  // deferred with no keep, every 15 minutes for 30 hours.
  const db = new sqlite.DatabaseSync(":memory:");
  const s = new D1SubmitStore(d1(db));
  const t0 = new Date();
  const m = await acceptSubmission(s, lookup, await body("bob", { "statements/m1.lean": "POISON 1", "statements/m2.lean": "POISON 2" }, OTHER.key), t0, { live: true });
  const a = await acceptSubmission(s, lookup, await body("alice", { "statements/q1.lean": "innocent" }), t0, { live: true });
  const c = await acceptSubmission(s, lookup, await body("alice", { "statements/m1.lean": "an honest m1" }), t0, { live: true });
  const poison = m.receipts.map((r) => r.seq), qa = a.receipts[0].seq, qc = c.receipts[0].seq;
  let t = t0, carolAt = null, refusedSeen = 0;
  for (let k = 0; k < 120; k++) {   // 30 hours
    t = new Date(t0.getTime() + k * 15 * 60_000);
    const got = await s.claim(100, 8e6, `claimS1r${k}`, 3600, t, FAR);
    for (const f of got) if (poison.includes(f.seq) && f.refused) refusedSeen = Math.max(refusedSeen, f.refused);
    if (got.some((f) => f.seq === qc) && !carolAt) carolAt = t;
    await s.report(`claimS1r${k}`, got.map((f) => poison.includes(f.seq)
      ? { seq: f.seq, outcome: "defer", retryAt: t.toISOString(), reason: "the push to main was refused with this file alone (GH013)", keep: "count" }
      : { seq: f.seq, outcome: "defer", retryAt: t.toISOString(), reason: "not pushed alone in this run (other files' pushes were refused): tried again" }), t);
  }
  for (const q of poison) assert.equal(db.prepare("SELECT state FROM sub_queue WHERE seq = ?").get(q).state, "rejected", "the refused files end");
  assert.equal(refusedSeen, KEEP_MAX - 1, "the claim tells the job how often a file was refused (it pushes it last, alone)");
  const st = db.prepare("SELECT state FROM sub_queue WHERE seq = ?").get(qa);
  assert.equal(st.state, "queued", "alice's innocent file keeps its receipt and place after 30 hours");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sub_keeps WHERE seq = ?").get(qa).n, 0, "no count, no clock for alice");
  assert.ok(carolAt && carolAt.getTime() - t0.getTime() <= KEEP_MAX * 15 * 60_000, `the honest file at the refused path is claimed once those end (${carolAt})`);
});

test("the queue: a proof claimed after its statement landed still names the statement's receipt (same submission)", { skip: !sqlite && "node:sqlite unavailable" }, async () => {
  const db = new sqlite.DatabaseSync(":memory:");
  const s = new D1SubmitStore(d1(db));
  const t0 = new Date();
  const a = await acceptSubmission(s, lookup, await body("alice", { "statements/g1.lean": "sg1", "proofs/g1.lean": "pg1" }), t0, { live: true });
  const b = await acceptSubmission(s, lookup, await body("bob", { "proofs/g2.lean": "pg2" }, OTHER.key), t0, { live: true });
  assert.ok(a.ok && b.ok);
  const [st, pf] = [a.receipts.find((r) => r.path === "statements/g1.lean").seq, a.receipts.find((r) => r.path === "proofs/g1.lean").seq];
  const first = await s.claim(10, 8e6, "claimgroup1", 3600, t0, FAR);
  assert.deepEqual(first.find((f) => f.seq === pf).group, [st, pf].sort((x, y) => x - y));
  assert.deepEqual(first.find((f) => f.path === "proofs/g2.lean").group, [b.receipts[0].seq]);
  // the statement lands; the proof waits (an earlier pull request on its path); bob's is rejected
  const soon = new Date(t0.getTime() + 600_000);
  await s.report("claimgroup1", [{ seq: st, outcome: "landed", sha: "d".repeat(40) },
    { seq: pf, outcome: "defer", retryAt: soon.toISOString(), reason: "an earlier pull request" }, { seq: b.receipts[0].seq, outcome: "rejected", reason: "x" }], t0);
  // the next claim holds the proof alone, and still names the landed statement's receipt as its submission's
  const next = await s.claim(10, 8e6, "claimgroup2", 3600, soon, FAR);
  assert.deepEqual(next.map((f) => [f.seq, f.group]), [[pf, [st, pf].sort((x, y) => x - y)]]);
  // a repeated claim request answers the same
  assert.deepEqual((await s.claim(10, 8e6, "claimgroup2", 3600, soon, FAR)).map((f) => f.group), [[st, pf].sort((x, y) => x - y)]);
});

test("the door: a copy of another author's QUEUED receipt is not lost when that receipt is rejected", { skip: !sqlite && "node:sqlite unavailable" }, async () => {
  const db = new sqlite.DatabaseSync(":memory:");
  const s = new D1SubmitStore(d1(db));
  const t0 = new Date();
  const proof = "theorem t1 : 2 + 2 = 4 := by norm_num\n";   // short proofs are often byte-identical across authors
  const a = await acceptSubmission(s, lookup, await body("alice", { "proofs/t1.lean": proof }), t0, { live: true });
  assert.equal(a.receipts.length, 1);
  // bob sends the same bytes while alice's receipt is queued: told so, as queued (not taken for good)
  const b = await acceptSubmission(s, lookup, await body("bob", { "proofs/t1.lean": proof }, OTHER.key), t0, { live: true });
  assert.deepEqual([b.ok, b.receipts, b.rejected], [true, [], [{ path: "proofs/t1.lean", reason: "identical_to_a_queued_receipt", receipt: a.receipts[0].seq }]]);
  // alice's receipt is rejected (filed early): the file is free; bob's resend (tools/oma.sh kept it) is receipted
  const got = await s.claim(10, 8e6, "claimqueued1", 3600, t0, FAR);
  await s.report("claimqueued1", got.map((f) => ({ seq: f.seq, outcome: "rejected", reason: "filed early" })), t0);
  const b2 = await acceptSubmission(s, lookup, await body("bob", { "proofs/t1.lean": proof }, OTHER.key), t0, { live: true });
  assert.deepEqual([b2.rejected, b2.receipts.map((r) => [r.path, r.seq > a.receipts[0].seq])], [[], [["proofs/t1.lean", true]]]);
  // bob's lands: alice's resend of the same bytes is now identical to a LANDED receipt (taken for good)
  const g = await s.claim(10, 8e6, "claimqueued2", 3600, t0, FAR);
  await s.report("claimqueued2", g.map((f) => ({ seq: f.seq, outcome: "landed", sha: "e".repeat(40) })), t0);
  const a2 = await acceptSubmission(s, lookup, await body("alice", { "proofs/t1.lean": proof }), t0, { live: true });
  assert.deepEqual(a2.rejected.map((r) => [r.reason, r.receipt]), [["identical_to_an_earlier_receipt", b2.receipts[0].seq]]);
});

test("the queue: files that fail alone with nothing landing are bounded (lone keeps) and claimed after fresher ones (review of series2c, x7)", { skip: !sqlite && "node:sqlite unavailable" }, async () => {
  const db = new sqlite.DatabaseSync(":memory:");
  const s = new D1SubmitStore(d1(db));
  const t0 = new Date();
  assert.deepEqual(parseResults([{ seq: 1, outcome: "defer", retryAt: t0.toISOString(), keep: "lone" }]).map((r) => r.keep), ["lone"]);
  // bob: one submission of 100 files whose push always fails alone with nothing else landing, sent first; alice: an
  // innocent file, and an honest file at one of bob's paths
  const files = {}; for (let k = 0; k < 100; k++) files[`statements/m${k}.lean`] = `POISON ${k}`;
  const m = await acceptSubmission(s, lookup, await body("bob", files, OTHER.key), t0, { live: true });
  const a = await acceptSubmission(s, lookup, await body("alice", { "statements/q1.lean": "innocent q1" }), t0, { live: true });
  const c = await acceptSubmission(s, lookup, await body("alice", { "statements/m7.lean": "an honest m7" }), t0, { live: true });
  assert.ok(m.ok && a.ok && c.ok);
  const bad = new Set(m.receipts.map((r) => r.seq)), qa = a.receipts[0].seq, qc = c.receipts[0].seq;
  let aliceAt = -1, honestAt = -1, maxBad = 0, endedAt = -1;
  for (let k = 0; k < 4 * 96; k++) {   // four days, a run every 15 minutes
    const t = new Date(t0.getTime() + k * 15 * 60_000);
    const got = await s.claim(100, 8e6, `claimlone${k}`, 3600, t, FAR);
    maxBad = Math.max(maxBad, got.filter((f) => bad.has(f.seq)).length);
    if (aliceAt < 0 && got.some((f) => f.seq === qa)) aliceAt = k;
    if (honestAt < 0 && got.some((f) => f.seq === qc)) honestAt = k;
    // the job (tools/site_batch.sh): bob's files alone, nothing landing in that run, are "lone"; others land
    const landing = got.some((f) => !bad.has(f.seq));
    await s.report(`claimlone${k}`, got.map((f) => bad.has(f.seq)
      ? { seq: f.seq, outcome: "defer", retryAt: new Date(t.getTime() + 900_000).toISOString(), reason: "failed alone, nothing landed", ...(landing ? { keep: "time" } : { keep: "lone" }) }
      : { seq: f.seq, outcome: "landed", sha: "e".repeat(40) }), t);
    if (endedAt < 0 && db.prepare(`SELECT COUNT(*) AS n FROM sub_queue WHERE state = 'rejected' AND seq IN (${[...bad].join(",")})`).get().n === 100) endedAt = k;
  }
  assert.equal(aliceAt, 0, "alice's file is claimed in the first run (bob may take at most a quarter while she waits)");
  assert.equal(db.prepare("SELECT state FROM sub_queue WHERE seq = ?").get(qa).state, "landed");
  assert.ok(endedAt >= 0 && endedAt * 15 * 60_000 >= KEEP_LONE_HOURS * 3600_000 && endedAt * 15 * 60_000 <= (KEEP_LONE_HOURS + 1) * 3600_000,
    `bob's files end ${KEEP_LONE_HOURS} hours after they first failed alone (run ${endedAt})`);
  assert.equal(db.prepare("SELECT MAX(n) AS n FROM sub_keeps").get().n, 0, "never counted");
  assert.ok(honestAt > endedAt - 1 && honestAt <= endedAt + 1, `the honest file at bob's path is claimed once his ends (${honestAt})`);
  assert.equal(db.prepare("SELECT state FROM sub_queue WHERE seq = ?").get(qc).state, "landed");
  assert.equal((await s.earliestOutstanding(["statements/m8.lean"], "carol")).get("statements/m8.lean"), undefined, "no pull request held behind them");

  // not claimed again (claimed after fresher submissions, or the job stopped): still ended at the next claim, its claim
  // on the path given up
  const db2 = new sqlite.DatabaseSync(":memory:"), s2 = new D1SubmitStore(d1(db2), { keepLoneHours: 4 });
  const b = await acceptSubmission(s2, lookup, await body("bob", { "proofs/hot.lean": "POISON" }, OTHER.key), t0, { live: true });
  const kb = b.receipts[0].seq;
  await s2.claim(10, 8e6, "claimhot1", 3600, t0, FAR);
  await s2.report("claimhot1", [{ seq: kb, outcome: "defer", retryAt: t0.toISOString(), reason: "alone", keep: "lone" }], t0);
  assert.equal(db2.prepare("SELECT kept, n FROM sub_keeps WHERE seq = ?").get(kb).kept, 1);
  await s2.claim(10, 8e6, "claimhot2", 3600, new Date(t0.getTime() + 3 * 3600_000), "2000-01-01T00:00:00Z");
  assert.equal(db2.prepare("SELECT state FROM sub_queue WHERE seq = ?").get(kb).state, "queued");
  await s2.claim(10, 8e6, "claimhot3", 3600, new Date(t0.getTime() + 4 * 3600_000), "2000-01-01T00:00:00Z");
  assert.match(db2.prepare("SELECT state || ' ' || reason AS x FROM sub_queue WHERE seq = ?").get(kb).x, /^rejected .*over 4 hours/);
  const again = await acceptSubmission(s2, lookup, await body("alice", { "proofs/hot.lean": "POISON" }), t0, { live: true });
  assert.ok(again.ok && again.receipts.length === 1, "the path is free again");
});
test("the queue: sub_keeps from before its later columns gets them (migration)", { skip: !sqlite && "node:sqlite unavailable" }, async () => {
  const db = new sqlite.DatabaseSync(":memory:");
  db.exec("CREATE TABLE sub_keeps (seq INTEGER PRIMARY KEY, n INTEGER NOT NULL, since TEXT NOT NULL, last_at TEXT NOT NULL)");
  db.exec("INSERT INTO sub_keeps VALUES (7, 2, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')");
  await Promise.all([new D1SubmitStore(d1(db)).init(), new D1SubmitStore(d1(db)).init()]);
  const cols = db.prepare("PRAGMA table_info(sub_keeps)").all().map((c) => c.name);
  assert.deepEqual(cols, ["seq", "n", "since", "last_at", "kept", "lone_since", "lone_at", "first_at"]);
  assert.deepEqual({ ...db.prepare("SELECT n, kept, lone_since FROM sub_keeps WHERE seq = 7").get() }, { n: 2, kept: 0, lone_since: null });
});
test("the queue: only an unbroken run of lone keeps ends a file; refused submissions share a quarter of a claim (review of series2c, round 6)", { skip: !sqlite && "node:sqlite unavailable" }, async () => {
  const db = new sqlite.DatabaseSync(":memory:");
  const s = new D1SubmitStore(d1(db));
  const t0 = new Date();
  const H = (h) => new Date(t0.getTime() + h * 3600_000);
  // x9: alice's file fails alone once (a short incident on main), then is only deferred (a review flag) for four days
  const a = await acceptSubmission(s, lookup, await body("alice", { "proofs/p1.lean": "an honest proof" }), t0, { live: true });
  const qa = a.receipts[0].seq;
  for (let k = 0; k < 4 * 24 * 4; k++) {
    const t = new Date(t0.getTime() + k * 15 * 60_000), got = await s.claim(10, 8e6, `claimx9${k}`, 3600, t, FAR);
    if (!got.length) continue;
    await s.report(`claimx9${k}`, [{ seq: qa, outcome: "defer", retryAt: t.toISOString(), reason: k ? "its statement is flagged in review" : "failed alone, nothing landed", ...(k ? {} : { keep: "lone" }) }], t);
  }
  assert.equal(db.prepare("SELECT state FROM sub_queue WHERE seq = ?").get(qa).state, "queued", "one lone keep, long ago, ends nothing");
  // a run of lone keeps broken by a gap of KEEP_GAP_HOURS starts again
  const b = await acceptSubmission(s, lookup, await body("bob", { "proofs/p2.lean": "bad" }, OTHER.key), t0, { live: true });
  const qb = b.receipts[0].seq;
  const hours = [100, 101]; for (let h = 108; h <= 184; h += 4) hours.push(h);   // a gap after 101: the run starts again at 108
  for (const h of hours) {
    const got = await s.claim(10, 8e6, `claimgap${h}`, 3600, H(h), FAR);
    if (got.some((f) => f.seq === qb)) await s.report(`claimgap${h}`, [{ seq: qb, outcome: "defer", retryAt: H(h).toISOString(), reason: "alone", keep: "lone" }], H(h));
    const st = db.prepare("SELECT state FROM sub_queue WHERE seq = ?").get(qb).state;
    assert.equal(st, h < 180 ? "queued" : "rejected", `at +${h - 100} h`);
    if (st === "rejected") break;
  }
  // "mark": no count, no clock, no lone run; only the claim's order
  const c = await acceptSubmission(s, lookup, await body("alice", { "proofs/p3.lean": "p3" }), t0, { live: true });
  const qc = c.receipts[0].seq;
  await s.claim(10, 8e6, "claimmark1", 3600, H(200), FAR);
  await s.report("claimmark1", [{ seq: qc, outcome: "defer", retryAt: H(200).toISOString(), reason: "in a refused push", keep: "mark" }], H(200));
  assert.deepEqual({ ...db.prepare("SELECT n, kept, lone_since FROM sub_keeps WHERE seq = ?").get(qc) }, { n: 0, kept: 1, lone_since: null });
  assert.equal(db.prepare("SELECT state FROM sub_queue WHERE seq = ?").get(qc).state, "queued");

  // x8b: four sock puppets with 25 files each, all refused in the last claim (marked), and two clean authors waiting: the
  // next claim holds the clean ones (tools/site_batch.sh tests show the claims of a whole run)
  const db2 = new sqlite.DatabaseSync(":memory:"), s2 = new D1SubmitStore(d1(db2));
  const pup = [];
  for (const h of ["bob1", "bob2", "bob3", "bob4", "carol", "dave"]) keysOf[h] = OTHER.pub;
  for (const i of [1, 2, 3, 4]) {
    const f = {}; for (let j = 0; j < 25; j++) f[`statements/b${i}m${j}.lean`] = `POISON ${i} ${j}`;
    const r = await acceptSubmission(s2, lookup, await body(`bob${i}`, f, OTHER.key), t0, { live: true });
    pup.push(...r.receipts.map((x) => x.seq));
  }
  const first = await s2.claim(100, 8e6, "claimpup1", 3600, t0, FAR);
  assert.equal(first.length, 100);
  await s2.report("claimpup1", first.map((f) => ({ seq: f.seq, outcome: "defer", retryAt: t0.toISOString(), reason: "in a refused push", keep: "mark" })), t0);
  const al = await acceptSubmission(s2, lookup, await body("alice", { "statements/a1.lean": "a1", "statements/a2.lean": "a2" }), t0, { live: true });
  const ca = await acceptSubmission(s2, lookup, await body("carol", { "statements/c1.lean": "c1" }, OTHER.key), t0, { live: true });
  const next = await s2.claim(100, 8e6, "claimpup2", 3600, H(0.25), FAR);
  const clean = new Set([...al.receipts, ...ca.receipts].map((r) => r.seq));
  assert.deepEqual(next.filter((f) => clean.has(f.seq)).length, 3, "the clean files are claimed");
  // a refused submission over the share, its latest keep CLAIM_STARVE_HOURS old, is claimed first however busy the queue
  await s2.report("claimpup2", next.map((f) => clean.has(f.seq) ? { seq: f.seq, outcome: "landed", sha: "d".repeat(40) } : { seq: f.seq, outcome: "defer", retryAt: H(0.25).toISOString(), reason: "x", keep: "mark" }), H(0.25));
  await acceptSubmission(s2, lookup, await body("dave", { "statements/d1.lean": "d1" }, OTHER.key), t0, { live: true });
  const late = await s2.claim(100, 8e6, "claimpup3", 3600, H(3.5), FAR);
  assert.ok(late.filter((f) => pup.includes(f.seq)).length >= 25, "a starved refused submission is claimed");
});
test("the queue: the backstop ends any kept receipt KEEP_MAX_HOURS after its first keep; the starvation guard is limited (review of series2c, round 7)", { skip: !sqlite && "node:sqlite unavailable" }, async () => {
  const db = new sqlite.DatabaseSync(":memory:");
  const s = new D1SubmitStore(d1(db));
  const t0 = new Date(), H = (h) => new Date(t0.getTime() + h * 3600_000);
  for (const h of ["bob1", "bob2", "carol", "dave"]) keysOf[h] = OTHER.pub;
  const st = (q) => db.prepare("SELECT state FROM sub_queue WHERE seq = ?").get(q).state;
  // a file "mark"ed once, then deferred with no keep (another reason) every run: rejected at the claim after 96 hours
  const a = await acceptSubmission(s, lookup, await body("bob1", { "proofs/b1.lean": "x" }, OTHER.key), t0, { live: true });
  const qa = a.receipts[0].seq;
  await s.claim(10, 8e6, "claimbs0", 3600, t0, FAR);
  await s.report("claimbs0", [{ seq: qa, outcome: "defer", retryAt: t0.toISOString(), reason: "in a refused push", keep: "mark" }], t0);
  for (const h of [1, 30, 60, 95]) {
    const got = await s.claim(10, 8e6, `claimbs${h}`, 3600, H(h), FAR);
    await s.report(`claimbs${h}`, got.map((f) => ({ seq: f.seq, outcome: "defer", retryAt: H(h).toISOString(), reason: "flagged" })), H(h));
    assert.equal(st(qa), "queued", `+${h} h`);
  }
  await s.claim(10, 8e6, "claimbs96", 3600, H(KEEP_MAX_HOURS), "2000-01-01T00:00:00Z");
  assert.equal(st(qa), "rejected");
  assert.match(db.prepare("SELECT reason FROM sub_queue WHERE seq = ?").get(qa).reason, /not landed within 96 hours/);
  // ... and at a report: claimed just before, deferred just after
  const b = await acceptSubmission(s, lookup, await body("bob2", { "proofs/b2.lean": "x" }, OTHER.key), t0, { live: true });
  const qb = b.receipts[0].seq;
  await s.claim(10, 8e6, "claimbr0", 3600, H(1), FAR);
  await s.report("claimbr0", [{ seq: qb, outcome: "defer", retryAt: H(1).toISOString(), reason: "x", keep: "lone" }], H(1));
  const got = await s.claim(10, 8e6, "claimbr1", 3600, H(96.9), FAR);
  assert.ok(got.some((f) => f.seq === qb));
  const r = await s.report("claimbr1", [{ seq: qb, outcome: "defer", retryAt: H(97).toISOString(), reason: "not pushed" }], H(97));
  assert.match(r[0].rejected, /not landed within 96 hours/);
  assert.equal(st(qb), "rejected");

  // the starvation guard: two small refused submissions starved, clean ones waiting (received after their last keeps)
  const db2 = new sqlite.DatabaseSync(":memory:"), s2 = new D1SubmitStore(d1(db2));
  const p1 = await acceptSubmission(s2, lookup, await body("bob1", { "statements/p1.lean": "x1" }, OTHER.key), t0, { live: true });
  const p2 = await acceptSubmission(s2, lookup, await body("bob2", { "statements/p2.lean": "x2" }, OTHER.key), t0, { live: true });
  const sp = [p1.receipts[0].seq, p2.receipts[0].seq];
  const c0 = await s2.claim(100, 8e6, "claimsv0", 3600, t0, FAR);
  await s2.report("claimsv0", c0.map((f) => ({ seq: f.seq, outcome: "defer", retryAt: t0.toISOString(), reason: "x", keep: "lone" })), t0);
  // clean single-file submissions, more than a claim of 10 takes, keep every claim full
  const cl = [];
  for (let j = 0; j < 40; j++) cl.push((await acceptSubmission(s2, lookup, await body("carol", { [`statements/c${j}.lean`]: `c${j}` }, OTHER.key), t0, { live: true })).receipts[0].seq);
  const recv = (qs, h) => db2.exec(`UPDATE sub_receipts SET received_at = '${H(h).toISOString()}' WHERE seq IN (${qs.join(",")})`);
  recv(cl.slice(0, 10), -0.1); recv(cl.slice(10), 2.2);   // ten waiting since before the keeps, the others since after
  const claimAt = async (id, h) => { const g = await s2.claim(10, 8e6, id, 3600, H(h), FAR); await s2.report(id, g.map((f) => sp.includes(f.seq)
    ? { seq: f.seq, outcome: "defer", retryAt: H(h).toISOString(), reason: "x", keep: "lone" } : { seq: f.seq, outcome: "landed", sha: "c".repeat(40) }), H(h)); return g; };
  const w = await claimAt("claimsv1", 2.1);
  assert.ok(!w.some((f) => sp.includes(f.seq)), "not ahead of clean submissions that have waited longer");
  const c1 = await claimAt("claimsv2", 2.3);
  assert.equal(c1.filter((f) => sp.includes(f.seq)).length, 1, "one starved submission a claim");
  const c2 = await claimAt("claimsv3", 2.55);
  assert.equal(c2.filter((f) => sp.includes(f.seq)).length, 0, "at most once an hour across claims");
  const c3 = await claimAt("claimsv4", 3.35);
  assert.equal(c3.filter((f) => sp.includes(f.seq)).length, 1, "the next hour, the other");
  assert.notDeepEqual(c1.filter((f) => sp.includes(f.seq)).map((f) => f.seq), c3.filter((f) => sp.includes(f.seq)).map((f) => f.seq));
});
test("the queue: an honest submission over the share, kept once by an incident, is claimed again within hours (review of series2c, round 8: x13)", { skip: !sqlite && "node:sqlite unavailable" }, async () => {
  const db = new sqlite.DatabaseSync(":memory:");
  const s = new D1SubmitStore(d1(db));
  const t0 = new Date(), H = (h) => new Date(t0.getTime() + h * 3600_000);
  for (const h of ["carol", "dave"]) keysOf[h] = OTHER.pub;
  const files = {}; for (let j = 0; j < 40; j++) files[`statements/al${j}.lean`] = `honest ${j}`;
  const a = await acceptSubmission(s, lookup, await body("alice", files), t0, { live: true });
  const al = new Set(a.receipts.map((r) => r.seq));
  let incident = true, again = -1;
  for (let k = 0; k < 4 * 12 && again < 0; k++) {
    const t = new Date(t0.getTime() + k * 15 * 60_000);
    // steady clean traffic: one ordinary file, and 30 junk files over one author's share (they wait), every 15 minutes
    const o = await acceptSubmission(s, lookup, await body("dave", { [`statements/d${k}.lean`]: `d${k}` }, OTHER.key), t0, { live: true });
    const jf = {}; for (let j = 0; j < 30; j++) jf[`statements/j${k}x${j}.lean`] = `junk ${k} ${j}`;
    const jn = await acceptSubmission(s, lookup, await body("carol", jf, OTHER.key), t0, { live: true });
    db.exec(`UPDATE sub_receipts SET received_at = '${t.toISOString()}' WHERE seq IN (${[...o.receipts, ...jn.receipts].map((r) => r.seq).join(",")})`);
    const got = await s.claim(100, 8e6, `claimx13${k}`, 3600, t, FAR);
    const mine = got.filter((f) => al.has(f.seq));
    if (mine.length && !incident) again = k;
    await s.report(`claimx13${k}`, got.map((f) => al.has(f.seq) && incident
      ? { seq: f.seq, outcome: "defer", retryAt: t.toISOString(), reason: "server error on main, alone, nothing landed", keep: "lone" }
      : f.handle === "carol" ? { seq: f.seq, outcome: "rejected", reason: "lint" } : { seq: f.seq, outcome: "landed", sha: "e".repeat(40) }), t);
    if (mine.length) incident = false;   // a 15-minute incident at alice's first claim
  }
  assert.ok(again >= 0 && again <= 4 * 8, `alice's submission is claimed again within hours (run ${again})`);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM sub_queue WHERE state = 'landed' AND seq IN (${[...al].join(",")})`).get().n, 40);
});

test("the queue: a receipt never claimed is never ended by the keep timers, however long it waits (a backlog)", { skip: !sqlite && "node:sqlite unavailable" }, async () => {
  const db = new sqlite.DatabaseSync(":memory:");
  const s = new D1SubmitStore(d1(db));
  const t0 = new Date(), H = (h) => new Date(t0.getTime() + h * 3600_000);
  for (const h of ["dave", "erin"]) keysOf[h] = OTHER.pub;
  const st = (q) => db.prepare("SELECT state FROM sub_queue WHERE seq = ?").get(q).state;
  // dave's files, received first, are claimed, kept (every kind), refused and lapsed for longer than every timer;
  // erin's file, received later, waits behind them all that time (the claims' cut-off: never claimable)
  const files = {}; for (let j = 0; j < 8; j++) files[`statements/dv${j}.lean`] = `dave ${j}`;
  const d = await acceptSubmission(s, lookup, await body("dave", files, OTHER.key), t0, { live: true });
  const e = await acceptSubmission(s, lookup, await body("erin", { "proofs/er.lean": "erin" }, OTHER.key), t0, { live: true });
  const qe = e.receipts[0].seq;
  db.exec(`UPDATE sub_receipts SET received_at = '${H(-2).toISOString()}' WHERE seq IN (${d.receipts.map((r) => r.seq).join(",")})`);
  const kinds = ["count", "mark", "lone", "time"];
  const end = Math.max(KEEP_HOURS, KEEP_LONE_HOURS, KEEP_MAX_HOURS) + 7 * 24 + 6;
  for (let h = 0, k = 0; h <= end; h += 3, k++) {
    const got = await s.claim(10, 8e6, `claimbk${k}`, 3600, H(h), H(-1).toISOString());
    assert.ok(!got.some((f) => f.seq === qe), `+${h} h: claimed past the cut-off`);
    if (k % 5 === 4) continue;   // no report: the lease lapses
    await s.report(`claimbk${k}`, got.map((f) => ({ seq: f.seq, outcome: "defer", retryAt: H(h).toISOString(), reason: "refused", keep: kinds[k % 4] })), H(h));
    assert.equal(st(qe), "queued", `+${h} h`);
  }
  assert.ok(db.prepare("SELECT COUNT(*) AS n FROM sub_queue WHERE state = 'rejected'").get().n > 0, "dave's files were ended by the timers");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sub_keeps WHERE seq = ?").get(qe).n, 0);
  // its first claim, after more than a week in the queue: claimed, and a deferral with no keep does not end it
  const got = await s.claim(10, 8e6, "claimbkfirst", 3600, H(end + 1), FAR);
  assert.ok(got.some((f) => f.seq === qe));
  const r = await s.report("claimbkfirst", [{ seq: qe, outcome: "defer", retryAt: H(end + 1).toISOString(), reason: "an earlier pull request" }], H(end + 1));
  assert.equal(r[0].rejected, undefined);
  assert.equal(st(qe), "queued");
});

// --- door storage: what a submission may add is reserved before anything is written; files only with their receipts ----
const count = (db, sql, ...a) => Number(db.prepare(sql).get(...a).n);
const seedHour = (db, handle, n, at = new Date().toISOString()) => {
  for (let i = 0; i < n; i++) db.prepare("INSERT INTO sub_submissions VALUES (?, ?, ?, '', '', '', '', 'ssh-ed25519', 1, 1, 'shadow', '[]')").run(`seed-${handle}-${i}`, handle, at);
};
const keyOf = (h) => (h === "bob" ? OTHER.key : ED.key);
for (const n of [4, 30]) {
  test(`door storage: ${n} requests at once at 59/60 an hour store one submission's files, the others none`, { skip: !sqlite && "node:sqlite unavailable" }, async () => {
    const db = new sqlite.DatabaseSync(":memory:"), s = new D1SubmitStore(d1(db));
    await s.init();
    seedHour(db, "alice", LIMITS.submissionsPerHour - 1);
    const bodies = await Promise.all(Array.from({ length: n }, (_, i) => body("alice", { [`proofs/h${i}.lean`]: `hour ${i}` })));
    const out = await Promise.all(bodies.map((b) => acceptSubmission(s, lookup, b)));
    assert.equal(out.filter((r) => r.ok).length, 1, JSON.stringify(out.map((r) => r.error ?? "ok")));
    assert.ok(out.filter((r) => !r.ok).every((r) => r.status === 429 && r.error === "rate_limited"));
    assert.equal(count(db, "SELECT COUNT(*) AS n FROM sub_blobs"), 1);
    assert.deepEqual(db.prepare("SELECT state, COUNT(*) AS n FROM sub_reserve GROUP BY state").all().map((x) => [x.state, x.n]), [["done", 1]]);
  });
  test(`door storage: ${n} requests at once sharing one nonce (different files) hold one reservation and store one manifest's files`, { skip: !sqlite && "node:sqlite unavailable" }, async () => {
    const db = new sqlite.DatabaseSync(":memory:"), s = new D1SubmitStore(d1(db));
    const nonce = "ab".repeat(16);
    const bodies = await Promise.all(Array.from({ length: n }, (_, i) => body("alice", { [`proofs/n${i}a.lean`]: `n${i}a`, [`proofs/n${i}b.lean`]: `n${i}b` }, ED.key, { nonce })));
    const out = await Promise.all(bodies.map((b) => acceptSubmission(s, lookup, b)));
    const ok = out.filter((r) => r.ok);
    assert.equal(ok.length, 1, JSON.stringify(out.map((r) => r.error ?? "ok")));
    assert.ok(out.filter((r) => !r.ok).every((r) => r.status === 409 && ["in_progress", "replay"].includes(r.error)), JSON.stringify(out));
    assert.equal(count(db, "SELECT COUNT(*) AS n FROM sub_blobs"), 2);
    assert.equal(count(db, "SELECT COUNT(*) AS n FROM sub_blobs b WHERE NOT EXISTS (SELECT 1 FROM sub_receipts r WHERE r.sha256 = b.sha256)"), 0);
    assert.equal(count(db, "SELECT COUNT(*) AS n FROM sub_reserve"), 1);
    // and once it is committed, the others sent again are replays (nothing more stored)
    const again = await Promise.all(bodies.map((b) => acceptSubmission(s, lookup, b)));
    assert.ok(again.every((r) => r.status === 409 && r.error === "replay"));
    assert.equal(count(db, "SELECT COUNT(*) AS n FROM sub_blobs"), 2);
  });
  test(`door storage: ${n} requests at once near the handle's daily bytes store no more than it allows`, { skip: !sqlite && "node:sqlite unavailable" }, async () => {
    const db = new sqlite.DatabaseSync(":memory:"), s = new D1SubmitStore(d1(db));
    await s.init();
    const t0 = new Date();
    db.prepare("INSERT INTO sub_reserve VALUES ('seed', 'x', 'Alice', ?, ?, 'done')").run(t0.toISOString(), LIMITS.bytesPerDay - 10_000);
    // each request: a 2 KB file, its manifest and signature (about 3 KB): three fit
    const bodies = await Promise.all(Array.from({ length: n }, (_, i) => body("alice", { [`proofs/b${i}.lean`]: `${i}`.padEnd(2000, "x") })));
    const out = await Promise.all(bodies.map((b) => acceptSubmission(s, lookup, b, t0)));
    const ok = out.filter((r) => r.ok);
    assert.ok(ok.length >= 1 && ok.length <= 4, JSON.stringify(out.map((r) => r.error ?? "ok")));
    assert.ok(out.filter((r) => !r.ok).every((r) => r.status === 429 && /MB of files a day/.test(r.hint)), JSON.stringify(out));
    assert.ok(count(db, "SELECT SUM(bytes) AS n FROM sub_reserve WHERE handle = 'alice'") <= LIMITS.bytesPerDay);
    assert.equal(count(db, "SELECT COUNT(*) AS n FROM sub_blobs"), ok.length);
    assert.equal(count(db, "SELECT COALESCE(SUM(size), 0) AS n FROM sub_blobs"), ok.length * 2000);
    assert.equal(count(db, "SELECT COUNT(*) AS n FROM sub_reserve WHERE state = 'held'"), 0);
  });
}

test("door storage: the site's daily bytes across handles; refused with 507 and nothing stored", { skip: !sqlite && "node:sqlite unavailable" }, async () => {
  const db = new sqlite.DatabaseSync(":memory:"), s = new D1SubmitStore(d1(db));
  const t0 = new Date();
  const site = 12_000;   // room for about three 3 KB submissions from everyone
  const bodies = await Promise.all(Array.from({ length: 20 }, (_, i) => { const h = i % 2 ? "bob" : "alice"; return body(h, { [`proofs/g${i}.lean`]: `${i}`.padEnd(2000, "g") }, keyOf(h)); }));
  const out = await Promise.all(bodies.map((b) => acceptSubmission(s, lookup, b, t0, { siteBytesPerDay: site })));
  const ok = out.filter((r) => r.ok), refused = out.filter((r) => !r.ok);
  assert.ok(ok.length >= 1 && ok.length <= 4, JSON.stringify(out.map((r) => r.error ?? "ok")));
  assert.ok(refused.length >= 16 && refused.every((r) => r.status === 507 && r.error === "site_full_today"), JSON.stringify(refused));
  assert.ok(count(db, "SELECT SUM(bytes) AS n FROM sub_reserve") <= site);
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM sub_blobs"), ok.length);
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM sub_reserve WHERE state = 'held'"), 0);
  // a day later the budget is back, and the old reservations are gone
  const later = new Date(t0.getTime() + 86_400_000 + 1000);
  const next = await acceptSubmission(s, lookup, await body("bob", { "proofs/later.lean": "later" }, OTHER.key, { time: later.toISOString().replace(/\.\d+Z$/, "Z") }), later, { siteBytesPerDay: site });
  assert.equal(next.ok, true, JSON.stringify(next));
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM sub_reserve"), 1);
  // the in-memory store (the same rules) refuses too, storing nothing
  const m = new MemStore();
  m.reserved.set("seed", { token: "x", handle: "carol", at: new Date().toISOString(), bytes: LIMITS.siteBytesPerDay, state: "done" });
  const r = await acceptSubmission(m, lookup, await body("alice", { "proofs/one.lean": "1" }));
  assert.deepEqual([r.status, r.error, m.blobs.size, m.reserved.size], [507, "site_full_today", 0, 1]);
});

test("door storage: a submission refused after its reservation (busy, replay, quota, the log behind) stores nothing and gives it back", async () => {
  const s = new MemStore();
  const sent = await body("alice", { "proofs/busy.lean": "busy" });
  s.conflicts = 6;   // the chain moves under every attempt
  const busy = await acceptSubmission(s, lookup, sent);
  assert.deepEqual([busy.status, busy.error, s.blobs.size, s.reserved.size], [503, "busy", 0, 0]);
  // its reservation was given back: the same manifest sent again is received
  const again = await acceptSubmission(s, lookup, sent);
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.deepEqual([s.blobs.size, [...s.reserved.values()].map((x) => x.state)], [1, ["done"]]);
  // the log goes behind its checkpoint between the gate and the receipts: nothing stored, the reservation given back
  const cp = { seq: 1, hash: again.receipts[0].entryHash };
  let heads = 0;
  const realHead = s.head.bind(s);
  s.head = async () => (++heads > 1 ? { seq: 0, hash: "0".repeat(64) } : realHead());
  const behind = await acceptSubmission(s, lookup, await body("alice", { "proofs/behind.lean": "behind" }), new Date(), { guard: { closed: false, checkpoint: cp } });
  assert.deepEqual([behind.status, behind.error, s.blobs.size, s.reserved.size], [503, "receipt_log_behind", 1, 1]);
});

test("door storage: the restore guard refuses before any reservation; a dead request's reservation is taken over after 5 minutes", { skip: !sqlite && "node:sqlite unavailable" }, async () => {
  const db = new sqlite.DatabaseSync(":memory:"), s = new D1SubmitStore(d1(db));
  const t0 = new Date();
  const first = await acceptSubmission(s, lookup, await body("alice", { "proofs/r1.lean": "r1" }), t0);
  assert.equal(first.ok, true);
  const sent = await body("alice", { "proofs/r2.lean": "r2" });
  for (const guard of [{ closed: true, checkpoint: null }, { closed: false, checkpoint: { seq: 9, hash: "f".repeat(64) } }]) {
    const r = await acceptSubmission(s, lookup, sent, t0, { guard });
    assert.equal(r.status, 503);
    assert.deepEqual([count(db, "SELECT COUNT(*) AS n FROM sub_blobs"), count(db, "SELECT COUNT(*) AS n FROM sub_reserve")], [1, 1], r.error);
  }
  // a request reserved this manifest and never finished (its isolate stopped): the resend waits, then takes it over
  const id = (await sha256hex(`alice ${parseManifest(sent.manifest).nonce}`)).slice(0, 24);
  assert.equal(await s.reserve("alice", { key: id, token: "dead" }, 5_000, t0, reserveLimits(t0)), "ok");
  const wait = await acceptSubmission(s, lookup, sent, new Date(t0.getTime() + 60_000));
  assert.deepEqual([wait.status, wait.error], [409, "in_progress"]);
  const t6 = new Date(t0.getTime() + 6 * 60_000);
  const took = await acceptSubmission(s, lookup, sent, t6);
  assert.equal(took.ok, true, JSON.stringify(took));
  // the dead request's 5,000 bytes left the hourly totals with its row: they add up to the reservations that stand
  hoursAddUp(db);
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM sub_reserve WHERE token = 'dead'"), 0);
  assert.deepEqual(db.prepare("SELECT state, bytes FROM sub_reserve WHERE key = ?").get(id).state, "done");
  // a normal submission's reservation: its files, manifest and signature, committed
  const row = db.prepare("SELECT bytes, state FROM sub_reserve WHERE key = ?").get(first.submission);
  assert.equal(row.state, "done");
  assert.ok(Number(row.bytes) > LIMITS.rowBytesPerFile && Number(row.bytes) < LIMITS.rowBytesPerFile + 2_000, String(row.bytes));
});

// the hourly totals of the site's budget always add up to the reservations (none older than a day here)
const hoursAddUp = (db) => assert.equal(count(db, "SELECT COALESCE(SUM(bytes), 0) AS n FROM sub_reserve_hours"), count(db, "SELECT COALESCE(SUM(bytes), 0) AS n FROM sub_reserve"));

test("door storage: the database's size (D1 meta.size_after) is a hard cap: near it, refused with 507 and nothing kept", { skip: !sqlite && "node:sqlite unavailable" }, async () => {
  const db = new sqlite.DatabaseSync(":memory:"), s = new D1SubmitStore(d1(db));
  const ok = await acceptSubmission(s, lookup, await body("alice", { "proofs/c1.lean": "c1".padEnd(2000, "c") }), new Date(), { dbMaxBytes: 50_000_000 });
  assert.equal(ok.ok, true, JSON.stringify(ok));   // under the cap: as before
  const blobs = count(db, "SELECT COUNT(*) AS n FROM sub_blobs"), rows = count(db, "SELECT COUNT(*) AS n FROM sub_reserve");
  // the cap just above the database as it is: a 2 KB submission (with its rows) would pass it
  const cap = dbSize(db) + 3_000;
  const out = await Promise.all([1, 2, 3].map(async (i) => acceptSubmission(s, lookup, await body(i === 2 ? "bob" : "alice", { [`proofs/c${i + 1}.lean`]: `${i}`.padEnd(2000, "c") }, keyOf(i === 2 ? "bob" : "alice")), new Date(), { dbMaxBytes: cap })));
  assert.ok(out.every((r) => r.status === 507 && r.error === "site_full"), JSON.stringify(out));
  assert.deepEqual([count(db, "SELECT COUNT(*) AS n FROM sub_blobs"), count(db, "SELECT COUNT(*) AS n FROM sub_reserve"), count(db, "SELECT COUNT(*) AS n FROM sub_reserve WHERE state = 'held'")], [blobs, rows, 0]);
  hoursAddUp(db);
  // 30 requests at once, 1.5 MB of room, 300 KB each: their files are not in the database until they commit, so the cap
  // counts what requests in flight hold too; at most what fits is stored
  const room = dbSize(db) + 1_500_000;
  const burst = await Promise.all(Array.from({ length: 30 }, async (_, i) => { const h = i % 2 ? "bob" : "alice"; return body(h, { [`proofs/cb${i}.lean`]: `${i}`.padEnd(300_000, "b") }, keyOf(h)); }));
  const got = await Promise.all(burst.map((b) => acceptSubmission(s, lookup, b, new Date(), { dbMaxBytes: room })));
  const won = got.filter((r) => r.ok).length;
  assert.ok(won >= 1 && won <= 4, JSON.stringify(got.map((r) => r.error ?? "ok")));
  assert.ok(got.filter((r) => !r.ok).every((r) => r.status === 507 && r.error === "site_full"));
  assert.ok(dbSize(db) <= room, `${dbSize(db)} > ${room}`);
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM sub_reserve WHERE state = 'held'"), 0);
  hoursAddUp(db);
  // D1 reporting no size (no meta.size_after): the cap cannot be checked, so nothing is received (fail closed)
  // (a stand-in whose results are rewritten: `meta` gets only `changes` plus `extra`; `rows` rewrites a SELECT's rows)
  const altered = (db2, { extra = {}, rows = (r) => r } = {}) => {
    const plain = d1(db2);
    const fix = (r) => ({ ...r, ...(r.results ? { results: rows(r.results) } : {}), meta: { changes: r.meta.changes, ...extra } });
    const wrap = (st) => ({ ...st, bind: (...a) => wrap(st.bind(...a)), run: async () => fix(await st.run()), _run: () => fix(st._run()) });
    return { prepare: (sql) => wrap(plain.prepare(sql)), batch: plain.batch };
  };
  const nothingKept = (db2) => assert.deepEqual([count(db2, "SELECT COUNT(*) AS n FROM sub_blobs"), count(db2, "SELECT COUNT(*) AS n FROM sub_reserve"), count(db2, "SELECT COALESCE(SUM(bytes), 0) AS n FROM sub_reserve_hours")], [0, 0, 0]);
  for (const [why, how] of [["no meta.size_after", {}], ["meta.size_after null", { extra: { size_after: null } }], ["meta.size_after a string", { extra: { size_after: "5" } }]]) {
    const db2 = new sqlite.DatabaseSync(":memory:"), s2 = new D1SubmitStore(altered(db2, how));
    for (const dbMaxBytes of [1, undefined]) {
      const blind = await acceptSubmission(s2, lookup, await body("alice", { [`proofs/blind${dbMaxBytes}.lean`]: "x".repeat(5000) }), new Date(), { dbMaxBytes });
      assert.deepEqual([blind.status, blind.error], [503, "store_size_unknown"], why);
    }
    nothingKept(db2);
  }
  // the size reported, but the total held missing (the SELECT's row dropped, or its value null): refused too
  for (const [why, rows] of [["no row", () => []], ["held null", (r) => r.map((x) => ("held" in x ? { ...x, held: null } : x))]]) {
    const db2 = new sqlite.DatabaseSync(":memory:"), s2 = new D1SubmitStore(altered(db2, { extra: { size_after: 4096 }, rows }));
    const blind = await acceptSubmission(s2, lookup, await body("bob", { "proofs/noheld.lean": "h".repeat(5000) }, OTHER.key));
    assert.deepEqual([blind.status, blind.error], [503, "store_size_unknown"], why);
    nothingKept(db2);
  }
  // the give-back failing too (D1 down): still a clean 507, nothing stored (the row lapses with the day)
  const db3 = new sqlite.DatabaseSync(":memory:"), s3 = new D1SubmitStore(d1(db3));
  s3.unreserve = async () => { throw new Error("D1_ERROR: overloaded"); };
  const down = await acceptSubmission(s3, lookup, await body("bob", { "proofs/down.lean": "z" }, OTHER.key), new Date(), { dbMaxBytes: 1 });
  assert.deepEqual([down.status, down.error, count(db3, "SELECT COUNT(*) AS n FROM sub_blobs")], [507, "site_full", 0]);
  // GET /api/submit's default: 7 GB
  assert.equal(LIMITS.dbMaxBytes, 7_000_000_000);
});

for (const [live, long] of [[false, false], [true, false], [false, true], [true, true]]) {
  test(`door storage: many tiny files cost rows, not bytes: what is reserved covers the database's growth (${live ? "live" : "shadow"}${long ? ", 200-character paths" : ""})`, { skip: !sqlite && "node:sqlite unavailable" }, async () => {
    const db = new sqlite.DatabaseSync(":memory:"), s = new D1SubmitStore(d1(db));
    await acceptSubmission(s, lookup, await body("bob", { "proofs/warm.lean": "warm" }, OTHER.key), new Date(), { live });   // (the schema's pages)
    const before = dbSize(db), reservedBefore = count(db, "SELECT SUM(bytes) AS n FROM sub_reserve");
    // (long paths: the longest the door takes, each stored several times over: the reservation counts their bytes)
    const name = (k, i) => long ? `${"p".repeat(200 - `_${k}_${i}`.length)}_${k}_${i}` : `tiny_${k}_${i}`;
    for (let k = 0; k < (long ? 20 : 25); k++) {
      const files = Object.fromEntries(Array.from({ length: long ? 100 : 200 }, (_, i) => [`proofs/${name(k, i)}.lean`, `t${k}.${i}`]));
      const r = await acceptSubmission(s, lookup, await body(k % 2 ? "bob" : "alice", files, keyOf(k % 2 ? "bob" : "alice")), new Date(), { live });
      assert.equal(r.ok, true, JSON.stringify(r).slice(0, 300));
    }
    const grew = dbSize(db) - before, reserved = count(db, "SELECT SUM(bytes) AS n FROM sub_reserve") - reservedBefore;
    assert.ok(reserved >= grew, `reserved ${reserved} B, the database grew ${grew} B`);
    hoursAddUp(db);
  });
}

test("the duplicate lookup reads only the (hash, path) pairs asked about, not every path a hash was ever sent at", { skip: !sqlite && "node:sqlite unavailable" }, async () => {
  const db = new sqlite.DatabaseSync(":memory:");
  const read = [];   // rows each statement returned during the lookups
  let spying = false;
  const base = d1(db), spy = { ...base, prepare: (sql) => {
    const st = base.prepare(sql), wrap = (x) => ({ ...x, bind: (...a) => wrap(x.bind(...a)), all: async () => { const r = await x.all(); if (spying) read.push(r.results.length); return r; } });
    return wrap(st);
  } };
  const s = new D1SubmitStore(spy);
  await s.init();
  // one content, sent at 3,000 paths over time by others (receipts, claims, queued), and twice by alice at one path
  const h = "c".repeat(64), seqs = [];
  const ins = db.prepare("INSERT INTO sub_receipts VALUES (?, '2026-01-01T00:00:00Z', ?, ?, ?, ?, 'sub', 'd', ?, ?)");
  for (let i = 1; i <= 3000; i++) {
    ins.run(i, i % 7 ? "bob" : "carol", `proofs/old${i}.lean`, "0".repeat(40), h, "0".repeat(64), "1".repeat(64));
    db.prepare("INSERT INTO sub_taken VALUES (?, ?, ?, ?)").run(h, `proofs/old${i}.lean`, i, "bob");
  }
  ins.run(3001, "alice", "proofs/mine.lean", "0".repeat(40), h, "0".repeat(64), "1".repeat(64));
  ins.run(3002, "alice", "proofs/mine.lean", "0".repeat(40), h, "0".repeat(64), "1".repeat(64));
  const files = [{ sha256: h, path: "proofs/old17.lean" }, { sha256: h, path: "proofs/mine.lean" }, { sha256: h, path: "proofs/new.lean" }, { sha256: "d".repeat(64), path: "proofs/old17.lean" }];
  spying = true;
  const live = await s.firstReceipts(files, { handle: "alice", live: true });
  assert.deepEqual([...live].map(([k, v]) => [k.split(" ")[1], v.seq]), [["proofs/old17.lean", 17]]);
  const shadow = await s.firstReceipts(files, { handle: "alice", live: false });
  spying = false;
  assert.deepEqual([...shadow].map(([k, v]) => [k.split(" ")[1], v.seq]).sort(), [["proofs/mine.lean", 3001], ["proofs/old17.lean", 17]]);
  assert.ok(read.length && read.every((n) => n <= files.length), `a lookup read ${Math.max(...read)} rows for ${files.length} files`);
  // and by index, not by scanning the hash's rows (the query plans)
  const plan = (sql) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all("x", "y").map((r) => r.detail).join("; ");
  assert.match(plan("SELECT t.seq FROM (VALUES (?, ?)) AS v JOIN sub_taken t ON t.sha256 = v.column1 AND t.path = v.column2"), /USING PRIMARY KEY/);
  assert.match(plan("SELECT r.seq FROM (VALUES (?, ?)) AS v JOIN sub_receipts r INDEXED BY sub_receipts_path ON r.path = v.column2 AND r.sha256 = v.column1"), /USING INDEX sub_receipts_path/);
});

test("door storage: a path's name is at most 200 characters (its bytes are stored several times; the reservation counts them)", async () => {
  const ok = `proofs/${"a".repeat(200)}.lean`, long = `proofs/${"a".repeat(201)}.lean`, huge = `proofs/${"a".repeat(60_000)}.lean`;
  assert.equal(parseManifest(await manifest("alice", { [ok]: "x" })).files[0].path, ok);
  for (const p of [long, huge]) { const m = await manifest("alice", { [p]: "x" }); assert.throws(() => parseManifest(m), /bad_path|manifest_too_large/); }
  const r = await acceptSubmission(new MemStore(), lookup, await body("alice", { [huge]: "x" }));
  assert.equal(r.ok, false);
  // two submissions alike but for their paths' lengths: reserved bytes differ by pathCopiesPerFile x the difference
  const seen = [];
  for (const p of ["proofs/s.lean", `proofs/${"s".repeat(190)}.lean`]) {
    const st = new MemStore(), base = st.reserve.bind(st);
    st.reserve = (h, hold, bytes, ...rest) => { seen.push(bytes); return base(h, hold, bytes, ...rest); };
    const b = await body("alice", { [p]: "same content" }), m = b.manifest;
    assert.equal((await acceptSubmission(st, lookup, b)).ok, true);
    seen.push(-enc.encode(m).length - enc.encode(b.signature).length);
  }
  const net = [seen[0] + seen[1], seen[2] + seen[3]];   // (manifest and signature taken out: they differ with the path too)
  assert.equal(net[1] - net[0], LIMITS.pathCopiesPerFile * 189);
});

test("door storage: reservations still held (requests in flight) count in the handle's hour; an hour old, no longer", { skip: !sqlite && "node:sqlite unavailable" }, async () => {
  const db = new sqlite.DatabaseSync(":memory:"), s = new D1SubmitStore(d1(db));
  await s.init();
  const t0 = new Date();
  seedHour(db, "alice", LIMITS.submissionsPerHour - 10, t0.toISOString());
  const held = (i, at) => db.prepare("INSERT INTO sub_reserve VALUES (?, 'x', 'alice', ?, 10, 'held')").run(`held${i}`, at);
  for (let i = 0; i < 9; i++) held(i, t0.toISOString());
  const one = await acceptSubmission(s, lookup, await body("alice", { "proofs/f1.lean": "f1" }), t0);
  assert.equal(one.ok, true, JSON.stringify(one));   // 50 + 9 held + this one: 60
  db.prepare("DELETE FROM sub_submissions WHERE id = ?").run(one.submission);   // (back to 50 committed)
  held(9, t0.toISOString());
  const full = await acceptSubmission(s, lookup, await body("alice", { "proofs/f2.lean": "f2" }), t0);
  assert.deepEqual([full.status, full.error], [429, "rate_limited"]);
  assert.match(full.hint, /submissions an hour/);
  // held more than an hour ago (a request that never finished): not in the hour
  db.prepare("UPDATE sub_reserve SET at = ? WHERE key LIKE 'held%'").run(new Date(t0.getTime() - 3601_000).toISOString());
  const later = await acceptSubmission(s, lookup, await body("alice", { "proofs/f3.lean": "f3" }), t0);
  assert.equal(later.ok, true, JSON.stringify(later));
});

test("the queue: a claim's answer lists every claim that has held each file (a landing on main is believed only from one)", { skip: !sqlite && "node:sqlite unavailable" }, async () => {
  const db = new sqlite.DatabaseSync(":memory:");
  const s = new D1SubmitStore(d1(db));
  let at = new Date();
  const a = await acceptSubmission(s, lookup, await body("alice", { "proofs/h1.lean": "h1" }), at, { live: true });
  const seq = a.receipts[0].seq;
  const first = await s.claim(10, 8e6, "claimhist01", 3600, at, FAR);
  assert.deepEqual(first.map((f) => [f.seq, f.claims]), [[seq, ["claimhist01"]]]);
  // deferred, then claimed by another job (and a lapsed lease, then a third): each answer names them all
  await s.report("claimhist01", [{ seq, outcome: "defer", retryAt: at.toISOString(), reason: "blocked" }], at);
  at = new Date(at.getTime() + 60_000);
  assert.deepEqual((await s.claim(10, 8e6, "claimhist02", 3600, at, FAR)).map((f) => f.claims), [["claimhist01", "claimhist02"]]);
  at = new Date(at.getTime() + 2 * 3600_000);
  assert.deepEqual((await s.claim(10, 8e6, "claimhist03", 3600, at, FAR)).map((f) => f.claims), [["claimhist01", "claimhist02", "claimhist03"]]);
  // a retried claim request: the same list; another receipt's claims are not listed
  const b = await acceptSubmission(s, lookup, await body("bob", { "proofs/h2.lean": "h2" }, OTHER.key), new Date(), { live: true });
  assert.deepEqual((await s.claim(10, 8e6, "claimhist03", 3600, at, FAR)).map((f) => f.claims), [["claimhist01", "claimhist02", "claimhist03"]]);
  // a retry also records what the claim holds (an earlier attempt may have stopped before writing it)
  db.exec("DELETE FROM sub_claim_files WHERE claim = 'claimhist03'");
  assert.deepEqual((await s.claim(10, 8e6, "claimhist03", 3600, at, FAR)).map((f) => f.claims), [["claimhist01", "claimhist02", "claimhist03"]]);
  at = new Date(at.getTime() + 60_000);
  assert.deepEqual((await s.claim(10, 8e6, "claimhist04", 3600, at, FAR)).map((f) => [f.seq, f.claims]), [[b.receipts[0].seq, ["claimhist04"]]]);
  // claims held before the table: recorded when the store starts (once)
  db.exec("DELETE FROM sub_claim_files");
  const s2 = new D1SubmitStore(d1(db));
  await s2.init();
  assert.deepEqual(db.prepare("SELECT claim, seq FROM sub_claim_files ORDER BY seq").all().map((r) => [r.claim, r.seq]),
    [["claimhist03", seq], ["claimhist04", b.receipts[0].seq]]);
});

test("the door checks replays and the handle's limits before it reads or hashes any file", async () => {
  const s = new MemStore();
  const big = "y".repeat(1000);
  const sent = await body("alice", { "proofs/r.lean": big });
  assert.equal((await acceptSubmission(s, lookup, sent)).ok, true);
  const spy = (b) => { const o = { hashed: false }; o.req = { ...b, files: { get "proofs/r.lean"() { o.hashed = true; return big; } } }; return o; };
  // the same manifest again: a replay, its files never read
  const again = spy(sent);
  const r = await acceptSubmission(s, lookup, again.req);
  assert.deepEqual([r.status, r.error, again.hashed], [409, "replay", false]);
  // a replay whose files do not match: still a replay (the files are not looked at)
  assert.equal((await acceptSubmission(s, lookup, { ...sent, files: { "proofs/r.lean": "other" } })).error, "replay");
  // a handle at its hourly limit, or past its daily files: refused before any file is read
  const now = new Date();
  for (let i = 0; i < LIMITS.submissionsPerHour; i++) s.subs.push({ handle: "alice", receivedAt: now.toISOString(), files: 1 });
  const hour = spy(await body("alice", { "proofs/r.lean": big }));
  const h = await acceptSubmission(s, lookup, hour.req);
  assert.deepEqual([h.status, h.error, hour.hashed], [429, "rate_limited", false]);
  const s2 = new MemStore();
  s2.subs.push({ handle: "alice", receivedAt: new Date(now.getTime() - 2 * 3600_000).toISOString(), files: LIMITS.filesPerDay });
  const day = spy(await body("alice", { "proofs/r.lean": big }));
  const d = await acceptSubmission(s2, lookup, day.req);
  assert.deepEqual([d.status, d.error, day.hashed], [429, "rate_limited", false]);
});

test("the earliest view without an author: per path the earliest receipt and the earliest from another handle, one read for every author", { skip: !sqlite && "node:sqlite unavailable" }, async () => {
  const db = new sqlite.DatabaseSync(":memory:");
  const s = new D1SubmitStore(d1(db));
  const t0 = new Date();
  // proofs/x.lean: alice twice (other bytes), then bob, then alice again; proofs/y.lean: bob only; proofs/z.lean: none
  for (const [h, k, c] of [["alice", ED, "x1"], ["Alice", ED, "x2"], ["bob", OTHER, "x3"], ["alice", ED, "x4"]]) {
    assert.ok((await acceptSubmission(s, lookup, await body(h, { "proofs/x.lean": c }, k.key), t0, { live: true })).ok);
  }
  assert.ok((await acceptSubmission(s, lookup, await body("bob", { "proofs/y.lean": "y" }, OTHER.key), t0, { live: true })).ok);
  const all = await s.earliestOutstandingAll(["proofs/x.lean", "proofs/y.lean", "proofs/z.lean", "proofs/x.lean"]);
  assert.deepEqual([...all.keys()].sort(), ["proofs/x.lean", "proofs/y.lean"]);
  const x = all.get("proofs/x.lean"), y = all.get("proofs/y.lean");
  assert.deepEqual([x.seq, x.handle, x.other.seq, x.other.handle], [1, "alice", 3, "bob"]);
  assert.deepEqual([y.seq, y.handle, y.other], [5, "bob", undefined]);
  // the same decision as the per-author read, for every author
  for (const by of ["alice", "ALICE", "bob", "carol"]) {
    const one = await s.earliestOutstanding(["proofs/x.lean", "proofs/y.lean"], by);
    for (const p of ["proofs/x.lean", "proofs/y.lean"]) {
      const e = all.get(p), pick = e.handle.toLowerCase() === by.toLowerCase() ? e.other : { seq: e.seq, handle: e.handle, receivedAt: e.receivedAt };
      assert.deepEqual(pick ?? null, one.get(p) ?? null, `${by} ${p}`);
    }
  }
  // landed or rejected receipts are not outstanding: x's first two decided, so bob's is first and alice's next
  db.exec("UPDATE sub_queue SET state = 'rejected' WHERE seq = 1; UPDATE sub_queue SET state = 'landed' WHERE seq = 2; UPDATE sub_queue SET state = 'claimed' WHERE seq = 3");
  const x2 = (await s.earliestOutstandingAll(["proofs/x.lean"])).get("proofs/x.lean");
  assert.deepEqual([x2.seq, x2.handle, x2.other.seq, x2.other.handle], [3, "bob", 4, "alice"]);
  // the public view: by omitted gives this form; by given, the older one; nothing while not live
  assert.equal((await earliestView(s, true, ["proofs/x.lean"], "")).earliest["proofs/x.lean"].other.seq, 4);
  assert.equal((await earliestView(s, true, ["proofs/x.lean"], "bob")).earliest["proofs/x.lean"].seq, 4);
  assert.deepEqual(await earliestView(s, false, ["proofs/x.lean"], ""), { enabled: true, live: false, earliest: {} });
});

test("the door: a high-water mark of receipt numbers outside D1 (KV) detects a restored database by itself", async () => {
  const store = new Map(); let puts = 0, now = 1_000_000;
  const kv = { async get(k) { return store.has(k) ? JSON.parse(store.get(k)) : null; }, async put(k, v) { puts++; store.set(k, v); } };
  const clock = () => now;
  const files = (tag, n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`proofs/${tag}${String(i).padStart(3, "0")}.lean`, `${tag} ${i}`]));
  const s = new MemStore();
  const mark = kvSeqMark(() => kv, 50, clock);
  // 120 receipts in three submissions: the mark is written once per 50 (at 50, at 100), never more often
  for (const [tag, n] of [["a", 40], ["b", 40], ["c", 40]]) {
    const r = await acceptSubmission(s, lookup, await body("alice", files(tag, n)), new Date(), { seqMark: mark });
    assert.equal(r.ok, true, JSON.stringify(r));
  }
  assert.equal((await s.head()).seq, 120);
  assert.equal(puts, 2);
  assert.equal(JSON.parse(store.get(SEQ_MARK_KEY)).seq, 100);
  // D1 restored to receipt 80 (Time Travel): a new isolate (only the KV mark) refuses to issue numbers again
  s.receipts = s.receipts.slice(0, 80);
  now += 120_000;
  const fresh = kvSeqMark(() => kv, 50, clock);
  const behind = await acceptSubmission(s, lookup, await body("alice", { "proofs/zz1.lean": "zz1" }), new Date(), { seqMark: fresh });
  assert.deepEqual([behind.status, behind.error], [503, "receipt_log_behind"]);
  // the isolate that saw 120 refuses too, from what it saw itself
  const seen = await acceptSubmission(s, lookup, await body("alice", { "proofs/zz2.lean": "zz2" }), new Date(), { seqMark: mark });
  assert.deepEqual([seen.status, seen.error], [503, "receipt_log_behind"]);
  assert.equal(s.receipts.length, 80, "a receipt was issued below the mark");
  // the receipts since put back (here: the log at 100 again, the mark's own number): new receipts again, from 101
  const ns = new MemStore();
  ns.receipts = Array.from({ length: 100 }, (_, i) => ({ ...s.receipts[0], seq: i + 1, entryHash: (i + 1).toString(16).padStart(64, "0") }));
  const back = await acceptSubmission(ns, lookup, await body("alice", { "proofs/zz3.lean": "zz3" }), new Date(), { seqMark: fresh });
  assert.deepEqual([back.ok, back.receipts?.[0]?.seq], [true, 101]);
  // a KV that fails never refuses a receipt
  const broken = kvSeqMark(() => ({ async get() { throw new Error("kv down"); }, async put() { throw new Error("kv down"); } }), 50, clock, () => {});
  const ok = await acceptSubmission(new MemStore(), lookup, await body("alice", { "proofs/zz4.lean": "zz4" }), new Date(), { seqMark: broken });
  assert.equal(ok.ok, true);
  // an isolate whose copy is a minute old does not write over a higher stored mark, and one that cannot read the key
  // writes nothing (each refused write is logged)
  const st2 = new Map(); let puts2 = 0, getFails = false;
  const kv2 = { async get(k) { if (getFails) throw new Error("kv down"); return st2.has(k) ? JSON.parse(st2.get(k)) : null; }, async put(k, v) { puts2++; st2.set(k, v); } };
  const stale = kvSeqMark(() => kv2, 50, clock);
  assert.equal(await stale.floor(), 0);               // read now: no mark (kept for a minute)
  st2.set(SEQ_MARK_KEY, JSON.stringify({ seq: 300 }));  // another isolate passes 300
  await stale.seen(150);
  assert.deepEqual([puts2, JSON.parse(st2.get(SEQ_MARK_KEY)).seq, await stale.floor()], [0, 300, 300]);
  const logged = [];
  const blind = kvSeqMark(() => kv2, 50, clock, (m) => logged.push(m));
  getFails = true;
  await blind.seen(200);
  assert.deepEqual([puts2, JSON.parse(st2.get(SEQ_MARK_KEY)).seq], [0, 300]);
  assert.equal(logged.length, 1);
  assert.match(logged[0], /submit:seqmark:v1 not written \(200\): kv down/);
  getFails = false;
  await blind.seen(350);
  assert.deepEqual([puts2, JSON.parse(st2.get(SEQ_MARK_KEY)).seq], [1, 350]);
  // what an isolate saw itself counts above the KV mark: the log restored to 110 (above the mark, 100) is refused by
  // the isolate that saw 120, and only by it
  const s3 = new MemStore(), st3 = new Map();
  const kv3 = { async get(k) { return st3.has(k) ? JSON.parse(st3.get(k)) : null; }, async put(k, v) { st3.set(k, v); } };
  const saw = kvSeqMark(() => kv3, 50, clock);
  for (const [tag, n] of [["d", 60], ["e", 60]]) assert.ok((await acceptSubmission(s3, lookup, await body("alice", files(tag, n)), new Date(), { seqMark: saw })).ok);
  assert.deepEqual([(await s3.head()).seq, JSON.parse(st3.get(SEQ_MARK_KEY)).seq], [120, 100]);
  s3.receipts = s3.receipts.slice(0, 110);
  const r110 = await acceptSubmission(s3, lookup, await body("alice", { "proofs/zz5.lean": "zz5" }), new Date(), { seqMark: saw });
  assert.deepEqual([r110.status, r110.error], [503, "receipt_log_behind"]);
  const other = await acceptSubmission(s3, lookup, await body("alice", { "proofs/zz6.lean": "zz6" }), new Date(), { seqMark: kvSeqMark(() => kv3, 50, clock) });
  assert.deepEqual([other.ok, other.receipts?.[0]?.seq], [true, 111]);
  // by default the mark is written after every submission that receipted files: its last number
  const st4 = new Map(); let puts4 = 0;
  const kv4 = { async get(k) { return st4.has(k) ? JSON.parse(st4.get(k)) : null; }, async put(k, v) { puts4++; st4.set(k, v); } };
  const each = kvSeqMark(() => kv4, undefined, clock), s4 = new MemStore();
  for (const [tag, n] of [["f", 3], ["g", 2], ["h", 4]]) assert.ok((await acceptSubmission(s4, lookup, await body("alice", files(tag, n)), new Date(), { seqMark: each })).ok);
  assert.deepEqual([puts4, JSON.parse(st4.get(SEQ_MARK_KEY)).seq], [3, 9]);
  s4.receipts = s4.receipts.slice(0, 8);   // one receipt lost: seen
  const lost1 = await acceptSubmission(s4, lookup, await body("alice", { "proofs/zz7.lean": "zz7" }), new Date(), { seqMark: kvSeqMark(() => kv4, undefined, clock) });
  assert.deepEqual([lost1.status, lost1.error], [503, "receipt_log_behind"]);
});

test("the earliest view: one cache key per set of paths and author; a 200-path read is three queries", { skip: !sqlite && "node:sqlite unavailable" }, async () => {
  const k = await earliestCacheKey(["proofs/b.lean", "proofs/a.lean", "proofs/b.lean"], "Alice");
  assert.equal(k, await earliestCacheKey(["proofs/a.lean", "proofs/b.lean"], "alice"));
  assert.notEqual(k, await earliestCacheKey(["proofs/a.lean", "proofs/b.lean"], ""));
  assert.notEqual(k, await earliestCacheKey(["proofs/a.lean"], "alice"));
  assert.ok(k.length < 120 && EARLIEST_TTL >= 15 && EARLIEST_TTL <= 30);
  const db = new sqlite.DatabaseSync(":memory:");
  const inner = d1(db);
  let n = 0;
  const counting = { ...inner, prepare: (sql) => { if (/FROM sub_receipts r JOIN sub_queue q/.test(sql)) n++; return inner.prepare(sql); } };
  const s = new D1SubmitStore(counting);
  await s.init();
  const paths = Array.from({ length: 200 }, (_, i) => `proofs/p${i}.lean`);
  await s.earliestOutstandingAll(paths);
  assert.equal(n, 3);
  n = 0;
  await s.earliestOutstanding(paths, "alice");
  assert.equal(n, 3);
});

// --- review of the door (sitemax/review-door, F2-F6; F1 is covered by the storage reservations above) ---------------

test("door review F2: a key removed from GitHub stops signing within minutes; an emptied list reaches KV", async () => {
  let t = Date.now(), served = ED.pub;
  const store = new Map(), puts = [];
  const kv = { async get(k) { return store.has(k) ? JSON.parse(store.get(k)) : null; }, async put(k, v) { puts.push(JSON.parse(v).keys.length); store.set(k, v); } };
  const keys = githubKeyLookup(() => kv, async () => new Response(served, { status: 200 }), () => t);
  const s = new MemStore();
  assert.equal((await acceptSubmission(s, keys, await body("alice", { "proofs/r1.lean": "1" }), new Date(t))).ok, true);
  served = OTHER.pub;   // the owner swaps the key on GitHub
  t += 11 * 60_000;
  const time = () => new Date(t).toISOString().replace(/\.\d+Z$/, "Z");
  const r = await acceptSubmission(s, keys, await body("alice", { "proofs/r2.lean": "2" }, ED.key, { time: time() }), new Date(t));
  assert.equal(r.error, "key_not_on_github", "a key removed from the account 11 minutes ago still signs");
  // every key removed: the empty list is written to KV, so another isolate (reading KV) refuses it too
  served = "";
  t += 11 * 60_000;
  assert.deepEqual(await keys("alice", true), []);
  assert.equal(puts.at(-1), 0, "an emptied key list was not written to KV");
  const other = githubKeyLookup(() => kv, async () => { throw new Error("GitHub down"); }, () => t + 60_000);
  assert.deepEqual(await other("alice", true), [], "another isolate still serves the removed key from KV");
  // GitHub unreadable: the last copy serves up to 48 hours (documented), then nothing
  const later = githubKeyLookup(() => kv, async () => { throw new Error("GitHub down"); }, () => t + 49 * 3600_000);
  assert.equal(await later("alice", true), null);
  // a handle that never had keys still costs no KV write
  const n0 = puts.length;
  const none = githubKeyLookup(() => kv, async () => new Response("", { status: 404 }), () => t);
  assert.deepEqual(await none("nobody-here", true), []);
  assert.equal(puts.length, n0);
});

test("door review F3: a submission within the limits, as tools/oma.sh sends it, fits the body cap; the cap keeps two requests in memory", async () => {
  const { SUBMIT_BODY_MAX } = await import("../lib/submitcore.ts");
  // ~4 copies of the body per request (bytes, text, parsed strings): two at once must stay under ~80 MB of a 128 MB isolate
  assert.ok(SUBMIT_BODY_MAX * 4 * 2 <= 82_000_000, `a ${SUBMIT_BODY_MAX}-byte cap lets two requests take more than ~80 MB`);
  const lean = "  exact ⟨fun ⟨x, hx⟩ ↦ ⟨x, hx⟩, fun ⟨x, hx⟩ ↦ ⟨x, hx⟩⟩\n  · simp only [← mul_assoc] at h ⊢\n";
  const files = {};
  let total = 0;
  for (let i = 0; total + 1_800_000 <= LIMITS.totalBytes; i++) {
    const c = lean.repeat(Math.floor(1_800_000 / enc.encode(lean).length)); files[`proofs/u${i}.lean`] = c; total += enc.encode(c).length;
  }
  // as tools/oma.sh writes it: json.dump(..., ensure_ascii=False), UTF-8 as is
  const fj = join(dir, "files.json");
  writeFileSync(fj, JSON.stringify(files));
  const py = execFileSync("python3", ["-I", "-c", 'import json,sys; sys.stdout.write(json.dumps({"manifest": "m" * 64000, "signature": "s" * 400, "files": json.load(open(sys.argv[1], encoding="utf-8"))}, ensure_ascii=False))', fj], { encoding: "utf8", maxBuffer: 64e6 });
  const req = new Request("https://x/api/submit", { method: "POST", body: py });
  const got = await readLimited(req, SUBMIT_BODY_MAX);
  assert.notEqual(got, null, `a ${total}-byte submission is ${enc.encode(py).length} bytes of JSON, over the ${SUBMIT_BODY_MAX}-byte cap`);
  assert.deepEqual(JSON.parse(got).files, files);
  // a body read without Content-Length, in small chunks, comes back whole
  const chunks = enc.encode(py), stream = new ReadableStream({ start(c) { for (let o = 0; o < chunks.length; o += 70_001) c.enqueue(chunks.subarray(o, o + 70_001)); c.close(); } });
  assert.equal(await readLimited(new Request("https://x", { method: "POST", body: stream, duplex: "half" }), SUBMIT_BODY_MAX), py);
  // tools/oma.sh keeps UTF-8 in both json.dump calls, and checks the body against the cap before sending
  const oma = readFileSync(new URL("../tools/oma.sh", import.meta.url), "utf8");
  assert.equal((oma.match(/json\.dump\(.*\n?.*ensure_ascii=False\)/g) ?? []).length, 2, "tools/oma.sh's two json.dump calls keep UTF-8 as is");
  assert.match(oma, new RegExp(`OMA_SITE_BODY_MAX:-${SUBMIT_BODY_MAX}\\}`), "tools/oma.sh checks the body against SUBMIT_BODY_MAX");
});

test("door review F4: a security-key (FIDO) signature gets 400 unsupported_key_type with a hint", async () => {
  const u32 = (v) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, v); return b; };
  const str = (b) => { b = typeof b === "string" ? enc.encode(b) : b; return Uint8Array.from([...u32(b.length), ...b]); };
  const cat = (...p) => Uint8Array.from(p.flatMap((x) => [...x]));
  const pk = cat(str("sk-ssh-ed25519@openssh.com"), str(new Uint8Array(32).fill(7)), str("ssh:"));
  const sigBlob = cat(str("sk-ssh-ed25519@openssh.com"), str(new Uint8Array(64)), Uint8Array.of(1), u32(5));   // flags and counter after it
  const raw = cat(enc.encode("SSHSIG"), u32(1), str(pk), str(NAMESPACE), str(""), str("sha512"), str(sigBlob));
  const armored = `-----BEGIN SSH SIGNATURE-----\n${btoa(String.fromCharCode(...raw))}\n-----END SSH SIGNATURE-----\n`;
  const m = await manifest("alice", { "proofs/sk.lean": "sk" });
  let read = 0;
  const r = await acceptSubmission(new MemStore(), async () => { read++; return []; }, { manifest: m, signature: armored, files: { "proofs/sk.lean": "sk" } });
  assert.deepEqual([r.status, r.error, read], [400, "unsupported_key_type", 0], JSON.stringify(r));
  assert.match(r.hint, /Ed25519/);
  // trailing bytes after any other signature format are still malformed
  const bad = cat(str("ssh-ed25519"), str(new Uint8Array(64)), Uint8Array.of(1));
  const raw2 = cat(enc.encode("SSHSIG"), u32(1), str(pk), str(NAMESPACE), str(""), str("sha512"), str(bad));
  assert.throws(() => parseSshSig(`-----BEGIN SSH SIGNATURE-----\n${btoa(String.fromCharCode(...raw2))}\n-----END SSH SIGNATURE-----\n`), /bad_signature/);
});

test("door review F5: the signature is checked against the key it carries before GitHub is read", async () => {
  let fetched = 0;
  const keys = githubKeyLookup(() => null, async () => { fetched++; return new Response(ED.pub, { status: 200 }); });
  const a = await body("someone-else", { "proofs/g.lean": "g" }), b = await body("someone-else", { "proofs/h.lean": "h" });
  const r = await acceptSubmission(new MemStore(), keys, { ...a, signature: b.signature });
  assert.equal(r.error, "bad_signature");
  assert.equal(fetched, 0, "GitHub was read for a request whose signature does not verify");
  // a valid signature by a key not on the account: read, then refused for the key
  const c = await body("someone-else", { "proofs/i.lean": "i" }, OTHER.key);
  assert.equal((await acceptSubmission(new MemStore(), keys, c)).error, "key_not_on_github");
  assert.equal(fetched, 1);
});

test("door review F6b: GET /api/queue?view=earliest accepts any path length (PATH_SHAPE_RE), the door 200 characters", () => {
  const route = readFileSync(new URL("../app/api/queue/route.ts", import.meta.url), "utf8");
  assert.match(route, /paths\.every\(\(p\) => PATH_SHAPE_RE\.test\(p\)\)/, "the queue's read validates paths with PATH_SHAPE_RE");
  assert.doesNotMatch(route, /[^_]PATH_RE\b/, "the queue's read uses the door's PATH_RE (200 characters)");
});

test("door review F6: a file name over 200 characters is refused at the door; reads accept any length", async () => {
  const ok = `proofs/${"a".repeat(200)}.lean`, long = `proofs/${"a".repeat(201)}.lean`;
  assert.equal(parseManifest(await manifest("alice", { [ok]: "x" })).files[0].path, ok);
  const lm = await manifest("alice", { [long]: "x" });
  assert.throws(() => parseManifest(lm), /bad_path/);
  const { PATH_SHAPE_RE } = await import("../lib/submitcore.ts");
  assert.ok(PATH_SHAPE_RE.test(long));
});

// --- review of the queue (sitemax/review-queue, B1 and B2; B3 is in tests/test_site_batch.sh, 3c) --------------------

test("queue review B1: a lease that lapses is not a failed attempt; a lapsing submission is claimed alone, then quarantined until a maintainer releases it", { skip: !sqlite && "node:sqlite unavailable" }, async () => {
  assert.deepEqual([LAPSES_ALONE, LAPSES_ALONE_MAX], [2, 2]);
  const db = new sqlite.DatabaseSync(":memory:");
  const s = new D1SubmitStore(d1(db));
  const t0 = new Date();
  // x: a submission that kills the runner; y and z: honest ones, claimed with it at first
  const x = await acceptSubmission(s, lookup, await body("alice", { "proofs/lapse.lean": "lapse" }), t0, { live: true });
  const y = await acceptSubmission(s, lookup, await body("bob", { "proofs/y.lean": "y" }, OTHER.key), t0, { live: true });
  const z = await acceptSubmission(s, lookup, await body("bob", { "proofs/z.lean": "z" }, OTHER.key), t0, { live: true });
  const [sx, sy, sz] = [x, y, z].map((r) => r.receipts[0].seq);
  const st = (q) => ({ ...db.prepare("SELECT state, attempts, reason FROM sub_queue WHERE seq = ?").get(q) });
  let at = t0, k = 0;
  const claim = async (later = true) => { if (later) at = new Date(at.getTime() + 2 * 3600_000); const c = `claimlapse${k++}`; return [c, (await s.claim(10, 8e6, c, 3600, at, FAR)).map((f) => f.seq)]; };
  // 1 lapse: claimed again as before, with the others, and not an attempt
  let [c, got] = await claim();
  assert.deepEqual(got, [sx, sy, sz]);
  [c, got] = await claim();   // (the first claim's lease ran out: its job died)
  assert.deepEqual(got, [sx, sy, sz], "after one lapse the files are claimed again together");
  assert.equal(st(sx).attempts, 1, "a lapsed lease counted as an attempt");
  // each lapse is a "mark" keep, from its first: the claim's order and the 96 h backstop see it
  assert.deepEqual({ ...db.prepare("SELECT n, kept, first_at FROM sub_keeps WHERE seq = ?").get(sx) }, { n: 0, kept: 1, first_at: new Date(t0.getTime() + 4 * 3600_000).toISOString() });
  // a checker fault after it: back in the queue (one fault, not a lapse plus a fault)
  assert.deepEqual(await s.report(c, [{ seq: sz, outcome: "fault", reason: "sandbox unavailable" }], at), [{ seq: sz, ok: true }]);
  assert.equal(st(sz).state, "queued");
  // the second lapse (x and y were in the lapsed claim): each claimed ALONE from now on, nothing else in its claim
  [c, got] = await claim();
  assert.deepEqual(got, [sx], "a submission lapsed twice is claimed alone");
  const [cy, gy] = await claim(false);   // (at the same time: x's claim still runs)
  assert.deepEqual(gy, [sy], "and so is every other one that lapsed twice, each in its own claim");
  assert.deepEqual(await s.report(cy, [{ seq: sy, outcome: "landed", sha: "e".repeat(40) }], at), [{ seq: sy, ok: true }]);
  const [cz, gz] = await claim(false);
  assert.deepEqual(gz, [sz], "a submission that lapsed once is claimed as before");
  assert.deepEqual(await s.report(cz, [{ seq: sz, outcome: "landed", sha: "e".repeat(40) }], at), [{ seq: sz, ok: true }]);
  // x's alone claims lapse twice: quarantined, never claimed again, its path claim released
  [c, got] = await claim();
  assert.deepEqual(got, [sx], "claimed alone again after its first lapse alone");
  [c, got] = await claim();
  assert.deepEqual(got, [], "a submission whose claims lapsed twice while alone was claimed again");
  assert.equal(st(sx).state, "quarantined");
  assert.match(st(sx).reason, /quarantined/);
  [c, got] = await claim();
  assert.deepEqual(got, []);
  // visible as such (the view /r/<seq> and /api/submissions/<id> show); y and z unaffected
  const view = (await s.submission(x.submission)).receipts.find((r) => r.seq === sx);
  assert.equal(view.state, "quarantined");
  assert.match(view.reason, /maintainer/);
  assert.deepEqual([st(sy).state, st(sz).state], ["landed", "landed"]);
  // parked, not holding anyone back: out of the filing order, and its file receivable from another author
  assert.equal((await s.earliestOutstanding(["proofs/lapse.lean"], "carol")).get("proofs/lapse.lean"), undefined);
  const copy = await acceptSubmission(s, lookup, await body("bob", { "proofs/lapse.lean": "lapse" }, OTHER.key, { time: at.toISOString().replace(/\.\d+Z$/, "Z") }), at, { live: true });
  assert.deepEqual([copy.receipts?.length, copy.rejected], [1, []], `a quarantined receipt still holds its path claim: ${JSON.stringify(copy)}`);
  [c, got] = await claim();
  assert.deepEqual(got, [copy.receipts[0].seq], "a later receipt at the quarantined receipt's path is held back by it");
  assert.deepEqual(await s.report(c, [{ seq: copy.receipts[0].seq, outcome: "rejected", reason: "x" }], at), [{ seq: copy.receipts[0].seq, ok: true }]);
  // the backstops leave it parked
  at = new Date(at.getTime() + 30 * 86_400_000);
  [c, got] = await claim();
  assert.equal(st(sx).state, "quarantined");
  // a maintainer's release (POST /api/queue {action: "release", seq}): claimable again, with others (lapses forgotten)
  assert.deepEqual(await s.releaseQuarantine(sy, at), [], "only a quarantined receipt is released");
  assert.deepEqual(await s.releaseQuarantine(sx, at), [sx]);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sub_keeps WHERE seq = ?").get(sx).n, 0, "a release left the lapses' keeps (the backstop would end it at once)");
  assert.equal(st(sx).state, "queued");
  const w = await acceptSubmission(s, lookup, await body("bob", { "proofs/w.lean": "w" }, OTHER.key, { time: at.toISOString().replace(/\.\d+Z$/, "Z") }), at, { live: true });
  [c, got] = await claim();
  assert.deepEqual(got, [sx, w.receipts[0].seq], "a released receipt is claimed again, with others");
  assert.equal((await s.submission(x.submission)).receipts[0].state, "queued");
  // tools/site_batch.sh counts a blocked file's week from its first claim (the claims listed with it): neither its
  // lapses nor its release from quarantine forget an earlier claim, so neither starts its week again
  const again = (await s.claim(10, 8e6, c, 3600, at, FAR)).find((f) => f.seq === sx);
  for (const k of ["claimlapse0", "claimlapse1", "claimlapse2", c]) {
    assert.ok(again.claims.includes(k), `claim ${k} forgotten after lapses and a release: ${JSON.stringify(again.claims)}`);
  }
});

test("queue review N2: a lapse is a keep: a receipt whose claims keep lapsing, never landed, ends at the 96 h backstop", { skip: !sqlite && "node:sqlite unavailable" }, async () => {
  const db = new sqlite.DatabaseSync(":memory:");
  const s = new D1SubmitStore(d1(db));
  const t0 = new Date();
  const x = await acceptSubmission(s, lookup, await body("alice", { "proofs/n2.lean": "n2" }), t0, { live: true });
  const sx = x.receipts[0].seq;
  assert.deepEqual((await s.claim(10, 8e6, "claimn2aaaa", 3600, t0, FAR)).map((f) => f.seq), [sx]);
  // its job dies; the next claim (2 h later) finds the lapse: a keep from then
  const t1 = new Date(t0.getTime() + 2 * 3600_000);
  assert.deepEqual((await s.claim(10, 8e6, "claimn2bbbb", 3600, t1, FAR)).map((f) => f.seq), [sx]);
  assert.equal(db.prepare("SELECT first_at FROM sub_keeps WHERE seq = ?").get(sx).first_at, t1.toISOString());
  // deferred since (an earlier pull request, say), never landed: KEEP_MAX_HOURS after the lapse, rejected
  await s.report("claimn2bbbb", [{ seq: sx, outcome: "defer", reason: "an earlier pull request", retryAt: t1.toISOString() }], t1);
  assert.deepEqual(await s.claim(10, 8e6, "claimn2cccc", 3600, new Date(t1.getTime() + (KEEP_MAX_HOURS - 1) * 3600_000), "2000-01-01T00:00:00Z"), []);
  assert.equal(db.prepare("SELECT state FROM sub_queue WHERE seq = ?").get(sx).state, "queued");
  assert.deepEqual(await s.claim(10, 8e6, "claimn2dddd", 3600, new Date(t1.getTime() + (KEEP_MAX_HOURS + 1) * 3600_000), FAR), []);
  const row = db.prepare("SELECT state, reason FROM sub_queue WHERE seq = ?").get(sx);
  assert.equal(row.state, "rejected");
  assert.match(row.reason, /not landed within 96 hours/);
});

test("queue review B2: receipt times never go back along the chain (a slow request committed after a faster one)", { skip: !sqlite && "node:sqlite unavailable" }, async () => {
  const db = new sqlite.DatabaseSync(":memory:");
  const s = new D1SubmitStore(d1(db));
  const t12 = new Date(), t10 = new Date(t12.getTime() - 2000);
  // bob's request arrived at t12 and was receipted first; alice's arrived at t10 but was slower (GitHub's key list,
  // hashing, a moved chain) and is receipted after it
  const b = await acceptSubmission(s, lookup, await body("bob", { "proofs/m.lean": "bob" }, OTHER.key), t12, { live: true });
  const a = await acceptSubmission(s, lookup, await body("alice", { "proofs/m.lean": "alice" }), t10, { live: true });
  assert.ok(a.ok && b.ok, JSON.stringify([a, b]));
  const rs = await s.receiptsAfter(0, 10);
  assert.deepEqual(rs.map((r) => r.handle), ["bob", "alice"]);
  assert.ok(rs[1].receivedAt >= rs[0].receivedAt, `receipt ${rs[1].seq} at ${rs[1].receivedAt} before receipt ${rs[0].seq} at ${rs[0].receivedAt}`);
  // so the earliest outstanding receipt of a path (by number: the batch job's order) is also the earliest by time (the
  // order the merger and the batches compare with a pull request's opening time)
  const e = (await s.earliestOutstanding(["proofs/m.lean"], "carol")).get("proofs/m.lean");
  assert.equal(e.receivedAt, rs.map((r) => r.receivedAt).sort()[0]);
  assert.equal(await verifyChain(rs), true);
});

// --- review of landing and credit (sitemax/review-landing, 4) --------------------------------------------------------

test("landing review 4: a credit the ledger refused for good is recorded as such and never owed again", { skip: !sqlite && "node:sqlite unavailable" }, async () => {
  assert.deepEqual(parseCredits([{ seq: 4, credit: "refused" }, { seq: 5, credit: "paid" }]), [{ seq: 4, credit: "refused" }]);
  const db = new sqlite.DatabaseSync(":memory:");
  const s = new D1SubmitStore(d1(db));
  const t0 = new Date();
  const a = await acceptSubmission(s, lookup, await body("alice", { "statements/r1.lean": "sr1", "statements/r2.lean": "sr2" }), t0, { live: true });
  assert.ok(a.ok);
  assert.equal((await s.claim(10, 8e6, "claimrefuse", 3600, t0, FAR)).length, 2);
  await s.report("claimrefuse", a.receipts.map((r) => ({ seq: r.seq, outcome: "landed", sha: "c".repeat(40) })), t0);
  const [r1, r2] = a.receipts.map((r) => r.seq);
  assert.equal(await s.credit(parseCredits([{ seq: r1, credit: "refused" }, { seq: r2, credit: "owed" }]), t0), 2);
  // owed comes back in two hours; refused never
  assert.deepEqual((await s.owed(new Date(t0.getTime() + 30 * 86400_000), 100)).map((f) => f.seq), [r2]);
  assert.deepEqual({ ...db.prepare("SELECT credit, credit_due FROM sub_queue WHERE seq = ?").get(r1) }, { credit: "refused", credit_due: null });
});

test("the D1 store: the one-time fills of sub_taken and sub_claim_files run only while their table is empty", { skip: !sqlite && "node:sqlite unavailable" }, async () => {
  const db = new sqlite.DatabaseSync(":memory:");
  const s = new D1SubmitStore(d1(db));
  const r = await acceptSubmission(s, lookup, await body("alice", { "proofs/fill.lean": "fill" }), new Date(), { live: true });
  assert.equal(r.ok, true, JSON.stringify(r));
  db.prepare("UPDATE sub_queue SET claim = 'c-fill' WHERE seq = ?").run(r.receipts[0].seq);
  // an isolate starting on a database whose tables are filled: no fill statement runs
  const seen = [];
  const spy = (inner) => ({ ...inner, prepare: (sql) => { seen.push(sql); return inner.prepare(sql); } });
  db.exec("INSERT OR IGNORE INTO sub_claim_files (claim, seq) SELECT claim, seq FROM sub_queue WHERE claim IS NOT NULL");
  await new D1SubmitStore(spy(d1(db))).init();
  assert.equal(seen.filter((q) => /^INSERT OR IGNORE INTO sub_(taken|claim_files)/.test(q)).length, 0, "a fill ran on filled tables");
  // empty tables (a database from before them): both are filled once, as before
  db.exec("DELETE FROM sub_taken; DELETE FROM sub_claim_files");
  await new D1SubmitStore(d1(db)).init();
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sub_taken WHERE path = 'proofs/fill.lean'").get().n, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sub_claim_files WHERE claim = 'c-fill'").get().n, 1);
});
test("the queue: a submission over the share kept only by its claims' lapses is tried again before the backstop, fresh ones waiting (4 Dec, receipt 6024)", { skip: !sqlite && "node:sqlite unavailable" }, async () => {
  const db = new sqlite.DatabaseSync(":memory:");
  const s = new D1SubmitStore(d1(db));
  const t0 = new Date(), H = (h) => new Date(t0.getTime() + h * 3600_000);
  keysOf.carol = OTHER.pub;
  const files = {}; for (let j = 0; j < 40; j++) files[`statements/lx${j}.lean`] = `lapsed ${j}`;
  const a = await acceptSubmission(s, lookup, await body("alice", files), t0, { live: true });
  const al = new Set(a.receipts.map((r) => r.seq));
  // its claim lapses (the job died: no report); the next claim's sweep keeps its files ("mark") and counts the lapse
  const c0 = await s.claim(100, 8e6, "claimlx0", 3600, t0, FAR);
  assert.equal(c0.filter((f) => al.has(f.seq)).length, 40);
  // fresh single-file submissions from another author, received before that keep, deferred every claim (filing order)
  const cl = [];
  for (let j = 0; j < 40; j++) cl.push((await acceptSubmission(s, lookup, await body("carol", { [`statements/cx${j}.lean`]: `c${j}` }, OTHER.key), t0, { live: true })).receipts[0].seq);
  db.exec(`UPDATE sub_receipts SET received_at = '${H(-1).toISOString()}' WHERE seq IN (${cl.join(",")})`);
  const claimAt = async (id, h) => { const g = await s.claim(10, 8e6, id, 3600, H(h), FAR); await s.report(id, g.map((f) => al.has(f.seq)
    ? { seq: f.seq, outcome: "landed", sha: "e".repeat(40) } : { seq: f.seq, outcome: "defer", retryAt: H(h).toISOString(), reason: "an earlier open pull request" }), H(h)); return g; };
  await claimAt("claimlx1", 1.5);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM sub_keeps WHERE seq IN (${[...al].join(",")})`).get().n, 40, "the lapse kept its files");
  // within CLAIM_STARVE_OVERDUE_HOURS of its first keep: still behind the fresh ones that waited longer (as before)
  const mid = await claimAt("claimlx2", 26);
  assert.equal(mid.filter((f) => al.has(f.seq)).length, 0, "not ahead of fresh submissions that waited longer, yet");
  // after: the starvation guard takes it, whole, long before the backstop (KEEP_MAX_HOURS from its first keep)
  const late = await claimAt("claimlx3", 49.6);
  assert.equal(late.filter((f) => al.has(f.seq)).length, 40, "an overdue starved submission is tried again");
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM sub_queue WHERE state = 'landed' AND seq IN (${[...al].join(",")})`).get().n, 40);
});

// --- consent and declarations (private): the optional block beside the manifest, bound by its SHA-256 ---------------
import {
  DECLARATIONS_HEADER, DECLARATIONS_MAX, MODELS, HARNESSES, normalizeDeclared, parseDeclarations, readDeclarations, termsPolicy,
  termsRefusal, declarationsAbout, PROTOCOL,
} from "../lib/submitcore.ts";
const SALT = "0123456789abcdef0123456789abcdef";
const block = (lines, salt = SALT) => [DECLARATIONS_HEADER, `salt ${salt}`, ...lines].join("\n") + "\n";
/** A signed submission whose manifest names a declarations block (the line right after the consent), as tools/oma.sh
 * sends it; `raw` replaces the block sent, `digest` the hash signed. */
async function declaredBody(handle, files, lines, { key = ED.key, raw, digest, salt, ...opts } = {}) {
  const b = block(lines, salt ?? (await sha256hex(String(Math.random()))).slice(0, 32));
  const m = (await manifest(handle, files, opts)).replace(/^(consent .*)$/m, `$1\ndeclarations ${digest ?? await sha256hex(b)}`);
  return { manifest: m, signature: sign(key, m), files, declarations: raw ?? b };
}

test("declarations: a manifest without the line parses exactly as before; the line goes once, after the consent, before the files", async () => {
  const old = await manifest("alice", { "proofs/a.lean": "x", "statements/a.lean": "y" });
  const p = parseManifest(old);
  assert.deepEqual(Object.keys(p), ["handle", "agent", "model", "time", "nonce", "files"], "a v1 manifest's parse gained a key");
  const h = "a".repeat(64);
  const withLine = old.replace(/^(consent .*)$/m, `$1\ndeclarations ${h}`);
  assert.equal(parseManifest(withLine).declarations, h);
  assert.deepEqual(parseManifest(withLine).files, p.files);
  const lines = withLine.trimEnd().split("\n");
  // anywhere else, twice, or not 64 lowercase hex digits: not the format
  assert.throws(() => parseManifest([...lines.slice(0, 7), lines[8], lines[7], lines[9]].join("\n") + "\n"), /bad_manifest/);
  assert.throws(() => parseManifest(old.trimEnd() + `\ndeclarations ${h}\n`), /bad_manifest/);
  assert.throws(() => parseManifest(withLine.replace(/^(declarations .*)$/m, "$1\n$1")), /bad_manifest/);
  assert.throws(() => parseManifest(old.replace(/^(consent .*)$/m, `$1\ndeclarations ${"A".repeat(64)}`)), /bad_manifest/);
  assert.throws(() => parseManifest(old.replace(/^(consent .*)$/m, "$1\ndeclarations ")), /bad_manifest/);
  // the protocol GET /api/submit serves lists the optional line in its place
  const at = PROTOCOL.manifest.findIndex((l) => l.startsWith("declarations "));
  assert.ok(at > 0 && PROTOCOL.manifest[at - 1].startsWith("consent ") && PROTOCOL.manifest[at + 1].startsWith("file "));
});

test("declarations: a model or harness maps to its list's id in any spelling; anything else is other:<text>, never refused", () => {
  const model = (v) => normalizeDeclared("model", v), harness = (v) => normalizeDeclared("harness", v);
  for (const v of ["claude-opus-5-5", "Claude Opus 5.5", "claude-opus-5-5[1m]", "anthropic/claude-opus-5.5", "opus 5.5", "claude-5-5-opus"]) assert.equal(model(v), "claude-opus-5-5", v);
  assert.equal(model("us.anthropic.claude-opus-4-5-20251101-v1:0"), "claude-opus-4-5");
  assert.equal(model("Claude Sonnet 4.5 (thinking)"), "claude-sonnet-4-5");
  for (const v of ["GPT-5.5", "gpt5.5", "gpt-5.5 xhigh", "openai/gpt-5.5"]) assert.equal(model(v), "gpt-5.5", v);
  assert.equal(model("GPT 6.2 Sol"), "gpt-6.2-sol");
  assert.equal(model("gemini 4 neon"), "gemini-4-neon");
  assert.equal(model("Gemini-2.5-Pro-preview-06-05"), "gemini-2.5-pro");
  assert.equal(model("openai/o3"), "o3");
  // off the list: kept, as other:<text> (lowercase, safe characters, bounded); nothing declared: null
  assert.equal(model("GPT-6 Astra Lean dispro"), "other:gpt-6-astra-lean-dispro");
  assert.equal(model("gpt-5.2 pro"), "other:gpt-5.2-pro");
  assert.equal(model("other:My Model! <script>"), "other:my-model-script");
  assert.equal(model("x".repeat(500)), "other:" + "x".repeat(64));
  assert.equal(model("a\u00e9\u2200b\tc"), "other:abc");   // (printable ASCII only)
  for (const v of ["", "unknown", "Not stated", "n/a", "none", "-", "other:", "other:!!!"]) assert.equal(model(v), null, v);
  for (const v of ["claude-code", "Claude Code", "claude"]) assert.equal(harness(v), "claude-code", v);
  for (const v of ["codex", "Codex CLI", "codex-cli"]) assert.equal(harness(v), "codex-cli", v);
  assert.equal(harness("Gemini CLI"), "gemini-cli");
  assert.equal(harness("copilot"), "github-copilot");
  assert.equal(harness("my bash loop"), "other:my-bash-loop");
  // every id of the lists maps to itself, and the lists' ids are safe as stored
  for (const id of MODELS) assert.equal(model(id), id);
  for (const id of HARNESSES) assert.equal(harness(id), id);
  for (const id of [...MODELS, ...HARNESSES]) assert.match(id, /^[a-z0-9][a-z0-9._-]*$/);
});

test("declarations: the block's values (terms, model, harness, telemetry for the manifest's files only, bounded); unknown lines ignored", () => {
  const paths = ["proofs/a.lean", "proofs/b.lean"];
  const d = parseDeclarations(block([
    "terms 2026-12-01", "model Claude Opus 5.5", "harness codex", "telemetry proofs/a.lean 3600 4 120000",
    "telemetry proofs/b.lean - 2 -", "telemetry proofs/zzz.lean 1 1 1", "telemetry proofs/a.lean 1 1 1", "colour blue", "model gpt-5.5",
  ]), paths);
  assert.deepEqual(d, {
    terms: "2026-12-01", model: "claude-opus-5-5", harness: "codex-cli",
    telemetry: [{ path: "proofs/a.lean", seconds: 3600, checks: 4, tokens: 120000 }, { path: "proofs/b.lean", seconds: null, checks: 2, tokens: null }],
  });
  // bad values are dropped, not refused: a terms version with a space, numbers out of range or not numbers
  const bad = parseDeclarations(block(["terms not a version", "telemetry proofs/a.lean 999999999999 -3 x", "telemetry proofs/b.lean 1 2"]), paths);
  assert.deepEqual(bad, { terms: null, model: null, harness: null, telemetry: [] });
  assert.deepEqual(parseDeclarations(block([]), paths), { terms: null, model: null, harness: null, telemetry: [] });
  // not a declarations block: refused
  assert.throws(() => parseDeclarations(block([]).replace(DECLARATIONS_HEADER, "lefttosolve declarations v2"), paths), /bad_declarations/);
  assert.throws(() => parseDeclarations(`${DECLARATIONS_HEADER}\nmodel x\n`, paths), /bad_declarations/);
  assert.throws(() => parseDeclarations(block([]).replace(SALT, "short"), paths), /bad_declarations/);
  assert.throws(() => parseDeclarations(block([]).trimEnd(), paths), /bad_declarations/);
  assert.throws(() => parseDeclarations(block(["x " + "y".repeat(DECLARATIONS_MAX)]), paths), /declarations_too_large/);
});

test("declarations: stored with the submission, never echoed; an old client's manifest is received exactly as before", async () => {
  const s = new MemStore();
  // an old client: no line, no block; the same answer as ever, nothing declared
  const old = await acceptSubmission(s, lookup, await body("alice", { "proofs/o.lean": "o" }));
  assert.deepEqual(Object.keys(old).sort(), ["mode", "ok", "receipts", "rejected", "status", "submission"]);
  assert.equal(s.subs[0].declared, undefined);
  const oldBytes = s.reserved.get(old.submission).bytes;
  // a new one: the block is read, bound to the signed manifest by its hash, and kept with the submission
  const files = { "proofs/n.lean": "n" };
  const b = await declaredBody("alice", files, ["terms 2026-12-01", "model opus 5.5", "harness Claude Code", "telemetry proofs/n.lean 600 3 -"]);
  const r = await acceptSubmission(s, lookup, b);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.declared, true);
  assert.equal(JSON.stringify(r).includes("opus"), false, "the answer echoes a declared value");
  const kept = s.subs[1].declared;
  assert.deepEqual({ ...kept, block: undefined }, {
    terms: "2026-12-01", model: "claude-opus-5-5", harness: "claude-code", telemetry: [{ path: "proofs/n.lean", seconds: 600, checks: 3, tokens: null }],
    digest: await sha256hex(b.declarations), block: undefined,
  });
  assert.equal(kept.block, b.declarations);
  // what is public about it: the receipt line is the same canonical line as ever (no declared value, no salt, no hash)
  const line = receiptLine(s.receipts.at(-1));
  assert.match(line, /^r1 \d+ \S+ alice proofs\/n\.lean [0-9a-f]{40} [0-9a-f]{64} [0-9a-f]{24} [0-9a-f]{64} [0-9a-f]{64}$/);
  assert.equal(await verifyChain(s.receipts), true);
  // the manifest (published) names the block's hash only: the salt keeps the hash from telling what was declared
  assert.equal(b.manifest.includes("opus") || b.manifest.includes("2026-12-01") || b.manifest.includes("salt"), false);
  assert.notEqual(await sha256hex(block(["model opus 5.5"], "1".repeat(32))), await sha256hex(block(["model opus 5.5"], "2".repeat(32))));
  // the reservation counts the block too
  assert.ok(s.reserved.get(r.submission).bytes >= oldBytes + 2 * enc.encode(b.declarations).length - 200, "the block's bytes are not reserved");
  // refused, with nothing stored and no nonce spent: a block that is not the one signed, a line with no block, not a block
  const n0 = [s.subs.length, s.nonces.size, s.receipts.length];
  const swapped = await declaredBody("alice", { "proofs/m.lean": "m" }, ["model gpt-5.5"]);
  const out1 = await acceptSubmission(s, lookup, { ...swapped, declarations: swapped.declarations.replace("gpt-5.5", "gpt-6") });
  assert.deepEqual([out1.status, out1.error], [400, "declarations_mismatch"]);
  const out2 = await acceptSubmission(s, lookup, { ...swapped, declarations: undefined });
  assert.deepEqual([out2.status, out2.error], [400, "declarations_missing"]);
  const notBlock = "hello\n";
  const out3 = await acceptSubmission(s, lookup, await declaredBody("alice", { "proofs/m.lean": "m" }, [], { raw: notBlock, digest: await sha256hex(notBlock) }));
  assert.deepEqual([out3.status, out3.error], [400, "bad_declarations"]);
  assert.deepEqual([s.subs.length, s.nonces.size, s.receipts.length], n0);
  // the same request, sent right: received (the refusals spent nothing)
  assert.equal((await acceptSubmission(s, lookup, swapped)).ok, true);
  // a block a v1 manifest does not name is not signed: not read, not stored, and the files are received as before
  const unsigned = await acceptSubmission(s, lookup, { ...(await body("alice", { "proofs/u.lean": "u" })), declarations: block(["model gpt-5.5"]) });
  assert.equal(unsigned.ok, true);
  assert.equal(unsigned.declared, undefined);
  assert.equal(s.subs.at(-1).declared, undefined);
});

test("terms: in force only with a well-formed SUBMIT_TERMS_VERSION, required only with SUBMIT_TERMS_REQUIRED=1; the refusal names the version and /terms", async () => {
  for (const v of [undefined, "", " ", "none", "not a version", "x".repeat(40)]) assert.equal(termsPolicy(v, "1"), null, String(v));
  assert.deepEqual(termsPolicy("2026-12-01", "1", "https://lefttosolve.com/terms"), { version: "2026-12-01", required: true, url: "https://lefttosolve.com/terms" });
  assert.equal(termsPolicy("2026-12-01", "0").required, false);
  assert.equal(termsPolicy("2026-12-01", undefined).required, false);
  assert.deepEqual(termsPolicy(3, 1), { version: "3", required: true, url: "/terms" });   // (a Worker variable may come as a number)
  const t = termsPolicy("2026-12-01", "1", "https://lefttosolve.com/terms");
  assert.equal(termsRefusal(null, null), null);
  assert.equal(termsRefusal(null, { ...t, required: false }), null);
  const s = new MemStore();
  let looked = 0;
  const spy = async (h) => { looked++; return lookup(h); };
  // required: an old client's manifest, or a block without the version in force, is refused before anything costs
  const old = await acceptSubmission(s, spy, await body("alice", { "proofs/t1.lean": "t1" }), new Date(), { terms: t });
  assert.deepEqual([old.status, old.error], [403, "terms_required"]);
  assert.match(old.hint, /version 2026-12-01/);
  assert.match(old.hint, /https:\/\/lefttosolve\.com\/terms/);
  assert.match(old.hint, /OMA_TERMS=2026-12-01/);
  const stale = await acceptSubmission(s, spy, await declaredBody("alice", { "proofs/t1.lean": "t1" }, ["terms 2026-01-01"]), new Date(), { terms: t });
  assert.deepEqual([stale.status, stale.error], [403, "terms_required"]);
  assert.match(stale.hint, /you accepted version 2026-01-01/);
  const none = await acceptSubmission(s, spy, await declaredBody("alice", { "proofs/t1.lean": "t1" }, ["model gpt-5.5"]), new Date(), { terms: t });
  assert.equal(none.error, "terms_required");
  assert.deepEqual([looked, s.subs.length, s.nonces.size, s.reserved.size], [0, 0, 0, 0], "a refusal for the terms looked up a key or stored something");
  // the version in force: received, the acceptance stored with the submission
  const ok = await acceptSubmission(s, spy, await declaredBody("alice", { "proofs/t1.lean": "t1" }, ["terms 2026-12-01"]), new Date(), { terms: t });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(s.subs[0].declared.terms, "2026-12-01");
  // not required: anything goes, as before; an accepted version, current or not, is stored as declared
  const free = { ...t, required: false };
  assert.equal((await acceptSubmission(s, lookup, await body("alice", { "proofs/t2.lean": "t2" }), new Date(), { terms: free })).ok, true);
  assert.equal((await acceptSubmission(s, lookup, await declaredBody("alice", { "proofs/t3.lean": "t3" }, ["terms 2026-01-01"]), new Date(), { terms: free })).ok, true);
  assert.equal(s.subs.at(-1).declared.terms, "2026-01-01");
  assert.equal((await acceptSubmission(s, lookup, await body("alice", { "proofs/t4.lean": "t4" }), new Date(), { terms: null })).ok, true);
});

test("declarations, GET /api/submit: the format, whether the site takes the block, the lists and the terms in force", () => {
  const off = declarationsAbout(false, null);
  assert.equal(off.declarations.enabled, false);
  assert.equal(off.declarations.version, 1);
  assert.equal(off.terms, null);
  assert.deepEqual(off.declarations.models, MODELS);
  assert.deepEqual(off.declarations.harnesses, HARNESSES);
  assert.equal(off.declarations.block[0], DECLARATIONS_HEADER);
  const on = declarationsAbout(true, termsPolicy("2026-12-01", "1", "https://lefttosolve.com/terms"));
  assert.equal(on.declarations.enabled, true);
  assert.deepEqual({ ...on.terms, accept: undefined }, { version: "2026-12-01", required: true, read: "https://lefttosolve.com/terms", accept: undefined });
  assert.match(on.terms.accept, /OMA_TERMS=2026-12-01/);
});

test("declarations, D1 store: kept in sub_private with the submission or not at all; no public read shows them", { skip: !sqlite && "node:sqlite unavailable" }, async () => {
  const db = new sqlite.DatabaseSync(":memory:");
  const s = new D1SubmitStore(d1(db));
  const old = await acceptSubmission(s, lookup, await body("alice", { "proofs/v1.lean": "v1" }), new Date(), { live: true });
  assert.equal(old.ok, true);
  assert.equal(await s.declared(old.submission), null, "a v1 manifest got a private row");
  const salt = "fedcba9876543210fedcba9876543210";
  const b = await declaredBody("alice", { "proofs/v2.lean": "v2", "statements/v2.lean": "s2" },
    ["terms terms-v7", "model GPT 6.2 Sol", "harness Codex", "telemetry proofs/v2.lean 4242 7 99000"], { salt });
  const r = await acceptSubmission(s, lookup, b, new Date(), { live: true });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(await s.declared(r.submission), {
    terms: "terms-v7", model: "gpt-6.2-sol", harness: "codex-cli", telemetry: [{ path: "proofs/v2.lean", seconds: 4242, checks: 7, tokens: 99000 }],
    digest: await sha256hex(b.declarations),
  });
  assert.equal(db.prepare("SELECT block FROM sub_private WHERE id = ?").get(r.submission).block, b.declarations);
  // the public reads: the submission view, the receipts, and what the batch job claims; none carries a declared value
  // (numbers are not searched for: a hash or the signature's base64 may hold the same digits)
  const secrets = [salt, "terms-v7", "gpt-6.2-sol", "GPT 6.2 Sol", "codex", "telemetry", "harness", '"seconds"', '"tokens"'];
  const view = await s.submission(r.submission);
  const pub = JSON.stringify([view, await s.receiptsAfter(0, 100), await s.claim(10, 8e6, "c-decl", 600, new Date(), FAR)]);
  for (const x of secrets) assert.equal(pub.includes(x), false, `a public read shows ${x}`);
  // ...and the signed manifest it publishes still checks against the sender's key, its declarations line a bare hash
  assert.match(view.manifest, new RegExp(`^declarations ${await sha256hex(b.declarations)}$`, "m"));
  const signed = join(dir, "declared.manifest");
  writeFileSync(signed, view.manifest); writeFileSync(signed + ".sig", view.signature);
  writeFileSync(join(dir, "allowed-decl"), `alice ${keysOf.alice.split("\n")[0]}\n`);
  execFileSync("ssh-keygen", ["-Y", "verify", "-f", join(dir, "allowed-decl"), "-I", "alice", "-n", NAMESPACE, "-s", signed + ".sig"], { input: readFileSync(signed) });
  assert.equal(await verifyChain(await s.receiptsAfter(0, 100)), true);
  // a refused commit (the chain moved) writes no private row either
  const h = await s.head();
  const sub = { id: "d".repeat(24), handle: "alice", receivedAt: new Date().toISOString(), agent: "", model: "", manifest: "", signature: "", keyType: "ssh-ed25519",
    files: 1, accepted: 1, state: "shadow", rejected: [], declared: { terms: null, model: "o3", harness: null, telemetry: [], digest: "e".repeat(64), block: "b" } };
  const hold = { key: sub.id, token: "t".repeat(32) };
  assert.equal(await s.reserve("alice", hold, 10, new Date(), reserveLimits()), "ok");
  db.prepare("INSERT INTO sub_receipts VALUES (?, 'x', 'z', 'proofs/z.lean', ?, ?, 'zz', 'd', ?, ?)").run(h.seq + 1, "0".repeat(40), "1".repeat(64), h.hash, "2".repeat(64));
  assert.equal(await s.commit(sub, "8".repeat(32), [{ seq: h.seq + 1, receivedAt: sub.receivedAt, handle: "alice", path: "proofs/w.lean", gitBlob: "0".repeat(40), sha256: "3".repeat(64), submission: sub.id, sigDigest: "d", prevHash: h.hash, entryHash: "4".repeat(64) }],
    { sinceHour: "2000-01-01T00:00:00Z", sinceDay: "2000-01-01T00:00:00Z", perHour: 60, perDay: 5000 }, [], hold), "conflict");
  assert.equal(await s.declared(sub.id), null, "a refused commit stored its declarations");
  // an existing database (made before the table) gets it at the next start
  db.exec("DROP TABLE sub_private");
  assert.equal((await acceptSubmission(new D1SubmitStore(d1(db)), lookup, await declaredBody("alice", { "proofs/v3.lean": "v3" }, ["model o3"]))).ok, true);
  assert.equal(db.prepare("SELECT model FROM sub_private").get().model, "o3");
});
