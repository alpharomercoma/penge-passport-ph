// deploy/mail/gmail-refusals.sh counts from Postfix's mail log what Gmail took and refused, and leaves
// counts only where the checker reads them (gmail-ramp.ts). Run here on a scratch folder of made-up logs,
// with a stand-in for Postfix's `postlog` that writes the marker line straight into the log.
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GMAIL_DAY_OFFSET_MS, gmailDay, isGmail } from '../src/gmail-limit.ts';

const script = new URL('../../../deploy/mail/gmail-refusals.sh', import.meta.url).pathname;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const at = (iso: string) => Date.parse(iso) / 1000;
/** A time as Postfix writes it: "Nov  9 02:10:00", no year, the day padded with a space. */
const stamp = (t: number) => {
  const d = new Date(t * 1000);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${MONTHS[d.getUTCMonth()]} ${String(d.getUTCDate()).padStart(2, ' ')} ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}:${two(d.getUTCSeconds())}`;
};
const delivery = (t: number, id: string, to: string, dsn: string, status: string, relay = 'gmail-smtp-in.l.google.com[142.250.1.27]:25') =>
  `${stamp(t)} mail postfix/smtp[4242]: ${id}: to=<${to}>, relay=${relay}, delay=2.1, delays=0.01/0/1.1/1, dsn=${dsn}, status=${status}`;
const sent = (t: number, id: string, to = 'ana@gmail.com') => delivery(t, id, to, '2.0.0', 'sent (250 2.0.0 OK  1763500000 d2e1a72fcca58-gsmtp)');
const refusedLine = (t: number, id: string, to = 'ana@gmail.com') =>
  delivery(t, id, to, '4.7.28', 'deferred (host gmail-smtp-in.l.google.com[142.250.1.27] said: 421-4.7.28 Gmail has detected an unusual rate of unsolicited mail (in reply to end of DATA command))');
const removed = (t: number, id: string, by: 'postsuper' | 'qmgr' = 'postsuper') => `${stamp(t)} mail postfix/${by}[77]: ${id}: removed`;
const expired = (t: number, id: string) => `${stamp(t)} mail postfix/qmgr[77]: ${id}: from=<alerts@penge.example>, status=expired, returned to sender`;
const marker = (t: number) => `${stamp(t)} mail penge-gmail-refusals[9]: penge-gmail-refusals marker`;
const markers = (from: number, to: number, every = 300) => Array.from({ length: Math.floor((to - from) / every) + 1 }, (_, i) => marker(from + i * every));

// The reading is at 03:00 UTC on 20 Nov: Gmail's day "2026-11-20" began at 02:10, "2026-11-19" the day before.
const NOW = at('2026-11-20T03:00:00Z');
const TODAY = at('2026-11-20T02:10:00Z');
const YESTERDAY = at('2026-11-19T02:10:00Z');
/** A line from before yesterday began, so the logs reach back far enough for both days. */
const OLD = sent(at('2026-11-19T01:00:00Z'), 'OLD0');

let dir = '';
let out = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'penge-gmail-refusals-'));
  out = join(dir, 'run', 'gmail-refusals.json');
  writeFileSync(join(dir, 'postlog'), '#!/bin/sh\nprintf \'%s mail penge-gmail-refusals[9]: %s\\n\' "$PENGE_TEST_STAMP" "$5" >>"$PENGE_MAIL_LOG"\n');
  chmodSync(join(dir, 'postlog'), 0o755);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const log = (lines: string[], n?: number) => writeFileSync(join(dir, n ? `mail.log.${n}` : 'mail.log'), lines.map((l) => `${l}\n`).join(''));
type Day = { sent: number; refused: number; lost: number; covered: boolean; recent?: number };
const run = (now = NOW, env: Record<string, string> = {}): { code: number; file: { at: number; days: Record<string, Day> } | null; raw: string | null } => {
  let code = 0;
  try {
    execFileSync('bash', [script], {
      env: { ...process.env, PENGE_MAIL_LOG: join(dir, 'mail.log'), PENGE_GMAIL_REFUSALS_OUT: out, PENGE_POSTLOG: join(dir, 'postlog'), PENGE_NOW: String(now), PENGE_TEST_STAMP: stamp(now), ...env },
      stdio: 'pipe',
    });
  } catch (err) {
    code = (err as { status: number }).status;
  }
  const raw = existsSync(out) ? readFileSync(out, 'utf8') : null;
  return { code, file: raw === null ? null : JSON.parse(raw), raw };
};

describe('the count of what Gmail took and refused', () => {
  it('keeps the same Gmail day and the same Gmail domains as the checker', () => {
    const source = readFileSync(script, 'utf8');
    expect(source).toContain(`GMAIL_DAY_OFFSET_S = ${GMAIL_DAY_OFFSET_MS / 1000}\n`);
    const domains = /GMAIL_DOMAINS = \(([^)]*)\)/.exec(source)![1]!.split(',').map((d) => d.trim().replace(/"/g, ''));
    expect(domains).toEqual(['gmail.com', 'googlemail.com']);
    for (const d of domains) expect(isGmail(`ana@${d}`)).toBe(true);
    expect(gmailDay(TODAY * 1000)).toBe('2026-11-20');
  });

  it('counts what Gmail took in each of its days, which turn over at 02:10 UTC', () => {
    log([OLD, sent(YESTERDAY - 1, 'A1'), sent(YESTERDAY, 'A2'), sent(TODAY - 1, 'A3'), sent(TODAY, 'A4'), sent(NOW - 60, 'A5', 'Ana@GoogleMail.com')]);
    const { code, file } = run();
    expect(code).toBe(0);
    expect(file).toEqual({
      at: NOW,
      days: {
        '2026-11-19': { sent: 2, refused: 0, lost: 0, covered: false },
        '2026-11-20': { sent: 2, refused: 0, lost: 0, covered: false, recent: 0 },
      },
    });
  });

  it('counts a refused message once however often it was tried, and in both days when refused on both sides of 02:10', () => {
    const h = at('2026-11-19T05:00:00Z');
    log([
      OLD,
      ...[0, 300, 600, 900, 1200].map((s) => refusedLine(h + s, 'R1')),
      refusedLine(TODAY - 120, 'R2'),
      refusedLine(TODAY + 120, 'R2'),
    ]);
    const { file } = run();
    expect(file!.days['2026-11-19']).toMatchObject({ refused: 2 });
    expect(file!.days['2026-11-20']).toMatchObject({ refused: 1 });
  });

  it('counts as lost only a message refused and then gone from the queue undelivered for 15 minutes', () => {
    const h = at('2026-11-19T05:00:00Z');
    log([
      OLD,
      // Deleted by the sweep.
      refusedLine(h, 'L1'), removed(h + 1680, 'L1'),
      // Expired, then removed by the queue manager.
      refusedLine(h, 'L2'), expired(h + 1800, 'L2'), removed(h + 1800, 'L2', 'qmgr'),
      // Bounced, and removed by the queue manager with no expiry line.
      refusedLine(h, 'L3'), delivery(h + 600, 'L3', 'ana@gmail.com', '5.7.1', 'bounced (host said: 550-5.7.1 rejected)'), removed(h + 600, 'L3', 'qmgr'),
      // Refused, then delivered: the queue manager's "removed" follows every delivery.
      refusedLine(h, 'K1'), sent(h + 300, 'K1'), removed(h + 300, 'K1', 'qmgr'),
      // Deleted while a delivery was under way, which then finished.
      refusedLine(h, 'K2'), removed(h + 1680, 'K2'), sent(h + 1680 + 600, 'K2'),
      // Still in the queue.
      refusedLine(h, 'K3'),
      // Never refused: its removal is nothing.
      sent(h, 'K4'), removed(h, 'K4', 'qmgr'),
      // First refused before 02:10 today, deleted after: lost in the day of the first refusal.
      refusedLine(TODAY - 600, 'L4'), refusedLine(TODAY + 300, 'L4'), removed(TODAY + 1080, 'L4'),
      // Deleted 14 minutes before the reading: not lost yet.
      refusedLine(NOW - 2400, 'K5'), removed(NOW - 840, 'K5'),
      // Deleted 16 minutes before the reading.
      refusedLine(NOW - 2700, 'L5'), removed(NOW - 960, 'L5'),
    ]);
    const { file } = run();
    expect(file!.days['2026-11-19']).toMatchObject({ refused: 7, lost: 4, sent: 3 });
    expect(file!.days['2026-11-20']).toMatchObject({ refused: 3, lost: 1 });
  });

  it('counts as recent the messages refused in the last 15 minutes, each once', () => {
    log([
      OLD,
      refusedLine(NOW - 901, 'P0'),
      ...[800, 600, 400, 200, 10].flatMap((s) => [refusedLine(NOW - s, 'P1'), refusedLine(NOW - s, 'P2')]),
    ]);
    const { file } = run();
    expect(file!.days['2026-11-20']).toMatchObject({ refused: 3, recent: 2 });
    expect(file!.days['2026-11-19']).not.toHaveProperty('recent');
  });

  it('writes its marker, and calls a day covered only when the markers never stop for over 15 minutes', () => {
    const hole = at('2026-11-19T12:00:00Z');
    log([
      OLD,
      ...markers(YESTERDAY - 300, hole),
      sent(hole + 600, 'A1'), // deliveries went on; the markers did not
      ...markers(hole + 1200, NOW - 300),
    ]);
    const before = readFileSync(join(dir, 'mail.log'), 'utf8').split('\n').length;
    const first = run();
    expect(first.file!.days['2026-11-19']).toMatchObject({ covered: false, sent: 1 });
    expect(first.file!.days['2026-11-20']).toMatchObject({ covered: true });
    const lines = readFileSync(join(dir, 'mail.log'), 'utf8').split('\n');
    expect(lines.length).toBe(before + 1);
    expect(lines.at(-2)).toBe(marker(NOW));

    log([OLD, ...markers(YESTERDAY - 300, NOW - 300)]);
    expect(run().file!.days).toMatchObject({ '2026-11-19': { covered: true }, '2026-11-20': { covered: true } });
    // The marker's words inside another line (a server's reply) are not a marker.
    const reply = (t: number) => delivery(t, 'X1', 'ana@other.example', '4.0.0', 'deferred (said: 450 penge-gmail-refusals marker)', 'mx.other.example[10.0.0.1]:25');
    log([OLD, ...markers(YESTERDAY - 300, hole), reply(hole + 300), reply(hole + 600), reply(hole + 900), ...markers(hole + 1200, NOW - 300)]);
    expect(run().file!.days).toMatchObject({ '2026-11-19': { covered: false }, '2026-11-20': { covered: true } });
    // The log stopped taking lines 20 minutes ago: today is not covered, and the marker could not be written either.
    log([OLD, ...markers(YESTERDAY - 300, NOW - 1200)]);
    expect(run(NOW, { PENGE_POSTLOG: join(dir, 'no-such-postlog') }).file!.days).toMatchObject({ '2026-11-19': { covered: true }, '2026-11-20': { covered: false } });
  });

  it('counts Gmail only, and 4.7.28 only', () => {
    const h = at('2026-11-19T05:00:00Z');
    log([
      OLD,
      delivery(h, 'W1', 'ana@workspace.example', '4.7.28', 'deferred (host aspmx.l.google.com said: 421-4.7.28)', 'aspmx.l.google.com[142.250.1.26]:25'),
      delivery(h, 'W2', 'ana@workspace.example', '2.0.0', 'sent (250 2.0.0 OK)', 'aspmx.l.google.com[142.250.1.26]:25'),
      delivery(h, 'W3', 'ana@yahoo.com', '2.0.0', 'sent (250 ok)', 'mta5.am0.yahoodns.net[67.195.1.1]:25'),
      delivery(h, 'W4', 'ana@gmail.com', '4.2.2', 'deferred (host said: 452-4.2.2 The recipient\'s inbox is out of storage space)'),
      delivery(h, 'W5', 'ana@gmail.com', '4.7.0', 'deferred (host said: 421-4.7.0 Try again later)'),
      delivery(h, 'W6', 'ana@gmail.com', '4.4.1', 'deferred (connect to gmail-smtp-in.l.google.com[142.250.1.27]:25: Connection timed out)', 'none'),
      `${stamp(h)} mail postfix/smtp[4242]: W7: to=<ana@other.example>, orig_to=<ana@gmail.com>, relay=mx.other.example[10.0.0.1]:25, delay=1, delays=0/0/0/1, dsn=4.7.28, status=deferred (said: 421 4.7.28)`,
      delivery(h, 'W8', 'ana@gmail.com.ph', '4.7.28', 'deferred (421 4.7.28)'),
      // Another server's reply can say anything: an address at Gmail, the marker, "removed". None of it is read.
      delivery(h, 'X1', 'subscriber@attacker.example', '4.7.28', 'deferred (host mx.attacker.example said: 421 4.7.28 to=<decoy@gmail.com>, dsn=4.7.28, status=deferred)', 'mx.attacker.example[10.0.0.2]:25'),
      delivery(h, 'X2', 'subscriber@attacker.example', '2.0.0', 'sent (250 ok to=<decoy@gmail.com>, relay=x, dsn=2.0.0, status=sent)', 'mx.attacker.example[10.0.0.2]:25'),
      delivery(h + 60, 'G1', 'subscriber@attacker.example', '4.0.0', 'deferred (said: 450 G1: removed)', 'mx.attacker.example[10.0.0.2]:25'),
      delivery(h + 60, 'X3', 'subscriber@attacker.example', '4.0.0', 'deferred (said: 450 mail penge-gmail-refusals[9]: penge-gmail-refusals marker)', 'mx.attacker.example[10.0.0.2]:25'),
      // Another of Gmail's servers, and a refusal reported for a connection Postfix had given up on.
      delivery(h, 'G1', 'ana@gmail.com', '4.7.28', 'deferred (host alt1.gmail-smtp-in.l.google.com[142.250.2.27] said: 421-4.7.28)', 'alt1.gmail-smtp-in.l.google.com[142.250.2.27]:25'),
      `${stamp(h)} mail postfix/error[4243]: G2: to=<ana@googlemail.com>, relay=none, delay=30, delays=30/0/0/0, dsn=4.7.28, status=deferred (delivery temporarily suspended: host said: 421-4.7.28)`,
    ]);
    expect(run().file!.days['2026-11-19']).toEqual({ sent: 0, refused: 2, lost: 0, covered: false });
  });

  it('reads the fields Postfix writes whatever else a delivery line carries', () => {
    const h = at('2026-11-19T05:00:00Z');
    log([
      OLD,
      // A reused connection, and an address the recipient was rewritten from.
      `${stamp(h)} mail postfix/smtp[4242]: 4cXq1K2Zb7zJ9: to=<ana@gmail.com>, orig_to=<ana@old.example>, relay=gmail-smtp-in.l.google.com[142.250.1.27]:25, conn_use=3, delay=0.9, delays=0.01/0/0.4/0.5, dsn=2.0.0, status=sent (250 2.0.0 OK)`,
      `${stamp(h)} mail postfix/smtp[4242]: 4cXq1K2Zb7zK1: to=<ana@gmail.com>, relay=gmail-smtp-in.l.google.com[142.250.1.27]:25, conn_use=4, delay=0.9, delays=0.01/0/0.4/0.5, dsn=4.7.28, status=deferred (host said: 421-4.7.28)`,
      `${stamp(h + 1680)} mail postfix/postsuper[88]: 4cXq1K2Zb7zK1: removed`,
      // Addresses with a quoted local part: commas and parentheses inside the brackets.
      `${stamp(h)} mail postfix/smtp[4242]: 4cXq1K2Zb7zL1: to=<"a,b(c)"@gmail.com>, orig_to=<"a,b"@old.example>, relay=gmail-smtp-in.l.google.com[142.250.1.27]:25, delay=0.9, delays=0.01/0/0.4/0.5, dsn=4.7.28, status=deferred (host said: 421-4.7.28)`,
      `${stamp(h + 300)} mail postfix/smtp[4242]: 4cXq1K2Zb7zL1: to=<"a,b(c)"@gmail.com>, orig_to=<"a(b)"@old.example>, relay=gmail-smtp-in.l.google.com[142.250.1.27]:25, delay=300, delays=0.01/0/0.4/0.5, dsn=2.0.0, status=sent (250 2.0.0 OK)`,
    ]);
    expect(run().file!.days['2026-11-19']).toEqual({ sent: 2, refused: 2, lost: 1, covered: false });
  });

  it('reads the rotated logs, oldest first, as far back as the day before needs', () => {
    const h = at('2026-11-19T05:00:00Z');
    log([sent(at('2026-11-18T12:00:00Z'), 'Z1')], 3);
    log([OLD, refusedLine(h, 'R1')], 2);
    log([removed(h + 1680, 'R1'), sent(h + 3600, 'A1')], 1);
    log([sent(NOW - 60, 'A2')]);
    expect(run().file!.days).toEqual({
      '2026-11-19': { sent: 1, refused: 1, lost: 1, covered: false },
      '2026-11-20': { sent: 1, refused: 0, lost: 0, covered: false, recent: 0 },
    });
  });

  it('reports both days when mail.log is empty just after a rotation', () => {
    log([OLD, sent(at('2026-11-19T05:00:00Z'), 'A1'), sent(NOW - 600, 'A2')], 1);
    log([]);
    const { file } = run(NOW, { PENGE_POSTLOG: join(dir, 'no-such-postlog') });
    expect(file!.days).toEqual({
      '2026-11-19': { sent: 1, refused: 0, lost: 0, covered: false },
      '2026-11-20': { sent: 1, refused: 0, lost: 0, covered: false, recent: 0 },
    });
  });

  it('leaves out a day the logs do not reach back to', () => {
    // The oldest line is from after yesterday began.
    log([sent(YESTERDAY + 3600, 'A1'), sent(NOW - 60, 'A2')]);
    expect(Object.keys(run().file!.days)).toEqual(['2026-11-20']);
    // A hole in the rotated files: .1 is missing, so .2 is never reached.
    log([OLD], 2);
    log([sent(TODAY - 3600, 'A1'), sent(NOW - 60, 'A2')]);
    expect(Object.keys(run().file!.days)).toEqual(['2026-11-20']);
    // A rotated file whose lines are later than the file after it is not trusted.
    rmSync(join(dir, 'mail.log.2'));
    log([sent(NOW - 30, 'B1')], 1);
    log([sent(TODAY + 60, 'A1'), sent(NOW - 60, 'A2')]);
    expect(run().file!.days).toEqual({});
  });

  it('places lines without a year correctly across a new year', () => {
    const now = at('2027-01-01T03:00:00Z');
    log([sent(at('2026-12-30T23:00:00Z'), 'A0'), sent(at('2026-12-31T12:00:00Z'), 'A1'), refusedLine(at('2027-01-01T02:00:00Z'), 'R1'), sent(at('2027-01-01T02:30:00Z'), 'A2')]);
    expect(run(now).file).toEqual({
      at: now,
      days: {
        '2026-12-31': { sent: 1, refused: 1, lost: 0, covered: false },
        '2027-01-01': { sent: 1, refused: 0, lost: 0, covered: false, recent: 0 },
      },
    });
  });

  it('skips lines it cannot read and still writes', () => {
    const good = [OLD, sent(YESTERDAY + 60, 'A1')].map((l) => `${l}\n`).join('');
    writeFileSync(
      join(dir, 'mail.log'),
      Buffer.concat([
        Buffer.from(good),
        Buffer.from([0xff, 0xfe, 0x80, 0x0a]),
        Buffer.from('no timestamp here: to=<ana@gmail.com>, dsn=2.0.0, status=sent\n'),
        Buffer.from(`Xyz 19 05:00:00 mail postfix/smtp[1]: Q1: to=<ana@gmail.com>, dsn=2.0.0, status=sent\n`),
        Buffer.from(`${stamp(NOW - 60)} mail postfix/smtp[1]: Q2: to=<ana@gmail.com>, relay=x, dsn=4.7.28, sta`), // half a line
      ]),
    );
    const { code, file } = run(NOW, { PENGE_POSTLOG: join(dir, 'no-such-postlog') });
    expect(code).toBe(0);
    expect(file!.days['2026-11-19']).toMatchObject({ sent: 1 });
    expect(file!.days['2026-11-20']).toMatchObject({ sent: 0, refused: 0 });
  });

  it('writes counts only, readable by everyone: no address, no queue ID', () => {
    log([OLD, refusedLine(NOW - 120, 'SECRETQUEUEID1', 'someone.private@gmail.com'), sent(NOW - 60, 'SECRETQUEUEID2', 'someone.private@gmail.com')]);
    const { raw, file } = run();
    expect(raw).not.toMatch(/@|SECRETQUEUEID|someone|private/);
    expect(Object.keys(file!)).toEqual(['at', 'days']);
    for (const day of Object.values(file!.days)) expect(Object.keys(day).filter((k) => !['sent', 'refused', 'lost', 'covered', 'recent'].includes(k))).toEqual([]);
    expect(statSync(out).mode & 0o777).toBe(0o644);
  });

  it('leaves the old file alone when the log cannot be read', () => {
    log([OLD, sent(NOW - 60, 'A1')]);
    const first = run();
    rmSync(join(dir, 'mail.log'));
    mkdirSync(join(dir, 'mail.log'));
    const second = run(NOW + 300);
    expect(second.code).toBe(1);
    expect(second.raw).toBe(first.raw);
    rmSync(join(dir, 'mail.log'), { recursive: true });
    expect(run(NOW + 300, { PENGE_POSTLOG: join(dir, 'no-such-postlog') }).code).toBe(1); // no log at all
    expect(readFileSync(out, 'utf8')).toBe(first.raw);
  });

  it('reads again when the logs rotate under it, and writes nothing when they rotate twice', () => {
    // As logrotate's copytruncate: the older files shift up, mail.log is copied to .1 and emptied in place.
    const rotate = (passes: string) => {
      const hook = join(dir, 'rotate');
      writeFileSync(
        hook,
        `#!/bin/sh\ncase " ${passes} " in *" $1 "*) ;; *) exit 0 ;; esac\ncd "$(dirname "$PENGE_MAIL_LOG")"\n[ -f mail.log.1 ] && mv mail.log.1 mail.log.2\ncp mail.log mail.log.1\n: >mail.log\n`,
      );
      chmodSync(hook, 0o755);
      return { PENGE_TEST_BETWEEN_READS: hook, PENGE_POSTLOG: join(dir, 'no-such-postlog') };
    };
    log([OLD, refusedLine(NOW - 120, 'R1'), sent(NOW - 60, 'A1')]);
    const inode = statSync(join(dir, 'mail.log')).ino;
    const once = run(NOW, rotate('1'));
    expect(once.code).toBe(0);
    expect(statSync(join(dir, 'mail.log')).ino).toBe(inode);
    expect(statSync(join(dir, 'mail.log')).size).toBe(0);
    expect(once.file!.days['2026-11-20']).toMatchObject({ sent: 1, refused: 1, recent: 1 });

    const before = readFileSync(out, 'utf8');
    log([sent(NOW + 200, 'A2')]);
    const twice = run(NOW + 300, rotate('1 2'));
    expect(twice.code).toBe(1);
    expect(readFileSync(out, 'utf8')).toBe(before);
  });
});
