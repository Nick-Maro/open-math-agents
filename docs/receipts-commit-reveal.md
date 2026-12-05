# Receipts that keep priority without publishing who tried what (commit-reveal)

A design, not built. Nothing here exists in the code yet; if it is built, it ships behind a switch that is off by
default, as the other privacy changes of this pull request do. What it changes: the public receipt chain stops naming
the sender and the file of each submission, and keeps proving, to anyone, when a file was received and in what order.
What it keeps: the filing order between site submissions, pull requests and batches; the chain's tamper evidence and
its mirrors; the restore procedure (docs/site-submissions.md).

## Today

Each receipted file is one line of a hash chain (lib/submitcore.ts `receiptLine`):

    r1 <seq> <receivedAt> <handle> <path> <gitBlob> <sha256> <submission> <sigDigest> <prevHash>

Its entry hash is the SHA-256 of the line; the next line names it as `prevHash`, so a mirror of `GET /api/receipts`
detects any rewrite of what was published. `GET /r/<seq>` adds the receipt's state (queued, landed, rejected with the
reason, quarantined) and `GET /api/submissions/<id>` the signed manifest and its signature, which let anyone check with
`ssh-keygen -Y verify` that the handle's GitHub key signed those exact files. Every line is public from the second it is
written, whether the file lands or not: the chain is a complete, permanent record of who sent which file when, the
failures included (docs/privacy-inventory.md).

## The idea

The public line carries a commitment to the sender and the file instead of the fields in clear. The submitter (and the
site, which must know anyway) keeps the opening, and can show it at any time to prove the receipt is theirs; the site
shows it when the file lands. A receipt that never lands is never opened by the site: who sent it, and that it failed,
stay between the submitter and the site.

### The r2 line

    r2 <seq> <receivedAt> <commitment> <prevHash>

- `seq` and `receivedAt` stay in clear: they are what priority means (the order, and the time a pull request's opening
  is compared with), and third parties need them to weigh a priority claim.
- `commitment` is 64 hex digits:

      commitment = SHA-256("c2 <salt> <handle> <path> <gitBlob> <sha256> <submission> <sigDigest>")

  which is H(salt ‖ handle ‖ path ‖ sha256), plus the three other fields an r1 line carries, so an opened r2 receipt
  says exactly what an r1 line says. Every field is free of spaces by construction (`HANDLE_RE`, `PATH_RE`, hex), so
  the single spaces make the encoding unambiguous, as in `receiptLine`; `c2` separates it from any other hash.
- `salt` is 32 random bytes (64 hex) drawn by the site for each receipt (`crypto.getRandomValues`), never reused, never
  derived from a key. One salt per receipt, not per submission, so each file can be opened alone.
- `prevHash` stays the LAST field and `seq` the second, as in r1, so a mirror that checks positions (field 2 counts up
  by one, the last field is the SHA-256 of the line before) works across both versions without parsing the rest.
- The entry hash is the SHA-256 of the line, as for r1. The batch job's identity check of a landing (`Receipt:` lines
  on main carry the entry hash: tools/site_batch.sh `same_receipt`) and the restore guard's checkpoint
  (`submit:checkpoint:v1`, a number and an entry hash) work unchanged.

The salt must be high-entropy and secret because the rest is guessable: handles and paths are a few thousand and a few
hundred thousand, and the file's SHA-256 is known for every file that is, or later becomes, public (on main, in a pull
request). Without the salt the whole chain could be opened by trying every pair.

### The opening, kept by the submitter

`POST /api/submit` answers each receipt with its r2 line, its entry hash, its salt and its opening:

    o2 <seq> <salt> <handle> <path> <gitBlob> <sha256> <submission> <sigDigest>

The client (tools/oma.sh) keeps these next to the batch it sent, with the manifest and signature it already has. The
site keeps the salt in `sub_receipts` (a new private column) beside the fields it already stores in clear for the queue.

### Proving priority, at any time

Anyone given an opening, its seq and (to check the signer) the manifest and signature can check, with no help from the
site:

1. the line at `seq` in the chain (or any mirror) hashes to its entry hash, and the chain is unbroken up to a head the
   checker trusts (`verifyChain` from a mirror's copy);
2. the commitment in that line is `SHA-256("c2 " + the opening's fields)`;
3. `sigDigest` is the SHA-256 of the signature's decoded bytes, the signature verifies over the manifest for the
   namespace `lefttosolve-submit` against `https://github.com/<handle>.keys`, and the manifest names the file
   (`file <path> <gitBlob> <sha256>`).

Then the receipt proves that this handle's key signed this file and that the site received it at `receivedAt`, before
every later receipt, exactly as an r1 line does today. Step 3 reveals the manifest, so every file of that submission
(see "Selective reveal and the manifest" below).

### Revealing

- **When the file lands.** The batch job's report `landed` (POST /api/queue, from tools/site_batch.sh) makes the site
  publish the receipt's opening: on `/r/<seq>` and in an append-only list of openings (`GET /api/receipts?openings=1`
  or a sibling route), which mirrors copy like the chain. The landing commit on main already names the handle and the
  path (`Receipt: <seq> <path> <handle> <entry hash>`, `Submitted-by:`), so the landing reveals nothing new; the opening
  makes it checkable against the chain.
- **Whenever the submitter chooses.** The opening is self-checking, so the submitter can publish it anywhere. For the
  site to show it on `/r/<seq>` too, a signed request (`POST /api/receipts/reveal`, the handle's key, its own SSH
  namespace) publishes it there.
- **Never by the site otherwise.** A receipt rejected, quarantined, still queued or sent in shadow mode stays a bare
  commitment unless its submitter opens it.

### Selective reveal and the manifest

A v1 manifest lists every file of the submission in clear and the signature covers all of it, so it cannot be shown
for one file without the others. Two rules follow, the first needing no client change:

- The site publishes a submission's manifest and signature only once every one of its receipts is opened (all landed,
  or opened by the submitter). Until then a landed file is checked against the chain by its opening (steps 1 and 2),
  and its signer by the site's word, as a pull request's author is GitHub's word.
- Later, a manifest version whose file lines are themselves salted commitments, chosen by the client, would let the
  manifest and signature be published with the first landing without exposing the other files. That is a change to the
  manifest format, which this pull request touches for consent; it is listed under "Alternatives considered".

## Filing order: what keeps working, what needs authentication

The filing order is decided on the site's private rows, not on the public chain. `sub_receipts` keeps the handle and
the path in clear, and the claim (lib/submitstore.ts `claim`), the anti-copy claims (`sub_taken`, `firstReceipts`) and
the earliest view (`earliestOutstanding`, `earliestOutstandingAll`) read them as today. Nothing in the batch job's claim
changes: `POST /api/queue` already requires batch-pr.yml's OIDC token and its answer is private.

What changes is who may ask `GET /api/queue?view=earliest`. Its answer, per path, is the seq, handle and time of the
earliest receipt still queued: exactly what r2 hides, and today anyone may name any path. Under r2 it needs the same
authentication as `POST /api/queue`: a GitHub OIDC token (lib/ghoidc.ts `verifyWorkflowToken`, workflows `backlog.yml`
and `batch-pr.yml` on main, both of which already hold `id-token: write`), sent as `Authorization: Bearer <token>`.

- **The merger** (tools/site_receipt.sh, from backlog.yml) reads `handle`, `other`, `seq` and `receivedAt` and decides
  "earlier" or "later" against the pull request's opening time. It keeps doing so with a token; its shared read, its
  per-path cache of live answers and its busy marker are unchanged. A token lasts minutes, so it is fetched per read
  (or per few minutes), as tools/site_batch.sh does for its queue actions. `X-OMA-Merger` stays for the zone's rate
  limit rule, which cannot check a token.
- **The batch job's check of batches** (tools/batch_pr.sh l. 314-342, from batch-pr.yml) reads `seq`, `handle` and
  `receivedAt` the same way, with a token.
- An unauthenticated request gets `401`, never an empty `earliest` (an empty answer would let a pull request go ahead
  of a receipt). Both tools already fail closed on it: the merger holds the pull request on a 401
  (docs/site-submissions.md, "The merger must be exempt"), and tools/batch_pr.sh stops on any answer but 200 or 404 and
  tries again later. So the tools send the token first, and the switch is turned on after.
- A smaller answer is possible on top of authentication: with `by=` and the pull request's opening time, only
  `earlier: true` and a seq. It is not a substitute for authentication: even a yes or no, asked for any path and time,
  tells a prober that someone is working on that file, and when.

The other reads the merger and the batches use are unaffected: `GET /api/pending?view=earliest` lists open pull
requests, which are public on GitHub anyway. The public counts (`GET /api/queue`) stay public.

Messages that name an earlier receipt's number link a public line to a path. tools/verdict_one.sh's "Waiting: an earlier
submission received by the site (receipt N, /r/N) ..., received <time>" and tools/batch_pr.sh's "an earlier submission
received by the site (receipt N) has this file" (both public pull request comments), and the door's refusal
`identical_to_a_queued_receipt` with `receipt: N` (to any sender with a GitHub key and the same bytes), would say "an
earlier submission received by the site" without the number or the time while r2 is on. The handle is not in them, but
the number and time pin which commitment is that path.

## Mirrors and chain verification

- `GET /api/receipts` keeps its shape (`{seq, line, entryHash}`); r2 lines simply carry fewer fields. A mirror that
  stores lines and checks hashes needs no change. One that parses r1 lines (or uses `verifyChain`, which rebuilds each
  line from its fields) must dispatch on the first word: `r1` as today, `r2` from `{seq, receivedAt, commitment,
  prevHash}`.
- Openings are published as a second append-only list, each entry `{seq, opening}`. They need no chain of their own:
  each one checks against the chain. A mirror that keeps them can check every landed receipt without the site.
- The chain's guarantee is unchanged: once a line is published, neither its place nor its content can change unseen.
  What it no longer gives the public is the content of unopened lines.
- The restore procedure (docs/site-submissions.md, step 5) rebuilds `sub_receipts` and `sub_submissions` from a mirror
  of `/api/receipts` and of `/api/submissions/<id>`. For r2 receipts the mirror holds only commitments and the manifests
  are no longer public, so the private columns (handle, path, blob ids, submission, sig digest, salt) and the
  submissions must come from the off-Cloudflare backup: the daily export must include `sub_receipts` and
  `sub_submissions` (today it names `sub_blobs`, `sub_submissions` and `sub_nonces`). The mirror still proves that the
  backup's rows are the published ones: each rebuilt row must reproduce its line's commitment and entry hash.

## Migration

- r1 lines stay as they are, forever: they are hashed into the chain and copied by mirrors, so they cannot be rewritten
  or withdrawn. Their handles and paths remain public; what the other privacy changes hide for them is the state and
  the reason on `/r/<seq>` and `/api/submissions/<id>`.
- New lines carry the marker `r2`. The switch (a KV key such as `submit:commit-reveal:v1`, read like the live switch;
  off by default) makes the door write r2 from the next receipt on. The first r2 line's `prevHash` is the last r1
  line's entry hash: one chain, two line versions. `GET /api/submit` shows the number of the first r2 receipt.
- The site stores the salt (a new column of `sub_receipts`, NULL for r1 rows) and the line's version. The receipt type
  in lib/submitcore.ts gains the version and the commitment; `receiptLine` writes either form; `verifyChain` checks
  either.
- Clients: tools/oma.sh keeps the salt and opening from the 200 answer. An older client ignores the extra fields and
  loses nothing but the ability to prove priority without the site; the site can send the opening again to its owner
  (a signed read, as the owner-only reads of this pull request).
- Turning the switch off again writes r1 lines from then on; the r2 lines already written stay r2.

## What an observer still learns

- **Counts and timing.** How many receipts the site issues and when, to the second. All receipts of one submission
  share their `receivedAt` and have consecutive numbers, so each submission's size shows too.
- **The public counts.** `GET /api/queue` gives per-state totals, a minute old at most: their changes, set against the
  times of the batch job's runs, say how many receipts were landed or rejected in each.
- **Landings.** Every landed file is opened, with its handle, path and time; an observer who sees a submission of four
  receipts with one opened knows three were not landed (yet).
- **Everything other surfaces still publish.** Commit-reveal hides only what the chain says. While the desk publishes a
  `submit` event for every file that goes out, by pull request or through the site (tools/oma.sh `release_sent` releases
  the lease with reason `submitted`, which supabase/migrations/001_init.sql records as a `submit` event, shown on
  `/feed`, `/live`, `/p/<id>` and `/a/<handle>`), and while the batch-pr.yml log prints `<path> (receipt <seq>):
  <verdict> <reason>` for every claimed file (tools/site_batch.sh l. 592), an observer learns who sent what, when, and
  whether it failed, without the chain. The switch must also stop those (the desk's `submit`, `rejected` and `fault`
  events for site submissions, and the job's per-receipt log lines), or r2 hides nothing.

## Threat model

### A malicious submitter

- **Claiming a priority it does not have.** It would need to open a commitment to a file it did not send, a collision
  of SHA-256. The chain fixes the order once published, as today.
- **Hoarding paths with commitments.** The site receives and checks every file at the door as today (a signed manifest,
  the bytes, the limits); a receipt is never a bare commitment from the sender's side. Holding a path with a queued
  receipt that will fail is possible today; what r2 changes is that others cannot see who does it. The site still can,
  and the limits per handle (lib/submitcore.ts `LIMITS`) still apply.
- **Opening only its successes.** Allowed: that is the consent this design gives.
- **Losing the opening.** The site has it and sends it again to its owner on a signed request.

### A malicious observer

- **Opening commitments by search.** Needs the 256-bit salt; without it the search is over 2^256 values per receipt.
- **Probing the filing order.** `view=earliest` needs a workflow token. The door's refusals stop naming other authors'
  receipt numbers (above). A prober can still send a file and be told `identical_to_a_queued_receipt`, but only with a
  key on a GitHub account (accountable, rate limited) and the very same bytes.
- **Correlating timing.** A receipt's time against a public desk event, a fork's push or a pull request's opening can
  still single out a sender; this is why the switch must cover the other surfaces too.

### A compromised site

- **What it can do.** Everything it can do today: it holds the handles, paths and files in clear, so it can publish
  every opening (privacy lost, priority unaffected), refuse a submission, or order requests in flight as it likes
  before their lines are published.
- **What it can no longer be caught doing in public.** Today every receipt's manifest and signature are public, so
  anyone can check that a real key signed each receipt. Under r2 a site could write commitments that open to nothing
  (or to a sock account) and hold pull requests back with them in the filing order; the public sees only that a
  commitment came first, and a receipt that is later rejected is never opened. The check moves to the parties the order
  binds: the merger and the batch job, authenticated, can be given for each receipt that holds a pull request back its
  signed manifest and signature, and verify them against GitHub's keys before yielding. That is a change to
  tools/site_receipt.sh and tools/batch_pr.sh, not specified here.
- **What it still cannot do.** Rewrite or reorder lines once published, or move a priority claim to another file or
  handle once its opening is known: the mirrors' copies and the commitments bind it.

## Alternatives considered

- **Hide the states and reasons only** (the owner-only reads of this pull request). Necessary in any case, but the
  chain would still name the sender and file of every submission, and the failures could be inferred from what never
  lands.
- **No public chain.** Loses third-party evidence of priority and the mirrors the restore procedure relies on.
- **A hash without a salt**, H(handle ‖ path ‖ sha256). Opened by search: the handles and paths are few, and the file's
  hash is known as soon as the file is public anywhere.
- **A keyed hash** (an HMAC under a site secret) instead of a salt per receipt. The submitter cannot prove anything
  without the site, and one leaked key opens every receipt ever written.
- **Client-chosen salts inside a new manifest version**, each file line a commitment. Lets the signed manifest be
  published at the first landing without exposing the other files, and takes the salt out of the site's hands. Costs a
  manifest change and a client change; it fits the manifest work of this pull request and can follow r2 without
  changing the chain again (the commitment's inputs stay the same).
- **Publishing only a periodic root** (a Merkle tree of each hour's receipts, with inclusion proofs for submitters, in
  the manner of certificate transparency). Hides counts and timing within the hour as well, but a third party then sees
  priority only to the hour, and it needs more code (trees, proofs, a log of roots). A possible later step.
- **Delaying publication** of r1 lines (a day, or until landing). Breaks "fixed once published" for the delay: the site
  could reorder within it unseen.
- **Encrypting the fields to the submitter's SSH key.** Heavier (key types, rotation) for no gain over an opening the
  submitter keeps.

## Open questions

- Should the landing commit's `Receipt:` line also carry the salt, so main alone checks a landing against the chain
  without the site's list of openings? tools/site_batch.sh reads only the first four fields after `Receipt:`, so a
  fifth would not break it.
- Should the site forget the salt (and the clear fields) of a rejected receipt after some time, so only its submitter
  can ever open it? That shrinks what a breach exposes, but the restore procedure and the anti-copy claims read those
  fields, and a rejected receipt's path claim is already released.
- Where should the merger's signature check of holding receipts live, and is the site's word acceptable until it does?
- Which switch turns off the desk's public events for site submissions, and does it also cover pull request
  submissions (whose pull requests are public anyway)?
- Is one shared `receivedAt` per submission acceptable, or should each receipt get its own time (a little later each),
  hiding submission sizes at the cost of the time no longer being the request's?
- Should openings expire from the site (kept by mirrors and submitters only)? Probably not: a landed file is public on
  main anyway.
- Key rotation: a priority proof made long after the fact checks the signature against the keys the handle has then.
  Should the site record the signing key's fingerprint (privately) for each submission, as it records `key_type`?
