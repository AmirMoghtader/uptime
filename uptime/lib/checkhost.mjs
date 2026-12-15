// نمای «از داخل ایران»، با check-host.net.
//
// چرا: runnerهای گیت‌هاب همه بیرون از ایران‌اند و بیشتر این سایت‌ها روی
// میزبان ایرانی. وقتی مسیر بین‌المللی می‌افتد، بررسیِ بیرونی «قطعی» ثبت می‌کند
// در حالی که کاربر ایرانی سایت را بی‌مشکل باز می‌کند — قطعیِ ۱۱ تا ۱۴ آذر ۱۴۰۵
// onwebs.ir دقیقاً همین بود. بعضی سایت‌ها هم اصلاً از بیرون باز نمی‌شوند
// (`"monitor": false`). check-host.net همان آدرس را از چند نقطه‌ی داخل ایران
// می‌زند.
//
// این نما **جدا** ثبت می‌شود (کلید `iran` در فایل روز) و در درصد آپتایم اصلی
// دست نمی‌برد؛ فقط کنارش می‌نشیند و به هر قطعی می‌گوید از داخل ایران هم بوده یا
// نه.
//
// API بی‌کلید است:
//   GET /check-http?host=<url>&node=<n>&node=…  → { ok, request_id, nodes }
//   GET /check-result/<request_id>              → { "<node>": null | [[…]] }
// null یعنی جواب آن نقطه هنوز نرسیده. هر جواب: [[1|0, ثانیه, متن, "کد"|null, ip]]
// — مثلاً [[1,0.24,"OK","200","193.36.92.39"]] یا
// [[0,0.10,"No such device or address",null,null]].
//
// سقف مصرفِ API مستند نیست، پس کم و مؤدبانه می‌پرسیم: هر اجرا یک بار برای همه
// (دور اول)، در دورهای بعد فقط برای سایتی که از بیرون پایین بوده.
//
// IPهای runner گیت‌هاب بین هزاران پروژه مشترک‌اند و check-host رویشان سخت
// می‌گیرد: در اجرای ۲۴ آذر ۱۴۰۵ تقریباً هر درخواست اول ۴۲۹ گرفت و بعد از ۲۰
// ثانیه جواب داد — یعنی عملاً یک درخواست در هر ۲۰ ثانیه. پس:
//   - هر دور فقط چند سایت (check.mjs نوبت می‌دهد)، نه همه؛
//   - درخواست‌ها پشت سر هم و با فاصله؛
//   - با ۴۲۹ یک بار صبر و دوباره، و اگر باز ۴۲۹ آمد، بقیه‌ی همان دور رها؛
//   - کل این مرحله سقف زمانی دارد (هم شروع‌ها، هم جمع‌کردن نتیجه‌ها).
// هیچ‌وقت ردیفِ ساختگی ثبت نمی‌شود: سایتی که جواب نگرفت، آن دور «بدون داده‌ی
// ایران» است و در دور بعد زودتر نوبت می‌گیرد.

import { UP_MIN, UP_MAX } from './common.mjs';

const BASE = 'https://check-host.net';
const UA = 'OnwebsUptimeBot/1.0 (+https://github.com/onwebs/uptime)';

/** ترتیب ترجیح: تهران، اصفهان، شیراز، قم… — سه شهر و سه شبکه‌ی متفاوت. */
const PREFERRED = ['ir1', 'ir2', 'ir3', 'ir6', 'ir5', 'ir4', 'ir7', 'ir8'];
const FALLBACK_NODES = ['ir1', 'ir2', 'ir3'].map((n) => `${n}.node.check-host.net`);

export const NODES_PER_CHECK = 3;
const REQUEST_TIMEOUT_MS = 15_000;
/** فاصله‌ی بین دو درخواستِ پشت سر هم به check-host. */
const SPACING_MS = 1_500;
/** چقدر بعد از شروع هر بررسی، اولین بار نتیجه را بپرسیم. */
const FIRST_POLL_MS = 5_000;
const POLL_EVERY_MS = 3_000;
/** بیشترین انتظار برای جواب همه‌ی نقاط یک سایت. */
const PROBE_BUDGET_MS = 30_000;
/** سقف کل این مرحله در یک دور — دورها سه دقیقه فاصله دارند. */
const ROUND_BUDGET_MS = 90_000;
const BACKOFF_MS = 20_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class RateLimited extends Error {
  constructor(retryAfterMs) {
    super('HTTP 429');
    this.retryAfterMs = retryAfterMs;
  }
}

async function getJson(path) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(`${BASE}${path}`, {
      signal: controller.signal,
      headers: { 'user-agent': UA, accept: 'application/json' },
    });
    if (res.status === 429) {
      const sec = Number(res.headers.get('retry-after'));
      throw new RateLimited(Number.isFinite(sec) && sec > 0 ? Math.min(sec, 30) * 1000 : BACKOFF_MS);
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * نقاط ایرانیِ فعلی، به ترتیب ترجیح، با شهرِ متفاوت در اولویت.
 * اگر فهرست نیامد، همان سه نقطه‌ی همیشگی.
 */
async function pickNodes() {
  try {
    const data = await getJson('/nodes/hosts');
    const nodes = data?.nodes ?? {};
    const iran = Object.keys(nodes)
      .filter((h) => /^ir\d+\.node\.check-host\.net$/.test(h))
      .sort((a, b) => rank(a) - rank(b));
    const chosen = [];
    const cities = new Set();
    for (const h of iran) {
      const city = nodes[h]?.location?.[2] ?? h;
      if (cities.has(city)) continue;
      chosen.push(h);
      cities.add(city);
      if (chosen.length === NODES_PER_CHECK) break;
    }
    for (const h of iran) {
      if (chosen.length === NODES_PER_CHECK) break;
      if (!chosen.includes(h)) chosen.push(h);
    }
    return chosen.length ? chosen : FALLBACK_NODES;
  } catch (err) {
    if (err instanceof RateLimited) throw err;
    return FALLBACK_NODES;
  }
}

function rank(host) {
  const i = PREFERRED.indexOf(host.split('.')[0]);
  return i === -1 ? PREFERRED.length : i;
}

/**
 * جواب یک نقطه → { up, ms, code, text } یا null اگر جوابی نیامده یا خودِ نقطه
 * خطا داده (چنین نقطه‌ای در شمارش نمی‌آید — خرابیِ check-host قطعیِ سایت نیست).
 */
function readNode(entry) {
  const first = Array.isArray(entry) ? entry[0] : null;
  if (!Array.isArray(first) || typeof first[1] !== 'number') return null;
  const code = first[3] === null || first[3] === undefined ? null : Number(first[3]);
  const up = Number.isInteger(code) && code >= UP_MIN && code <= UP_MAX;
  return { up, ms: Math.round(first[1] * 1000), code, text: String(first[2] ?? '').slice(0, 60) };
}

/**
 * خلاصه‌ی یک بررسی: چند نقطه جواب داد، چندتا بالا دیدند، میانگین زمان پاسخِ
 * نقاط بالا، و اگر نقطه‌ای پایین دید، رایج‌ترین خطا.
 */
function summarize(result, nodes) {
  const answers = nodes.map((h) => readNode(result?.[h])).filter(Boolean);
  if (!answers.length) return null;
  const ups = answers.filter((a) => a.up);
  const row = { up: ups.length, n: answers.length };
  if (ups.length) row.ms = Math.round(ups.reduce((s, a) => s + a.ms, 0) / ups.length);
  const downs = answers.filter((a) => !a.up);
  if (downs.length) {
    const counts = new Map();
    for (const d of downs) {
      const label = d.code !== null ? String(d.code) : d.text || 'error';
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    row.e = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
  }
  return row;
}

/** شروع یک بررسی؛ شناسه‌ی درخواست را برمی‌گرداند. */
async function startCheck(url, nodes) {
  const query = [`host=${encodeURIComponent(url)}`, ...nodes.map((n) => `node=${n}`)].join('&');
  const started = await getJson(`/check-http?${query}`);
  const id = started?.request_id;
  if (!started?.ok || typeof id !== 'string' || !/^[a-z0-9]+$/i.test(id)) {
    throw new Error('check-host did not accept the check');
  }
  return id;
}

/** یک بار تلاشِ دوباره بعد از ۴۲۹؛ اگر باز ۴۲۹ آمد، همان خطا بالا می‌رود. */
async function withRetry(fn, log) {
  try {
    return await fn();
  } catch (err) {
    if (!(err instanceof RateLimited)) throw err;
    log(`iran: check-host said 429; waiting ${Math.round(err.retryAfterMs / 1000)}s and retrying once`);
    await sleep(err.retryAfterMs);
    return await fn();
  }
}

/**
 * همه‌ی سایت‌های داده‌شده را از داخل ایران می‌زند.
 * خروجی: Map(siteId → { up, n, ms?, e? }) — سایتی که جوابی نگرفت، در Map نیست.
 */
export async function probeFromIran(sites, log = console.log) {
  const out = new Map();
  if (!sites.length) return out;
  const roundEnds = Date.now() + ROUND_BUDGET_MS;

  let nodes;
  try {
    nodes = await withRetry(() => pickNodes(), log);
  } catch {
    log('iran: check-host rate-limited before the first probe; skipped this round');
    return out;
  }
  log(`iran: probing ${sites.length} site(s) from ${nodes.map((n) => n.split('.')[0]).join(', ')}`);

  // ۱) شروع بررسی‌ها، پشت سر هم و با فاصله.
  const started = [];
  for (const site of sites) {
    if (Date.now() > roundEnds) {
      log('iran: round budget used up; the remaining sites wait for the next round');
      break;
    }
    try {
      const id = await withRetry(() => startCheck(site.url, nodes), log);
      started.push({ site, id, at: Date.now() });
    } catch (err) {
      if (err instanceof RateLimited) {
        log('iran: check-host rate-limited again; the rest of this round is skipped');
        break;
      }
      log(`${site.id.padEnd(14)} iran: ${err?.name === 'AbortError' ? 'timeout' : err?.message ?? err}`);
    }
    await sleep(SPACING_MS);
  }

  // ۲) جمع کردن نتیجه‌ها — معمولاً یک پرسش برای هر سایت کافی است.
  let pending = started;
  while (pending.length && Date.now() < roundEnds) {
    const waiting = [];
    for (const p of pending) {
      if (Date.now() > roundEnds) {
        log('iran: round budget used up while collecting; keeping what arrived');
        return out;
      }
      const age = Date.now() - p.at;
      if (age < FIRST_POLL_MS) await sleep(FIRST_POLL_MS - age);
      let result;
      try {
        result = await withRetry(() => getJson(`/check-result/${p.id}`), log);
      } catch (err) {
        if (err instanceof RateLimited) {
          log('iran: check-host rate-limited while collecting; keeping what arrived');
          return out;
        }
        log(`${p.site.id.padEnd(14)} iran: ${err?.name === 'AbortError' ? 'timeout' : err?.message ?? err}`);
        continue;
      }
      const unanswered = nodes.some((h) => result?.[h] === null || result?.[h] === undefined);
      if (unanswered && Date.now() - p.at < PROBE_BUDGET_MS) {
        waiting.push(p);
      } else {
        const row = summarize(result, nodes);
        if (row) out.set(p.site.id, row);
        else log(`${p.site.id.padEnd(14)} iran: no node answered`);
      }
      await sleep(SPACING_MS / 3);
    }
    pending = waiting;
    if (pending.length) await sleep(POLL_EVERY_MS);
  }
  return out;
}
