#!/usr/bin/env bash
# Counts, from Postfix's mail log, what Gmail took and what it refused with
# 421 4.7.28 (its daily limit on us; deploy/README.md, "When Gmail rate-limits
# the domain"), for Gmail's current day and the one before, and leaves the
# counts where the checker can read them. setup-mail.sh installs it as
# penge-gmail-refusals and runs it every 5 minutes (penge-gmail-refusals.timer).
#
# The checker runs as penge and may not read the mail log, which names every
# recipient. This runs as root and writes counts only: no address, no queue ID,
# no line of the log. The checker's rule for raising its Gmail limit, and its
# two brakes, read the file (apps/server/src/gmail-ramp.ts).
#
#   sent     delivery lines to Gmail with status=sent in the day
#   refused  messages with a 4.7.28 deferral in the day (one a message, however
#            many tries)
#   lost     messages first refused in the day that then left the queue
#            undelivered (deleted by the 28-minute sweep, or expired) at least
#            15 minutes ago: a delivery under way when its message is deleted
#            can still finish, and Postfix waits at most 10 minutes for it
#   recent   messages refused in the last 15 minutes (the current day only)
#   covered  the log took lines all through the day: each run first writes a
#            marker line into it, and a covered day has them never more than
#            15 minutes apart
#
# Every message in the log is counted as ours: this Postfix sends for one domain
# only, and Gmail's limit is on that domain (checked on 20 November 2026: every
# queued message was from it, bar a few bounces to root). A second sender here
# would have to be told apart by its envelope address before this is trusted.
#
# A day the logs do not reach back to is left out. When the logs rotate while
# they are read, they are read once more; failing that nothing is written, the
# old file stays, and the checker takes a file older than 20 minutes as no news.
set -euo pipefail

export PENGE_MAIL_LOG=${PENGE_MAIL_LOG:-/var/log/postfix/mail.log}
export PENGE_GMAIL_REFUSALS_OUT=${PENGE_GMAIL_REFUSALS_OUT:-/run/penge-mail/gmail-refusals.json}
export PENGE_POSTLOG=${PENGE_POSTLOG:-postlog}

install -d -m 0755 "$(dirname "$PENGE_GMAIL_REFUSALS_OUT")"

exec python3 - <<'PY'
import calendar, json, os, re, signal, subprocess, sys, time

# A stuck run ends itself, so the next one can start (the unit's own time limit is a second guard).
signal.alarm(90)

LOG = os.environ["PENGE_MAIL_LOG"]
OUT = os.environ["PENGE_GMAIL_REFUSALS_OUT"]
NOW = int(os.environ.get("PENGE_NOW") or time.time())
# Gmail's day starts 02:10 UTC and Gmail is these two domains: the same as
# GMAIL_DAY_OFFSET_MS and isGmail in apps/server/src/gmail-limit.ts (a test compares them).
GMAIL_DAY_OFFSET_S = 7800
GMAIL_DOMAINS = ("gmail.com", "googlemail.com")
GMAIL = {d.encode() for d in GMAIL_DOMAINS}
DAY = 86400
WINDOW = 900  # recent refusals, a removal's settling time, and the widest gap between markers
MARKER = b"penge-gmail-refusals marker"
ORDER_SLACK = 5
MAX_ROTATED = 10

TS = re.compile(rb"^([A-Z][a-z]{2}) ([ 0-9][0-9]) ([0-9]{2}):([0-9]{2}):([0-9]{2}) ")
# Only Postfix's own fields are read, from the start of the line: what follows the status is the other
# server's reply, which can say anything (an address at Gmail, a marker, "removed").
# An address in angle brackets may hold commas and parentheses (a quoted local part); one holding ">"
# is not read, and the sign-up form takes neither.
HEAD = rb"^[^\]]*\]: ([0-9A-Za-z]+): "
DELIVERY = re.compile(HEAD + rb"to=<([^>]*)>, (?:[a-z_]+=(?:<[^>]*>|[^,()<>]*), )*dsn=([0-9.]+), status=([a-z]+)")
EXPIRED = re.compile(HEAD + rb"from=<[^>]*>, status=expired")
REMOVED = re.compile(HEAD + rb"removed\s*$")
MARKED = re.compile(rb"^[^\]]*\]: " + re.escape(MARKER) + rb"\s*$")
MONTHS = {m: i + 1 for i, m in enumerate((b"Jan", b"Feb", b"Mar", b"Apr", b"May", b"Jun", b"Jul", b"Aug", b"Sep", b"Oct", b"Nov", b"Dec"))}
YEAR = time.gmtime(NOW).tm_year
_days = {}


def stamp(line):
    """A line's time. Lines carry no year: it is this year unless that puts the line over a day ahead of now."""
    m = TS.match(line)
    if not m or m.group(1) not in MONTHS:
        return None
    key = line[:6]
    base = _days.get(key)
    if base is None:
        try:
            base = calendar.timegm((YEAR, MONTHS[m.group(1)], int(m.group(2)), 0, 0, 0))
            if base > NOW + DAY:
                base = calendar.timegm((YEAR - 1, MONTHS[m.group(1)], int(m.group(2)), 0, 0, 0))
        except ValueError:
            return None
        _days[key] = base
    return base + int(m.group(3)) * 3600 + int(m.group(4)) * 60 + int(m.group(5))


def first_stamp(path):
    with open(path, "rb") as f:
        for _ in range(500):
            line = f.readline()
            if not line:
                return None
            t = stamp(line)
            if t is not None:
                return t
    return None


def last_stamp(path):
    with open(path, "rb") as f:
        f.seek(0, os.SEEK_END)
        f.seek(max(0, f.tell() - 262144))
        for line in reversed(f.read().split(b"\n")):
            t = stamp(line)
            if t is not None:
                return t
    return None


def identity():
    """Which files exist and how much each holds, to tell whether they rotated while being read."""
    found = {}
    for path in [LOG] + [f"{LOG}.{n}" for n in range(1, MAX_ROTATED + 1)]:
        try:
            st = os.stat(path)
            found[path] = (st.st_ino, st.st_size)
        except FileNotFoundError:
            pass
    return found


def same(before, after):
    if before.keys() != after.keys():
        return False
    for path, (ino, size) in before.items():
        ino2, size2 = after[path]
        if ino2 != ino or (size2 < size if path == LOG else size2 != size):
            return False
    return True


def read(today):
    yesterday = today - DAY
    # mail.log, then as many rotated files as it takes to reach back before yesterday began.
    chain = [LOG]
    for n in range(1, MAX_ROTATED + 1):
        first = first_stamp(chain[-1])
        if first is not None and first < yesterday:
            break
        path = f"{LOG}.{n}"
        if not os.path.exists(path):
            break
        chain.append(path)
    chain.reverse()  # oldest first
    # Lines must run in order from one file to the next; an older file that does not fit is not trusted.
    start = 0
    for i in range(len(chain) - 1):
        last, first = last_stamp(chain[i]), first_stamp(chain[i + 1])
        if last is not None and first is not None and last > first + ORDER_SLACK:
            start = i + 1
    chain = chain[start:]
    reach = next((t for t in (first_stamp(p) for p in chain) if t is not None), None)

    sent = {yesterday: 0, today: 0}
    markers = []
    refused = {}  # queue ID -> [first refusal, days refused in, delivered after it, when it left the queue]
    recent = set()
    for path in chain:
        with open(path, "rb") as f:
            for line in f:
                t = stamp(line)
                if t is None:
                    continue
                if MARKER in line:
                    if MARKED.match(line):
                        markers.append(t)
                        continue
                if b"status=" in line:
                    q = EXPIRED.match(line)
                    if q:
                        r = refused.get(q.group(1))
                        if r and r[3] is None:
                            r[3] = t
                        continue
                    q = DELIVERY.match(line)
                    if not q or q.group(2).rpartition(b"@")[2].strip().lower() not in GMAIL:
                        continue
                    day = (t - GMAIL_DAY_OFFSET_S) // DAY * DAY + GMAIL_DAY_OFFSET_S
                    if q.group(4) == b"sent":
                        if day in sent:
                            sent[day] += 1
                        r = refused.get(q.group(1))
                        if r:
                            r[2] = True
                    elif q.group(4) == b"deferred" and q.group(3) == b"4.7.28":
                        r = refused.setdefault(q.group(1), [t, set(), False, None])
                        r[1].add(day)
                        if NOW - WINDOW <= t <= NOW:
                            recent.add(q.group(1))
                elif b"removed" in line:
                    q = REMOVED.match(line)
                    r = q and refused.get(q.group(1))
                    if r and r[3] is None:
                        r[3] = t

    days = {}
    for begin in (yesterday, today):
        if reach is None or reach >= begin:
            continue
        end = min(begin + DAY, NOW)
        points = [begin] + sorted(m for m in markers if begin <= m <= end) + [end]
        entry = {
            "sent": sent[begin],
            "refused": sum(1 for r in refused.values() if begin in r[1]),
            "lost": sum(
                1
                for r in refused.values()
                if begin <= r[0] < begin + DAY and not r[2] and r[3] is not None and r[3] <= NOW - WINDOW
            ),
            "covered": all(b - a <= WINDOW for a, b in zip(points, points[1:])),
        }
        if begin == today:
            entry["recent"] = len(recent)
        days[time.strftime("%Y-%m-%d", time.gmtime(begin))] = entry
    return days


def main():
    # Through Postfix's own logging, so the marker proves the log is being written.
    # A marker that cannot be written only leaves the day uncovered.
    try:
        subprocess.run(
            [os.environ["PENGE_POSTLOG"], "-t", "penge-gmail-refusals", "-p", "info", MARKER.decode()],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10,
        )
    except (OSError, subprocess.SubprocessError):
        pass
    today = (NOW - GMAIL_DAY_OFFSET_S) // DAY * DAY + GMAIL_DAY_OFFSET_S
    hook = os.environ.get("PENGE_TEST_BETWEEN_READS")  # tests only: a program that rotates the logs under the reading
    for attempt in (1, 2):
        before = identity()
        if LOG not in before:
            raise FileNotFoundError("the mail log")
        days = read(today)
        if hook:
            subprocess.run([hook, str(attempt)], check=True)
        if same(before, identity()):
            tmp = OUT + ".tmp"
            with open(tmp, "w") as f:
                json.dump({"at": NOW, "days": days}, f)
            os.chmod(tmp, 0o644)
            os.replace(tmp, OUT)
            return 0
    print("the mail logs rotated twice while they were read; nothing written", file=sys.stderr)
    return 1


try:
    sys.exit(main())
except Exception as err:  # counts only: never a line of the log in a message
    print(f"gmail refusals not counted: {type(err).__name__}", file=sys.stderr)
    sys.exit(1)
PY
