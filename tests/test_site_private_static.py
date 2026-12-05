"""Private verdicts (SITE_VERDICTS_PRIVATE, off by default), without the site, git or jq (runs anywhere bash and
python3 do; tests/test_site_private.sh runs tools/site_batch.sh itself against a mock site):

- batch-pr.yml hands the repository variable to the job, "0" (off) when it is unset, and publishes nothing of the job
  but its log: no artifact, no job summary, from the workflow or the site's scripts;
- every line tools/site_batch.sh logs that could name a submission's file or author, or carry the checker's, the
  ledger's or git's text, goes through says(), whose second line (the one printed with the flag on) has none of it; a
  plain log or die never does; the lines other scripts read (the claim's summary, the halt on reused receipt numbers)
  keep the words they look for;
- says(), the flag's values, SITE_DETAIL_LOG and tally(), run in bash from the script's own text.

Run: python3 -I tests/test_site_private_static.py
"""
import os
import re
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SITE_BATCH = (ROOT / "tools/site_batch.sh").read_text(encoding="utf-8")
SITE_LANE = (ROOT / "tools/site_lane.sh").read_text(encoding="utf-8")
WORKFLOW = (ROOT / ".github/workflows/batch-pr.yml").read_text(encoding="utf-8")

# What a line printed with the flag on may never carry: a submission's file, author, client, content or verdict text,
# git's answer to a push, the ledger's answer, a landing's path or author, the halt's text with authors, a dump of an
# answer of the site (a claim's answer carries the files themselves).
FORBIDDEN = [re.compile(p) for p in (
    r"\$\{(PATHS|HANDLE|REASON|AGENT|MODEL|BLOB|ENTRY)\[",
    r"\$\{?(msg|out|last_refusal|reused|lp|lh|pre|row|ao)\b",
    r"\$\{?p\b",
    r"(?<!<<< \")\$\{?ans\b",
    r"\$\((head|cat|tail) ",
)]
# a plain log line allowed to read such a variable: the probe's line ($p there is the probe's exit code)
EXEMPT = [re.compile(r'^"push probe: \$\(case \$p in')]


# --- a small reader of bash words: quotes, $( ... ) nested in them, escapes -------------------------------------------
def _dq(s, i):  # s[i] == '"': the index after its closing quote
    j = i + 1
    while j < len(s):
        if s[j] == "\\":
            j += 2
        elif s[j] == '"':
            return j + 1
        elif s.startswith("$(", j):
            j = _subst(s, j + 1)
        else:
            j += 1
    raise ValueError("unterminated double quote")


def _subst(s, i):  # s[i] == '(' after '$': the index after its matching ')'
    depth, j = 1, i + 1
    while j < len(s):
        c = s[j]
        if c == "\\":
            j += 2
            continue
        if c == "'":
            j = s.index("'", j + 1) + 1
            continue
        if c == '"':
            j = _dq(s, j)
            continue
        if s.startswith("$(", j):
            j = _subst(s, j + 1)
            continue
        if c == "(":
            depth += 1
        elif c == ")":
            depth -= 1
            if depth == 0:
                return j + 1
        j += 1
    raise ValueError("unterminated $(")


def word(s, i):
    """The shell word starting at s[i] (blanks skipped), as written, and the index after it."""
    while i < len(s) and s[i] in " \t":
        i += 1
    start = i
    while i < len(s) and s[i] not in " \t;|&)}":
        if s[i] == '"':
            i = _dq(s, i)
        elif s[i] == "'":
            i = s.index("'", i + 1) + 1
        elif s[i] == "\\":
            i += 2
        elif s.startswith("$(", i):
            i = _subst(s, i + 1)
        else:
            i += 1
    return s[start:i], i


def without_err_of(w):  # $(err_of ...) prints an error code only
    while (k := w.find("$(err_of ")) >= 0:
        w = w[:k] + w[_subst(w, k + 1):]
    return w


def logical_lines(text):
    """The script's lines, a line ending in a backslash joined with the next, comments dropped."""
    out, cur = [], ""
    for line in text.splitlines():
        if not cur and line.lstrip().startswith("#"):
            continue
        if line.endswith("\\"):
            cur += line[:-1] + " "
            continue
        out.append(cur + line)
        cur = ""
    return out


CALL = re.compile(r'(?:^|[\s;{(|&])(log|die|says) (?=["\'$])')


def calls(text):
    """(command, its first word, its second word or None) for every log, die and says call in the script."""
    found = []
    for line in logical_lines(text):
        for m in CALL.finditer(line):
            try:
                a1, k = word(line, m.end())
                a2, _ = word(line, k)
            except ValueError:
                a1, a2 = line[m.end():], None
            found.append((m.group(1), a1, a2 or None))
    return found


def leaks(w):
    return [p.pattern for p in FORBIDDEN if p.search(without_err_of(w))]


class Workflow(unittest.TestCase):
    def test_variable_handed_to_the_job(self):
        # the job's own env (jobs.batch.env, six spaces in): every step and the scripts it runs read it
        block = re.search(r"\n  batch:\n(?:.*\n)*?    env:\n((?:      .*\n)+)", WORKFLOW)
        self.assertIsNotNone(block, "jobs.batch.env not found")
        self.assertIn("      SITE_VERDICTS_PRIVATE: ${{ vars.SITE_VERDICTS_PRIVATE || '0' }}\n", block.group(1))
        self.assertEqual(WORKFLOW.count("SITE_VERDICTS_PRIVATE:"), 1, "set once, for the whole job")

    def test_nothing_published_but_the_log(self):
        # if an artifact or a job summary is ever added, it must keep to the flag as the log does
        self.assertNotIn("upload-artifact", WORKFLOW)
        for name, text in (("batch-pr.yml", WORKFLOW), ("site_batch.sh", SITE_BATCH), ("site_lane.sh", SITE_LANE)):
            self.assertNotIn("GITHUB_STEP_SUMMARY", text, name)


class Lines(unittest.TestCase):
    def test_the_reader_reads_the_script(self):
        found = calls(SITE_BATCH)
        self.assertGreater(sum(1 for c in found if c[0] == "says"), 10)
        self.assertGreater(sum(1 for c in found if c[0] == "log"), 30)

    def test_plain_lines_name_no_submission(self):
        for cmd, a1, _ in calls(SITE_BATCH):
            if cmd == "says" or any(e.search(a1) for e in EXEMPT):
                continue
            self.assertEqual(leaks(a1), [], f"{cmd} {a1}: a line that may name a submission goes through says")

    def test_private_lines_name_no_submission(self):
        for cmd, a1, a2 in calls(SITE_BATCH):
            if cmd != "says":
                continue
            self.assertIsNotNone(a2, f"says {a1}: no line for the flag on (\"\" for none)")
            self.assertEqual(leaks(a2), [], f"says {a1} {a2}: the line printed with the flag on")

    def test_what_other_scripts_read_is_kept(self):
        found = calls(SITE_BATCH)
        # the lane and the loop read "claim c...: N files, M landed" (tools/site_lane.sh, tools/batch_pr.sh)
        self.assertIn(("log", '"claim $CLAIM: $N files, $landed landed"'), [(c, a) for c, a, _ in found])
        # the run's annotation quotes the halt on reused receipt numbers (tools/site_lane.sh, tools/batch_pr.sh)
        halts = [c for c in found if c[0] == "says" and "receipt numbers are reused" in c[1]]
        self.assertEqual(len(halts), 1)
        self.assertIn("receipt numbers are reused", halts[0][2])
        self.assertIn("receipt numbers are reused", SITE_LANE)


BASH = shutil.which("bash")


@unittest.skipUnless(BASH, "no bash")
class Helpers(unittest.TestCase):
    """says(), tally() and the flag, from the script's own text (between "# Private verdicts." and the site's part)."""

    @classmethod
    def setUpClass(cls):
        lines = SITE_BATCH.splitlines()
        start = next(i for i, l in enumerate(lines) if l.startswith("# Private verdicts."))
        end = next(i for i, l in enumerate(lines) if l.startswith("# --- the site"))
        cls.block = "\n".join(lines[start:end]) + "\n"

    def run_block(self, flag, detail=True, body=""):
        with tempfile.TemporaryDirectory() as d:
            script = Path(d, "t.sh")
            script.write_text('set -uo pipefail\nlog() { echo "T $*" >&2; }\n' + self.block + body, encoding="utf-8", newline="\n")
            env = {k: v for k, v in os.environ.items() if k not in ("SITE_VERDICTS_PRIVATE", "SITE_DETAIL_LOG")}
            if flag is not None:
                env["SITE_VERDICTS_PRIVATE"] = flag
            if detail:
                env["SITE_DETAIL_LOG"] = "detail.log"   # (relative: the bash below runs in d)
            p = subprocess.run([BASH, "t.sh"], cwd=d, env=env, capture_output=True, text=True, timeout=60)
            got = Path(d, "detail.log").read_text(encoding="utf-8") if Path(d, "detail.log").exists() else None
            return p, got

    def test_off_prints_the_line_as_before(self):
        for flag in (None, "", "0", "false", "no", "off", "2", "private"):
            p, detail = self.run_block(flag, body='says "full a/b.lean" "short"; says "only full" ""; echo "[$PRIVATE]"\n')
            self.assertEqual(p.stderr, "T full a/b.lean\nT only full\n", flag)
            self.assertEqual(p.stdout, "[0]\n", flag)
            self.assertIsNone(detail, f"{flag}: SITE_DETAIL_LOG written with the flag off")

    def test_on_prints_the_short_line_and_keeps_the_full_one_aside(self):
        for flag in ("1", "true", "TRUE", "True", "yes", "on", "ON"):
            p, detail = self.run_block(flag, body='says "full a/b.lean" "short"; says "only full" ""; echo "[$PRIVATE]"\n')
            self.assertEqual(p.stderr, "T short\n", flag)
            self.assertEqual(p.stdout, "[1]\n", flag)
            self.assertEqual(detail, "T full a/b.lean\nT only full\n", flag)
        p, detail = self.run_block("1", detail=False, body='says "full a/b.lean" "short"\n')
        self.assertEqual((p.stderr, detail), ("T short\n", None))

    def test_an_unwritable_detail_log_costs_nothing(self):
        p, _ = self.run_block("1", detail=False, body='SITE_DETAIL_LOG=x; DETAIL=no/such/dir/x; says "full" "short"; echo "rc $?"\n')
        self.assertEqual((p.stderr, p.stdout), ("T short\n", "rc 0\n"))

    def test_tally(self):
        p, _ = self.run_block(None, body='tally accepted rejected accepted fault; echo; tally; echo "[$?]"\n')
        self.assertEqual(p.stdout, "2 accepted, 1 fault, 1 rejected\n[0]\n")


if __name__ == "__main__":
    unittest.main()
