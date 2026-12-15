#!/usr/bin/env node
// سنجش: هر سایت را یک بار می‌زند و نتیجه را به فایل روز جاری اضافه می‌کند.
// هیچ محاسبه‌ای اینجا انجام نمی‌شود؛ فقط ثبت خام.

import { mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import {
  readSites, dayKey, dayFile, readDay, listDayKeys, isMonitored,
  DATA_DIR, TIMEOUT_MS, RETENTION_DAYS, DAY_MS, isUp, loadIran,
} from './common.mjs';
import { probeFromIran } from './checkhost.mjs';

const UA = 'OnwebsUptimeBot/1.0 (+https://github.com/onwebs/uptime)';

// یک بررسیِ ناموفق بلافاصله «قطعی» ثبت نمی‌شود.
//
// بیشتر این سایت‌ها روی میزبان‌های ایران‌اند و بررسی‌ها از runnerهای گیت‌هاب در
// خارج انجام می‌شود؛ مسیر بین‌المللی به ایران گاهی برای چند ثانیه می‌افتد و
// همان یک تایم‌اوت، یک قطعیِ کاذب در تاریخچه می‌سازد. پس فقط وقتی پاسخی
// نیامده باشد (s=0 یعنی تایم‌اوت/خطای اتصال) دوباره امتحان می‌کنیم.
//
// کدهای واقعیِ سرور — ۴۰۳، ۵۰۰ و مانند آن‌ها — تکرار نمی‌شوند: آن‌ها پاسخِ خودِ
// سایت‌اند، نه خرابیِ مسیر.
const RETRIES = 2;
const RETRY_WAIT_MS = 4000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function checkConfirmed(site) {
  let result = await check(site);
  for (let i = 0; i < RETRIES && result.s === 0; i++) {
    await sleep(RETRY_WAIT_MS);
    const again = await check(site);
    if (again.s !== 0) {
      console.log(`${site.id.padEnd(14)} recovered on attempt ${i + 2}`);
      return again;
    }
    result = again;
  }
  return result;
}

async function check(site) {
  const started = performance.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

  try {
    const res = await fetch(site.url, {
      method: 'GET',
      redirect: 'follow', // سایت‌ها معمولاً از غیر‌www به www می‌روند
      signal: controller.signal,
      headers: { 'user-agent': UA, accept: 'text/html,*/*' },
    });
    const ms = Math.round(performance.now() - started);
    res.body?.cancel().catch(() => {}); // بدنه لازم نیست؛ زمان تا هدر ملاک است
    return { s: res.status, ms };
  } catch (err) {
    const ms = Math.round(performance.now() - started);
    return { s: 0, ms, e: describe(err) };
  } finally {
    clearTimeout(timer);
  }
}

function describe(err) {
  if (err?.name === 'AbortError') return 'timeout';
  const cause = err?.cause;
  return String(cause?.code || cause?.message || err?.message || 'error').slice(0, 120);
}

function appendResults(results, iranRows) {
  mkdirSync(DATA_DIR, { recursive: true });
  const key = dayKey();
  const day = readDay(key) ?? { date: key, checks: {} };
  day.date = key;
  day.checks ??= {};

  for (const { id, result } of results) {
    (day.checks[id] ??= []).push(result);
  }
  // نمای داخل ایران جدا از `checks` می‌ماند: محاسبه‌ی آپتایم، گزارش هفتگی و
  // داشبورد فقط `checks` را می‌خوانند و این کلید رویشان اثری ندارد.
  if (iranRows.length) {
    day.iran ??= {};
    for (const { id, row } of iranRows) (day.iran[id] ??= []).push(row);
  }

  writeFileSync(dayFile(key), format(day));
  return key;
}

/** هر بررسی در یک خط — دیف گیت را خوانا نگه می‌دارد و فایل را کوچک. */
function format(day) {
  const block = (map) => Object.keys(map).map((id) => {
    const rows = map[id].map((c) => `      ${JSON.stringify(c)}`).join(',\n');
    return `    "${id}": [\n${rows}\n    ]`;
  }).join(',\n');
  let out = `{\n  "date": "${day.date}",\n  "checks": {\n${block(day.checks)}\n  }`;
  if (day.iran && Object.keys(day.iran).length) {
    out += `,\n  "iran": {\n${block(day.iran)}\n  }`;
  }
  return `${out}\n}\n`;
}

function prune() {
  const cutoff = dayKey(new Date(Date.now() - RETENTION_DAYS * DAY_MS));
  for (const key of listDayKeys()) {
    if (key < cutoff && existsSync(dayFile(key))) {
      rmSync(dayFile(key));
      console.log(`Pruned (older than ${RETENTION_DAYS} days): ${key}.json`);
    }
  }
}

const all = readSites();
const sites = all.filter(isMonitored);
for (const s of all.filter((x) => !isMonitored(x))) {
  console.log(`${s.id.padEnd(14)} skipped — not monitored`);
}
const t = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'); // ISO-8601 با دقت ثانیه

const results = await Promise.all(
  sites.map(async (site) => ({ id: site.id, site, result: { t, ...(await checkConfirmed(site)) } })),
);

for (const { site, result } of results) {
  const state = isUp(result) ? 'up' : 'down';
  console.log(`${site.id.padEnd(12)} ${state.padEnd(5)} s=${result.s} ms=${result.ms}${result.e ? ` e=${result.e}` : ''}`);
}

// ── از داخل ایران (check-host.net) ──
//
// هر دور فقط چند سایت، نوبتی (check-host روی IP مشترک گیت‌هاب تقریباً یک
// درخواست در هر ۲۰ ثانیه می‌پذیرد؛ checkhost.mjs):
//   ۱) سایتی که همین حالا از بیرون پایین است — جوابِ «قطعیِ واقعی یا فقط
//      مسیر بین‌المللی؟» همین لحظه لازم است؛
//   ۲) بعد، سایتی که بیشتر از همه از آخرین بررسیِ ایرانش گذشته — رصدنشده‌ها
//      هم، چون بعضی فقط از داخل ایران باز می‌شوند.
// با UPTIME_IRAN=off خاموش می‌شود؛ UPTIME_IRAN_PER_ROUND تعداد هر دور است.
const iranOn = (process.env.UPTIME_IRAN ?? '').trim().toLowerCase() !== 'off';
const PER_ROUND = Math.max(1, Number.parseInt(process.env.UPTIME_IRAN_PER_ROUND ?? '3', 10) || 3);
/** سقف وقتی سایت‌های زیادی با هم از بیرون پایین‌اند (مثلاً مشکلِ شبکه‌ی خود runner). */
const MAX_PER_ROUND = 6;

function iranTurns() {
  if (!iranOn) return [];
  const downIds = new Set(results.filter((r) => !isUp(r.result)).map((r) => r.id));
  const lastAt = (id) => loadIran(id, Date.now() - 2 * DAY_MS).at(-1)?.at ?? 0;
  const down = all.filter((s) => downIds.has(s.id));
  const rest = all
    .filter((s) => !downIds.has(s.id))
    .map((s) => ({ s, at: lastAt(s.id) }))
    .sort((a, b) => a.at - b.at)
    .map((x) => x.s);
  return [...down, ...rest].slice(0, Math.min(MAX_PER_ROUND, Math.max(PER_ROUND, down.length)));
}
const toProbe = iranTurns();

const iran = await probeFromIran(toProbe);
const iranRows = [];
for (const site of toProbe) {
  const row = iran.get(site.id);
  if (!row) continue;
  iranRows.push({ id: site.id, row: { t, ...row } });
  console.log(
    `${site.id.padEnd(12)} iran  ${row.up}/${row.n} up${row.ms !== undefined ? ` ms=${row.ms}` : ''}${row.e ? ` e=${row.e}` : ''}`,
  );
}

const key = appendResults(results, iranRows);
prune();
console.log(`Recorded in uptime/data/${key}.json`);
