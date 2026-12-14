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
// (دور اول)، در دورهای بعد فقط برای سایتی که از بیرون پایین بوده، با هم‌زمانیِ
// محدود. با ۴۲۹ یا پاسخ بی‌معنی، بقیه‌ی همان دور رها می‌شود — هیچ‌وقت ردیفِ
// ساختگی ثبت نمی‌شود.

import { UP_MIN, UP_MAX } from './common.mjs';

const BASE = 'https://check-host.net';
const UA = 'OnwebsUptimeBot/1.0 (+https://github.com/onwebs/uptime)';

/** ترتیب ترجیح: تهران، اصفهان، شیراز، قم… — سه شهر و سه شبکه‌ی متفاوت. */
const PREFERRED = ['ir1', 'ir2', 'ir3', 'ir6', 'ir5', 'ir4', 'ir7', 'ir8'];
const FALLBACK_NODES = ['ir1', 'ir2', 'ir3'].map((n) => `${n}.node.check-host.net`);

export const NODES_PER_CHECK = 3;
const CONCURRENCY = 3;
const REQUEST_TIMEOUT_MS = 15_000;
const FIRST_POLL_MS = 3_000;
const POLL_EVERY_MS = 2_500;
/** بیشترین انتظار برای جواب همه‌ی نقاط یک سایت. */
const PROBE_BUDGET_MS = 30_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class RateLimited extends Error {}

async function getJson(path) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(`${BASE}${path}`, {
      signal: controller.signal,
      headers: { 'user-agent': UA, accept: 'application/json' },
    });
    if (res.status === 429) throw new RateLimited('HTTP 429');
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

async function probe(url, nodes) {
  const query = [`host=${encodeURIComponent(url)}`, ...nodes.map((n) => `node=${n}`)].join('&');
  const started = await getJson(`/check-http?${query}`);
  const id = started?.request_id;
  if (!started?.ok || typeof id !== 'string' || !/^[a-z0-9]+$/i.test(id)) {
    throw new Error('check-host did not accept the check');
  }

  const deadline = Date.now() + PROBE_BUDGET_MS;
  await sleep(FIRST_POLL_MS);
  let result = null;
  while (true) {
    result = await getJson(`/check-result/${id}`);
    const pending = nodes.filter((h) => result?.[h] === null || result?.[h] === undefined);
    if (!pending.length || Date.now() + POLL_EVERY_MS > deadline) break;
    await sleep(POLL_EVERY_MS);
  }
  return summarize(result, nodes);
}

/**
 * همه‌ی سایت‌های داده‌شده را از داخل ایران می‌زند.
 * خروجی: Map(siteId → { up, n, ms?, e? }) — سایتی که جوابی نگرفت، در Map نیست.
 */
export async function probeFromIran(sites, log = console.log) {
  const out = new Map();
  if (!sites.length) return out;

  let nodes;
  try {
    nodes = await pickNodes();
  } catch {
    log('iran: check-host rate-limited before the first probe; skipped this round');
    return out;
  }
  log(`iran: probing ${sites.length} site(s) from ${nodes.map((n) => n.split('.')[0]).join(', ')}`);

  const queue = [...sites];
  let stopped = false;
  async function worker() {
    while (queue.length && !stopped) {
      const site = queue.shift();
      try {
        const row = await probe(site.url, nodes);
        if (row) out.set(site.id, row);
        else log(`${site.id.padEnd(14)} iran: no node answered`);
      } catch (err) {
        if (err instanceof RateLimited) {
          stopped = true;
          log('iran: check-host rate-limited; the rest of this round is skipped');
        } else {
          log(`${site.id.padEnd(14)} iran: ${err?.name === 'AbortError' ? 'timeout' : err?.message ?? err}`);
        }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, sites.length) }, worker));
  return out;
}
