/**
 * The submissions store in D1 (its own database, binding SUBMISSIONS): content-addressed files, submissions, nonces and
 * the append-only receipt chain (lib/submitcore.ts). No Workers imports, so tests run it against node:sqlite.
 * The schema is created on first use (CREATE ... IF NOT EXISTS), once per isolate.
 */
import type {
  Blob, CommitLimits, CreditReceipt, CreditState, DeclaredValues, Hold, QueueFile, QueueResult, QueueStore, Receipt, ReserveLimits, ReserveResult,
  SubmissionRow, SubmitStore,
} from "@/lib/submitcore";

/** The part of the D1 API this store uses. */
export interface D1Like {
  prepare(sql: string): D1Stmt;
  batch(stmts: D1Stmt[]): Promise<unknown[]>;
}
export interface D1Stmt {
  bind(...args: unknown[]): D1Stmt;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<unknown>;
}

export const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS sub_receipts (seq INTEGER PRIMARY KEY, received_at TEXT NOT NULL, handle TEXT NOT NULL, path TEXT NOT NULL,
     git_blob TEXT NOT NULL, sha256 TEXT NOT NULL, submission TEXT NOT NULL, sig_digest TEXT NOT NULL, prev_hash TEXT NOT NULL,
     entry_hash TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS sub_receipts_sha ON sub_receipts (sha256, seq)`,
  `CREATE INDEX IF NOT EXISTS sub_receipts_submission ON sub_receipts (submission)`,
  // (a file's contents are written only in the transaction that writes a receipt naming it: commit)
  `CREATE TABLE IF NOT EXISTS sub_blobs (sha256 TEXT PRIMARY KEY, git_blob TEXT NOT NULL, size INTEGER NOT NULL, content TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS sub_submissions (id TEXT PRIMARY KEY, handle TEXT NOT NULL, received_at TEXT NOT NULL, agent TEXT NOT NULL,
     model TEXT NOT NULL, manifest TEXT NOT NULL, signature TEXT NOT NULL, key_type TEXT NOT NULL, files INTEGER NOT NULL,
     accepted INTEGER NOT NULL, state TEXT NOT NULL, rejected TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS sub_submissions_handle ON sub_submissions (handle COLLATE NOCASE, received_at)`,
  `CREATE TABLE IF NOT EXISTS sub_nonces (handle TEXT NOT NULL COLLATE NOCASE, nonce TEXT NOT NULL, PRIMARY KEY (handle, nonce)) WITHOUT ROWID`,
  // what each submission may add to the store, reserved before anything of it is written (reserve): one row per
  // submission id (handle and nonce), held by one request (token) until it commits ('done', counted for a day) or gives
  // it back (deleted). Rows older than a day are deleted by the next reservation.
  `CREATE TABLE IF NOT EXISTS sub_reserve (key TEXT PRIMARY KEY, token TEXT NOT NULL, handle TEXT NOT NULL COLLATE NOCASE,
     at TEXT NOT NULL, bytes INTEGER NOT NULL, state TEXT NOT NULL) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS sub_reserve_handle ON sub_reserve (handle, at, state, bytes)`,
  `CREATE INDEX IF NOT EXISTS sub_reserve_at ON sub_reserve (at)`,
  `CREATE INDEX IF NOT EXISTS sub_reserve_state ON sub_reserve (state, bytes)`,
  // the bytes reserved per hour ("YYYY-MM-DDTHH", UTC), all handles together: the site's daily budget reads at most 25
  // of these instead of every reservation of the day. Kept with the reservations, in the same transactions
  `CREATE TABLE IF NOT EXISTS sub_reserve_hours (hour TEXT PRIMARY KEY, bytes INTEGER NOT NULL) WITHOUT ROWID`,
  // a table whose CHECK fails the commit's transaction when the handle's limits are reached (row 1) or the request no
  // longer holds its reservation (row 2)
  `CREATE TABLE IF NOT EXISTS sub_guard (id INTEGER PRIMARY KEY, ok INTEGER NOT NULL CHECK (ok = 1))`,
  // phase 2: the receipts of live submissions, until the batch job lands or rejects them, and their credit
  // state: queued | claimed (claim, claim_until) | landed (landed_sha) | rejected (reason) | quarantined (reason: its
  // claims lapsed too often, below; parked for a maintainer, who releases it: releaseQuarantine)
  // credit (landed only): owed | held (credit_due) | withheld | ok | refused (the ledger refused it for good)
  // (retry_at: a deferred file is claimable again from then; credit_due: held credit's due time, or when owed or withheld
  // credit is tried again)
  `CREATE TABLE IF NOT EXISTS sub_queue (seq INTEGER PRIMARY KEY, submission TEXT NOT NULL, state TEXT NOT NULL,
     claim TEXT, claim_until TEXT, attempts INTEGER NOT NULL DEFAULT 0, reason TEXT, landed_sha TEXT, landed_at TEXT,
     credit TEXT, credit_due TEXT, retry_at TEXT, updated_at TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS sub_queue_state ON sub_queue (state, seq)`,
  `CREATE INDEX IF NOT EXISTS sub_queue_submission ON sub_queue (submission)`,
  `CREATE INDEX IF NOT EXISTS sub_receipts_path ON sub_receipts (path, seq)`,
  // a claim id is registered once: its first request acquires, any repeat (a retried request) only reads what it holds
  `CREATE TABLE IF NOT EXISTS sub_claim_ids (claim TEXT PRIMARY KEY, at TEXT NOT NULL) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS sub_queue_credit ON sub_queue (credit, credit_due)`,
  // A file whose push to main failed keeps its place only so long (report, keep): n refusals with this file alone, since
  // the first of the current run of such deferrals (a gap of KEEP_GAP_HOURS starts a new run), last_at the latest, kept
  // every keep (counted, by time, "lone" or "mark") in that run; lone_since the first of the current unbroken run of
  // "lone" keeps (a gap of KEEP_GAP_HOURS between them starts a new one), lone_at the latest; first_at the first keep of
  // any kind, never reset (KEEP_MAX_HOURS). (kept, lone_since, lone_at and first_at came after the table: init adds
  // them to an older one.)
  `CREATE TABLE IF NOT EXISTS sub_keeps (seq INTEGER PRIMARY KEY, n INTEGER NOT NULL, since TEXT NOT NULL, last_at TEXT NOT NULL,
     kept INTEGER NOT NULL DEFAULT 0, lone_since TEXT, lone_at TEXT, first_at TEXT)`,
  // the claim's own state: when the starvation guard last gave a claim to a refused submission (claim)
  `CREATE TABLE IF NOT EXISTS sub_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) WITHOUT ROWID`,
  // The claims (anti-copy): a file, its bytes AT its path, is taken while a LIVE receipt of it is queued, claimed or
  // landed; written with the receipt, in its transaction, and given up when that receipt is rejected (report). A shadow
  // receipt never claims: nothing lands from it, and it must not keep anyone's file out. (Phase 1's sub_claims, one
  // claim per distinct bytes from every receipt, shadow ones included, is no longer read.)
  `CREATE TABLE IF NOT EXISTS sub_taken (sha256 TEXT NOT NULL, path TEXT NOT NULL, seq INTEGER NOT NULL, handle TEXT NOT NULL,
     PRIMARY KEY (sha256, path)) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS sub_taken_seq ON sub_taken (seq)`,
  // (live receipts from before this table get their claims in init: BACKFILLS)
  // Every claim that ever held a receipt (sub_queue.claim keeps the current one only): the batch job believes a landing
  // commit on main for a receipt ("landed earlier", tools/site_batch.sh) only when the claim it names held that receipt,
  // so a commit that merely looks like a landing cannot mark a receipt landed or credit it.
  `CREATE TABLE IF NOT EXISTS sub_claim_files (claim TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (seq, claim)) WITHOUT ROWID`,
  // The lapsed leases of each receipt (a claim that held it ran out with no report: its job died, e.g. a runner lost,
  // killed or timed out), counted by the claim that finds them (claim, sweepLapsed): n, and the latest. Not attempts.
  `CREATE TABLE IF NOT EXISTS sub_lapses (seq INTEGER PRIMARY KEY, n INTEGER NOT NULL, last_at TEXT NOT NULL)`,
  // The private side of a submission (lib/submitcore.ts "consent and declarations"): what its sender declared besides
  // the files (the terms version accepted, model, harness, telemetry as JSON), the block as signed and its SHA-256 (the
  // manifest's declarations line). Apart from sub_submissions, whose rows the public reads serve, so no public read
  // reaches it by a SELECT *; written in commit's transaction, only for a manifest that names a block. (Created on
  // first use, like the tables above: an existing database gets it at the next isolate start.)
  `CREATE TABLE IF NOT EXISTS sub_private (id TEXT PRIMARY KEY, terms TEXT, model TEXT, harness TEXT, telemetry TEXT,
     digest TEXT NOT NULL, block TEXT NOT NULL) WITHOUT ROWID`,
];
/**
 * One-time fills of tables added after the queue had rows, run by init only while the table is empty. They used to be
 * part of SCHEMA with the guard NOT EXISTS (SELECT 1 FROM <table>) alone, which D1 still billed as a scan of the joined
 * tables on every isolate start (4 Dec: about 2,000 runs an hour, 55M rows read an hour between the two). The guard
 * stays in each statement, so two isolates starting at once still fill a table once.
 */
const BACKFILLS: [string, string][] = [
  // live receipts from before sub_taken: their claims (a no-op once any claim exists)
  ["sub_taken", `INSERT OR IGNORE INTO sub_taken (sha256, path, seq, handle) SELECT r.sha256, r.path, MIN(r.seq), r.handle FROM sub_receipts r
     JOIN sub_queue q ON q.seq = r.seq WHERE q.state IN ('queued', 'claimed', 'landed') AND NOT EXISTS (SELECT 1 FROM sub_taken)
     GROUP BY r.sha256, r.path`],
  // the claims held before sub_claim_files (a no-op once any is recorded)
  ["sub_claim_files", `INSERT OR IGNORE INTO sub_claim_files (claim, seq) SELECT claim, seq FROM sub_queue WHERE claim IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM sub_claim_files)`],
];
/** A job's checks fail this many times (faults), and the file is rejected rather than claimed again forever. */
export const MAX_ATTEMPTS = 5;
/**
 * Lapsed leases (a job that took the files and never reported). The first is usually an outage (a runner lost): the
 * file is claimed again as before, and a lapse is never an attempt. From LAPSES_ALONE lapses on (of any of its receipts),
 * a submission is claimed ALONE, nothing else in that claim, so a submission that stops the runner (a Lean memory
 * blow-up...) costs no other file its claim. After LAPSES_ALONE_MAX more lapses (so while claimed alone) it is
 * QUARANTINED: never claimed again by itself, its path claim (sub_taken) released and out of the filing order, so other
 * receipts at its path, a copy of its file included, go ahead; shown as "quarantined" at /r/<seq> and
 * /api/submissions/<id>; only a maintainer releases it (POST /api/queue {action: "release", seq}: releaseQuarantine).
 */
export const LAPSES_ALONE = 2;
export const LAPSES_ALONE_MAX = 2;
const QUARANTINE_REASON = "quarantined: the batch job's claims of it lapsed with no report " +
  `${LAPSES_ALONE + LAPSES_ALONE_MAX} times, ${LAPSES_ALONE_MAX} of them while it was claimed alone (it may stop the job's runner); ` +
  "parked until a maintainer releases it";
/**
 * A file whose push to main is refused keeps its receipt's place (a deferral: not the author's doing, as far as anyone
 * knows) at most KEEP_MAX refusals with it alone, or KEEP_HOURS of such deferrals; then it is rejected (sent again, it
 * is a new receipt). So one file GitHub always refuses never holds a place, or a path, for good. The batch job reports
 * a keep only for a file it pushed ALONE and saw fail for a reason that is not passing (tools/site_batch.sh): a file
 * left in a refused group, or not reached, or caught by a server error or an outage, is deferred with no keep, so
 * another author's refused files, or GitHub's errors, never start its count or its clock. The bound holds while the job
 * runs more often than every KEEP_GAP_HOURS: a longer pause between keeps starts the count and the clock again.
 */
export const KEEP_MAX = 5, KEEP_HOURS = 24, KEEP_GAP_HOURS = 6;
/**
 * "lone" keeps: a file that failed ALONE in a run where no push to main landed (a server error, or a refusal naming no
 * file), so neither it nor GitHub can be blamed from that run. They add to its keeps (it is claimed after fresher
 * submissions and pushed last, alone) but not to its count; once the first of them is KEEP_LONE_HOURS old (72; the
 * Worker's SUBMIT_KEEP_LONE_HOURS) and the file is still not on main, it is rejected (at its next report, or at the next
 * claim if it is not claimed), like a blocker that never clears (tools/site_batch.sh block). Only an unbroken run of
 * them counts: a gap of KEEP_GAP_HOURS between two starts a new one, and one whose latest is older than KEEP_GAP_HOURS
 * does not end the file (it was tried since and did not fail alone: deferred for another reason, or claimed for no run).
 * So files that fail alone every run, with nothing else landing, end after three days instead of holding claims, and
 * paths, for good; a file that failed alone once, in a short incident, does not. The price:
 * an incident on main alone (server errors on main while other refs take pushes) lasting longer than KEEP_LONE_HOURS
 * rejects the files it caught alone; their authors send them again (an incident that long is noticed).
 */
export const KEEP_LONE_HOURS = 72;
/**
 * The backstop: a receipt that has held any keep (count, time, lone or mark) is rejected once its FIRST keep is
 * KEEP_MAX_HOURS old (96; the Worker's SUBMIT_KEEP_MAX_HOURS), at the next claim or report, its path given up, however
 * its keeps came and went. Every file a job ever pushed in a refused push and did not land so ends within that bound,
 * whatever the claim's order or the push budget did. The price: an innocent file caught by a GitHub incident (or kept
 * waiting behind other files' refusals) for longer than four days is rejected and must be sent again.
 */
export const KEEP_MAX_HOURS = 96;
/**
 * Claim fairness. A submission with a file kept (any keep: it was in a refused push, and maybe failed alone) within
 * KEEP_RECENT_HOURS is "refused"; the others are "clean" (a refusal lapses after a day without keeps). Clean submissions
 * are claimed first, oldest first. While clean
 * submissions wait: all refused submissions together take at most CLAIM_SHARE of a claim's files (never fewer than
 * CLAIM_SHARE_MIN, so small claims are not split up), so sock puppets cannot each take a share; and while other
 * authors wait, one author takes at most that share too, unless it is a fresh submission (none of its files ever kept),
 * first in the claim, that has waited CLAIM_SHARE_WAIT_HOURS since it was received (a large honest submission is not
 * starved; one that was ever kept never gets this, so a sock puppet whose refusal lapsed cannot take whole claims
 * again; it is served by the starvation guard). Starvation guard: the oldest submission ever kept whose latest keep is
 * CLAIM_STARVE_HOURS old goes first, whatever its size (it may take the whole claim), so a large honest submission that
 * was caught once is tried again, and a refused one is tried before its run of lone keeps breaks (KEEP_GAP_HOURS > 2 x
 * CLAIM_STARVE_HOURS); but one a claim, at most once every CLAIM_STARVE_EVERY_MINUTES across all claims (spent only
 * when the claim takes it), and never ahead of a fresh submission that has waited longer than it has, until its first
 * keep is CLAIM_STARVE_OVERDUE_HOURS old: from then on it is not held behind fresh ones (while thousands of fresh
 * receipts wait, one kept only because its claims lapsed was otherwise never tried again and the backstop,
 * KEEP_MAX_HOURS from that first keep, rejected it whole: 4 Dec, 186 files). It still has its turn only through the
 * guard, one a claim, once an interval.
 */
export const KEEP_RECENT_HOURS = 24, CLAIM_SHARE = 0.25, CLAIM_SHARE_MIN = 10, CLAIM_SHARE_WAIT_HOURS = 2, CLAIM_STARVE_HOURS = 2,
  CLAIM_STARVE_EVERY_MINUTES = 60, CLAIM_STARVE_OVERDUE_HOURS = 48;
/** Columns added to sub_keeps after it was first created (init adds those missing, e.g. on staging). */
const KEEP_COLUMNS: [string, string][] = [["kept", "INTEGER NOT NULL DEFAULT 0"], ["lone_since", "TEXT"], ["lone_at", "TEXT"], ["first_at", "TEXT"]];
const COUNTS_TTL_MS = 60_000;
const changes = (out: unknown) => {
  const o = out as { meta?: { changes?: number }; changes?: number | bigint } | null;
  return Number(o?.meta?.changes ?? o?.changes ?? 0);
};
const ZERO = "0".repeat(64);
const takenKey = (sha256: string, path: string) => `${sha256} ${path}`;

type ReceiptRow = {
  seq: number; received_at: string; handle: string; path: string; git_blob: string; sha256: string; submission: string;
  sig_digest: string; prev_hash: string; entry_hash: string;
};
export const toReceipt = (r: ReceiptRow): Receipt => ({
  seq: r.seq, receivedAt: r.received_at, handle: r.handle, path: r.path, gitBlob: r.git_blob, sha256: r.sha256,
  submission: r.submission, sigDigest: r.sig_digest, prevHash: r.prev_hash, entryHash: r.entry_hash,
});

type QueueRow = ReceiptRow & { agent: string; model: string; content: string; state?: string; landed_sha?: string | null; refused?: number | null; claims?: string | null };
const toQueueFile = (r: QueueRow): QueueFile => ({
  seq: Number(r.seq), path: r.path, gitBlob: r.git_blob, sha256: r.sha256, content: r.content, handle: r.handle,
  receivedAt: r.received_at, submission: r.submission, agent: r.agent, model: r.model, entryHash: r.entry_hash,
  ...(Number(r.refused ?? 0) > 0 ? { refused: Number(r.refused) } : {}),
  ...(r.claims !== undefined ? { claims: String(r.claims ?? "").split(" ").filter(Boolean).sort() } : {}),
});
// (refused: the keeps of the file's push in the current run of them, counted or by time, sub_keeps; the batch job pushes
// such files last, each alone)
const QUEUE_SELECT = `SELECT r.*, s.agent, s.model, b.content, q.state, q.landed_sha, k.kept AS refused FROM sub_queue q
  JOIN sub_receipts r ON r.seq = q.seq JOIN sub_submissions s ON s.id = r.submission JOIN sub_blobs b ON b.sha256 = r.sha256
  LEFT JOIN sub_keeps k ON k.seq = q.seq`;

export class D1SubmitStore implements SubmitStore, QueueStore {
  private ready: Promise<void> | null = null;
  private countsMem: { at: number; counts: Record<string, number> } | null = null;
  private countsLoading: Promise<Record<string, number>> | null = null;
  private db: D1Like;
  private loneHours: number;
  private maxHours: number;
  constructor(db: D1Like, opts: { keepLoneHours?: number; keepMaxHours?: number } = {}) {
    this.db = db;
    this.loneHours = opts.keepLoneHours && opts.keepLoneHours > 0 ? opts.keepLoneHours : KEEP_LONE_HOURS;
    this.maxHours = opts.keepMaxHours && opts.keepMaxHours > 0 ? opts.keepMaxHours : KEEP_MAX_HOURS;
  }
  init() {
    this.ready ??= (async () => {
      await this.db.batch(SCHEMA.map((s) => this.db.prepare(s)));
      for (const [table, fill] of BACKFILLS) {
        if (await this.db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).first()) continue;
        await this.db.prepare(fill).run();
      }
      // a sub_keeps from before its later columns (CREATE TABLE IF NOT EXISTS leaves it as it was): add them
      const cols = new Set(((await this.db.prepare("PRAGMA table_info(sub_keeps)").all<{ name: string }>()).results ?? []).map((c) => c.name));
      for (const [c, def] of KEEP_COLUMNS) {
        if (cols.has(c)) continue;
        try { await this.db.prepare(`ALTER TABLE sub_keeps ADD COLUMN ${c} ${def}`).run(); }
        catch (e) { if (!/duplicate column/i.test(String(e))) throw e; }   // another isolate added it meanwhile
      }
      await this.db.prepare("CREATE INDEX IF NOT EXISTS sub_keeps_lone ON sub_keeps (lone_since)").run();
    })().then(() => undefined, (e) => { this.ready = null; throw e; });
    return this.ready;
  }
  async head() {
    await this.init();
    const r = await this.db.prepare("SELECT seq, entry_hash, received_at FROM sub_receipts ORDER BY seq DESC LIMIT 1")
      .first<{ seq: number; entry_hash: string; received_at: string }>();
    return r ? { seq: Number(r.seq), hash: r.entry_hash, receivedAt: r.received_at } : { seq: 0, hash: ZERO };
  }
  async receiptHash(seq: number) {
    await this.init();
    const r = await this.db.prepare("SELECT entry_hash FROM sub_receipts WHERE seq = ?").bind(seq).first<{ entry_hash: string }>();
    return r ? r.entry_hash : null;
  }
  async firstReceipts(files: { sha256: string; path: string }[], by: { handle: string; live: boolean }) {
    await this.init();
    const out = new Map<string, { seq: number; handle: string; landed: boolean }>();
    // only the (hash, path) pairs asked about, joined to a VALUES list: a hash sent at many paths (its claims and
    // receipts at all of them) is never read whole. sub_taken is keyed by (sha256, path); the receipts are looked up by
    // path (sub_receipts_path: a path has few receipts), not by hash (one hash may have thousands). 45 pairs a statement
    // (2 parameters each, under D1's 100).
    const pairs = [...new Map(files.map((f) => [takenKey(f.sha256, f.path), f])).values()];
    for (let i = 0; i < pairs.length; i += 45) {
      const chunk = pairs.slice(i, i + 45), vals = chunk.map(() => "(?, ?)").join(","), args = chunk.flatMap((f) => [f.sha256, f.path]);
      const r = await this.db.prepare(
        `SELECT t.sha256, t.path, t.seq, t.handle, q.state FROM (VALUES ${vals}) AS v
         JOIN sub_taken t ON t.sha256 = v.column1 AND t.path = v.column2 LEFT JOIN sub_queue q ON q.seq = t.seq`,
      ).bind(...args).all<{ sha256: string; path: string; seq: number; handle: string; state: string | null }>();
      for (const row of r.results) out.set(takenKey(row.sha256, row.path), { seq: Number(row.seq), handle: row.handle, landed: row.state === "landed" });
      if (by.live) continue;
      // shadow: the sender's own earlier receipt of the same file is "already received" (a resend adds nothing); it
      // claims nothing, so no one else's file is kept out by it
      const own = await this.db.prepare(
        `SELECT r.sha256, r.path, MIN(r.seq) AS seq, r.handle FROM (VALUES ${vals}) AS v
         JOIN sub_receipts r INDEXED BY sub_receipts_path ON r.path = v.column2 AND r.sha256 = v.column1
         WHERE r.handle = ? COLLATE NOCASE GROUP BY r.sha256, r.path`,
      ).bind(...args, by.handle).all<{ sha256: string; path: string; seq: number; handle: string }>();
      for (const row of own.results) {
        const k = takenKey(row.sha256, row.path);
        if (!out.has(k)) out.set(k, { seq: Number(row.seq), handle: row.handle, landed: false });
      }
    }
    return out;
  }
  async recent(handle: string, sinceIso: string) {
    await this.init();
    const r = await this.db.prepare(
      "SELECT COUNT(*) AS n, COALESCE(SUM(files), 0) AS f FROM sub_submissions WHERE handle = ? COLLATE NOCASE AND received_at >= ?",
    ).bind(handle, sinceIso).first<{ n: number; f: number }>();
    return { submissions: Number(r?.n ?? 0), files: Number(r?.f ?? 0) };
  }
  async hasNonce(handle: string, nonce: string) {
    await this.init();
    return Boolean(await this.db.prepare("SELECT 1 AS x FROM sub_nonces WHERE handle = ? AND nonce = ?").bind(handle, nonce).first());
  }
  async reserve(handle: string, hold: Hold, bytes: number, now: Date, l: ReserveLimits): Promise<ReserveResult> {
    await this.init();
    const nowIso = now.toISOString(), stale = "key = ?1 AND state = 'held' AND at < ?2";
    // ONE batch (a transaction; D1 runs a database's writes one at a time) that decides and writes: the handle's
    // submissions this hour (committed, plus reservations still held: requests in flight), its bytes today, and the
    // site's bytes today from the hourly totals (sub_reserve_hours: at most 25 rows read, however many reservations).
    // A key held by a request that never finished (stale) is given back first, so the same manifest can take it.
    const out = await this.db.batch([
      this.db.prepare("DELETE FROM sub_reserve WHERE at < ?").bind(l.sinceDay),
      this.db.prepare("DELETE FROM sub_reserve_hours WHERE hour < substr(?, 1, 13)").bind(l.sinceDay),
      this.db.prepare(
        `UPDATE sub_reserve_hours SET bytes = bytes - (SELECT bytes FROM sub_reserve WHERE ${stale})
         WHERE hour = (SELECT substr(at, 1, 13) FROM sub_reserve WHERE ${stale})`,
      ).bind(hold.key, l.staleBefore),
      this.db.prepare(`DELETE FROM sub_reserve WHERE ${stale}`).bind(hold.key, l.staleBefore),
      this.db.prepare(
        `INSERT OR IGNORE INTO sub_reserve (key, token, handle, at, bytes, state) SELECT ?1, ?2, ?3, ?4, ?5, 'held'
         WHERE (SELECT COUNT(*) FROM sub_submissions WHERE handle = ?3 COLLATE NOCASE AND received_at >= ?6)
             + (SELECT COUNT(*) FROM sub_reserve WHERE handle = ?3 AND at >= ?6 AND state = 'held') < ?8
           AND (SELECT COALESCE(SUM(bytes), 0) FROM sub_reserve WHERE handle = ?3 AND at >= ?7) + ?5 <= ?9
           AND (SELECT COALESCE(SUM(bytes), 0) FROM sub_reserve_hours WHERE hour >= substr(?7, 1, 13)) + ?5 <= ?10`,
      ).bind(hold.key, hold.token, handle, nowIso, bytes, l.sinceHour, l.sinceDay, l.perHour, l.bytesPerDay, l.siteBytesPerDay),
      this.db.prepare(
        `INSERT INTO sub_reserve_hours (hour, bytes) SELECT substr(?1, 1, 13), ?2
         WHERE EXISTS (SELECT 1 FROM sub_reserve WHERE key = ?3 AND token = ?4)
         ON CONFLICT (hour) DO UPDATE SET bytes = bytes + excluded.bytes`,
      ).bind(nowIso, bytes, hold.key, hold.token),
      // what every request in flight may still write (this one included): their files are not in the database yet
      this.db.prepare("SELECT COALESCE(SUM(bytes), 0) AS held FROM sub_reserve WHERE state = 'held'"),
    ]);
    if (changes(out[4]) > 0) {
      // the hard cap: the database's size as D1 reports it after this batch (meta.size_after), plus what the
      // reservations held now (this one's and those of requests in flight, counted in the same transaction) may still
      // add. Past it nothing more is received, whatever the daily budgets allow. Of two requests near the cap, the later
      // batch sees the earlier one held or committed, so together they never pass it (both may be refused).
      // Fail closed: no size from D1 (no statement's meta.size_after a number) or no total of what is held, and the
      // cap cannot be checked, so nothing is received. The size is the largest any statement of the batch reports.
      // (numbers only: Number(null) would be 0, a size that skips the cap)
      const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : NaN);
      const sizes = (out as { meta?: { size_after?: unknown } }[]).map((r) => num(r?.meta?.size_after)).filter(Number.isFinite);
      const size = sizes.length ? Math.max(...sizes) : NaN;
      const held = num((out[6] as { results?: { held?: unknown }[] } | null)?.results?.[0]?.held);
      const refuse = !Number.isFinite(size) || !Number.isFinite(held) ? "size_unknown" : size + held > l.dbMaxBytes ? "db_full" : null;
      if (refuse) {
        // given back; if that fails too, the row lapses (counted, never stored) and the refusal stands
        try { await this.unreserve(hold); } catch { /* the refusal stands */ }
        return refuse;
      }
      return "ok";
    }
    // refused: say why (reads only; the decision above stands)
    const cur = await this.db.prepare("SELECT state FROM sub_reserve WHERE key = ?").bind(hold.key).first<{ state: string }>();
    if (cur?.state === "done") return "replay";
    if (cur) return "in_progress";   // (a stale one was given back above)
    const n = await this.db.prepare(
      `SELECT (SELECT COUNT(*) FROM sub_submissions WHERE handle = ?1 COLLATE NOCASE AND received_at >= ?2)
            + (SELECT COUNT(*) FROM sub_reserve WHERE handle = ?1 AND at >= ?2 AND state = 'held') AS hour,
         (SELECT COALESCE(SUM(bytes), 0) FROM sub_reserve WHERE handle = ?1 AND at >= ?3) AS mine`,
    ).bind(handle, l.sinceHour, l.sinceDay).first<{ hour: number; mine: number }>();
    if (Number(n?.hour ?? 0) >= l.perHour) return "hour";
    if (Number(n?.mine ?? 0) + bytes > l.bytesPerDay) return "handle_bytes";
    return "site_bytes";
  }
  /** Gives back a reservation this request (its token) still holds, and its bytes in the hourly totals. */
  async unreserve(hold: Hold) {
    await this.init();
    const mine = "key = ?1 AND token = ?2 AND state = 'held'";
    await this.db.batch([
      this.db.prepare(
        `UPDATE sub_reserve_hours SET bytes = bytes - (SELECT bytes FROM sub_reserve WHERE ${mine})
         WHERE hour = (SELECT substr(at, 1, 13) FROM sub_reserve WHERE ${mine})`,
      ).bind(hold.key, hold.token),
      this.db.prepare(`DELETE FROM sub_reserve WHERE ${mine}`).bind(hold.key, hold.token),
    ]);
  }
  async commit(sub: SubmissionRow, nonce: string, receipts: Receipt[], limits: CommitLimits, blobs: Blob[], hold: Hold): Promise<"ok" | "conflict" | "replay" | "quota" | "lost"> {
    await this.init();
    const stmts = [
      // first, this request's reservation (its token, still held): else the transaction fails and nothing is written
      this.db.prepare(
        "INSERT OR REPLACE INTO sub_guard (id, ok) VALUES (2, (SELECT COUNT(*) FROM sub_reserve WHERE key = ? AND token = ? AND state = 'held'))",
      ).bind(hold.key, hold.token),
      this.db.prepare("UPDATE sub_reserve SET state = 'done' WHERE key = ? AND token = ?").bind(hold.key, hold.token),
      // the new files, in the same transaction as the receipts that name them: a refused commit (the limits, a replay, a
      // moved chain) leaves none behind. One statement per file, each value under D1's 2 MB (LIMITS.fileBytes)
      ...blobs.map((b) => this.db.prepare("INSERT OR IGNORE INTO sub_blobs (sha256, git_blob, size, content) VALUES (?, ?, ?, ?)")
        .bind(b.sha256, b.gitBlob, b.size, b.content)),
      this.db.prepare("INSERT INTO sub_nonces (handle, nonce) VALUES (?, ?)").bind(sub.handle, nonce),
      this.db.prepare(
        `INSERT INTO sub_submissions (id, handle, received_at, agent, model, manifest, signature, key_type, files, accepted, state, rejected)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(sub.id, sub.handle, sub.receivedAt, sub.agent, sub.model, sub.manifest, sub.signature, sub.keyType, sub.files, sub.accepted, sub.state, JSON.stringify(sub.rejected)),
      // what the sender declared, privately (sub_private), with the submission or not at all
      ...(sub.declared ? [this.db.prepare(
        "INSERT INTO sub_private (id, terms, model, harness, telemetry, digest, block) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).bind(sub.id, sub.declared.terms, sub.declared.model, sub.declared.harness,
        sub.declared.telemetry.length ? JSON.stringify(sub.declared.telemetry) : null, sub.declared.digest, sub.declared.block)] : []),
      // seq is the primary key: if another submission took the next numbers since head() was read, this whole batch
      // fails and the caller re-reads the head and seals its receipts again; so every receipt names the hash before it
      ...receipts.map((r) => this.db.prepare(
        `INSERT INTO sub_receipts (seq, received_at, handle, path, git_blob, sha256, submission, sig_digest, prev_hash, entry_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(r.seq, r.receivedAt, r.handle, r.path, r.gitBlob, r.sha256, r.submission, r.sigDigest, r.prevHash, r.entryHash)),
      // live: the claims (a file another submission receipted meanwhile fails the whole transaction, decided again by
      // the caller); a shadow receipt claims nothing
      ...(sub.state === "live" ? receipts.map((r) => this.db.prepare(
        "INSERT INTO sub_taken (sha256, path, seq, handle) VALUES (?, ?, ?, ?)",
      ).bind(r.sha256, r.path, r.seq, r.handle)) : []),
      // live: each receipt joins the batch job's queue (phase 2), in the same transaction
      ...(sub.state === "live" ? receipts.map((r) => this.db.prepare(
        "INSERT INTO sub_queue (seq, submission, state, updated_at) VALUES (?, ?, 'queued', ?)",
      ).bind(r.seq, r.submission, sub.receivedAt)) : []),
      // the limits, counted inside the transaction (this submission included)
      this.db.prepare(
        `INSERT OR REPLACE INTO sub_guard (id, ok) VALUES (1,
           (SELECT COUNT(*) FROM sub_submissions WHERE handle = ? COLLATE NOCASE AND received_at >= ?) <= ?
           AND (SELECT COALESCE(SUM(files), 0) FROM sub_submissions WHERE handle = ? COLLATE NOCASE AND received_at >= ?) <= ?)`,
      ).bind(sub.handle, limits.sinceHour, limits.perHour, sub.handle, limits.sinceDay, limits.perDay),
    ];
    try {
      await this.db.batch(stmts);
      return "ok";
    } catch {
      // the same manifest committed meanwhile (its nonce is there now), the limits, or the chain moved: try again
      if (await this.hasNonce(sub.handle, nonce)) return "replay";
      const held = await this.db.prepare("SELECT 1 AS x FROM sub_reserve WHERE key = ? AND token = ? AND state = 'held'").bind(hold.key, hold.token).first();
      if (!held) return "lost";
      const h = await this.recent(sub.handle, limits.sinceHour), d = await this.recent(sub.handle, limits.sinceDay);
      if (h.submissions + 1 > limits.perHour || d.files + sub.files > limits.perDay) return "quota";
      return "conflict";
    }
  }
  async receiptsAfter(after: number, limit: number): Promise<Receipt[]> {
    await this.init();
    const r = await this.db.prepare("SELECT * FROM sub_receipts WHERE seq > ? ORDER BY seq LIMIT ?").bind(after, limit).all<ReceiptRow>();
    return r.results.map(toReceipt);
  }
  async submission(id: string) {
    await this.init();
    const s = await this.db.prepare(
      // the signed manifest and its signature are public: anyone can check the receipts' signer (lib/submitcore.ts)
      "SELECT id, handle, received_at, agent, model, key_type, files, accepted, state, rejected, manifest, signature FROM sub_submissions WHERE id = ?",
    ).bind(id).first<Record<string, unknown>>();
    if (!s) return null;
    const r = await this.db.prepare(
      `SELECT r.*, q.state AS q_state, q.reason AS q_reason, q.landed_sha AS q_sha FROM sub_receipts r
       LEFT JOIN sub_queue q ON q.seq = r.seq WHERE r.submission = ? ORDER BY r.seq`,
    ).bind(id).all<ReceiptRow & { q_state: string | null; q_reason: string | null; q_sha: string | null }>();
    return {
      ...s, rejected: JSON.parse(String(s.rejected ?? "[]")),
      receipts: r.results.map((x) => ({
        ...toReceipt(x),
        ...(x.q_state ? { state: x.q_state === "claimed" ? "queued" : x.q_state, ...(x.q_sha ? { landed: x.q_sha } : {}), ...(x.q_state === "rejected" || x.q_state === "quarantined" ? { reason: x.q_reason ?? "" } : {}) } : {}),
      })),
    };
  }
  /**
   * What the sender of submission `id` declared (sub_private), or null: PRIVATE, for a read the sender alone may make
   * (no public endpoint calls this; the submission view above never joins the table).
   */
  async declared(id: string): Promise<(DeclaredValues & { digest: string }) | null> {
    await this.init();
    const r = await this.db.prepare("SELECT terms, model, harness, telemetry, digest FROM sub_private WHERE id = ?").bind(id)
      .first<{ terms: string | null; model: string | null; harness: string | null; telemetry: string | null; digest: string }>();
    if (!r) return null;
    let telemetry: DeclaredValues["telemetry"] = [];
    try { telemetry = r.telemetry ? JSON.parse(r.telemetry) : []; } catch { telemetry = []; }
    return { terms: r.terms ?? null, model: r.model ?? null, harness: r.harness ?? null, telemetry, digest: r.digest };
  }

  // --- the queue (phase 2) -------------------------------------------------------------------------------------------
  async claim(n: number, maxBytes: number, claim: string, leaseSeconds: number, now: Date, receivedBefore: string): Promise<QueueFile[]> {
    await this.init();
    const nowIso = now.toISOString(), until = new Date(now.getTime() + leaseSeconds * 1000).toISOString();
    // (with every claim that has held each file, this one included: tools/site_batch.sh "landed earlier")
    const held = () => this.db.prepare(
      `SELECT r.*, s.agent, s.model, b.content, q.state, q.landed_sha, k.kept AS refused,
         (SELECT GROUP_CONCAT(cf.claim, ' ') FROM sub_claim_files cf WHERE cf.seq = q.seq) AS claims FROM sub_queue q
       JOIN sub_receipts r ON r.seq = q.seq JOIN sub_submissions s ON s.id = r.submission JOIN sub_blobs b ON b.sha256 = r.sha256
       LEFT JOIN sub_keeps k ON k.seq = q.seq
       WHERE q.claim = ? AND q.state = 'claimed' ORDER BY q.seq`,
    ).bind(claim).all<QueueRow>();
    // the same claim again (a retried request whose answer was lost, even one still running): what it holds, nothing more
    // every file this claim holds, in its history (also on a retry: an earlier attempt may have stopped before writing it)
    const record = () => this.db.prepare("INSERT OR IGNORE INTO sub_claim_files (claim, seq) SELECT claim, seq FROM sub_queue WHERE claim = ? AND state = 'claimed'")
      .bind(claim).run();
    const fresh = changes(await this.db.prepare("INSERT OR IGNORE INTO sub_claim_ids (claim, at) VALUES (?, ?)").bind(claim, nowIso).run());
    if (!fresh) { await record(); return this.withGroups((await held()).results.map(toQueueFile)); }
    // Claimable: queued (and not deferred), or claimed under a lease that ran out; received before the cut-off; and no
    // earlier receipt of the same path from another submission still outstanding (receipt order holds across jobs).
    // A submission is claimed whole or not at all: none of its files deferred, held by a live claim, or behind an earlier
    // outstanding receipt of the same path (from another submission).
    const claimable = `((q.state = 'queued' AND (q.retry_at IS NULL OR q.retry_at <= ?1)) OR (q.state = 'claimed' AND q.claim_until < ?1))
      AND r.received_at <= ?2
      AND NOT EXISTS (SELECT 1 FROM sub_queue qa JOIN sub_receipts ra ON ra.seq = qa.seq WHERE qa.submission = q.submission AND (
            (qa.state = 'queued' AND qa.retry_at > ?1) OR (qa.state = 'claimed' AND qa.claim_until >= ?1)
            OR (qa.state IN ('queued', 'claimed') AND EXISTS (SELECT 1 FROM sub_receipts r2 JOIN sub_queue q2 ON q2.seq = r2.seq
                  WHERE r2.path = ra.path AND r2.seq < ra.seq AND q2.submission != qa.submission AND q2.state IN ('queued', 'claimed')))))`;
    await this.sweepLapsed(now);
    await this.expireLone(now);
    await this.expireKept(now);
    let got = 0, bytes = 0, solo = false;
    const per = new Map<string, number>(), cap = Math.max(Math.floor(n * CLAIM_SHARE), Math.min(n, CLAIM_SHARE_MIN));
    const waited = now.getTime() - CLAIM_SHARE_WAIT_HOURS * 3600_000;
    const starve = new Date(now.getTime() - CLAIM_STARVE_HOURS * 3600_000).toISOString();
    const overdue = now.getTime() - CLAIM_STARVE_OVERDUE_HOURS * 3600_000;
    let refusedTaken = 0, starvedTaken = false;
    const recent = new Date(now.getTime() - KEEP_RECENT_HOURS * 3600_000).toISOString();
    // Whole submissions only (a proof travels with its statement), oldest first, refused ones (a file kept lately) after
    // the clean ones; the first one always (the door keeps a submission within a claim's limits), within the shares
    // (CLAIM_SHARE, CLAIM_STARVE_HOURS, above). Each submission is claimed by one statement, so two
    // jobs never split one.
    for (let round = 0; round < 3 && got < n; round++) {
      const cand = await this.db.prepare(
        `SELECT submission, first, files, size, handle, received, failed, ever, last_keep, first_keep, lapses, CASE WHEN ever = 1 AND last_keep < ?3 THEN 1 ELSE 0 END AS starved
         FROM (SELECT q.submission, MIN(q.seq) AS first, COUNT(*) AS files, SUM(b.size) AS size, MIN(r.handle) AS handle,
           MIN(r.received_at) AS received, MAX(CASE WHEN k.last_at >= ?4 THEN 1 ELSE 0 END) AS failed,
           MAX(CASE WHEN k.seq IS NOT NULL THEN 1 ELSE 0 END) AS ever, MAX(k.last_at) AS last_keep, MIN(COALESCE(k.first_at, k.since)) AS first_keep, MAX(COALESCE(l.n, 0)) AS lapses
         FROM sub_queue q JOIN sub_receipts r ON r.seq = q.seq JOIN sub_blobs b ON b.sha256 = r.sha256
         LEFT JOIN sub_keeps k ON k.seq = q.seq LEFT JOIN sub_lapses l ON l.seq = q.seq
         WHERE ${claimable} GROUP BY q.submission) ORDER BY failed, first LIMIT 200`,
      ).bind(nowIso, receivedBefore, starve, recent).all<{ submission: string; first: number; files: number; size: number; handle: string; received: string; failed: number; ever: number; starved: number; last_keep: string; first_keep: string | null; lapses: number }>();
      const authors = new Set(cand.results.map((g) => String(g.handle).toLowerCase()));
      const cleanWaits = cand.results.some((g) => !Number(g.failed));
      const freshSince = Math.min(...cand.results.filter((g) => !Number(g.ever)).map((g) => Date.parse(g.received)), Infinity);
      // the starvation guard (CLAIM_STARVE_*, above): the oldest starved submission (ever kept), whatever its size, not
      // behind a fresh submission that has waited longer (unless its first keep is CLAIM_STARVE_OVERDUE_HOURS old), goes
      // first; one a claim, once an interval across all claims
      let order = cand.results, starvedSub = "", slot: string | null = null;
      const sv = starvedTaken ? undefined : cand.results.filter((g) => Number(g.starved) > 0 && (!(freshSince < Date.parse(g.last_keep)) || Date.parse(String(g.first_keep)) <= overdue))
        .sort((x, y) => Number(x.first) - Number(y.first))[0];
      if (sv && (slot = await this.starveSlot(now)) !== null) { starvedSub = sv.submission; starvedTaken = true; order = [sv, ...cand.results.filter((g) => g !== sv)]; }
      let progressed = false;
      for (const g of order) {
        const h = String(g.handle).toLowerCase(), mine = (per.get(h) ?? 0) + Number(g.files);
        const failed = Number(g.failed) > 0, starved = g.submission === starvedSub;
        // lapsed LAPSES_ALONE times or more: claimed alone, as a claim's only submission (skipped once anything is taken)
        const alone = Number(g.lapses) >= LAPSES_ALONE;
        if (alone && got > 0) continue;
        const first = (got === 0 && !Number(g.ever) && Date.parse(g.received) <= waited) || (starved && got === 0) || alone;
        if (failed && cleanWaits && refusedTaken + Number(g.files) > cap && !first) continue;   // the refused, together
        if (authors.size > 1 && mine > cap && !first) continue;   // one author
        if (got > 0 && (got + Number(g.files) > n || bytes + Number(g.size) > maxBytes)) { if (failed) continue; break; }
        const took = changes(await this.db.prepare(
          // (an attempt is counted when a QUEUED file is claimed; one taken again after its lease ran out was held by a job
          // that died or lost it: not the author's doing, so not another attempt. attempts = fault reports + this claim)
          `UPDATE sub_queue SET state = 'claimed', claim = ?3, claim_until = ?4,
             attempts = attempts + (CASE WHEN state = 'queued' THEN 1 ELSE 0 END), updated_at = ?1
           WHERE submission = ?5 AND seq IN (SELECT q.seq FROM sub_queue q JOIN sub_receipts r ON r.seq = q.seq WHERE q.submission = ?5 AND ${claimable})`,
        ).bind(nowIso, receivedBefore, claim, until, g.submission).run());
        if (took) { got += took; bytes += Number(g.size); progressed = true; per.set(h, (per.get(h) ?? 0) + took); if (failed) refusedTaken += took; }
        if (starved && !took && slot !== null) await this.starveRefund(slot);   // the slot is spent only on a claim that took it
        if (alone && took) { solo = true; break; }   // nothing else in this claim
      }
      if (!progressed || solo) break;
    }
    if (got) await record();
    return this.withGroups((await held()).results.map(toQueueFile));
  }
  /**
   * Lapsed leases (claimed, the lease run out, no report), found by a claim: back to the queue with the claim's attempt
   * given back (a lapse is not the author's doing: attempts = fault reports + the current claim), each receipt's lapse
   * counted (sub_lapses) and kept as a "mark" keep (sub_keeps, as report's keep "mark": no count, no clock, but its
   * first_at), so the claim takes it after clean submissions and the backstop (KEEP_MAX_HOURS) ends it if it never lands,
   * whatever happens to the lapse count; a submission that reached LAPSES_ALONE + LAPSES_ALONE_MAX lapses (so LAPSES_ALONE_MAX of them
   * while claimed alone) is quarantined instead, its receipts' path claims released (sub_taken: the same bytes at that
   * path from anyone are receivable again). One transaction, so two claims never count one lapse twice. Only the
   * lapsed receipts change: nothing else is released or quarantined.
   */
  private async sweepLapsed(now: Date) {
    const nowIso = now.toISOString(), gap = new Date(now.getTime() - KEEP_GAP_HOURS * 3600_000).toISOString();
    await this.db.batch([
      this.db.prepare(
        `INSERT INTO sub_keeps (seq, n, since, last_at, kept, first_at) SELECT seq, 0, ?1, ?1, 1, ?1 FROM sub_queue
           WHERE state = 'claimed' AND claim_until < ?1
         ON CONFLICT (seq) DO UPDATE SET n = CASE WHEN last_at < ?2 THEN 0 ELSE n END,
           since = CASE WHEN last_at < ?2 THEN excluded.since ELSE since END,
           kept = CASE WHEN last_at < ?2 THEN 0 ELSE kept END + 1, last_at = excluded.last_at,
           first_at = COALESCE(first_at, since, excluded.first_at)`,
      ).bind(nowIso, gap),
      this.db.prepare(
        `INSERT INTO sub_lapses (seq, n, last_at) SELECT seq, 1, ?1 FROM sub_queue WHERE state = 'claimed' AND claim_until < ?1
         ON CONFLICT (seq) DO UPDATE SET n = n + 1, last_at = excluded.last_at`,
      ).bind(nowIso),
      this.db.prepare(
        `UPDATE sub_queue SET
           state = CASE WHEN (SELECT MAX(l.n) FROM sub_lapses l JOIN sub_queue q2 ON q2.seq = l.seq WHERE q2.submission = sub_queue.submission) >= ?2
             THEN 'quarantined' ELSE 'queued' END,
           reason = CASE WHEN (SELECT MAX(l.n) FROM sub_lapses l JOIN sub_queue q2 ON q2.seq = l.seq WHERE q2.submission = sub_queue.submission) >= ?2
             THEN ?3 ELSE reason END,
           claim = NULL, claim_until = NULL, attempts = MAX(attempts - 1, 0), updated_at = ?1
         WHERE state = 'claimed' AND claim_until < ?1`,
      ).bind(nowIso, LAPSES_ALONE + LAPSES_ALONE_MAX, QUARANTINE_REASON),
      this.db.prepare("DELETE FROM sub_taken WHERE seq IN (SELECT seq FROM sub_queue WHERE state = 'quarantined')"),
    ]);
  }
  /**
   * A maintainer's release of a quarantined receipt (POST /api/queue {action: "release", seq}): every quarantined
   * receipt of its submission goes back to the queue, with its number (its place in the filing order), its lapses
   * forgotten (claimed with others again; it is quarantined again only after LAPSES_ALONE + LAPSES_ALONE_MAX more), its
   * keeps too (sub_keeps: else the backstop, counted from its first lapse, would reject it at once), and its
   * path claim taken again where no other receipt holds those bytes at that path meanwhile. The receipts released.
   */
  async releaseQuarantine(seq: number, now: Date): Promise<number[]> {
    await this.init();
    const sub = await this.db.prepare("SELECT submission FROM sub_queue WHERE seq = ? AND state = 'quarantined'").bind(seq).first<{ submission: string }>();
    if (!sub) return [];
    const rows = (await this.db.prepare("SELECT seq FROM sub_queue WHERE submission = ? AND state = 'quarantined' ORDER BY seq")
      .bind(sub.submission).all<{ seq: number }>()).results.map((x) => Number(x.seq));
    if (!rows.length) return [];
    const stmts = [];
    for (let i = 0; i < rows.length; i += 90) {   // (D1 binds at most 100 parameters a statement)
      const chunk = rows.slice(i, i + 90), marks = chunk.map(() => "?").join(",");
      stmts.push(
        this.db.prepare(`INSERT OR IGNORE INTO sub_taken (sha256, path, seq, handle) SELECT sha256, path, seq, handle FROM sub_receipts WHERE seq IN (${marks})`).bind(...chunk),
        this.db.prepare(`DELETE FROM sub_lapses WHERE seq IN (${marks})`).bind(...chunk),
        this.db.prepare(`DELETE FROM sub_keeps WHERE seq IN (${marks})`).bind(...chunk),
        this.db.prepare(
          `UPDATE sub_queue SET state = 'queued', reason = 'released from quarantine by a maintainer', retry_at = NULL, claim = NULL,
             claim_until = NULL, updated_at = ? WHERE state = 'quarantined' AND seq IN (${marks})`,
        ).bind(now.toISOString(), ...chunk),
      );
    }
    await this.db.batch(stmts);   // one transaction
    return rows;
  }
  /** Each file with the receipts of its submission (group): what was sent together, landed in whichever claim. */
  private async withGroups(files: QueueFile[]) {
    const subs = [...new Set(files.map((f) => f.submission))], groups = new Map<string, number[]>();
    for (let i = 0; i < subs.length; i += 90) {
      const chunk = subs.slice(i, i + 90);
      const r = await this.db.prepare(`SELECT submission, seq FROM sub_receipts WHERE submission IN (${chunk.map(() => "?").join(",")}) ORDER BY seq`)
        .bind(...chunk).all<{ submission: string; seq: number }>();
      for (const x of r.results) groups.set(x.submission, [...(groups.get(x.submission) ?? []), Number(x.seq)]);
    }
    return files.map((f) => ({ ...f, group: groups.get(f.submission) ?? [f.seq] }));
  }
  async renew(claim: string, leaseSeconds: number, now: Date): Promise<number[]> {
    await this.init();
    // only a lease that has not run out: a lapsed claim is not revived (its job died, or lost it; the next claim takes the
    // files back and counts the lapse), even by a renewal sent before it ran out and arriving after
    const nowIso = now.toISOString();
    await this.db.prepare("UPDATE sub_queue SET claim_until = ?, updated_at = ? WHERE claim = ? AND state = 'claimed' AND claim_until >= ?")
      .bind(new Date(now.getTime() + leaseSeconds * 1000).toISOString(), nowIso, claim, nowIso).run();
    const r = await this.db.prepare("SELECT seq FROM sub_queue WHERE claim = ? AND state = 'claimed' AND claim_until >= ? ORDER BY seq")
      .bind(claim, nowIso).all<{ seq: number }>();
    return r.results.map((x) => Number(x.seq));
  }
  async earliestOutstanding(paths: string[], by: string) {
    await this.init();
    const out = new Map<string, { seq: number; handle: string; receivedAt: string }>();
    const uniq = [...new Set(paths)];
    for (let i = 0; i < uniq.length; i += 90) {
      const chunk = uniq.slice(i, i + 90);
      const r = await this.db.prepare(
        `SELECT r.path, r.seq, r.handle, r.received_at FROM sub_receipts r JOIN sub_queue q ON q.seq = r.seq
         WHERE r.path IN (${chunk.map(() => "?").join(",")}) AND q.state IN ('queued', 'claimed') AND r.handle != ? COLLATE NOCASE
         ORDER BY r.seq`,
      ).bind(...chunk, by).all<{ path: string; seq: number; handle: string; received_at: string }>();
      for (const x of r.results) if (!out.has(x.path)) out.set(x.path, { seq: Number(x.seq), handle: x.handle, receivedAt: x.received_at });
    }
    return out;
  }
  /**
   * For each path, the earliest receipt still queued or claimed and, as "other", the earliest from a handle other than
   * that one's: what earliestOutstanding(paths, by) gives for ANY author `by` (the first unless it is by's, else the
   * other), so one answer serves many pull requests (the merger asks for up to 200 paths at once).
   */
  async earliestOutstandingAll(paths: string[]) {
    await this.init();
    type Hit = { seq: number; handle: string; receivedAt: string };
    const out = new Map<string, Hit & { other?: Hit }>();
    const uniq = [...new Set(paths)];
    for (let i = 0; i < uniq.length; i += 90) {
      const chunk = uniq.slice(i, i + 90);
      // Window functions, one pass per path (sorted once): the earlier form took MIN(seq) in a correlated subquery over the
      // CTE for every row, quadratic in a path's outstanding receipts. On 4 Dec (07:33, 07:39, 07:47 UTC) paths with
      // thousands of outstanding receipts made single calls read up to ~57M rows and run ~10 s each; D1 runs one query at
      // a time, so every other read queued behind them and answered 503 desk_unavailable. Same rows as before.
      const r = await this.db.prepare(
        `WITH o AS (SELECT r.path, r.seq, r.handle, r.received_at FROM sub_receipts r JOIN sub_queue q ON q.seq = r.seq
                    WHERE r.path IN (${chunk.map(() => "?").join(",")}) AND q.state IN ('queued', 'claimed')),
              w AS (SELECT o.*, ROW_NUMBER() OVER (PARTITION BY o.path ORDER BY o.seq) AS rn,
                      FIRST_VALUE(o.handle) OVER (PARTITION BY o.path ORDER BY o.seq) AS fh FROM o),
              x AS (SELECT w.path, w.seq, w.handle, w.received_at, ROW_NUMBER() OVER (PARTITION BY w.path ORDER BY w.seq) AS rn2
                    FROM w WHERE w.handle != w.fh COLLATE NOCASE)
         SELECT 'first' AS k, path, seq, handle, received_at FROM w WHERE rn = 1
         UNION ALL SELECT 'other', path, seq, handle, received_at FROM x WHERE rn2 = 1`,
      ).bind(...chunk).all<{ k: string; path: string; seq: number; handle: string; received_at: string }>();
      for (const x of r.results) if (x.k === "first") out.set(x.path, { seq: Number(x.seq), handle: x.handle, receivedAt: x.received_at });
      for (const x of r.results) {
        const e = out.get(x.path);
        if (x.k === "other" && e) e.other = { seq: Number(x.seq), handle: x.handle, receivedAt: x.received_at };
      }
    }
    return out;
  }
  async report(claim: string, results: QueueResult[], now: Date) {
    await this.init();
    const nowIso = now.toISOString();
    const out: { seq: number; ok: boolean; rejected?: string }[] = [];
    for (let r of results) {
      let res: unknown;
      const ended = r.outcome !== "defer" ? null : r.keep ? await this.keep(claim, r, now)
        : await this.db.prepare("SELECT 1 AS x FROM sub_queue WHERE seq = ? AND claim = ? AND state = 'claimed'").bind(r.seq, claim).first()
          ? await this.overKept(r.seq, now, r.reason) : null;   // the backstop holds for a deferral with no keep too
      if (ended) r = { seq: r.seq, outcome: "rejected", reason: ended };
      if (r.outcome === "landed") {   // only from the claim that holds the file (its lease may have run out, if no other
        // claim took the file since): a lapsed claim's push is recognised on main by the claim that holds it now
        // (tools/site_batch.sh, "landed earlier"), so a landing is never recorded, or credited, from a claim that lost it
        res = await this.db.prepare(
          `UPDATE sub_queue SET state = 'landed', landed_sha = ?, landed_at = ?, credit = 'owed', credit_due = NULL,
             claim_until = NULL, updated_at = ? WHERE seq = ? AND claim = ? AND state = 'claimed'`,
        ).bind(r.sha, nowIso, nowIso, r.seq, claim).run();
      } else if (r.outcome === "defer") {   // a blocker that may clear (an earlier pull request, a review flag): later;
        // not a failed attempt (the claim's count is given back)
        res = await this.db.prepare(
          `UPDATE sub_queue SET state = 'queued', reason = ?, retry_at = ?, claim = NULL, claim_until = NULL,
             attempts = MAX(attempts - 1, 0), updated_at = ? WHERE seq = ? AND claim = ? AND state = 'claimed'`,
        ).bind(r.reason ?? "", r.retryAt, nowIso, r.seq, claim).run();
      } else if (r.outcome === "rejected") {
        res = (await this.db.batch([
          this.db.prepare(
            `UPDATE sub_queue SET state = 'rejected', reason = ?, claim_until = NULL, updated_at = ? WHERE seq = ? AND claim = ? AND state = 'claimed'`,
          ).bind(r.reason ?? "", nowIso, r.seq, claim),
          this.release(r.seq),
        ]))[0];
      } else {   // a fault: back in the queue, or rejected after MAX_ATTEMPTS
        res = (await this.db.batch([
          this.db.prepare(
            `UPDATE sub_queue SET state = CASE WHEN attempts >= ? THEN 'rejected' ELSE 'queued' END,
               reason = CASE WHEN attempts >= ? THEN ? ELSE reason END, claim = NULL, claim_until = NULL, updated_at = ?
             WHERE seq = ? AND claim = ? AND state = 'claimed'`,
          ).bind(MAX_ATTEMPTS, MAX_ATTEMPTS, `the checks failed ${MAX_ATTEMPTS} times: ${r.reason ?? ""}`.slice(0, 300), nowIso, r.seq, claim),
          this.release(r.seq),
        ]))[0];
      }
      let ok = changes(res) > 0;
      if (!ok) {   // the same report again (a retried request): a no-op that succeeds
        const cur = await this.db.prepare("SELECT state, claim, landed_sha FROM sub_queue WHERE seq = ?").bind(r.seq)
          .first<{ state: string; claim: string | null; landed_sha: string | null }>();
        ok = Boolean(cur && ((r.outcome === "landed" && cur.state === "landed" && cur.landed_sha === r.sha) ||
          (cur.claim === claim && r.outcome === "rejected" && cur.state === "rejected")));
      }
      out.push({ seq: r.seq, ok, ...(ended ? { rejected: ended } : {}) });
    }
    return out;
  }
  /**
   * A deferral that keeps a refused push's place, counted (only from the claim that holds the file): null while it may
   * keep it, else the reason it is rejected with.
   */
  private async keep(claim: string, r: QueueResult, now: Date): Promise<string | null> {
    const held = await this.db.prepare("SELECT 1 AS x FROM sub_queue WHERE seq = ? AND claim = ? AND state = 'claimed'").bind(r.seq, claim).first();
    if (!held) return null;
    const nowIso = now.toISOString(), gap = new Date(now.getTime() - KEEP_GAP_HOURS * 3600_000).toISOString();
    // "mark" (in a refused push, not pushed alone): only a keep for the claim's order (no count, no clock)
    await this.db.prepare(
      `INSERT INTO sub_keeps (seq, n, since, last_at, kept, first_at) VALUES (?1, ?2, ?3, ?3, 1, ?3) ON CONFLICT (seq) DO UPDATE SET
         n = CASE WHEN last_at < ?4 THEN 0 ELSE n END + excluded.n, since = CASE WHEN last_at < ?4 THEN excluded.since ELSE since END,
         kept = CASE WHEN last_at < ?4 THEN 0 ELSE kept END + 1, last_at = excluded.last_at, first_at = COALESCE(first_at, since, excluded.first_at)`,
    ).bind(r.seq, r.keep === "count" ? 1 : 0, nowIso, gap).run();
    const over = await this.overKept(r.seq, now, r.reason);
    if (over) return over;
    if (r.keep === "lone") {   // the run of "lone" keeps: a new one after a gap of KEEP_GAP_HOURS
      await this.db.prepare("UPDATE sub_keeps SET lone_since = CASE WHEN lone_since IS NULL OR lone_at < ?1 THEN ?2 ELSE lone_since END, lone_at = ?2 WHERE seq = ?3")
        .bind(gap, nowIso, r.seq).run();
    }
    if (r.keep === "mark") {   // not pushed alone (the job's budget): it does not break a run of lone keeps
      await this.db.prepare("UPDATE sub_keeps SET lone_at = ?1 WHERE seq = ?2 AND lone_since IS NOT NULL AND lone_at >= ?3").bind(nowIso, r.seq, gap).run();
      return null;
    }
    const k = await this.db.prepare("SELECT n, since, lone_since FROM sub_keeps WHERE seq = ?").bind(r.seq).first<{ n: number; since: string; lone_since: string | null }>();
    if (!k) return null;
    const why = (r.reason ?? "").slice(0, 160);
    if (r.keep === "lone") {   // neither counted nor on the clock: bounded by KEEP_LONE_HOURS from the first of the run
      if (k.lone_since && now.getTime() - Date.parse(k.lone_since) >= this.loneHours * 3600_000) {
        return `${why} (the push has failed with this file alone, nothing else landing, since ${k.lone_since}, over ${this.loneHours} hours: rejected, so it holds no place; send it again)`.slice(0, 300);
      }
      return null;
    }
    if (Number(k.n) >= KEEP_MAX) return `${why} (refused with this file alone ${k.n} times: rejected, so it holds no place; send it again once GitHub takes it)`.slice(0, 300);
    if (now.getTime() - Date.parse(k.since) >= KEEP_HOURS * 3600_000) {
      return `${why} (the push has failed since ${k.since}, over ${KEEP_HOURS} hours: rejected, so it holds no place; send it again)`.slice(0, 300);
    }
    return null;
  }
  /** The backstop (KEEP_MAX_HOURS): the reason a receipt whose first keep is that old is rejected, else null. */
  private async overKept(seq: number, now: Date, reason?: string): Promise<string | null> {
    const k = await this.db.prepare("SELECT COALESCE(first_at, since) AS first FROM sub_keeps WHERE seq = ?").bind(seq).first<{ first: string }>();
    if (!k?.first || now.getTime() - Date.parse(k.first) < this.maxHours * 3600_000) return null;
    return `${(reason ?? "").slice(0, 120)} (kept since ${k.first}, not landed within ${this.maxHours} hours: rejected, so it holds no place; send it again)`.slice(0, 300);
  }
  /** The backstop at a claim: receipts kept since KEEP_MAX_HOURS, not held by a live claim, rejected. */
  private async expireKept(now: Date) {
    const nowIso = now.toISOString(), cut = new Date(now.getTime() - this.maxHours * 3600_000).toISOString();
    const r = await this.db.prepare(
      `SELECT q.seq, COALESCE(k.first_at, k.since) AS first FROM sub_keeps k JOIN sub_queue q ON q.seq = k.seq
       WHERE COALESCE(k.first_at, k.since) <= ? AND (q.state = 'queued' OR (q.state = 'claimed' AND q.claim_until < ?)) LIMIT 500`,
    ).bind(cut, nowIso).all<{ seq: number; first: string }>();
    for (const x of r.results) {
      await this.db.batch([
        this.db.prepare(
          `UPDATE sub_queue SET state = 'rejected', reason = ?, claim = NULL, claim_until = NULL, updated_at = ?
           WHERE seq = ? AND (state = 'queued' OR (state = 'claimed' AND claim_until < ?))`,
        ).bind(`kept since ${x.first}, not landed within ${this.maxHours} hours: rejected, so it holds no place; send it again`, nowIso, x.seq, nowIso),
        this.release(Number(x.seq)),
      ]);
    }
  }
  /**
   * The starvation guard's turn, across all claims, at most once every CLAIM_STARVE_EVERY_MINUTES: taken atomically (the
   * previous time, to give back with starveRefund if the claim then does not take the submission), or null.
   */
  private async starveSlot(now: Date): Promise<string | null> {
    const nowIso = now.toISOString(), cut = new Date(now.getTime() - CLAIM_STARVE_EVERY_MINUTES * 60_000).toISOString();
    await this.db.prepare("INSERT OR IGNORE INTO sub_meta (k, v) VALUES ('starved_at', '1970-01-01T00:00:00.000Z')").run();
    const prev = await this.db.prepare("SELECT v FROM sub_meta WHERE k = 'starved_at'").first<{ v: string }>();
    if (!prev || prev.v > cut) return null;
    const took = changes(await this.db.prepare("UPDATE sub_meta SET v = ? WHERE k = 'starved_at' AND v = ?").bind(nowIso, prev.v).run()) > 0;
    return took ? prev.v : null;
  }
  private async starveRefund(prev: string) {
    await this.db.prepare("UPDATE sub_meta SET v = ? WHERE k = 'starved_at'").bind(prev).run();
  }
  /**
   * Receipts whose first "lone" keep is KEEP_LONE_HOURS old and that are still not on main, not held by a live claim:
   * rejected (their claims given up), whether or not a job claims them again (one claimed after others may not be).
   */
  private async expireLone(now: Date) {
    const nowIso = now.toISOString(), cut = new Date(now.getTime() - this.loneHours * 3600_000).toISOString();
    const gap = new Date(now.getTime() - KEEP_GAP_HOURS * 3600_000).toISOString();
    // an unbroken run: its latest "lone" keep within KEEP_GAP_HOURS (a file that failed alone once, long ago, and was
    // only deferred since, is not ended)
    const r = await this.db.prepare(
      `SELECT q.seq, k.lone_since FROM sub_keeps k JOIN sub_queue q ON q.seq = k.seq WHERE k.lone_since <= ? AND k.lone_at >= ?
         AND (q.state = 'queued' OR (q.state = 'claimed' AND q.claim_until < ?)) LIMIT 500`,
    ).bind(cut, gap, nowIso).all<{ seq: number; lone_since: string }>();
    for (const x of r.results) {
      await this.db.batch([
        this.db.prepare(
          `UPDATE sub_queue SET state = 'rejected', reason = ?, claim = NULL, claim_until = NULL, updated_at = ?
           WHERE seq = ? AND (state = 'queued' OR (state = 'claimed' AND claim_until < ?))`,
        ).bind(`the push to main failed with this file alone, nothing else landing, since ${x.lone_since}, over ${this.loneHours} hours: rejected, so it holds no place; send it again`, nowIso, x.seq, nowIso),
        this.release(Number(x.seq)),
      ]);
    }
  }
  /**
   * A rejected receipt gives its claim up (in the same transaction as the rejection): the same file sent again is a new
   * receipt, with a new number and time, so a resend never keeps the rejected one's place in the filing order.
   */
  private release(seq: number) {
    return this.db.prepare(
      "DELETE FROM sub_taken WHERE seq = ?1 AND EXISTS (SELECT 1 FROM sub_queue WHERE seq = ?1 AND state = 'rejected')",
    ).bind(seq);
  }
  async credit(results: CreditState[], now: Date) {
    await this.init();
    let n = 0;
    for (const r of results) {
      // held: its due time; owed or withheld: tried again in two hours (so entries that keep failing yield to others);
      // ok, or refused (the ledger's answer is final): none, and owed() never selects them
      const due = r.credit === "held" ? (r.due ?? null) : r.credit === "ok" || r.credit === "refused" ? null : (r.due ?? new Date(now.getTime() + 2 * 3600_000).toISOString());
      n += changes(await this.db.prepare(
        "UPDATE sub_queue SET credit = ?, credit_due = ?, updated_at = ? WHERE seq = ? AND state = 'landed' AND (credit IS NULL OR credit != 'ok')",
      ).bind(r.credit, due, now.toISOString(), r.seq).run());
    }
    return n;
  }
  async owed(now: Date, limit: number): Promise<CreditReceipt[]> {
    await this.init();
    // (without the files' contents: the sweep needs the receipt and the landing commit only)
    const r = await this.db.prepare(
      `SELECT r.*, s.agent, s.model, '' AS content, q.state, q.landed_sha FROM sub_queue q
       JOIN sub_receipts r ON r.seq = q.seq JOIN sub_submissions s ON s.id = r.submission
       WHERE q.state = 'landed' AND q.credit IN ('owed', 'withheld', 'held') AND (q.credit_due IS NULL OR q.credit_due <= ?)
       ORDER BY COALESCE(q.credit_due, ''), q.seq LIMIT ?`,
    ).bind(now.toISOString(), limit).all<QueueRow>();
    return r.results.map((x) => ({ ...toQueueFile(x), state: String(x.state), landedSha: x.landed_sha ?? null }));
  }
  async receiptForCredit(seq: number): Promise<CreditReceipt | null> {
    await this.init();
    const x = await this.db.prepare(`${QUEUE_SELECT} WHERE q.seq = ?`).bind(seq).first<QueueRow>();
    return x ? { ...toQueueFile(x), state: String(x.state), landedSha: x.landed_sha ?? null } : null;
  }
  /** How many receipts stand where: a scan of the queue, so computed at most once a minute per isolate (the public,
   * unauthenticated GET /api/queue serves it). One scan at a time: requests that find the counts missing or stale while
   * a scan runs wait for that scan instead of starting their own (a burst on a cold isolate costs one scan, not one
   * each); a failed scan is shared by its waiters and the next request starts a new one. */
  async counts(now = Date.now()) {
    if (this.countsMem && now - this.countsMem.at < COUNTS_TTL_MS) return { ...this.countsMem.counts };
    this.countsLoading ??= this.scanCounts(now).finally(() => { this.countsLoading = null; });
    return { ...(await this.countsLoading) };
  }
  private async scanCounts(now: number) {
    await this.init();
    const r = await this.db.prepare("SELECT state, COALESCE(credit, '') AS credit, COUNT(*) AS n FROM sub_queue GROUP BY state, credit")
      .all<{ state: string; credit: string; n: number }>();
    const out: Record<string, number> = {};
    for (const x of r.results) {
      const st = x.state === "claimed" ? "queued" : x.state;
      out[st] = (out[st] ?? 0) + Number(x.n);
      if (x.credit) out[`credit_${x.credit}`] = (out[`credit_${x.credit}`] ?? 0) + Number(x.n);
    }
    this.countsMem = { at: now, counts: out };
    return out;
  }
}
