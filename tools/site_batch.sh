#!/usr/bin/env bash
# Submissions received by the site (phase 2; lib/submitcore.ts, app/api/queue): the batch job takes the next files from
# the site's queue (oldest receipt first, whole submissions), checks each one as it checks a batch's file (the one-file
# rules, the shortest-proof rule, the trusted lint and the Lean check in the sandbox: tools/batch_check.sh commit), keeps
# the same filing order (an earlier open pull request or batch from another author goes first, by when it was opened
# against when the file was received; between receipts, receipt order), and lands the accepted files in ONE commit on
# main ("[site] N files", a Receipt: line (number, path, author, entry hash) and a Submitted-by: line for each). Then it tells the site each file's outcome and
# credits each author under the receipt's link (/r/<seq>), the same 48-hour hold applying (a proof of a statement that
# reached main less than 48 hours earlier, by any path, is credited once the statement is 48 hours old and unflagged).
# Nothing happens while the site is not live.
#   site_batch.sh           one claim: check, land, report, credit
#   site_batch.sh --release <seq>   a maintainer's action (batch-pr.yml's site_release input): a receipt quarantined
#                           for lapsed claims (lib/submitstore.ts LAPSES_*) back to the queue, with the other
#                           quarantined receipts of its submission
#   site_batch.sh --sweep   credit still owed (not recorded yet, held and now due, or withheld by a review flag); credit
#                           the ledger refuses for good (unknown problem, bad reduction...) is "refused", never sent again
# Needs: REPO, WS (the batch job's checkout of main, with history; this script moves its HEAD), BC (work dir), GH_TOKEN
# (the push), a GitHub OIDC token (GitHub Actions' id-token, or SITE_OIDC), and for the Lean check OMA_FC and ELAN_HOME
# (as tools/batch_pr.sh). Optional: OMA_SITE (https://lefttosolve.com), SITE_BATCH_MAX (files per claim, 100), LANES
# (2), HOLD_HOURS (48), ORDER_MARGIN (1800 s), CHECK (default tools/batch_check.sh), BATCH_PUSH_GAP/BATCH_PUSH_STAMP,
# SITE_PUSH_MAX (push attempts per run, 60), SITE_TRANSIENT_TRIES (tries of a push failing with a server or network
# error, 3), SITE_PROBE_REF (prefix of the probe's refs, refs/heads/site-batch-probe; "none": no probe), SITE_PROBES
# (probes per run, 8), SITE_MISSING_HOLD (1, the default: a receipt waits for an earlier open batch the map lists as
# unread, <map>.missing, when the map is complete this pass; 0: that is only logged, "would hold"; while the map is
# partial, <map>.partial, an unread batch is only logged too, as a batch the loop's own map does not cover; a batch
# that cannot land, <map>.nohead, is always only logged), SITE_MISSING_HOLD_HOURS (120: a receipt received longer ago than that is no longer held by an unread batch,
# unless the map is partial this pass),
# SITE_RENEW_SECONDS (the claim's lease renewed this often while the run lasts, 600), SITE_ORDER_RETRY_SECONDS (a file
# behind an earlier open pull request or batch is tried again after this long, 7200; at least 900). Run it more often than every 6
# hours (KEEP_GAP_HOURS, lib/submitstore.ts).
# SITE_VERDICTS_PRIVATE (off unless 1, true, yes or on; batch-pr.yml passes the repository variable of that name): the
# log names the site's submissions only by counts, the claim and receipt numbers, never by file, author, the checker's
# text or git's (below, "Private verdicts"); SITE_DETAIL_LOG (a file, with it on) gets the lines it shortens, in full.
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
source "$ROOT/tools/batch_lib.sh" || { echo "cannot load tools/batch_lib.sh" >&2; exit 1; }
REPO="${REPO:?}"; WS="${WS:?}"; BC="${BC:?}"
SITE="${OMA_SITE:-https://lefttosolve.com}"; LANES="${LANES:-2}"; HOLD_HOURS="${HOLD_HOURS:-48}"
CHECK="${CHECK:-$ROOT/tools/batch_check.sh}"
G=(git -C "$WS")
SUB_RE="^(proofs|reductions|statements)/[A-Za-z0-9_.'-]+\.lean$"
# the identity of this job's landing commits on main (author and committer), and their subject: a commit is taken as
# one of its landings (its Receipt: lines believed) only when all of these match and it has a single parent
BOT_NAME="github-actions[bot]"; BOT_EMAIL="41898282+github-actions[bot]@users.noreply.github.com"
mkdir -p "$BC" || exit 1
log() { echo "$(date -u +%H:%M:%S) $*" >&2; }
# on_tree <commit> <path>: 0 when <path> is in <commit>'s tree, 1 when it is not, 2 when that tree cannot be read; from
# the trees alone (git ls-tree). Never `cat-file -e <commit>:<path>` here: in the batch job's blob-less clone that
# fetches the blob from GitHub, and a failed fetch would read as "not there" (a replaced proof credited as a new solve,
# a filed-early proof let through, a prerequisite taken as missing); an unreadable tree is "unknown", never "absent".
on_tree() { local o; o=$("${G[@]}" ls-tree "$1" -- "$2" 2>/dev/null) || return 2; [[ -n $o ]]; }
die() { log "$1"; exit "${2:-1}"; }
# Private verdicts. The log of a batch-pr.yml run is public with the run, for as long as the repository keeps its logs,
# and it is re-printed by the loop and the lanes (tools/batch_pr.sh site_pass, tools/site_lane.sh) and quoted in the
# run's annotation when receipt numbers are reused. Off (the default), it names each checked file with its verdict and
# the checker's reason (Lean's errors, the lint's), a refused push with git's answer, and a halted claim with its
# authors, as it always has. On, a line about the site's submissions gives only counts, the claim, receipt numbers and
# commits on main: what each file came to goes to the site alone (the report, stored with the receipt), where its
# author reads it; what lands on main, its Receipt: and Submitted-by: lines and its credit do not change. A line the
# flag shortens or drops is written in full, with its time, to SITE_DETAIL_LOG when that is set (a file the operator
# keeps off GitHub: docs/private-checking.md), and nowhere else.
pv=${SITE_VERDICTS_PRIVATE:-}; case ${pv,,} in 1|true|yes|on) PRIVATE=1 ;; *) PRIVATE=0 ;; esac
DETAIL=""; (( ! PRIVATE )) || DETAIL=${SITE_DETAIL_LOG:-}
# says <the line, off> <the line, on; empty: none>: a line that names a submission's file or author, or carries what a
# check, the ledger or git answered about it
says() {
  if (( ! PRIVATE )); then log "$1"; return 0; fi
  [[ -z ${2:-} ]] || log "$2"
  [[ -z $DETAIL ]] || { log "$1" 2>> "$DETAIL"; } 2> /dev/null || true
}
# tally <word>...: each word with its count, "2 accepted, 1 rejected"
tally() { (( $# )) || return 0; printf '%s\n' "$@" | sort | uniq -c | awk '{ printf "%s%d %s", (NR > 1 ? ", " : ""), $1, $2 }'; }
# err_of <an answer>: " (<its error code>)" when it is JSON with a plain one, else nothing
err_of() { local e; e=$(jq -r '.error // empty | strings | select(test("^[a-z_]{1,40}$"))' <<< "$1" 2>/dev/null) || e=""; [[ -z $e ]] || printf ' (%s)' "$e"; }

# --- the site --------------------------------------------------------------------------------------------------------
live=$(curl -sS -m 20 "$SITE/api/queue" 2>/dev/null | jq -r '.live // false' 2>/dev/null) || live=false
[[ $live == true ]] || { log "the site is not live: nothing to take"; exit 0; }
token() {
  if [[ -n ${SITE_OIDC:-} ]]; then printf '%s' "$SITE_OIDC"; return; fi
  [[ -n ${ACTIONS_ID_TOKEN_REQUEST_URL:-} ]] || return 1
  curl -sS -m 30 -H "Authorization: bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" "$ACTIONS_ID_TOKEN_REQUEST_URL&audience=lefttosolve.com" | jq -er '.value'
}
token > /dev/null || die "no OIDC token: the site would refuse the job"
# A fresh token for every call: GitHub's tokens last minutes, and a claim's checks can take an hour.
queue_api() {  # $1: a JSON object (the action and its fields); prints the answer; fails unless HTTP 200
  local body out code t oidc ao="$BC/api.$BASHPID.out"   # (one file per process: the lease renewal calls it meanwhile)
  for t in 1 2 3; do
    oidc=$(token) || { sleep 5; continue; }
    body=$(jq -c --arg o "$oidc" '. + {oidc: $o}' <<< "$1") || return 1
    out=$(curl -sS -m 60 -o "$ao" -w '%{http_code}' -H 'Content-Type: application/json' --data-binary "$body" "$SITE/api/queue" 2>/dev/null) && code=$out || code=000
    [[ $code == 200 ]] && { cat "$ao"; rm -f "$ao"; return 0; }
    sleep $(( 5 * t ))
  done
  says "the site's queue answered HTTP $code: $(head -c 200 "$ao" 2>/dev/null)" \
    "the site's queue answered HTTP $code$(err_of "$(head -c 2000 "$ao" 2>/dev/null)")"; rm -f "$ao"; return 1
}
if [[ ${1:-} == --release ]]; then
  [[ ${2:-} =~ ^[1-9][0-9]*$ ]] || die "usage: site_batch.sh --release <receipt number>"
  ans=$(queue_api "$(jq -nc --argjson s "$2" '{action: "release", seq: $s}')") || die "the site refused or failed the release"
  log "receipt $2: released from quarantine: $(jq -c '.released' <<< "$ans") $(jq -r '.note // ""' <<< "$ans")"
  exit 0
fi
auth=()
[[ -n ${GH_TOKEN:-} ]] && auth=(-c "http.https://github.com/.extraheader=AUTHORIZATION: basic $(printf 'x-access-token:%s' "$GH_TOKEN" | base64 -w0)")
"${G[@]}" fetch -q --no-tags origin "+refs/heads/main:refs/batch/main" || die "cannot fetch main"

# --- credit (both modes) ---------------------------------------------------------------------------------------------
# held_due <landed commit> <path>: 0 and the due epoch when the file's statement (or reduction) reached main less than
# HOLD_HOURS before that commit (its own or earlier, any path); 1 when not held. Scans cached per commit.
held_due() {
  local c=$1 p=$2 f="$BC/added.$1" at pre root cand t due=0
  if [[ ! -f $f ]]; then
    at=$("${G[@]}" log -1 --format=%ct "$c") || return 2
    { "${G[@]}" diff --no-renames --name-only --diff-filter=A "$c^1" "$c" | awk -v t="$at" '{ print $0 "\t" t }' &&
      "${G[@]}" log --no-renames --first-parent --diff-merges=first-parent --diff-filter=A --name-only --format='@%ct' \
        --since="$(date -u -d "@$(( at - HOLD_HOURS * 3600 ))" +%Y-%m-%dT%H:%M:%SZ)" "$c^1" -- statements reductions |
        awk '/^@/ { t = substr($0, 2); next } NF { print $0 "\t" t }'
    } > "$f.tmp" && printf '%s\n' "$at" > "$f.at" && mv -f "$f.tmp" "$f" || { rm -f "$f.tmp"; return 2; }
  fi
  [[ $p == proofs/* || $p == reductions/* ]] || return 1
  at=$(cat "$f.at"); root=$(root_of "$(basename "$p" .lean)"); pre=$(prerequisite_of "$p") || pre=""
  for cand in "$pre" "statements/$root.lean"; do
    [[ -n $cand ]] || continue
    t=$(awk -F'\t' -v p="$cand" '$1 == p { print $2; exit }' "$f")
    if [[ $t =~ ^[0-9]+$ ]] && (( t + HOLD_HOURS * 3600 >= at && t + HOLD_HOURS * 3600 > due )); then due=$(( t + HOLD_HOURS * 3600 )); fi
  done
  (( due > 0 )) || return 1
  printf '%s\n' "$due"
}
# credit_one <seq> <path> <landed commit> <status: added|modified>: prints the credit state (ok | owed | held <due> |
# withheld | refused) after sending the file's credit to the ledger when it is due and unflagged. refused: the ledger's
# answer is final (the errors tools/credit.sh treats as final: unknown problem, bad reduction...), never sent again; any
# other failure is owed, sent again by the sweep. not_formalized_yet is owed, not refused: the Worker answers it from its
# build-time catalogue, so a statement formalized after the last deploy is credited once a later deploy has it
credit_one() {
  local seq=$1 p=$2 c=$3 st=$4 due rc fr out
  due=$(held_due "$c" "$p"); rc=$?
  if (( rc == 2 )); then echo owed; return; fi   # the history could not be read: tried again by the sweep
  if (( rc == 0 )); then
    if (( $(date -u +%s) < due )); then echo "held $due"; return; fi
    flagged_on refs/batch/main "$(root_of "$(basename "$p" .lean)")"; fr=$?
    if (( fr == 0 )); then echo withheld; return; fi
    if (( fr == 2 )); then echo "held $(( $(date -u +%s) + 7200 ))"; return; fi   # the flags could not be read: later
  fi
  out=$(curl -sS -m 30 -H 'Content-Type: application/json' --data-binary \
    "$(jq -nc --arg o "$(token)" --argjson r "$seq" --arg c "$c" --arg s "$st" '{oidc: $o, receipt: $r, mergeSha: $c, status: $s}')" \
    "$SITE/api/verdict" 2>/dev/null) || out=""
  if jq -e '.ok == true' <<< "$out" > /dev/null 2>&1; then echo ok
  elif jq -e '.error | IN("unknown_problem", "unknown_step", "unknown_target", "bad_reduction", "too_many_reductions",
       "not_a_single_new_file", "not_a_proof", "hyps_out_of_range", "bad_request")' <<< "$out" > /dev/null 2>&1; then
    says "receipt $seq ($p): credit refused for good: ${out:0:160}" "receipt $seq: credit refused for good$(err_of "$out")"; echo refused
  else says "receipt $seq ($p): credit not recorded: ${out:0:160}" "receipt $seq: credit not recorded$(err_of "$out")"; echo owed; fi
}
credit_json() {  # stdin: "<seq> <state> [<due epoch>]" lines -> the credit action's results
  jq -Rsc 'split("\n") | map(select(length > 0) | split(" ")) |
    map({seq: (.[0] | tonumber), credit: .[1]} + (if .[2] then {due: (.[2] | tonumber | todate)} else {} end))'
}

if [[ ${1:-} == --sweep ]]; then
  ans=$(queue_api '{"action": "owed", "limit": 200}') || die "cannot read the credit still owed"
  : > "$BC/credits"
  while IFS=$'\t' read -r seq p c; do
    [[ $seq =~ ^[0-9]+$ && $c =~ ^[0-9a-f]{40}$ ]] || continue
    # (a landing commit not on main: put back two hours as owed, else it stays first in line for every sweep)
    if ! "${G[@]}" merge-base --is-ancestor "$c" refs/batch/main 2>/dev/null; then
      log "receipt $seq: $c is not on main"; printf '%s owed\n' "$seq" >> "$BC/credits"; continue
    fi
    on_tree "$c^1" "$p"; ot=$?
    if (( ot == 2 )); then
      says "receipt $seq: whether $p replaced a file could not be read" "receipt $seq: whether its file replaced one could not be read"
      printf '%s owed\n' "$seq" >> "$BC/credits"; continue
    fi
    st=added; (( ot == 0 )) && st=modified
    printf '%s %s\n' "$seq" "$(credit_one "$seq" "$p" "$c" "$st")" >> "$BC/credits"
  done < <(jq -r '.files[] | [.seq, .path, .landedSha] | @tsv' <<< "$ans")
  [[ -s $BC/credits ]] || { log "no credit owed"; exit 0; }
  queue_api "$(jq -nc --argjson r "$(credit_json < "$BC/credits")" '{action: "credit", results: $r}')" > /dev/null ||
    die "could not record the credit states"
  log "credit sweep: $(awk '{ print $2 }' "$BC/credits" | sort | uniq -c | tr '\n' ' ')"
  exit 0
fi

# --- one claim -------------------------------------------------------------------------------------------------------
CLAIM="c$(date -u +%Y%m%d%H%M%S)$RANDOM$RANDOM"
# SITE_DEADLINE (epoch seconds; tools/batch_pr.sh passes its loop's end plus SITE_DEADLINE_AFTER_LOOP): the run reports
# before it, so the job is never killed with a claim unreported. Nothing is claimed, and no check started, unless a
# check (SITE_CHECK_MAX, 3600 s: tools/batch_check.sh's 3400 s limit and the rest) can end before it; nothing is pushed
# after it. The files not done go back to the queue, keeping their place, with no keep (not their doing).
deadline=${SITE_DEADLINE:-0}; [[ $deadline =~ ^[0-9]+$ ]] || deadline=0
check_max=${SITE_CHECK_MAX:-3600}; [[ $check_max =~ ^[0-9]+$ ]] || check_max=3600
time_left() { (( deadline == 0 || $(date +%s) + ${1:-0} <= deadline )); }   # $1 seconds still to be had before it
# The lease (an hour) is renewed every SITE_RENEW_SECONDS (600) while this run lasts, not only between phases and before
# each push: one Lean check may take most of an hour (LANES at a time, up to SITE_BATCH_MAX files), and a lapsed lease
# hands the files to another job, which checks them all again. Not a child of this shell (the checks' `wait` must not
# wait for it); it stops with the run (EXIT: it and anything it runs, a request in flight included, are killed and
# waited for, so no renewal outlives the run), or by itself once this shell is gone. SITE_RENEW_SECONDS is clamped to
# 60..1800 (not a whole number: 600): a renewal loop with no pause would hammer the site, and one rarer than half the
# lease would let it lapse. The site renews only a lease that has not run out (lib/submitstore.ts renew): a renewal
# never revives a lapsed claim.
renew_every=${SITE_RENEW_SECONDS:-600}; [[ $renew_every =~ ^[0-9]{1,6}$ ]] || renew_every=600
renew_every=$(( 10#$renew_every < 60 ? 60 : 10#$renew_every > 1800 ? 1800 : 10#$renew_every ))
kill_tree() { local c; for c in $(ps -o pid= --ppid "$1" 2>/dev/null); do kill_tree "$c"; done; kill "$1" 2>/dev/null; }
renewal_stop() {
  local p k
  : > "$BC/renewal.stop" 2>/dev/null
  [[ -s $BC/renewal.pid ]] || return 0
  p=$(cat "$BC/renewal.pid"); kill_tree "$p"
  for (( k = 0; k < 100; k++ )); do kill -0 "$p" 2>/dev/null || break; command sleep 0.1; done
  rm -f "$BC/renewal.pid"
}
time_left "$check_max" || { log "the run's deadline is too near for a claim's checks: nothing claimed"; exit 0; }
rm -f "$BC/renewal.stop"
trap renewal_stop EXIT
( main_pid=$$; ( trap 'kill "$s" 2>/dev/null; exit 0' TERM
    while kill -0 "$main_pid" 2>/dev/null; do
      command sleep "$renew_every" & s=$!; wait "$s"   # (the program: never a shell function named sleep)
      kill -0 "$main_pid" 2>/dev/null && [[ ! -e $BC/renewal.stop ]] || break
      queue_api "$(jq -nc --arg c "$CLAIM" '{action: "renew", claim: $c}')" > /dev/null 2>&1 || true
    done ) > /dev/null 2>&1 & echo $! > "$BC/renewal.pid" )
ans=$(queue_api "$(jq -nc --arg c "$CLAIM" --argjson n "${SITE_BATCH_MAX:-100}" '{action: "claim", claim: $c, n: $n}')") || die "cannot claim from the site's queue"
jq -e '.files | length > 0' <<< "$ans" > /dev/null || { log "the site's queue is empty"; exit 0; }
declare -a SEQ=() ENTRY=() PATHS=() BLOB=() HANDLE=() AT=() AT_ISO=() AGENT=() MODEL=() KIND=() STATUS=() VERDICT=() REASON=() WAIT=() RETRY=() KEEP=() SUBM=() GROUP=() REFUSED=() CLAIMS=()
# a blocker that may clear (an earlier pull request or batch, a review flag): the file waits and is tried again, for a
# week from its first try; after that it is rejected (and can be sent again)
# The week counts from the receipt's first claim, not from when it was received: a receipt that sat unclaimed in a backlog
# for over a week has had no week of tries, and is never rejected at its first claim for waiting. Its first claim is the
# earliest of the claims the site lists as having held it (ids c<YYYYmmddHHMMSS>..., made below), this one aside: none,
# this is its first try (now); some, none of them readable, from when it was received (as before).
first_try() {  # $1 index -> epoch seconds the week counts from
  local c t first="" others=0 now; now=$(date +%s)
  for c in ${CLAIMS[$1]}; do
    [[ $c != "$CLAIM" ]] || continue
    others=1
    [[ $c =~ ^c([0-9]{4})([0-9]{2})([0-9]{2})([0-9]{2})([0-9]{2})([0-9]{2}) ]] || continue
    t=$(date -u -d "${BASH_REMATCH[1]}-${BASH_REMATCH[2]}-${BASH_REMATCH[3]} ${BASH_REMATCH[4]}:${BASH_REMATCH[5]}:${BASH_REMATCH[6]}" +%s 2>/dev/null) || continue
    if [[ -z $first ]] || (( t < first )); then first=$t; fi
  done
  if (( ! others )); then echo "$now"
  elif [[ -z $first ]]; then echo "${AT[$1]}"
  else (( first < AT[$1] )) && first=${AT[$1]}; (( first > now )) && first=$now; echo "$first"; fi
}
block() {  # $1 index, $2 reason, $3 seconds until it is tried again
  if (( $(date +%s) - $(first_try "$1") > 7 * 86400 )); then VERDICT[$1]=rejected; REASON[$1]="$2 (waited a week)"
  else VERDICT[$1]=defer; REASON[$1]=$2; RETRY[$1]=$(( $(date +%s) + $3 )); fi
}
# Not the author's doing (main moved under the check, a refused push, state that could not be read): the file keeps its
# receipt, and so its place, and is tried again. Only the author's own failures (Lean, the lint, the statement, the
# rules) are rejections; a file rejected and sent again gets a new receipt (lib/submitcore.ts), behind those filed since.
# A refused push keeps the place only so long (KEEP, below): the site ends it after a few refusals or a day.
keep_place() {  # $1 index, $2 reason, $3 seconds until it is tried again (default 15 minutes)
  VERDICT[$1]=defer; REASON[$1]=$2; RETRY[$1]=$(( $(date +%s) + ${3:-900} ))
}
N=0
while IFS= read -r row; do
  SEQ+=("$(jq -r .seq <<< "$row")"); PATHS+=("$(jq -r .path <<< "$row")"); HANDLE+=("$(jq -r .handle <<< "$row")")
  # the receipt's entry hash: its identity (a number can be handed out again after a restore; this hash cannot)
  ENTRY+=("$(jq -r '.entryHash // "" | select(test("^[0-9a-f]{64}$")) // ""' <<< "$row" 2>/dev/null)")
  SUBM+=("$(jq -r '.submission // ""' <<< "$row")")
  GROUP+=(" $(jq -r '[(.group // [])[] | numbers | tostring] | join(" ")' <<< "$row") ")   # its submission's receipts
  # every claim that has held this receipt, as the site recorded them ("landed earlier" below)
  CLAIMS+=("$(jq -r '[.claims // [] | .[] | strings | select(test("^[A-Za-z0-9_-]{1,64}$"))] | join(" ")' <<< "$row" 2>/dev/null)")
  AT+=("$(date -u -d "$(jq -r .receivedAt <<< "$row")" +%s 2>/dev/null || echo 0)")
  AT_ISO+=("$(date -u -d "@${AT[N]}" +%Y-%m-%dT%H:%M:%SZ)")   # whole seconds, as GitHub's times
  AGENT+=("$(jq -r '.agent | gsub("[^ -~]"; "")' <<< "$row")"); MODEL+=("$(jq -r '.model | gsub("[^ -~]"; "")' <<< "$row")")
  b=$(jq -j .content <<< "$row" | "${G[@]}" hash-object -w --stdin) || b=""
  BLOB+=("$b"); KIND+=(""); STATUS+=(A); VERDICT+=(""); REASON+=("")
  REFUSED+=("$(jq -r '.refused // 0 | numbers' <<< "$row" 2>/dev/null)")   # counted refusals of it so far (the site's)
  if [[ $b != "$(jq -r .gitBlob <<< "$row")" ]]; then VERDICT[N]=rejected; REASON[N]="the content does not match its receipt"; fi
  N=$(( N + 1 ))
done < <(jq -c '.files[]' <<< "$ans")
log "claim $CLAIM: $N files (receipts ${SEQ[0]}..${SEQ[N-1]})"
START=$("${G[@]}" rev-parse refs/batch/main)
results() {  # the report: landed / defer / rejected / fault for every file
  local i out=""
  for (( i = 0; i < N; i++ )); do
    if [[ -n ${LANDED_AT[$i]:-} ]]; then out+=$(jq -nc --argjson s "${SEQ[$i]}" --arg c "${LANDED_AT[$i]}" '{seq: $s, outcome: "landed", sha: $c}')
    elif [[ ${VERDICT[$i]} == defer ]]; then
      out+=$(jq -nc --argjson s "${SEQ[$i]}" --arg r "${REASON[$i]}" --arg t "$(date -u -d "@${RETRY[$i]:-$(( $(date +%s) + 7200 ))}" +%Y-%m-%dT%H:%M:%SZ)" \
        --arg k "${KEEP[$i]:-}" '{seq: $s, outcome: "defer", reason: $r, retryAt: $t} + (if $k == "" then {} else {keep: $k} end)')
    elif [[ ${VERDICT[$i]} == rejected ]]; then out+=$(jq -nc --argjson s "${SEQ[$i]}" --arg r "${REASON[$i]}" '{seq: $s, outcome: "rejected", reason: $r}')
    else out+=$(jq -nc --argjson s "${SEQ[$i]}" --arg r "${REASON[$i]:-not landed this time}" '{seq: $s, outcome: "fault", reason: $r}'); fi
    out+=$'\n'
  done
  jq -sc '.' <<< "$out"
}
report() {
  local ans
  ans=$(queue_api "$(jq -nc --arg c "$CLAIM" --argjson r "$(results)" '{action: "report", claim: $c, results: $r}')") ||
    die "could not report the outcomes (the claim returns to the queue in an hour; landed files are recognised on main by their Receipt line)"
  jq -e '[.results[] | select(.ok != true)] | length == 0' <<< "$ans" > /dev/null || log "some outcomes were not recorded: $(jq -c '[.results[] | select(.ok != true) | .seq]' <<< "$ans")"
}
declare -a LANDED_AT=()

# --- landed earlier (a report lost, or a lapsed claim's push): its commit on main names the receipt -------------------
# One scan of main's history (all of it: see "receipt numbers" below); the commit must name this very receipt and hold
# its bytes at its path (same_receipt, below). Its status (a new file, or a shorter proof replacing one) comes from that commit, whatever main holds there now. Only
# this job's own landings count: a "[site] N files (claim c...)" commit with one parent, authored and committed by the
# job's identity. A Receipt: line anywhere else (a pull request's message, a merge) is not believed: it would credit
# a file a second time, or for someone else. And that identity is not proof enough (the merger commits as
# github-actions[bot] too, a pull request's title in the message): the claim the commit names must be one that held
# the receipt, as the site recorded it (the claim's answer, "claims"). A receipt the site lists no claims for is never
# taken as landed earlier: on main already, it is rejected as such.
"${G[@]}" log --first-parent --format='%H%x09%P%x09%an%x09%ae%x09%cn%x09%ce%x09%s' -E --grep='^Receipt: [0-9]+ ' "$START" -- 2>/dev/null |
  awk -F'\t' -v n="$BOT_NAME" -v e="$BOT_EMAIL" \
    '$2 ~ /^[0-9a-f]+$/ && length($2) == 40 && $3 == n && $4 == e && $5 == n && $6 == e &&
     $7 ~ /^\[site\] [0-9]+ files \(claim c[0-9]+\)$/ { cl = $7; sub(/^.*\(claim /, "", cl); sub(/\)$/, "", cl); print "@" $1 " " cl }' > "$BC/site-commits" || true
: > "$BC/landed-receipts"   # "<seq> <path> <handle> <entry hash, or - on an older line> <commit> <claim it names>"
while read -r line cl; do
  c=${line#@}
  "${G[@]}" log -1 --format=%B "$c" |
    awk -v c="$c" -v cl="$cl" '/^Receipt: [0-9]+ [^ ]+ [^ ]+/ { print $2, $3, $4, ($5 ~ /^[0-9a-f]{64}$/ ? $5 : "-"), c, cl }' >> "$BC/landed-receipts"
done < "$BC/site-commits"
# same_receipt <index> <path> <handle> <entry hash or -> <commit>: whether a landing's Receipt: line under this file's
# number is this very receipt. Its entry hash (the receipt's identity: its number, time, author, file and the hash of
# the receipt before) when both sides have one; else (a line from before the hashes, or a site that does not send them)
# the path, the author and the bytes at that path in that commit.
same_receipt() {
  local i=$1 lp=$2 lh=$3 lx=$4 lc=$5
  [[ $lp == "${PATHS[$i]}" && $("${G[@]}" rev-parse -q --verify "$lc:$lp" 2>/dev/null) == "${BLOB[$i]}" ]] || return 1
  if [[ $lx != - && -n ${ENTRY[$i]} ]]; then [[ $lx == "${ENTRY[$i]}" ]]; else [[ ${lh,,} == "${HANDLE[$i],,}" ]]; fi
}
# Receipt numbers: a number that already landed on main must be the same receipt (above). The site assigns them in its
# database; restored to an earlier state (D1 Time Travel), it would hand the numbers since out again, to other files or
# to another author of the same file. Then nothing lands, nothing is reported (the claim lapses; every run stops here)
# until the site's log is put right (docs/site-submissions.md): landing would put two files under one receipt's link,
# and recognising the old landing as this receipt's would credit its author for someone else's file.
# (with private verdicts, the halt names the receipts and the commits on main only: the claimed file and its author are
# not on main, and this line is also the run's annotation)
reused="" reused_short=""
for (( i = 0; i < N; i++ )); do
  while read -r _ lp lh lx lc _; do
    same_receipt "$i" "$lp" "$lh" "$lx" "$lc" && continue
    reused+="receipt ${SEQ[$i]} (${PATHS[$i]}, ${HANDLE[$i]}) landed on main as $lp by $lh in $lc; "
    reused_short+="receipt ${SEQ[$i]}: its number landed on main in $lc for another receipt; "
  done < <(awk -v s="${SEQ[$i]}" '$1 == s' "$BC/landed-receipts")
done
[[ -z $reused ]] || { says "the site's receipt numbers are reused (its database restored?): ${reused}nothing lands until it is put right" \
  "the site's receipt numbers are reused (its database restored?): ${reused_short}nothing lands until it is put right"; exit 5; }
for (( i = 0; i < N; i++ )); do
  [[ -z ${VERDICT[$i]} ]] || continue
  # (the first landing that is this very receipt, from a claim that held it)
  c="" named=""
  while read -r _ lp lh lx lc lcl; do
    same_receipt "$i" "$lp" "$lh" "$lx" "$lc" || continue
    named=1
    if [[ -n $lcl && " ${CLAIMS[$i]} " == *" $lcl "* ]]; then c=$lc; break; fi
  done < <(awk -v s="${SEQ[$i]}" '$1 == s' "$BC/landed-receipts")
  if ! [[ $c =~ ^[0-9a-f]{40}$ ]]; then
    [[ -z $named ]] || log "receipt ${SEQ[$i]}: a commit on main names it, but not from a claim that held it: not taken as landed"
    continue
  fi
  LANDED_AT[$i]=$c; VERDICT[$i]=accepted; REASON[$i]="landed earlier"; KIND[$i]=${PATHS[$i]%%/*}
  on_tree "$c^1" "${PATHS[$i]}"; case $? in 0) STATUS[$i]=M ;; 1) STATUS[$i]=A ;; *) STATUS[$i]=U ;; esac   # U: credited later (owed)
done

# --- before the checks: on main already, the same path twice, filed early, filing order ------------------------------
# reached_main <path>: when <path> first reached main (as of START), from main's own history: the time of the
# first-parent commit that added it (a merge's or a landing's time on main, not a contributor's commit date). 0 and the
# epoch and that commit; 2 when that cannot be known (no history, or a shallow history that may begin after it was added).
# A file under statements/ or reductions/ (every prerequisite: tools/batch_lib.sh prerequisite_of) is looked up in ONE
# scan of main's first-parent history for every file added there (added_index), not one scan per file: on main's ~90,000
# first-parent commits each scan took ~16 s, so a claim with many new proofs spent most of its time here, before its
# filing-order checks, even when every file was then deferred (4 Dec). Same answer: the oldest first-parent commit
# that added the file. Any other path, or an index that cannot be built: one scan of that file, as before.
# added_index: prints the index for START ("<path>\t<commit>\t<epoch>", the first addition of each file), kept in the
# checkout ($WS/.git/oma-added/<START>) for later claims on the same runner: one of them scans only the first-parent
# commits since a kept index whose commit is on START's first-parent chain (main's earlier tips are). Fails when it
# cannot be built (then $BC/added.failed: not tried again in this run).
added_index() {
  local dir out base k tmp
  [[ -e $BC/added.failed ]] && return 1
  dir=$("${G[@]}" rev-parse --git-path oma-added 2>/dev/null) || return 1
  [[ $dir == /* ]] || dir="$WS/$dir"
  out="$dir/$START"
  [[ -s $out ]] && { printf '%s\n' "$out"; return 0; }
  mkdir -p "$dir" && "${G[@]}" rev-list --first-parent "$START" > "$BC/added.chain" 2>/dev/null || { : > "$BC/added.failed"; return 1; }
  base=""
  for k in $(ls -t "$dir" 2>/dev/null | grep -xE '[0-9a-f]{40}' | head -20); do
    grep -qxF "$k" "$BC/added.chain" && [[ -s $dir/$k ]] && { base=$k; break; }
  done
  tmp=$(mktemp "$dir/.scan.XXXXXX") || { : > "$BC/added.failed"; return 1; }
  # newest first, then the kept index (older): the last line for a path is its oldest addition
  if { "${G[@]}" log --first-parent --no-renames --diff-filter=A --name-only --format='@%H %ct' "$START" ${base:+"^$base"} -- statements reductions |
         awk '/^@/ { c = substr($1, 2); t = $2; next } NF { print $0 "\t" c "\t" t }' &&
       { [[ -z $base ]] || cat "$dir/$base"; }; } | awk -F'\t' 'NF == 3 { l[$1] = $0 } END { for (p in l) print l[p] }' > "$tmp" &&
     [[ -s $tmp ]] && mv -f "$tmp" "$out"; then
    ls -t "$dir" | grep -xE '[0-9a-f]{40}' | tail -n +6 | while read -r k; do rm -f "$dir/$k"; done   # the 5 newest kept
    printf '%s\n' "$out"; return 0
  fi
  rm -f "$tmp"; : > "$BC/added.failed"; return 1
}
reached_main() {
  local line c t shallow idx
  if [[ $1 == statements/* || $1 == reductions/* ]] && idx=$(added_index); then
    line=$(awk -F'\t' -v p="$1" '$1 == p { print $2 " " $3; exit }' "$idx") || return 2
  else
    line=$("${G[@]}" log --first-parent --no-renames --diff-filter=A --format='%H %ct' "$START" -- "$1" 2>/dev/null | tail -1) || return 2
  fi
  read -r c t <<< "$line"
  [[ $c =~ ^[0-9a-f]{40}$ && $t =~ ^[0-9]+$ ]] || return 2
  shallow=$("${G[@]}" rev-parse --git-path shallow)
  [[ $shallow == /* ]] || shallow="$WS/$shallow"
  if [[ -f $shallow ]] && grep -qx "$c" "$shallow"; then return 2; fi   # where the history begins: maybe earlier than that
  printf '%s %s\n' "$t" "$c"
}
for (( i = 0; i < N; i++ )); do
  [[ -z ${VERDICT[$i]} ]] || continue
  p=${PATHS[$i]}
  if [[ ! $p =~ $SUB_RE ]]; then VERDICT[$i]=rejected; REASON[$i]="not a submission path"; continue; fi
  KIND[$i]=${p%%/*}
  for (( j = 0; j < i; j++ )); do
    if [[ ${PATHS[$j]} == "$p" ]]; then VERDICT[$i]=rejected; REASON[$i]="an earlier receipt (${SEQ[$j]}) has this file"; continue 2; fi
  done
  if on=$("${G[@]}" rev-parse -q --verify "$START:$p" 2>/dev/null); then
    if [[ $on == "${BLOB[$i]}" ]]; then VERDICT[$i]=rejected; REASON[$i]="already on main"; continue; fi
    if [[ $p != proofs/* ]]; then VERDICT[$i]=rejected; REASON[$i]="already on main (a different version)"; continue; fi
    STATUS[$i]=M   # a shorter version of a proof on main: the checker applies the shortest-proof rule
  fi
  # Filed early (the owner's rule for pull requests, tools/verdict_one.sh): a new proof received before its statement
  # or reduction was on main is rejected, unless that prerequisite came in the same submission (a proof travels with its
  # statement), whether in this claim or landed from an earlier one (the statement landed while the proof waited: the
  # landing commit's Receipt: line names one of the submission's receipts, the claim's "group"). Sent again now, it is
  # a new receipt, received after its prerequisite, behind those who waited for it.
  if [[ $p == proofs/* && ${STATUS[$i]} == A ]] && pre=$(prerequisite_of "$p"); then
    same=0; other=0
    for (( j = 0; j < N; j++ )); do
      [[ ${PATHS[$j]} == "$pre" ]] || continue
      if [[ -n ${SUBM[$j]} && ${SUBM[$j]} == "${SUBM[$i]}" ]]; then same=1; else other=1; fi
    done
    if (( ! same )); then
      on_tree "$START" "$pre"; ot=$?
      if (( ot == 2 )); then keep_place "$i" "whether $pre is on main could not be read (filing order)"; continue; fi
      if (( ot == 0 )); then
        tc=$(reached_main "$pre"); rc=$?
        if (( rc == 2 )); then keep_place "$i" "when $pre reached main could not be read (filing order)"; continue; fi
        read -r t c <<< "$tc"
        if (( rc == 0 && t > AT[i] )); then
          s=$(awk -v p="$pre" -v c="$c" '$2 == p && $5 == c { print $1; exit }' "$BC/landed-receipts")
          if [[ ! ( $s =~ ^[0-9]+$ && ${GROUP[$i]} == *" $s "* ) ]]; then
            VERDICT[$i]=rejected; REASON[$i]="filed early: received before its prerequisite $pre was on main; send it again now that it is"; continue
          fi
        fi
      elif (( other )); then   # its prerequisite in this claim, from another submission: on main only with this commit
        VERDICT[$i]=rejected; REASON[$i]="filed early: received before its prerequisite $pre was on main (it came in another submission); send it again once it is"; continue
      fi
    fi
  fi
done
# Filing order: an earlier open pull request or batch from another author, opened before this file was received, goes
# first. Batches: the map of every open batch's files; single pull requests: the site's list, which must be ORDER_MARGIN
# newer than the receipt (the claim only gives such receipts; checked again here). Unreadable: everything waits.
rm -f "$BC/open-paths.missing" "$BC/open-paths.nohead" "$BC/open-paths.partial"
# The list of open batches: the loop's list of this pass (SITE_OPEN_QUEUE, from tools/batch_pr.sh) when it began after
# every receipt here was received and is under 2 hours old (every batch opened before a receipt is on it; one closed
# since only holds more), else listed again here, once more after SITE_LIST_RETRY_SECONDS (60) if GitHub refused it.
latest=0; for (( i = 0; i < N; i++ )); do [[ -n ${VERDICT[$i]} ]] || (( AT[i] <= latest )) || latest=${AT[i]}; done
open_listed() {
  local i late=0
  if [[ -n ${SITE_OPEN_QUEUE:-} && -r ${SITE_OPEN_QUEUE:-} && ${SITE_OPEN_QUEUE_AT:-x} =~ ^[0-9]+$ ]] &&
     (( $(date +%s) - SITE_OPEN_QUEUE_AT < 7200 )) && cp -f "$SITE_OPEN_QUEUE" "$BC/open-queue"; then
    [[ -f $SITE_OPEN_QUEUE.paths ]] && cp -f "$SITE_OPEN_QUEUE.paths" "$BC/open-queue.paths"
    # a receipt received after the loop's list began waits for the next list (a batch opened between the two may not
    # be on it), and is not listed again here: six shards listing ~3,400 batches at once exhaust GitHub's search limit,
    # and a claim with one new receipt then waited whole (3 Dec)
    if (( SITE_OPEN_QUEUE_AT < latest )); then
      for (( i = 0; i < N; i++ )); do
        [[ -z ${VERDICT[$i]} ]] && (( AT[i] > SITE_OPEN_QUEUE_AT )) || continue
        keep_place "$i" "received after the open batches were last listed (filing order): tried again after the next list"; late=$(( late + 1 ))
      done
    fi
    log "the open batches: the loop's list from $(date -u -d "@$SITE_OPEN_QUEUE_AT" +%H:%M:%S) ($(wc -l < "$BC/open-queue") batches; $late receipts received since wait for the next)"; return 0
  fi
  list_open_batches "$BC/open-queue" && return 0
  log "the open batches could not be listed: again in ${SITE_LIST_RETRY_SECONDS:-60} s"; sleep "${SITE_LIST_RETRY_SECONDS:-60}"
  list_open_batches "$BC/open-queue"
}
# (the batches that may hold this claim's files are read first: tools/batch_lib.sh build_open_paths, $3)
for (( i = 0; i < N; i++ )); do [[ -n ${VERDICT[$i]} ]] || printf '%s\n' "${PATHS[$i]}"; done | sort -u > "$BC/needed-paths"
open_listed && build_open_paths "$BC/open-queue" "$BC/open-paths" "$BC/needed-paths" || {
  for (( i = 0; i < N; i++ )); do [[ -n ${VERDICT[$i]} ]] || keep_place "$i" "the open batches could not be read (filing order)"; done
  report; die "cannot read the open batches (filing order): the claim's files return to the queue" 4
}
# a file behind an earlier open pull request or batch is tried again after SITE_ORDER_RETRY_SECONDS (7200): the same rule
# (that one goes first), only how often the claim asks again; the week's bound (block) is unchanged
order_retry=${SITE_ORDER_RETRY_SECONDS:-7200}; [[ $order_retry =~ ^[0-9]{1,6}$ ]] && (( 10#$order_retry >= 900 )) || order_retry=7200
order_retry=$(( 10#$order_retry ))
: > "$BC/earliest.tsv"
for h in $(for (( i = 0; i < N; i++ )); do [[ -z ${VERDICT[$i]} ]] && printf '%s\n' "${HANDLE[$i]}"; done | sort -fu); do
  q=""
  for (( i = 0; i < N; i++ )); do
    [[ -z ${VERDICT[$i]} && ${HANDLE[$i],,} == "${h,,}" ]] || continue
    q="${q:+$q,}$(jq -rn --arg p "${PATHS[$i]}" '$p | @uri')"
  done
  json=$(curl -sS -m 30 --fail "$SITE/api/pending?view=earliest&paths=$q&by=$(jq -rn --arg a "$h" '$a | @uri')" 2>/dev/null) || json=""
  as_of=$(jq -r '.asOf // empty' <<< "$json" 2>/dev/null); [[ -n $as_of ]] && as_of=$(date -u -d "$as_of" +%s 2>/dev/null) || as_of=0
  # listedFrom (when the merger says when its listing began): every pull request opened before then is listed
  from=$(jq -r '.listedFrom // empty' <<< "$json" 2>/dev/null); [[ -n $from ]] && from=$(date -u -d "$from" +%s 2>/dev/null) || from=0
  (( from <= as_of )) || from=0   # never later than the list itself: else the margin decides
  for (( i = 0; i < N; i++ )); do
    [[ -z ${VERDICT[$i]} && ${HANDLE[$i],,} == "${h,,}" ]] || continue
    if (( from > 0 )); then ready=$(( from >= AT[i] )); else ready=$(( as_of >= AT[i] + ${ORDER_MARGIN:-1800} )); fi
    if (( AT[i] == 0 || ! ready )); then REASON[$i]="the list of open pull requests is not yet newer than this file (filing order)"; WAIT[$i]=1; continue; fi
    e=$(jq -r --arg p "${PATHS[$i]}" '.earliest[$p] // empty | "\(.pr) \(.since)"' <<< "$json")
    if [[ -n $e ]]; then
      e_pr=${e%% *}; e_since=$(date -u -d "${e#* }" +%s 2>/dev/null || echo 0)
      if (( e_since > 0 && e_since <= AT[i] )); then   # (a tie, the same second: the pull request first, as the merger)
        block "$i" "an earlier open pull request from another author (#$e_pr) is waiting with this problem: it goes first" "$order_retry"; continue
      fi
    fi
    # (GitHub's opening times and the receipt's, both YYYY-MM-DDTHH:MM:SSZ, compare as text; a tie, the same second: the
    # batch first, as tools/batch_pr.sh decides it. AT_ISO is the receipt's time cut to whole seconds, so with "<" a
    # receipt at 12:00:00.400 and a batch opened at 12:00:00 would each go ahead, both thinking they were first)
    b_pr=$(awk -F'\t' -v p="${PATHS[$i]}" -v me="${HANDLE[$i],,}" -v at="${AT_ISO[$i]}" \
      '$1 == p && tolower($3) != me && $4 ~ /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:]{8}Z$/ && $4 <= at { print $2; exit }' "$BC/open-paths")
    if [[ $b_pr =~ ^[0-9]+$ ]]; then
      block "$i" "an earlier open batch from another author (#$b_pr) has this file: it goes first" "$order_retry"
    fi
  done
done
# Open batches the map does not cover (tools/batch_lib.sh build_open_paths): <map>.missing lists those with a head on
# GitHub that could not be read in time, <map>.nohead those that cannot land (no head on GitHub, or a head sharing no
# history with main) ("<number>" lines). Their files are unknown, so any of them may hold a receipt's file when it was
# opened (column 3 of open-queue, "<number> <author> <opened>") before the receipt was received, or in the same second
# (whole seconds compared with <=: a same-second opening counts as earlier, the batch first), by another author; an
# opening time that cannot be read counts as earlier.
# - .missing: such a batch can still land first, so the receipt waits (fail closed: kept in its place, tried again in
#   a quarter of an hour) until the map covers it. Bounded: a receipt received more than SITE_MISSING_HOLD_HOURS (120,
#   past the site's 96-hour keep limit) ago is no longer held by an unread batch (logged as an error: a batch that stays
#   unreadable for days needs a person), so a batch that never becomes readable cannot hold receipts forever; but never
#   while the map is partial (<map>.partial: heads left unfetched by the time budget or a failed fetch), when the batch
#   may only be unread for want of time. (The bound is on the receipt's wait, not on how long the batch has been
#   unread: the job keeps no state between runs.) SITE_MISSING_HOLD=0 makes the whole check a log line only.
#   Only the receipts it may hold: a batch whose description lists its files (open-queue.paths, list_open_batches)
#   holds only the receipts of the files it lists; one that lists none holds every receipt received after it was
#   opened (and is read first, build_open_paths). The list is the batch author's word: a file it leaves out can be
#   taken by a site copy while the batch is unread (the author's own loss), and one it lists without holding holds
#   that receipt only until the batch is read (the map, from its head, then decides).
# - .nohead: a batch that cannot land; the receipt goes ahead, and the case is logged ("would hold").
[[ -f $BC/open-queue.paths ]] || : > "$BC/open-queue.paths"   # none: every unread batch holds every later receipt
for kind in missing nohead; do
  [[ -s $BC/open-paths.$kind ]] || continue
  awk 'NR == FNR { if ($1 ~ /^[0-9]+$/) m[$1] = 1; next } ($1 in m) { print tolower($2) "\t" $3 "\t" $1 }' \
    "$BC/open-paths.$kind" "$BC/open-queue" > "$BC/open-$kind"
  for (( i = 0; i < N; i++ )); do
    [[ -z ${VERDICT[$i]} && -z ${WAIT[$i]:-} ]] || continue
    m_pr=$(awk -F'\t' -v me="${HANDLE[$i],,}" -v at="${AT_ISO[$i]}" -v p="${PATHS[$i]}" \
      'FILENAME == ARGV[1] { listed[$1] = 1; has[$1 SUBSEP $2] = 1; next }
       $1 != me && ($2 !~ /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:]{8}Z$/ || $2 <= at) && (!($3 in listed) || (($3, p) in has)) { print $3; exit }' \
      "$BC/open-queue.paths" "$BC/open-$kind")
    [[ -n $m_pr ]] || continue
    hold_hours=${SITE_MISSING_HOLD_HOURS:-120}; [[ $hold_hours =~ ^[0-9]+$ ]] || hold_hours=120
    # (with private verdicts, a receipt is never named beside a batch, whose files would tell which file it may be)
    if [[ $kind == missing && ${SITE_MISSING_HOLD:-1} != 0 && ! -e $BC/open-paths.partial ]] && (( $(date +%s) - AT[i] > hold_hours * 3600 )); then
      says "error: receipt ${SEQ[$i]} (${PATHS[$i]}) has waited over ${hold_hours} h; batch #$m_pr is still not read: no longer held by it (would hold)" \
        "error: a receipt has waited over ${hold_hours} h; batch #$m_pr is still not read: no longer held by it (would hold)"
    elif [[ $kind == missing && ${SITE_MISSING_HOLD:-1} != 0 ]]; then
      REASON[$i]="an open batch from another author opened before this file was received (#$m_pr) could not be read yet (filing order)"; WAIT[$i]=1
    elif [[ $kind == missing ]]; then
      says "would hold: ${SEQ[$i]} ${PATHS[$i]} behind batch #$m_pr (not read in time)" "would hold: ${SEQ[$i]} behind an open batch (not read in time)"
    else
      says "would hold: ${SEQ[$i]} ${PATHS[$i]} behind batch #$m_pr (head missing or unrelated to main: it cannot land)" \
        "would hold: ${SEQ[$i]} behind an open batch (head missing or unrelated to main: it cannot land)"
    fi
  done
done

# a file whose statement or reduction in this claim waits, waits with it
for (( pass = 0; pass < 3; pass++ )); do
  for (( i = 0; i < N; i++ )); do
    [[ -z ${VERDICT[$i]} && -z ${WAIT[$i]:-} ]] || continue
    pre=$(prerequisite_of "${PATHS[$i]}") || continue
    for (( j = 0; j < N; j++ )); do
      if [[ ${PATHS[$j]} == "$pre" && ( ${VERDICT[$j]} == defer || -n ${WAIT[$j]:-} ) ]]; then
        VERDICT[$i]=defer; REASON[$i]="its $pre waits"; RETRY[$i]=${RETRY[$j]:-$(( $(date +%s) + 900 ))}
      fi
    done
  done
done

# --- checks, one phase per kind (as tools/batch_pr.sh) ---------------------------------------------------------------
with_files() {  # a tree of commit $1 plus the files whose indexes follow
  local base=$1; shift
  local idx tree
  idx=$(mktemp "$BC/index.XXXXXX") || return 1
  GIT_INDEX_FILE=$idx "${G[@]}" read-tree "$base" || { rm -f "$idx"; return 1; }
  for i in "$@"; do
    GIT_INDEX_FILE=$idx "${G[@]}" update-index --add --cacheinfo "100644,${BLOB[$i]},${PATHS[$i]}" || { rm -f "$idx"; return 1; }
  done
  tree=$(GIT_INDEX_FILE=$idx "${G[@]}" write-tree) || { rm -f "$idx"; return 1; }
  rm -f "$idx"; printf '%s\n' "$tree"
}
check_one() {  # $1 index, $2 phase tip; writes $BC/v.<index>.json
  local i=$1 tip=$2 tree commit out
  tree=$(with_files "$tip" "$i") &&
    commit=$("${G[@]}" -c user.name=batch -c user.email=batch@localhost commit-tree "$tree" -p "$tip" -m "site receipt ${SEQ[$i]}: ${PATHS[$i]}") ||
    { echo '{"verdict":"fault","reason":"could not build the check commit"}' > "$BC/v.$i.json"; return; }
  out=$(BC="$BC" WS="$WS" bash "$CHECK" commit "$BC/w.$i" "${SEQ[$i]}" "$commit" 2> "$BC/check.$i.log" | tail -n 1)
  [[ -n $out ]] || out='{"verdict":"fault","reason":"the checker printed no verdict"}'
  printf '%s\n' "$out" > "$BC/v.$i.json"; rm -rf "$BC/w.$i"
}
TIP=$START; declare -A LATE=(); checked=0
for kind in statements reductions proofs; do
  todo=()
  for (( i = 0; i < N; i++ )); do [[ ${KIND[$i]} == "$kind" && -z ${VERDICT[$i]} && -z ${WAIT[$i]:-} ]] && todo+=("$i"); done
  (( ${#todo[@]} )) || continue
  checked=1
  "${G[@]}" checkout -q -f --detach "$TIP" || die "cannot check out $TIP in $WS"
  log "$kind: ${#todo[@]} files on $TIP"
  running=0
  for i in "${todo[@]}"; do
    if ! time_left "$check_max"; then LATE[$i]=1; continue; fi   # it could not end before the deadline: not started
    check_one "$i" "$TIP" &
    running=$(( running + 1 )); if (( running >= LANES )); then wait -n; running=$(( running - 1 )); fi
  done
  wait
  again=0
  for i in "${todo[@]}"; do   # a fault or a resource failure may come from sharing the runner: once more, alone
    [[ -z ${LATE[$i]:-} ]] && time_left "$check_max" || continue
    if jq -e '.verdict == "fault" or ((.reason // "") | test("timed? ?out|time limit|memory|resources|killed"; "i"))' "$BC/v.$i.json" >/dev/null 2>&1; then
      says "${PATHS[$i]}: again, alone" ""; again=$(( again + 1 )); check_one "$i" "$TIP"
    fi
  done
  accepted=()
  for i in "${todo[@]}"; do
    if [[ -n ${LATE[$i]:-} ]]; then keep_place "$i" "the run's deadline came before this file was checked: tried again"; continue; fi
    VERDICT[$i]=$(jq -r '.verdict // "fault"' "$BC/v.$i.json" 2>/dev/null || echo fault)
    REASON[$i]=$(jq -r '.reason // ""' "$BC/v.$i.json" 2>/dev/null | tr '\n' ' ' | sed 's/ *$//' | cut -c1-300)
    [[ ${VERDICT[$i]} == accepted ]] && accepted+=("$i")
    says "${PATHS[$i]} (receipt ${SEQ[$i]}): ${VERDICT[$i]} ${REASON[$i]}" ""
  done
  # (with private verdicts, the phase's verdicts as counts, in place of a line per file: which file got which verdict,
  # and why, the site has, from the report)
  if (( PRIVATE )); then
    vs=(); for i in "${todo[@]}"; do case ${VERDICT[$i]} in accepted|rejected|defer) vs+=("${VERDICT[$i]}") ;; *) vs+=(fault) ;; esac; done
    log "$kind: $(tally "${vs[@]}")$( (( again )) && printf '; %d checked again, alone' "$again")"
  fi
  if (( ${#accepted[@]} )); then
    tree=$(with_files "$TIP" "${accepted[@]}") &&
      TIP=$("${G[@]}" -c user.name=batch -c user.email=batch@localhost commit-tree "$tree" -p "$TIP" -m "site claim: $kind") || die "cannot build the $kind phase"
  fi
  queue_api "$(jq -nc --arg c "$CLAIM" '{action: "renew", claim: $c}')" > /dev/null || true   # the lease, kept
done

# --- land the accepted files (as tools/batch_pr.sh: in phase order, on main as it is at the push) ---------------------
index_of() { local q=$1 j; for (( j = 0; j < N; j++ )); do [[ ${PATHS[$j]} == "$q" ]] && { echo "$j"; return 0; }; done; return 1; }
declare -A LAND=() UNK=()
plan() {  # $1 main as fetched: LANDED (indexes; only those in ONLY when it is set) and POSTPONED, or FLAGS_UNKNOWN=1
  local live=$1 changed kind i p pre fr
  # (what this run landed itself is not a change under its checks)
  # (only while main still holds the very version that was checked and landed, by blob id from the tree: one changed by
  # another commit after it landed, between two pushes of a split, is a change, so a proof never lands on a statement
  # other than the one it was checked against)
  changed=$("${G[@]}" diff --name-only "$START" "$live" | while IFS= read -r q; do
      if grep -qxF -- "$q" "$BC/own-landed" && j=$(index_of "$q") &&
         [[ $("${G[@]}" rev-parse -q --verify "$live:$q" 2>/dev/null) == "${BLOB[$j]}" ]]; then continue; fi
      printf '%s\n' "$q"
    done); LANDED=(); LAND=(); UNK=(); FLAGS_UNKNOWN=0; POSTPONED=(); POSTPONE_S=0
  # recovered (landed by an earlier run): counts as landed for its proofs while main still holds it, unchanged since START
  for (( i = 0; i < N; i++ )); do
    [[ -n ${LANDED_AT[$i]:-} ]] || continue
    grep -qxF -- "${PATHS[$i]}" <<< "$changed" && continue
    on_tree "$live" "${PATHS[$i]}"; case $? in 0) LAND[${PATHS[$i]}]=1 ;; 2) UNK[${PATHS[$i]}]=1 ;; esac
  done
  for kind in statements reductions proofs; do
    for (( i = 0; i < N; i++ )); do
      [[ ${KIND[$i]} == "$kind" && ${VERDICT[$i]} == accepted && -z ${LANDED_AT[$i]:-} ]] || continue
      (( ! ${#ONLY[@]} )) || [[ -n ${ONLY[$i]:-} ]] || continue
      p=${PATHS[$i]}
      # (checked again against main as it is now: already there, or a shorter proof to weigh)
      if grep -qxF -- "$p" <<< "$changed"; then keep_place "$i" "$p changed on main while this file was checked: checked again"; continue; fi
      if [[ $p == proofs/* && ${STATUS[$i]} == A ]]; then
        flagged_on "$live" "$(basename "$p" .lean)"; fr=$?
        if (( fr == 2 )); then FLAGS_UNKNOWN=1; LANDED=(); return 0; fi
        if (( fr == 0 )); then block "$i" "its statement is flagged in review" 7200; continue; fi
      fi
      if pre=$(prerequisite_of "$p"); then
        if [[ -n ${LAND[$pre]:-} ]]; then :
        elif [[ -n ${UNK[$pre]:-} ]]; then keep_place "$i" "whether $pre is on main could not be read: tried again"; continue
        elif j=$(index_of "$pre"); then
          # landed by this run, then changed on main by someone else: checked again against the new version (not the author's)
          if [[ -n ${LANDED_AT[$j]:-} ]]; then keep_place "$i" "$pre changed on main after it landed, while this file was checked: checked again"; continue; fi
          # still to be pushed, in another group (a split): this file goes after it
          if [[ ${VERDICT[$j]} == accepted && -z ${LANDED_AT[$j]:-} && -n ${PENDING[$j]:-} ]]; then
            POSTPONED+=("$i"); [[ ${PENDING[$j]} == s ]] && POSTPONE_S=1; continue
          fi
          if [[ ${VERDICT[$j]} == defer ]]; then block "$i" "its $pre waits" 7200; else VERDICT[$i]=rejected; REASON[$i]="its prerequisite $pre in this claim was not merged"; fi
          continue
        else
          on_tree "$START" "$pre"; ot=$?
          if (( ot == 2 )); then keep_place "$i" "whether $pre is on main could not be read: tried again"; continue; fi
          if (( ot == 0 )); then
            if grep -qxF -- "$pre" <<< "$changed"; then keep_place "$i" "$pre changed on main while this file was checked: checked again"; continue; fi
            on_tree "$live" "$pre"; ot=$?
            if (( ot == 1 )); then keep_place "$i" "$pre changed on main while this file was checked: checked again"; continue; fi
            if (( ot == 2 )); then keep_place "$i" "whether $pre is on main could not be read: tried again"; continue; fi
          fi
        fi
      fi
      LANDED+=("$i"); LAND[$p]=1
    done
  done
}
message() {  # the commit message: one Receipt line per file (its number, path, author and entry hash), one Submitted-by line per author
  local i
  printf '[site] %d files (claim %s)\n\n' "${#LANDED[@]}" "$CLAIM"
  for i in "${LANDED[@]}"; do printf 'Receipt: %s %s %s%s\n' "${SEQ[$i]}" "${PATHS[$i]}" "${HANDLE[$i]}" "${ENTRY[$i]:+ ${ENTRY[$i]}}"; done
  for i in "${LANDED[@]}"; do printf 'Submitted-by: %s (agent: %s; model: %s)\n' "${HANDLE[$i]}" "${AGENT[$i]:-unknown}" "${MODEL[$i]:-unknown}"; done | sort -u
}
MERGED=""; declare -a LANDED=() POSTPONED=() Q=() S=(); declare -A ONLY=() PENDING=() ALONE=() ALONE_KIND=() NAMED=() LT=() SMALL=() ONEAUTH=() KEPT_BEFORE=(); POSTPONE_S=0
# Landing, and a push GitHub refuses. One author's files must never cost another author a place or time, a file GitHub
# always refuses must end within a bounded time, and neither GitHub's errors nor a rule that closes main may be blamed
# on a file. Each failed push is classified from git's output, with the paths of the pushed files (longest first) and
# commit ids taken out, so no file name can steer it (refusal_kind):
# - race (main moved: fetch first, non-fast-forward, ...): tried again at once, on main as it is now; after five races
#   in a row, as a transient failure.
# - closed (main refuses every push for a reason no file controls: a protected branch, a rule that changes come through
#   a pull request or the merge queue, signed commits, code scanning results, a token without write access): the run
#   stops and no file is blamed (no keep).
# - transient (a server or network error: HTTP 5xx, Internal Server Error, RPC failed, the remote end hung up, a timeout;
#   and any failure not recognised): the same push is tried again, SITE_TRANSIENT_TRIES (3) times in all with a growing
#   pause (a single file's tries come after the other groups; a group of files once GitHub is known to take pushes:
#   split at once). Then, unless GitHub is already known to
#   take pushes, and always for a single file, a probe (a commit with no new file, pushed to a ref of its own under
#   SITE_PROBE_REF and deleted again; at most SITE_PROBES, 8, a run) asks whether GitHub takes a push at all:
#   - the probe fails with a server or network error: an outage; the run stops and no file is blamed (no keep);
#   - it goes through, or a push to main landed in this run: GitHub takes pushes (remembered for the run);
#   - no probe (none configured, refused by a rule, or the cap reached): unknown; the run goes on splitting, no keeps.
#   A group is split; a single file failing so is kept by "time" when a push to main landed in this run (main takes
#   pushes, so it follows the file; the site rejects it after KEEP_HOURS), else by "lone" (nothing shows whose it is:
#   not counted, not on the day's clock; the site rejects it once its first such failure is KEEP_LONE_HOURS, 72, old,
#   so a file failing alone every run, with nothing else landing, never holds claims or paths for good). Never counted.
# - declined (a deterministic refusal of the content: the remote's pre-receive hook, a repository rule, push protection,
#   GitHub's file size limit, "push declined due to ..."): the set is split at once. One file declined ALONE is the
#   file's, "count", when the refusal names its path or a push to main landed in this run; when neither (it may be a rule
#   refusing every push to main, not recognised as one), "lone", as above. The site rejects it at KEEP_MAX counted
#   refusals, after KEEP_HOURS of kept deferrals, or KEEP_LONE_HOURS after its first "lone" one (lib/submitstore.ts), so
#   its author cannot keep a place, or a path, by causing refusals. Declines are split, never taken for an outage, so
#   one refused file never halts the queue (whatever the probe can do), and the site claims files that keep failing
#   alone after fresher submissions, one author at most a quarter of a claim while others wait.
# Splitting is breadth first: the files the refusal names, each alone, after the others as one group (all of them alone
# when it names every file); else two halves
# by author (each author's files together, authors in the order of their first receipt), then one author's files into
# halves in phase order (a statement before its proofs), down to single files. A group holding no refused file lands at
# its first push, so other authors' files land early. A file whose prerequisite in the claim is still to be pushed in
# another group goes after it. Files the site reports kept before ("refused": keeps in the current run of them) are
# pushed after all others, each alone, in an order of the run's own. A file not pushed alone (not reached within
# SITE_PUSH_MAX, 60) keeps its place: if the smallest refused push it was in held only its author's files, with "lone"
# (one of that author's files is refused: an end in time, KEEP_LONE_HOURS); kept before, in a run where nothing landed
# on main, "lone" too (the budget never breaks a run of lone keeps); else, if it was in a refused push or kept before,
# with "mark" (no count, no clock: the site claims its submission after clean ones); else with no keep. Whatever the
# keep, the site rejects a receipt KEEP_MAX_HOURS (96) after its first keep (lib/submitstore.ts): a bound that holds
# whatever the claim's order or this budget do.
# The bound on a refused file's place holds only while the job runs more often than every KEEP_GAP_HOURS (6 h): a longer
# pause starts its count and clock again (lib/submitstore.ts).
: > "$BC/own-landed"
enqueue() {  # $1 "q" (the queue) or "s" (after it), $2 the group's indexes
  local i; [[ -n $2 ]] || return 0
  for i in $2; do PENDING[$i]=$1; done
  if [[ $1 == s ]]; then S+=("$2"); else Q+=("$2"); fi
}
drop_head() { local i; for i in ${Q[0]}; do unset "PENDING[$i]"; done; Q=("${Q[@]:1}"); ttries=0; races=0; }
requeue_postponed() { (( ${#POSTPONED[@]} )) || return 0; if (( POSTPONE_S )); then enqueue s "${POSTPONED[*]}"; else enqueue q "${POSTPONED[*]}"; fi; }
split_group() {  # $1 git's output, then the indexes of a refused push -> the groups to push instead, one per line
  local out=$1 i a n half; shift; local -a owners=() one=() two=() named=() rest=(); local -A seen=() lo=()
  for i; do if grep -qF -- "${PATHS[$i]}" <<< "$out"; then named+=("$i"); else rest+=("$i"); fi; done
  if (( ${#named[@]} )); then   # the refusal names some (or all) of the files: each alone, after the others
    (( ${#rest[@]} )) && printf '%s\n' "${rest[*]}"
    printf '%s\n' "${named[@]}"; return 0
  fi
  for i in $(printf '%s\n' "$@" | sort -n); do a=${HANDLE[$i],,}; [[ -n ${seen[$a]:-} ]] || { seen[$a]=1; owners+=("$a"); }; done
  n=${#owners[@]}
  if (( n > 1 )); then
    half=$(( (n + 1) / 2 )); for a in "${owners[@]:0:half}"; do lo[$a]=1; done
    for i; do if [[ -n ${lo[${HANDLE[$i],,}]:-} ]]; then one+=("$i"); else two+=("$i"); fi; done
  else
    half=$(( ($# + 1) / 2 )); one=("${@:1:half}"); two=("${@:half+1}")
  fi
  printf '%s\n%s\n' "${one[*]}" "${two[*]}"
}
note_refused() {  # the indexes of a refused push of several files: the smallest such push each was in, and whether it
  # held only one author's files (then one of them is refused, splitting by author keeps others out)
  local i a=${HANDLE[$1],,} one=1
  for i; do [[ ${HANDLE[$i],,} == "$a" ]] || one=0; done
  for i; do if [[ -z ${SMALL[$i]:-} ]] || (( $# < SMALL[$i] )); then SMALL[$i]=$#; ONEAUTH[$i]=$one; fi; done
}
refusal_kind() {  # $1 git's output, $2 its exit status (124/137: the timeout), then the pushed indexes -> race / closed / transient / declined
  local out=$1 rc=$2 p; shift 2
  # the pushed paths, longest first (a path that is a prefix of another must not leave the other's tail in the text)
  while IFS= read -r p; do [[ -n $p ]] && out=${out//"$p"/<file>}; done < <(for p; do printf '%s\t%s\n' "${#PATHS[$p]}" "${PATHS[$p]}"; done | sort -rn | cut -f2-)
  out=$(sed -E 's/[0-9a-f]{40}/<commit>/g' <<< "$out")
  if grep -qiE 'fetch first|non-fast-forward|cannot lock ref|incorrect old value|failed to update ref' <<< "$out"; then echo race
  elif (( rc == 124 || rc == 137 )) || grep -qiE 'HTTP[/ 0-9.]* 5[0-9][0-9]|error: 5[0-9][0-9]|returned error: 5|internal (server )?error|bad gateway|service unavailable|gateway time-?out|RPC failed|hung up|early EOF|timed? ?out|could not resolve|connection (reset|refused|closed|timed)|unable to access|temporarily|try again later|unexpected disconnect|SSL[_ ](certificate|connect|error)|TLS (handshake|connection)|gnutls' <<< "$out"; then echo transient
  elif grep -qiE 'GH006|protected branch|must be made through (a pull request|the merge queue)|merge queue|cannot update this protected ref|required status check|verified signatures|must be signed|code scanning|required (workflow|deployment)|must be deployed|permission to .* denied|write access to repository not granted|returned error: 40[13]|authentication failed|could not read Username' <<< "$out"; then echo closed
  elif grep -qiE 'declined|GH0[0-9][0-9]|rule violations|push protection|file size limit|large files detected' <<< "$out"; then echo declined
  else echo transient; fi   # not recognised: never the file's (tried again; no count)
}
probe() {  # 0: GitHub took a push with no new file (to a ref of its own, then deleted); 1: it failed with a server or
  # network error (an outage); 2: no answer either way (no probe configured, refused by a rule, or not built)
  local ref=${SITE_PROBE_REF-refs/heads/site-batch-probe} c o rc
  [[ -n $ref && $ref != none ]] || return 2
  ref="$ref-$CLAIM-$probes"   # a new ref each time: never a force push (a ruleset may block those)
  c=$("${G[@]}" -c user.name="github-actions[bot]" -c user.email="41898282+github-actions[bot]@users.noreply.github.com" \
    commit-tree "$LIVE^{tree}" -p "$LIVE" -m "site batch: push probe (claim $CLAIM)") || return 2
  o=$(timeout -k 5 150 "${G[@]}" "${auth[@]}" push -q origin "$c:$ref" 2>&1); rc=$?
  if (( rc )); then [[ $(refusal_kind "$o" "$rc") == transient ]] && return 1; return 2; fi
  timeout -k 5 60 "${G[@]}" "${auth[@]}" push -q origin ":$ref" > /dev/null 2>&1 || log "the probe ref $ref could not be deleted"
  return 0
}
# A push GitHub took although its answer was lost (the reply cut off, and ls-remote failing too): each push not known to
# have landed is remembered (its commit and files, TRIED_C/TRIED_I), and found on main at a later fetch (or once more
# after the last push) it counts as landed, as a push that answered: its files are reported landed and credited, and
# taken out of the groups still to push. Else the next attempt would see them "changed on main" and send them back to
# be checked again, and credited only by a later run.
declare -a TRIED_C=() TRIED_I=()
took_late() {  # $1 the main just fetched: every remembered push that is on it, landed
  local k c i g g2 j n; local -a nq=() ns=(); local -A got=()
  for k in "${!TRIED_C[@]}"; do
    c=${TRIED_C[$k]}
    "${G[@]}" merge-base --is-ancestor "$c" "$1" 2>/dev/null || continue
    n=0
    for i in ${TRIED_I[$k]}; do
      [[ -z ${LANDED_AT[$i]:-} ]] || continue
      got[$i]=1; n=$(( n + 1 )); LANDED_AT[$i]=$c; VERDICT[$i]=accepted; REASON[$i]=""
      printf '%s\n' "${PATHS[$i]}" >> "$BC/own-landed"
      unset "ALONE[$i]" "ALONE_KIND[$i]" "NAMED[$i]" "KEEP[$i]" "RETRY[$i]" "PENDING[$i]"
    done
    unset "TRIED_C[$k]" "TRIED_I[$k]"
    (( n )) || continue
    MERGED=$c; any_landed=1; github_up=1
    [[ -z ${BATCH_PUSH_STAMP:-} ]] || date +%s > "$BATCH_PUSH_STAMP"
    log "landed $n files in $c (found on main: the push's answer was lost)"
  done
  (( ${#got[@]} )) || return 1
  for g in "${Q[@]}"; do g2=""; for j in $g; do [[ -n ${got[$j]:-} ]] || g2+="${g2:+ }$j"; done; [[ -n $g2 ]] && nq+=("$g2"); done
  [[ ${nq[0]:-} == "${Q[0]:-}" ]] || { ttries=0; races=0; }
  Q=("${nq[@]}")
  for g in "${S[@]}"; do g2=""; for j in $g; do [[ -n ${got[$j]:-} ]] || g2+="${g2:+ }$j"; done; [[ -n $g2 ]] && ns+=("$g2"); done
  S=("${ns[@]}")
  return 0
}
has_accepted=0; for (( i = 0; i < N; i++ )); do [[ ${VERDICT[$i]} == accepted && -z ${LANDED_AT[$i]:-} ]] && has_accepted=1; done
if (( has_accepted )); then
  gap_waits=0; pushes=0; iters=0; any_landed=0; github_up=0; ttries=0; races=0; probes=0; lapsed=0; stop=""; last_refusal=""
  g0=""
  for (( i = 0; i < N; i++ )); do
    [[ ${VERDICT[$i]} == accepted && -z ${LANDED_AT[$i]:-} ]] || continue
    if [[ ${REFUSED[$i]:-0} =~ ^[1-9][0-9]*$ ]]; then KEPT_BEFORE[$i]=1; else g0+="${g0:+ }$i"; fi
  done
  enqueue q "$g0"
  # the files kept before, each alone, in an order of this run's own (so a budget too small for all of them reaches a
  # different part of them each run)
  while read -r _ i; do enqueue s "$i"; done < <(for i in "${!KEPT_BEFORE[@]}"; do printf '%s %s\n' "$(printf '%s %s' "$CLAIM" "${SEQ[$i]}" | sha256sum | cut -c1-16)" "$i"; done | sort)
  push_max=${SITE_PUSH_MAX:-60}; tries_max=${SITE_TRANSIENT_TRIES:-3}; probe_max=${SITE_PROBES:-8}
  while (( pushes < push_max && iters < 4 * push_max + 4 * N )); do
    if (( ! ${#Q[@]} )); then   # the queue done: the files kept before, each alone
      (( ${#S[@]} )) || break
      enqueue q "${S[0]}"; S=("${S[@]:1}"); ttries=0; races=0
    fi
    iters=$(( iters + 1 ))
    if ! time_left 0; then stop=deadline; log "the run's deadline: no more pushes"; break; fi
    ONLY=(); for i in ${Q[0]}; do ONLY[$i]=1; done
    "${G[@]}" fetch -q --no-tags origin "+refs/heads/main:refs/batch/main" || { pushes=$(( pushes + 1 )); sleep 5; continue; }
    LIVE=$("${G[@]}" rev-parse refs/batch/main)
    if (( ${#TRIED_C[@]} )) && took_late "$LIVE"; then continue; fi   # a push whose answer was lost, on main after all
    w=$(gap_wait_for "$LIVE")
    if (( w > 0 && gap_waits < 40 )); then log "push gap: landing in ${w}s"; gap_waits=$(( gap_waits + 1 )); sleep "$w"; continue; fi
    # only what this claim still holds may land (a lapsed lease: another job may have it now)
    held=$(queue_api "$(jq -nc --arg c "$CLAIM" '{action: "renew", claim: $c}')" | jq -r '.held[]?' 2>/dev/null) || held=""
    if [[ -z $held ]]; then log "the claim holds nothing any more (its lease lapsed): nothing lands"; lapsed=1; break; fi
    for (( i = 0; i < N; i++ )); do
      if [[ ${VERDICT[$i]} == accepted && -z ${LANDED_AT[$i]:-} ]] && ! grep -qx "${SEQ[$i]}" <<< "$held"; then
        VERDICT[$i]=lapsed; REASON[$i]="its claim lapsed: another run has it"
      fi
    done
    plan "$LIVE"
    if (( FLAGS_UNKNOWN )); then log "the review flags could not be read: again"; pushes=$(( pushes + 1 )); sleep $(( 5 + 5 * (pushes % 4) )); continue; fi
    if (( ! ${#LANDED[@]} )); then drop_head; requeue_postponed; continue; fi
    tree=$(with_files "$LIVE" "${LANDED[@]}") || die "cannot build the landing commit"
    C=$(GIT_AUTHOR_NAME=$BOT_NAME GIT_AUTHOR_EMAIL=$BOT_EMAIL GIT_COMMITTER_NAME=$BOT_NAME GIT_COMMITTER_EMAIL=$BOT_EMAIL \
         "${G[@]}" commit-tree "$tree" -p "$LIVE" -m "$(message)") || die "cannot commit"
    pushes=$(( pushes + 1 ))
    out=$(timeout -k 5 150 "${G[@]}" "${auth[@]}" push -q origin "$C:refs/heads/main" 2>&1); rc=$?
    if (( rc == 0 )) || [[ $(timeout 15 "${G[@]}" ls-remote --refs origin refs/heads/main 2>/dev/null | cut -f1) == "$C" ]]; then
      MERGED=$C; any_landed=1; github_up=1
      for i in "${LANDED[@]}"; do LANDED_AT[$i]=$C; printf '%s\n' "${PATHS[$i]}" >> "$BC/own-landed"; done
      drop_head; requeue_postponed
      [[ -z ${BATCH_PUSH_STAMP:-} ]] || date +%s > "$BATCH_PUSH_STAMP"
      log "landed ${#LANDED[@]} files in $C"
      continue
    fi
    kind=$(refusal_kind "$out" "$rc" "${LANDED[@]}")
    # (a server or network error, or an answer not recognised, may hide a push that landed: looked for on main at the next
    # fetch. A race, a decline or a closed main is the server's refusal: that push did not land)
    [[ $kind == transient ]] && { TRIED_C+=("$C"); TRIED_I+=("${LANDED[*]}"); }
    if [[ $kind == race ]]; then races=$(( races + 1 )); (( races < 5 )) || kind=transient; else races=0; fi
    msg=$(printf '%s' "$out" | grep -E 'rejected|error|remote:|fatal' | head -2 | tr '\n' ' ' | tr -s ' ' | cut -c1-160)
    [[ -n $msg ]] || msg="exit $rc"
    # (git's answer can name a file, or quote it: with private verdicts it goes to the site in the files' reasons only)
    says "push $pushes refused (${#LANDED[@]} files, $kind): $msg" "push $pushes refused (${#LANDED[@]} files, $kind)"
    case $kind in
      race) sleep $(( 1 + RANDOM % 3 )); continue ;;
      closed) stop=closed; last_refusal=$msg; log "main refuses every push for a reason no file controls: no file is blamed"; break ;;
      transient)
        last_refusal=$msg
        if (( ${#LANDED[@]} == 1 )); then   # a single file: tried again after the other groups (its tries are its own)
          i=${LANDED[0]}; LT[$i]=$(( ${LT[$i]:-0} + 1 ))
          if (( LT[$i] < tries_max )); then drop_head; enqueue q "$i"; requeue_postponed; sleep $(( 5 * 3 ** (LT[$i] - 1) )); continue; fi
        else
          ttries=$(( ttries + 1 )); lim=$tries_max; (( github_up )) && lim=1   # GitHub known to take pushes: split at once
          if (( ttries < lim )); then sleep $(( 5 * 3 ** (ttries - 1) )); continue; fi
        fi
        ttries=0; races=0
        # does GitHub take a push at all (one with no new file)? Asked for a single file, and while it is not known
        if (( ! github_up || ${#LANDED[@]} == 1 )); then
          if (( probes < probe_max )); then
            probes=$(( probes + 1 )); probe; p=$?
            log "push probe: $(case $p in 0) echo ok ;; 1) echo failed ;; *) echo "no answer (none, or refused by a rule)" ;; esac)"
            if (( p == 1 )); then stop=outage; log "GitHub fails pushes with a server or network error, a push with no file too: an outage; no file is blamed"; break; fi
            (( p == 0 )) && github_up=1
          else
            log "push probe: cap reached ($probe_max probes): no answer, the run goes on"
          fi
        fi
        if (( ${#LANDED[@]} == 1 )); then
          i=${LANDED[0]}; ALONE[$i]=$msg; ALONE_KIND[$i]=transient
          keep_place "$i" "the push to main failed with this file alone, $tries_max times, with a server or network error ($msg): tried again"
          drop_head; requeue_postponed; continue
        fi ;;
      declined)
        last_refusal=$msg
        if (( ${#LANDED[@]} == 1 )); then
          i=${LANDED[0]}; ALONE[$i]=$msg; ALONE_KIND[$i]=declined
          grep -qF -- "${PATHS[$i]}" <<< "$out" && NAMED[$i]=1
          keep_place "$i" "the push to main was refused with this file alone ($msg): tried again"
          drop_head; requeue_postponed; continue
        fi ;;
    esac
    note_refused "${LANDED[@]}"
    halves=$(split_group "$out" "${LANDED[@]}")
    drop_head
    while IFS= read -r h; do enqueue q "$h"; done <<< "$halves"
    requeue_postponed
  done
  # the last pushes may have landed with their answers lost, and no fetch since: main once more
  if (( ${#TRIED_C[@]} )) && "${G[@]}" fetch -q --no-tags origin "+refs/heads/main:refs/batch/main" 2>/dev/null; then
    took_late "$("${G[@]}" rev-parse refs/batch/main)" || true
  fi
  # failed ALONE: the keep, now that the run shows whether main took other files' pushes
  for i in "${!ALONE[@]}"; do
    [[ ${VERDICT[$i]} == defer && -z ${LANDED_AT[$i]:-} ]] || continue
    if [[ ${ALONE_KIND[$i]} == declined ]]; then
      if (( any_landed )); then KEEP[$i]=count; REASON[$i]="the push to main was refused with this file alone (${ALONE[$i]}), while main took other files' pushes: tried again"
      elif [[ -n ${NAMED[$i]:-} ]]; then KEEP[$i]=count; REASON[$i]="the push to main was refused with this file alone, the refusal naming it (${ALONE[$i]}): tried again"
      else KEEP[$i]=lone; REASON[$i]="the push to main was refused with this file alone (${ALONE[$i]}), and main took no push in this run (a rule may refuse every push): tried again"; fi
    elif (( any_landed )); then
      KEEP[$i]=time; REASON[$i]="the push to main failed with this file alone, $tries_max times, with a server or network error (${ALONE[$i]}), while main took other files' pushes: tried again"
    else
      KEEP[$i]=lone; REASON[$i]="the push to main failed with this file alone with a server or network error (${ALONE[$i]}), and main took no push in this run: tried again"
    fi
  done
  for (( i = 0; i < N; i++ )); do   # never pushed alone: back to the queue, in its place, with no count and no clock
    if [[ ${VERDICT[$i]} == accepted && -z ${LANDED_AT[$i]:-} ]]; then
      if (( lapsed )); then keep_place "$i" "the claim lapsed before this file was pushed: tried again"
      elif [[ $stop == deadline ]]; then keep_place "$i" "the run's deadline came before this file was pushed: tried again"
      elif [[ $stop == outage ]]; then keep_place "$i" "the push to main failed (${last_refusal}), a push with no file too: GitHub, not a file; tried again"
      elif [[ $stop == closed ]]; then keep_place "$i" "main refuses every push for a reason no file controls (${last_refusal}): tried again"
      elif [[ ${ONEAUTH[$i]:-0} == 1 ]]; then   # one of its author's files is refused: at least "lone" (an end in time)
        keep_place "$i" "not pushed alone in this run; last refused in a push of only its author's files (${SMALL[$i]} files): tried again"; KEEP[$i]=lone
      elif [[ -n ${KEPT_BEFORE[$i]:-} ]] && (( ! any_landed )); then   # the job's budget never breaks a run of lone keeps
        keep_place "$i" "not pushed alone in this run (kept before; nothing landed on main in this run): tried again"; KEEP[$i]=lone
      elif [[ -n ${SMALL[$i]:-} || -n ${KEPT_BEFORE[$i]:-} ]]; then   # the site claims its submission after clean ones
        keep_place "$i" "not pushed alone in this run (in a refused push, or refused before): tried again"; KEEP[$i]=mark
      else keep_place "$i" "not pushed in this run: tried again"; fi
    fi
  done
fi
for (( i = 0; i < N; i++ )); do   # filing order not decidable yet: in a quarter of an hour
  [[ -n ${WAIT[$i]:-} && -z ${VERDICT[$i]} ]] && { VERDICT[$i]=defer; RETRY[$i]=$(( $(date +%s) + 900 )); }
done
report
# (with private verdicts, what the claim's files came to, as counts: the outcomes just reported, as results() makes them)
if (( PRIVATE )); then
  vs=()
  for (( i = 0; i < N; i++ )); do
    if [[ -n ${LANDED_AT[$i]:-} ]]; then vs+=(landed)
    else case ${VERDICT[$i]} in defer|rejected) vs+=("${VERDICT[$i]}") ;; *) vs+=(fault) ;; esac; fi
  done
  log "claim $CLAIM: reported $(tally "${vs[@]}")"
fi

# --- credit ----------------------------------------------------------------------------------------------------------
: > "$BC/credits"
for (( i = 0; i < N; i++ )); do
  [[ -n ${LANDED_AT[$i]:-} ]] || continue
  if [[ ${STATUS[$i]} == U ]]; then printf '%s owed\n' "${SEQ[$i]}" >> "$BC/credits"; continue; fi   # the sweep tries again
  st=added; [[ ${STATUS[$i]} == M ]] && st=modified
  printf '%s %s\n' "${SEQ[$i]}" "$(credit_one "${SEQ[$i]}" "${PATHS[$i]}" "${LANDED_AT[$i]}" "$st")" >> "$BC/credits"
done
if [[ -s $BC/credits ]]; then
  queue_api "$(jq -nc --argjson r "$(credit_json < "$BC/credits")" '{action: "credit", results: $r}')" > /dev/null ||
    log "could not record the credit states (the sweep sends the credit again)"
  log "credit: $(awk '{ print $2 }' "$BC/credits" | sort | uniq -c | tr '\n' ' ')"
fi
landed=0; for (( i = 0; i < N; i++ )); do [[ -n ${LANDED_AT[$i]:-} ]] && landed=$(( landed + 1 )); done
log "claim $CLAIM: $N files, $landed landed"
# nothing in this claim reached a check (every file decided or deferred by filing order first): exit 6, so the loop
# claims again in the same pass (tools/batch_pr.sh site_pass); the files just deferred are not claimable until their
# retry time, so the next claim takes the submissions behind them
(( checked )) || exit 6
exit 0
