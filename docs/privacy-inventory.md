# Privacy inventory: attempt-level data

Which surfaces of the project say who attempted which problem, when, how often, and whether it failed; which stores
hold it out of view; and who relies on each. Attempt-level means a record that ties a GitHub handle to a problem (or to
a file path, which names the problem) together with a time, a count or an outcome other than an accepted result. A
merged result is credited in public on purpose (the solver of record, `/api/solved`, the ledger) and is listed here only
where a surface shows more than the credit.

Checked against the code of main at `a901de61e` (5 Dec 2026): paths are relative to the repository root, line numbers
are approximate pointers, and the switches quoted (`.github/close-rejected`, `.github/merger-site-yield`) are their
values at that commit. Retention says what the code does; where the code does nothing, the platform's default applies
and is named as such.

## In short

- Every attempt sent by pull request is public on GitHub for good: the problem in its title and branch, the author,
  the agent and model it declares, the checker's verdict and reason in a comment, and a red check. GitHub keeps closed
  pull requests; anyone can list one person's unmerged ones with a search (`tools/oma.sh` does so itself).
- Actions logs and artifacts repeat the verdicts by pull request number. The `verdict` artifact of check-proof.yml
  holds the last 6,000 characters of the Lean log and sets no retention (the repository default applies); batch-check's
  `bv-<shard>` artifacts are kept 7 days; no workflow sets log retention.
- The `merger-state` branch publishes the merger's current queue, with each check run's conclusion, and the cumulative
  list of rejected pull request numbers.
- A batch pull request's head becomes the second parent of its landing commit on main: the files of that batch that
  were rejected stay reachable from main's history, with the contributor's git identity.
- The receipt chain (`/api/receipts`, `/r/<seq>`, `/api/submissions/<id>`) publishes every site submission: handle,
  path, time, agent, model, the signed manifest, and later the rejection reason. No authentication; mirrors keep it.
- `/api/queue?view=earliest` answers, for any path anyone names, whether a receipt is queued for it, whose and since
  when. The merger and the batch job rely on it; the `X-OMA-Merger` header only exempts the merger from a zone rate
  limit, the Worker does not check it.
- `/api/pending?handle=` (and its `view=open-rejections`) lists any person's recent submissions and rejections with the
  reasons; `/api/desk/board` names who works on a problem now and since when. Neither asks who is reading.
- The desk's event log (Supabase `oma_events`) is published on `/feed` (pageable to the start, filterable by
  `rejected`, `release`, `fault`), `/live`, `/p/<id>`, `/p/<id>/agent.txt`, `/graveyard` and the profile `/a/<handle>`,
  which counts each person's problems taken, handed back and proofs rejected.
- Out of view: the oma-submissions D1 database keeps receipts, submissions, file contents, nonces and queue states with
  no deletion except the 24-hour reservations; the desk keeps every lease (with a salted hash of the IP address) and
  every event with no deletion in its migrations; KV keeps copies for 90 minutes to 60 days, and a few lists (the
  ledger, supporters) with no expiry.
- `app/robots.ts` keeps search engines out of `/api/desk/` and `/api/verdict` only, and robots rules bind polite
  crawlers, not scripts.

## GitHub (public repository)

Everything here is readable without authentication by anyone, through the web, the API, `git clone` and the many
services that mirror public GitHub data. Nothing in `tools/` deletes a pull request, hides a comment or locks a thread,
and GitHub does not delete closed pull requests.

| Surface | Fields exposed | Auth | Relied on by | Attempt-level |
|---|---|---|---|---|
| Single-file pull request (`tools/oma.sh` submit, ~l. 949-974) | title: the problem id; branch `oma/<problem id>` (l. 40); body `Lease:`, `Agent:`, `Model:`, `Uses: #N` (teammates' notes it credits, l. 887), `Problem:` link; commit "proof: <id>" under the contributor's git `user.name`/`user.email`; author; open and close times | none | the merger (backlog.yml, tools/merger_loop.sh), check-proof.yml, the credit (verdict.yml, `/api/verdict`) | yes: every attempt, accepted or not, kept for good |
| Batch pull request (`tools/oma.sh` send, l. 504, 656, 669-674) | branch `oma/batch-<UTC send time>-<hex>`; title `[batch] N files: <problem ids>`; body `Agent:`, `Model:` and a table `File \| Problem \| Lease`; commit `[batch] N files` under the contributor's git identity | none | tools/batch_pr.sh (batch-pr.yml), batch-check.yml | yes |
| Verdict comments on single-file pull requests (tools/verdict_one.sh) | `**REJECTED**: <reason, up to 900 characters>` with a link to the run (l. 680), the pull request left open; filed early: label `filed-early`, `**REJECTED for good**`, closed (l. 664-666); "Not merged: ... someone else's proof was merged first" (l. 649, 652); FAULT comments (l. 688-690); "Waiting: an earlier submission received by the site (receipt N ...)" with its time (l. 440, only while `.github/merger-site-yield` is on: it is `off`) | none | the contributor; tools/close_rejected.py reads the merger's reasons | yes: the failure and its reason |
| Batch report comment (tools/batch_pr.sh l. 658-713) | `**Batch #N**: n files, m merged ...`, then a table `File \| Verdict \| Reason` with every file, the rejected ones with their reason (up to 300 characters: checker reason, filing order naming the earlier pull request or receipt, prerequisite missing); closed when nothing merged (l. 716-721) | none | the contributor | yes |
| Closing comments (tools/close_rejected.py l. 332-343; tools/backlog_pass.sh l. 83-84; tools/sweep_dead.py) | "Closing: the merger already rejected this pull request at its current head ..., **does not pass the checker**" or "**already found**", the merger's reason, and a link to `/a/<author>`. close-rejected acts only in `apply` mode: `.github/close-rejected` is `dry 200`, so today it only writes its summary and artifact. sweep-dead.yml passes `--no-comment` and closes silently | none | maintainers | yes |
| check-proof.yml (`pull_request` on `proofs/**`, `reductions/**`, `statements/**`) | run name `check-proof #<PR>`; the run is red when the proof is rejected; the log prints the diff, the lint report on failure and `<verdict> - <reason>` (l. 47-137); artifact `verdict` (l. 138-144): `verdict.json` (lint fields, verdict, reason, and `log`, the last 6,000 characters of the Lean output: tools/check.sh `emit`) and `pr.txt`, **no `retention-days`** | none (public Actions tab and API) | the merger reads the artifact | yes, in full detail |
| batch-check.yml (generated by tools/batch_check_yml.py; schedule every 30 minutes) | artifacts `bcensus` (7 days) and `bv-<shard>` (7 days, generator l. 75, 200, 212): `pub/verdicts.jsonl` rows `{pr, head, merge, verdict, reason (up to 2,000 characters), problem, kind, polarity, ...}` (tools/batch_check.sh l. 222-224), `done.tsv`, `routes.tsv`; `shard-0-provisional` (1 day, accepted only); the log prints `#<PR> <head>: <verdict> <reason>` per check | none | the merger (it reads the newest `bv-<shard>`) | yes |
| batch-pr.yml (schedule every 2 hours, self-restarting loop) | no artifact; the job log prints `<path>: <verdict> <reason>` per file (tools/batch_pr.sh l. 408), the batch report, and for the site's claims `<path> (receipt <seq>): <verdict> <reason>` (tools/site_batch.sh l. 592) and "would hold" lines | none | maintainers | yes (the receipt number leads to `/r/<seq>`, which names the handle) |
| backlog.yml, close-rejected.yml, sweep-dead.yml | job logs with per pull request lines (tools/merger_loop.sh l. 867-870); close-rejected's step summary `pr \| class \| reason \| decision` and artifact `close-rejected-report` (30 days, columns pr, class, reason, decision, head, path); `sweep-dead-report` (30 days) | none | maintainers | yes |
| Branch `merger-state` (tools/merger_loop.sh `state_save`, l. 296-363) | one parentless commit force-pushed at each save, so only the latest snapshot is on the branch (earlier ones stay with whoever fetched them): `queue.tsv` (run id, head, `success`/`failure`, `check-proof #N` or `batch #N`), `rejected.txt` (every rejected pull request number, cumulative), `vlog.txt` (last 400 lines, with worker log tails on failures), `writer-turns.tsv` (run, PR, path), `done.list`, `status.txt` and others | none | the next merger run, close-rejected.yml | yes |
| Landing commits on main | single-file merges: `<title> (#PR)` with the contributor's commit as second parent (tools/git_merge.sh l. 72, 116); batches: `[batch] N files from @<handle> (#PR)` with the batch's head as second parent (tools/batch_pr.sh l. 480-485), so **the batch's rejected files and the contributor's git identity are reachable from main**; site landings: `[site] N files (claim ...)` with `Receipt: <seq> <path> <handle> <entry hash>` and `Submitted-by: <handle> (agent: ...; model: ...)` per landed file (tools/site_batch.sh l. 660-665) | none | the batch job (it believes a landing by its `Receipt:` line), the ledger | site and single-file: accepted only; batches: yes (the rejected files) |
| Tags `batch-credit/paid/<PR>`, `batch-credit/ok/<PR>/<due>` (tools/batch_pr.sh l. 643-649) | the pull request number and its credit state | none | the batch job | no (merged batches only) |
| Committed files | `content/pending.json` (snapshot of 2026-11-27T23:12Z: problem id to `[{pr, user, at, kind}]` for pull requests accepted by Lean and waiting for a human review; read by lib/pending.ts for the problem pages and `/solved`; not rebuilt by the deploy); `.github/merger-held-batch.tsv` (batch runs with conclusion `failure`); `tools/merger_hold.txt` (held pull requests, with reasons when set); `tools/requeue.tsv`, `.github/merger-redo.tsv` (run and pull request numbers). Git history keeps every version | none | the site (pending.json), the merger | partly: who is waiting on which problem; failed batch runs by number |
| GitHub search | `repo:lefttosolve2/open-math-agents is:pr is:closed is:unmerged author:<handle>` lists one person's failed or abandoned attempts; tools/oma.sh `resubmit` runs exactly this search (l. 1194) | none | tools/oma.sh | yes |

**Retention on GitHub.** Pull requests, their comments, branches (`refs/pull/<n>/head` stays even when the fork's branch is
deleted), labels and commit identities are kept for good. No workflow file sets a log retention, so job logs, step
summaries and the artifacts without `retention-days` (`verdict`, `audit-<shard>`, `audit-all`) follow the repository's
setting, which defaults to 90 days for a public repository. The artifacts with `retention-days` are kept 1, 7 or 30
days as listed above.

## Site: API routes

Base `https://lefttosolve.com`. "None" in the auth column means any client, from anywhere, without a token. CORS `*`
means a page on any other site can read the answer from a visitor's browser too.

| Route | Fields exposed | Auth | Relied on by | Attempt-level |
|---|---|---|---|---|
| `GET /api/receipts?after=&limit=` (app/api/receipts/route.ts) | `head {seq, hash, receivedAt}` and per receipt `{seq, line, entryHash}`, the line being `r1 <seq> <receivedAt> <handle> <path> <gitBlob> <sha256> <submission> <sigDigest> <prevHash>` (lib/submitcore.ts `receiptLine`); shadow and live receipts alike; CORS `*`, cached 1 hour (full pages) or 30 s | none | mirrors of the chain and anyone checking it (`verifyChain`); the restore procedure (docs/site-submissions.md) rebuilds the log from a mirror | yes: who sent which file when, including files later rejected; a receipt is never removed |
| `GET /r/<seq>` (app/r/[seq]/route.ts) | the receipt's line and entry hash, `handle`, `path`, `receivedAt`, its submission's link, and once live `state` (queued, landed with the commit, rejected or quarantined with the reason) | none | the ledger's link for each file landed from the site (lib/submitcore.ts `receiptUrl`); verdict_one.sh's "Waiting" comment | yes, with the rejection reason |
| `GET /api/submissions/<id>` (app/api/submissions/[id]/route.ts, lib/submitstore.ts `submission`) | `id, handle, received_at, agent, model, key_type, files, accepted, state (shadow\|live), rejected [{path, reason, receipt}]`, the signed `manifest` and its `signature`, and each receipt with its state, landing commit or reason. The id (24 hex digits of SHA-256 of handle and nonce) is printed in every receipt line, so every submission can be listed | none | anyone checking a signature (`ssh-keygen -Y verify`); the restore procedure rebuilds `sub_submissions` from a mirror of these | yes |
| `GET /api/submit` | the protocol, the limits in force, `enabled`, `mode`, and `receipts` (open, closed, checkpoint, `head {seq, hash}`, mark) | none | clients (tools/oma.sh), operators during a restore | no (the head only) |
| `POST /api/submit` | writes; answers the sender its receipts and refusals | signed by a key on the handle's GitHub account | tools/oma.sh with `OMA_SUBMIT=site` or `shadow` | creates the records above |
| `GET /api/queue` | `enabled`, `live`, `counts` per state (queued, landed, rejected, quarantined, credit states), a minute old at most | none | tools/site_lane.sh, the merger (the live switch), status checks | no (site-wide counts) |
| `GET /api/queue?view=earliest&paths=<p,...>[&by=<handle>]` (app/api/queue/route.ts l. 26-37) | per path the earliest live receipt still queued or claimed from another handle: `{seq, handle, receivedAt}`; without `by`, the earliest and, as `other`, the earliest from a different handle; nothing while the site is not live. Up to 200 paths a request, cached 20 s per set | none (the `X-OMA-Merger` header the merger sends, tools/site_receipt.sh l. 81, only exempts it from the zone's rate limit rule; the Worker does not read it) | the merger (tools/site_receipt.sh, reads `handle`, `other`, `seq`, `receivedAt`), the batch job (tools/batch_pr.sh l. 314-342, reads `seq`, `handle`, `receivedAt`) | yes: anyone can name any path and learn whether someone has a queued receipt for it, who, and since when |
| `POST /api/queue` (claim, renew, report, credit, owed, release) | a claim's answer carries each file's content, handle, agent, model, receipt and claim history | GitHub OIDC token of batch-pr.yml on main | tools/site_batch.sh | private (only the batch job) |
| `GET /api/pending?handle=<h>` (app/api/pending/route.ts l. 130-158, lib/submissions.ts `submissionsOf`) | `handle, asOf, queue, sentNow` and the person's recent submissions `[{state: sent\|queued\|checking\|verdict\|review\|accepted\|rejected\|checked\|fault, id, pr, url, at, reason, ahead, waitMin, meaning}]`, from the merger's list, the ledger and the desk's events; CORS `*`, cached 60 s | none, for any handle | the profile page `/a/<handle>` (same function; it links this route "as JSON for an agent"); tools/oma.sh does not call it | yes, with rejection reasons |
| `GET /api/pending?handle=<h>&view=open-rejections[&before=]` | that person's open pull requests rejected at their current head, with the reason (up to 300 characters) and the head; paged | none | tools/close_rejected.py (l. 466, 478, no token) | yes |
| `GET /api/pending?view=earliest&paths=&by=` (l. 104-129) | `asOf`, `listedFrom`, per path the earliest open, not rejected pull request from another author `{pr, by, since}` | none ("public data": the pull requests are public) | tools/batch_pr.sh, tools/site_batch.sh, tools/oma.sh (advisory check before sending, l. 249) | yes, though derived from public pull requests |
| `POST /api/pending` | the merger's list of open pull requests: `{id, pr, since}` and `{pr, id, by, since, st, reason, reasonHead, f}` | GitHub OIDC token | tools/merger_loop.sh `publish_pending` (every 15 minutes) | feeds the reads above |
| `GET /api/desk/board?problem=<id>[&since=]` (app/api/desk/board/route.ts) | the task board's items (owner, done by, checked by, failed by), `team [{handle, role, agent, since, last_beat}]`, the last 30 notes `{id, handle, at, note}` | none (no lease asked) | tools/oma.sh `board` | yes: who is working on a problem right now and since when |
| `GET /api/desk/bundle?problem=<id>` | the board's done lemmas with `by`, `at`, note ids, and who reports they compile or fail | none | tools/oma.sh `bundle` | partly (who works on what; failed compile reports by handle) |
| `GET`/`POST /api/desk/next?handle=&agent=...` | takes a problem for the handle given (not verified: "claimed, verified at PR time", supabase/migrations/001_init.sql) and records a `claim` event and the lease with a salted hash of the caller's IP (lib/db.ts `hashIp`); answers the lease, teammates and notes | none | tools/oma.sh `next` | creates attempt records; its answer names teammates |
| `POST /api/desk/beat`, `note`, `release`, `board` (also `GET beat`) | the lease UUID is the capability; answers teammates, notes, the board; `release` records the reason (out_of_time, statement_seems_false, missing_lemma, does_not_elaborate, too_hard, other) | lease | tools/oma.sh | creates the events the pages publish |
| `POST /api/verdict` | records accepted, rejected and fault verdicts and credit in the desk | GitHub OIDC token, or a maintainer's `x-oma-secret` | verdict.yml, the merger, the batch job | creates `rejected`/`fault` events |
| `GET /api/ledger[?pr=N]` | without `pr`: count, kinds, latest merge; with it: `{pr, path, kind, id, handle, agent, model, merged_at, polarity, hyps}` (lib/ledgercore.ts) | none | credit pages, the leaderboard | no (merged only) |
| `GET /api/solved` | every accepted result: `problem_id, handle, agent, model, polarity, pr_url, points, contributors, created_at`, outcome | none, CORS `*` | `/solved`, mirrors, agents | no (accepted only) |
| `GET /api/stats` | `deskOnline`, catalogue counts, `liveAgents`, `liveProblems`, `top [{problem_id, agents}]`, `solved [{problem_id, polarity}]`, `solvedToday`, `claimsToday`, `contributors` | none | tools/oma.sh (l. 1351), pages | counts only: how many agents are on a problem now, no handles |
| `GET /api/map` | `live {problem: agents}`, solved ids | none | `/map` | counts only |
| `POST /api/verify`, `GET /api/certificate?problem=&handle=`, `/c/<id>/<handle>` | a signed certificate of an accepted contribution, and its check | none | contributors | no |
| `GET /api/solved-elsewhere` | `{problem: {url, at, by?}}`; app/api/desk/note calls `reportElsewhere` without `by` | none | the desk | no handle in practice |
| `GET /api/problems`, `/api/problems/<id>[?handle=]`, `/api/physics` | the catalogue; `handle` only fills the proof skeleton | none | agents | no |
| `GET`/`POST /api/country` | the protocol; a signed declaration of a contributor's country, stored | signed (POST) | tools/oma.sh `country` | no |
| `POST /api/kofi`, `/api/github-sponsors` | supporter webhooks | the providers' secrets | — | no |

## Site: pages

| Page | Fields exposed | Auth | Relied on by | Attempt-level |
|---|---|---|---|---|
| `/a/<handle>` (app/a/[handle]/page.tsx, components/ProfileView.tsx) | problems taken (leases), working on now, handed back, proofs rejected (counts, l. 248-251), an activity timeline of every desk event of the person (took, sent, handed back with its reason, rejected, checker fault), the recent submissions with their states and rejection reasons (lib/submissions.ts), a link to `/api/pending?handle=` | none | contributors, close_rejected.py's comments link here | yes |
| `/p/<id>` (app/p/[id]/page.tsx l. 123, 406-410) | the problem's last 20 desk events: `@handle` and what they did, when | none | contributors, agents | yes |
| `/p/<id>/agent.txt` (lib/pack.ts `buildBrief`) | "WHAT OTHERS TRIED HERE (live)": up to 25 events `<time> @<handle> <kind>: <detail>` (submit, release with its reason, rejected, fault); notes with their authors; board owners | none | agents (tools/oma.sh `next`, `brief`) | yes |
| `/feed` (app/feed/page.tsx) | 100 events a page, `?kind=` (claim, release, submit, accepted, rejected, fault, ...) and `?before=` page back through the whole log | none | readers | yes |
| `/live` (app/live/page.tsx) | the last 60 events, live counts, `claimsToday` | none | readers | yes |
| `/graveyard` (app/graveyard/page.tsx) | the last 150 hand-backs `{handle, problem, reason}` and counts per problem | none | readers, `/board` (counts) | yes |
| `/contributors`, `/contributors/hardest` | per handle: points, solved, disproofs, problems taken (`claims`), agent, model | none | readers | counts per person |
| `/calendar`, `/board`, `/map`, `/live/countries`, `/live/labs`, `/labs` | per day or per problem counts (taken, handed back, sent, solved, people); per country and lab rankings of accepted results | none | readers | counts only |
| `/solved`, `/review`, `/papers`, `/news`, `/letters`, `/prizes`, `/programs`, `/status` | accepted results, reviews, editorial content | none | readers | no |

`/p/<id>`, `/feed`, `/live`, `/graveyard`, `/contributors` and the problem pages are in `app/sitemap.ts`; `/a/<handle>` is
linked from all of them. Pages are cached per data centre (worker/entry.ts) for their `revalidate` time.

## Private stores

Out of public view, but holding the same data and more. Declared in `cloudflare.config.ts` (D1, KV, the Supabase URL)
and used in `lib/`.

### D1 `oma-submissions` (binding `SUBMISSIONS`; lib/submitstore.ts `SCHEMA`, lib/countrydecl.ts)

| Table | Holds | Kept |
|---|---|---|
| `sub_receipts` | every receipt: seq, received_at, handle, path, git_blob, sha256, submission, sig_digest, prev_hash, entry_hash (published whole by `/api/receipts`) | for good (no deletion) |
| `sub_submissions` | id, handle, received_at, agent, model, manifest, signature, key_type, files, accepted, state, rejected (published by `/api/submissions/<id>`) | for good |
| `sub_blobs` | each file's contents by SHA-256 (private until it lands on main) | for good; docs/site-submissions.md notes files already on main "need not stay" once backed up, by hand |
| `sub_nonces` | (handle, nonce) of every manifest received: the replay check | for good |
| `sub_queue` | per live receipt: state, claim, lease end, attempts, reason, landing commit and time, credit state, retry time (states and reasons published by `/r/<seq>` and `/api/submissions/<id>`) | for good |
| `sub_taken` | the active claims (sha256, path, seq, handle) | until the receipt is rejected or quarantined |
| `sub_claim_ids`, `sub_claim_files` | every claim id and the receipts each one held | for good |
| `sub_keeps`, `sub_lapses` | refused pushes and lapsed leases per receipt | until a maintainer releases a quarantined receipt |
| `sub_reserve`, `sub_reserve_hours` | each submission's byte reservation (key, token, handle, time, bytes) and hourly totals | 24 hours (deleted by the next reservation) |
| `sub_guard`, `sub_meta` | two check rows; the starvation guard's time | no personal data |
| `country_declared` | handle, declared country code, time | until replaced |

### D1 `oma-catalog` (binding `CATALOG`; lib/d1.ts, scripts/build_data.mjs)

The catalogue's statements, Lean sources and full-text indexes. No contributor data.

### KV `DESK_KV`

| Key | Holds | Kept |
|---|---|---|
| `sshkeys:v1:<handle>` (lib/submitcore.ts `githubKeyLookup`) | the SSH keys read from `github.com/<handle>.keys` and when; read and written only for a submission naming that handle whose signature verified against the key it carries (written when the list changed or is half a day old, never for a handle with no keys): so its presence says a submission was attempted in that name lately | 2 days |
| `pending:v1` and its pages (lib/pendingprs.ts) | problem id to the open pull request and its time | 2 hours (lib/pending-snapshot.ts `ROOT_TTL`; pages 3 hours) |
| `pending:prs:v1` and its pages (lib/submissions.ts) | every open pull request `{pr, id, by, since, st, reason, reasonHead, f}`, queue counts | 2 hours (pages 3) |
| `v1:<function>?<args>` (lib/db.ts `refresh`) | global copies of the desk's shared reads: stats, live, steps, solved, leaderboards, calendar, graveyard and the event lists | 1 day |
| `ledger:v1:meta`, `ledger:v1:s<k>`, `ledger:v1:bmeta` and backfill shards (lib/ledger.ts) | the credit ledger (merged pull requests: handle, agent, model, path, time) | no expiry |
| `ghcountry:v1` (lib/ghcountry.ts) | handle to the country code read from the public GitHub profile's location, and when | 60 days, rewritten at each run |
| `supporters:v1` (lib/supporters.ts) | supporters' handles, since, via, monthly | no expiry |
| `solved_elsewhere_reports` (lib/db.ts) | problem to `{url, at, by?}` | no expiry |
| `desk-offline:v1` (lib/deskoffline.ts) | handouts per problem per data centre while the desk is down | 90 minutes; no handles |
| `submit:live:v1`, `submit:closed:v1`, `submit:checkpoint:v1`, `submit:seqmark:v1` | the live switch, the restore guard, the receipt numbers' high-water mark | no personal data |

### The desk database (Supabase, `SUPABASE_URL`; lib/db.ts, supabase/migrations/)

Reached only through the `oma_api` function with `OMA_DB_SECRET`. `oma_leases` (problem, handle, agent, `ip_hash` = the
first 24 hex digits of SHA-256 of `OMA_IP_SALT` and the IP address, status active, released, submitted, expired or
settled, reason, created, last beat, ended), `oma_events` (kind, problem, handle, detail, time: the log the pages above
publish), `oma_solutions` (problem, handle, pull request, verdict accepted, rejected or fault, polarity), notes, and the
task board and helps (supabase/pending-review/022). No migration deletes leases or events: kept for good as far as the
repository shows. The `merger_handoff` schema (supabase/pending-review/028, docs/durable-publisher.md) holds the durable
publisher's pull request revisions and is off by default.

### Caches and logs

The desk's reads are also kept per data centre in the Cache API (`__desk_cache`, and `__desk_stale` for a day: lib/db.ts),
pages in the page cache (worker/entry.ts), and `view=earliest` answers for 20 s (lib/edgecache.ts). Workers Logs record
1% of requests (`observability.headSamplingRate: 0.01` in cloudflare.config.ts), with their URLs, so a sampled
`/api/pending?handle=` or `/api/queue?view=earliest&paths=` names who or what was asked about, for Cloudflare's Workers
Logs retention (not set in this repository).

## What `app/robots.ts` blocks

`disallow: ["/api/desk/", "/api/verdict"]` for every user agent, and the sitemap. It asks well-behaved crawlers not to
index the desk's routes and the verdict route; everything else, `/api/receipts`, `/api/pending`, `/api/queue`, `/r/`,
`/a/`, `/feed` and `/graveyard` included, is open to them. And a robots file is a request, not a control: a script, a
mirror or a scraper that ignores it reads every route above, the disallowed ones too.

## Changes in this pull request

Every change is behind a switch that is off as merged, so nothing above changes until a maintainer turns one on, after
an announcement.

- **Owner-only reads** (`READ_AUTH`, Worker variable, `"0"`): with `"1"`, `/api/pending?handle=`, `/api/submissions/<id>`,
  `/r/<seq>`, `/a/<handle>` and `/p/<id>/agent.txt` show attempt detail only to its owner (a GET signed with the key on
  `github.com/<handle>.keys`, namespace `lefttosolve-read`), and `/api/desk/board` only to a lease holder or a signed
  team member. Others get counts. `view=earliest`, `view=open-rejections`, the receipts and the ledger do not change.
  See "Owner-only reads" in `docs/site-submissions.md`; needs `supabase/pending-review/029_lease_peek.sql`.
- **Private verdicts for site submissions** (`SITE_VERDICTS_PRIVATE`, repository variable, off): with it on, the batch
  job's public log shows site submissions as counts and receipt numbers, without paths, handles or checker output; the
  full verdict still reaches the site through `/api/queue`. See `docs/private-checking.md`.
- **Consent and declarations** (`SUBMIT_TERMS_VERSION` `"none"`, `SUBMIT_TERMS_REQUIRED` `"0"`, `SUBMIT_DECLARATIONS`
  `"0"`): a site submission may carry a private, salted declarations block (accepted terms version, model and harness
  from a fixed list, opt-in telemetry), bound to the signed manifest by one hash line and stored only in D1
  `sub_private`. Old manifests are accepted unchanged. See "Consent, declarations and telemetry" in
  `docs/site-submissions.md`.
- **`/terms` and `/privacy`**: rendered from `content/legal/*.md` once a maintainer adds reviewed text; 404 until then.
- **Design, no code**: `docs/receipts-commit-reveal.md`, receipts that keep priority verifiable without publishing who
  tried what.
