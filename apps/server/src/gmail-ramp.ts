// The Gmail limit raises itself (deploy/README.md, "When Gmail rate-limits the domain"). Gmail shows how
// much of our mail it will take only by refusing the rest, so with GMAIL_DAILY_LIMIT_MAX set the checker
// moves its own limit: up a step after a day that used the limit with nothing refused, down after a day
// Gmail kept refusing, and it stops sending to Gmail while Gmail refuses. What Gmail took and refused is
// counted from the mail log by a root script (deploy/mail/gmail-refusals.sh), which leaves counts only.
//
// Nothing here may stop a check or hold back email that would go without it: when the counts are missing,
// stale or unreadable, the limit stays where it is and no brake is on.
import { GMAIL_DAY_OFFSET_MS, gmailDay } from './gmail-limit.ts';
import { K } from './keys.ts';
import type { Kv, ScriptDef } from './kv.ts';
import type { Logger } from './log.ts';

/** Where the root script leaves its counts. /run is emptied by a reboot: until the script's next run there is no news. */
export const GMAIL_SIGNAL_FILE = '/run/penge-mail/gmail-refusals.json';

const DAY_MS = 24 * 3600_000;

/** The rule's numbers. Constants, not settings: changing one is a change to the rule. */
export const RAMP = {
  /** A raise: to 110%, rounded up. */
  raisePct: 110,
  /** A lowering: to 90%, rounded down. */
  lowerPct: 90,
  /** The day's limit counts as used when nine tenths of it went out, */
  usedTenths: 9,
  /** and as taken when Gmail accepted nine tenths of what went out. */
  takenTenths: 9,
  /** This many messages refused and then gone undelivered: Gmail's day is over for us, and tomorrow starts lower. */
  lostStop: 10,
  /** This many messages refused in the last 15 minutes: this check sends nothing to Gmail. */
  recentPause: 10,
  /** After a lowering, no raise on any of this many Gmail days after it. */
  holdDays: 3,
  /** The counts are news for this long (the script runs every 5 minutes). */
  freshMs: 20 * 60_000,
  /** A day's counts are final this long after it ended: the sweep removes at 28 minutes, and a removal settles in 15. */
  finalMs: 45 * 60_000,
  /** How long after a day ended its missing counts are worth a warning (before that they are only not final yet). */
  quietMs: 60 * 60_000,
  /** A day is evidence for a limit only if the limit was in force by this long after the day began. */
  settledMs: 60 * 60_000,
} as const;

export interface RampState {
  /** GMAIL_DAILY_LIMIT when the arithmetic last started: when the setting differs, the owner changed it. */
  from: number;
  limit: number;
  /** When the limit last changed (ms). */
  changedAt: number;
  /** The last Gmail day judged. */
  judged: string;
  /** The Gmail day the stop was last pulled on. */
  stoppedOn: string | null;
  /** The first Gmail day the limit may rise again after a lowering. */
  holdUntil: string | null;
}

export interface DaySignal {
  sent: number;
  refused: number;
  lost: number;
  covered: boolean;
  recent?: number;
}

export interface Signal {
  /** When the reading began (unix seconds). */
  at: number;
  days: Record<string, DaySignal>;
}

const isDay = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const json = (raw: string | null): unknown => {
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
};

/** The script's file, or null when any of it is not what the script writes. */
export function parseSignal(raw: string | null): Signal | null {
  const v = json(raw);
  if (!isObject(v) || !isCount(v.at) || !isObject(v.days)) return null;
  const days: Record<string, DaySignal> = {};
  for (const [day, d] of Object.entries(v.days)) {
    if (!isDay(day) || !isObject(d)) return null;
    if (!isCount(d.sent) || !isCount(d.refused) || !isCount(d.lost) || typeof d.covered !== 'boolean') return null;
    if (d.recent !== undefined && !isCount(d.recent)) return null;
    days[day] = { sent: d.sent, refused: d.refused, lost: d.lost, covered: d.covered, ...(d.recent !== undefined ? { recent: d.recent } : {}) };
  }
  return { at: v.at, days };
}

/** The stored state, or null when it is missing or not whole. */
export function parseState(raw: string | null): RampState | null {
  const v = json(raw);
  // A time no date can hold is not a time: the state is then not whole, and starts again.
  if (!isObject(v) || !isCount(v.from) || !isCount(v.limit) || !isCount(v.changedAt) || v.changedAt > 8.64e15 || !isDay(v.judged)) return null;
  if (!(v.stoppedOn === null || isDay(v.stoppedOn)) || !(v.holdUntil === null || isDay(v.holdUntil))) return null;
  return { from: v.from, limit: v.limit, changedAt: v.changedAt, judged: v.judged, stoppedOn: v.stoppedOn, holdUntil: v.holdUntil };
}

/** How far ahead of the clock a stored state may be before it is taken for damage, not a clock set back. */
const AHEAD_DAYS = 2;
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
/** When a Gmail day begins (ms). */
const dayStart = (day: string) => Date.parse(`${day}T00:00:00Z`) + GMAIL_DAY_OFFSET_MS;

/**
 * A day's counts, when they are known: the file was read within the last 20 minutes (and not in the
 * future) and holds the day. To judge a day that has ended, the reading must be from 45 minutes or more
 * after its end, when its counts are final.
 */
export function daySignal(signal: Signal | null, now: number, day: string, forJudging: boolean): DaySignal | null {
  if (!signal) return null;
  const at = signal.at * 1000;
  if (now - at < 0 || now - at > RAMP.freshMs) return null;
  if (forJudging && at < dayStart(day) + DAY_MS + RAMP.finalMs) return null;
  return signal.days[day] ?? null;
}

export type RampHold = 'paused' | 'stopped' | null;
export type RampEvent = { msg: string; fields: Record<string, unknown> };
export interface RampDecision {
  state: RampState;
  /** Whether the state differs from the one given (and so must be written). */
  changed: boolean;
  /** The limit in force from this check on. */
  limit: number;
  hold: RampHold;
  /** The Gmail day the decision was made in. */
  day: string;
  events: RampEvent[];
  /** For the run's log line. */
  facts: Record<string, unknown>;
}

/**
 * One check's decision, from the stored state, the settings, the script's counts, how many alerts the
 * checker counted to Gmail yesterday, and the time. Pure: the caller reads and writes.
 */
export function decide(input: { state: RampState | null; setting: number; ceiling: number; now: number; signal: Signal | null; sentYesterday: number }): RampDecision {
  const { setting, ceiling, now, signal, sentYesterday } = input;
  const D = gmailDay(now);
  const Y = addDays(D, -1);
  const today = daySignal(signal, now, D, false);
  const events: RampEvent[] = [];
  const refusing = today !== null && today.lost >= RAMP.lostStop;
  const brake = (stoppedOn: string | null): RampHold =>
    stoppedOn === D ? 'stopped' : today !== null && (today.recent ?? 0) >= RAMP.recentPause ? 'paused' : null;
  const facts = (state: RampState, hold: RampHold, decision: string | null, why: string[] = []) => ({
    setting,
    ceiling,
    limit: state.limit,
    day: D,
    known: today !== null,
    today,
    yesterday: daySignal(signal, now, Y, false),
    sentYesterday,
    hold,
    decision,
    ...(why.length > 0 ? { why } : {}),
    judged: state.judged,
    changedAt: new Date(state.changedAt).toISOString(),
    holdUntil: state.holdUntil,
  });

  // A state days ahead of the clock is damage, not a clock set back: it would hold its limit for good.
  // It starts again, like one that cannot be read.
  const ahead = (day: string | null, most: number) => day !== null && day > addDays(D, most);
  const s = input.state;
  const damaged = s !== null && (ahead(s.judged, AHEAD_DAYS) || ahead(s.stoppedOn, AHEAD_DAYS) || ahead(s.holdUntil, RAMP.holdDays + AHEAD_DAYS) || s.changedAt > now + AHEAD_DAYS * DAY_MS);
  if (damaged) events.push({ msg: 'Gmail ramp: the stored state is from days ahead; starting again', fields: { day: D, judged: s.judged } });
  // A clock behind what is stored: nothing is judged and nothing is written, whatever Gmail is doing.
  // The brakes still act for this check.
  const stored = damaged ? null : s;
  if (stored && (D <= stored.judged || now < stored.changedAt || (stored.stoppedOn !== null && D < stored.stoppedOn))) {
    const hold = refusing ? 'stopped' : brake(stored.stoppedOn);
    events.push({ msg: 'Gmail ramp: the clock is behind the stored state; nothing is decided', fields: { day: D, judged: stored.judged } });
    if (hold) events.push({ msg: 'Gmail ramp: Gmail is refusing; alerts to Gmail wait this check', fields: { hold, today } });
    return { state: stored, changed: false, limit: stored.limit, hold, day: D, events, facts: facts(stored, hold, 'clock behind') };
  }

  let state: RampState;
  if (!stored) {
    // The first start, or state that was lost: from the owner's number, yesterday taken as judged.
    state = { from: setting, limit: setting, changedAt: now, judged: Y, stoppedOn: null, holdUntil: null };
    events.push({ msg: 'Gmail ramp: started from the setting', fields: { limit: setting, ceiling } });
  } else if (stored.from !== setting) {
    // The owner's number wins. What Gmail did is kept: a stop pulled today stays pulled, a hold runs out.
    state = { ...stored, from: setting, limit: setting, changedAt: now, judged: stored.judged > Y ? stored.judged : Y };
    events.push({ msg: 'Gmail ramp: the setting changed; starting again from it', fields: { was: stored.limit, limit: setting } });
  } else {
    state = { ...stored };
  }

  // Yesterday is judged once, when its counts are final.
  let decision: string | null = null;
  const why: string[] = [];
  if (Y > state.judged) {
    const y = daySignal(signal, now, Y, true);
    if (!y) {
      decision = 'not known';
      if (now >= dayStart(Y) + DAY_MS + RAMP.quietMs) {
        events.push({ msg: "Gmail ramp: yesterday's numbers are not known; the limit stays", fields: { yesterday: Y, limit: state.limit } });
      }
    } else {
      const was = state.limit;
      const numbers = { yesterday: Y, was, sentYesterday, ...y };
      if (y.lost >= RAMP.lostStop) {
        state.limit = Math.floor((was * RAMP.lowerPct) / 100);
        state.changedAt = now;
        state.holdUntil = addDays(D, RAMP.holdDays + 1);
        decision = 'lowered';
        events.push({ msg: 'Gmail ramp: Gmail kept refusing yesterday; the limit is lowered', fields: { ...numbers, limit: state.limit, holdUntil: state.holdUntil } });
      } else {
        if (y.refused > 0 || y.lost > 0) why.push('Gmail refused some');
        if (state.stoppedOn === Y) why.push('stopped yesterday');
        if (sentYesterday * 10 < was * RAMP.usedTenths) why.push('the limit was not used');
        if (y.sent * 10 < sentYesterday * RAMP.takenTenths) why.push('Gmail took too few');
        if (!y.covered) why.push('the mail log was not covered');
        if (state.judged !== addDays(Y, -1)) why.push('a day went unjudged');
        if (state.changedAt > dayStart(Y) + RAMP.settledMs) why.push('the limit changed too recently');
        if (state.holdUntil !== null && D < state.holdUntil) why.push('held after a lowering');
        if (was >= ceiling) why.push('at the ceiling');
        if (why.length === 0) {
          state.limit = Math.min(ceiling, Math.ceil((was * RAMP.raisePct) / 100));
          state.changedAt = now;
          decision = 'raised';
          events.push({ msg: 'Gmail ramp: yesterday used the limit and Gmail refused nothing; the limit is raised', fields: { ...numbers, limit: state.limit, ceiling } });
        } else {
          decision = 'stays';
        }
      }
      state.judged = Y;
    }
  }

  // Gmail keeps refusing today: no more to Gmail until its day ends. Stored, so it holds without the file.
  if (refusing && state.stoppedOn !== D) {
    state.stoppedOn = D;
    events.push({ msg: 'Gmail ramp: Gmail keeps refusing; alerts to Gmail stop until its day ends', fields: { day: D, today } });
  }
  const hold = brake(state.stoppedOn);
  if (hold === 'paused') events.push({ msg: 'Gmail ramp: Gmail is refusing; alerts to Gmail wait this check', fields: { hold, today } });
  const changed = !stored || JSON.stringify(stored) !== JSON.stringify(state);
  return { state, changed, limit: state.limit, hold, day: D, events, facts: facts(state, hold, decision, why) };
}

/** Writes the state only if it is still what this run read (or still missing): two runs never both decide. */
export const RAMP_WRITE: ScriptDef = {
  name: 'gmail-ramp-write',
  lua: `#!lua
local cur = redis.call('GET', KEYS[1])
if ARGV[1] == '0' then
  if cur then return 'lost' end
elseif cur ~= ARGV[2] then
  return 'lost'
end
redis.call('SET', KEYS[1], ARGV[3])
return 'ok'`,
};

export interface GmailLimitNow {
  /** The most alerts to Gmail today; null: no such limit. */
  limit: number | null;
  /** With the ramp on: the Gmail day this run began in, and the brake it works with. */
  ramp: { day: string; hold: RampHold } | null;
  facts: Record<string, unknown> | null;
}

/**
 * This run's Gmail limit. Without GMAIL_DAILY_LIMIT_MAX it is the setting, as it always was. With it, the
 * ramp decides (decide above) and its state is kept in Valkey. A failure here never fails the run: the
 * limit is then what is stored, or the owner's number, and a stop already pulled today still holds.
 */
export async function gmailLimitNow(
  kv: Kv,
  set: { gmailDailyLimit: number | null; gmailDailyLimitMax: number | null },
  log: Logger,
  now: number,
  readSignal: () => Promise<string | null>,
): Promise<GmailLimitNow> {
  const setting = set.gmailDailyLimit;
  const ceiling = set.gmailDailyLimitMax;
  if (setting === null || ceiling === null) {
    if (ceiling !== null) log.warn('GMAIL_DAILY_LIMIT_MAX is set without GMAIL_DAILY_LIMIT; it does nothing');
    // The ramp is off: its state goes, so turning it on again starts afresh.
    await kv.write([{ op: 'del', key: K.gmailRamp }]).catch((err) => log.warn('Gmail ramp: its state was not deleted', { err: err as Error }));
    return { limit: setting, ramp: null, facts: null };
  }
  const day = gmailDay(now);
  // What this run has learnt so far, for the fallback below.
  let read: RampState | null = null;
  let hold: RampHold = null;
  try {
    if (ceiling < setting) log.warn('GMAIL_DAILY_LIMIT_MAX is below GMAIL_DAILY_LIMIT; the limit will not rise', { limit: setting, ceiling });
    let counted = 0;
    let signal: Signal | null = null;
    // Twice at most: when another run stored its decision between this one's read and write, this one
    // decides again from what that run stored (its own counts may be newer, the owner's number too).
    for (const attempt of [1, 2]) {
      // The state first: if anything after it fails, the fallback below still knows the stored limit.
      const raw = await kv.get(K.gmailRamp);
      read = parseState(raw);
      if (raw !== null && !read) log.warn('Gmail ramp: the stored state cannot be read; starting again');
      if (attempt === 1) {
        counted = Number((await kv.get(K.gmailSentToday(gmailDay(now - DAY_MS)))) ?? 0);
        signal = parseSignal(await readSignal().catch(() => null));
      }
      const d = decide({ state: read, setting, ceiling, now, signal, sentYesterday: isCount(counted) ? counted : 0 });
      hold = d.hold;
      if (d.changed && (await kv.script(RAMP_WRITE, [K.gmailRamp], [raw === null ? '0' : '1', raw ?? '', JSON.stringify(d.state)])) !== 'ok') {
        log.warn('Gmail ramp: another run decided first', { attempt });
        continue;
      }
      for (const e of d.events) log.warn(e.msg, e.fields);
      return { limit: d.limit, ramp: { day, hold }, facts: d.facts };
    }
    throw new Error('the state changed under two decisions');
  } catch (err) {
    log.warn('Gmail ramp failed this run; the limit stays', { err: err as Error });
    // From what was learnt before it failed: the stored limit unless the owner's number has changed, a
    // stop pulled today, and the brake this run's own counts called for.
    return { limit: read && read.from === setting ? read.limit : setting, ramp: { day, hold: read?.stoppedOn === day ? 'stopped' : hold }, facts: null };
  }
}
