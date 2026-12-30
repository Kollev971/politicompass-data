// Обновява src/data/kontrol-index.json, олекотен индекс на парламентарния
// контрол в 52-рото Народно събрание от parliament.bg:
//   POST /api/v1/pl-enquiry/61  въпроси към министри
//   POST /api/v1/pl-enquiry/62  питания към министри
//   GET  /api/v1/coll-list-ns/bg групите на депутатите
// Тялото на POST е A_ns_id[id]=62 (вътрешен номер на 52-рото НС) и search=1.
//
// Защо статичен индекс: секцията „Парламентарен контрол“ (/kontrol) показва
// списъка и статистиките, а страницата на един въпрос взима файловете на
// въпроса и отговора от профила му в parliament.bg при отваряне. Списъкът е
// около 2,7 MB суров и не трябва да се тегли при всяка заявка.
//
// Пуска се ръчно (node scripts/update-kontrol-index.mjs) или от ежедневната
// задача, която push-ва индекса към main при промяна. При неочакван формат
// гърми и НЕ презаписва индекса.

import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ASSEMBLY = 52;
const ASSEMBLY_API_ID = 62; // вътрешен номер на 52-рото НС в API-то
const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'data', 'kontrol-index.json');
const HEADERS = { accept: 'application/json', 'user-agent': 'Mozilla/5.0 (compatible; politicompass.org)' };

const STATUS = {
  'отговорено': 'answered',
  'неотговорено': 'waiting',
  'в процес на обработка': 'waiting',
  'оттеглен': 'withdrawn',
  'в несъответствие с ПОДНС': 'noncompliant',
};

// Дългите тирета от източника стават запетая или късо тире, както в останалия сайт.
function clean(s) {
  return String(s ?? '')
    .replace(/\s*—\s*/g, ', ')
    .replace(/–/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

function titleCase(s) {
  return clean(s)
    .toLowerCase()
    .replace(/(^|[\s-])(\p{L})/gu, (_, sep, ch) => sep + ch.toUpperCase());
}

function groupLabel(short) {
  const g = clean(short).replace(/^ПГ\s+(на\s+)?/, '').replace(/^"|"$/g, '');
  if (g !== g.toUpperCase()) return g;
  // ВЪЗРАЖДАНЕ става Възраждане, но късите съкращения ГЕРБ, СДС и ДПС остават.
  return g
    .split(' ')
    .map(w => (w.length <= 4 && /\p{L}/u.test(w) ? w : titleCase(w)))
    .join(' ');
}

async function fetchList(kind) {
  const res = await fetch(`https://www.parliament.bg/api/v1/pl-enquiry/${kind}`, {
    method: 'POST',
    headers: { ...HEADERS, 'content-type': 'application/x-www-form-urlencoded' },
    body: `A_ns_id%5Bid%5D=${ASSEMBLY_API_ID}&search=1`,
  });
  if (!res.ok) throw new Error(`pl-enquiry/${kind}: HTTP ${res.status}`);
  const d = await res.json();
  if (!Array.isArray(d) || d.length === 0) {
    throw new Error(`pl-enquiry/${kind}: неочакван формат (не е непразен списък)`);
  }
  return d;
}

async function fetchGroups() {
  const res = await fetch('https://www.parliament.bg/api/v1/coll-list-ns/bg', { headers: HEADERS });
  if (!res.ok) throw new Error(`coll-list-ns/bg: HTTP ${res.status}`);
  const d = await res.json();
  if (!Array.isArray(d?.colListMP)) throw new Error('coll-list-ns/bg: неочакван формат (няма colListMP)');
  const groups = new Map();
  for (const m of d.colListMP) {
    if (m.A_ns_MP_id && m.A_ns_CL_value_short) groups.set(m.A_ns_MP_id, groupLabel(m.A_ns_CL_value_short));
  }
  return groups;
}

function toItem(kind, x, groups) {
  if (!Number.isInteger(x.ID) || typeof x.ANOT !== 'string' || !x.ANOT || !x.DATE_DOC || !x.RN_DOC) {
    throw new Error(`pl-enquiry/${kind}/${x.ID}: неочакван формат (липсва ID, тема, дата или номер)`);
  }
  const status = STATUS[x.PK_VA_S_value];
  if (!status) throw new Error(`pl-enquiry/${kind}/${x.ID}: непознат статус „${x.PK_VA_S_value}“`);
  const answerDate = (x.DAT_PISOTG || x.DAT_OTG || '').slice(0, 10) || null;
  return {
    id: x.ID,
    kind, // 61 въпрос, 62 питане
    sign: x.RN_DOC,
    title: clean(x.ANOT),
    date: x.DATE_DOC,
    status,
    // 835 писмен отговор, 836 отговор в зала.
    oral: x.VID_OTG === 836,
    answerDate: status === 'answered' ? answerDate : null,
    askers: (x.imp_list ?? []).map(p => ({
      name: titleCase(`${p.A_ns_MPL_Name1 ?? ''} ${p.A_ns_MPL_Name3 ?? ''}`),
      group: groups.get(p.A_ns_MP_id) ?? null,
    })),
    minister: clean(x.A_ns_MPL_Name1),
    post: clean(x.A_ns_MP_PosL_value),
  };
}

const [questions, enquiries, groups] = await Promise.all([fetchList(61), fetchList(62), fetchGroups()]);
const items = [
  ...questions.map(x => toItem(61, x, groups)),
  ...enquiries.map(x => toItem(62, x, groups)),
].sort((a, b) => b.date.localeCompare(a.date) || b.id - a.id);

if (items.length < 1000) throw new Error(`подозрително малко записи: ${items.length}, индексът не е презаписан`);
const ids = new Set(items.map(i => i.id));
if (ids.size !== items.length) throw new Error('повтарящи се ID в списъците, индексът не е презаписан');

const updated = new Date().toISOString().slice(0, 10);
writeFileSync(OUT, JSON.stringify({ assembly: ASSEMBLY, updated, items }) + '\n');
console.log(`kontrol-index.json: ${items.length} записа (${questions.length} въпроса, ${enquiries.length} питания), обновен ${updated}`);
