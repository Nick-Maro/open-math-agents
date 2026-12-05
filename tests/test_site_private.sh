#!/usr/bin/env bash
# Private verdicts (SITE_VERDICTS_PRIVATE, off by default): tools/site_batch.sh against a local origin, a stub checker,
# a stub gh and a mock site (tests/mock_site.py), as tests/test_site_batch.sh. Off (unset or 0), the log is as it was:
# each checked file named with its verdict and the checker's text, a refused push with git's answer, a halted claim
# with its authors. On, the log (and what the lane and the loop print of it, and the run's annotation) names no file,
# no author, no checker's or git's text: counts, the claim and receipt numbers only; every file's full outcome still
# goes to the site; the landing on main, its Receipt: and Submitted-by: lines and the credit are the same as off;
# SITE_DETAIL_LOG gets the lines the flag shortens, in full. Run: bash tests/test_site_private.sh
set -uo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
fx=$(mktemp -d)
PORT=$((20000 + RANDOM % 20000))
export MOCK_SITE="$fx/site"; mkdir -p "$MOCK_SITE"
python3 -I "$here/tests/mock_site.py" "$PORT" & MOCK=$!
trap 'kill $MOCK 2>/dev/null; rm -rf "$fx"' EXIT
FAILS=0
fail() { echo "FAIL: $*" >&2; FAILS=$((FAILS + 1)); }
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
export REPO=o/r OMA_SITE="http://127.0.0.1:$PORT" SITE_OIDC=test-oidc
export BATCH_LIST_GAP=0 BATCH_LIST_RETRY_SLEEP=0 SITE_LIST_RETRY_SECONDS=0
unset SITE_VERDICTS_PRIVATE SITE_DETAIL_LOG
for i in $(seq 1 30); do curl -s -o /dev/null "$OMA_SITE/api/queue" && break; sleep 0.2; done

mkdir -p "$fx/bin"
cat > "$fx/bin/gh" <<EOF
#!/usr/bin/env bash
if [[ " \$* " == *" search/issues "* ]]; then jq -r "\${!#}" "$fx/search.json"; exit \$?; fi
echo "unexpected gh \$*" >&2; exit 1
EOF
chmod +x "$fx/bin/gh"; export PATH="$fx/bin:$PATH"
# stub checker: a file that says sorry is rejected with Lean's kind of text (naming the file and a marker no line of the
# private log may carry); a proof without its statement is rejected; anything else accepted
cat > "$fx/check.sh" <<'EOF'
#!/usr/bin/env bash
c=$4; f=$(git -C "$WS" diff --name-only "$c^" "$c")
if git -C "$WS" show "$c:$f" | grep -q sorry; then printf '{"verdict":"rejected","reason":"does not compile: %s:1:7: error: LEANTEXT unknown identifier"}\n' "$f"; exit 0; fi
id=$(basename "$f" .lean)
case "$f" in proofs/*) git -C "$WS" cat-file -e "$c:statements/$id.lean" 2>/dev/null || { echo '{"verdict":"rejected","reason":"lint: LINTTEXT no statement"}'; exit 0; } ;; esac
echo '{"verdict":"accepted","reason":""}'
EOF
chmod +x "$fx/check.sh"; export CHECK="$fx/check.sh"

setup() {   # main: statements/s2.lean, long on main; the mock site emptied
  rm -rf "$fx/origin.git" "$fx/seed" "$fx/ws" "$fx/bc"* "$MOCK_SITE"/* "$fx/groups" "$fx/detail.log"
  git init -q --bare -b main "$fx/origin.git"; git init -q -b main "$fx/seed"
  mkdir -p "$fx/seed/statements" "$fx/seed/proofs" "$fx/seed/data"; echo '{}' > "$fx/seed/data/catalog.json"
  echo "s2" > "$fx/seed/statements/s2.lean"
  git -C "$fx/seed" add -A && GIT_COMMITTER_DATE="2026-11-01T00:00:00Z" git -C "$fx/seed" commit -qm main
  git -C "$fx/seed" push -q "file://$fx/origin.git" main
  git clone -q --filter=blob:none --no-checkout "file://$fx/origin.git" "$fx/ws" 2>/dev/null
  git -C "$fx/ws" checkout -q main
  mkdir -p "$fx/repo/tools"; cp "$here/tools/site_batch.sh" "$here/tools/batch_lib.sh" "$here/tools/site_lane.sh" "$fx/repo/tools/"
  echo '{"total_count": 0, "incomplete_results": false, "items": []}' > "$fx/search.json"
  echo true > "$MOCK_SITE/live"
  main0=$(git --git-dir="$fx/origin.git" rev-parse main)
}
ago() { date -u -d "@$(( $(date +%s) - $1 ))" +%Y-%m-%dT%H:%M:%S.000Z; }
eh() { printf 'receipt %s %s %s %s' "$@" | sha256sum | cut -d' ' -f1; }
claim() {   # "<seq>[/<submission>] <path> <handle> <content>" lines on stdin -> claim.json (received an hour ago)
  local seq p h c out="" b s sub lines=()
  mapfile -t lines
  for l in "${lines[@]}"; do read -r seq _ <<< "$l"; sub=s${seq%%/*}; [[ $seq == */* ]] && sub=${seq#*/}; echo "$sub ${seq%%/*}" >> "$fx/groups"; done
  for l in "${lines[@]}"; do
    read -r seq p h c <<< "$l"
    sub=s${seq%%/*}; [[ $seq == */* ]] && sub=${seq#*/}; seq=${seq%%/*}
    b=$(printf '%s' "$c" | git hash-object --stdin); s=$(printf '%s' "$c" | sha256sum | cut -d' ' -f1)
    out+=$(jq -nc --argjson q "$seq" --arg p "$p" --arg h "$h" --arg c "$c" --arg b "$b" --arg s "$s" --arg at "${AT:-$(ago 3600)}" \
      --arg sub "$sub" --argjson g "$(awk -v s="$sub" '$1 == s { print $2 }' "$fx/groups" | sort -nu | jq -sc '.')" --arg e "$(eh "$seq" "$h" "$p" "$c")" \
      '{seq: $q, path: $p, gitBlob: $b, sha256: $s, content: $c, handle: $h, receivedAt: $at, submission: $sub, group: $g, agent: "test-agent", model: "test-model", entryHash: $e, claims: []}')
    out+=$'\n'
  done
  jq -sc '.' <<< "$out" > "$MOCK_SITE/claim.json"
}
run() { RC=0; WS="$fx/ws" BC="$fx/bc" LANES=2 bash "$fx/repo/tools/site_batch.sh" "$@" > "$fx/out" 2> "$fx/err" || RC=$?; return $(( RC == 6 ? 0 : RC )); }
bot() {
  GIT_AUTHOR_NAME="github-actions[bot]" GIT_AUTHOR_EMAIL="41898282+github-actions[bot]@users.noreply.github.com" \
  GIT_COMMITTER_NAME="github-actions[bot]" GIT_COMMITTER_EMAIL="41898282+github-actions[bot]@users.noreply.github.com" git "$@"
}
reported() { jq -r --argjson s "$1" 'select(.seq == $s) | .outcome + " " + (.sha // .reason // "")' "$MOCK_SITE/reports.log" 2>/dev/null | tail -1; }
# the log with what changes from run to run taken out: times, claim ids, commit ids
norm() { sed -E -e 's/^[0-9]{2}:[0-9]{2}:[0-9]{2} //' -e 's/c[0-9]{14}[0-9]+/<claim>/g' -e 's/[0-9a-f]{40}/<commit>/g' "$@"; }
# no_trace <label> <file>...: none of the claim's files, authors, the checker's or git's texts in these files
SECRETS='(statements|proofs|reductions)/|\.lean|pv[0-9a-z]|rs[12]|zoe-p|yan-p|xi-p|wu-p|alice|LEANTEXT|LINTTEXT|GH013|Repository rule|no statement|unknown identifier|test-agent|test-model'
no_trace() { local l=$1; shift; ! grep -hE "$SECRETS" "$@" > "$fx/leak" 2>/dev/null || fail "$l: the private log names a submission: $(head -3 "$fx/leak")"; }
CLAIM1='1 statements/pv1.lean zoe-private pv1-statement
2/s1 proofs/pv1.lean zoe-private proof-of-pv1
3 proofs/s2.lean yan-private sorry
4 proofs/pvorphan.lean xi-private orphan
5 proofs/s2.lean wu-private another-proof-of-s2'

# 1. Off (unset): the log as before, each checked file named with its verdict and the checker's text.
setup; claim <<< "$CLAIM1"
run || fail "off: $(tail -5 "$fx/err")"
grep -qx '[0-9:]* proofs/s2.lean (receipt 3): rejected does not compile: proofs/s2.lean:1:7: error: LEANTEXT unknown identifier' "$fx/err" &&
  grep -qx '[0-9:]* proofs/pvorphan.lean (receipt 4): rejected lint: LINTTEXT no statement' "$fx/err" &&
  grep -qx '[0-9:]* statements/pv1.lean (receipt 1): accepted *' "$fx/err" || fail "off: not the log as before: $(cat "$fx/err")"
! grep -qE 'reported [0-9]|[0-9] accepted|[0-9] rejected' "$fx/err" || fail "off: a line of the private log"
norm "$fx/err" > "$fx/err.unset"; cp "$MOCK_SITE/reports.log" "$fx/reports.off"; cp "$MOCK_SITE/credits.log" "$fx/credits.off"
tip=$(git --git-dir="$fx/origin.git" rev-parse main)
git --git-dir="$fx/origin.git" log -1 --format=%B "$tip" | norm > "$fx/msg.off"
git --git-dir="$fx/origin.git" diff --name-only "$main0" "$tip" > "$fx/files.off"
grep -qx 'Receipt: 1 statements/pv1.lean zoe-private [0-9a-f]*' <(git --git-dir="$fx/origin.git" log -1 --format=%B "$tip") || fail "off: the landing: $(cat "$fx/msg.off")"
# 0 (and any value but 1, true, yes or on) is off: the same log, line for line
for v in 0 false no off ""; do
  setup; claim <<< "$CLAIM1"
  SITE_VERDICTS_PRIVATE=$v run || fail "SITE_VERDICTS_PRIVATE=$v: $(tail -5 "$fx/err")"
  diff <(norm "$fx/err") "$fx/err.unset" > "$fx/d" || fail "SITE_VERDICTS_PRIVATE=$v: not the log of the flag unset: $(head -5 "$fx/d")"
done
# SITE_DETAIL_LOG without the flag: nothing written there
setup; claim <<< "$CLAIM1"
SITE_DETAIL_LOG="$fx/detail.log" run || fail "detail log, off: $(tail -5 "$fx/err")"
[[ ! -s $fx/detail.log ]] || fail "SITE_DETAIL_LOG written with the flag off"

# 2. On: no file, author or checker's text in the log; the verdicts as counts; the full outcomes at the site; the same
# landing, Receipt: and Submitted-by: lines and credit as off.
for v in 1 true TRUE yes on; do
  setup; claim <<< "$CLAIM1"
  SITE_VERDICTS_PRIVATE=$v run || fail "on ($v): $(tail -5 "$fx/err")"
  no_trace "on ($v)" "$fx/err" "$fx/out"
  grep -qx '[0-9:]* statements: 1 accepted' "$fx/err" && grep -qx '[0-9:]* proofs: 1 accepted, 2 rejected' "$fx/err" ||
    fail "on ($v): the phases' verdicts as counts: $(cat "$fx/err")"
  grep -qxE '[0-9:]* claim c[0-9]+: reported 2 landed, 3 rejected' "$fx/err" || fail "on ($v): the claim's outcomes: $(cat "$fx/err")"
  grep -qxE '[0-9:]* claim c[0-9]+: 5 files \(receipts 1\.\.5\)' "$fx/err" && grep -qxE '[0-9:]* claim c[0-9]+: 5 files, 2 landed' "$fx/err" ||
    fail "on ($v): the claim's lines the loop and the lane read: $(cat "$fx/err")"
  diff "$MOCK_SITE/reports.log" "$fx/reports.off" > /dev/null 2>&1 ||
    diff <(norm "$MOCK_SITE/reports.log") <(norm "$fx/reports.off") > "$fx/d" || fail "on ($v): the site got other outcomes than off: $(head -5 "$fx/d")"
  [[ $(reported 3) == "rejected does not compile: proofs/s2.lean:1:7: error: LEANTEXT unknown identifier" && $(reported 4) == "rejected lint: LINTTEXT no statement" &&
     $(reported 5) == "rejected an earlier receipt (3) has this file" ]] || fail "on ($v): the site lost the reasons: $(cat "$MOCK_SITE/reports.log")"
  tip=$(git --git-dir="$fx/origin.git" rev-parse main)
  diff <(git --git-dir="$fx/origin.git" log -1 --format=%B "$tip" | norm) "$fx/msg.off" > "$fx/d" || fail "on ($v): another landing message: $(cat "$fx/d")"
  diff <(git --git-dir="$fx/origin.git" diff --name-only "$main0" "$tip") "$fx/files.off" > /dev/null || fail "on ($v): other files landed"
  diff <(jq -c 'del(.due)' "$MOCK_SITE/credits.log") <(jq -c 'del(.due)' "$fx/credits.off") > /dev/null || fail "on ($v): other credit: $(cat "$MOCK_SITE/credits.log")"
done

# 3. On, with SITE_DETAIL_LOG: the lines the flag shortens, in full, there and not in the log.
setup; claim <<< "$CLAIM1"
SITE_VERDICTS_PRIVATE=1 SITE_DETAIL_LOG="$fx/detail.log" run || fail "detail log: $(tail -5 "$fx/err")"
no_trace "detail log" "$fx/err" "$fx/out"
grep -qx '[0-9:]* proofs/s2.lean (receipt 3): rejected does not compile: proofs/s2.lean:1:7: error: LEANTEXT unknown identifier' "$fx/detail.log" &&
  grep -qx '[0-9:]* statements/pv1.lean (receipt 1): accepted *' "$fx/detail.log" || fail "detail log: $(cat "$fx/detail.log" 2>/dev/null)"
! grep -qE 'claim c[0-9]+: (reported|[0-9]+ files)' "$fx/detail.log" || fail "detail log: lines the log keeps are there too"
# an unwritable detail log costs nothing: the run goes on, the log stays private
setup; claim <<< "$CLAIM1"
SITE_VERDICTS_PRIVATE=1 SITE_DETAIL_LOG="$fx/no/such/dir/detail.log" run || fail "unwritable detail log: $(tail -5 "$fx/err")"
no_trace "unwritable detail log" "$fx/err" "$fx/out"
[[ $(reported 1) == landed* ]] || fail "unwritable detail log: $(reported 1)"

# 4. A push GitHub refuses with an answer naming the file: off, git's answer in the log as before; on, the refusal only
# (the answer goes to the site, in the file's reason).
poison() {
  cat > "$fx/origin.git/hooks/pre-receive" <<'H'
#!/bin/sh
while read -r old new ref; do
  for f in $(git diff --name-only "$old" "$new" 2>/dev/null); do
    if git show "$new:$f" | grep -q POISON; then echo "remote: error: GH013: Repository rule violations found for $f" >&2; exit 1; fi
  done
done
H
  chmod +x "$fx/origin.git/hooks/pre-receive"
}
sleep() { :; }; export -f sleep
setup; poison; echo "7 statements/pvpoison.lean zoe-private POISON" | claim
run || fail "refused push, off: $(tail -5 "$fx/err")"
grep -q '^[0-9:]* push 1 refused (1 files, declined): .*GH013: Repository rule violations found for statements/pvpoison.lean' "$fx/err" ||
  fail "refused push, off: not the log as before: $(grep refused "$fx/err")"
setup; poison; echo "7 statements/pvpoison.lean zoe-private POISON" | claim
SITE_VERDICTS_PRIVATE=1 run || fail "refused push, on: $(tail -5 "$fx/err")"
no_trace "refused push" "$fx/err" "$fx/out"
grep -qx '[0-9:]* push 1 refused (1 files, declined)' "$fx/err" || fail "refused push, on: $(grep refused "$fx/err")"
[[ $(reported 7) == "defer the push to main was refused with this file alone"*"GH013"*"pvpoison"* ]] || fail "refused push, on: the site lost git's answer: $(reported 7)"
grep -qxE '[0-9:]* claim c[0-9]+: reported 1 defer' "$fx/err" || fail "refused push, on: the claim's outcomes: $(tail -3 "$fx/err")"

# 5. The site's queue refusing the job: off, its answer as before; on, the HTTP status and its error code only.
setup; echo "8 statements/pv8.lean zoe-private pv8" | claim
SITE_OIDC=wrong run; grep -qx "[0-9:]* the site's queue answered HTTP 401: {\"error\": \"unauthorized\"}" "$fx/err" || fail "queue refused, off: $(tail -3 "$fx/err")"
SITE_OIDC=wrong SITE_VERDICTS_PRIVATE=1 run; grep -qx "[0-9:]* the site's queue answered HTTP 401 (unauthorized)" "$fx/err" || fail "queue refused, on: $(tail -3 "$fx/err")"
no_trace "queue refused" "$fx/err" "$fx/out"
unset -f sleep; rm -f "$fx/origin.git/hooks/pre-receive"

# 6. Credit the ledger refuses: on, the receipt and the ledger's error code, not the file.
setup; echo "9 statements/pv9.lean zoe-private pv9" | claim; echo unknown_problem > "$MOCK_SITE/verdict_error"
run || fail "credit refused, off: $(tail -5 "$fx/err")"
grep -q 'receipt 9 (statements/pv9.lean): credit refused for good: {"error": "unknown_problem"}' "$fx/err" || fail "credit refused, off: $(grep credit "$fx/err")"
setup; echo "9 statements/pv9.lean zoe-private pv9" | claim; echo unknown_problem > "$MOCK_SITE/verdict_error"
SITE_VERDICTS_PRIVATE=1 run || fail "credit refused, on: $(tail -5 "$fx/err")"
grep -qx '[0-9:]* receipt 9: credit refused for good (unknown_problem)' "$fx/err" || fail "credit refused, on: $(grep credit "$fx/err")"
no_trace "credit refused" "$fx/err" "$fx/out"
jq -e 'select(.seq == 9 and .credit == "refused")' "$MOCK_SITE/credits.log" > /dev/null || fail "credit refused, on: not recorded as before"

# 7. Receipt numbers reused (the site's database restored): on, the halt names the receipt and the commit on main only,
# and so does the lane's annotation on the run.
reuse() {
  setup
  d=$(mktemp -d); git clone -q "file://$fx/origin.git" "$d/c"; printf '%s' "first" > "$d/c/statements/rs1.lean"; git -C "$d/c" add -A
  bot -C "$d/c" commit -qm "$(printf '[site] 1 files (claim c4)\n\nReceipt: 12 statements/rs1.lean alice')" && git -C "$d/c" push -q origin main; rm -rf "$d"
  echo "12 statements/rs2.lean zoe-private second" | claim
}
reuse; rc=0; run || rc=$?
(( rc == 5 )) && grep -q "receipt numbers are reused (its database restored?): receipt 12 (statements/rs2.lean, zoe-private) landed on main as statements/rs1.lean by alice in " "$fx/err" ||
  fail "reused, off: rc $rc, $(tail -2 "$fx/err")"
reuse; rc=0; SITE_VERDICTS_PRIVATE=1 run || rc=$?
landing=$(git --git-dir="$fx/origin.git" rev-parse main)
(( rc == 5 )) && grep -qx "[0-9:]* the site's receipt numbers are reused (its database restored?): receipt 12: its number landed on main in $landing for another receipt; nothing lands until it is put right" "$fx/err" ||
  fail "reused, on: rc $rc, $(tail -2 "$fx/err")"
no_trace "reused" "$fx/err" "$fx/out"
# the lane (batch-pr.yml's site-<n> jobs) prints the claim's log and the annotation from it
reuse
WS="$fx/ws" BC="$fx/bc" SITE_VERDICTS_PRIVATE=1 SITE_LANE_SECONDS=20 SITE_LANE_IDLE_SECONDS=1 bash "$fx/repo/tools/site_lane.sh" > "$fx/out" 2> "$fx/err"
grep -q '^::error title=Site queue halted::site_batch.sh: .*receipt numbers are reused.*receipt 12: its number landed on main' "$fx/out" || fail "lane, on: no annotation: $(cat "$fx/out")"
no_trace "lane" "$fx/err" "$fx/out"

# 8. Open batches the map does not cover: on, a receipt is never named beside a batch, nor with its file.
setup
cat >> "$fx/repo/tools/batch_lib.sh" <<'EOF'
# (test: the map leaves out the batches in $MISSING_BATCHES (listed in <map>.missing) and $NOHEAD_BATCHES (<map>.nohead))
eval "base_$(declare -f build_open_paths)"
build_open_paths() {
  base_build_open_paths "$@" || return 1
  local n k
  for k in missing nohead; do
    local v=MISSING_BATCHES; [[ $k == nohead ]] && v=NOHEAD_BATCHES
    for n in ${!v:-}; do echo "$n" >> "$2.$k"; awk -F'\t' -v n="$n" '$2 != n' "$2" > "$2.t" && mv -f "$2.t" "$2"; done
  done
}
EOF
rm -rf "$fx/b62"; mkdir -p "$fx/b62"; git clone -q "file://$fx/origin.git" "$fx/b62/c"
echo "batch 62" > "$fx/b62/c/statements/m62.lean"
git -C "$fx/b62/c" add -A && git -C "$fx/b62/c" commit -qm b62 && git -C "$fx/b62/c" push -q origin "HEAD:refs/pull/62/head"
jq -n --arg early "$(date -u -d "@$(( $(date +%s) - 7200 ))" +%Y-%m-%dT%H:%M:%SZ)" \
  '{total_count: 1, incomplete_results: false, items: [{number: 62, title: "[batch] m62", user: {login: "frank"}, created_at: $early}]}' > "$fx/search.json"
echo "26 statements/pv26.lean zoe-private pv26" | claim
NOHEAD_BATCHES=62 run || fail "no-head batch, off: $(tail -5 "$fx/err")"
grep -qx '[0-9:]* would hold: 26 statements/pv26.lean behind batch #62 (head missing or unrelated to main: it cannot land)' "$fx/err" || fail "no-head batch, off: $(grep hold "$fx/err")"
echo "27 statements/pv27.lean zoe-private pv27" | claim
NOHEAD_BATCHES=62 SITE_VERDICTS_PRIVATE=1 run || fail "no-head batch, on: $(tail -5 "$fx/err")"
grep -qx '[0-9:]* would hold: 27 behind an open batch (head missing or unrelated to main: it cannot land)' "$fx/err" || fail "no-head batch, on: $(grep hold "$fx/err")"
no_trace "no-head batch" "$fx/err" "$fx/out"
echo "28 statements/pv28.lean zoe-private pv28" | claim
MISSING_BATCHES=62 SITE_MISSING_HOLD=0 SITE_VERDICTS_PRIVATE=1 run || fail "missing batch, on: $(tail -5 "$fx/err")"
grep -qx '[0-9:]* would hold: 28 behind an open batch (not read in time)' "$fx/err" || fail "missing batch, on: $(grep hold "$fx/err")"
no_trace "missing batch" "$fx/err" "$fx/out"
AT=$(ago 7200) claim <<< "29 statements/pv29.lean zoe-private pv29"
MISSING_BATCHES=62 SITE_MISSING_HOLD_HOURS=1 SITE_VERDICTS_PRIVATE=1 run || fail "missing batch, bound, on: $(tail -5 "$fx/err")"
grep -qx '[0-9:]* error: a receipt has waited over 1 h; batch #62 is still not read: no longer held by it (would hold)' "$fx/err" && ! grep -q 'receipt 29\|29 behind' "$fx/err" ||
  fail "missing batch, bound, on: $(grep -i 'hold\|error' "$fx/err")"
no_trace "missing batch, bound" "$fx/err" "$fx/out"
rm -rf "$fx/b62"

echo
if (( FAILS == 0 )); then echo "site private verdicts: all checks passed"; else echo "site private verdicts: $FAILS FAILED"; exit 1; fi
