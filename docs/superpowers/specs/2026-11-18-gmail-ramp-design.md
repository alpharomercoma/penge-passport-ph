# The Gmail limit raises itself, and stops when Gmail refuses

Status: approved by the owner on 20 Nov 2026, with a faster pace than first written: 10% a day, not 5%
every two days ("we need an automatic limit setter daily"). Codex: five design passes on the first
version (REVISE: 12 findings, then 5, 2 and 1, all taken up below; then APPROVE), and one on the daily
pace (a day counts for a limit only if it ran at it: "in force since early on Y" below).

Owner's decision (18 Nov): make the ramp of `GMAIL_DAILY_LIMIT` automatic, and only that for now. Smoothing
the bursts and a per-person email limit come later, as their own changes.

Follows the Gmail limit of 10 Nov (`apps/server/src/gmail-limit.ts`, deploy/README.md "When Gmail
rate-limits the domain").

## Why

- Gmail takes only so many of our messages a day and refuses the rest (`421-4.7.28`). Since 10 Nov the
  checker stays under a fixed `GMAIL_DAILY_LIMIT`, and no 4.7.28 was seen on the days checked (10–12 and
  15–18 Nov).
- Subscribers went from 582 (8 Nov) to 952 (18 Nov), about 45 a day. The fixed limit now leaves alerts
  unsent: 995 dropped on 13 Nov, 584 on 17 Nov, up to 452 people waiting in one run.
- Google's guidelines (support.google.com/mail/answer/81126): a domain's allowance grows with a steady
  history; raise volume slowly; when mail is deferred, send less until it stops, then raise slowly again.
  Early in November Gmail's allowance for us grew about 5% a day (1,956 → 2,393, 5–8 Nov).
- Raising the limit is one line in `server.env` today, done by hand when someone remembers. The owner
  raised it 2,200 → 2,400 on 18 Nov and to 2,520 on 20 Nov. Gmail's real ceiling is unknown: it shows it
  only by refusing.
- 19 Nov was the first day to reach 2,400: the checker sent 2,348 alerts to Gmail, Gmail refused none,
  and 949 alerts were dropped unsent with 999 people subscribed. On a busy day about 3,300 are wanted.
  The owner wants the limit to follow, a step a day, for as long as Gmail refuses nothing.

## Goals

1. While Gmail refuses nothing and the limit is really being used, the limit rises by itself, one step a
   day.
2. When Gmail refuses, alerts to Gmail pause within about 15 minutes; if it keeps refusing they stop for
   the rest of its day, and the next days start lower.
3. Nothing changes until the owner turns it on, and the owner's own number always wins.

## Not in this change

- Smoothing the bursts (the 25% released when Gmail's day starts, the 10 PM Manila rush).
- A per-person limit on emails, or anything else that changes what subscribers were promised.
- A line about the limit in the owner's daily report. The log carries it for now.
- Any change to Postfix's settings, to the site-wide `MAIL_DAILY_LIMIT`, or to confirmations and other
  mail that is not an alert: those are sent as today.

## What must never happen

- A raise made blind: without a complete reading of the day before that shows Gmail took the mail and
  refused none of it.
- A failure of the new parts (script, file) stopping a check or holding back email that would go today.
  When in doubt the limit stays where it is. The one exception is stated under "Stored state": state that
  is lost starts again from the owner's number.
- A recipient's address leaving the mail log. The new script writes counts only.

## Design

Three parts: a small script that counts from the mail log what Gmail took and refused, a rule in the
checker that judges each Gmail day once it is over, and a brake for a day on which Gmail keeps refusing.

The checker decides once it holds its run lock, cooldown or not: a run that skips because another is
running decides nothing, so the run that sends is the one whose decision stands. The script counts every
message in the log as this service's: this Postfix sends for this domain only (checked on 20 Nov: every
queued message was from it, bar bounces to root).

### 1. The signal: what Gmail took and refused

The checker runs as `penge` and cannot read `/var/log/postfix/mail.log` (root only, it names recipients).
So root counts, and leaves only numbers where the checker can read them.

- `deploy/mail/gmail-refusals.sh`, installed as `/usr/local/bin/penge-gmail-refusals` by
  `deploy/mail/setup-mail.sh`, in the manner of `penge-mail-expire` (bash and python3, already installed).
- It reads `mail.log` and the rotated logs kept beside it (3 old days) and looks only at delivery lines
  whose recipient is at `gmail.com` or `googlemail.com` (the same two domains as `isGmail` in
  gmail-limit.ts; not the relay's name, which differs between Gmail's servers and is absent when a
  connection fails), and at the lines that say a queued message was removed. A refusal is a delivery
  line with `status=deferred` and `dsn=4.7.28` exactly.
- A Gmail day is the checker's: it starts at 02:10 UTC and is named by the UTC date it starts on
  (`gmailDay` in gmail-limit.ts). The script and the checker must agree; a test holds them together.
  Log lines carry no year: the script must place them correctly across a new year.
- For the current Gmail day and the one before, and only those, it counts:
  - `sent`: delivery lines with `status=sent`, by the time of the line. What Gmail took.
  - `refused`: distinct messages (queue IDs; long IDs are on, so none repeats) with a refusal line in
    that day. A message retried five times in a day counts once; one refused on both sides of 02:10
    counts in both days.
  - `lost`: distinct messages whose first refusal was in that day and which then left the queue
    undelivered: removed (the 28-minute sweep, or by hand) or expired at least 15 minutes before the
    reading, with no `status=sent` line anywhere after the first refusal, before the removal or after
    it. A delivery under way when the sweep removes a message can still finish (expire-mail.sh), and
    the 15 minutes are there to let it: Postfix waits at most 10 for Gmail's answer to a message it
    has finished sending (`smtp_data_done_timeout`, 600 s, checked on the server), and of 6,779 tries
    to Gmail on 15–18 Nov the longest took 17 seconds. It is counted for the day of the first refusal,
    whenever the end came. A message refused and then delivered is never lost; one still in the queue,
    or removed less than 15 minutes ago, is not lost yet.
  - `recent` (current day only): distinct messages with a refusal line in the 15 minutes before the reading.
- A day's `lost` is final only when everything first refused in it has left the queue and its 15
  minutes have passed: 45 minutes after the day ends (the sweep removes at 28).
- `covered`: whether the log is shown to have been alive through the day. Each run of the script first
  writes one marker line into the mail log by Postfix's own logging (`postlog`), so a log that has
  stopped taking lines (a full disk, a logging fault) shows as missing markers. A day is covered when
  its markers are never more than 15 minutes apart, from its start to its end (to the reading, for the
  current day). The day the script is installed is therefore not covered. Refusals count whether or
  not a day is covered; only a raise needs it.
- Each day is in the file only if the logs cover it without a hole: the rotated files are numbered
  from `.1` with none missing up to the oldest one needed, their lines run in order from one file to
  the next, and the oldest line read is from before the day began. Otherwise the day is left out.
- The reading must be of one consistent set of logs. The logs rotate by copy-and-truncate (about 00:55
  UTC): the script notes each file's identity and size before reading and again after, and if a rotated
  file appeared, changed or `mail.log` shrank meanwhile, it reads again once, and failing that writes
  nothing (the old file stays, and goes stale). The few lines copy-and-truncate can lose at the instant
  of rotation are accepted: "no refusal" means none in the log as read, with every file accounted for.
- It writes `/run/penge-mail/gmail-refusals.json`, replaced whole (write a temporary file, rename), mode
  0644 in a root-owned 0755 directory:
  `{"at": <unix seconds when the reading began>, "days": {"2026-11-17": {"sent": 2274, "refused": 0, "lost": 0, "covered": true}, "2026-11-18": {"sent": 804, "refused": 0, "lost": 0, "covered": true, "recent": 0}}}`.
  Counts only: no address, no queue ID, no line of the log.
- `penge-gmail-refusals.service` (oneshot, root, a start timeout like the sweep's) and
  `penge-gmail-refusals.timer`, every 5 minutes. `/run` is emptied by a reboot: until the first tick the
  file is missing, which the checker reads as "not known".
- The checker's unit needs no change: `ProtectSystem=strict` leaves `/run` readable.

The checker takes the file as known only if it parses, its `at` is not in the future and not more than
20 minutes old (`0 ≤ now − at ≤ 20 min`), and it holds the day asked about. A day that has ended is
known for judging only when `at` is 45 minutes or more after its end. Anything else is "not known".

### 2. Settings and stored state

- `GMAIL_DAILY_LIMIT` (as today): the limit. With the ramp on, it is where the ramp starts.
- `GMAIL_DAILY_LIMIT_MAX` (new): the most the ramp may reach. The ramp is on only when both are set.
  With `GMAIL_DAILY_LIMIT_MAX` unset the checker behaves exactly as it does today (no file read, no
  state, the limit is the setting). Set without `GMAIL_DAILY_LIMIT`, it does nothing and is logged as a
  warning. A ceiling below the limit never raises anything and is logged as a warning; neither fails a run.
- The example file suggests 4000. Google treats a sender as a bulk sender, for good, once it sends close
  to 5,000 messages in a day to personal Gmail accounts, counted across the whole primary domain
  (support.google.com/mail/answer/14229414), and about 100 confirmations a day go to Gmail on top of the
  alerts. 4,000 leaves room; going past it is the owner's decision, made by raising the ceiling. (The
  requirements for bulk senders are already met: deploy/README.md.)
- Stored state, one key in Valkey (`pp:mail:gmail:ramp`, JSON, no expiry):
  - the ramp's arithmetic: the setting it started from, the limit now, the moment it last changed,
    and the last Gmail day judged;
  - what Gmail did: the Gmail day the brake was pulled (if any), and the day before which the limit may
    not rise.
- The limit now is in force on whatever Gmail day it is: a new day needs no decision to begin, and
  alerts are never held for want of one.
- The owner's number wins: whenever `GMAIL_DAILY_LIMIT` differs from the setting the state started
  from, the arithmetic starts again from the new number on the next run, as changed at that moment
  and with yesterday taken as judged (so it is not raised today, nor tomorrow unless this is the first
  hour of Gmail's day). What Gmail did is kept: a brake pulled today
  stays pulled, and a hold runs out.
- Turning the ramp off (removing `GMAIL_DAILY_LIMIT_MAX`) deletes the state on the next run. Turning it
  on again starts fresh from `GMAIL_DAILY_LIMIT`, as changed at that moment. That is also how to start again
  from the same number: off for one run, then on (or delete the key by hand; the README says how).
- State that is missing or does not parse, with the ramp on: it starts from `GMAIL_DAILY_LIMIT`, as
  changed now, with yesterday taken as judged, and a warning. This is the first start, and also the
  exception to "the limit stays": if a lowered limit is lost, the owner's number comes back. A brake
  lost with it is pulled again within one run if Gmail is still refusing.
- Every write of the state is conditional on the state not having changed since this run read it; a run
  that loses does nothing more and uses what is stored. Nothing is judged twice or backwards: a day is
  judged only if it is later than the last day judged, and if the clock gives a Gmail day earlier than
  one stored, the limit stays and nothing is written. A state more than two days ahead of the clock
  is not a clock set back but damage, and would hold its limit for good: it starts again like one that
  cannot be read. A run that loses its write decides once more from what the other stored (its own
  counts, and the owner's number, may be newer); losing twice, it keeps the stored limit and the brake
  its own counts call for.

### 3. The rule: yesterday is judged once, when its numbers are final

On every check, with D the Gmail day now and Y the day before it: if Y is later than the last day
judged, and Y is known for judging (read 45 minutes or more after it ended, so from the 03:02 UTC check
on), Y is judged, once. Let L be the limit.

- **Lower.** Gmail kept refusing: `lost ≥ 10` on Y. The limit becomes 90% of L, rounded down (so 0
  stays 0, and lowering never raises), from this check on, and it may not rise on any of the 3 Gmail
  days after this one.
- **Raise.** All of these:
  - Gmail refused nothing on Y (`refused = 0`, `lost = 0`), and the brake was not pulled on Y;
  - the limit was used: alerts sent to Gmail on Y as the checker counts them (`pp:mail:gmail:<Y>`)
    reached 90% of L;
  - Gmail took them: `sent` on Y is at least 90% of that count (mail was not stuck or turned away
    for some other reason);
  - the log was alive all through Y: Y is `covered`;
  - the day before Y was the last day judged (no day went unjudged);
  - L has been in force since no later than an hour into Y (03:10 UTC on Y): a day is evidence for a
    limit only if it ran at it. A day run at the limit before could show 91% of the new one without
    ever using it. So after any change (the ramp's own at 03:02, a decision that came late, the
    owner's number, a fresh start) the limit is not raised that day, and the next day only if the
    change came in that first hour; one raise a day at most;
  - no hold is running.

  Then the limit becomes 110% of L, rounded up, never above the ceiling, from this check on.
- **Otherwise** it stays: a few refusals, a quiet day, the ceiling.

Y is then the last day judged, whatever the outcome.

If Y is not known, nothing is judged and the limit stays; later checks of D try again. The checks
before 03:02 UTC wait in silence (Y is not final yet); from an hour after Y ended each such check logs
a warning. If D ends with Y still unjudged, Y is never judged (the file no longer holds it). The next day
is judged on its own evidence and may lower, but cannot raise, because the day before it went unjudged.

The numbers (10%, once a day, in force within the day's first hour, 90% used, 90% taken, none refused,
10 lost, 10% down, 3 days' hold, 20 and 45 minutes) are constants beside the rule, not settings. From 2,520 the limit would be 2,772, then
3,050, 3,355, 3,691 and 4,000: the ceiling after five days that each reach their limit with nothing
refused. Quiet days do not count (18 Nov sent 1,736), so it will be slower. 10% a day is twice what
Gmail's allowance for us grew by early in November; what bounds the risk is that a raise needs a whole
day at the limit with not one refusal, and that the brakes below act the same day.

Within the day nothing else changes: the allowance opens a quarter at once and the rest evenly
(`gmailAllowance`), against the limit in force at that moment. A change made at 03:02 moves the rest of
that day's allowance with it.

A run that crosses 02:10 UTC: the brake a run works with is for the Gmail day the run began in. With
the ramp on, an alert whose moment of sending falls in a later Gmail day waits, uncharged, for the next
check. (Checks start at :02 and :12 and usually end within 5 minutes, so this touches a long run once
a day at most, and never lasts beyond that run.)

### 4. Two brakes, on every check

**Pause, for this check only.** If the signal is known for D and `recent ≥ 10` (ten messages refused in
the last 15 minutes), this check sends no alerts to Gmail: each waits, uncharged, exactly as one over
the limit waits today. Nothing is stored. The next check reads the signal afresh: if Gmail is taking
mail again, the messages still queued are delivered on their retries, the count falls, and alerts
resume. This is Google's advice for 4.7.28 (stop for at least 10 minutes).

**Stop, for the rest of Gmail's day.** If the signal is known for D and `lost ≥ 10` (ten messages
refused today that left the queue undelivered), alerts to Gmail stop until D ends. The day is written to
the state, so the stop holds if the file then goes missing, and through a change of the owner's number.
It ends with the Gmail day. Everyone not on Gmail is emailed as usual throughout.

Why two: a short limit on a burst defers messages that are delivered minutes later, and is no reason to
stop for a day; only a message Gmail refused until the sweep removed it shows the day's allowance is
gone. Each time Gmail refused us with 4.7.28 in November it then refused nearly everything until about
02:05 UTC. Why 10: there was no 4.7.28 at all in the 7 days checked.

How fast: the script runs every 5 minutes and checks every 10, so the pause begins within about 15
minutes of the tenth refusal. The stop follows when the first refused messages reach 28 minutes in the
queue and have been gone 15 minutes: about 45 to 60 minutes after Gmail starts refusing. Between the two, the pause may lift for a
check when few retries fell in its 15 minutes; what that check sends is bounded by the day's allowance.
Mail already handed to Postfix is not recalled.

The day after, the rule sees Y's `lost` and lowers the limit, as above.

### 5. What the log says

- `check finished` carries the limit in force (as `gmailLimit` today) and, with the ramp on, the ramp's
  facts: the setting, the ceiling, the signal's numbers for today and yesterday as read, whether the
  signal was known, whether the pause or the stop is on.
- One warning each when the limit is raised, lowered, the state starts again, or the stop is pulled,
  with the numbers; and one a run while paused, and while the signal is not known.

## Left to the builder

- Where the rule lives (a new module beside gmail-limit.ts is expected: a pure function from state,
  signal, yesterday's count, settings and the time to the new state, so every case is a table test).
- The exact shape of the stored state and of the log fields, and how the conditional write is done
  (the store's scripts already do such writes elsewhere).
- How the script keeps its reading to a few megabytes and under its timeout.

## Rollout

1. Install the script and timer on the server by hand, with the commands setup-mail.sh gained (do not
   rerun provisioning). Check the file appears and its counts match a `grep` of the log. Harmless alone.
2. Deploy the code. Without `GMAIL_DAILY_LIMIT_MAX` nothing changes.
3. The owner adds `GMAIL_DAILY_LIMIT_MAX=4000` to `/etc/penge/server.env` (a backup first). The checker
   reads it on its next run; no restart.
4. Watch the first decision at 03:02 UTC the next day (the first day is judged only from the day
   after the script was installed, when its markers cover a whole day).

Back out: remove the `GMAIL_DAILY_LIMIT_MAX` line. The limit is `GMAIL_DAILY_LIMIT` again from the next
run, and the stored state is deleted.

## Tests

- The rule, as a table: raise; no raise when the day was under 90% used, when Gmail took under 90% of
  what was counted, when the limit changed today, when it changed yesterday after the day's first hour
  (a decision that came late, the owner's number set in the evening), a raise on each of two days
  running, during a hold, at the ceiling, when the day
  before went unjudged, when one message was refused, when the stop was pulled on Y, when the signal is
  missing, stale, future-dated, read less than 45 minutes after Y ended, or without Y; when Y is not
  covered; lower at 10 lost
  and not at 9; lowering 0 and 50; a day judged once only; an unjudged day passed over, then a day that
  can lower but not raise, and the day after that can raise again; the owner's number resetting the arithmetic while a stop and a hold survive;
  off then on; missing and malformed state; a ceiling below the limit; the ceiling set without the
  limit; a clock that steps back a day (nothing written, even while Gmail refuses).
- The checker: paused, an alert to Gmail waits uncharged and one to another provider is sent, and the
  next check sends when the count has fallen; stopped, the same, and the stop outlives a missing file
  and ends with the Gmail day; a new Gmail day with no signal at all still sends under the unchanged
  limit; a run crossing 02:10; two runs judging the same day change the limit once, and a run whose
  state write loses changes nothing; the ramp off leaves every existing test as it is.
- The script, in a container against a made-up mail log (as the sweep was tested): refused counted by
  message, not by line, and in both days when refused on both sides of 02:10; lost needs a removal or
  expiry with no delivery between, and belongs to the day of the first refusal even when removed after
  02:10; deferred then sent is refused but not lost; refused, removed, then delivered 10 minutes later is not lost; removed
  less than 15 minutes ago is not lost yet; still queued is not lost; a day with a 20-minute hole in
  its markers (logging stopped, deliveries went on) is not covered, and the marker is written; recent counts only the
  last 15 minutes; sent counted; another of Gmail's servers and a failed connection; days split at
  02:10 UTC; a day the logs do not reach back to is left out; a hole in the rotated files leaves the
  day out; rotated logs read; a rotation during the reading; a year's turn; Workspace and other
  providers not counted; other deferral codes not counted; no address in the output; an unreadable log
  leaves the old file.
- The Gmail day's start and the two Gmail domains are the same in the script and in gmail-limit.ts.

## Documents

deploy/README.md ("When Gmail rate-limits the domain": how the ramp decides, how to turn it on and off
and start it again, how to read its log lines; the privacy table: the new file holds counts only) and
deploy/server.env.example (`# GMAIL_DAILY_LIMIT_MAX=4000`).
