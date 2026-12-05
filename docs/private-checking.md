# Private checking of site submissions: operating notes

Files sent through the site (`POST /api/submit`) wait in D1 and are checked by the batch job (`tools/site_batch.sh`, run
by `.github/workflows/batch-pr.yml`: one claim per pass in each of the six shards, `tools/batch_pr.sh` `site_pass`, and
claim after claim in the lanes `site-0` and `site-1`, `tools/site_lane.sh`). That job runs in the GitHub Actions of a
public repository, so its log is public, with the run's page, for as long as the repository keeps logs. This page says
what that log shows, how to keep the site's submissions out of it (`SITE_VERDICTS_PRIVATE`), and how the job can run
outside the public repository's Actions. Pull requests, `[batch]` pull requests included, are public by nature and are
not affected by anything here.

## What the public log shows (flag off, the default)

`tools/site_batch.sh` writes its log to standard error; the loop and the lanes print it again (`cat "$BC.site.log"`),
and the workflow tees it to `batch-report.txt`, a file of the runner that is never uploaded. The lines that name a
submission:

| Line | Shows |
|---|---|
| `<path> (receipt <seq>): <verdict> <reason>`, one per checked file | path, receipt number, verdict, the checker's reason up to 300 characters: Lean's errors, the lint's message, the axiom audit, the shortest-proof rule's lengths, "out of memory" |
| `<path>: again, alone` | path, and that its first check faulted or ran out of a resource |
| `push <n> refused (<k> files, <kind>): <git's answer>` | git's and GitHub's refusal, up to 160 characters, which can name a file (a size limit, a repository rule, push protection) |
| `the site's receipt numbers are reused ...: receipt <seq> (<path>, <handle>) landed on main as <path> by <handle> in <commit>` | the claimed file's path and author (not on main), and the landed one's; also the run's annotation (`::error title=Site queue halted::`, by the loop and the lanes), shown on the run's summary page |
| `error: receipt <seq> (<path>) has waited over <h> h; batch #<n> ...`, `would hold: <seq> <path> behind batch #<n> ...` | path, receipt number, and the batch that may hold it |
| `receipt <seq> (<path>): credit refused for good: <answer>` / `credit not recorded: <answer>`; the sweep's `whether <path> replaced a file could not be read` | the path of a landed file and the ledger's answer |
| `the site's queue answered HTTP <code>: <answer>` | the first 200 bytes of an error answer of `/api/queue` |

Every other line gives counts, the claim's id, receipt numbers and commits: `claim <id>: <n> files (receipts <a>..<b>)`,
`<phase>: <n> files on <commit>`, `landed <n> files in <commit>`, `credit: ...`, `claim <id>: <n> files, <m> landed`.

Nothing else of a site submission reaches GitHub: the workflow uploads no artifact and writes no job summary; the check's
own output (`$BC/check.<n>.log`, `$BC/v.<n>.json`) stays on the runner; no comment is posted on a pull request or a
commit for a site submission; only accepted files reach main, in `[site] <n> files (claim <id>)` commits with a
`Receipt:` and a `Submitted-by:` line each (handle, agent and model), credited as they always were. The push probe
(`refs/heads/site-batch-probe-<claim>-<n>`) carries main's tree and no file, and is deleted.

Outside GitHub, receipts are public on the site today: the receipt chain (`/api/receipts`, `/r/<seq>`: number, time,
handle, path and hashes), a submission's state and reason (`/api/submissions/<id>`), the queue's counts and
`/api/queue?view=earliest` (the earliest pending receipt per path, with its handle). A merger's waiting comment on a
pull request names an earlier site receipt for the same file; that pull request merging later tells that the receipt
was rejected. Those are the site's and the merger's, handled apart from this page; while the chain is public, a receipt
number in the log still leads to its handle and path.

## Private verdicts: `SITE_VERDICTS_PRIVATE`

A repository variable, read by batch-pr.yml into the job's environment (`SITE_VERDICTS_PRIVATE: ${{
vars.SITE_VERDICTS_PRIVATE || '0' }}`), so every step and both scripts see it. Unset, empty, `0` or anything but `1`,
`true`, `yes` or `on` (any case): off, and the log is the same, line for line, as before (tests/test_site_private.sh
compares it).

On, `tools/site_batch.sh` prints the lines above without the path, the author, the checker's text or git's answer:

- each phase gives its verdicts as counts in place of a line per file: `proofs: 3 accepted, 2 rejected; 1 checked
  again, alone`;
- the claim gives its outcomes as counts, the ones it just reported: `claim <id>: reported 4 landed, 2 rejected, 9
  defer`;
- a refused push: `push <n> refused (<k> files, <kind>)` (git's answer goes to the site, in the files' reasons);
- reused receipt numbers: `receipt <seq>: its number landed on main in <commit> for another receipt` (the commit is on
  main, its `Receipt:` line public already), and the annotation quotes that;
- an unread batch: `would hold: <seq> behind an open batch (...)`, and `error: a receipt has waited over <h> h; batch
  #<n> is still not read ...`: a receipt is never named beside a batch, whose file list would tell which file it may be;
- credit: `receipt <seq>: credit refused for good (unknown_problem)`, the ledger's error code only;
- an error answer of the queue: its HTTP status and error code, `(unauthorized)`.

What does not change: the report to the site (`POST /api/queue`, `report`) carries every file's outcome and full reason,
stored in D1 (`sub_queue.reason`), where its author reads it (`GET /api/submissions/<id>`); the claims, the filing
order, the checks, the landing, its commit message and the credit are the same; the exit codes and the lines the loop
and the lanes read (`claim <id>: <n> files, <m> landed`, `landed <n> files in <commit>`, `receipt numbers are reused`).

The claim's id in the log is the way to its files: `sub_claim_files` lists the receipts each claim held, and
`sub_queue` their state and reason (`wrangler d1 execute oma-submissions --remote --command "SELECT q.seq, q.state,
q.reason FROM sub_claim_files c JOIN sub_queue q ON q.seq = c.seq WHERE c.claim = '<id>'"`). Nothing a maintainer
needs to act on is lost: the halts, the exit codes and the error lines keep their words.

`SITE_DETAIL_LOG` (with the flag on): a file that gets every line the flag shortens or drops, in full, with its time; the
public log and that file together, by time, give the log as it was. Off, or unset, nothing is written. On a
GitHub-hosted runner it goes with the runner (never upload it); it is meant for a self-hosted runner, below, as a path
outside the job's work directory readable by the runner's user only. A file that cannot be written costs nothing (the
line is dropped, the run goes on).

### Turning it on

1. Announce it to contributors, and say where outcomes are read from then (the site, by the submitter).
2. `gh variable set SITE_VERDICTS_PRIVATE --body 1 -R lefttosolve2/open-math-agents` (Settings, Secrets and variables,
   Actions, Variables). A run reads the variable when its job starts: the loop's next run (it restarts itself every
   three and a half hours) takes it; a running one keeps the old value to its end.
3. Check a run's log: a phase shows `statements: 2 accepted`, not `statements/<id>.lean (receipt <n>): accepted`.
4. Older runs keep their logs until the retention period ends (Settings, Actions, General, "Artifact and log
   retention": 1 to 90 days on a public repository). To remove them sooner: `gh run delete <run id>`, or the logs only
   with `gh api -X DELETE repos/lefttosolve2/open-math-agents/actions/runs/<run id>/logs`.

Off again: delete the variable, or set it to `0`.

## Running the job outside the public repository's Actions

### What it needs

- **Code:** main of lefttosolve2/open-math-agents, and nothing else (below, "The trusted model").
- **`WS`:** a clone of that repository's main with full history (`git clone --filter=blob:none --no-checkout`, then
  `sparse-checkout set tools data reductions statements`, as batch-pr.yml does). The job pushes to its `origin`.
- **`BC`:** a work directory. **`REPO`:** `lefttosolve2/open-math-agents`, for the list of open batches (`gh`'s search).
- **`GH_TOKEN`:** a token that may push to main of the public repository (`contents: write`), and read its pull
  requests and search (`gh`), with main's rules letting that actor push directly as they let `github-actions` now. It is
  sent per command (`http.<url>.extraheader`), never stored in the clone. In batch-pr.yml it is `github.token`.
- **An OIDC token** of GitHub Actions, audience `lefttosolve.com`, fetched fresh for every call (they last minutes, a
  claim's checks up to an hour): the job needs `id-token: write`. `SITE_OIDC` passes one token instead, for tests.
- **The Lean check:** `OMA_FC` (formal-conjectures at the commit `data/catalog.json` pins, with its `.lake` build) and
  `ELAN_HOME` (the toolchain), as warm-lean-cache.yml builds them; Linux with bubblewrap and unprivileged user
  namespaces; `CHECK_MEM` and passwordless `sudo` with `systemd-run` for the memory cap per check (without them, checks
  run uncapped). Tools: bash, git, jq, curl, gh, python3, GNU coreutils (`timeout`, `date -d`, `base64 -w0`), procps.
- **Optional:** `OMA_SITE` (`https://lefttosolve.com`), `CHECK`, `LANES`, `SITE_PROBE_REF` and the other variables in
  the script's header; `SITE_VERDICTS_PRIVATE` and `SITE_DETAIL_LOG`. Nothing else: no other secret is read.

### How it reaches `/api/queue`

`POST /api/queue` (claim, renew, report, credit, owed, release) and `POST /api/verdict` (credit) take the OIDC token in
the body. The site (lib/ghoidc.ts) accepts a token only from the repository with the public repository's numeric id, on
`refs/heads/main`, from one of its trusted workflow files; `/api/queue` also requires the workflow to be
`batch-pr.yml`. The reads are public (`GET /api/queue`, `/api/pending?view=earliest`). The per-IP rate limit
(docs/site-submissions.md) counts the job's calls against its own address, a few per claim.

So the job can be moved where batch-pr.yml can run, not anywhere else, without a change to the site:

### A self-hosted runner, for the public repository's batch-pr.yml

Register a runner (Linux, x64: the cached toolchain is built on `ubuntu-latest`) with the public repository, give it a
label, and point the job at it (`runs-on` in batch-pr.yml, a commit to main). The OIDC token, `github.token` and the
workflow's steps (the caches, the clone, the sandbox's setup, which uses `sudo` for `/mnt/oma`, bubblewrap and the
AppArmor setting, or finds them done) work as on GitHub's runners, and the site accepts the job as before.

What it changes: the claim's files, the check's output and every work file stay on that machine (`$BC`: the claim's
paths, `check.<n>.log`, `v.<n>.json`; each claim's directory is removed when the next claim starts, so the last one
stays until then); `SITE_DETAIL_LOG` can keep the full lines there. What it does not change: the run's log is still
published with the run, so keep `SITE_VERDICTS_PRIVATE` on.

A self-hosted runner on a public repository runs whatever job is sent to its labels, and a pull request from a fork can
change a workflow's `runs-on`. Give the runner a label no other workflow uses; where the plan allows, put it in a runner
group limited to this repository and to `.github/workflows/batch-pr.yml@refs/heads/main`; keep the setting that fork
pull requests' workflows wait for approval; and keep nothing on the machine the runner's user can read that it must not
publish. Inside the sandbox `/usr` and `/etc` are visible read-only, so keep no secret readable there.

### A private repository

Not possible today without a change to the site: a private repository's token has another repository id, and
lib/ghoidc.ts refuses it. That change (not part of this one) would add the private repository's id to the ids
`/api/queue` and `/api/verdict` accept, for its `batch-pr.yml` on main only, and be reviewed as the site's
authentication. With it, the private repository holds a workflow named `batch-pr.yml` that checks out the PUBLIC
repository's main and runs its `tools/site_batch.sh` (or `tools/site_lane.sh`), clones the public main as `WS`, and
pushes with a GitHub App installation token or a fine-grained token limited to the public repository's contents
(`contents: write`, allowed to push to main), kept as a secret of the private repository. Its logs are private to that
repository's members, `SITE_VERDICTS_PRIVATE` or not. The landing commits keep the identity `github-actions[bot]`
(tools/site_batch.sh sets it whatever token pushes): it is how the job recognises its own landings, not a proof of who
pushed (the claim the site recorded is). The public loop may go on claiming meanwhile (the site leases each receipt to
one claim, so the two never take the same file), with the flag on; take the `site-<n>` lanes out of its matrix to move
the lanes' share over.

A maintainer's own machine, outside GitHub Actions, cannot get the OIDC token at all: `SITE_OIDC` takes one token
minted elsewhere, and it expires within minutes.

## What is kept wherever it runs

**The sandbox** (tools/batch_check.sh, the same in all three places): each lint and each Lean check runs in bubblewrap
with `--unshare-all` (no network; its own pid, ipc, uts, user and cgroup namespaces), `--clearenv` (no `GH_TOKEN`, no
`ACTIONS_ID_TOKEN_REQUEST_*`, nothing of the job's environment), `--die-with-parent` and `--new-session`; `/usr`,
`/etc`, the toolchain (`ELAN_HOME`) and Mathlib (`$OMA_FC/.lake/packages`) read-only; a fresh writable copy of
formal-conjectures, thrown away afterwards; a private `/tmp`; one output directory that only the harness reads; the
trusted tools and data hard-linked from main's checkout, read-only; a time limit (3400 s; the lint 30 s and 512 MB);
the memory cap (`CHECK_MEM`) where `systemd-run` can make the scope. Nothing a check writes reaches another check, the
job's environment or git.

**The trusted model:** batch-pr.yml starts only on its schedule, a push to main that changes `.github/batch-restart`, or
a maintainer's dispatch, never on a pull request; it checks out main (`ref: main`, `persist-credentials: false`) and
runs main's scripts; `WS` is main. A submission's content is only read as data (`jq`, `git hash-object`), put into git
objects, and compiled inside the sandbox; nothing of it is run outside the sandbox, and its text only reaches a log
(flag off) as the checker's reason. Run elsewhere, keep it so: main's code only, never a pull request's or a branch's,
and no trigger that runs other code on that runner.

**Where verdicts then live:** with the flag on, each file's outcome is in D1 and with its submitter; the public log has
counts and receipt numbers; the runner holds the work files until the next claim (a GitHub-hosted runner is discarded
with the job); `SITE_DETAIL_LOG`, where set, holds the full lines. Nothing of the job is uploaded.
