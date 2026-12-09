// Setnel dead-man's-switch watchdog.
//
// Runs from GitHub Actions on its own schedule, independent of the Hub and the
// per-dashboard crons. It answers "is Setnel itself still alive?", the failure
// mode nothing else can catch (if the Hub is down or the heartbeat stops, no
// alert would ever fire). On a problem it pings Telegram DIRECTLY (not via the
// Hub), so it works even when the Hub is down.
//
// It pages on CHANGE, not on every run. A problem that is new gets one page at
// once. While it stays broken there is one reminder a day. When everything is
// healthy again there is one all-clear. An outage that lasts a week is 8
// messages, not 672. The state that makes this possible is one small JSON file
// the workflow restores before the run and saves after it.
//
// Plain Node (global fetch, node:fs), no dependencies, so it can't fail for the
// same reason the thing it watches might.

import { readFileSync, writeFileSync, mkdirSync, appendFileSync } from 'node:fs';
import { dirname } from 'node:path';

const STATUS_URL = process.env.SETNEL_STATUS_URL || 'https://setnel-hub.datumlabs.workers.dev/api/v1/status';
const STALE_MIN = Number(process.env.SETNEL_STALE_MIN || '20'); // dashboards ping every 5m
// A few old rows stuck in the dead-letter are not an emergency; a real delivery
// meltdown climbs fast, so only count a real backlog.
const DEADLETTER_MIN = Number(process.env.SETNEL_DEADLETTER_MIN || '20');
const REMIND_HOURS = Number(process.env.SETNEL_REMIND_HOURS || '24');
const STATE_FILE = process.env.WATCHDOG_STATE_FILE || '.watchdog/state.json';
const DRY_RUN = process.env.WATCHDOG_DRY_RUN === '1'; // print instead of sending (local testing)
const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const CHAT = process.env.TELEGRAM_CHAT_ID;

// A single cold start can push /api/v1/status past a tight timeout. One slow
// response is not an outage, so retry before concluding the Hub is unreachable.
const TIMEOUT_MS = Number(process.env.SETNEL_TIMEOUT_MS || '25000');
const ATTEMPTS = Number(process.env.SETNEL_RETRIES || '3');
const RETRY_DELAY_MS = Number(process.env.SETNEL_RETRY_DELAY_MS || '5000');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Send one Telegram message. Returns true only when it was delivered. */
async function tg(text) {
  if (DRY_RUN) { console.log('[dry run] would send:\n' + text); return true; }
  if (!TOKEN || !CHAT) { console.error('telegram not configured; would have sent:\n' + text); return false; }
  try {
    const r = await fetch(`https://api.telegram.org/bot${TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: CHAT, text: text.slice(0, 4000), disable_web_page_preview: true }),
    });
    if (!r.ok) console.error('watchdog TG send failed', r.status, await r.text().catch(() => ''));
    return r.ok;
  } catch (err) {
    console.error('watchdog TG send failed', err?.message || err);
    return false;
  }
}

// Fetch the status endpoint, retrying transient failures. Returns parsed JSON on
// success, or throws an Error that says why, including the Hub's own error text
// when it sent one (a 500 that says "DATABASE_URL not set" is a config problem,
// and the page should say so).
async function fetchStatus() {
  let lastErr;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(STATUS_URL, { signal: ctrl.signal });
      if (res.ok) return await res.json();
      const body = await res.json().catch(() => null);
      lastErr = new Error(`HTTP ${res.status}${body?.error ? `: ${body.error}` : ''}`);
    } catch (err) {
      lastErr = err instanceof Error ? err : new Error(String(err));
    } finally {
      clearTimeout(t);
    }
    if (attempt < ATTEMPTS) {
      console.error(`watchdog: attempt ${attempt}/${ATTEMPTS} failed (${lastErr?.message || lastErr}); retrying in ${RETRY_DELAY_MS}ms`);
      await sleep(RETRY_DELAY_MS);
    }
  }
  throw lastErr || new Error('unknown error');
}

/** What is wrong right now, as { key, text }. The key is stable while a problem lasts; the text can change. */
async function findProblems() {
  let json;
  try {
    json = await fetchStatus();
  } catch (err) {
    return [{ key: 'hub-down', text: `The Hub is not answering after ${ATTEMPTS} attempt${ATTEMPTS === 1 ? "" : "s"} (${err?.message || err}). Nothing is being checked or alerted while this lasts.` }];
  }
  if (json.ok === false) return [{ key: 'hub-error', text: `The Hub reported an error (${json.error || 'unknown'}).` }];

  const problems = [];
  // Whole-fleet silence: no check-ins from ANY dashboard recently.
  if (json.lastCheckAgeMin == null || json.lastCheckAgeMin > STALE_MIN) {
    problems.push({ key: 'fleet-silent', text: `No dashboard has checked in for ${json.lastCheckAgeMin == null ? 'a long time' : fmtAge(json.lastCheckAgeMin)}. Collection may be down.` });
  } else {
    // Individual dashboards gone quiet while the fleet is otherwise alive.
    for (const d of json.dashboards || []) {
      if (d.ageMin == null || d.ageMin > STALE_MIN) problems.push({ key: `quiet:${d.id ?? d.name}`, text: `${d.name} has not checked in (${d.ageMin == null ? 'never' : fmtAge(d.ageMin)}).` });
    }
  }
  // Scheduled jobs whose heartbeat has stopped (analyze, crosscheck, resolve, rules...). Those jobs
  // no longer fail their own workflow run, so this is the one place a stopped job is reported.
  for (const job of json.staleCrons || []) problems.push({ key: `cron:${job}`, text: `Scheduled job "${job}" has stopped running.` });
  if (json.failedNotifications >= DEADLETTER_MIN) {
    problems.push({ key: 'dead-letter', text: `${json.failedNotifications} alerts could not be delivered. Delivery may be broken.` });
  }
  return problems;
}

const fmtAge = (min) => (min >= 2880 ? `${Math.round(min / 1440)} days` : min >= 120 ? `${Math.round(min / 60)} hours` : `${min} min`);
const fmtSince = (iso) => { const h = (Date.now() - new Date(iso).getTime()) / 3.6e6; return h >= 48 ? `${Math.round(h / 24)} days` : h >= 1 ? `${Math.round(h)} hours` : 'under an hour'; };
const day = (iso) => new Date(iso).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';

function loadState() {
  try { const s = JSON.parse(readFileSync(STATE_FILE, 'utf8')); return { keys: Array.isArray(s.keys) ? s.keys : [], since: s.since ?? null, lastPagedAt: s.lastPagedAt ?? null }; }
  catch { return { keys: [], since: null, lastPagedAt: null }; }
}
function saveState(prev, next) {
  const a = JSON.stringify(prev), b = JSON.stringify(next);
  if (a === b) return;
  mkdirSync(dirname(STATE_FILE), { recursive: true });
  writeFileSync(STATE_FILE, b);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, 'changed=true\n');
}

async function main() {
  const prev = loadState();
  const problems = await findProblems();
  const keys = problems.map((p) => p.key).sort();
  const now = new Date().toISOString();
  const list = problems.map((p) => `• ${p.text}`).join('\n');

  // Healthy.
  if (!problems.length) {
    if (prev.keys.length) {
      const sent = await tg(`✅ Setnel watchdog: all clear. The problem that started ${day(prev.since ?? now)} is resolved after ${fmtSince(prev.since ?? now)}.`);
      if (!sent) { process.exitCode = 1; return; } // keep the state so the all-clear is retried
      saveState(prev, { keys: [], since: null, lastPagedAt: null });
    }
    console.log('watchdog ok');
    return;
  }

  console.log('::warning::' + problems.map((p) => p.text).join(' | '));
  const isNew = keys.some((k) => !prev.keys.includes(k)); // a problem that was not there last run
  const since = prev.keys.length ? prev.since ?? now : now;
  const remindDue = !prev.lastPagedAt || Date.now() - new Date(prev.lastPagedAt).getTime() >= REMIND_HOURS * 3.6e6;

  let text = null;
  if (isNew) text = `🚨 Setnel watchdog:\n${list}\n\nOne reminder a day until this is fixed, and a note when it clears.`;
  else if (remindDue) text = `⏰ Setnel watchdog: still not fixed, ${fmtSince(since)} now (since ${day(since)}).\n${list}`;

  if (!text) {
    // Same problem as last run, already paged today. Problems that cleared are dropped quietly.
    saveState(prev, { keys, since, lastPagedAt: prev.lastPagedAt });
    console.log(`watchdog: ${problems.length} known problem(s), already paged ${prev.lastPagedAt}; staying quiet`);
    return;
  }
  const sent = await tg(text);
  if (!sent) {
    // The page did not go out. Fail the run so GitHub's own failure email is the fallback, and do
    // not record it as paged, so the next run tries again.
    process.exitCode = 1;
    return;
  }
  saveState(prev, { keys, since, lastPagedAt: now });
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
