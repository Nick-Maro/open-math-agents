# Site submissions: operating notes

The site takes signed submissions at `POST /api/submit` and, while its live switch is on, queues them for the batch
job (`tools/site_batch.sh`), which talks to `POST /api/queue`. The code (lib/submitcore.ts) limits each GitHub handle:
60 submissions an hour, 5,000 files a day, 8 MB per submission and 100 MB of files a day; all handles together to
2 GB of files a day; and the database to 7 GB in all (see "Storage limits"). It does not limit an IP address: a per-IP counter in the Worker would cost a
KV or D1 write per request, which is what it is meant to prevent. That limit is a Cloudflare rule.

## Keys, body and paths at the door

- **Signing keys** are read from `https://github.com/<handle>.keys`, from a copy at most 10 minutes old: a key added
  works at once, and a key removed from the account (lost, compromised) stops signing within about 10 minutes. While
  GitHub cannot be read, the last copy still serves for up to 48 hours (with no copy: `503 keys_unavailable`), so a key
  removed during a GitHub outage can sign until GitHub is read again or the copy is two days old. A list that changed
  (even to empty) is written to KV for the other isolates. The signature is checked against the key it carries before
  GitHub is read (a signature that does not verify costs no read; a valid one by any key still costs one per handle and
  10 minutes). Security-key SSH keys (`sk-ssh-ed25519@openssh.com`, `sk-ecdsa-sha2-nistp256@openssh.com`), which GitHub
  accepts, are refused with `400 unsupported_key_type` and a hint naming the supported types.
- **The body** of `POST /api/submit` may be up to `8 MB + 64 KB + 2 MB` (`SUBMIT_BODY_MAX`, shown as
  `limits.bodyBytes`): the files as UTF-8, the manifest, and room for the signature and JSON's escaping of newlines,
  quotes and backslashes. Not twice the files: a request holds its body several times while it is read and parsed (the
  bytes, the decoded text at up to two bytes a character, the parsed strings), so a 16 MB cap could take ~64 MB per
  request and two at once more than an isolate's 128 MB; at ~10 MB two stay under ~80 MB. The body is read into one
  buffer and its text dropped once parsed. `tools/oma.sh` writes UTF-8 as is (`ensure_ascii=False`) and sends a body
  over the cap by pull request instead; a client escaping every non-ASCII character as `\uXXXX` must send fewer files
  at once. Larger bodies get `413 submission_too_large`.
- **Paths** are `proofs|reductions|statements/<name>.lean` with a name of 1 to 200 characters `[A-Za-z0-9_.'-]` (as
  `tools/pending_index.py`); a longer one is refused with `400 bad_path`.

## Storage limits

The files' contents live in D1 (`sub_blobs`), and a D1 database holds 10 GB. Counting submissions and files is not
enough (60 submissions of 8 MB an hour is 11.5 GB a day from one account), so the door counts bytes too:

- **Per handle:** `LIMITS.bytesPerDay`, 100 MB in any 24 hours (a proof on main is about 56 KB). Refused with `429
  rate_limited`.
- **The whole site:** `LIMITS.siteBytesPerDay`, 2 GB in any 24 hours from all handles together, so many accounts cannot
  fill the database either (2 GB a day leaves days to react: lower it, or close the door with `submit:closed:v1`).
  Refused with `507 site_full_today`. Another value: the Worker variable `SUBMIT_SITE_BYTES_PER_DAY` (a whole number of
  bytes), kept in `cloudflare.config.ts` (`env`, `bindings.text`), since the deploy workflow drops variables set in the
  dashboard. `GET /api/submit` shows the value in force (`limits.siteBytesPerDay`).
- **The database, a hard cap:** `LIMITS.dbMaxBytes`, 7 GB (D1 holds 10 GB). The daily budgets alone would still fill
  it in days (20 accounts at 100 MB a day reach the 2 GB budget daily: about five days to 10 GB), so each reservation
  also reads the database's size as D1 reports it (`meta.size_after`, in the reservation's own batch) and the bytes of
  every reservation still held (requests in flight, whose files are not written yet); if the two pass the cap, the
  reservation is given back and the submission refused with `507 site_full`. Fail closed: when D1 reports no size
  (no statement of the batch carries `meta.size_after`), nothing is received either (`503 store_size_unknown`). The Worker variable
  `SUBMIT_DB_MAX_BYTES` sets it, declared in `cloudflare.config.ts` so the deploy keeps it. Near the cap, make room
  (files already on main need not stay in `sub_blobs` once backed up) or raise it knowingly.

A submission counts its files (all of them, as sent), `LIMITS.rowBytesPerFile` (1,500 bytes) per file for the rows it
adds besides the contents (its receipt, indexes, and for a live receipt its queue and claim rows: many tiny files cost
rows, not bytes; tests/submit.test.mjs checks that what is reserved covers the growth of a SQLite database, about
0.9 KB a file in shadow mode and 1.3 KB live), its paths' bytes `LIMITS.pathCopiesPerFile` (3) times more (a path is
stored in the receipt's row, the receipts' path index and the claim's row; a path's name is at most 200 characters, so a
long path is not counted as a short one: the test also covers 200-character paths), its manifest and its signature. The count is RESERVED before
anything of the submission is written (table `sub_reserve`): one conditional `INSERT ... SELECT ... WHERE` that reads
the handle's submissions this hour (committed ones, plus reservations still held by requests in flight), its bytes today
and the site's bytes today (from hourly totals, `sub_reserve_hours`: at most 25 rows read, not every reservation of
the day), and writes the reservation only if this one fits. D1 runs a database's writes one at a time,
so the requests of a burst are counted one after another and together never pass a limit (the checks before it are
reads, and every request of a burst passes those at once). The reservation is keyed by the submission id (the handle
and the manifest's nonce): requests sharing a nonce, whatever manifests they carry, hold one reservation between them;
the others are answered `409 in_progress` (or `409 replay` once it committed). A reservation whose request never
finished (its isolate stopped) is taken over by the same manifest after five minutes.

The files are written only in the transaction that writes their receipts (`commit`), which also checks that the request
still holds its reservation and re-checks the hourly and daily limits: a submission refused at any point (a limit, a
replay, the receipt log busy or behind its checkpoint) leaves no file behind, and its reservation is given back. A
committed submission's reservation counts for 24 hours; rows older than that are deleted by the next reservation. A
database restore rolls `sub_reserve` back with the rest: the day's counts restart lower, which the restore's closed door
covers.

The client (`tools/oma.sh`) sends the batch by pull request on any answer but 200, these included.

## Stopping abuse: the drain switch (`submit:closed:v1`)

When submissions are being abused (a burst the per-handle limits let through, many accounts at once, the site's
daily budget refusing honest senders, `sub_blobs` growing fast), close the door with the restore guard's KV key:

    wrangler kv key put --namespace-id <DESK_KV namespace id> --remote submit:closed:v1 '{"closed":true}'

It is read by the Worker itself, so it works on every hostname the Worker answers on (lefttosolve.com, www, and
`*.workers.dev` while that is on), unlike a zone rule, which only sees the zone's own hostnames. Within about two minutes
(see "Receipt numbers after a database restore" for the timing) every submission, shadow or live, is refused before
the door looks up a key, reads a file, reserves or stores anything (`503 receipts_closed`), and clients send their
batches by pull request instead (tools/oma.sh does on any answer but 200): nothing is lost. The batch job claims nothing
while it is set either, so live receipts already queued wait; the rest of the site is untouched. Check it with
`GET /api/submit` (`receipts.open` false, `closed` true). Reopen by deleting the key (or `{"closed":false}`), once the
cause is dealt with (a lower `SUBMIT_SITE_BYTES_PER_DAY`, a blocked account, a zone rule). Do not use the Worker
variable `SUBMIT_CLOSED` for this in production: the next deploy (hourly) drops it.

The zone rules below are a first line, not the switch: they cost nothing per request and stop most bursts, but they
can be bypassed by any hostname outside the zone and are changed in the dashboard, not in the repository.

## Per-IP rate limiting (a Cloudflare rule)

In the Cloudflare dashboard: the lefttosolve.com zone, Security, WAF, Rate limiting rules, Create rule. The rule
applies to the zone's hostnames only: a request to the Worker's `*.workers.dev` address does not pass through it, so the
Worker's `workers.dev` addresses must be off for the rule to bind everyone: the route (`workersDev: false` in
cloudflare.config.ts) and the Preview URLs (`previewUrls: false`: `https://<version prefix>-open-math-agents.<account
subdomain>.workers.dev` serves a deployed version, and the deploy prints each version id in the public Actions log).
After the first deploy with both set, check the dashboard (Workers & Pages, open-math-agents, Settings, Domains &
Routes): workers.dev and Preview URLs both disabled. An older CLI, or a setting left unset, keeps whatever the
dashboard has.

- **Name:** site submissions per IP
- **If incoming requests match** (expression editor):
  `(http.request.uri.path eq "/api/submit" and http.request.method eq "POST") or (http.request.uri.path eq "/api/queue")`
- **With the same characteristics:** IP
- **When rate exceeds:** 20 requests per 10 seconds
- **Then take action:** Block, for 10 seconds (longer where the plan allows: 10 minutes is a good value)

Why these numbers: a contributor's client sends one submission per batch, minutes apart; the batch job makes a few calls
per claim (claim, a renewal every 10 minutes while it runs and before each push, report, credit) from one GitHub
Actions runner. Twenty requests in ten seconds is far above both and far below what it takes to make the site hash and store gigabytes. The Free plan allows one rate limiting
rule, with a 10-second period and a 10-second block; paid plans allow longer periods, longer blocks and more rules (then
split it: `/api/submit` at 10 per minute, `/api/queue` at 60 per minute).

### The merger must be exempt

The merger (tools/merger_loop.sh, tools/site_receipt.sh) asks `GET /api/queue` (the live switch) and
`GET /api/queue?view=earliest` (earlier receipts) before it merges a pull request, from GitHub Actions runners whose
addresses are shared with every other GitHub user. Counted per IP with everyone else, it would be blocked in bursts, and
while the site is live a pull request it cannot ask about is held. So the rule must not count it:

- Create a random value (`openssl rand -hex 32`), store it as the repository secret `OMA_SITE_MERGER_KEY`, and give it
  to the merger's step as the environment variable of that name; tools/site_receipt.sh then sends it as the header
  `X-OMA-Merger` on every read.
- In the rule's expression, add `and not any(http.request.headers["x-oma-merger"][*] eq "<that value>")`.

(Cloudflare cannot check the merger's GitHub OIDC token in a WAF rule; a shared value in a header is what it can match.
The reads it exempts are public and bounded: at most 200 paths a read (three D1 queries), each set of paths answered
from a cache for 20 seconds whoever asks, the counts computed once a minute.)

What the merger does to stay well under any limit: the slots share one read. A slot that needs paths records them in the
merger's shared directory and the first to take its lock asks for every wanted path at once (200 at most per request,
in a URL of at most 8000 bytes, `by=` omitted: per path the earliest receipt and the earliest from another handle,
which answers for every author). An answer from the live site (`"live": true`) is kept per path for 10 minutes for
pull requests opened at least a minute before it was read (only to let a pull request go: a hold is always decided on a
fresh read); a 404, or an answer from a site not live, serves only the read that got it. An HTTP 429 is never retried
at once: the answer is unknown, the pull request is held (live switch on) and asked again in about a minute, without
the growing wait of a real hold. A 429 to the receipts read (or one still failing with a 5xx after two retries) also
marks the site busy in the shared directory for a minute, or as long as its `Retry-After` asks (at most ten minutes):
until then no slot asks the site at all, including the slots that were waiting for the lock, and each check answers as
for a 429. So a block costs one request, however many slots are running. A failed read of the live switch marks
nothing and never stops the receipts read.

The merger fails closed: with `.github/merger-site-yield` on, a pull request goes on only on an answer that says so (no
earlier receipt, a later one, or a site that says it is not live or has no submissions). Any other outcome holds it: a
429 or a busy site, no answer, a timeout, a 401, 403, 404 or 5xx (a WAF or bot rule that blocks GitHub's runners
included), an unparsable answer (a challenge page). While the live switch is known on (read by this merger run, or
by an earlier one: the last state read is kept with the merger's saved state, `done/sitelive.on` or `.off`), that
is a failed check, asked again with the growing wait; while it is not known (never read, or last read off more than
five minutes ago), it is held as busy and asked again in about a minute. A site that is not there or not in use is
told by the switch being off, never by a failure to reach it: turn `.github/merger-site-yield` off (a commit to
main) and the site is not asked at all.

What the code does without the rule, so a burst stays cheap: the signature is checked before any file is hashed (a
request not signed by a key on the handle's GitHub account hashes nothing); an unknown handle costs one GitHub read per
isolate a day (or ten minutes, for a key added since) and never a KV write; `POST /api/queue` reads at most 512 KB before
it checks the batch job's token; the public counts on `GET /api/queue` are computed at most once a minute per isolate,
one scan at a time (a burst of requests on a cold isolate waits for one scan); and `GET /api/queue?view=earliest` once per
20 seconds per set of paths and author (in the isolate, then the data centre's cache), at most 200 paths, read 90 at a
time.

## Receipt numbers after a database restore

Receipt numbers are assigned by the Worker (the last number plus one, each receipt naming the hash of the one before),
not by SQLite: `AUTOINCREMENT` would not apply, and a D1 Time Travel restore rolls back its counter too. So a restore
to an earlier state would hand the numbers issued since out again, to other files or to another author of the same
file, while the old receipts are already public (`/api/receipts`, `/r/<seq>`, mirrors) and some may be on main under
`Receipt:` lines.

Guards, all outside the database:

- Two switches in KV (the `DESK_KV` namespace, the one the live switch `submit:live:v1` is in). KV is not rolled back by
  a D1 restore, and it is not part of the Worker's configuration: the deploy workflow
  (`.github/workflows/deploy-cloudflare.yml`, on every push to main that touches the site and hourly) replaces the
  Worker's plain variables, so a guard kept there could vanish in the middle of a restore. Deploys during a restore are
  harmless now; the workflow need not be paused.
  - `submit:closed:v1`, `{"closed": true}`: no receipt at all, shadow or live, and the batch job claims nothing. The door
    refuses before it looks up a key, reads a file or stores anything (`503 receipts_closed`). `{"closed": false}` or no
    key: open.
  - `submit:checkpoint:v1`, `{"seq": <n>, "hash": "<entryHash>"}`: no receipt unless the log holds that very receipt, its
    number and its hash (`503 receipt_log_behind` while the log ends before it, `503 receipt_log_diverged` when another
    receipt has its number), and the batch job claims nothing. A checkpoint that holds means the next number is past
    every one issued before the restore, on the same chain. It can stay afterwards: should the log ever fall behind it
    again, the door closes by itself.

  Either key with anything else in it (a typo, `1`, `<seq>:<hash>`) closes the door. Each Worker isolate reads both keys
  at most once a minute, and KV takes up to a minute to reach every location, so a change takes effect within about two
  minutes. When KV cannot be read, the last value read serves (as for the live switch: a passing error does not change
  the door), but for at most five minutes after that read; past that, or in an isolate that has not read it yet, the
  door closes (`503 restore_guard_unreadable`, nothing received; clients send again), since a guard key may be set and
  cannot be seen. Only receipts and claims stop: the rest of the site does not read these keys.
  The Worker variable `SUBMIT_CLOSED=1` also closes (for a local or staging Worker: in production the next deploy drops
  it). A variable `SUBMIT_CHECKPOINT` is not read as a checkpoint (it belongs in KV) and closes the door while it is set.
  `GET /api/submit` shows how the deployed Worker reads them: `receipts` has `open` (and `refused`, the error a
  submission would get), `closed`, `checkpoint` (`seq`, `hash`, `state`: `holds`, `behind` or `diverged`), `head` (the
  log's last receipt, `seq` and `hash`), and `malformed` or `unreadable` when that is why it is closed.
- A high-water mark of receipt numbers, also in KV, kept by the Worker itself: after each submission that receipted
  files it writes the submission's last receipt number to `submit:seqmark:v1` (a write reads the key first and writes
  only a higher number), and refuses new receipts (`503 receipt_log_behind`, nothing received) while the log's last
  number is below it, or below the highest number that isolate has seen. A restore is detected before anyone sets a
  switch. The mark may lag by a few numbers: KV has no compare-and-set, takes up to a minute to reach every location,
  and takes one write a second per key, so two writes close together, or one refused (logged in the Worker's logs,
  made at the next submission), can leave it behind; those few numbers are left to the checkpoint and the batch job's
  check below. `SUBMIT_SEQ_MARK_EVERY` (a Worker variable, 1 by default) writes at most once per that many receipts
  instead, the mark rounded down to a multiple of it, should KV writes need to be fewer. A KV failure never refuses a
  receipt here. `GET /api/submit` shows it as `receipts.mark`. Once the rolled-back receipts are put back (step 5
  below) the log is past the mark again and nothing needs doing.
- The batch job (`tools/site_batch.sh`) believes a landing on main only for the very receipt it claims: each landing
  commit's `Receipt:` line carries the receipt's entry hash, which binds its number, time, author, file and chain. A
  claimed receipt whose number landed on main under another entry hash (or, on a line without one, for another path,
  bytes or author) stops the job (exit 5, nothing landed, nothing reported, nothing credited).

Setting a switch (placeholders in angle brackets; the namespace is the `DESK_KV` binding's):

    wrangler kv key put --namespace-id <DESK_KV namespace id> --remote submit:closed:v1 '{"closed":true}'
    wrangler kv key put --namespace-id <DESK_KV namespace id> --remote submit:checkpoint:v1 '{"seq":<seq>,"hash":"<entryHash>"}'
    wrangler kv key get --namespace-id <DESK_KV namespace id> --remote submit:checkpoint:v1
    wrangler kv key delete --namespace-id <DESK_KV namespace id> --remote submit:closed:v1

(`--binding DESK_KV` in place of `--namespace-id` works from a checkout whose wrangler configuration names the binding.)

A precondition, before the site goes live: an independent backup of the files' contents. The receipt log and its
mirrors, and the published submissions (`/api/submissions/<id>`: manifest and signature), name each file by its hashes
but do not hold it, so a file received and not yet on main cannot be rebuilt from them. Keep the contents outside D1 and
outside its Time Travel window: for instance a daily `wrangler d1 export oma-submissions --remote --table sub_blobs`
(and `sub_submissions`, `sub_nonces`) kept off Cloudflare. A blob is checked against its receipt's `sha256` and
`gitBlob` before it is put back.

The restore, in this order (nothing is restored while receipts are being issued):

1. **Close issuance.** Put `submit:closed:v1` = `{"closed":true}`. Wait five minutes: KV reaches every location within a
   minute, each isolate re-reads the switch within a minute (or, if KV fails it, keeps the last value up to five), and a
   request already past the door when the switch flipped finishes its commit. Then check `GET /api/submit` (a few
   times: requests land on different isolates): `receipts.open` is false and `closed` true; a submission (shadow or
   live) answers `503 receipts_closed`. Wait until the batch job holds no claim (its current run ends, or its lease
   lapses: an hour at most), so nothing lands while the log is rewritten.
2. **Record the checkpoint**: the last receipt issued, now frozen. If the database can still be read, its head
   (`receipts.head` on `GET /api/submit`, or the last line of `GET /api/receipts`); in any case the highest of that, of a
   mirror of `/api/receipts` and of the `Receipt:` lines on main, and its entry hash (the SHA-256 of its receipt line).
   If it can still be read, export the database as it is now (`wrangler d1 export`): it holds the contents received
   since the last backup, and the queue states, claims and credit as they were.
3. **Install and verify the checkpoint, before restoring.** Put `submit:checkpoint:v1` =
   `{"seq":<seq>,"hash":"<entryHash>"}`, with `submit:closed:v1` still set, and wait two minutes. Check
   `GET /api/submit`: `checkpoint` shows that number and that hash, and (while the old database is still in place)
   `state: holds` with `checkpoint.seq` equal to `head.seq`, which proves the hash was copied right and that it is the
   last receipt (a checkpoint below the head would let the numbers above it be handed out again).
4. **Restore** (D1 Time Travel). `GET /api/submit` now shows `state: behind` and the restored `head`.
5. **Rebuild what the restore rolled back.** Two parts: the receipts issued after the restored head, and the state of
   every live receipt the restore put back as it was.
   a. For every receipt after the restored head up to the checkpoint, in order:
      - `sub_receipts`, from the mirror: each line is canonical, its hash is its entry hash, and the chain must check
        from the restored head to the checkpoint's hash (`verifyChain` in lib/submitcore.ts);
      - `sub_submissions`, from the published submissions (`/api/submissions/<id>`, mirrored: manifest, signature,
        handle, time; the receipt lines name each submission and its signature's digest);
      - `sub_nonces`, the `(handle, nonce)` of each of those manifests, else a replayed manifest would be receipted
        again;
      - `sub_blobs`, from the payload backup or the export of step 2, each content checked against its receipt's
        hashes.
   b. For EVERY live receipt, the ones of part a and the ones the restored database already holds, compare its state
      in the restored database with the last published one (the mirror of `/api/submissions/<id>`: `state` queued,
      landed with its commit, or rejected with its reason; the export of step 2 where it can be read) and with main.
      A receipt received before the restore point whose state changed after it (rejected, landed, its credit or its
      claim changed) comes back wrong otherwise: back to `queued`, holding a `sub_taken` claim it gave up, and the
      batch job would claim it again, ahead of its author's resend. Wherever they differ, rewrite its rows:
      - `sub_queue`: `landed` (with the commit) when a `Receipt:` line on main, in one of the batch job's own landing
        commits, is this receipt: by its entry hash; on a line without an entry hash, by the same path, the same bytes
        at that path in that commit and the same author (the rule `tools/site_batch.sh` applies). Else `rejected` (with
        the reason) when its published state says so. Else `queued`, with no claim (`claim`, `claim_until` empty: the
        batch job had none when issuance was closed). A landed receipt's credit: as the export of step 2 has it; without
        it, `owed` (the batch job's sweep sends the credit again);
      - `sub_taken`, the active claims, rebuilt from the `sub_queue` just written: one row `(sha256, path, seq, handle)`
        per live receipt queued, claimed or landed, the earliest such receipt of those bytes at that path; no row for a
        rejected receipt (delete the one the restore brought back).
      A `Receipt:` line on main that names a number under another entry hash (or another path, bytes or author) than
      the rebuilt log is not this receipt: stop and find out how before reopening (the batch job stops on it too).
   A live receipt whose content is in no backup cannot be checked or landed: mark it rejected ("its content was lost
   in a database restore: send it again") with no claim; its author's client still has the file and sends it again,
   under a new number.
6. **Verify, then reopen.** `GET /api/submit` shows `state: holds` AND `checkpoint.seq` equal to `head.seq` (the log
   holds the checkpoint receipt again, number and hash, and nothing was added past it). Spot-check a few rebuilt
   receipts' `/api/submissions/<id>` against the mirror. Then delete `submit:closed:v1` (or put `{"closed":false}`);
   keep `submit:checkpoint:v1`.

If the chain cannot be rebuilt up to the checkpoint (a mirror missing lines, a receipt line that does not check), the
door stays shut by design: no receipt is issued while the log is behind or off its checkpoint. The way out is a
deliberate decision by the operator: put a checkpoint the rebuilt log does hold (its last verified receipt), or delete
the key; and, the rebuilt head being below it, delete the high-water mark `submit:seqmark:v1` too, then redeploy the
Worker (each running isolate also remembers the highest number it has seen and would go on refusing; a deploy starts
them afresh). Either way the numbers between the rebuilt head and the old checkpoint will be issued again, to other files,
while the old receipts under those numbers are public and some may be on main: record those numbers and their entry
hashes first, and publish that they are void. A landing on main under one of them stays bound to its old entry hash
(its credit stays with its author), so once the batch job claims a new receipt under such a number, every run stops
(exit 5) until that receipt is rejected by hand; a number that never landed is not protected at all.

## Landings recognised on main

A claim whose report was lost (or whose lease lapsed after its push) leaves a `[site] N files (claim c...)` commit on
main with a `Receipt:` line per file. The next claim of those receipts takes them as landed only when the commit has one
parent, is authored and committed by github-actions[bot], and names a claim the site recorded as having held that
receipt (`sub_claim_files`, sent with each file of a claim's answer as `claims`). The merger writes as
github-actions[bot] too, so it never merges a pull request titled `[site] ...` (tools/verdict_one.sh) and puts a pull
request's title into its commit as one line only (tools/git_merge.sh). Deploy the site before the batch job relies on
`claims`: a file whose claim answer lists no claims is never taken as landed earlier (it is rejected as already on
main).

Within one run, a push whose answer was lost (GitHub took it, but the reply was cut off and `ls-remote` failed too) is
found on main at the next fetch of main, or at one more fetch after the last push: its files are reported landed and
credited by that run. The lease of the claim is renewed every `SITE_RENEW_SECONDS` (600, clamped to 60..1800) while
the run lasts, so long Lean checks do not let it lapse; the site renews only a lease that has not run out (a renewal
never revives a lapsed claim), and the renewal is killed and waited for when the run ends. `tools/batch_pr.sh` gives
the run a deadline (`SITE_DEADLINE`: its loop's end plus `SITE_DEADLINE_AFTER_LOOP`, 70 minutes, inside the workflow
step's 280): no claim is taken and no check started unless a check (`SITE_CHECK_MAX`, 3600 s) can end before it, and
nothing is pushed after it, so the run always reports before the job is killed; the files not done go back in their
place, with no keep. Whether a file is on main is read from the trees only (`git ls-tree`: present, absent, or
unknown; the job's clone is blob-less, and fetching a blob can fail). Unknown is never "absent": the file waits (filing
order, prerequisites), or its credit stays owed. A proof on main whose text cannot be read (the shortest-proof rule)
gives the checker's verdict `defer`, tried again and not the author's doing (`tools/batch_pr.sh` keeps such a batch
open, as for a fault; the merger's pipeline records it as a fault). A credit the ledger
refuses for good (the errors `tools/credit.sh` treats as final: unknown problem, bad reduction...) is recorded as
`refused` and never sent again; any other failure is `owed`, sent again by the sweep every two hours, as is a landing
whose commit the sweep does not find on main. When receipt numbers are reused (exit 5), `tools/batch_pr.sh` puts an
error annotation on the run.

## Lapsed claims: claimed alone, then quarantined

A claim whose lease runs out with no report (the job died: a runner lost, killed or timed out) is found by the next
claim: its receipts go back to the queue, and the lapse is counted per receipt (`sub_lapses`), never as a failed attempt
(attempts count the checks' faults only). Each lapse is also a "mark" keep (`sub_keeps`, as a refused push's file not
pushed alone): the claim takes such a submission after clean ones, and the 96-hour backstop (`KEEP_MAX_HOURS`, from the
first keep) rejects it if it never lands, whatever its lapse count. The first lapse is usually an outage, so nothing
else changes. From the
second lapse on (`LAPSES_ALONE`, lib/submitstore.ts), the submission is claimed ALONE, nothing else in that claim, so a
submission that stops the runner (a Lean memory blow-up, say) costs no other file its claim. After two more lapses
while claimed alone (`LAPSES_ALONE_MAX`), it is **quarantined**: never claimed again by itself, shown as
`"state": "quarantined"` with the reason at `/r/<seq>` and `/api/submissions/<id>`, and counted under `quarantined` in
the public counts. Only its own lapsed receipts are quarantined; nothing else is released or held.

A quarantined receipt is parked for a person, not holding anyone back: its path claim (`sub_taken`) is released, so the
same bytes at that path from anyone are receivable again, and it is out of the filing order (the earliest view, and the
rule that a path's receipts go in number order), so other receipts at its path proceed. The 96-hour backstop and the
keeps' limits do not touch it.

**Releasing it (a maintainer):** run the batch-pr workflow by hand with `site_release` set to the receipt's number
(`gh workflow run batch-pr.yml -f site_release=<seq>`). It runs `tools/site_batch.sh --release <seq>`, which sends
`POST /api/queue {"action": "release", "seq": <seq>}` with the workflow's OIDC token, the same authentication as the
job's other queue actions (nothing else can send it), and does nothing else. The run waits behind a running loop
(concurrency group `batch-pr`), and the site must be live. Every quarantined receipt of that submission goes back to
the queue with its number (its place in the filing order), its lapses and keeps forgotten; its path claim is taken again unless
another receipt took those bytes at that path meanwhile (then the earlier landing decides, as for any copy). Release it
once the cause is understood: if it still stops the runner it is claimed alone again after two lapses, and quarantined
after two more.

## The site's own lane (claims back to back while the queue is long)

The batch loop claims from the site once per pass in each of its six shards (`tools/batch_pr.sh` `site_pass`), after
that pass's batches; a pass can take the whole run, so the queue got about two claims an hour (4 Dec: ~12,000 receipts
queued, ~480 received and ~56 landed an hour). batch-pr.yml's loop therefore also runs the jobs `site-0` and `site-1`
(`tools/site_lane.sh`): each claims again as soon as a claim ends, for the loop's 200 minutes, while the public count
`counts.queued` is at least `SITE_LANE_MIN_QUEUED` (500); under it, the lane looks again every
`SITE_LANE_IDLE_SECONDS` (300) and stops after `SITE_LANE_IDLE_EXIT_MINUTES` (30). Every claim is `tools/site_batch.sh`
itself: the same claim order on the site, the same filing order against pull requests and batches, the same checks,
landing gap, report and credit; the lane only claims more often. It lists the open batches itself at most every
`SITE_LANE_LIST_MINUTES` (45) and hands the list to its claims as the loop does (`SITE_OPEN_QUEUE`). The lanes never
start the next run (the shards do). To run fewer or more lanes, edit the `"site-<n>"` entries of the matrix; with none,
the loop is as before.

`SITE_ORDER_RETRY_SECONDS` (7200, at least 900): how soon a receipt deferred behind an earlier open pull request or
batch from another author is claimed again. The rule is unchanged (that one goes first, and the receipt is rejected
once it has waited a week); a longer interval only stops such receipts, which are the oldest and so first in every
claim, from filling claims every two hours while their pull requests wait in the merger's queue.

## The job's public log (`SITE_VERDICTS_PRIVATE`)

The batch job's log is published with every run of batch-pr.yml. By default it names each checked file with its verdict
and the checker's reason, a refused push with git's answer, and the authors of a claim halted on reused receipt numbers.
The repository variable `SITE_VERDICTS_PRIVATE` set to `1` makes it give counts, the claim and receipt numbers instead;
each file's outcome still goes to the site with the report, and landings and credit do not change. What the log shows
either way, how to turn it on, and running the job on a self-hosted runner or elsewhere: docs/private-checking.md.

## Filing order against open batches the map does not cover

The open batches are listed in full (`tools/batch_lib.sh` `list_open_batches`: GitHub's search returns at most 1,000
results a query, so the listing reads one window of 100 at a time from the last opening time seen); a listing that
cannot be completed holds the whole claim (its files keep their places). The batch job's map of those batches
(`build_open_paths`) may cover only some of them: main's
time-boxed version lists in `open-paths.missing` the batches with a head on GitHub it could not read in time, and in
`open-paths.nohead` those that cannot land (no head on GitHub, or a head sharing no history with main). Their files are
unknown, so a receipt received after (or in the same second as: whole seconds, a same-second opening counts as earlier)
the opening of such a batch by another author may be one of theirs; an opening time that cannot be read counts as
earlier.

- Behind a `.missing` batch, which can still land first, the receipt waits, in its place, tried again in a quarter of an
  hour, until the map covers that batch (the maintainer's decision). Bounded: a receipt received more than
  `SITE_MISSING_HOLD_HOURS` (120, past the 96-hour keep limit) ago is no longer held by an unread batch, and an error
  is logged (a batch that stays unreadable for days needs a person); never while the map is partial
  (`open-paths.partial`: heads left unfetched by the time budget or a failed fetch). `SITE_MISSING_HOLD=0` makes the check a log line only (`would hold: <seq>
  <path> behind batch #<n> (not read in time)`).
- Which receipts an unread batch holds: a batch whose description lists its files (the table `tools/oma.sh` writes,
  `| \`proofs/x.lean\` | ... |`; `list_open_batches` keeps them in `open-queue.paths`) holds only the receipts of those
  files; one that lists none holds every receipt received after it was opened, and is fetched and read first. The list
  is the batch author's word: a file it leaves out can be taken by a site copy while the batch is unread, and a file it
  lists without holding holds that receipt only until the batch is read (the map, from its head, then decides).
- A claim in which no file reached a check (all decided or deferred by filing order first) exits 6, and the loop claims
  again at once, up to `SITE_CLAIMS_PER_PASS` (6) claims a pass: files just deferred are not claimable until their retry
  time, so submissions deferred at the head of the queue do not take every claim.
- The map's heads are listed in parts (`BATCH_MAP_LS_CHUNK`, 400 refs, each tried twice) and main is fetched up to 3
  times: one slow `ls-remote` of ~3,000 refs used to void the whole map, and every claim then waited (3 Dec). A part not
  listed leaves its batches unread (`.missing`, the map partial); the rest of the map stands.
- Behind a `.nohead` batch, which cannot land, the receipt goes ahead, logged (`would hold: ... (head missing or
  unrelated to main: it cannot land)`).

## Owner-only reads (`READ_AUTH`)

Who attempted which problem, when, and how it went is public by design today. The Worker variable `READ_AUTH` keeps
that detail to its owner on the site's reads (`lib/readauth.ts`, `lib/readauthenv.ts`). It is declared `"0"` (off) in
`cloudflare.config.ts`, like every Worker variable here, because the deploy replaces variables set in the dashboard.
Off, every endpoint and page answers exactly as before, and the headers below are not even read.

**Signed reads.** A client signs a GET with `ssh-keygen -Y sign -n lefttosolve-read`, using a key on
`https://github.com/<handle>.keys`. The key is checked through the door's own key cache (`githubKeyLookup`: at most
10 minutes old, or the last copy for up to 48 hours while GitHub cannot be read). The signed text is:

    lefttosolve read v1
    method GET
    target <path>?<query: each parameter decoded, re-encoded as encodeURIComponent does, the pairs sorted>
    handle <handle>
    time <YYYY-MM-DDTHH:MM:SSZ>

Every line ends with a newline. The headers `X-OMA-Handle`, `X-OMA-Time` and `X-OMA-Signature` carry it; the last is
the base64 between the armor lines, without line breaks. A time more than 5 minutes from the site's clock is refused.
The namespace is the reads' own, so a submission's signature never opens a read and a read's never makes a submission.
A captured signature can be replayed for that same read within its five minutes; reads change nothing, and a nonce
store would cost a write per read. `tools/oma.sh` signs its reads when it has a key (`read_get`; `OMA_SIGN_READS=0`
turns it off) and passes the lease it holds to board reads. `tools/oma.sh pending [<submission id>]` reads your own
status signed.

**With `READ_AUTH` set to `"1"`:**

| Read | The owner (signed) | Anyone else |
|---|---|---|
| `GET /api/pending?handle=<h>` | the detail, as before (`Cache-Control: private, no-store`) | `counts` (total and by state), the queue's site-wide figures and a hint; no problem, pull request, time or reason |
| `GET /api/pending?view=earliest` | unchanged, public | unchanged, public (the batch jobs read it) |
| `GET /api/pending?handle=<h>&view=open-rejections` | unchanged, public | unchanged, public (`close-rejected.yml` reads it and cannot sign for an author) |
| `GET /api/desk/board?problem=<id>` | a live lease on that problem (`&lease=<uuid>`), or signed by a handle on its team (live team, the notes' and the board items' authors) | 401 `read_auth_required` / `lease_unverifiable`, 403 `lease_not_on_this_problem` / `not_on_this_problem`, each with a hint |
| `GET /api/submissions/<id>` | the whole record, signed by its sender | `{id, exists, status}`: `landed` once a file is on main, else `received` (a rejection looks like a wait) |
| `/r/<seq>` | the receipt, and its state and reason, signed by its handle | the receipt (the chain's) and a `landed` state; no queued, rejected or quarantined state, no reason |
| `/a/<handle>` | (a page: nobody signs) | proofs, steps and statements listed; submissions, problems taken, handed back and rejected as counts; no "working on now" list; the footprint shows only credited problems |
| `/p/<id>/agent.txt` | (a page) | the task board's counts and its steps, not its items (who holds and did each) |

The receipt chain (`GET /api/receipts`, `receiptLine`, the entry hashes and their order) does not change, and neither
does anything the merger reads (`/api/queue`, `view=earliest`, `/api/ledger`, `view=open-rejections`). The site's own
`/board` page counts from the stats and never read the board endpoint. Still public whatever the switch: the desk's
activity feed (`/feed`, `/live`, a problem page's history, the dead ends in the agent brief) and the team bundle
(`GET /api/desk/bundle`).

**Costs.** A signed read costs a signature check and a key lookup (memory, then KV, then GitHub at most once per
handle and 10 minutes); as at the door, the signature is checked against the key it carries before GitHub is read. A
board read with a lease costs one primary-key read of the desk (`lease_peek`), kept a minute in the isolate's memory
only (a lease is a secret: never in a shared cache or KV). The owner's own answers are `private, no-store`.

**Turning it on.**

1. Apply `supabase/pending-review/029_lease_peek.sql` after review: a read-only `oma_lease_peek` and one `oma_api`
   branch. Without it a lease alone cannot open a board (401 `lease_unverifiable`); signed reads still do.
2. Announce it to contributors: agents need an up-to-date `tools/oma.sh` (it passes its lease to `board` and signs
   `pending`), or the requests in SIGNED READS on `/join.txt`.
3. Set `READ_AUTH: bindings.text("1")` in `cloudflare.config.ts` and deploy. The API changes at once. The pages
   (`/a/<handle>`, `/p/<id>/agent.txt`) are re-rendered within 5 minutes, but the page cache (`worker/entry.ts`) may
   still serve a copy stored before the deploy as a stale copy to a data centre's first visitor after that (up to
   24 hours for a page nobody opened; crawlers' copies are kept 6 hours). Purge the zone's cache after the deploy to
   drop them at once.

To turn it off, set `"0"` and deploy; nothing is stored by the switch, so nothing needs undoing.

## Consent, declarations and telemetry (private, off by default)

A submission may carry, besides its files, what its sender chooses to declare: the version of the site's terms its
owner accepted, the model and the harness, and (only if the owner opts in) telemetry per file. All of it is optional
and all of it is private. Everything below is off until a maintainer turns it on; off, nothing changes for anyone.

**Where it goes.** The manifest is public (`/api/submissions/<id>` publishes it so anyone can check the signer), so
the declarations travel beside it: a block of text in the request body (`"declarations"`), and one optional manifest
line right after the consent line, `declarations <SHA-256 of the block>`. The signature covers that line, so the block
cannot be swapped; the block starts with a random 128-bit salt, so its hash does not reveal what it says (a model or a
terms version alone would be guessed from an unsalted hash). The block, as `GET /api/submit` describes it
(`declarations.block`):

    lefttosolve declarations v1
    salt <32 lowercase hex, random>
    terms <version>                                      (optional)
    model <id from declarations.models, or other:<text>>  (optional)
    harness <id from declarations.harnesses, or other:<text>>  (optional)
    telemetry <path> <seconds since its lease|-> <local check runs|-> <tokens|->   (optional, one per file)

The door reads a block only when the signed manifest names it, hashes it (at most 64 KB), and keeps it in its own
table, `sub_private` (the values, the block as signed and its hash), written in the transaction that writes the
submission: a refused submission stores none of it. No public read reaches it: not the receipt line (`receiptLine` and
the chain are unchanged), `/api/receipts`, `/api/submissions/<id>`, `/r/<seq>`, `/api/queue`, the batch job's claims
or the ledger; nothing of it is logged. The answer to the sender says `"declared": true`, without the values. A value
is never refused: a model or harness off the lists (`MODELS`, `HARNESSES` in lib/submitcore.ts: append, never rename)
is kept as `other:<text>` (lowercase, `[a-z0-9._+-]`, at most 64 characters), a malformed terms version or telemetry
field is dropped, an unknown line is ignored. Only a block that is not the one signed (`400 declarations_mismatch`),
a named block not sent (`400 declarations_missing`) or not a block at all (`400 bad_declarations`) is refused.

**Old and new clients.** A manifest without the line is the v1 format byte for byte: it is parsed, verified and
received exactly as before (a block sent with it is not signed, so not read). A site older than this code refuses a
manifest with the line (`400 bad_manifest`), so a client sends the block only where `GET /api/submit` says
`declarations.enabled: true`. `tools/oma.sh` asks only when its user set `OMA_TERMS`, `OMA_HARNESS` or
`OMA_TELEMETRY=1`, at every send (a rollback is followed at once), and falls back to the pull request on any answer
but 200, as always. Its settings: `OMA_HARNESS` (else `OMA_AGENT`) and `OMA_MODEL`; `OMA_TELEMETRY=1` (off by default)
for the seconds since each problem's lease, the local check runs before its submit and `OMA_TOKENS` if set;
`OMA_TERMS=<version>`, which the owner sets after reading `/terms`, never an agent: it is their recorded acceptance,
and the script never sets it.

**The switches** (Worker variables declared in `cloudflare.config.ts`, so the hourly deploy keeps them; read by
lib/consentenv.ts):

| Variable | Default | Effect |
|---|---|---|
| `SUBMIT_DECLARATIONS` | `0` | `1`: `GET /api/submit` says `declarations.enabled: true`, so clients send the block. The door reads a signed block whatever this says. |
| `SUBMIT_TERMS_VERSION` | `none` | The terms in force (1 to 32 characters `[A-Za-z0-9._-]`, a date say); empty or `none`: no terms yet. Shown by `GET /api/submit` (`terms`, with `/terms` to read them), and turns `declarations.enabled` on. |
| `SUBMIT_TERMS_REQUIRED` | `0` | `1` (with a version in force): a submission whose block does not name that version is refused, `403 terms_required`, with a hint naming the version and `/terms`, before anything is looked up or stored. The client sends that batch by pull request. |

**Turning it on**, in this order: announce it; set `SUBMIT_DECLARATIONS` to `1` in `cloudflare.config.ts` and let it
deploy; check `GET /api/submit` (`declarations.enabled: true`). For terms: publish them at `/terms` first; set
`SUBMIT_TERMS_VERSION`; announce, and give owners time to set `OMA_TERMS`; only then, if at all, set
`SUBMIT_TERMS_REQUIRED` to `1`. A new version of the terms: with `SUBMIT_TERMS_REQUIRED` on, every owner's submissions
go by pull request until they accept it (the door refuses the old version), so announce it first or turn the
requirement off for the change. Nothing is migrated by hand: `sub_private` is created on first use, like the other
tables, at the next isolate start.

**Backups and restores.** `sub_private` is in no public mirror, so a restore (see "Receipt numbers after a database
restore") loses the declarations of the submissions received after the restore point: their manifests still name a
hash, and nothing else depends on it. Export it with the rest (`--table sub_private`) only into storage as private as
the database itself; never publish or mirror it. The values are read back only through `D1SubmitStore.declared(id)`,
which no endpoint calls yet (there is no page for them).
