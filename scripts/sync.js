#!/usr/bin/env node
/**
 * Pulls bookings from the zapis.kz partner cabinet and upserts them
 * straight into Supabase. Runs hourly via GitHub Actions — see
 * .github/workflows/sync.yml. Nothing here depends on Claude at runtime;
 * this script and the schedule that runs it belong entirely to this repo.
 *
 * Required secrets (set as GitHub Actions repository secrets):
 *   ZAPIS_COOKIE          — raw Cookie header from an authenticated
 *                           zapis.kz browser session (see README).
 *   SUPABASE_URL          — e.g. https://xxxxx.supabase.co
 *   SUPABASE_SERVICE_KEY  — the Supabase project's service_role key
 *                           (Project Settings → API). Full write access —
 *                           never put this in the frontend, only here.
 *
 * When the zapis.kz session expires, requests come back 401/403 and this
 * script exits with a non-zero code — which fails the GitHub Actions run
 * and (by default) emails the repo owner. That email is the signal to
 * repeat the cookie-copy step in the README.
 */

process.env.TZ = 'Asia/Almaty'; // zapis.kz timestamps have no timezone marker

const COOKIE = process.env.ZAPIS_COOKIE;
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;

for (const [name, val] of Object.entries({
  ZAPIS_COOKIE: COOKIE,
  SUPABASE_URL,
  SUPABASE_SERVICE_KEY,
})) {
  if (!val) {
    console.error(`Missing ${name} environment variable/secret.`);
    process.exit(1);
  }
}

const ZAPIS_BASE = 'https://zapis.kz';
const ZAPIS_HEADERS = {
  Cookie: COOKIE,
  Accept: 'application/json',
  'User-Agent': 'Mozilla/5.0 (compatible; SalonSync/1.0)',
};

const DAYS_BACK = 14;
const DAYS_FORWARD = 120;
const WINDOW_DAYS = 7; // zapis.kz silently truncates wider date ranges

function fmt(d) {
  return d.toISOString().slice(0, 10);
}

async function zapisJson(url) {
  const res = await fetch(url, { headers: ZAPIS_HEADERS });
  if (res.status === 401 || res.status === 403) {
    throw new Error(`AUTH_EXPIRED (${res.status}) — the zapis.kz session cookie needs to be refreshed.`);
  }
  if (!res.ok) throw new Error(`zapis.kz request failed ${res.status} for ${url}`);
  const body = await res.json();
  if (body && body.status && body.status !== 'OK') {
    throw new Error(`AUTH_EXPIRED — unexpected API status "${body.status}" for ${url}`);
  }
  return body.response;
}

// ---- Оплата визитов ----
// Список записей (reservation/list) сумм не содержит. Сумма «Оплачено» есть в карточке записи — той, что журнал
// открывает по клику: в ней платежи клиента (payments[].amount), «Итого» (reservation.totalPrice) и долг.
// Спрашиваем карточку только у обслуженных записей ТЕКУЩЕГО дня (по времени Алматы) — при каждом запуске,
// потому что сумма может поменяться при завершении услуги. Прошлые дни не трогаем: их суммы остаются как есть.
const APP_BASE = `${ZAPIS_BASE}/rest/partner-app/v2`;
const PAY_CONCURRENCY = 4;
// Краткая карточка записи (то, что журнал показывает во всплывающей подсказке: «Итого», «Оплачено»).
const DETAIL_CANDIDATES = [
  (id) => `${ZAPIS_BASE}/rest/v2/partner-web/reservation/${id}/info`,
];

async function zapisRaw(url) {
  const res = await fetch(url, { headers: ZAPIS_HEADERS });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) { /* не JSON */ }
  return { status: res.status, json, text };
}

// Для лога: ответ без имён, телефонов и комментариев.
function redactedBody(json, text, limit = 1200) {
  if (!json) return text.slice(0, 300);
  return JSON.stringify(json, (k, v) => (/name|phone|surname|email|comment|whatsapp/i.test(k) ? (v == null ? v : '***') : v)).slice(0, limit);
}

// Сумма из значения поля: число, либо строка вида «10 000 ₸».
function amountOf(v) {
  if (typeof v === 'number' && isFinite(v)) return v;
  if (typeof v === 'string' && /^[\d\s.,]+\s*(₸|тг|KZT)?$/i.test(v.trim())) {
    const n = Number(v.replace(/[^\d.,]/g, '').replace(',', '.'));
    return isFinite(n) ? n : null;
  }
  return null;
}
const PAID_KEY = /paid|payed|oplach|paidamount|amountpaid/i;
const TOTAL_KEY = /^(total|totalprice|totalsum|totalamount|itogo|sum|price|amount|cost|finalprice)$/i;

// Ответ краткой карточки → { paid, total }. Имена полей ищем по типичным названиям (в логе печатается
// пример ответа, если что-то не находится). paid = null, если оплаты ещё нет.
function parseReservationCard(json) {
  const d = json && json.data;
  if (!d || typeof d !== 'object' || Array.isArray(d)) return null;
  let paid = null, total = null, paidSeen = false;
  const scan = (obj, depth) => {
    for (const [k, v] of Object.entries(obj)) {
      const n = amountOf(v);
      if (n !== null && PAID_KEY.test(k) && !/total/i.test(k)) { if (paid === null) paid = n; paidSeen = true; }
      else if (n !== null && TOTAL_KEY.test(k)) { if (total === null) total = n; }
      else if (Array.isArray(v) && /^payments?$/i.test(k)) {
        const sum = v.reduce((t, p) => t + (amountOf(p && p.amount) || 0), 0);
        if (paid === null) paid = sum;
        paidSeen = true;
      } else if (v && typeof v === 'object' && !Array.isArray(v) && depth < 1) scan(v, depth + 1);
    }
  };
  scan(d, 0);
  return { paid: paid > 0 ? paid : null, total: total > 0 ? total : null, found: paidSeen || total !== null };
}

async function discoverDetailUrl(id, diag) {
  for (const cand of DETAIL_CANDIDATES) {
    const url = cand(id);
    let r;
    try { r = await zapisRaw(url); } catch (e) { diag.fails.push(`${url} → ${e.message}`); continue; }
    const card = parseReservationCard(r.json);
    if (card) {
      diag.detailFn = cand;
      console.log(`Карточка записи: ${url.replace(String(id), '{id}')}`);
      console.log(`Пример ответа (без имён и телефонов): ${redactedBody(r.json, r.text, 1500)}`);
      if (!card.found) console.warn('В ответе не нашлись поля «Итого/Оплачено» — пришлите этот пример.');
      return;
    }
    diag.fails.push(`${url} → HTTP ${r.status}: ${redactedBody(r.json, r.text, 250)}`);
  }
}

// → { paid, total, ok }: ok = true, если карточка получена (paid может быть null — оплаты ещё нет).
async function fetchPayment(id, diag) {
  if (!diag.discovery) diag.discovery = discoverDetailUrl(id, diag);
  await diag.discovery;
  if (diag.detailFn) {
    const r = await zapisRaw(diag.detailFn(id));
    const card = parseReservationCard(r.json);
    if (card && card.found) return { paid: card.paid, total: card.total, ok: true };
    if (diag.fails.length < 6) diag.fails.push(`${diag.detailFn(id)} → HTTP ${r.status}: ${redactedBody(r.json, r.text, 250)}`);
  }
  // Запасной вариант: «Итого» из краткой карточки.
  const d = await zapisRaw(`${APP_BASE}/reservations/${id}`);
  const total = d.json && Number(d.json.totalPrice) > 0 ? Number(d.json.totalPrice) : null;
  return { paid: null, total, ok: false };
}

// Дописывает bookings[i].paid / .total (только у тех, у кого получилось).
async function enrichPayments(bookings) {
  const dayKey = (d) => new Date(d).toLocaleDateString('en-CA'); // YYYY-MM-DD в часовом поясе Алматы (TZ задан выше)
  const today = dayKey(Date.now());
  const targets = bookings.filter((b) => b.status === 'SERVED' && dayKey(b.start) === today);
  const done = new Set();      // карточка получена (paid + total)
  const totalOnly = new Set(); // получено только «Итого»
  const diag = { fails: [], errors: 0 };
  let idx = 0;
  async function worker() {
    while (idx < targets.length) {
      const b = targets[idx++];
      try {
        const { paid, total, ok } = await fetchPayment(b.id, diag);
        if (ok) { b.paid = paid; b.total = total; done.add(b.id); }
        else if (total) { b.total = total; totalOnly.add(b.id); }
      } catch (e) {
        diag.errors++;
        if (diag.fails.length < 6) diag.fails.push(`${b.id}: ${e.message}`);
      }
    }
  }
  await Promise.all(Array.from({ length: PAY_CONCURRENCY }, worker));
  const got = bookings.filter((b) => done.has(b.id) && b.paid).length;
  console.log(`Оплата: запрошено ${targets.length}, карточка получена по ${done.size}, из них с оплатой ${got}; только «Итого»: ${totalOnly.size}.`);
  if (diag.fails.length) {
    console.warn(diag.detailFn ? 'Часть запросов не удалась:' : 'Адрес карточки записи не найден. Ответы zapis.kz на пробные адреса:');
    diag.fails.forEach((f) => console.warn('  ' + f));
  }
  return { done, totalOnly };
}

async function fetchMasters() {
  const list = await zapisJson(`${ZAPIS_BASE}/rest/v2/partner-web/reservation/masters-list`);
  const map = {};
  for (const m of list) {
    map[m.id] = [m.name, m.surname].filter(Boolean).join(' ').trim() || String(m.id);
  }
  return map;
}

async function fetchWindow(startDate, endDate) {
  const url = `${ZAPIS_BASE}/rest/v2/partner-web/reservation/list?master=&startDate=${startDate}&endDate=${endDate}`;
  return zapisJson(url);
}

function cleanRecord(r, mastersMap) {
  if (!r || r.type !== 'reservation' || !r.start) return null; // skip "rest-time" blocks
  return {
    id: String(r.id),
    master: mastersMap[r.resourceId] || 'Без имени',
    start: new Date(r.start).toISOString(),
    end: r.end ? new Date(r.end).toISOString() : null,
    client_id: r.client != null ? String(r.client) : null,
    client_name: r.titleName || '',
    client_phone: r.titlePhone || '',
    services: Array.isArray(r.services) ? r.services.filter(Boolean) : [],
    status: r.status || 'AWAITING',
    online: !!r.isOnline,
    new_client: !!r.isNew,
    synced_at: new Date().toISOString(),
  };
}

async function fetchAllBookings() {
  const mastersMap = await fetchMasters();

  const today = new Date();
  const rangeStart = new Date(today);
  rangeStart.setDate(rangeStart.getDate() - DAYS_BACK);
  const rangeEnd = new Date(today);
  rangeEnd.setDate(rangeEnd.getDate() + DAYS_FORWARD);

  const byId = new Map();
  let cursor = new Date(rangeStart);
  while (cursor < rangeEnd) {
    const windowEnd = new Date(cursor);
    windowEnd.setDate(windowEnd.getDate() + WINDOW_DAYS);
    const chunkEnd = windowEnd > rangeEnd ? rangeEnd : windowEnd;

    const records = await fetchWindow(fmt(cursor), fmt(chunkEnd));
    for (const r of records) {
      const cleaned = cleanRecord(r, mastersMap);
      if (cleaned) byId.set(cleaned.id, cleaned);
    }
    cursor = chunkEnd;
  }

  return { bookings: Array.from(byId.values()), rangeStart, rangeEnd };
}

async function supabase(path, init) {
  const res = await fetch(`${SUPABASE_URL}${path}`, {
    ...init,
    headers: {
      apikey: SUPABASE_SERVICE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
      'Content-Type': 'application/json',
      ...(init && init.headers),
    },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Supabase request failed ${res.status} for ${path}: ${text}`);
  }
  return res;
}

async function loadExistingPaid() {
  const since = new Date(Date.now() - 86400000).toISOString();
  try {
    const res = await supabase(`/rest/v1/bookings?select=id,paid,total&start=gte.${encodeURIComponent(since)}&limit=5000`);
    return new Map((await res.json()).map((r) => [String(r.id), { paid: r.paid, total: r.total }]));
  } catch (e) {
    console.warn('Колонок оплаты в таблице bookings ещё нет — выполните supabase/bookings_paid.sql.');
    return null;
  }
}

// zapis.kz отдаёт isNew «на сейчас»: после визита клиент уже не новый, и очередная синхронизация
// стирала отметку «новый гость». Поэтому уже сохранённую отметку не снимаем: true остаётся true.
async function keepNewFlags(bookings) {
  if (!bookings.length) return 0;
  const since = new Date(Math.min(...bookings.map((b) => new Date(b.start).getTime())) - 86400000).toISOString();
  const known = new Set();
  const PAGE = 1000;
  for (let off = 0; ; off += PAGE) {
    const res = await supabase(
      `/rest/v1/bookings?select=id&new_client=eq.true&start=gte.${encodeURIComponent(since)}&order=id&limit=${PAGE}&offset=${off}`);
    const part = await res.json();
    for (const r of part) known.add(String(r.id));
    if (part.length < PAGE) break;
  }
  let kept = 0;
  for (const b of bookings) if (!b.new_client && known.has(b.id)) { b.new_client = true; kept++; }
  return kept;
}

async function upsertBookings(bookings) {
  // Batch to keep individual requests small and reliable.
  const BATCH = 200;
  for (let i = 0; i < bookings.length; i += BATCH) {
    const chunk = bookings.slice(i, i + BATCH);
    await supabase('/rest/v1/bookings?on_conflict=id', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates' },
      body: JSON.stringify(chunk),
    });
  }
}

async function updateSyncStatus({ rangeStart, rangeEnd, count }) {
  await supabase('/rest/v1/sync_status?id=eq.1', {
    method: 'PATCH',
    body: JSON.stringify({
      last_synced_at: new Date().toISOString(),
      range_from: fmt(rangeStart),
      range_to: fmt(rangeEnd),
      count,
    }),
  });
}

async function main() {
  const { bookings, rangeStart, rangeEnd } = await fetchAllBookings();
  // Оплату подмешиваем только если в базе есть колонки; записи без новой оплаты сохраняются без полей paid/total,
  // чтобы не затереть уже сохранённую сумму.
  try {
    const kept = await keepNewFlags(bookings);
    if (kept) console.log(`Отметка «новый гость» сохранена у ${kept} записей (zapis.kz уже считает их не новыми).`);
  } catch (e) {
    console.warn('Не удалось проверить сохранённые отметки «новый гость»: ' + (e.message || e));
  }
  const existingPaid = await loadExistingPaid();
  const { done, totalOnly } = existingPaid ? await enrichPayments(bookings) : { done: new Set(), totalOnly: new Set() };
  const withPay = bookings.filter((b) => done.has(b.id));
  const withTotal = bookings.filter((b) => totalOnly.has(b.id)).map(({ paid, ...rest }) => rest);
  const plain = bookings.filter((b) => !done.has(b.id) && !totalOnly.has(b.id)).map(({ paid, total, ...rest }) => rest);
  await upsertBookings(withPay);
  await upsertBookings(withTotal);
  await upsertBookings(plain);
  await updateSyncStatus({ rangeStart, rangeEnd, count: bookings.length });
  console.log(`Synced ${bookings.length} bookings (${fmt(rangeStart)} — ${fmt(rangeEnd)}) into Supabase.`);
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
