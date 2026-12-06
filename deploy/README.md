# Running the PengePassportPH website

One small Debian 13 server runs everything: the website, its API, the checker that scans
passport.gov.ph, and the mail server that sends the alerts. Scans are stored in Cloudflare R2 for
analysis; subscribers and live state are in Redis. Nothing here needs AWS, Google Cloud or Vercel.

```
                      ┌──────────────────────────── the server ─────────────────────────────┐
 visitor ──HTTPS──▶   │ Caddy ──▶ /            static React build   (/opt/penge/current/web) │
                      │       └─▶ /api/*       penge-api.service    (127.0.0.1:8787)         │
                      │                                                                      │
 passport.gov.ph ◀──  │ penge-check.timer, every 10 min ─▶ penge-check.service (one scan)    │
                      │                                                                      │
 inboxes ◀──SMTP───   │ Postfix (localhost only) ◀─ OpenDKIM signs every message             │
                      │                                                                      │
                      │ Valkey (Redis, 127.0.0.1 only): subscribers, status, outbox, caches  │
                      └──────────────────────────────────────────────────────────────────────┘
                              │ what changed in each scan, and a daily copy of the subscribers
                              ▼
                         Cloudflare R2 (pengepassportph)
```

| Piece | Where |
|---|---|
| Website build | `/opt/penge/current/web`, served by Caddy |
| API and checker bundles | `/opt/penge/current/server/{server,check}.mjs`, run by Node.js 24 as user `penge` |
| Releases | `/opt/penge/releases/<time>-<commit>`; `current` points at the live one; five are kept |
| Secrets | `/etc/penge/server.env` (root:penge, 0640); template in `server.env.example` |
| Rate-limiter state, R2 spool | `/var/lib/penge/limiter`, `/var/lib/penge/spool` |
| Units | `penge-api.service`, `penge-check.service`, `penge-check.timer`, `penge-valkey-compact.timer`, `caddy.service` |

## What the checker does, and when it refuses to email

Every 10 minutes (every 5 until 24 October 2026; a scan is ~45 requests at the library's 3-second pace and takes about 2.5 minutes),
`penge-check.service` asks every office for its calendar for one person, and looks up group sizes that
subscribers asked for. Then, only if the scan passes its checks,
it compares each office with its last good look and emails whoever was waiting for a date that just
opened. After that, the same run checks the 12 most overdue of the ~130 posts abroad (below). Last, once
every alert is out, it stores in R2 what changed since the last scan ([Data in R2](#data-in-r2)). The
guardrails:

1. One run at a time, enforced in Redis, so a laptop pointed at the same Redis cannot race the server.
2. **An unhealthy scan sends nothing from that stream and changes no baseline**: the office list failed or was empty,
   more than 20% of offices failed, no office published any date, or the office list came back more
   than a fifth shorter than the last good one (which then stays).
3. An office that failed, or suddenly publishes no dates, keeps its baseline, so a glitch can never make
   every date look new on the next run. An office the site answers with an error is tried once more at
   the end of the scan (3 at most); if it fails again, the website shows what was last known about it,
   and when.
4. The first look at anything is a baseline, never an alert.
5. A date is announced at most once every 3 hours, however often it flickers (held slots are released
   after 30 minutes).
6. Pace ([why, and what the reviews found](../docs/alert-timing.md)): at most one alert an hour per
   person, or one per check (every 10 minutes) if they chose "as soon as a check finds dates". What
   comes in between waits (`pp:held:*`, signed like the outbox) and joins
   their next email. The gap, the 3-hour life of a waiting date and the 3-hour announcement window are
   measured on the kernel's uptime clock (`apps/server/src/clock.ts`), so a wall-clock step (NTP, a
   restored snapshot) can neither shorten nor stretch them. Across a reboot, or a move of the data to
   another machine (and back), nothing can tell how long it has been, so what a moment from another
   boot was timing starts again: the first run of each boot restarts every person's gap there and then
   (`pp:boot-seen:*` marks it), and anything else restarts when next seen. A reboot or a move can delay
   someone's next email by one pace at most, and never brings it forward. Last-alert times have no Redis
   expiry (Redis expires by the wall clock; they go on unsubscribing). Limits that remain: a server
   that keeps rebooting within the hour keeps restarting hourly gaps, and a clock jump of more than a
   week can let Redis drop a held alert or an announcement mark early (never send one early). Records
   written before this (29 September 2026) kept wall-clock expiries of 2 to 4 hours until the first
   run after the upgrade rewrote them; old announcement marks ran out their 3 hours. Caps, as a safety net: `ALERTS_PER_SUBSCRIBER_PER_DAY` (288) a person per Manila day;
   `MAIL_DAILY_LIMIT` emails a day in total (12 a subscriber up to 10,000; see [Raising the email
   limit](#raising-the-email-limit)).
7. Only dates verified open in the current trusted run are sent, with successful lookups for the office
   and the requested applicant count. Failed or skipped checks leave alerts waiting without spending
   an email allowance. One that closed while it waited keeps waiting, in case
   it opens again. Alerts older than 3 hours are dropped.
8. Three mail failures in a row stop delivery; the rest waits for the next run. An email the mail
   server refused is tried again later and not charged to anyone's daily count; one that failed
   part-way through may already have gone out, so it stays charged and is never sent twice.
9. A Redis flag pauses all delivery at once (below).
10. **The checker rests when the site struggles.** If, after the retries, 3 or more offices still
    answer with errors, or the rate limiter had to pause, the next scans wait 10 minutes: the next run
    is skipped, so the site is asked every 20 minutes instead of every 10. A run still going when the next is due is
    skipped by systemd, so a slow site also slows the scans.

Exit code 3 means the scan failed its checks and nothing was emailed; `systemctl --failed` shows it.

The API asks passport.gov.ph too, but only when someone opens an office or taps a day: fresh dates, dates
for a group, and the hours of a day. Each answer is shared with everyone for 3 minutes.

**Posts abroad** (`apps/server/src/abroad.ts`): the embassies, consulates and outreach missions that
book on passport.gov.ph too, 133 in 67 countries in September 2026. They are not all asked on every
run. Each run, after the scan at home and its emails, checks the 12 most overdue on their own
rate limiter: a post that publishes dates, or that someone follows, about once an hour; one that
publishes none, every 6 hours. The list of posts is read again once a week, a few countries per run
(all 30 of a run's requests the first time, so a new server lists them within about half an hour, checking none
meanwhile). The posts, and their group lookups, stop once the run is 9 minutes old. That leaves the two dozen
their time even after the slowest scan at home (unless its emails took long too, or the weekly reading of the
list takes its steps first), and the R2 records their time before the next run; posts left over go first in
the next.
Alerts follow the same rules as at home; a run where most of its posts failed sends nothing from them,
and each post that failed keeps what was known. What changed at them goes to R2 under `scans-abroad/`
([Data in R2](#data-in-r2)).

**Three budgets that never compete** (`apps/server/src/budget.ts`, checked by `test/budget.test.ts`):

| | Rate limiter state | Most in any rolling hour | What fills it |
|---|---|---|---|
| Scans | `/var/lib/penge/limiter/scans` | 720 | 6 scans × (43 offices, a session, the office list, 3 retries, 10 group checks) = 348 at most (696 at 12 an hour, until 24 October) |
| Posts abroad | `/var/lib/penge/limiter/abroad` | 300 | 6 runs × (a session, 30 shared by 24 posts and 6 steps of reading the list, 4 group checks) = 210 at most, usually about 150; a sweep by hand (about 135) waits for room |
| Visitors' lookups | `/var/lib/penge/limiter/lookups` | 1000 | Fresh dates, group dates, hours of a day, and the API's own sessions |

All are enforced by the library over an exact rolling hour, each request at least 3 seconds after
the last one on the same limiter. A busy hour of visitors cannot delay a scan. Past the lookups'
budget, the page shows the last answer with its age, or says to try again in a few minutes.
[docs/legal](../docs/legal/README.md) explains how these numbers were chosen and what the law and
the DFA say.

## When things update

All times are Manila time; the server's clock is UTC.

| What | When | Notes |
|---|---|---|
| Every office's dates, for one person | A scan starts every 10 minutes, at :02, :12, :22 and so on, and usually finishes in 2–3 minutes (median 2.5, slowest 3.7 in the first 52 scans; capped at 10) | Failed offices are tried once more (3 at most); after that, the website shows what was last known and when. The checker skips a run after a scan the site struggled with |
| Group dates for subscribers | During each healthy scan, at offices with room for one person, at most 10 | |
| A post abroad's dates, for one person | About hourly; every 6 hours while it publishes none and nobody follows it | Up to 24 posts each run, after the scan at home and its emails (fewer after a slow scan; the most overdue go first, so later runs catch up); alerts in the same run. The list of posts is read again weekly |
| An open page | Reads the latest scan every 60 s; the ages it shows count up every 30 s, even while the server cannot be reached | |
| The site's copy on a phone (installed from the browser, or the [Android app](../docs/android.md)) | Each page load asks the server first, so a deploy shows on the next visit | The service worker (`apps/web/src/sw.js`) keeps the last deploy's page, code and icons to open offline; appointment data is never kept |
| An office's dates for one person | When a visitor opens the office | From the office's scan while it is under 9 minutes old (the scans keep it so); only older than that is the DFA asked, so the hours a visitor taps next never wait behind it |
| Group dates, hours of a day | When a visitor changes the group size or taps a day | Asked of the DFA, in one request: while a person has the site open, a DFA session is kept ready (at most one request every 7 minutes or so, none while nobody visits); shared for 3 minutes; an older answer (up to an hour) with its age when the DFA cannot be asked. An office page does not ask again by itself; the list behind it keeps reading the scans |
| Email alerts | In the run that found the date, or the first run after the person's pace allows | At most one an hour per person, or one per check if they chose it; 288 a person a day at most, and 12 a subscriber up to 10,000 in total (`ALERTS_PER_SUBSCRIBER_PER_DAY`, `MAIL_DAILY_LIMIT_PER_SUBSCRIBER`, `MAIL_DAILY_LIMIT`); a date at most once in 3 hours |
| Debian and Caddy security updates | Daily | Restart at 04:30 only when an update needs it |
| Node.js security releases | Weekly, Tuesday 04:10–04:40 | Signature-checked; runs at the next boot if the server was off |
| HTTPS certificate | Caddy renews it before it expires | |
| Scans to R2 | Every scan that saw a change, as a record of only what changed; a scan that saw nothing new stores nothing ([Data in R2](#data-in-r2)) | If R2 cannot be reached, records wait on disk (up to 5,000) and are sent later; the posts abroad's too, under `scans-abroad/` |
| Subscriber backup to R2 | Once a day, on the first scan after midnight | |
| Daily numbers to R2 and by email | Once a day, on the first scan after 07:00 (Manila), for the day before | `stats/v1/`; emailed to `STATS_EMAIL` when set ([Daily numbers](#daily-numbers)) |
| Valkey to disk | Continuously | Append-only file, flushed every second. Rewritten hourly (`penge-valkey-compact.timer`), which drops deleted and expired data from it: Valkey by itself would wait until the file passed 64 MB |
| Logs | Rotated daily | Journal kept 14 days; the mail log and root's mailbox keep 3 old days plus today |
| Canary | Every 6 hours, and on pushes that change either package | A few read-only requests through both packages, and a walk of the booking pages; opens an issue when the site changes |
| Fuzzing | Mondays | |
| Deploy | After CI passes on a push to `main` | Needs the `production` environment's secrets (below) |

## First-time setup

On your machine, with the secrets in `.secrets/server.env` (never committed). A minimal Debian image may
lack rsync: `ssh root@SERVER apt-get install -y rsync` first.

```sh
ssh-keygen -t ed25519 -N '' -C 'penge-deploy' -f .secrets/deploy_key   # the CI deploy key
rsync -a deploy/ root@SERVER:/root/penge-deploy/
ssh root@SERVER "DEPLOY_PUBKEY='$(cat .secrets/deploy_key.pub)' bash /root/penge-deploy/provision.sh"
scp .secrets/server.env root@SERVER:/etc/penge/server.env               # provision created /etc/penge
ssh root@SERVER 'chown root:penge /etc/penge/server.env && chmod 0640 /etc/penge/server.env'
ssh root@SERVER 'bash /root/penge-deploy/setup-valkey.sh'               # points REDIS_URL at the local Valkey
deploy/release.sh penge-deploy@SERVER                                     # first release
```

`provision.sh` is safe to run again after any change in `deploy/`; the site's address comes from
`deploy/site.conf`. It sets up SSH (keys only) and the firewall (22 rate-limited, 80, 443), automatic
security updates for Debian and Caddy with a nightly reboot window when a kernel update needs one,
Node.js from nodejs.org **with its release signature checked** against the Node.js release keys pinned in
`deploy/keys/` (and `penge-node-update.timer` to take new v24 releases weekly), Caddy with its signing key
pinned and only the capability to bind ports 80 and 443, the `penge` and `penge-deploy` users, the units,
and the Caddy config. Logs are kept 14 days.

**The deploy key can do two things**: upload a release into `/opt/penge/releases` (a gzipped tar that
`penge-receive` unpacks, refusing links, special files and anything over 100 MB) and activate one. It has no shell; `/usr/local/bin/penge-deploy-gate` is forced for it. It is still
production-code authority: whoever holds it can ship code that runs as `penge` and reads its secrets, so
keep it only in GitHub's `production` environment.

**Redis** is Valkey, Debian's open-source Redis, on the server itself (`setup-valkey.sh`, run by
`provision.sh`): it listens on 127.0.0.1 only, has a password as well, keeps an append-only file, and
never evicts. The server refuses a Redis elsewhere unless it is `rediss://` (TLS). Addresses in it are
encrypted and queued alerts are signed; the checker copies the subscribers to R2 every day.

## Reaching passport.gov.ph

Since 16 October 2026 the site sits behind Cloudflare's bot check, and `passport.gov.ph` only redirects to
`www.passport.gov.ph` (the library's default now). Cloudflare challenges every request from this server's
address, and Node's own `fetch` from any address. What gets through (measured 21 October) is
[impit](https://github.com/apify/impit), a client that looks like Firefox on the wire, through a residential
proxy. The checker and the API both use it when `server.env` says so (`apps/server/src/upstream.ts`):

```sh
UPSTREAM_BROWSER=firefox158   # impit's profiles: one, or several (see below)
UPSTREAM_PROXY_URL=http://<user>:<password>@<proxy-host>:<port>   # needs UPSTREAM_BROWSER
```

Unset, both use Node's `fetch`, as before. The proxy URL carries its credentials: no log line, error, stored
scan or email repeats it (each process logs `"upstream","via":"impit <profile> through <proxy-host>"` at start).

**A new exit for each run** (since 24 October; `docs/superpowers/specs/2026-10-24-proxy-rotation-design.md`).
Webshare's rotating residential pool picks the exit by the user name: `<account>-<number>` keeps one home
connection while it lasts, `<account>-rotate` a new one per request. Write `{session}` where the number goes:

```sh
UPSTREAM_PROXY_URL=http://<account>-{session}:<password>@p.webshare.io:80
UPSTREAM_PROXY_ROTATIONS=3                       # optional: moves per request, and per 5 minutes (0-10, default 3)
```

Each checker run then keeps the exit and profile the runs before it used, for up to an hour from when they
were chosen, unless refused meanwhile (`/var/lib/penge/limiter/upstream-exit.json`; the journal says
`"upstream: this run"` with `kept` true or false); its scan and posts abroad share them. What is kept is what
got through: the file is written when a request first gets an answer, with an exit and profile, that is not
Cloudflare's challenge (the site's own errors count: they came through), and removed when that pair is
refused, fails or is left; a pair refused once is not written again by that run. So a run does not start on
a pair the run before saw refused, or on one never tried (until 12 November 2026 every pick was written at
once, and during the wave of the 11th each run began on the last refused pair and spent one of its three
moves on it). The API keeps its own
until refused. Until 24 October 13:30 PHT every run took a new exit and a random profile, and Cloudflare
refused each profile in turn within the hour. When an exit is refused (Cloudflare's challenge, or the exit cannot open a tunnel), the
request moves to a new exit and goes again, up to that many times, and no process moves more than that many
times in any 5 minutes; it only goes again when the site never saw it. Cloudflare sometimes challenges every
exit for a while (24 October, from ~02:00Z: 24 of 24); then a run fails after a few exits, as without rotation. After a timeout or a dropped connection the request fails as
before (the site may have seen it) and the next one leaves that exit; so does an answer cut off mid-body. While
moving is on, the wrapper also keeps every request at least 3 s after the one before, resends included. Each move logs a warning,
`"upstream: new exit"` with the reason. On 24 October, 12 of 15 random exits passed and 3 were challenged on
their first request. A session survives a move: its cookies and token work from any exit.
The release ships impit and its linux-x64-gnu binary in `server/node_modules/` (`release.sh`).

- **When it stops working**, runs fail as when the site is down (breaker, the site's notice). The cause is in
  the journal: `was stopped by Cloudflare's bot check (HTTP 403)` means the profile or the proxy's address is
  refused now (with `{session}`: that every exit it tried was; try another profile); `failed: Proxy
  authentication required.` means the credentials; `status code 402. (the proxy's allowance is used up)` means
  the plan's data is spent (Webshare: `X-Webshare-Reason: bandwidthlimit`; 23 October, shared with another
  scraper): top it up, nothing to change here; `failed: …` otherwise, the proxy or the site unreachable. To ask
  the proxy itself: `curl -i --proxy "$UPSTREAM_PROXY_URL" http://ipv4.webshare.io/` (with `{session}` replaced
  by a number) shows its own status and the exit's address. `returned HTTP 500` is DFA's own server: the client
  asks once more on a new session first (since 24 October), so `HTTP 500 (with a new session too)` means a fresh
  session failed as well.
- **When every exit is challenged**, it has so far been the profile. On 24 October `firefox144` (passing
  since the 21st) was challenged on every exit production tried from ~02:00Z; on one exit `firefox133`,
  `firefox128`, `chrome142` and `chrome151` passed, and production ran `firefox133` from 03:02Z. By 04:32Z
  `firefox133` was challenged on every exit tried, while on one exit `firefox144`, `firefox128` and four Chrome
  profiles passed. Why is not known. So `UPSTREAM_BROWSER` takes several profiles, comma-separated: each run
  (and the API at start) takes one at random, and a request Cloudflare challenges moves to the next profile as
  well as a new exit (a refused tunnel, a timeout or a dropped answer changes the exit only). Each move logs
  `"upstream: new exit"` with the profile now in use: the one moved **to**, so the profile that was challenged
  is the one before it in the list. To check which profiles pass, test from one exit (the command below,
  holding `SESSION`), each profile on the requests a run makes, and list only those that pass all of them.
  On 11 November 2026, from about 12:00Z, half the runs failed: `firefox144` (which had ended 299 of the 337
  healthy runs since the 9th) and the Chrome profiles were challenged on the session page, on every exit
  tried, while `firefox128` passed that page but was challenged on its POSTs, as it had been since at least
  the 9th (27 POST challenges and one healthy run ending on it in those days). Of impit's profiles only
  `firefox158`, new in impit 0.14.8, passed both the office list and the session page (5 of 5 exits outside
  Manila), and the offices' dates as well on the 4 exits where those were asked. Production moved to impit
  0.14.9 and `UPSTREAM_BROWSER=firefox158` on 11 November. Two lessons: a test of the session page alone says nothing
  about the POSTs (listing `firefox128` alone, which passed that page, failed four runs out of four), and when
  the current profiles stop passing, look for a newer one in a newer impit. Exits that reached Cloudflare
  through its Manila site (`cf-ray` ending `-MNL`) were challenged whatever the profile (3 of 3 that day);
  the request then moves to another exit as usual.
- **Changing either setting**: the checker reads them at every run; the API only at start, so
  `systemctl restart penge-api.service` after any change. To back out, remove all three (`UPSTREAM_BROWSER`,
  `UPSTREAM_PROXY_URL`, `UPSTREAM_PROXY_ROTATIONS`) and restart the API. To go back to one fixed exit, put a number
  in place of `{session}` and remove `UPSTREAM_PROXY_ROTATIONS`: it is refused without `{session}`.
- **Trying a profile or a proxy before switching**, without touching the running service:

  ```sh
  sudo -u penge sh -c 'set -a; . /etc/penge/server.env
    # To try another profile, proxy or exit, set it here, after server.env (one line, e.g.):
    # UPSTREAM_BROWSER=firefox158,firefox144; SESSION=123456
    cd /opt/penge/current/server &&
    node --input-type=module -e "const { Impit } = await import(\"impit\");
      const session = process.env.SESSION || String(1 + Math.floor(Math.random() * 999999));
      const proxyUrl = process.env.UPSTREAM_PROXY_URL.replace(\"{session}\", session);
      const say = (r) => r.status + \" \" + (r.headers.get(\"cf-mitigated\") ?? \"ok\");
      const wait = () => new Promise((ok) => setTimeout(ok, 3000));
      for (const browser of process.env.UPSTREAM_BROWSER.split(\",\").map((b) => b.trim())) {
        const impit = new Impit({ browser, proxyUrl, followRedirects: false, timeout: 20000 });
        const post = await impit.fetch(\"https://www.passport.gov.ph/sites\", { method: \"POST\",
          headers: { Accept: \"application/json, text/html;q=0.9, */*;q=0.1\", \"X-Requested-With\": \"XMLHttpRequest\",
            \"Content-Type\": \"application/x-www-form-urlencoded; charset=UTF-8\" },
          body: new URLSearchParams({ regionId: \"1\", countryId: \"1\" }) });
        await post.text(); await wait();
        const page = await impit.fetch(\"https://www.passport.gov.ph/appointment\", { headers: { Accept: \"text/html\" } });
        await page.text(); await wait();
        console.log(browser, \"| POST /sites\", say(post), \"| GET /appointment\", say(page), \"|\", page.headers.get(\"cf-ray\"));
      }"'
  ```

  It asks twice per listed profile, 3 s apart, all from one exit: the office list (a POST, as every office's
  dates are) and the session page. `200 ok` on both is good; `403 challenge` on either is refused (by that
  exit; without `SESSION`, a random one), and a profile refused on either cannot complete a run. Passing both
  is a screen, not proof: the offices' dates are POSTs with the page's token and cookies, which this does not
  send, so judge a profile by whole runs in the journal. An exit where every profile is refused says nothing
  about the profiles: try another. Set variables on the commented line
  inside the quotes: before them, `server.env` would overwrite them.
  Keep the `Accept` headers, as the library sends them: with impit's own Firefox headers alone the session page
  is challenged (21 October), so a test without them says nothing about the service. (The library's own
  `User-Agent` made no difference in 6 paired tests on 11 November.) To try a profile from a newer impit than
  the release ships, unpack `impit` and `impit-linux-x64-gnu` of that version from the npm registry into a
  temporary directory and import it from there.
- **Traffic** (measured on the wire, 24 October): a run is ~81 KB for the Philippine offices (the session page is
  ~35 KB of it) and ~44 KB for its posts abroad, so ~0.6 GB a month at one run every 10 minutes (~1.2 GB at
  every 5), with visitors' lookups (~0.6 KB each). A move costs a new TLS handshake (~5 KB). Keep the plan above
  1 GB a month, and
  apart from any other use of the same account.
- **Memory**: impit adds ~20 MB to each process; the units' limits were raised for it (`penge-api` 130M/180M,
  `penge-check` 160M/220M).

## Moving to another server

**Check first that the new server can reach passport.gov.ph** (through the proxy since October 2026: the command
under "Reaching passport.gov.ph" must print `200 not challenged`, and keep doing so for a while). Before that,
`curl -4 -m 15 -sS -o /dev/null -w '%{http_code}\n' https://passport.gov.ph/` had to print a status. The site's
server lets some networks in and silently drops others, sometimes only part of the time, so a looking
glass cannot tell (it only pings and traces, which the site ignores from everyone). On 27 September 2026:

- WebHorizon Singapore (160.191.77.75) never got an answer; that move was rolled back after one scan.
- Huawei Cloud FlexusL Manila (213.250.173.234, 2 vCPU, 1 GiB) answers in about 50 ms, and the service
  moved there from RackNerd (107.172.159.170). RackNerd forwards stale visitors there until it is retired.

Huawei's Debian image needed more than the usual steps:
- It ships Debian 11 with `base-files` held: upgrade in place to 12 and then 13 (`apt-mark unhold
  base-files`), from Debian's own mirror. Huawei's cloud-init no longer runs after that (it was not
  installed as a package), and nothing needs it: `touch /etc/cloud/cloud-init.disabled`.
- Its internal DNS server (100.125.1.250) does not answer: public resolvers go in
  `/etc/resolvconf/resolv.conf.d/head`, plus `supersede domain-name-servers` in `dhclient.conf`.
- The security group lets nothing in: allow TCP 22, 80, 443 and UDP 443.
- The clock had no time source: the image's `chrony.conf` names only `ntp.myhuaweicloud.com`, which
  does not resolve from the server, and never reads `/etc/chrony/sources.d`. It had drifted 2.4 s
  in two days. `provision.sh` adds public sources (Cloudflare and `asia.pool.ntp.org`) and the
  `sourcedir` line; `timedatectl show -p NTPSynchronized` should say `yes`.
- The server only sees its private address (1:1 NAT), so the mail scripts need
  `PUBLIC_IP=213.250.173.234` once; `setup-mail.sh` remembers it.
- The clock starts on Asia/Shanghai: `timedatectl set-timezone UTC`. Set a hostname in `/etc/hosts`,
  or sudo complains.

The procedure, with scans and email paused for about five minutes:

1. On the new server: timezone UTC, `apt-get full-upgrade`, reboot. Add a second A record for `penge`
   pointing at it and ask the provider for its reverse DNS; add its IP to `penge`'s SPF record.
2. Copy Caddy's certificates (`/var/lib/caddy/.local/share/caddy/{acme,certificates}`, owned by a `caddy`
   user created first), so Caddy never asks for a certificate the old server still answers for.
3. `provision.sh` as in first-time setup, then **`systemctl disable --now penge-check.timer`** at once:
   two servers scanning double the load on passport.gov.ph, and a reboot would start it.
4. Copy `/etc/penge/server.env` as is, then run `setup-valkey.sh` (it repoints `REDIS_URL`). Copy the DKIM
   key (`/etc/opendkim/keys/<domain>/penge.{private,txt}`) before `setup-mail.sh`, which then keeps it.
   `check-mail-dns.sh` passes; send yourself a test.
5. `deploy/release.sh` to the new server.
6. On the old server, `systemctl disable --now` the timer (after the running scan: a running oneshot is
   `activating`, not `active`), `penge-api` and `valkey-server`. Copy `/var/lib/valkey/{appendonlydir,dump.rdb}`
   and `/var/lib/penge/limiter` across (the limiter file carries the rolling hour over), start Valkey and
   the API, compare `DBSIZE`, and enable the timer on the new server. Watch its first scan.
7. Point the old Caddy at the new server (`reverse_proxy https://NEW_IP` with `header_up Host {host}` and
   `tls_server_name`), so visitors with stale DNS still reach it. Then move the apex A record, drop the old
   IP from `penge`'s A and SPF records, and update `DEPLOY_HOST` and `DEPLOY_KNOWN_HOSTS`.

Rolling back is the same steps the other way. Afterwards, wipe the data left on the server you leave:
a copy there would survive an unsubscribe.

## Deploying

Pushing to `main` deploys once CI passes (`.github/workflows/deploy.yml`). It needs three repository
secrets, under Settings → Secrets and variables → Actions:

| Secret | Value |
|---|---|
| `DEPLOY_HOST` | `213.250.173.234` |
| `DEPLOY_SSH_KEY` | the contents of `.secrets/deploy_key` |
| `DEPLOY_KNOWN_HOSTS` | the contents of `.secrets/deploy_known_hosts` (the server's pinned host key) |

Put them in a GitHub **environment** named `production` (Settings → Environments), limited to the `main`
branch. The workflow builds in one job with no secrets, then a second job downloads the built files and
ships them, so `npm ci` never runs next to the key. By hand, with an `~/.ssh/config` entry for the deploy user:

```sh
npm ci && deploy/release.sh penge-deploy@213.250.173.234
```

Each release is uploaded as `releases/<id>.partial` (a tar stream over SSH, so it works the same from macOS
and Linux), then `penge-activate` (one at a time, under a lock)
publishes it, switches `current` to it, restarts the API and waits for `/api/ready` (which also proves Redis
answers). If the API does not become ready, it switches back and the deploy fails.
The checker picks up the new release on its next run.

## Turning on email

The server sends its own mail, with no paid sending service; receiving providers can still rate-limit it
(see [When Gmail rate-limits the domain](#when-gmail-rate-limits-the-domain)). Mail stays in dry-run
(every message is built, none is sent) until all of this is done.

**Mail for this deployment comes from `alerts@penge.alphaexperiments.com`**, a subdomain that is also the
server's mail host name (HELO and reverse DNS). The apex `alphaexperiments.com` stays free for other mail,
and the alerts build a sending reputation of their own (Gmail rates the subdomain separately, though it can
also look at the organisational domain). DNS is on Vercel. The website is at
<https://alphaexperiments.com/pengepassportph/> (`/p3h` and `penge.alphaexperiments.com` redirect there;
both set in `deploy/site.conf`).

Until 27 September 2026 all of this was on `alphaexperimental.org` (mail from
`alerts@penge.alphaexperimental.org`). That domain no longer serves the site or sends its mail: its
records for the site and the `penge` subdomain were deleted, so links in emails sent before the move no
longer work. Two records stay, so nobody else can send as the old address: `penge` has
`v=spf1 -all`, and `_dmarc.penge` has `p=reject`.

| Step | State |
|---|---|
| 1. Postfix + OpenDKIM on the server: `MAILHOST=penge.alphaexperiments.com bash /root/penge-deploy/mail/setup-mail.sh penge.alphaexperiments.com` | done |
| 2. DNS records it printed (A, SPF, DKIM `penge._domainkey.penge`, DMARC `_dmarc.penge`), added with `vercel dns add` | done |
| 3. Website at `alphaexperiments.com/pengepassportph` (`deploy/site.conf`; `PUBLIC_BASE_URL` follows it) | done |
| 4. `MAIL_FROM=alerts@penge.alphaexperiments.com` in `/etc/penge/server.env` | done |
| 5. Reverse DNS of the server's IPv4 address: `penge.alphaexperiments.com`. On Huawei Cloud: Domain Name Service console → PTR Records → Create (the FlexusL "Domain" page is a forward binding, not this). IPv6 needs none: Postfix sends over IPv4 only | done |
| 6. `bash /root/penge-deploy/mail/check-mail-dns.sh`: every line `ok` | done |
| 7. Test messages to your own inbox; "Show original" in Gmail should say SPF, DKIM and DMARC: PASS, and land in the inbox | done: after reverse DNS, a real alert landed in the inbox at Gmail (SPF, DKIM, DMARC pass) and Proton; the one test before reverse DNS went to spam. Again from the WebHorizon server on 27 September: inbox at both |
| 8. `MAIL_MODE=live` in `server.env`, then `systemctl restart penge-api`; the website's form switches on by itself | done (27 September 2026) |

A new domain on a new IP starts with no reputation, so the first messages often go to spam whatever the
records say. Mark them "Not spam", and send little at first: `MAIL_DAILY_LIMIT` keeps volume low
while reputation builds. It was 300 until 4 October 2026, when the site hit it at 22:00 Manila on 3 October
with 34 subscribers, then 2,500 until 31 October; it now grows with the subscribers (see [Raising the limit](#raising-the-email-limit)). Google Postmaster Tools (postmaster.google.com, verify the subdomain with a TXT
record) shows how Gmail rates the domain once there is some volume.

The test message, from the server:

```sh
printf 'Subject: PengePassportPH test\n\nHello from the server.\n' | sendmail -f alerts@penge.alphaexperiments.com you@example.com
```

For another domain, the same steps apply: `setup-mail.sh <domain>` (with `MAILHOST=` when the mail
host is not `mail.<domain>`) prints the records; `setup-mail.sh` remembers the domain and mail host in
`/etc/penge/mail.conf`, so `check-mail-dns.sh` needs no arguments.

Postfix listens on 127.0.0.1 only, accepts only `alerts@<domain>` as a sender (and the `sendmail` command
only from root), caps itself at 150 messages a minute, and refuses to send anything OpenDKIM has not signed;
the signature covers both List-Unsubscribe headers, which Gmail and Yahoo require for one-click unsubscribe.

When a receiving server refuses an email while Postfix is delivering it (the usual case), the bounce lands
in `/var/mail/root` (`less /var/mail/root`). Bounces a provider sends back later, by email, are lost: the
subdomain receives no mail. Mail is deleted, without a bounce, once it has been queued 28 minutes:
`penge-mail-expire.timer` runs every minute, and the same job runs before every start of Postfix, so a
message not delivered by then goes about 28 to 29 minutes after it was queued, a minute short of the
30-minute limit to allow for a slow run (`grep -c 'postsuper.*: removed' /var/log/postfix/mail.log`
counts them). A delivery already under way when
its message is deleted still finishes, normally within seconds. Postfix's own lifetime (30 minutes; a day
until 8 November 2026, then 3 hours until 23:41 UTC that day) acts only at a failed try, and the gap between
tries grows with the message's age (5 minutes to just over an hour), so before the job (10 November) a
message refused before its 30 minutes could still go out at its next try: Gmail took 43 between 30 and 56
minutes after they were queued on 9 November. If the job fails, that is again how stale mail goes. Queue
IDs are long ones, which do not repeat while the clock runs forward, so deleting by ID does not hit a newer message. This applies to every
kind of mail, confirmations included. A later alert says dates are open that may have gone. Postfix makes
one delivery at a time to each receiving domain, and while a connection is cached (2 seconds idle, 5
minutes in all) it carries the next message to that domain, encrypted ones included
(`smtp_tls_connection_reuse`, through the `tlsproxy` service; TLS is used whenever the receiver offers
it). Postfix's delivery log (`/var/log/postfix/mail.log`) and root's mailbox name
recipients, so each is rotated daily and kept 3 days.

### When Gmail rate-limits the domain

From early November 2026 Gmail answered `421-4.7.28 … unusual rate of mail originating from your SPF
domain` (`grep 4.7.28 /var/log/postfix/mail.log`): it took about 2,000 to 2,400 of our messages a day,
almost all of them in the hour after about 02:05 UTC (10 AM Manila), and deferred the rest, while other
providers took mail at once. With a day's queue lifetime the backlog spent that allowance on alerts a
median 9 hours old, and 1,937 (6 November) and 2,588 (7 November) expired unsent. The app counted all of them as sent: `alertsSent` and
the daily report count mail handed to Postfix, not mail delivered. Signs to watch: `mailq | tail -1`
growing, and Gmail lines with `status=deferred` far outnumbering `status=sent`.

On 8 November 2026 the queue's alert emails older than 3 hours (1,532) were deleted with `postsuper -d`
(picked by their `Feedback-ID: alert:pengepassportph` header), and the lifetime and connection settings
above were applied by hand (`main.cf.bak-20261108T141804Z`), with a 3-hour lifetime at first. That still let
Gmail take alerts up to 4 hours after their check. Between 14:00 and 23:30 UTC, 1,453 alerts, 91 confirmations
and 4 deletion emails to Gmail expired unsent (counted from the bounces in root's mailbox). At 23:41 UTC the
lifetime went to 30 minutes (`main.cf.bak-20261108T234110Z`), the longest the owner wants an email alert to
trail its check. The cost: while Gmail limits us, a confirmation sent to Gmail outside its window usually
expires; one sent shortly before or during the window has a fair chance. Google's advice for 4.7.28: stop sending for
at least 10 minutes, restart on one connection, raise volume only slowly; never move to another domain or
IP to get around it. Google Postmaster Tools shows the domain's reputation and spam rate.

In the 24 hours to 9 November 22:57 UTC, Gmail's mail delivered at the first try (2,426 of 2,510) waited in
line a median 2 minutes (90% within 7) before its try began; other providers' went within seconds. In front of
the one Gmail delivery at a time, every try opened a new connection (0 of 2,510 reused one): about 2.3 s for
each accepted message, 1.3 s of it opening the connection, and 3.8 s for each refused one, 47% of tries. Each
run hands over its alerts at once, about 100 for Gmail, and retries share the same line. From 9 November 2026
at 23:57 UTC connections are reused, still one delivery at a time (a trial). After a 421, Gmail closes the
connection, and Postfix checks a cached connection before using it, so reuse helps only between refusals;
faster bursts may also draw more refusals. Judge it on matching hours and similar volumes, bearing in mind
that deletion at 28 minutes began the evening before: reuse (`conn_use=` on Gmail lines, read with the TLS
lines), the `delays=` b and c parts of first-try deliveries (waiting in line, opening a connection), the
share of tries refused with 4.7.28, and per message handed over, how many were delivered within 28 minutes,
deleted, or still queued. Reuse alone, or faster deliveries alone, is not success; more mail delivered in
time without more refusals is. To undo: `postconf -e "smtp_tls_connection_reuse = no" && postfix reload`.

**The cause, and the limit that answers it.** Gmail takes about the same number of our messages in each of
its days, then refuses nearly every one until the day turns over, which it did a little after 02:00 UTC
(10 AM Manila) on each day watched: 2,124, 2,282 and 2,343 on 6 to 8 November, all within the first hour
because a backlog was waiting, and about 2,450 on 9 November, spread from 02:05 to about 18:30 UTC with
almost no refusals, after which it refused nearly everything until the next morning. Google documents a
quota per sending domain, not its size or when it resets: both are read from these four days, and are to be
watched. The app was handing Postfix some 3,400 Gmail alerts a day (7,300 messages in all on 6 November),
so every day ended in hours of refusals, each retried, which is the opposite of what Google asks of a
limited sender.

`GMAIL_DAILY_LIMIT` (`apps/server/src/gmail-limit.ts`; 2,200 at first, 2,520 on the server since 20
November) keeps the app under that: the
checker counts the alerts it sends to `gmail.com` and `googlemail.com` addresses in Gmail's day (from 02:10
UTC) and stops at the limit. A quarter of the limit is available when the day starts and the rest is
released evenly, so the last hours are not left with nothing. An alert that would pass it waits, uncharged,
like one held for a person's pace: it goes at a later check if its dates are still open and under 3 hours
old, new findings before waiting ones and the freshest waiting ones first. Other providers, confirmation
emails and notifications are not limited by it. Two things follow from releasing it this way. Places not
used in quiet hours stay available, so a busy check can send several hundred to Gmail at once (Postfix
still delivers them one at a time). And a large batch found early in Gmail's day cannot all go: what the
day has not yet released in its 3 hours is dropped, even if nothing else comes later. The log says
`Gmail limit reached for now` with how many people waited, and `check finished` shows `gmailLimit`.

Turning it on or changing it (the checker reads `/etc/penge/server.env` at every run; no restart): the
count starts at zero, so when turned on part-way through Gmail's day, first set the count to what Gmail was
already handed since 02:10 UTC, or turn it on just after 02:10 UTC:

```sh
day=$(date -u -d '-130 minutes' +%F)        # Gmail's day, named by the UTC date it began on
redis-cli -u "$REDIS_URL" SET "pp:mail:gmail:$day" <alerts already sent to Gmail> EX 172800
```

Raise the limit slowly, and only while Gmail refuses nothing (`grep -c 4.7.28 /var/log/postfix/mail.log`)
and the limit is being reached: Google's advice is to increase volume gradually, and a jump is what
preceded this (alerts went from under 2,500 a day to 4,813 on 3 November). Lower it if refusals return
before the day is out. Confirmation and deletion emails to Gmail come out of the same allowance at Gmail's
end, which is why the limit sits a few hundred below what Gmail has taken.

#### The limit raises itself

With `GMAIL_DAILY_LIMIT_MAX` set as well, the checker does that raising and lowering itself
(`apps/server/src/gmail-ramp.ts`; the design is `docs/superpowers/specs/2026-11-18-gmail-ramp-design.md`).
`GMAIL_DAILY_LIMIT` is where it starts and `GMAIL_DAILY_LIMIT_MAX` the most it may reach. Unset, nothing
here applies and the limit is the setting. On the server: `GMAIL_DAILY_LIMIT=2520` with a ceiling of
4,000 from 20 November 2026 (the limit reached it on 27 November), and the ceiling 8,000 since 7 December.

What Gmail took and refused comes from the mail log, which the checker may not read. A root job,
`penge-gmail-refusals` (`deploy/mail/gmail-refusals.sh`, every 5 minutes), counts it for Gmail's current
day and the one before and writes the counts, and nothing else, to `/run/penge-mail/gmail-refusals.json`:
`sent`, `refused` (messages deferred with 4.7.28), `lost` (refused, then deleted or expired undelivered),
`recent` (refused in the last 15 minutes) and `covered` (the log took lines all day: each run writes a
marker line, `penge-gmail-refusals marker`, into it). It counts every message in the log as this
service's, so this Postfix must send for this domain only. It does: in the log, the queue manager's
`from=<` lines all name `alerts@` this domain, bar the few bounces to root, whose sender is empty.

- **Each morning**, at the first check 45 minutes or more after Gmail's day ended (03:02 UTC), the day
  just ended is judged once. The limit goes **up a tenth** when all of this holds: Gmail refused nothing;
  the checker sent it at least nine tenths of the limit; Gmail took at least nine tenths of that; the log
  was covered all day; the day before was judged too; and the limit had been in force since the day's
  first hour (so the day after any change, the owner's included, at the earliest). It goes **down a
  tenth**, and may not rise on the 3 days after, when 10 or more messages were lost. Otherwise it stays.
- **Every check**: 10 or more messages refused in the last 15 minutes, and this check sends nothing to
  Gmail (`paused`); 10 or more lost today, and nothing goes to Gmail until its day ends (`stopped`).
  Waiting alerts are not charged and go later if their dates are still open, like any held alert.
  Everyone not on Gmail is emailed throughout.
- **Nothing known, nothing changes**: with the file missing (after a reboot, until the job's next run),
  older than 20 minutes or unreadable, the limit stays and no brake is on.

`check finished` shows the limit in force as `gmailLimit` and, under `gmailRamp`, the counts as read,
`decision` (`raised`, `lowered`, `stays` with `why`, `not known`) and `hold`. A raise, a lowering, a stop
and a pause each log a warning that begins `Gmail ramp:`.

```sh
journalctl -u penge-check -o cat --since today | grep 'Gmail ramp:'     # what it decided
cat /run/penge-mail/gmail-refusals.json                                 # the counts it read
redis-cli -u "$REDIS_URL" GET pp:mail:gmail:ramp                        # the limit now, and what Gmail last did
```

- **Your own number always wins.** Change `GMAIL_DAILY_LIMIT` and the ramp starts again from it at the
  next run (a stop pulled today and a hold after a lowering are kept). This is also how to bring the
  limit down: lowering `GMAIL_DAILY_LIMIT_MAX` below a limit already reached only stops further raises.
- **Off:** remove `GMAIL_DAILY_LIMIT_MAX`. The limit is `GMAIL_DAILY_LIMIT` again from the next run and
  the stored state is deleted. On again, it starts afresh from `GMAIL_DAILY_LIMIT`. To start again from
  the same number without turning it off: `redis-cli -u "$REDIS_URL" DEL pp:mail:gmail:ramp`.
- **Raising the ceiling** changes nothing else: the limit stays where it is and the next morning that
  qualifies takes it up a tenth past the old ceiling. Lowering it works as above.
- **The bulk-sender line.** At about 5,000 messages a day to personal Gmail accounts, counted across the
  whole domain, Google treats the sender as a bulk sender from then on
  (support.google.com/mail/answer/14229414). Confirmation and deletion emails count too (up to about 150
  a day), so a limit above about 4,850 may cross it. The ceiling was 4,000 to stay under it until 7
  December 2026, when the owner raised it to 8,000 and accepted the label: at 4,000 Gmail refused nothing
  from 27 November on, while on busy days alerts to Gmail still waited for the limit.
  The requirements are met already ([Raising the email limit](#raising-the-email-limit)); what remains is
  keeping user-reported spam under 0.3%, which only Google Postmaster Tools shows.

`setup-mail.sh` installs the job. On a server already set up, install it by hand (do not run the set-up
again), as root, from a checkout of this repository:

```sh
install -o root -g root -m 0755 deploy/mail/gmail-refusals.sh /usr/local/bin/penge-gmail-refusals
# then the two units as setup-mail.sh writes them (penge-gmail-refusals.service and .timer), and:
systemctl daemon-reload && systemctl enable --now penge-gmail-refusals.timer
systemctl start penge-gmail-refusals.service && cat /run/penge-mail/gmail-refusals.json
```

The day the job is installed is not `covered` (its markers begin part-way through), so the first raise
can come two mornings later.

`pp:mail:paused` (below) only stops the app handing new mail to Postfix: Postfix keeps trying what it
already holds, and the owner's daily report is sent regardless. To stop all outgoing mail, hold it in
Postfix's queue. Held this way, mail keeps ageing and `penge-mail-expire` deletes it once it has been
queued 28 minutes, like any other, so resuming (`postqueue -f`) sends only what was queued in about the
last half hour. (Mail put on hold with `postsuper -h` is left alone.)

```sh
postconf -e "defer_transports = smtp" && postfix reload                  # hold
postconf -e "defer_transports =" && postfix reload && postqueue -f       # resume
```

Optional: add `rua=mailto:<an inbox you read>` to the DMARC record to receive daily reports; once a week of
them looks clean, tighten the record to `p=quarantine`.

## Day to day

```sh
systemctl list-timers penge-check.timer          # when the next scan runs
journalctl -u penge-check -n 20 -o cat           # last scans: one JSON line each
journalctl -u penge-api -f -o cat                # API log (no addresses or tokens are ever logged)
systemctl start penge-check                      # scan now
curl -s https://alphaexperiments.com/pengepassportph/api/status | head -c 400
```

**Check every post abroad now** (a sweep, for testing): about 135 requests on the posts' own limiter,
which has room for them only when the scheduled runs have used little of the hour, so it may wait. It is a
normal run, under the same lock, with the posts abroad all checked whether due or not and 12 minutes for
them instead of 4.5. The scheduled runs are skipped while it lasts, so the scans at home pause as long; the
rotation then carries on from there:

```sh
systemd-run --wait --pipe -p User=penge -p EnvironmentFile=/etc/penge/server.env -E PENGE_ABROAD_SWEEP=1 \
  /usr/local/bin/node /opt/penge/current/server/check.mjs
```

**Pause the app's email** (alerts and confirmation emails; checked before every message; the outbox
keeps filling, and on resuming each date goes out if it is still open and under 3 hours old). Postfix still
delivers what it already holds, and the owner's daily report is not paused; to stop everything, see
[When Gmail rate-limits the domain](#when-gmail-rate-limits-the-domain):

```sh
apt install redis-tools                            # once, for redis-cli
REDIS_URL=$(sed -n 's/^REDIS_URL=//p' /etc/penge/server.env)   # read, never `source`, the env file
redis-cli -u "$REDIS_URL" SET pp:mail:paused 1     # resume: DEL pp:mail:paused
```

`MAIL_MODE=dry-run` is not a pause: alerts are built, logged and discarded, and do not come back when
mail is switched on again.

**Stop scanning**: `systemctl stop penge-check.timer` (and `disable` to keep it stopped after reboot).

**Roll back**: `ln -sfn releases/<older> /opt/penge/current.new && mv -T /opt/penge/current.new
/opt/penge/current && systemctl restart penge-api`, or run `penge-activate <older>` as `penge-deploy`.

## Where a subscriber's address goes

What the email field on the site promises ("Our database and backups keep your address encrypted, and we
use it only for these alerts. Unsubscribing deletes it; the last copies, in backups and mail-server logs,
are gone within 14 days."), checked on 27 September 2026:

| Where | What is there | Encrypted | Gone after unsubscribing |
|---|---|---|---|
| Browser to server | The form, over HTTPS: TLS 1.2 or 1.3 (Caddy's default; 1.3 when we checked); plain HTTP is redirected, and HSTS is set for a year | Yes | Not stored |
| Valkey | AES-256-GCM, a fresh nonce each time (`crypto.ts`); lookups use a keyed hash, never the address | Yes | At once |
| Valkey's append-only log | Every write, the encrypted record included, until the log is rewritten (hourly, `deploy/valkey-compact.sh`) | Yes | Within an hour |
| Unconfirmed sign-ups | The same encrypted record, waiting for its link to be clicked | Yes | At once (unsubscribing cancels them); otherwise after 48 hours |
| Daily backups in R2 | The records exactly as stored | Yes | Within 14 days: each day the checker deletes every copy older than that, even when that day's upload fails; later only while R2 cannot be reached or the server is down (it retries every run) |
| API and checker logs | No address: the code never logs one, and every line is scrubbed of anything shaped like one (tests check both) | Nothing to encrypt | Not stored |
| Confirmation and unsubscribe links | Random tokens, stored only as a hash | Nothing to encrypt | Not an address |
| Postfix, while sending | The message, with its recipient, waits in the queue until delivered, or until it has been queued 28 minutes: then `penge-mail-expire` deletes it, within about a minute, with no bounce (a try that fails after 30 minutes also drops it, with a bounce to root's mailbox) (root and postfix only) | **No** | Within about 30 minutes; longer while the server is stopped (the job runs before Postfix starts) or if the job fails (then at the first failed try after 30 minutes). Mail put on hold by hand (`postsuper -h`) is never deleted by the job and stays until someone releases or deletes it |
| Postfix's delivery log | One line per delivery, with the recipient (`/var/log/postfix/mail.log`, root only, rotated daily, 3 kept) | **No** | Within 4 days |
| Counts from that log | How many messages Gmail took and refused in its last two days (`/run/penge-mail/gmail-refusals.json`, readable by all; `penge-gmail-refusals`). Numbers only: no address, no message ID | Nothing to encrypt | Not an address |
| Root's mailbox | Bounces: the refused message and its recipient (`/var/mail/root`, 0600, rotated daily, 3 kept) | **No** | Within 4 days |
| Server to the recipient's mail server | TLS when offered (`smtp_tls_security_level = may`), without checking the certificate. All 5 deliveries so far used TLS 1.3 | Usually | Not stored |
| The recipient's inbox | The email itself, as with any email | Their provider's | Theirs to delete |

The key that decrypts the addresses is in `/etc/penge/server.env` on the same server, so encryption
protects copies of the database and its backups, not a server that is itself compromised.

The journal (kept 14 days) holds two recipient lines from the first test sends on 26 September, before
Postfix had its own log; they age out by 10 October.

**Notifications.** The spec's retention table, word for word (`docs/superpowers/specs/2026-10-06-alerts-redesign-design.md`,
"Privacy and data"):

| Item | Where | Normal life | While the checker is not running |
|---|---|---|---|
| The push subscription (an address at the browser maker's push service, and keys), encrypted; the alert's offices, group size and pace, plain, next to a random id | `pp:dev:<id>`, `pp:dev:site`, indexes | Until turned off, gone, or 180 days after the last opening that reached us | Ended alerts are removed by later admissions or the next run |
| An operation: while unfinished, the subscription, choices and a nonce, encrypted; then its result | `pp:dev:op:<credential hash>` | Unfinished: until acknowledged or expired (5 minutes) and ended by clean-up; the result: until the next operation, or 24 hours and then the next clean-up | Ended by the next admission for that credential, by admissions' clean-up of up to 20, or by the next run |
| That an alert ended or its subscription was gone, with the date (and for gone, the subscription's fingerprint), under a hash of the device's credential | `pp:dev:ended` | 30 days, or until the device turns off; deleted by the next clean-up after that (normally within 10 minutes) | Deleted by the next clean-up or admission after the deadline; if both stop, when either resumes |
| Queued, held and claimed work (offices and dates), plain | `pp:dev:queue`, `held`, `claim`, `fanout` | Sendable for 3 hours after the opening; deleted by the next clean-up after that (every run, normally every 10 minutes) | Until the next run |
| Pace stamp, today's count, tries | `pp:dev:last`, `today`, `tried` | With the alert; today's count 2 days | The same |
| Rate-limit counters, keyed by keyed hashes of the IP address, the credential or the endpoint | Valkey | About 2 hours | The same |
| Deleted data in the database's own files (email data too) | Valkey's append-only file **and** its snapshot (`dump.rdb`; production has `save 3600 1 300 100 60 10000`), two separate copies | Until **both** have been rewritten after the deletion: an append-only rewrite and a snapshot that each started after it completed; normally within the hour | Longer if either fails; the daily report shows each one's last success and status |
| On the device: the credential, retired credentials, the operation in progress, the last renewal time | The browser's storage for the site (IndexedDB) | Until turned off and the server confirms deletion, or until the person clears the site's data | The same |
| Log lines naming an internal alert id (a random number; never a subscription, credential or address) | The server's journal | 14 days (journald's retention) | The same |
| What the push service handles | Google (Chrome, the Android app), Mozilla (Firefox), Microsoft (Edge on Windows), Apple (Safari) | The message is encrypted; the service keeps an undelivered message at most its `TTL` (30 minutes for alerts and tests, 5 for setups). Its own records of delivery (the endpoint, times, sizes) are kept under its own policy, not ours | |

Reading the daily report's "Last append-only rewrite known finished" line: Valkey gives no time for a
rewrite, so the checker brackets it between two of its runs, as "started after <first time>, finished by
<second time>". Data deleted before the first time is out of the append-only file. "Last successful
database snapshot" is when the last snapshot of `dump.rdb` finished, not when it started: a snapshot that
started before a deletion can still hold the deleted data, and the next one to finish does not. Never turn the append-only file off, and never signal a
running rewrite: either cancels the rewrite without the report noticing, and deleted data then stays in
the file.

**Visitors' network addresses.** No access log is kept. The API counts requests per address to limit
them, under a keyed hash of the address (never the address itself), and the counters expire after about
two hours. Caddy's error log (in the journal, 14 days) does record the visitor's address when a request
fails, for example a dropped HTTP/3 connection.

**Visitors, counted.** The [daily numbers](#daily-numbers) count distinct visitors without a cookie, a
script or a stored address: the API hashes the visitor's network address and browser (user agent) with a
random salt for the Manila day and adds the hash to a HyperLogLog, which keeps an estimate of how many
distinct hashes it saw, not the hashes. The salt lives 24 hours, and its copy in Valkey's log goes at the
next hourly rewrite: after 25 hours nobody can link a given address to that day's count, even with the
database and the server's keys (Caddy's error log, above, is separate).

## Keys and backups

Subscribers live only in Redis. Once a day the checker copies them, as stored (addresses encrypted), to R2
at `backups/subscribers/date=YYYY-MM-DD/subscribers.json.gz`, and deletes the copies older than 14 days
(also on a day whose upload fails; both retry on the next run until they succeed), so an address removed
on unsubscribing leaves the backups too. To restore, download one and run, on the
server:

```sh
install -o penge -m 0600 subscribers.json.gz /var/lib/penge/restore.json.gz
systemd-run --wait --pipe -p User=penge -p EnvironmentFile=/etc/penge/server.env \
  /usr/local/bin/node /opt/penge/current/server/admin.mjs restore /var/lib/penge/restore.json.gz --yes
```

(`admin.mjs backup > file.json` makes a copy by hand.) A backup restores only with the same
`EMAIL_ENC_KEY`, `EMAIL_HMAC_KEY` and `TOKEN_SECRET`.

- `EMAIL_ENC_KEY` encrypts every stored address. **Lose it and every subscriber is lost**; keep a copy
  of `/etc/penge/server.env` in a password manager.
- `EMAIL_HMAC_KEY` finds an address without decrypting it. `TOKEN_SECRET` signs unsubscribe links;
  changing it breaks every link already sent.
- The DKIM private key is `/etc/opendkim/keys/<domain>/penge.private`. Losing it only means generating
  a new one and updating the DNS record.
- Rotate the Redis password and the R2 keys from their dashboards, update `server.env`, restart the API.

Backups hold email subscribers only, in version 1; the importer reads versions 1 and 2 (the channel
release's). Notification alerts are never backed up: they live only in Valkey and on the device. Restore
with the API and the checker stopped (`systemctl disable --now penge-check.timer`, wait for
`penge-check.service` to be inactive, `systemctl stop penge-api`), then start both again. If Valkey itself
is lost, email subscribers come back from a backup; devices find their alert gone at their next opening and
ask the person to set up again.

## Notifications

A notification alert belongs to one device (a browser, an installed web app, or the Android app 1.1.0 and
later) and needs no email address. The alerts form offers both kinds behind switches; a person can have
either, both, or neither. Setting one up asks the browser for a push subscription and then sends this
device a **ready check**: the device shows a "Turning on notifications" notification, and the alert starts
only once it has (then "Notifications are on" follows), so an alert never exists for a device that
cannot show notifications. An alert lasts 180
days after the last opening that reached us (each opening of the site renews it), until it is turned off,
or until the push service says the subscription is gone.

A device normally keeps one alert notification at a time: each new alert closes the alert notifications
shown before it (the service worker does this, since the release of 9 November 2026), so a night's alerts no
longer pile up in the tray, each still saying its dates were open when checked hours ago. It is best effort:
if the browser cannot list or close notifications, the earlier ones stay. The one left still says when its
dates were checked, and stays until the person dismisses it or the next alert arrives. A device gets this
worker when the site or app is next opened with a connection; a push may also make the browser look for it,
when the browser decides. The notifications already in the tray normally go with the first alert the new
worker shows.

Set in `/etc/penge/server.env`, then `systemctl restart penge-api` (a checker run reads it when it starts,
so a run already going keeps its mode):

| Setting | What it does |
|---|---|
| `PUSH_MODE` | `off`, `owner` or `live` (below) |
| `PUSH_OWNER_TOKEN` | For `owner` mode: at least 32 random characters (below) |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | The keys browsers subscribe with (`npx web-push generate-vapid-keys`). Kept with the server's configuration (a copy in the password manager). **Never rotate them while alerts exist**: every subscription would stop working until each device sets up again |
| `VAPID_SUBJECT` | `mailto:` a monitored address of the site, never a personal one: push services use it to reach us |
| `DEVICE_ALERT_LIMIT`, `DEVICE_RECORD_LIMIT` | Usually unset: the limits then follow Valkey's `maxmemory`, read live at every setup, activation and change (so a new `maxmemory` counts at once, raised or lowered; if it cannot be read, nothing is admitted until it can). Never lower `maxmemory` below what the alerts stored need: they stay, and keep renewing, while no new ones are admitted and a setup in progress ends as full (the daily report flags alerts or records stored above a ceiling of 0). To shrink notifications, set `DEVICE_ALERT_LIMIT` lower and let alerts end, or stop notifications (`pp:push:paused`). Notifications are supported on a `maxmemory` of 64 MB or more: below it the API and the checker log `maxmemory below the 64 MB notifications are supported on` (the rate counters at their worst could take more than a quarter), and below about 33 MB no notification is admitted at all. Notification data at its limits must fit in a quarter of `maxmemory`: by the measured worst case (8.2 MB fixed, then 31.6 KB an alert, with six storage units each) that is 271 alerts at 64 MB, 802 at 128 MB, 1,864 at 256 MB; the footprint test fills a real Valkey at each. Set lower to hold notifications back; a value above what memory holds is capped and logged (`notification limits capped to what memory holds`), never refused. New setups are also refused while Valkey is above 70% of `maxmemory` |

What each mode allows:

| | `off` | `owner` | `live` |
|---|---|---|---|
| Switch shown | No | Only with the owner token stored | Yes |
| Setup for a new alert | `off` | Owner token required | Yes |
| Setup with a captured alert, rotation | `unavailable` (tried again at the next opening) | Yes, without the token | Yes |
| Ready, read, renew, change, turn off | Yes (so people can see and stop their alert) | Yes | Yes |
| Tests | `unavailable` | Yes | Yes |
| Alert sends | No: work waits uncharged and is dropped after its 3-hour window | Yes | Yes |

**Emergency stops.** Notifications alone (email goes on), and email alone (notifications go on). The
notification stop is checked by every send, setup and test, in every mode, at once:

```sh
sudo -u penge sh -c 'set -a; . /etc/penge/server.env; valkey-cli -u "$REDIS_URL" --no-auth-warning SET pp:push:paused 1'
sudo -u penge sh -c 'set -a; . /etc/penge/server.env; valkey-cli -u "$REDIS_URL" --no-auth-warning DEL pp:push:paused'
sudo -u penge sh -c 'set -a; . /etc/penge/server.env; valkey-cli -u "$REDIS_URL" --no-auth-warning SET pp:mail:paused 1'
sudo -u penge sh -c 'set -a; . /etc/penge/server.env; valkey-cli -u "$REDIS_URL" --no-auth-warning DEL pp:mail:paused'
```

**The owner link** (`owner` mode). Make a token, set it, restart the API, then open the site once in each
browser or app that should be allowed to set up:

```sh
openssl rand -base64 33 | tr '+/' '-_' | tr -d '='      # → PUSH_OWNER_TOKEN=... in /etc/penge/server.env
systemctl restart penge-api
# then open https://alphaexperiments.com/pengepassportph/#owner=<token>
```

The page moves the token from the address bar to the browser's storage before anything else runs (a
fragment never reaches the server or its logs). It is sent with new setups only. To revoke it, change it and
restart the API: setups admitted with the old one are refused when they would become alerts, and a page
still holding the old one forgets it when its next new setup is refused.

**Raising the limit.** Give Valkey more memory, within what the server can spare. Valkey forks for its
snapshots and rewrites, and with no swap a busy fork can briefly need up to twice its data in RAM, so keep
`maxmemory` under half the RAM that is free (`free -m`, "available"). On 13 October 2026 the server had 967 MB,
about 490 MB available, and Valkey used 2.7 MB: 128 MB is the step that fits. Set `maxmemory 128mb` in
`/etc/valkey/penge.conf`, and apply it without a restart (`CONFIG SET maxmemory 128mb`, through `valkey-cli` as in
"Emergency stops"); the API and the next check read it at once.

**Limits.** The daily report flags alerts or records at 80% of their limit, and a snapshot or an
append-only rewrite that failed or has not finished in 2 hours.

**Clean-up.** Every checker run removes ended and expired alerts and operations, and the delivery work past
its window. `admin.mjs device-cleanup` does the same by hand, without sending (it takes its own lock, never
the checker's, and always exits 0):

```sh
sudo -u penge sh -c 'set -a; . /etc/penge/server.env; node /opt/penge/current/server/admin.mjs device-cleanup'
```

## Rolling back once notifications are on

The releases before this one know nothing of notification alerts (`pp:dev:*`), and the older of them also
start with this configuration only if `PUSH_MODE=off` and no owner setting. So, in this order:

```sh
# 1. Every send stops at once.
sudo -u penge sh -c 'set -a; . /etc/penge/server.env; valkey-cli -u "$REDIS_URL" --no-auth-warning SET pp:push:paused 1'
# 2. No new check starts; wait for a running one to finish (its lock lasts 20 minutes at most).
systemctl disable --now penge-check.timer
until s=$(systemctl show -p ActiveState --value penge-check.service); [ "$s" = inactive ] || [ "$s" = failed ]; do sleep 5; done
journalctl -u penge-check -n 20 --no-pager    # "failed" is a run that ended unhealthy (exit 3): read why, then go on
# 3. Settings both older releases start with.
#    In /etc/penge/server.env: PUSH_MODE=off, and remove PUSH_OWNER_TOKEN.
# 4. Keep this release's clean-up, outside releases/ (pruning cannot remove it), and run it before each old check.
#    The drop-in is not in a release: copy it from your Mac first (into the server's copy of deploy/):
#      scp deploy/systemd/penge-check.service.d/device-cleanup.conf root@213.250.173.234:/root/penge-deploy/
install -d -o root -g root /opt/penge/device-cleanup && cp -a /opt/penge/current/server/. /opt/penge/device-cleanup/
install -D -m 0644 /root/penge-deploy/device-cleanup.conf /etc/systemd/system/penge-check.service.d/device-cleanup.conf
systemctl daemon-reload
systemctl cat penge-check.service | grep -q 'device-cleanup/admin.mjs device-cleanup' && echo drop-in installed
# 5. Switch to the older release, one already on the server (ls /opt/penge/releases), and see it live:
penge-activate <older-release-id>        # prints "live: <older-release-id>"; restarts the API
readlink /opt/penge/current              # …/releases/<older-release-id>
systemctl enable --now penge-check.timer
```

The drop-in runs `/opt/penge/device-cleanup/admin.mjs device-cleanup` before each run of the old checker,
in the same service activation (so the two never overlap): the `-` lets the old checker start whatever it
returns, and `timeout` ends it within 130 s, far inside the service's 15-minute start limit, so a hung
clean-up (Valkey unreachable, a script that never returns) cannot stop email. Nothing outlives its stated
life by more than the time between clean-ups.

What remains while rolled back: stored notification alerts stop, and stay stored; notifications the push
service had already accepted may still be shown by the old worker, with their own titles; a deletion a
device retries gets `404` and stays retired until rolled forward; email works unchanged.

**Rolling forward:**

```sh
# 1. No check runs while switching (the clean-up stays in place until this release is up).
systemctl disable --now penge-check.timer
until s=$(systemctl show -p ActiveState --value penge-check.service); [ "$s" = inactive ] || [ "$s" = failed ]; do sleep 5; done
# 2. Deploy this release again ("Deploying"). If penge-activate falls back to the old release, stop here: the
#    drop-in keeps cleaning; re-enable the timer and find out why.
# 3. Only once this release is current and ready, remove the rollback's clean-up:
rm /etc/systemd/system/penge-check.service.d/device-cleanup.conf && rm -rf /opt/penge/device-cleanup
systemctl daemon-reload
# 4. PUSH_MODE and PUSH_OWNER_TOKEN back in /etc/penge/server.env, then:
systemctl restart penge-api
sudo -u penge sh -c 'set -a; . /etc/penge/server.env; valkey-cli -u "$REDIS_URL" --no-auth-warning DEL pp:push:paused'
systemctl enable --now penge-check.timer
```

Claims left by the run that was stopped are recovered by the next run of this release.

## Leaving the channel design (one maintenance window)

Production ran `05cee09` (push as a second channel on email subscriptions, `PUSH_MODE=owner` with
`PUSH_OWNER_EMAILS`). Moving to this release, once, in a short window. `scripts/rollout-alerts.sh` runs these steps
from the Mac, one phase at a time, checking each (`preflight`, `stage`, `stop`, `inspect`, `backup`, `clean --yes`,
`configure`, `activate`, `owner`, `publish`; `abort` before activation); what follows is what it does. Everything runs as root on the
server, except the upload in step 2, from your Mac:

1. Stop everything that writes:

   ```sh
   systemctl disable --now penge-check.timer
   until s=$(systemctl show -p ActiveState --value penge-check.service); [ "$s" = inactive ] || [ "$s" = failed ]; do sleep 5; done
journalctl -u penge-check -n 20 --no-pager    # "failed" is a run that ended unhealthy (exit 3): read why, then go on
   systemctl stop penge-api
   ```

2. **Stage** the new release without activating it: build it (`deploy/release.sh build <dir>`) and upload
   it the way `release.sh ship` does, but stop before `penge-activate`:

   ```sh
   COPYFILE_DISABLE=1 tar --no-xattrs -C <dir>/<release> -cz . | ssh penge-deploy@213.250.173.234 penge-receive <release>
   ```

   It now sits unpacked under `/opt/penge/releases/<release>.partial`. Its maintenance commands read only
   `REDIS_URL`, so they run with production's current `server.env` (which still names `PUSH_OWNER_EMAILS`).
   Inspect, read only:

   ```sh
   R=/opt/penge/releases/<release>.partial/server
   sudo -u penge sh -c "set -a; . /etc/penge/server.env; node $R/admin.mjs channel-inspect"
   ```

   Expected: every list empty, `pendingChannels: false`, `stops: []`.

3. Backups into `/root/penge-backups/`, each named with its expiry 14 days on (`penge-backup-expire` deletes
   them then; see "Rollout backups"):

   ```sh
   install -d -m 0700 /root/penge-backups
   now=$(date -u +%Y%m%dT%H%M%SZ); exp=$(date -u -d '+14 days' +%Y%m%dT%H%M%SZ)
   install -m 0600 /etc/penge/server.env /root/penge-backups/server.env-$now-expires-$exp
   # the subscriber export, with the CURRENT release (it runs with the current configuration)
   sudo -u penge sh -c 'set -a; . /etc/penge/server.env; node /opt/penge/current/server/admin.mjs backup' > /root/penge-backups/subscribers-$now-expires-$exp.json
   chmod 0600 /root/penge-backups/subscribers-$now-expires-$exp.json
   # only if step 2 found anything: exactly the keys the clean will change or delete
   sudo -u penge sh -c "set -a; . /etc/penge/server.env; node $R/admin.mjs channel-dump" > /root/penge-backups/channel-keys-$now-expires-$exp.json
   chmod 0600 /root/penge-backups/channel-keys-$now-expires-$exp.json
   # every backup made, and the JSON ones readable: do not go on to step 4 otherwise
   for f in /root/penge-backups/*-$now-expires-$exp*; do test -s "$f" || echo "EMPTY: $f"; done
   for f in /root/penge-backups/*-$now-expires-$exp.json; do node -e 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))' "$f" || echo "UNREADABLE: $f"; done
   ```

4. Only if step 2 found anything, clean by the table (`channel-clean` without `--yes` shows the inspection
   and changes nothing):

   ```sh
   sudo -u penge sh -c "set -a; . /etc/penge/server.env; node $R/admin.mjs channel-clean --yes"
   ```

   | Found | What happens |
   |---|---|
   | `pp:push:*` (devices, indexes, credentials, pending and revoked markers), except `pp:push:paused` | Deleted (their owner sets up again) |
   | A subscriber with `emailOn` absent or `1` (any `pushOn`) | Channel fields removed (`HDEL`); stays an email subscriber |
   | A subscriber with `emailOn=0` | **Stop**: the owner decides (never turned into email consent) |
   | A pending request with `emailOn=0` | Cancelled, with its indexes (never turned into email consent) |
   | A pending request with `emailOn` absent or `1` | Kept as an email request (token, choices, address untouched); channel fields removed |
   | `pp:pending:channels` | Deleted |
   | `pp:reserved:*` | Kept if a kept pending request still needs it; otherwise deleted |

   It stops, changing nothing, on a subscriber with email off or any malformed flag, and says which.

5. In `/etc/penge/server.env`: `PUSH_MODE=off`, remove `PUSH_OWNER_EMAILS`, add `PUSH_OWNER_TOKEN`. Then:

   ```sh
   penge-activate <release>        # starts the API on the new release; prints "live: <release>"
   ```

   **If it fails** ("did not become ready", "rolled back to …", exit 1), stop here: it has switched back to
   `05cee09`, which runs with this configuration. Leave `PUSH_MODE=off`, `systemctl enable --now
   penge-check.timer` so email goes on, and find out why before trying again.

   If it succeeded, run one check now and see it finish healthy on the new release before anything else:

   ```sh
   readlink /opt/penge/current                                  # …/releases/<release>
   systemctl start penge-check.service                          # one run, now (a oneshot: it waits for the run)
   systemctl show -p Result --value penge-check.service         # success (exit-code means unhealthy: read the journal)
   journalctl -u penge-check -n 50 --no-pager
   systemctl enable --now penge-check.timer
   # only then: PUSH_MODE=owner in server.env, and
   systemctl restart penge-api
   ```

   Both `157bad9` and `05cee09` start with this configuration. That matters if `penge-activate`'s own
   fallback switches back to `05cee09` because the new release did not become ready: that can happen only
   at this first deploy, while no notification alert exists, so it needs no clean-up. Every later deploy
   falls back to a release that already knows notification alerts.

What remains: an old page left open in a browser is reloaded by the new service worker when it first
activates. A tab frozen through that reload and resumed later could still remove the browser's
subscription (at once if its old device was confirmed, after 48 hours otherwise): the push service then
answers that it is gone, the alert ends, and the row asks the person to set up again.

## Rollout backups

Before a rollout that changes the server, copies are made by hand into `/root/penge-backups/`, each
named with the time it expires: `server.env-<stamp>-expires-<YYYYMMDDTHHMMSSZ>` and
`subscribers-<stamp>-expires-<YYYYMMDDTHHMMSSZ>.json` (14 days later). `deploy/penge-backup-expire.sh`
deletes those past their expiry time. It is installed once by hand: copy it and its units from your Mac
into the server's copy of `deploy/`, then, as root on the server:

```sh
# from your Mac
scp deploy/penge-backup-expire.sh deploy/systemd/penge-backup-expire.service deploy/systemd/penge-backup-expire.timer root@213.250.173.234:/root/penge-deploy/
# on the server
install -d -m 0700 /root/penge-backups
install -m 0755 /root/penge-deploy/penge-backup-expire.sh /usr/local/sbin/penge-backup-expire
install -m 0644 /root/penge-deploy/penge-backup-expire.service /root/penge-deploy/penge-backup-expire.timer /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now penge-backup-expire.timer
systemctl start penge-backup-expire.service && systemctl status --no-pager penge-backup-expire.service   # ran, and exited 0
```

The timer runs hourly (and once on start if a run was missed while the server was down), so a backup
goes about an hour after its expiry time at most while the server is up. To restore one:

```sh
# with the API and the checker stopped (as in "Keys and backups")
# 1. subscribers first, with the CURRENT release and the CURRENT server.env (the email and token keys are the same):
#    a copy the penge user can read, removed straight after
install -m 0600 -o penge -g penge /root/penge-backups/subscribers-<stamp>-expires-<stamp>.json /var/lib/penge/restore.json
sudo -u penge sh -c 'set -a; . /etc/penge/server.env; node /opt/penge/current/server/admin.mjs restore /var/lib/penge/restore.json --yes'
shred -u /var/lib/penge/restore.json
# 2. server.env, only to return to the release it belongs to. Once notifications are on, roll back as
#    "Rolling back once notifications are on" says instead, keeping PUSH_MODE=off and neither PUSH_OWNER_EMAILS
#    nor PUSH_OWNER_TOKEN: a server.env saved before this release names PUSH_OWNER_EMAILS, which this release
#    and its pinned clean-up refuse (the clean-up would then do nothing on every run).
install -m 0640 -o root -g penge /root/penge-backups/server.env-<stamp>-expires-<stamp> /etc/penge/server.env
ln -sfn /opt/penge/releases/<previous> /opt/penge/current && systemctl restart penge-api
```

A restore never displaces a subscriber who now holds the same address (it lists them as skipped). The
channel design's key dump (`channel-keys-…-expires-….json`) is for reading back by hand if the owner
decides something it removed should return; nothing restores it automatically.

## Daily numbers

The API counts, per Manila day: distinct visitors (estimated, see above) and how many of them looked at
the posts abroad, offices opened and which ones most, group sizes checked, days tapped for their hours,
confirmation emails, new subscribers, changed subscriptions and unsubscribes. The checker adds its runs,
the new dates it found, the alerts it sent (shown against `MAIL_DAILY_LIMIT`), the runs that limit stopped and
the alerts a person's own daily cap held back. Nothing is added to the
page, and a request never waits for its count (`apps/server/src/stats.ts`). Crawlers, link previews and
scripts are not counted as visitors.

On the first scan after 07:00 Manila time, yesterday's numbers go to R2 as
`stats/v1/date=YYYY-MM-DD/stats.json` (`DailyStats` in `stats.ts`) and, when `STATS_EMAIL` is set in
`/etc/penge/server.env`, to that address. The day counting began is marked as partial. The counters stay
in Valkey 40 days.

```sql
SELECT day, visitors, counts.officeViews, counts.confirmed, counts.alertsSent
FROM read_json('r2://pengepassportph/stats/v1/*/stats.json') ORDER BY day;
```

Notification alerts are counted separately, under `pp:stats:v2:` in Valkey and as `devices` in the same
`stats.json` (null for days before this release). Most counters are added inside the atomic step that makes
the change, so retries and crashes never count twice; tests and some refused requests are counted just
after, best effort (a crash, or more than 50 counts waiting at once, can lose one). The counters: operations started, completed and expired; changes;
alerts turned off, ended and gone; notifications accepted, not confirmed and refused; dates dropped;
requests refused, by reason; tests. Its gauges are read when the report is made: alerts active, alerts and
reservations against `DEVICE_ALERT_LIMIT`, storage units against `DEVICE_RECORD_LIMIT`, and the last
snapshot and append-only rewrite (above), with flags at 80% of a limit and for a failed or late rewrite.
The deploy day is split: its report says when notification counting began ("Counting began at").

## Raising the email limit

`MAIL_DAILY_LIMIT` caps the alerts the site sends in a Manila day (confirmation and deletion mail are not
counted). When it is reached, email stops for the rest of that Manila day while push notifications go on;
alerts that only email could carry wait uncharged, and the log says `daily email limit reached; email waits,
push goes on`. The daily numbers show it as "Alerts sent: N of LIMIT" and "Delivery passes that hit the daily
email limit". LIMIT is the highest limit in force when that day's alerts were
charged (each run notes it, `pp:mail:limit:<day>`, kept 40 days), not the setting at the time of the report.

**It grows with the subscribers.** With `MAIL_DAILY_LIMIT_PER_SUBSCRIBER` set, each run counts the email
subscribers (`SCARD pp:subs`: confirmed addresses only; notification alerts are not in it) and allows that
many alerts for each, never more than `MAIL_DAILY_LIMIT`, which becomes the ceiling
(`apps/server/src/mail-limit.ts`). "check finished" in the journal shows the run's `mailLimit` and the count
it came from. If the count cannot be read, the run uses the ceiling. Without the rate, `MAIL_DAILY_LIMIT` is
the limit, as before. Since 31 October 2026:

```sh
MAIL_DAILY_LIMIT=10000
MAIL_DAILY_LIMIT_PER_SUBSCRIBER=12
```

How it was sized. A fixed limit of 300 ran out at 22:00 Manila on 3 October 2026 (34 subscribers); 2,500
from 4 October ran out at 22:15 Manila on 30 October (about 390 subscribers, 10 delivery passes stopped).
Subscribers receive about 6 to 7 alerts a day on average: 1,824 with ~302 on 23 October, 2,148 on 25
October, 2,500 and more on 30 October. 12 each is about 1.8 times that. That sizing assumed volume
growing with subscribers would build reputation gradually; it did not: alerts went from 1,028 on 2
November to 4,813 on 3 November, and Gmail was rate-limiting the domain by 4 November (see
[When Gmail rate-limits the domain](#when-gmail-rate-limits-the-domain)):

| Email subscribers | Limit a day |
| --- | --- |
| 395 (31 October 2026) | 4,740 |
| 500 | 6,000 |
| 834 and more | 10,000, the ceiling |

Past 5,000 messages a day to Gmail addresses, Gmail treats the domain as a bulk sender for good. Its rules
are already met: SPF (`-all`) and DKIM for `penge.alphaexperiments.com`, DMARC (`p=none`, strict
alignment), a matching reverse DNS, TLS, and one-click unsubscribe (`List-Unsubscribe-Post`). What remains is
keeping user-reported spam under 0.3%: watch Google Postmaster Tools for the subdomain as volume grows,
and lower the rate or the ceiling if it climbs. The limit counts mail handed to Postfix, not mail delivered,
so hitting it says nothing about whether receivers want more. Do not raise the rate or the ceiling while
Gmail defers with 4.7.28 or the queue holds Gmail mail for long; raise volume only slowly, and only once
Gmail takes mail through the day and Postmaster Tools looks healthy. The checker reads `server.env` on
every run, so either change needs no restart.

## Data in R2

Scans are stored as changes (`apps/server/src/record.ts`), partitioned by UTC date:
`scans/v2/date=YYYY-MM-DD/<started>_<run id>.<full|changes>.json.gz`. A run writes a record only when
what it saw differs from the last record stored. A run that saw nothing new writes nothing.

- **A `full` record** is the first of each UTC day, and the first after a record that may be missing. It
  holds every office, so a day can be rebuilt from its own folder.
- **A `changes` record** holds:
  - the offices whose observation changed, each in full (when an office was fetched doesn't count);
  - the offices gone from the list (`removed`);
  - the run's own fields: health, problems, group lookups;
  - `after`, the key of the record it follows.
- **The posts abroad** are stored the same way under `scans-abroad/v2/`. A run checks two dozen posts, so a
  post it didn't check is unchanged, not removed, unless the list of posts (once read in full) no longer
  has it. The day's first record carries every post as last seen.
- **A site's `fetchedAt`** is when what it shows was fetched, which can be an earlier run's: a fetch that
  found nothing new is not recorded. Each record's `observed` lists the sites its run saw itself; a full
  record can carry others over as last recorded (posts not checked that run, offices after a list that
  failed).
- **What was last recorded** is kept in Redis (`pp:record:<stream>:head` and `…:sites`). Redis moves on
  first, with the record's key in `pp:record:<stream>:lost` until the record is in R2 or in the spool. A
  record that could be kept nowhere (R2 and the disk both failing), or whose run stopped before saying it
  was kept, stays listed there. The next record then holds everything, including what the missing one saw,
  and names it under `lost`; the rebuild reports it as a gap unless it turns up in R2 after all. So a record
  only follows one that was kept. A run is listed there from its start, as `…_<run id>.run`, until its record
  is made (or found not needed): a run that stops before then (after its alerts, say) is named the same way.
- **The spool** is sent at the end of each run, oldest first by when they ran, for the time left before the
  next run (30 seconds at most). Past 5,000 records it drops the oldest and notes them as lost, so the next
  record names them and the rebuild reports the gap.
- **The posts abroad fill in** from the switch to this layout (30 September 2026): a post is in the picture
  once a run has checked it, which takes up to an hour for a post that publishes dates or that someone
  follows, and up to 6 hours for one that publishes none. Each day's full record carries every post
  checked so far, so the first day that starts 6 hours or more after the switch has them all. A state's
  `complete` says no record is missing, not that every post is in it.

**The full picture at each record,** a line of JSON each, as the run saw it:

```sh
sudo -u penge sh -c 'set -a; . /etc/penge/server.env; node /opt/penge/current/server/admin.mjs scans 2026-10-01' > 2026-10-01.jsonl
# records still in the spool are read too
# … scans 2026-10-01 abroad   for the posts abroad
```

It says on stderr how many records and states there were. Today's picture is as of when the command ran: a
record written while it read comes after it, or is named by a later one, which shows as a gap. If a record is missing (a spool that
filled up in a long outage dropped it), the next one's `after` names it. The command then lists the gap
and exits 1, and marks the states up to the next full record `"complete": false`. The states come out in the
order of the server's clock: should it ever be set back, a full record can come out before one made earlier
(each state still holds what its own run knew).

**The changes themselves** are the events, and DuckDB reads them straight from R2. For example, when
each office's open dates changed on a day:

```sql
INSTALL httpfs; LOAD httpfs;
CREATE SECRET r2 (TYPE r2, KEY_ID '…', SECRET '…', ACCOUNT_ID '…');
SELECT r.startedAt, s.name, s.openDates
FROM read_json('r2://pengepassportph/scans/v2/date=2026-10-01/*.json.gz', hive_partitioning = true) AS r,
     unnest(r.sites) AS t(s)
WHERE r.healthy
ORDER BY r.startedAt, s.name;
```

Until the change on 30 September 2026 (Manila time), every scan was stored whole, under `scans/v1/` (the
schema is `Scan` in `apps/server/src/snapshot.ts`) and `scans-abroad/v1/`.

## Alert deletion recovery

`/delete-data` is available without an old alert link and is linked from the footer, privacy page and confirmation emails. `POST /api/deletion-request` validates and normalizes the email, uses the same IP, per-address and hourly sending limits as confirmation, and sends the same content for subscribed and unknown addresses. Only keyed address hashes and hashes of random tokens are stored for 48 hours (`pp:deletion:*`, `pp:deletion-idx:*`). GETs never delete. `POST /api/delete-data` consumes the token under the same address lock as confirmation/unsubscribe and atomically removes the subscription, site memberships, waiting alerts, last-alert stamp and unused signup/deletion links. Direct RFC 8058 unsubscribe remains supported. Abuse counters keep their existing expiry. The normal encrypted backup/mail-log retention still applies. Recovery mail also honours mail pause; it needs no office catalog.

Office pages use newer single-person scan observations immediately, revalidate group calendars as observations change, and refresh dates and selected hours every three minutes while visible. They refresh on focus/visibility return. Failed API and server-side cached refreshes show warnings with the original observation time. The shared upstream lookup cache and rate limits remain in force.
