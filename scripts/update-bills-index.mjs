// Обновява src/data/bills-index.json — олекотен индекс на законопроектите
// на 52-рото Народно събрание от parliament.bg (GET /api/v1/bill/{id}).
//
// Защо статичен индекс: страницата на гласуването свързва гласуването със
// законопроекта по заседание (stenId) + заглавие (src/lib/bills.ts), а
// секцията „Законопроекти“ (/zakonoproekti) показва списъка и пътя на всеки
// законопроект. Нито една страница не трябва да чака сканиране на ~760
// ID-та при всяка заявка.
//
// Пуска се ръчно (node scripts/update-bills-index.mjs) или от ежедневната
// задача bills-index-update, която push-ва индекса към main при промяна.
// Винаги пресканира целия диапазон: стари законопроекти получават
// steno_hall месеци след внасянето. При неочакван формат гърми и НЕ
// презаписва индекса.

import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const FIRST_ID = 166934; // първи законопроект на 52-ро НС (52-654-01-1)
const ASSEMBLY = 52;
// В диапазона има големи празни дупки (от 761 ID само 304 са реални), затова
// не спираме след N празни, а сканираме до известен край и го разширяваме,
// ако близо до края се появи нов законопроект.
const KNOWN_LAST_ID = 167694; // последен известен към 22.12.2026
const TAIL = 120;
const CONCURRENCY = 8;
const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'data', 'bills-index.json');

async function fetchBill(id) {
  const res = await fetch(`https://www.parliament.bg/api/v1/bill/${id}`, {
    headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0 (compatible; politicompass.org)' },
  });
  if (!res.ok) throw new Error(`bill/${id}: HTTP ${res.status}`);
  const d = await res.json();
  if (d === null || typeof d !== 'object' || Array.isArray(d)) {
    throw new Error(`bill/${id}: неочакван формат (не е обект)`);
  }
  if (Object.keys(d).length === 0) return null; // празно ID
  if (d.L_Act_id !== id || typeof d.L_ActL_title !== 'string' || !d.L_ActL_title) {
    throw new Error(`bill/${id}: неочакван формат (липсва L_Act_id/L_ActL_title)`);
  }
  if (String(d.A_ns_folder) !== String(ASSEMBLY)) return null; // друго събрание
  const hallSeen = new Set();
  const hall = [];
  for (const h of d.steno_hall ?? []) {
    const key = `${h.Pl_Sten_id}|${h.L_Act_St_date}|${h.L_Act_St2_name}`;
    if (hallSeen.has(key)) continue;
    hallSeen.add(key);
    hall.push({ sten: h.Pl_Sten_id, date: h.L_Act_St_date, stage: h.L_Act_St2_name });
  }
  // Дати на „зала“ активност — втора котва при бъг Pl_Sten_id=0/1 в източника.
  const hallDates = [...new Set(
    (d.activity ?? [])
      .filter(a => typeof a.L_Act_St2_name === 'string' && a.L_Act_St2_name.startsWith('зала'))
      .map(a => a.L_Act_St_date),
  )].sort();
  // Вносител: депутати (imp_list с имена), Министерски съвет (imp_list_min,
  // сигнатура 52-602) или общ законопроект от няколко внесени (52-653,
  // без вносител в профила). Имената идват с главни букви.
  const titleCase = s => s.toLowerCase().replace(/(^|[\s-])(\p{L})/gu, (_, p, c) => p + c.toUpperCase());
  const mpNames = (d.imp_list ?? []).map(m =>
    titleCase([m.A_ns_MPL_Name1, m.A_ns_MPL_Name2, m.A_ns_MPL_Name3].filter(Boolean).join(' ')),
  );
  const by = mpNames.length
    ? { type: 'mp', names: mpNames }
    : (d.imp_list_min ?? []).length
      ? { type: 'ms', names: [] }
      : { type: 'common', names: [] };
  // Комисии, по които е разпределен: водеща + участващи.
  const committees = (d.dist_list ?? []).map(c => ({
    name: c.A_ns_CL_value,
    role: c.L_Act_DTL_value,
  }));
  // Етапи с резултат (приет/отхвърлен/обсъждане), без дубли от източника.
  const actSeen = new Set();
  const activity = [];
  for (const a of d.activity ?? []) {
    const key = `${a.L_Act_St_date}|${a.L_Act_St2_name}|${a.L_Act_St_name}|${a.A_ns_CL_value ?? ''}`;
    if (actSeen.has(key)) continue;
    actSeen.add(key);
    activity.push({
      date: a.L_Act_St_date,
      stage: a.L_Act_St2_name,
      result: a.L_Act_St_name,
      committee: a.A_ns_CL_value ?? null,
    });
  }
  activity.sort((a, b) => a.date.localeCompare(b.date));
  return {
    id,
    sign: d.L_Act_sign ?? null,
    title: d.L_ActL_title.trim(),
    date: (d.L_Act_date ?? '').slice(0, 10) || null,
    hall,
    hallDates,
    by,
    committees,
    activity,
    withdrawn: !!d.withdrawn,
    // Обнародване: брой и година на Държавен вестник, ако вече е излязъл.
    dv: d.L_Act_dv_iss ? { issue: String(d.L_Act_dv_iss), year: d.L_Act_dv_year ?? null } : null,
    finalTitle: (d.L_ActL_final ?? '').trim() || null,
  };
}

async function main() {
  const bills = [];
  let nextId = FIRST_ID;
  let lastRealId = FIRST_ID - 1;
  let endId = KNOWN_LAST_ID + TAIL;
  if (existsSync(OUT)) {
    try {
      const prev = JSON.parse(readFileSync(OUT, 'utf8'));
      const prevLast = Math.max(...(prev.bills ?? []).map(b => b.id), 0);
      if (prevLast > 0) endId = Math.max(endId, prevLast + TAIL);
    } catch { /* повреден стар индекс — сканираме от KNOWN_LAST_ID */ }
  }

  while (nextId <= endId) {
    const batch = Array.from({ length: Math.min(CONCURRENCY, endId - nextId + 1) }, (_, i) => nextId + i);
    const results = await Promise.all(batch.map(fetchBill));
    for (let i = 0; i < batch.length; i++) {
      if (results[i]) {
        bills.push(results[i]);
        lastRealId = batch[i];
        if (batch[i] > endId - 60) endId = batch[i] + TAIL; // новите продължават
      }
    }
    nextId += batch.length;
    if (nextId > FIRST_ID + 5000) throw new Error('Диапазонът стана твърде голям — провери FIRST_ID/събранието.');
  }

  if (bills.length < 100) {
    throw new Error(`Само ${bills.length} законопроекта — нещо не е наред, индексът не се презаписва.`);
  }
  bills.sort((a, b) => a.id - b.id);
  const index = { assembly: ASSEMBLY, updated: new Date().toISOString().slice(0, 10), bills };
  const json = JSON.stringify(index, null, 1) + '\n';
  if (existsSync(OUT) && readFileSync(OUT, 'utf8') === json) {
    console.log(`Без промяна: ${bills.length} законопроекта, последен ID ${lastRealId}.`);
    return;
  }
  writeFileSync(OUT, json);
  console.log(`Записан ${OUT}: ${bills.length} законопроекта, последен ID ${lastRealId}, ${json.length} байта.`);
}

main().catch(err => {
  console.error('Грешка:', err.message);
  process.exit(1);
});
