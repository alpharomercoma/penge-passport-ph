// One checker run: `node dist/check.mjs`, started by a systemd timer.
// Exit codes: 0 done (or another run was in progress), 1 crashed, 3 the scan
// failed its health checks (nothing was emailed).
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { NAME, PengePassportPH, VERSION } from 'penge-passport-ph';
import { ABROAD_REQUESTS_PER_HOUR, abroadStateDir, SCAN_REQUESTS_PER_HOUR, scanStateDir } from './budget.ts';
import { runCheck } from './checker.ts';
import { deviceLimitsNow, limitsNotice } from './devices/capacity.ts';
import { webPushTransport } from './devices/transport.ts';
import { loadConfig, requireR2 } from './config.ts';
import { connectRedis } from './kv.ts';
import { GMAIL_SIGNAL_FILE, type GmailLimitNow, gmailLimitNow } from './gmail-ramp.ts';
import { log } from './log.ts';
import { mailLimitNow } from './mail-limit.ts';
import { createMailer } from './mailer.ts';
import { r2Sink } from './r2.ts';
import { noteLost } from './record.ts';
import { createStats } from './stats.ts';
import { createUpstreamFetch, describeUpstream, fileKeeper } from './upstream.ts';

const config = loadConfig();
const r2 = requireR2(config);
const kv = await connectRedis(config.redisUrl, (err) => log.error('redis', { err }));
const mailer = createMailer(config, log);
// passport.gov.ph through a browser-like client and a proxy when server.env says so (upstream.ts).
// Each run keeps the exit and profile the runs before used, for up to an hour while they are not refused (upstream.ts).
const upstreamFetch = await createUpstreamFetch(config.upstream, {
  onRotate: (info) => log.warn('upstream: new exit', info),
  onStart: (info) => log.info('upstream: this run', info),
  keep: fileKeeper(join(config.stateDir, 'upstream-exit.json')),
});
log.info('upstream', { via: describeUpstream(config.upstream) });
// Scans have their own budget, apart from what visitors ask for (budget.ts).
// One is ~45 requests at the package's default pace, 3 s apart.
const upstream = new PengePassportPH({
  stateDir: scanStateDir(config.stateDir),
  maxRequestsPerHour: SCAN_REQUESTS_PER_HOUR,
  maxWaitMs: 120_000,
  ...(config.publicBaseUrl ? { contact: config.publicBaseUrl } : {}),
  ...(upstreamFetch ? { fetch: upstreamFetch } : {}),
});
// Posts abroad: their own budget and limiter, so they can never slow the scans at home.
const abroad = new PengePassportPH({
  stateDir: abroadStateDir(config.stateDir),
  maxRequestsPerHour: ABROAD_REQUESTS_PER_HOUR,
  maxWaitMs: 60_000,
  ...(config.publicBaseUrl ? { contact: config.publicBaseUrl } : {}),
  ...(upstreamFetch ? { fetch: upstreamFetch } : {}),
});

try {
  // With a rate per subscriber, the limit grows with them, up to MAIL_DAILY_LIMIT (mail-limit.ts).
  const mailLimit = await mailLimitNow(kv, config, log);
  // The Gmail limit, which raises itself when GMAIL_DAILY_LIMIT_MAX says how far (gmail-ramp.ts). The run
  // decides it once it holds the checker's lock; a run that skips for another decides nothing.
  const gmail: { decided: GmailLimitNow | null } = { decided: null };
  const report = await runCheck({
    kv,
    upstream,
    abroad,
    // Every post abroad in this run, due or not (deploy/README.md: a sweep by hand).
    abroadSweep: process.env.PENGE_ABROAD_SWEEP === '1',
    // Records a full spool drops are noted as lost, for the next record to name.
    sink: r2Sink({ ...r2, spoolDir: config.spoolDir, log, onDropped: (keys) => noteLost(kv, keys) }),
    mailer,
    keys: config.keys,
    log,
    publicBaseUrl: config.publicBaseUrl ?? 'http://localhost:8787',
    mailDailyLimit: mailLimit.limit,
    devices: { mode: config.push.mode, transport: config.push.vapid ? webPushTransport(config.push.vapid) : null },
    // The report's ceilings, as this run reads them (none if Valkey's memory cannot be read).
    ...(await deviceLimitsNow(kv, config.devices).then((l) => {
      const n = l && limitsNotice(config.devices, l);
      if (n) log.warn(n.msg, n.fields);
      return l ? { deviceLimits: l.limits } : {};
    })),
    alertsPerSubscriberPerDay: config.alertsPerSubscriberPerDay,
    gmailDailyLimit: config.gmailDailyLimit,
    resolveGmailLimit: async () => (gmail.decided = await gmailLimitNow(kv, config, log, Date.now(), () => readFile(GMAIL_SIGNAL_FILE, 'utf8'))),
    client: `${NAME}@${VERSION}`,
    stats: createStats(kv, log),
    statsEmail: config.statsEmail,
  });
  log.info('check finished', { ...report, mail: config.mailMode, mailLimit, gmailLimit: gmail.decided ? gmail.decided.limit : config.gmailDailyLimit, ...(gmail.decided?.facts ? { gmailRamp: gmail.decided.facts } : {}) });
  process.exitCode = report.skipped || report.healthy ? 0 : 3;
} catch (err) {
  log.error('check crashed', { err: err as Error });
  process.exitCode = 1;
} finally {
  mailer.close();
  await kv.close().catch(() => {});
}
