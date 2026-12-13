// recalc.js
// Движок пересчёта фактуры "снизу вверх". Чистая мутация: перезаписывает
// все производные поля (line.value, tier.value, razem*, invoice.summary),
// поэтому его можно безопасно перезапускать после любой правки qty/unitPrice/
// override в UI.

import { groupCodes, vehicleGroupCode } from './model.js';

/** Строка: value = qty*unitPrice, если не задан valueOverridden. */
function recalcLine(line) {
  if (!line.valueOverridden) {
    line.value = line.qty * line.unitPrice;
  }
  return line.value;
}

/** Tier/pickup: value всегда = qty*rate (override для них не предусмотрен). */
function recalcTier(tier) {
  tier.value = tier.qty * tier.rate;
  return tier;
}

function sumValue(lines) {
  return lines.reduce((s, l) => s + l.value, 0);
}

/**
 * Пересчитывает всю фактуру и записывает invoice.summary:
 *  - deliveryGroups: [{code, tiers:[{label, rate, qty, value}], razemQty, razemValue}] — по
 *    каждой группе доставки (основная первой); тиры суммируются по позиции ВНУТРИ группы
 *    (у машин одной группы одни и те же тиры), число тиров — максимум по машинам группы
 *  - pickupGroups: [{code, label, rate, qty, value}] — то же для отбора
 *  - deliveryGroup / pickupGroup — ОСНОВНАЯ группа (invoice.groups.*), как раньше;
 *    у фактуры с одной группой это и есть сумма по всем машинам
 *  - wynagrodzenie: {doreczenie, doreczenieQty, doreczenieDzien, doreczenieDzienQty,
 *    odbior, odbiorQty, uslugi, bonusMalus, dodatkowePozycje, ooh, razem}
 *    (doreczenieQty/odbiorQty — paczki по ВСЕМ группам: так печатает GLS)
 *  - oplaty: {razem} — Opłaty, В ОБЩИЙ razem НЕ входит
 * Возвращает тот же invoice (для удобства чейнинга).
 */
export function recalc(invoice) {
  const dCodes = groupCodes(invoice, 'delivery');
  const pCodes = groupCodes(invoice, 'pickup');
  const dGroups = new Map(dCodes.map((code) => [code, { code, tiers: [], razemQty: 0, razemValue: 0 }]));
  const pGroups = new Map(pCodes.map((code) => [code, { code, label: null, rate: null, qty: 0, value: 0 }]));

  let doreczenie = 0;
  let doreczenieQty = 0;
  let doreczenieDzien = 0;
  let doreczenieDzienQty = 0;
  let odbior = 0;
  let odbiorQty = 0;
  let uslugi = 0;
  let bonusMalus = 0;
  let dodatkowe = 0;
  let ooh = 0;

  for (const v of invoice.vehicles) {
    // старые сохранённые invoice (sessionStorage) — без блока "за день"
    if (!Array.isArray(v.daily)) v.daily = [];

    // delivery — по группе машины
    const dg = dGroups.get(vehicleGroupCode(invoice, v, 'delivery'));
    v.delivery.tiers.forEach((tier, i) => {
      recalcTier(tier);
      if (!dg.tiers[i]) dg.tiers[i] = { label: tier.label, rate: tier.rate, qty: 0, value: 0 };
      dg.tiers[i].qty += tier.qty;
      dg.tiers[i].value += tier.value;
    });
    v.delivery.razemQty = v.delivery.tiers.reduce((s, t) => s + t.qty, 0);
    v.delivery.razemValue = v.delivery.tiers.reduce((s, t) => s + t.value, 0);
    dg.razemQty += v.delivery.razemQty;
    dg.razemValue += v.delivery.razemValue;
    doreczenie += v.delivery.razemValue;
    doreczenieQty += v.delivery.razemQty;

    // pickup — по группе машины
    recalcTier(v.pickup);
    const pg = pGroups.get(vehicleGroupCode(invoice, v, 'pickup'));
    if (pg.label === null || (pg.qty === 0 && v.pickup.qty > 0)) {
      pg.label = v.pickup.label;
      pg.rate = v.pickup.rate;
    }
    pg.qty += v.pickup.qty;
    pg.value += v.pickup.value;
    odbior += v.pickup.value;
    odbiorQty += v.pickup.qty;

    // "Pojazdy (za dzień)" — оплата за день. В Wynagrodzenie ogółem GLS печатает
    // строку "Doręczenie (za dzień)": Wartość = сумма этих блоков, Paczki =
    // paczki машин, которые работали "за день" (в Listopad 2026: 32+42=74).
    v.daily.forEach(recalcLine);
    v.dailyRazem = sumValue(v.daily);
    doreczenieDzien += v.dailyRazem;
    if (v.daily.length) doreczenieDzienQty += v.delivery.razemQty;

    // ooh / surcharges (Usługi Dopłaty) / bonusMalus / extra (Dodatkowe pozycje)
    v.ooh.forEach(recalcLine);
    v.oohRazem = sumValue(v.ooh);
    ooh += v.oohRazem;

    v.surcharges.forEach(recalcLine);
    v.surchargesRazem = sumValue(v.surcharges);
    uslugi += v.surchargesRazem;

    v.bonusMalus.forEach(recalcLine);
    v.bonusMalusRazem = sumValue(v.bonusMalus);
    bonusMalus += v.bonusMalusRazem;

    v.extra.forEach(recalcLine);
    v.extraRazem = sumValue(v.extra);
    dodatkowe += v.extraRazem;
  }

  // тиры без единой машины (дыры по позиции) — нулевые
  dGroups.forEach((g) => {
    for (let i = 0; i < g.tiers.length; i += 1) if (!g.tiers[i]) g.tiers[i] = { label: '', rate: 0, qty: 0, value: 0 };
  });

  // Opłaty — отдельная таблица, свой RAZEM, в общий итог не входит
  invoice.fees.forEach(recalcLine);
  const feesRazem = sumValue(invoice.fees);

  const razem = doreczenie + doreczenieDzien + odbior + uslugi + bonusMalus + dodatkowe + ooh;

  const deliveryGroups = [...dGroups.values()];
  const pickupGroups = [...pGroups.values()];
  const mainD = deliveryGroups[0];
  const mainP = pickupGroups[0];

  invoice.summary = {
    deliveryGroups,
    pickupGroups,
    deliveryGroup: { tiers: mainD.tiers, razemQty: mainD.razemQty, razemValue: mainD.razemValue },
    pickupGroup: { qty: mainP.qty, value: mainP.value },
    wynagrodzenie: {
      doreczenie,
      doreczenieQty,
      doreczenieDzien,
      doreczenieDzienQty,
      odbior,
      odbiorQty,
      uslugi,
      bonusMalus,
      dodatkowePozycje: dodatkowe,
      ooh,
      razem,
    },
    oplaty: { razem: feesRazem },
  };

  return invoice;
}
