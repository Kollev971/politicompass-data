// Дневен snapshot на данните от parliament.bg в src/data/parliament-snapshot.json:
//   депутати (240) и профилите им, детайлите на парламентарния контрол
//   (файлове и планирани дати за всеки въпрос от kontrol-index.json) и
//   последните 10 заседания с гласувания (групови и поименни резултати).
//
// Защо: страниците на депутат, въпрос и гласуване се правят при build
// (generateStaticParams). Ако при build се тегли от parliament.bg, всяка
// страница прави свои заявки и build-ът става над 2 часа. Със snapshot
// build-ът чете локален JSON и минава бързо, а сървърът не се буди при
// обхождане от Google. Данните се менят веднъж дневно, както и досега.
//
// Пуска се ръчно (node scripts/update-parliament-snapshot.mjs) или от
// ежедневната задача заедно с bills/kontrol индексите. При непълни данни
// гърми и НЕ презаписва snapshot-а, старият остава.

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'src', 'data', 'parliament-snapshot.json');
const API = 'https://www.parliament.bg/api/v1';
const SITE = 'https://www.parliament.bg';
const HEADERS = { accept: 'application/json', 'user-agent': 'Mozilla/5.0 (compatible; politicompass.org)' };
// Последно известно заседание към 18.12.2026; оттук търсим нагоре за нови.
const KNOWN_LAST_STEN = 11215;
const SITTINGS = 10;

function titleCase(s) {
  return String(s ?? '')
    .toLowerCase()
    .split(' ')
    .map(w => (w ? w[0].toUpperCase() + w.slice(1) : w))
    .join(' ');
}

function cleanGroup(short) {
  return String(short ?? '').replace(/^ПГ\s*(на\s*)?/, '').replace(/"/g, '').trim();
}

async function fetchRetry(url, readBody, tries = 4) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { headers: HEADERS });
      if (res.status === 400 || res.status === 404) return null;
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      // Тялото се чете вътре в retry цикъла: при голям файл връзката към
      // parliament.bg може да се скъса по средата на четенето (UND_ERR_SOCKET)
      // и тогава цялото теглене се повтаря, вместо скриптът да пада.
      return await readBody(res);
    } catch (e) {
      lastErr = e;
      await new Promise(r => setTimeout(r, 1000 * (i + 1)));
    }
  }
  throw new Error(`${url}: ${lastErr?.message ?? lastErr}`);
}

async function getJson(path) {
  return fetchRetry(`${API}/${path}`, res => res.json());
}

async function getText(url) {
  return fetchRetry(url, res => res.text());
}

/** Изпълнява задачи с ограничен паралелизъм, за да не удряме parliament.bg. */
async function pool(items, size, fn) {
  const out = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, worker));
  return out;
}

// ── Депутати и профили ──────────────────────────────────────────────────────

function toDeputy(m) {
  return {
    id: m.A_ns_MP_id,
    name: titleCase(`${m.A_ns_MPL_Name1} ${m.A_ns_MPL_Name3}`),
    fullName: titleCase(`${m.A_ns_MPL_Name1} ${m.A_ns_MPL_Name2} ${m.A_ns_MPL_Name3}`),
    group: m.A_ns_CL_value,
    groupShort: cleanGroup(m.A_ns_CL_value_short),
    district: titleCase(m.A_ns_Va_name.replace(/^\d+-/, '')),
    districtNo: m.A_ns_Va_id || Number(m.A_ns_Va_name.match(/^\d+/)?.[0] ?? 0),
    photo: `https://www.parliament.bg/images/Assembly/${m.A_ns_MP_img}`,
    position: (m.A_ns_MP_PosL_value || '').trim(),
  };
}

function toProfile(d) {
  const active = (d.mshipList ?? []).filter(m => m.A_ns_MSP_date_T >= '9999');
  const group = active.find(m => m.A_ns_CT_id === 2)?.A_ns_CL_value ?? d.A_ns_CoalL_value;
  const committees = active
    .filter(m => m.A_ns_CT_id !== 1 && m.A_ns_CT_id !== 2)
    .map(m => ({ name: m.A_ns_CL_value, position: (m.A_ns_MP_PosL_value || '').trim() }));
  const billsMap = new Map();
  for (const b of d.importActList ?? []) {
    billsMap.set(b.L_Act_id, { id: b.L_Act_id, title: b.L_ActL_title, date: (b.L_Act_date || '').slice(0, 10), sign: b.L_Act_sign });
  }
  for (const b of d.legImportList ?? []) {
    if (!billsMap.has(b.L_Act_id)) {
      billsMap.set(b.L_Act_id, { id: b.L_Act_id, title: b.ANOT, date: b.DAT_DOC, sign: b.RN_DOC });
    }
  }
  const control = (d.controlList ?? []).map(c => ({
    title: String(c['L_ControlL_title'] ?? c['ANOT'] ?? c['title'] ?? 'Парламентарен контрол'),
    date: String(c['L_Control_date'] ?? c['DAT_DOC'] ?? c['date'] ?? '').slice(0, 10),
  }));
  return {
    id: d.A_ns_MP_id,
    name: titleCase(`${d.A_ns_MPL_Name1} ${d.A_ns_MPL_Name3}`),
    fullName: titleCase(`${d.A_ns_MPL_Name1} ${d.A_ns_MPL_Name2} ${d.A_ns_MPL_Name3}`),
    coalition: d.A_ns_CoalL_value,
    district: titleCase((d.A_ns_Va_name || '').replace(/^\d+-/, '')),
    districtNo: d.A_ns_Va_id || Number((d.A_ns_Va_name || '').match(/^\d+/)?.[0] ?? 0),
    birthDate: (d.A_ns_MP_BDate || '').slice(0, 10),
    birthPlace: [d.A_ns_B_City, d.A_ns_B_Country].filter(Boolean).join(', '),
    municipalities: (d.munList ?? []).map(m => titleCase(m.A_ns_Va_M_name)).filter(Boolean),
    previousAssemblies: (d.oldnsList ?? []).map(a => a.A_nsL_value_short).filter(Boolean),
    preference: d.A_ns_Coal_Prs || '',
    photo: `https://www.parliament.bg/images/Assembly/${d.A_ns_MP_img}`,
    email: d.A_ns_MP_Email || '',
    spec: d.A_ns_MPL_Spec || '',
    professions: (d.prsList ?? []).map(p => p.A_ns_MP_Pr_TL_value),
    languages: (d.lngList ?? []).map(l => l.A_ns_MP_Lng_ТL_value),
    committees,
    group,
    bills: [...billsMap.values()].sort((a, b) => b.date.localeCompare(a.date)),
    control,
    penalties: (d.penalty ?? []).length,
  };
}

// ── Парламентарен контрол: детайли ──────────────────────────────────────────

function toKontrolDetail(d, id) {
  if (!d || typeof d !== 'object' || d.ID !== id) return null;
  const date = v => {
    const s = typeof v === 'string' ? v.slice(0, 10) : '';
    return /^\d{4}-\d{2}-\d{2}$/.test(s) && !s.startsWith('0000') ? s : null;
  };
  const file = v => {
    if (!Array.isArray(v)) return null;
    const name = v.find(f => typeof f?.FILENAME === 'string' && f.FILENAME)?.FILENAME;
    return typeof name === 'string' ? name : null;
  };
  return {
    plannedDate: date(d.DAT_PLANOTG),
    postponedDate: date(d.DAT_OTLAG),
    questionFile: file(d.quest),
    answerFile: file(d.answer),
  };
}

// ── Гласувания ──────────────────────────────────────────────────────────────

function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  const src = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (inQuotes) {
      if (c === '"') {
        if (src[i + 1] === '"') { field += '"'; i++; } else inQuotes = false;
      } else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some(f => f.trim() !== '')) rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some(f => f.trim() !== '')) rows.push(row);
  return rows;
}

const TOPIC_RE = /^Номер \((\d+)\) (?:ГЛАСУВАНЕ|РЕГИСТРАЦИЯ) проведен[ао] на (\d{2}-\d{2}-\d{4})(?: (\d{2}:\d{2}))?(?: по тема (.+))?$/;

function parseGroupCsv(text, stenId, date) {
  const rows = parseCsv(text).slice(1);
  const byItem = new Map();
  for (const r of rows) {
    const m = (r[0] || '').match(TOPIC_RE);
    if (!m || !m[4]) continue;
    const item = Number(m[1]);
    let v = byItem.get(item);
    if (!v) {
      v = {
        stenId, item, date, time: m[3] || '', topic: m[4].trim(),
        yes: Number(r[5]) || 0, no: Number(r[6]) || 0, abstain: Number(r[7]) || 0,
        voted: Number(r[8]) || 0, groups: [],
      };
      byItem.set(item, v);
    }
    v.groups.push({
      group: (r[9] || '').trim(),
      yes: Number(r[11]) || 0, no: Number(r[12]) || 0,
      abstain: Number(r[13]) || 0, total: Number(r[14]) || 0,
    });
  }
  return [...byItem.values()].sort((a, b) => a.item - b.item);
}

async function getSten(id) {
  const d = await getJson(`pl-sten/${id}`).catch(() => null);
  if (!d?.Pl_Sten_date || d.Pl_Sten_date < '2026-01-01' || !d.files?.length) return null;
  return d;
}

function csvFile(sten, namePart) {
  const f = sten.files?.find(x => x.Pl_StenDname.includes(namePart) && x.Pl_StenDfile.endsWith('.csv'));
  return f ? `${SITE}${f.Pl_StenDfile}` : null;
}

async function loadSittings() {
  const probeIds = Array.from({ length: 24 }, (_, i) => KNOWN_LAST_STEN + 1 + i);
  const probed = await pool(probeIds, 8, id => getSten(id));
  let last = KNOWN_LAST_STEN;
  probed.forEach((s, i) => { if (s) last = probeIds[i]; });
  const ids = [];
  for (let id = last; id > last - SITTINGS - 6 && ids.length < SITTINGS + 4; id--) ids.push(id);
  const stens = (await pool(ids, 8, id => getSten(id))).filter(Boolean);

  const sittings = [];
  const namedDeputies = [];
  const namedIndex = new Map();
  const namedCodes = {}; // "stenId:item" -> кодове, подравнени с namedDeputies

  for (const sten of stens) {
    if (sittings.length >= SITTINGS) break;
    const groupUrl = csvFile(sten, 'парламентарни групи');
    const namedUrl = csvFile(sten, 'Поименно');
    if (!groupUrl || !namedUrl) continue;
    const [groupText, namedText] = await Promise.all([getText(groupUrl), getText(namedUrl)]);
    if (!groupText || !namedText) continue;
    const items = parseGroupCsv(groupText, sten.Pl_Sten_id, sten.Pl_Sten_date);
    if (!items.length) continue;
    const itemSet = new Set(items.map(i => i.item));
    const codesByItem = new Map();
    let namedRows = 0;
    for (const r of parseCsv(namedText).slice(1)) {
      const item = Number(r[4]);
      if (!itemSet.has(item)) continue;
      const name = titleCase(r[0] || '');
      if (!name) continue;
      const key = name.toUpperCase().replace(/\s+/g, ' ').trim();
      let idx = namedIndex.get(key);
      if (idx === undefined) {
        idx = namedDeputies.length;
        namedIndex.set(key, idx);
        namedDeputies.push({ name, group: (r[2] || '').trim() });
      }
      const code = (r[5] || '').trim();
      let arr = codesByItem.get(item);
      if (!arr) { arr = new Map(); codesByItem.set(item, arr); }
      arr.set(idx, ['+', '-', '=', '0'].includes(code) ? code : 'x');
      namedRows++;
    }
    if (namedRows < 100) continue;
    sittings.push({ stenId: sten.Pl_Sten_id, date: sten.Pl_Sten_date, title: sten.Pl_Sten_sub, items });
    for (const [item, arr] of codesByItem) namedCodes[`${sten.Pl_Sten_id}:${item}`] = arr;
  }

  sittings.sort((a, b) => b.date.localeCompare(a.date));
  const kept = sittings.slice(0, SITTINGS);
  if (kept.length < SITTINGS - 2) {
    throw new Error(`само ${kept.length} заседания с гласувания, snapshot-ът не е презаписан`);
  }
  // Кодовете стават низове с дължина namedDeputies, '.' = няма ред за този депутат.
  const codes = {};
  for (const s of kept) {
    for (const item of s.items) {
      const arr = namedCodes[`${s.stenId}:${item.item}`];
      const chars = new Array(namedDeputies.length).fill('.');
      if (arr) for (const [idx, code] of arr) chars[idx] = code;
      codes[`${s.stenId}:${item.item}`] = chars.join('');
    }
  }
  return { sittings: kept, namedDeputies, namedCodes: codes };
}

// ── Главна част ─────────────────────────────────────────────────────────────

const ns = await getJson('coll-list-ns/bg');
if (!ns?.colListMP || ns.colListMP.length < 200) {
  throw new Error(`parliament.bg върна ${ns?.colListMP?.length ?? 0} депутати, snapshot-ът не е презаписан`);
}
const deputies = ns.colListMP.map(toDeputy).sort((a, b) => a.name.localeCompare(b.name, 'bg'));
console.log(`депутати: ${deputies.length}`);

const profiles = {};
await pool(deputies, 10, async d => {
  const raw = await getJson(`mp-profile/bg/${d.id}`);
  if (!raw?.A_ns_MP_id) throw new Error(`няма профил за депутат ${d.id}`);
  profiles[d.id] = toProfile(raw);
});
console.log(`профили: ${Object.keys(profiles).length}`);

const kontrolIndex = JSON.parse(readFileSync(join(ROOT, 'src', 'data', 'kontrol-index.json'), 'utf8'));
const kontrolDetails = {};
let kontrolMissing = 0;
await pool(kontrolIndex.items, 12, async item => {
  const raw = await getJson(`pl-enquiry/${item.kind}/${item.id}`).catch(() => null);
  const detail = toKontrolDetail(raw, item.id);
  if (detail) kontrolDetails[item.id] = detail;
  else kontrolMissing++;
});
console.log(`контрол детайли: ${Object.keys(kontrolDetails).length} от ${kontrolIndex.items.length} (липсват ${kontrolMissing})`);
if (Object.keys(kontrolDetails).length < kontrolIndex.items.length * 0.9) {
  throw new Error('твърде много липсващи детайли за контрол, snapshot-ът не е презаписан');
}

const { sittings, namedDeputies, namedCodes } = await loadSittings();
const voteItems = sittings.reduce((n, s) => n + s.items.length, 0);
console.log(`заседания: ${sittings.length}, гласувания: ${voteItems}, поименни депутати: ${namedDeputies.length}`);

const snapshot = {
  updated: new Date().toISOString().slice(0, 10),
  assembly: ns.A_ns_CL_value,
  deputies,
  profiles,
  kontrolDetails,
  sittings,
  namedDeputies,
  namedCodes,
};
writeFileSync(OUT, JSON.stringify(snapshot) + '\n');
console.log(`parliament-snapshot.json записан, обновен ${snapshot.updated}`);
