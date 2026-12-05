#!/usr/bin/env bash
# The site's own lane (batch-pr.yml's "site-<n>" jobs): claims from the site's queue back to back while the queue is
# long, instead of one claim per shard per pass of the batch loop (tools/batch_pr.sh site_pass, which waits behind the
# open batches: a pass takes up to the whole run). Each claim is tools/site_batch.sh, unchanged: the same claim from the
# site (oldest receipt first, whole submissions, lib/submitstore.ts), the same filing order against open pull requests
# and batches, the same checks, landing, report and credit. This lane only calls it more often. Claims never overlap
# (the site leases each receipt to one claim), so the lanes and the shards share the queue safely.
#   site_lane.sh      for SITE_LANE_MINUTES (200), then stops (the workflow's next run starts it again)
# Each turn: the queue's length (GET /api/queue, counts.queued); below SITE_LANE_MIN_QUEUED (500) the lane waits
# SITE_LANE_IDLE_SECONDS (300) and looks again, and once it has stayed below for SITE_LANE_IDLE_EXIT_MINUTES (30) it
# stops (the shards' claims are enough then, and the runner is freed). Otherwise one claim, with:
# - the open batches listed here (tools/batch_lib.sh list_open_batches) at most every SITE_LANE_LIST_MINUTES (45) and
#   handed to the claim as the loop hands its pass's list (SITE_OPEN_QUEUE, SITE_OPEN_QUEUE_AT): receipts received after
#   that list wait for the next one (tools/site_batch.sh open_listed), exactly as in the loop. A list that cannot be
#   completed is not handed over: the claim lists by itself (its own fallback);
# - the loop's deadline rule (SITE_DEADLINE: the lane's end plus SITE_DEADLINE_AFTER_LOOP, 4200 s);
# - the loop's landing gap (BATCH_PUSH_GAP, 150 s after the last batch or site landing on main, any job's).
# A claim where nothing reached a check (exit 6) is followed at once by the next (SITE_LANE_EMPTY_CLAIMS, 20, in a row,
# then a pause of SITE_LANE_IDLE_SECONDS); a claim that found the queue empty, the
# site not live, or nothing claimable waits SITE_LANE_IDLE_SECONDS; a failed claim (the site or GitHub unreadable) waits
# SITE_LANE_ERROR_SECONDS (60). Receipt numbers reused (exit 5): an error annotation, and the lane stops (every claim
# stops there until the site's log is put right, docs/site-submissions.md).
# Needs what tools/site_batch.sh needs (REPO, WS, BC, GH_TOKEN, the OIDC token, OMA_FC, ELAN_HOME) and gh for the list.
# The claims' log it prints, and the annotation quoted from it, are tools/site_batch.sh's own: with SITE_VERDICTS_PRIVATE
# on (passed down as it is), counts and receipt numbers only (docs/private-checking.md); this lane's lines are counts.
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
source "$ROOT/tools/batch_lib.sh" || { echo "cannot load tools/batch_lib.sh" >&2; exit 1; }
REPO="${REPO:?}"; WS="${WS:?}"; BC="${BC:?}"
SITE="${OMA_SITE:-https://lefttosolve.com}"
G=(git -C "$WS")
num() { [[ ${1:-} =~ ^[0-9]+$ ]] && printf '%s\n' "$((10#$1))" || printf '%s\n' "$2"; }   # $1 if a whole number, else $2
minutes=$(num "${SITE_LANE_MINUTES:-}" 200); min_queued=$(num "${SITE_LANE_MIN_QUEUED:-}" 500)
idle=$(num "${SITE_LANE_IDLE_SECONDS:-}" 300); idle_exit=$(num "${SITE_LANE_IDLE_EXIT_MINUTES:-}" 30)
list_every=$(num "${SITE_LANE_LIST_MINUTES:-}" 45); err_wait=$(num "${SITE_LANE_ERROR_SECONDS:-}" 60)
after=$(num "${SITE_DEADLINE_AFTER_LOOP:-}" 4200)
end=$(( $(date +%s) + $(num "${SITE_LANE_SECONDS:-}" $(( minutes * 60 ))) ))
empty_max=$(num "${SITE_LANE_EMPTY_CLAIMS:-}" 20)
export BATCH_PUSH_GAP="${BATCH_PUSH_GAP:-150}" BATCH_PUSH_STAMP="$BC.last-push"
log() { echo "$(date -u +%H:%M:%S) site lane: $*" >&2; }
mkdir -p "$BC" || exit 1
low_since=0; list_at=0; claims=0; landed=0; empty=0
unset SITE_OPEN_QUEUE SITE_OPEN_QUEUE_AT
while (( $(date +%s) < end )); do
  # the queue's length (public, at most a minute old): unreadable counts as long (the claim itself then says whether
  # the site is live and has anything to give)
  queued=$(curl -sS -m 20 "$SITE/api/queue" 2>/dev/null | jq -r '.counts.queued // empty | numbers' 2>/dev/null) || queued=""
  if [[ $queued =~ ^[0-9]+$ ]] && (( queued < min_queued )); then
    (( low_since )) || low_since=$(date +%s)
    if (( $(date +%s) - low_since >= idle_exit * 60 )); then log "the queue has stayed under $min_queued receipts for ${idle_exit} minutes ($queued now): the lane stops"; break; fi
    log "$queued receipts queued (under $min_queued): looking again in ${idle}s"; sleep "$idle"; continue
  fi
  low_since=0
  # the open batches, listed again when the list is older than SITE_LANE_LIST_MINUTES (not for every claim: GitHub's
  # search allows 30 requests a minute, and the six shards list too)
  if (( $(date +%s) - list_at >= list_every * 60 )); then
    q_at=$(date +%s); unset SITE_OPEN_QUEUE SITE_OPEN_QUEUE_AT; list_at=0
    if list_open_batches "$BC.queue"; then export SITE_OPEN_QUEUE="$BC.queue" SITE_OPEN_QUEUE_AT=$q_at; list_at=$q_at
      log "the open batches: $(wc -l < "$BC.queue") listed"
    else log "the open batches could not all be listed: the claim lists them itself"; fi
  fi
  claims=$(( claims + 1 ))
  rm -rf "$BC.site"; BC="$BC.site" SITE_DEADLINE=$(( end + after )) bash "$ROOT/tools/site_batch.sh" 2> "$BC.site.log"; src=$?
  cat "$BC.site.log" >&2
  n=$(grep -oE 'claim c[0-9]+: [0-9]+ files, [0-9]+ landed' "$BC.site.log" | tail -1 | awk '{ print $(NF-1) }')
  [[ $n =~ ^[0-9]+$ ]] && landed=$(( landed + n ))
  if (( src == 5 )); then
    echo "::error title=Site queue halted::site_batch.sh: $(grep -m1 'receipt numbers are reused' "$BC.site.log" | cut -c1-300)"
    log "receipt numbers reused: the lane stops"; break
  fi
  # nothing reached a check (all decided or deferred first): the next claim at once, up to SITE_LANE_EMPTY_CLAIMS (20)
  # in a row (then a pause: the queue's claimable head is all deferred for now)
  if (( src == 6 )); then
    empty=$(( empty + 1 )); (( empty < empty_max )) && continue
    log "$empty claims in a row with nothing to check: again in ${idle}s"; empty=0; sleep "$idle"; continue
  fi
  empty=0
  if grep -qE "the site is not live|the site's queue is empty|nothing claimed" "$BC.site.log"; then
    log "nothing to claim now: again in ${idle}s"; sleep "$idle"
  elif (( src != 0 )); then
    (( src == 4 )) && list_at=0   # the open batches could not be read: listed again before the next claim
    log "the claim failed (exit $src): again in ${err_wait}s"; sleep "$err_wait"
  fi
done
log "$claims claims, $landed files landed"
exit 0
