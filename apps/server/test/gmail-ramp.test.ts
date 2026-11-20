import { describe, expect, it } from 'vitest';
import { K } from '../src/keys.ts';
import type { Kv } from '../src/kv.ts';
import { type DaySignal, daySignal, decide, gmailLimitNow, parseSignal, parseState, RAMP_WRITE, type RampState, type Signal } from '../src/gmail-ramp.ts';
import { MemoryKv, recordingLog } from './helpers.ts';

const ms = (iso: string) => Date.parse(iso);
const NOW = ms('2026-11-21T03:02:00Z'); // Gmail day 21 Nov, 52 minutes old: yesterday is 20 Nov
const clean: DaySignal = { sent: 2600, refused: 0, lost: 0, covered: true };
const quiet: DaySignal = { sent: 10, refused: 0, lost: 0, covered: true, recent: 0 };
/** The script's file, read two minutes before the check. */
const signalAt = (now: number, yesterday: DaySignal | null, today: DaySignal | null = quiet): Signal => {
  const d = (offset: number) => new Date(now - 130 * 60_000 + offset * 86_400_000).toISOString().slice(0, 10);
  return { at: now / 1000 - 120, days: { ...(yesterday ? { [d(-1)]: yesterday } : {}), ...(today ? { [d(0)]: today } : {}) } };
};
const state = (over: Partial<RampState> = {}): RampState => ({
  from: 2520,
  limit: 2520,
  changedAt: ms('2026-11-19T12:00:00Z'),
  judged: '2026-11-19',
  stoppedOn: null,
  holdUntil: null,
  ...over,
});
const base = (over: Partial<Parameters<typeof decide>[0]> = {}) => ({ state: state(), setting: 2520, ceiling: 4000, now: NOW, signal: signalAt(NOW, clean), sentYesterday: 2500, ...over });

describe('the Gmail ramp: the rule', () => {
  it('raises the limit a tenth after a day that used it with nothing refused', () => {
    const d = decide(base());
    expect(d).toMatchObject({ limit: 2772, changed: true, hold: null, day: '2026-11-21' });
    expect(d.state).toEqual(state({ limit: 2772, changedAt: NOW, judged: '2026-11-20' }));
    expect(d.events.map((e) => e.msg)).toEqual(['Gmail ramp: yesterday used the limit and Gmail refused nothing; the limit is raised']);
    expect(d.facts).toMatchObject({ decision: 'raised', limit: 2772, setting: 2520, ceiling: 4000, known: true });
  });

  it('raises on each of two days running, each from a whole day at the limit before', () => {
    const first = decide(base());
    const next = NOW + 86_400_000;
    const second = decide(base({ state: first.state, now: next, signal: signalAt(next, { ...clean, sent: 2800 }), sentYesterday: 2700 }));
    expect(second.limit).toBe(3050);
    expect(second.state.judged).toBe('2026-11-21');
  });

  it('does not raise twice from one day at the old limit when a decision came late', () => {
    // The raise came at 03:12, past the day's first hour: the 21st is not evidence for 2,772.
    const late = ms('2026-11-21T03:12:00Z');
    const first = decide(base({ now: late, signal: signalAt(late, clean) }));
    expect(first.limit).toBe(2772);
    const day22 = ms('2026-11-22T03:02:00Z');
    // 2,520 went out on the 21st: over nine tenths of 2,772, but all of it could have gone at 2,520.
    const second = decide(base({ state: first.state, now: day22, signal: signalAt(day22, clean), sentYesterday: 2520 }));
    expect(second.limit).toBe(2772);
    expect(second.facts).toMatchObject({ decision: 'stays', why: ['the limit changed too recently'] });
    const day23 = ms('2026-11-23T03:02:00Z');
    expect(decide(base({ state: second.state, now: day23, signal: signalAt(day23, clean), sentYesterday: 2700 })).limit).toBe(3050);
  });

  it('stops at the ceiling', () => {
    const d = decide(base({ state: state({ from: 2520, limit: 3691 }), sentYesterday: 3600, signal: signalAt(NOW, { ...clean, sent: 3700 }) }));
    expect(d.limit).toBe(4000);
    const next = NOW + 86_400_000;
    const again = decide(base({ state: d.state, now: next, sentYesterday: 3990, signal: signalAt(next, { ...clean, sent: 4050 }) }));
    expect(again.limit).toBe(4000);
    expect(again.facts).toMatchObject({ decision: 'stays', why: ['at the ceiling'] });
  });

  it.each<[string, Partial<Parameters<typeof decide>[0]>, string]>([
    ['the day was under nine tenths used', { sentYesterday: 2267 }, 'the limit was not used'],
    ['Gmail took under nine tenths of what was counted', { signal: signalAt(NOW, { ...clean, sent: 2249 }) }, 'Gmail took too few'],
    ['one message was refused', { signal: signalAt(NOW, { ...clean, refused: 1 }) }, 'Gmail refused some'],
    ['the mail log was not covered', { signal: signalAt(NOW, { ...clean, covered: false }) }, 'the mail log was not covered'],
    ['the stop was pulled yesterday', { state: state({ stoppedOn: '2026-11-20' }) }, 'stopped yesterday'],
    ['the limit changed today', { state: state({ changedAt: NOW - 60_000 }) }, 'the limit changed too recently'],
    ['the owner set the number yesterday evening', { state: state({ changedAt: ms('2026-11-20T20:00:00Z') }) }, 'the limit changed too recently'],
    ['a hold is running', { state: state({ holdUntil: '2026-11-22' }) }, 'held after a lowering'],
    ['the ceiling is below the limit', { ceiling: 2000 }, 'at the ceiling'],
  ])('does not raise when %s', (_name, over, reason) => {
    const d = decide(base(over));
    expect(d.limit).toBe(2520);
    expect(d.state.judged).toBe('2026-11-20');
    expect(d.facts).toMatchObject({ decision: 'stays', why: [reason] });
    expect(d.events).toEqual([]);
  });

  it('raises when the day reached exactly nine tenths, and when the limit changed just inside the first hour', () => {
    expect(decide(base({ sentYesterday: 2268, signal: signalAt(NOW, { ...clean, sent: 2042 }) })).limit).toBe(2772);
    expect(decide(base({ state: state({ changedAt: ms('2026-11-20T03:10:00Z') }) })).limit).toBe(2772);
    expect(decide(base({ state: state({ changedAt: ms('2026-11-20T03:10:00.001Z') }) })).limit).toBe(2520);
    expect(decide(base({ state: state({ holdUntil: '2026-11-21' }) })).limit).toBe(2772);
  });

  it.each<[string, Signal | null]>([
    ['there is no file', null],
    ['the file is 21 minutes old', { ...signalAt(NOW, clean), at: NOW / 1000 - 21 * 60 }],
    ['the file is from the future', { ...signalAt(NOW, clean), at: NOW / 1000 + 1 }],
    ['the file does not hold yesterday', signalAt(NOW, null)],
  ])('judges nothing and keeps the limit when %s', (_name, signal) => {
    const d = decide(base({ signal }));
    expect(d).toMatchObject({ limit: 2520, changed: false });
    expect(d.state.judged).toBe('2026-11-19');
    expect(d.facts).toMatchObject({ decision: 'not known' });
    // Not worth a warning yet: yesterday ended 52 minutes ago.
    expect(d.events).toEqual([]);
    const later = ms('2026-11-21T03:12:00Z');
    const shifted = signal && { ...signal, at: signal.at + 600 };
    expect(decide(base({ now: later, signal: shifted })).events.map((e) => e.msg)).toEqual(["Gmail ramp: yesterday's numbers are not known; the limit stays"]);
  });

  it('waits until yesterday\'s numbers are final: 45 minutes after it ended', () => {
    const early = ms('2026-11-21T02:52:00Z');
    const at = (iso: string) => ({ ...signalAt(early, clean), at: ms(iso) / 1000 });
    expect(decide(base({ now: early, signal: at('2026-11-21T02:50:00Z') }))).toMatchObject({ limit: 2520, changed: false });
    expect(decide(base({ now: ms('2026-11-21T02:56:00Z'), signal: at('2026-11-21T02:54:59Z') })).limit).toBe(2520);
    expect(decide(base({ now: ms('2026-11-21T02:56:00Z'), signal: at('2026-11-21T02:55:00Z') })).limit).toBe(2772);
  });

  it('lowers the limit a tenth when Gmail kept refusing, and holds it for the 3 Gmail days after', () => {
    const d = decide(base({ signal: signalAt(NOW, { ...clean, refused: 40, lost: 10 }) }));
    expect(d.limit).toBe(2268);
    expect(d.state).toEqual(state({ limit: 2268, changedAt: NOW, judged: '2026-11-20', holdUntil: '2026-11-25' }));
    expect(d.facts).toMatchObject({ decision: 'lowered' });
    const nine = decide(base({ signal: signalAt(NOW, { ...clean, refused: 40, lost: 9 }) }));
    expect(nine.limit).toBe(2520);
    expect(nine.facts).toMatchObject({ decision: 'stays', why: ['Gmail refused some'] });
    // Held on the 22nd, 23rd and 24th; the 25th may raise.
    let s = d.state;
    for (const [day, limit] of [['22', 2268], ['23', 2268], ['24', 2268], ['25', 2495]] as const) {
      const now = ms(`2026-11-${day}T03:02:00Z`);
      const next = decide(base({ state: s, now, signal: signalAt(now, clean), sentYesterday: 2200 }));
      expect(next.limit).toBe(limit);
      s = next.state;
    }
  });

  it('never raises by lowering, and leaves a limit of none at none', () => {
    const lost = signalAt(NOW, { ...clean, lost: 10 });
    expect(decide(base({ state: state({ from: 0, limit: 0 }), setting: 0, signal: lost, sentYesterday: 0 })).limit).toBe(0);
    expect(decide(base({ state: state({ from: 50, limit: 50 }), setting: 50, signal: lost })).limit).toBe(45);
    expect(decide(base({ state: state({ from: 1, limit: 1 }), setting: 1, signal: lost })).limit).toBe(0);
    // A clean day "raises" none to none.
    const zero = decide(base({ state: state({ from: 0, limit: 0 }), setting: 0, sentYesterday: 0, signal: signalAt(NOW, { ...clean, sent: 0 }) }));
    expect(zero.limit).toBe(0);
  });

  it('judges a day once', () => {
    const first = decide(base());
    const again = decide(base({ state: first.state, now: NOW + 600_000, signal: signalAt(NOW + 600_000, clean) }));
    expect(again).toMatchObject({ limit: 2772, changed: false });
    expect(again.events).toEqual([]);
  });

  it('cannot raise from a day whose day before went unjudged, and can again the day after', () => {
    const skipped = decide(base({ state: state({ judged: '2026-11-18' }) }));
    expect(skipped.limit).toBe(2520);
    expect(skipped.state.judged).toBe('2026-11-20');
    expect(skipped.facts).toMatchObject({ why: ['a day went unjudged'] });
    // It can still lower.
    expect(decide(base({ state: state({ judged: '2026-11-18' }), signal: signalAt(NOW, { ...clean, lost: 12 }) })).limit).toBe(2268);
    const next = NOW + 86_400_000;
    expect(decide(base({ state: skipped.state, now: next, signal: signalAt(next, clean) })).limit).toBe(2772);
  });

  it('starts again from the owner\'s number when it changes, keeping what Gmail did', () => {
    const d = decide(base({ setting: 3000, state: state({ limit: 2268, stoppedOn: '2026-11-21', holdUntil: '2026-11-25' }) }));
    expect(d.limit).toBe(3000);
    expect(d.state).toEqual({ from: 3000, limit: 3000, changedAt: NOW, judged: '2026-11-20', stoppedOn: '2026-11-21', holdUntil: '2026-11-25' });
    expect(d.hold).toBe('stopped');
    expect(d.events.map((e) => e.msg)).toEqual(['Gmail ramp: the setting changed; starting again from it']);
    // Lowered by the owner: the same.
    expect(decide(base({ setting: 2000 })).limit).toBe(2000);
  });

  it('leaves a limit above a lowered ceiling where it is', () => {
    const d = decide(base({ state: state({ limit: 3691 }), ceiling: 3000, sentYesterday: 3600, signal: signalAt(NOW, { ...clean, sent: 3700 }) }));
    expect(d.limit).toBe(3691);
  });

  it('starts from the setting when there is no state, with yesterday taken as judged', () => {
    const d = decide(base({ state: null }));
    expect(d).toMatchObject({ limit: 2520, changed: true, hold: null });
    expect(d.state).toEqual({ from: 2520, limit: 2520, changedAt: NOW, judged: '2026-11-20', stoppedOn: null, holdUntil: null });
    expect(d.events.map((e) => e.msg)).toEqual(['Gmail ramp: started from the setting']);
  });

  it('decides and writes nothing when the clock is behind the stored state, even while Gmail refuses', () => {
    const back = ms('2026-11-20T03:02:00Z');
    const stored = state({ judged: '2026-11-20', changedAt: ms('2026-11-21T03:02:00Z'), stoppedOn: '2026-11-21' });
    const d = decide(base({ state: stored, now: back, setting: 3000, signal: signalAt(back, clean, { ...quiet, lost: 10 }) }));
    expect(d).toMatchObject({ changed: false, limit: 2520, hold: 'stopped' });
    expect(d.state).toBe(stored);
    expect(decide(base({ state: stored, now: back, signal: signalAt(back, clean) })).hold).toBeNull();
    expect(decide(base({ state: stored, now: back, signal: signalAt(back, clean, { ...quiet, recent: 10 }) })).hold).toBe('paused');
  });

  it('pauses for one check while Gmail is refusing, and stores nothing', () => {
    const d = decide(base({ state: state({ judged: '2026-11-20' }), signal: signalAt(NOW, clean, { ...quiet, refused: 12, recent: 10 }) }));
    expect(d).toMatchObject({ hold: 'paused', changed: false, limit: 2520 });
    expect(d.events.map((e) => e.msg)).toEqual(['Gmail ramp: Gmail is refusing; alerts to Gmail wait this check']);
    expect(decide(base({ state: state({ judged: '2026-11-20' }), signal: signalAt(NOW, clean, { ...quiet, recent: 9 }) })).hold).toBeNull();
  });

  it('stops for the rest of Gmail\'s day when refused messages are lost, with or without the file after', () => {
    const d = decide(base({ state: state({ judged: '2026-11-20' }), signal: signalAt(NOW, clean, { ...quiet, refused: 30, lost: 10, recent: 12 }) }));
    expect(d).toMatchObject({ hold: 'stopped', changed: true, limit: 2520 });
    expect(d.state.stoppedOn).toBe('2026-11-21');
    expect(d.events.map((e) => e.msg)).toEqual(['Gmail ramp: Gmail keeps refusing; alerts to Gmail stop until its day ends']);
    const later = decide(base({ state: d.state, now: NOW + 3600_000, signal: null }));
    expect(later).toMatchObject({ hold: 'stopped', changed: false });
    expect(later.events).toEqual([]);
    // The next Gmail day begins without it, and that day's judgement lowers the limit.
    const next = ms('2026-11-22T03:02:00Z');
    const after = decide(base({ state: d.state, now: next, signal: signalAt(next, { ...clean, refused: 30, lost: 25 }) }));
    expect(after).toMatchObject({ hold: null, limit: 2268 });
    // Yesterday's stop alone forbids a raise, whatever the counts say.
    expect(decide(base({ state: d.state, now: next, signal: signalAt(next, clean) })).limit).toBe(2520);
  });

  it('takes a day\'s counts as known only from a fresh file', () => {
    const s = signalAt(NOW, clean);
    expect(daySignal(s, NOW, '2026-11-20', false)).toEqual(clean);
    expect(daySignal(s, NOW + 18 * 60_000, '2026-11-20', false)).toEqual(clean);
    expect(daySignal(s, NOW + 18 * 60_000 + 1, '2026-11-20', false)).toBeNull();
    expect(daySignal(s, NOW, '2026-11-18', false)).toBeNull();
    expect(daySignal(null, NOW, '2026-11-20', false)).toBeNull();
  });

  it('reads only a file and a state that are whole', () => {
    const example = '{"at": 1795143600, "days": {"2026-11-19": {"sent": 2274, "refused": 0, "lost": 0, "covered": true}, "2026-11-20": {"sent": 804, "refused": 0, "lost": 0, "covered": true, "recent": 0}}}';
    expect(parseSignal(example)).toEqual(JSON.parse(example));
    expect(parseSignal('{"at": 1, "days": {}}')).toEqual({ at: 1, days: {} });
    const day = { sent: 1, refused: 0, lost: 0, covered: true };
    for (const bad of [
      null,
      '',
      'not json',
      '[]',
      '{"days": {}}',
      '{"at": "1795143600", "days": {}}',
      '{"at": 1.5, "days": {}}',
      '{"at": 1, "days": []}',
      '{"at": 1, "days": null}',
      JSON.stringify({ at: 1, days: { yesterday: day } }),
      JSON.stringify({ at: 1, days: { '2026-11-19': { ...day, sent: '12' } } }),
      JSON.stringify({ at: 1, days: { '2026-11-19': { ...day, lost: -1 } } }),
      JSON.stringify({ at: 1, days: { '2026-11-19': { ...day, refused: 1.5 } } }),
      JSON.stringify({ at: 1, days: { '2026-11-19': { ...day, covered: 'yes' } } }),
      JSON.stringify({ at: 1, days: { '2026-11-19': { ...day, recent: null } } }),
      JSON.stringify({ at: 1, days: { '2026-11-19': null } }),
    ]) {
      expect(parseSignal(bad)).toBeNull();
    }
    expect(parseState(JSON.stringify(state()))).toEqual(state());
    expect(parseState(JSON.stringify(state({ stoppedOn: '2026-11-20', holdUntil: '2026-11-25' })))).toEqual(state({ stoppedOn: '2026-11-20', holdUntil: '2026-11-25' }));
    for (const bad of [null, '', '{}', 'null', JSON.stringify({ ...state(), limit: '2520' }), JSON.stringify({ ...state(), judged: 'yesterday' }), JSON.stringify({ ...state(), stoppedOn: 5 }), JSON.stringify({ ...state(), holdUntil: undefined }), JSON.stringify({ ...state(), changedAt: -1 }), JSON.stringify({ ...state(), changedAt: Number.MAX_SAFE_INTEGER }), JSON.stringify({ ...state(), from: null })]) {
      expect(parseState(bad)).toBeNull();
    }
  });
});

describe('the Gmail ramp: one run', () => {
  const on = { gmailDailyLimit: 2520, gmailDailyLimitMax: 4000 };
  const file = (now: number, yesterday: DaySignal | null = clean, today: DaySignal | null = quiet) => async () => JSON.stringify(signalAt(now, yesterday, today));
  const world = async (stored: RampState | string | null = state(), counted: string | null = '2500') => {
    const kv = new MemoryKv(() => NOW);
    if (stored !== null) await kv.set(K.gmailRamp, typeof stored === 'string' ? stored : JSON.stringify(stored));
    if (counted !== null) await kv.set(K.gmailSentToday('2026-11-20'), counted);
    const { log, lines } = recordingLog();
    return { kv, log, lines };
  };

  it('is the setting, with no state kept, while the ramp is off', async () => {
    const w = await world();
    expect(await gmailLimitNow(w.kv, { gmailDailyLimit: 2520, gmailDailyLimitMax: null }, w.log, NOW, file(NOW))).toEqual({ limit: 2520, ramp: null, facts: null });
    expect(await w.kv.get(K.gmailRamp)).toBeNull();
    expect(w.lines).toEqual([]);
    expect(await gmailLimitNow(w.kv, { gmailDailyLimit: null, gmailDailyLimitMax: null }, w.log, NOW, file(NOW))).toEqual({ limit: null, ramp: null, facts: null });
    expect(await gmailLimitNow(w.kv, { gmailDailyLimit: null, gmailDailyLimitMax: 4000 }, w.log, NOW, file(NOW))).toEqual({ limit: null, ramp: null, facts: null });
    expect(w.lines).toEqual([expect.stringContaining('GMAIL_DAILY_LIMIT_MAX is set without GMAIL_DAILY_LIMIT')]);
  });

  it('starts from the setting and stores it', async () => {
    const w = await world(null);
    const r = await gmailLimitNow(w.kv, on, w.log, NOW, file(NOW));
    expect(r).toMatchObject({ limit: 2520, ramp: { day: '2026-11-21', hold: null } });
    expect(parseState(await w.kv.get(K.gmailRamp))).toEqual({ from: 2520, limit: 2520, changedAt: NOW, judged: '2026-11-20', stoppedOn: null, holdUntil: null });
    expect(w.lines).toEqual([expect.stringContaining('started from the setting')]);
  });

  it('raises, stores the new limit, and does not raise again on the next run', async () => {
    const w = await world();
    const r = await gmailLimitNow(w.kv, on, w.log, NOW, file(NOW));
    expect(r).toMatchObject({ limit: 2772, ramp: { day: '2026-11-21', hold: null }, facts: { decision: 'raised' } });
    expect(parseState(await w.kv.get(K.gmailRamp))!.limit).toBe(2772);
    expect(w.lines).toHaveLength(1);
    const again = await gmailLimitNow(w.kv, on, w.log, NOW + 600_000, file(NOW + 600_000));
    expect(again.limit).toBe(2772);
    expect(w.lines).toHaveLength(1);
  });

  it('does not raise when yesterday\'s count is missing or not a number', async () => {
    for (const counted of [null, 'many', '-5']) {
      const w = await world(state(), counted);
      expect((await gmailLimitNow(w.kv, on, w.log, NOW, file(NOW))).limit).toBe(2520);
    }
  });

  it('starts again, with a warning, from a state it cannot read', async () => {
    const w = await world('{"limit": "lots"}');
    expect((await gmailLimitNow(w.kv, on, w.log, NOW, file(NOW))).limit).toBe(2520);
    expect(parseState(await w.kv.get(K.gmailRamp))).toMatchObject({ from: 2520, limit: 2520, judged: '2026-11-20' });
    expect(w.lines).toEqual([expect.stringContaining('cannot be read'), expect.stringContaining('started from the setting')]);
  });

  it('starts again from the owner\'s number when the stored time is one no date can hold', async () => {
    const w = await world(JSON.stringify(state({ limit: 0, changedAt: Number.MAX_SAFE_INTEGER })));
    expect(await gmailLimitNow(w.kv, on, w.log, NOW, file(NOW))).toMatchObject({ limit: 2520, ramp: { hold: null } });
    expect(parseState(await w.kv.get(K.gmailRamp))).toMatchObject({ from: 2520, limit: 2520, changedAt: NOW });
  });

  it('keeps the limit, with no brake, when the file is missing, unreadable or not the script\'s', async () => {
    for (const readSignal of [async () => null, async () => Promise.reject(new Error('EACCES')), async () => 'not json', async () => '{"at": "now", "days": {}}']) {
      const w = await world();
      expect(await gmailLimitNow(w.kv, on, w.log, NOW, readSignal)).toMatchObject({ limit: 2520, ramp: { day: '2026-11-21', hold: null } });
      expect(await w.kv.get(K.gmailRamp)).toBe(JSON.stringify(state()));
    }
  });

  it('holds a stop pulled today when the file is missing, and warns when the ceiling is below the limit', async () => {
    const w = await world(state({ judged: '2026-11-20', stoppedOn: '2026-11-21' }));
    expect(await gmailLimitNow(w.kv, { gmailDailyLimit: 2520, gmailDailyLimitMax: 2000 }, w.log, NOW, async () => null)).toMatchObject({ limit: 2520, ramp: { hold: 'stopped' } });
    expect(w.lines).toEqual([expect.stringContaining('GMAIL_DAILY_LIMIT_MAX is below GMAIL_DAILY_LIMIT')]);
  });

  /** A store that fails or interferes at one call. */
  const wrap = (kv: Kv, over: Partial<Kv>): Kv => new Proxy(kv, { get: (t, p) => (p in over ? (over as Record<PropertyKey, unknown>)[p] : Reflect.get(t, p).bind?.(t) ?? Reflect.get(t, p)) });

  it('never throws: after a failure the limit is what is stored, or the owner\'s new number, and a stop holds', async () => {
    const stored = state({ limit: 2268, judged: '2026-11-20', stoppedOn: '2026-11-21' });
    const w = await world(stored);
    const failingCounter = wrap(w.kv, { get: async (key: string) => (key === K.gmailSentToday('2026-11-20') ? Promise.reject(new Error('READONLY')) : w.kv.get(key)) });
    expect(await gmailLimitNow(failingCounter, on, w.log, NOW, file(NOW))).toEqual({ limit: 2268, ramp: { day: '2026-11-21', hold: 'stopped' }, facts: null });
    expect(await gmailLimitNow(failingCounter, { ...on, gmailDailyLimit: 3000 }, w.log, NOW, file(NOW))).toEqual({ limit: 3000, ramp: { day: '2026-11-21', hold: 'stopped' }, facts: null });
    expect(w.lines.every((l) => l.includes('Gmail ramp failed this run'))).toBe(true);
    // The write fails: the same.
    const w2 = await world();
    const failingWrite = wrap(w2.kv, { script: async () => Promise.reject(new Error('OOM')) });
    expect(await gmailLimitNow(failingWrite, on, w2.log, NOW, file(NOW))).toEqual({ limit: 2520, ramp: { day: '2026-11-21', hold: null }, facts: null });
    // Nothing can be read at all: the owner's number.
    const dead = wrap(w2.kv, { get: async () => Promise.reject(new Error('down')) });
    expect(await gmailLimitNow(dead, on, w2.log, NOW, file(NOW))).toEqual({ limit: 2520, ramp: { day: '2026-11-21', hold: null }, facts: null });
    // Off, and the state cannot be deleted: still the setting.
    const noWrite = wrap(w2.kv, { write: async () => Promise.reject(new Error('down')) });
    expect(await gmailLimitNow(noWrite, { gmailDailyLimit: 2520, gmailDailyLimitMax: null }, w2.log, NOW, file(NOW))).toEqual({ limit: 2520, ramp: null, facts: null });
  });

  it('changes nothing when another run decided first, and works with what that run stored', async () => {
    const w = await world();
    const theirs = state({ limit: 2772, changedAt: NOW - 1000, judged: '2026-11-20', stoppedOn: '2026-11-21' });
    // The other run writes between this run's read and its write.
    const raced = wrap(w.kv, {
      script: async (def, keys, args) => {
        await w.kv.set(K.gmailRamp, JSON.stringify(theirs));
        return w.kv.script(def, keys, args);
      },
    });
    // It decides again from what that run stored, and finds nothing left to change.
    expect(await gmailLimitNow(raced, on, w.log, NOW, file(NOW))).toMatchObject({ limit: 2772, ramp: { day: '2026-11-21', hold: 'stopped' }, facts: { decision: null } });
    expect(await w.kv.get(K.gmailRamp)).toBe(JSON.stringify(theirs));
    expect(w.lines).toEqual([expect.stringContaining('another run decided first')]);
  });

  it('keeps the brake its own counts call for when another run, with older counts, decided first', async () => {
    const theirs = state({ limit: 2772, changedAt: NOW - 1000, judged: '2026-11-20' }); // no stop: it read no refusals
    for (const [today, hold] of [[{ ...quiet, refused: 30, lost: 10, recent: 12 }, 'stopped'], [{ ...quiet, refused: 12, recent: 10 }, 'paused'], [quiet, null]] as const) {
      const w = await world();
      const raced = wrap(w.kv, {
        script: async (def, keys, args) => {
          await w.kv.set(K.gmailRamp, JSON.stringify(theirs));
          return w.kv.script(def, keys, args);
        },
      });
      expect(await gmailLimitNow(raced, on, w.log, NOW, file(NOW, clean, today))).toMatchObject({ limit: 2772, ramp: { day: '2026-11-21', hold } });
      // A stop is stored over the other run's state, so it holds when the file is gone; a pause never is.
      expect(await w.kv.get(K.gmailRamp)).toBe(JSON.stringify(hold === 'stopped' ? { ...theirs, stoppedOn: '2026-11-21' } : theirs));
      expect(await gmailLimitNow(w.kv, on, w.log, NOW + 600_000, async () => null)).toMatchObject({ limit: 2772, ramp: { hold: hold === 'stopped' ? 'stopped' : null } });
    }
  });

  it('keeps the owner\'s new number when a run with the old one decided first', async () => {
    const w = await world(state({ from: 5000, limit: 5500 }));
    const theirs = state({ from: 5000, limit: 5500, judged: '2026-11-20' });
    let first = true;
    const raced = wrap(w.kv, {
      script: async (def, keys, args) => {
        if (first) await w.kv.set(K.gmailRamp, JSON.stringify(theirs));
        first = false;
        return w.kv.script(def, keys, args);
      },
    });
    expect(await gmailLimitNow(raced, on, w.log, NOW, file(NOW))).toMatchObject({ limit: 2520 });
    expect(parseState(await w.kv.get(K.gmailRamp))).toMatchObject({ from: 2520, limit: 2520, judged: '2026-11-20' });
  });

  it('gives up after losing twice, keeping the stored limit and the brake its counts call for', async () => {
    const w = await world();
    let n = 0;
    const churn = wrap(w.kv, {
      script: async (def, keys, args) => {
        await w.kv.set(K.gmailRamp, JSON.stringify(state({ limit: 2600, changedAt: NOW - ++n })));
        return w.kv.script(def, keys, args);
      },
    });
    expect(await gmailLimitNow(churn, on, w.log, NOW, file(NOW, clean, { ...quiet, refused: 30, lost: 10 }))).toEqual({ limit: 2600, ramp: { day: '2026-11-21', hold: 'stopped' }, facts: null });
    expect(n).toBe(2);
    expect(w.lines.at(-1)).toContain('Gmail ramp failed this run');
  });

  it('keeps the brake its counts call for when the state cannot be written', async () => {
    for (const [today, hold] of [[{ ...quiet, refused: 30, lost: 10 }, 'stopped'], [{ ...quiet, recent: 10 }, 'paused']] as const) {
      const w = await world(null);
      const failingWrite = wrap(w.kv, { script: async () => Promise.reject(new Error('OOM')) });
      expect(await gmailLimitNow(failingWrite, on, w.log, NOW, file(NOW, clean, today))).toEqual({ limit: 2520, ramp: { day: '2026-11-21', hold }, facts: null });
    }
  });

  it('starts again from a state that is days ahead of the clock, which would otherwise hold its limit for good', async () => {
    for (const over of [{ judged: '9999-12-31' }, { stoppedOn: '9999-12-31' }, { holdUntil: '9999-12-31' }, { changedAt: 8.64e15 }, { judged: '2026-11-24' }, { holdUntil: '2026-11-27' }] as Partial<RampState>[]) {
      const w = await world(state({ limit: 0, ...over }));
      expect(await gmailLimitNow(w.kv, { ...on, gmailDailyLimit: 3000 }, w.log, NOW, file(NOW))).toMatchObject({ limit: 3000, ramp: { hold: null } });
      expect(parseState(await w.kv.get(K.gmailRamp))).toEqual({ from: 3000, limit: 3000, changedAt: NOW, judged: '2026-11-20', stoppedOn: null, holdUntil: null });
      expect(w.lines).toEqual([expect.stringContaining('from days ahead'), expect.stringContaining('started from the setting')]);
    }
    // Within two days it is a clock set back: nothing is decided.
    const w = await world(state({ limit: 0, judged: '2026-11-23' }));
    expect(await gmailLimitNow(w.kv, { ...on, gmailDailyLimit: 3000 }, w.log, NOW, file(NOW))).toMatchObject({ limit: 0 });
    // A hold that a lowering today would set is not damage.
    const held = await world(state({ judged: '2026-11-20', holdUntil: '2026-11-25' }));
    expect(await gmailLimitNow(held.kv, on, held.log, NOW, file(NOW))).toMatchObject({ limit: 2520 });
    expect(held.lines).toEqual([]);
  });

  it('writes the state only over what was read', async () => {
    const kv = new MemoryKv(() => NOW);
    expect(await kv.script(RAMP_WRITE, ['k'], ['0', '', 'first'])).toBe('ok');
    expect(await kv.script(RAMP_WRITE, ['k'], ['0', '', 'second'])).toBe('lost');
    expect(await kv.script(RAMP_WRITE, ['k'], ['1', 'other', 'second'])).toBe('lost');
    expect(await kv.get('k')).toBe('first');
    expect(await kv.script(RAMP_WRITE, ['k'], ['1', 'first', 'second'])).toBe('ok');
    expect(await kv.get('k')).toBe('second');
    expect(await kv.script(RAMP_WRITE, ['missing'], ['1', '', 'x'])).toBe('lost');
    expect(await kv.get('missing')).toBeNull();
  });
});
