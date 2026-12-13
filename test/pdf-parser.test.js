// test/pdf-parser.test.js
// Запуск: node test/pdf-parser.test.js (или npm test).
//
// Гоняет парсер (src/pdf/*) на РЕАЛЬНЫХ образцах через pdf.js — в Node берём
// его из pdfjs-dist/legacy/build (devDependency, нужен только для этого
// теста; в браузере используется вендоренная копия в vendor/pdfjs/, см.
// src/pdf/load-browser.js — код разбора в обоих случаях один и тот же,
// tokenize.js/parse-invoice.js от pdf.js не зависят).
//
// Два образца — реальные деловые фактуры, оба в .gitignore (см. корень
// репо), поэтому на машинах без них (например CI) соответствующий блок
// теста аккуратно пропускается, а не падает: "нет образца" — это не "тест
// сломан". Если нет НИ ОДНОГО образца — весь файл пропускается целиком.
//
//   10082026.pdf — 5 машин, оригинальный образец Этапа 3/4.
//   325.pdf — 9 машин + виртуальная позиция без номера машины, другие
//     границы весовых тиров доставки, новые коды Opłaty — образец, на
//     котором нашлись и были исправлены реальные баги парсера: тиры
//     доставки были не динамические, "Pojazd" без номера падал, а
//     "Numer pojazdu" в Opłaty распознавался только для уже известных id
//     (ломалось на машине, которая нигде больше в фактуре не встречается).
//   092026.pdf — 5 машин (новая 1230, 1299 нет) + виртуальная позиция; номер группы
//     доставки другой (5000000215/000017 вместо .../000010) — образец, на
//     котором нашёлся хардкод номеров групп в парсере: тип блока
//     (pickup/delivery) определяется теперь по структуре (1 строка
//     "Ponad 0" / 3 тира), а сам номер читается дословно в invoice.groups.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { tokenizePdf } from '../src/pdf/tokenize.js';
import { parseTokens } from '../src/pdf/parse-invoice.js';
import { reconcile } from '../src/pdf/reconcile.js';
import { recalc } from '../src/recalc.js';
import { formatPLN } from '../src/format.js';
import { buildPrintModel } from '../src/print-model.js';
import { paginate } from '../src/print-layout.js';
import { buildComparison } from '../src/compare.js';
import { vehicleBase, vehicleBreakdown } from '../src/salary-calc.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE_PATH = path.join(__dirname, '..', '10082026.pdf');
const SAMPLE2_PATH = path.join(__dirname, '..', '325.pdf');
const SAMPLE3_PATH = path.join(__dirname, '..', '092026.pdf');
// LPL, Wrzesień 2026 — 10 машин + общий блок, 11 страниц (тот же формат, что 325.pdf)
const SAMPLE4_PATH = path.join(__dirname, '..', 'lpl-092026.pdf');
// LPL, Listopad 2026 — ДВЕ группы доставки (.../000010 три тира и .../000016
// одна строка «Ponad 0» по 5,20), новый блок "Pojazdy (za dzień)" и новая строка
// "Doręczenie (za dzień)" в Wynagrodzenie ogółem, 15 страниц
const SAMPLE5_PATH = path.join(__dirname, '..', 'lpl-112026.pdf');

const sample1Exists = fs.existsSync(SAMPLE_PATH);
const sample2Exists = fs.existsSync(SAMPLE2_PATH);
const sample3Exists = fs.existsSync(SAMPLE3_PATH);
const sample4Exists = fs.existsSync(SAMPLE4_PATH);
const sample5Exists = fs.existsSync(SAMPLE5_PATH);

if (!sample1Exists && !sample2Exists && !sample3Exists && !sample4Exists && !sample5Exists) {
  console.log(
    'SKIP test/pdf-parser.test.js — ни одного образца фактуры нет локально (см. .gitignore в корне репо), это ожидаемо вне машины автора.'
  );
  process.exit(0);
}

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

async function parsePdf(samplePath) {
  const data = new Uint8Array(fs.readFileSync(samplePath));
  const pdfDocument = await getDocument({ data, useWorkerFetch: false, isEvalSupported: false }).promise;
  const { tokens, tokenPages, tokenY, pages } = await tokenizePdf(pdfDocument);
  const report = parseTokens(tokens, tokenPages, tokenY);
  recalc(report.invoice);
  report.pdfPageCount = pages.length ? pages[0].total : null;
  return report;
}

// СТРУКТУРА РАСПЕЧАТКИ 1-в-1: порядок блоков из PDF (invoice.layout) и наша
// пагинация «как у GLS» (print-layout.js) должны давать столько же страниц,
// сколько в оригинале, а каждый блок — начинаться на той же странице, где он
// начинается в PDF (страница якоря из tokenPages). Это регрессионный тест на
// то, что проверялось PyMuPDF-геометрией при разработке (см. CLAUDE.md).
function assertPrintStructureMatchesPdf(report, label) {
  const inv = report.invoice;
  assert.ok(Array.isArray(inv.layout) && inv.layout.length > 0, `${label}: layout пуст`);
  const model = buildPrintModel(inv);
  const { pages, blockPages } = paginate(model);
  assert.equal(pages.length, report.pdfPageCount, `${label}: число страниц печати ≠ числу страниц PDF`);
  const mismatches = model.blocks.filter((b) => b.page != null && blockPages.get(b.key) !== b.page).map((b) => `${b.key}: у нас стр. ${blockPages.get(b.key)}, в PDF стр. ${b.page}`);
  assert.deepEqual(mismatches, [], `${label}: блоки начинаются не на тех страницах:\n${mismatches.join('\n')}`);
  // сравнение фактуры с самой собой — identical, страницы «из PDF»
  const cmp = buildComparison(inv, structuredClone(inv));
  assert.equal(cmp.summary.identical, true);
  assert.equal(cmp.origPagesFromPdf, true);
  assert.equal(cmp.summary.pagesSame, true);
}

// ============================================================
// 10082026.pdf — 5 машин
// ============================================================
if (sample1Exists) {
  let parsedInvoice;
  let parsedReport;

  test('[10082026.pdf] парсер разбирает образец без исключений и без нераспознанных токенов документа', async () => {
    parsedReport = await parsePdf(SAMPLE_PATH);
    parsedInvoice = parsedReport.invoice;
    const docWarnings = parsedReport.warnings.filter((w) => w.section === 'document');
    assert.deepEqual(docWarnings, [], `остались нераспознанные токены: ${JSON.stringify(docWarnings)}`);
    assert.equal(parsedReport.pdfPageCount, 7);
  });

  test('[10082026.pdf] ACCEPTANCE: 5 машин, как в фикстуре (1203/1210/1220/1240/1299)', () => {
    const ids = parsedInvoice.vehicles.map((v) => v.id).sort();
    assert.deepEqual(ids, ['1203', '1210', '1220', '1240', '1299']);
  });

  test('[10082026.pdf] ACCEPTANCE: Wynagrodzenie ogółem RAZEM = 60 863,83', () => {
    assert.equal(formatPLN(parsedInvoice.summary.wynagrodzenie.razem), '60 863,83');
  });

  test('[10082026.pdf] ACCEPTANCE: Opłaty RAZEM = 3 070,23', () => {
    assert.equal(formatPLN(parsedInvoice.summary.oplaty.razem), '3 070,23');
  });

  test('[10082026.pdf] ACCEPTANCE: header фактуры разобран дословно', () => {
    assert.equal(parsedInvoice.header.period, 'Lipiec 2026');
    assert.equal(parsedInvoice.header.printDate, '10.08.2026');
    assert.equal(parsedInvoice.header.supplierName, 'MELBUS EDHAR LEKH');
    assert.equal(parsedInvoice.header.supplierNo, '6169907899');
    assert.equal(parsedInvoice.header.contractNo, '4600003440');
  });

  test('[10082026.pdf] ACCEPTANCE: valueOverridden строки в Opłaty подхвачены парсером (NP_ELOADING, NP_REINV_DEL)', () => {
    const eloading = parsedInvoice.fees.find((f) => f.name === 'NP_ELOADING');
    const reinvDel = parsedInvoice.fees.find((f) => f.name === 'NP_REINV_DEL');
    assert.ok(eloading.valueOverridden, 'NP_ELOADING должен быть помечен valueOverridden (qty*unitPrice=131.00 != 130.76)');
    assert.equal(eloading.value, 13076);
    assert.ok(reinvDel.valueOverridden, 'NP_REINV_DEL должен быть помечен valueOverridden (qty*unitPrice=1793.00 != 1792.99)');
    assert.equal(reinvDel.value, 179299);
  });

  test('[10082026.pdf] ОБЯЗАТЕЛЬНАЯ СВЕРКА: все суммы, посчитанные recalc(), совпадают с напечатанными в PDF', () => {
    const rows = reconcile(parsedInvoice, parsedReport.printed);
    assert.ok(rows.length > 20, `сверка должна дать много строк (по каждой машине и блоку), получили ${rows.length}`);
    const bad = rows.filter((r) => !r.ok);
    assert.deepEqual(bad, [], `есть расхождения со сверкой PDF:\n${JSON.stringify(bad, null, 2)}`);
  });

  test('[10082026.pdf] парсер не выдал предупреждений — образец полностью распознан', () => {
    assert.deepEqual(parsedReport.warnings, [], `есть предупреждения:\n${JSON.stringify(parsedReport.warnings, null, 2)}`);
  });
} else {
  console.log('SKIP блока 10082026.pdf — файла нет локально.');
}

// ============================================================
// 325.pdf — 9 машин + виртуальная позиция, другие тиры, новые коды Opłaty
// ============================================================
if (sample2Exists) {
  let parsedInvoice;
  let parsedReport;

  test('[325.pdf] парсер разбирает образец без исключений и без нераспознанных токенов документа', async () => {
    parsedReport = await parsePdf(SAMPLE2_PATH);
    parsedInvoice = parsedReport.invoice;
    const docWarnings = parsedReport.warnings.filter((w) => w.section === 'document');
    assert.deepEqual(docWarnings, [], `остались нераспознанные токены: ${JSON.stringify(docWarnings)}`);
  });

  test('[325.pdf] ACCEPTANCE: 9 реальных машин + 1 виртуальная (общие позиции без Pojazd)', () => {
    const ids = parsedInvoice.vehicles.map((v) => v.id);
    const real = ids.filter((id) => id !== '_общие');
    assert.equal(real.length, 9, `должно быть 9 реальных машин, получили ${real.length}: ${real.join(', ')}`);
    assert.deepEqual(
      real.sort(),
      ['5110', '5125', '5130', '5150', '5156', '5160', '5170', '5180', '5190']
    );
    assert.ok(ids.includes('_общие'), 'должна быть виртуальная машина для строк без номера Pojazd (например "Dopłata paliwowa")');
  });

  test('[325.pdf] ACCEPTANCE: Wynagrodzenie ogółem RAZEM = 62 584,71', () => {
    assert.equal(formatPLN(parsedInvoice.summary.wynagrodzenie.razem), '62 584,71');
  });

  test('[325.pdf] ACCEPTANCE: Opłaty RAZEM = 2 587,37', () => {
    assert.equal(formatPLN(parsedInvoice.summary.oplaty.razem), '2 587,37');
  });

  test('[325.pdf] header: двухстрочное "Nazwa dostawcy" склеено через перевод строки (как в PDF)', () => {
    assert.equal(parsedInvoice.header.supplierName, 'LPL LOGISTICS SPOLKA Z OGRANICZONA\nODPOWIEDZIALNOSCIA');
    assert.equal(parsedInvoice.header.supplierNo, '6169909751');
    assert.equal(parsedInvoice.header.contractNo, '4600006032');
  });

  test('[325.pdf] названия тиров доставки читаются динамически из PDF, не хардкод', () => {
    const withDelivery = parsedInvoice.vehicles.find((v) => v.id !== '_общие' && v.delivery.razemQty > 0);
    const labels = withDelivery.delivery.tiers.map((t) => t.label);
    // в этом образце другие пороги, чем в 10082026.pdf (Poniżej 3500/3500-4800/Ponad 4800)
    assert.deepEqual(labels, ['Poniżej 4600', '4600-6400', 'Ponad 6400']);
  });

  test('[325.pdf] Opłaty с новыми кодами Materiał (NP_WORKING_*) распознаны, не только известные коды', () => {
    const codes = parsedInvoice.fees.map((f) => f.name);
    ['NP_WORKING_BLZKP', 'NP_WORKING_POL_M', 'NP_WORKING_STK_EVO', 'NP_WORKING_TSE_M'].forEach((code) => {
      assert.ok(codes.includes(code), `код "${code}" должен быть распознан среди строк Opłaty`);
    });
  });

  test('[325.pdf] ОБЯЗАТЕЛЬНАЯ СВЕРКА: все суммы, посчитанные recalc(), совпадают с напечатанными в PDF', () => {
    const rows = reconcile(parsedInvoice, parsedReport.printed);
    assert.ok(rows.length > 20, `сверка должна дать много строк, получили ${rows.length}`);
    const bad = rows.filter((r) => !r.ok);
    assert.deepEqual(bad, [], `есть расхождения со сверкой PDF:\n${JSON.stringify(bad, null, 2)}`);
  });

  test('[325.pdf] парсер не выдал предупреждений — образец полностью распознан', () => {
    assert.deepEqual(parsedReport.warnings, [], `есть предупреждения:\n${JSON.stringify(parsedReport.warnings, null, 2)}`);
  });
} else {
  console.log('SKIP блока 325.pdf — файла нет локально.');
}

// ============================================================
// 092026.pdf — 5 машин, группа доставки .../000017, два NP_PNLT_KU_NPD
// ============================================================
if (sample3Exists) {
  let parsedInvoice;
  let parsedReport;

  test('[092026.pdf] парсер разбирает образец без исключений и без нераспознанных токенов документа', async () => {
    parsedReport = await parsePdf(SAMPLE3_PATH);
    parsedInvoice = parsedReport.invoice;
    const docWarnings = parsedReport.warnings.filter((w) => w.section === 'document');
    assert.deepEqual(docWarnings, [], `остались нераспознанные токены: ${JSON.stringify(docWarnings)}`);
  });

  test('[092026.pdf] ACCEPTANCE: 5 реальных машин (с новой 1230, без 1299) + 1 виртуальная', () => {
    const ids = parsedInvoice.vehicles.map((v) => v.id);
    const real = ids.filter((id) => id !== '_общие');
    assert.deepEqual(real.sort(), ['1203', '1210', '1220', '1230', '1240']);
    assert.ok(ids.includes('_общие'), 'должна быть виртуальная машина для общего блока "Pojazd" без номера');
  });

  test('[092026.pdf] номера групп читаются из PDF дословно, не хардкод (delivery .../000017)', () => {
    assert.equal(parsedInvoice.groups.delivery, '5000000215/000017');
    assert.equal(parsedInvoice.groups.pickup, '5000000215/000004');
  });

  test('[092026.pdf] ACCEPTANCE: Wynagrodzenie ogółem — все 6 компонентов + RAZEM = 79 286,62', () => {
    const w = parsedInvoice.summary.wynagrodzenie;
    assert.equal(formatPLN(w.doreczenie), '63 637,69');
    assert.equal(parsedInvoice.summary.deliveryGroup.razemQty, 9713);
    assert.equal(formatPLN(w.odbior), '2 174,64');
    assert.equal(parsedInvoice.summary.pickupGroup.qty, 1768);
    assert.equal(formatPLN(w.uslugi), '-6 134,30');
    assert.equal(formatPLN(w.bonusMalus), '1 202,00');
    assert.equal(formatPLN(w.dodatkowePozycje), '13 142,44');
    assert.equal(formatPLN(w.ooh), '5 264,15');
    assert.equal(formatPLN(w.razem), '79 286,62');
  });

  test('[092026.pdf] ACCEPTANCE: Opłaty RAZEM = 1 386,24', () => {
    assert.equal(formatPLN(parsedInvoice.summary.oplaty.razem), '1 386,24');
  });

  test('[092026.pdf] ставки после загрузки: тиры 7,10 / 6,67 / 6,13, Odbiór 1,23', () => {
    const v = parsedInvoice.vehicles.find((x) => x.id === '1203');
    assert.deepEqual(v.delivery.tiers.map((t) => t.rate), [710, 667, 613]);
    assert.equal(v.pickup.rate, 123);
    assert.deepEqual(v.delivery.tiers.map((t) => t.label), ['Poniżej 3500', '3500-4800', 'Ponad 4800']);
  });

  test('[092026.pdf] машина 1240 без блока Bonus/Malus — остальные под-таблицы на месте', () => {
    const v = parsedInvoice.vehicles.find((x) => x.id === '1240');
    assert.deepEqual(v.bonusMalus, []);
    assert.ok(v.surcharges.length > 0, 'Usługi (Dopłaty) у 1240 должны быть');
  });

  test('[092026.pdf] PGB с префиксом S_ распознаны как строки', () => {
    const all = parsedInvoice.vehicles.flatMap((v) => [...v.ooh, ...v.surcharges, ...v.bonusMalus, ...v.extra]);
    assert.ok(all.some((l) => l.name === 'PGB (S_17681267490)'), 'ожидалась строка "PGB (S_17681267490)"');
  });

  test('[092026.pdf] общий блок "Pojazd" без номера: Usługi dodatkowe/Extra doręczenia → Dodatkowe pozycje, итог 10 881,20', () => {
    const virt = parsedInvoice.vehicles.find((x) => x.id === '_общие');
    assert.ok(virt.extra.some((l) => l.name.startsWith('Usługi dodatkowe (')));
    assert.ok(virt.extra.some((l) => l.name.startsWith('Extra doręczenia (')));
    assert.equal(formatPLN(virt.extraRazem), '10 881,20');
  });

  test('[092026.pdf] Opłaty: две строки NP_PNLT_KU_NPD (1220 и 1240) обе сохранены с номером машины', () => {
    const rows = parsedInvoice.fees.filter((f) => f.name === 'NP_PNLT_KU_NPD');
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((r) => r.vehicle).sort(), ['1220', '1240']);
    assert.ok(rows.every((r) => r.opis === 'Nieprawidłowe potwierdz. dor. prz'));
  });

  test('[092026.pdf] ОБЯЗАТЕЛЬНАЯ СВЕРКА: все суммы, посчитанные recalc(), совпадают с напечатанными в PDF', () => {
    const rows = reconcile(parsedInvoice, parsedReport.printed);
    assert.ok(rows.length > 20, `сверка должна дать много строк, получили ${rows.length}`);
    const bad = rows.filter((r) => !r.ok);
    assert.deepEqual(bad, [], `есть расхождения со сверкой PDF:
${JSON.stringify(bad, null, 2)}`);
  });

  test('[092026.pdf] парсер не выдал предупреждений — образец полностью распознан', () => {
    assert.deepEqual(parsedReport.warnings, [], `есть предупреждения:
${JSON.stringify(parsedReport.warnings, null, 2)}`);
  });
} else {
  console.log('SKIP блока 092026.pdf — файла нет локально.');
}


// ============================================================
// Структура распечатки 1-в-1 с PDF (layout + пагинация) — все образцы
// ============================================================
if (sample1Exists) {
  test('[10082026.pdf] печать: 7 страниц, каждый блок начинается на той же странице, что в PDF', async () => {
    assertPrintStructureMatchesPdf(await parsePdf(SAMPLE_PATH), '10082026.pdf');
  });
}
if (sample2Exists) {
  test('[325.pdf] layout: у 5150 ДВА блока Usługi pojazdów (CashService… и Rabat+Bonus/Malus+Dodatkowe), общий блок без номера первым', async () => {
    const report = await parsePdf(SAMPLE2_PATH);
    const layout = report.invoice.layout;
    const usl5150 = layout.filter((e) => e.kind === 'uslugi' && e.vehicle === '5150');
    assert.equal(usl5150.length, 2);
    assert.deepEqual(usl5150[0].tables, ['surcharges']);
    assert.deepEqual(usl5150[1].tables, ['surcharges', 'bonusMalus', 'extra']);
    assert.equal(usl5150[0].page, 7);
    assert.equal(usl5150[1].page, 8);
    const firstUsl = layout.find((e) => e.kind === 'uslugi');
    assert.equal(firstUsl.vehicle, '_общие');
    // строки несут seg своего блока
    const v = report.invoice.vehicles.find((x) => x.id === '5150');
    assert.deepEqual([...new Set(v.surcharges.map((l) => l.seg))], [usl5150[0].seg, usl5150[1].seg]);
    assert.ok(v.bonusMalus.every((l) => l.seg === usl5150[1].seg));
    // порядок delivery-блоков — как в PDF: 5156 между 5150 и 5160, а не в конце
    const deliveries = layout.filter((e) => e.kind === 'delivery').map((e) => e.vehicle);
    assert.deepEqual(deliveries, ['5110', '5125', '5130', '5150', '5156', '5160', '5170', '5180', '5190']);
  });
  test('[325.pdf] печать: 11 страниц, каждый блок начинается на той же странице, что в PDF', async () => {
    assertPrintStructureMatchesPdf(await parsePdf(SAMPLE2_PATH), '325.pdf');
  });
}
if (sample3Exists) {
  test('[092026.pdf] печать: 8 страниц, каждый блок начинается на той же странице, что в PDF', async () => {
    assertPrintStructureMatchesPdf(await parsePdf(SAMPLE3_PATH), '092026.pdf');
  });
}

// ============================================================
// lpl-092026.pdf — LPL Wrzesień 2026 (регрессия: прежний формат)
// ============================================================
if (sample4Exists) {
  test('[lpl-092026.pdf] без предупреждений, сверка зелёная, RAZEM 89 199,06', async () => {
    const report = await parsePdf(SAMPLE4_PATH);
    assert.deepEqual(report.warnings, [], JSON.stringify(report.warnings, null, 2));
    const bad = reconcile(report.invoice, report.printed).filter((r) => !r.ok);
    assert.deepEqual(bad, [], JSON.stringify(bad, null, 2));
    assert.equal(formatPLN(report.invoice.summary.wynagrodzenie.razem), '89 199,06');
    assert.equal(report.invoice.summary.deliveryGroups.length, 1, 'одна группа доставки');
    assert.ok(!report.invoice.vehicles.some((v) => v.daily.length), 'оплаты за день в этой фактуре нет');
  });
  test('[lpl-092026.pdf] печать: 11 страниц, каждый блок начинается на той же странице, что в PDF', async () => {
    const report = await parsePdf(SAMPLE4_PATH);
    assert.equal(report.pdfPageCount, 11);
    assertPrintStructureMatchesPdf(report, 'lpl-092026.pdf');
    // строки Wynagrodzenie — прежние шесть, без "за день"
    const wyn = buildPrintModel(report.invoice).blocks.find((b) => b.kind === 'wynagrodzenie');
    assert.deepEqual(wyn.tables[0].rows.map((r) => r.name), ['Doręczenie (za paczkę)', 'Odbiór (za paczkę)', 'Usługi', 'Bonus/Malus', 'Dodatkowe pozycje', 'OOH']);
  });
}

// ============================================================
// lpl-112026.pdf — LPL Listopad 2026: две группы доставки + оплата за день
// ============================================================
if (sample5Exists) {
  let report;
  let inv;
  test('[lpl-112026.pdf] разбор без предупреждений: 12 машин + общий блок, 15 страниц', async () => {
    report = await parsePdf(SAMPLE5_PATH);
    inv = report.invoice;
    assert.deepEqual(report.warnings, [], JSON.stringify(report.warnings, null, 2));
    assert.equal(report.pdfPageCount, 15);
    const real = inv.vehicles.map((v) => v.id).filter((id) => id !== '_общие');
    assert.deepEqual(real, ['5102', '5103', '5110', '5120', '5125', '5135', '5150', '5170', '5180', '5190', '5192', '5193']);
  });

  test('[lpl-112026.pdf] две группы доставки: основная .../000010 (3 тира), 5192/5193 — .../000016 (Ponad 0 по 5,20)', () => {
    assert.equal(inv.groups.delivery, '5000000712/000010');
    assert.equal(inv.groups.pickup, '5000000712/000004');
    const v5192 = inv.vehicles.find((v) => v.id === '5192');
    assert.equal(v5192.deliveryGroup, '5000000712/000016');
    assert.deepEqual(v5192.delivery.tiers.map((t) => [t.label, t.qty, t.rate]), [['Ponad 0', 32, 520]]);
    assert.equal(inv.vehicles.find((v) => v.id === '5102').deliveryGroup, undefined, 'основная группа — без своего кода');
    const groups = inv.summary.deliveryGroups.map((g) => [g.code, g.razemQty, formatPLN(g.razemValue), g.tiers.length]);
    assert.deepEqual(groups, [
      ['5000000712/000010', 13942, '79 445,06', 3],
      ['5000000712/000016', 74, '384,80', 1],
    ]);
    // основная сводка не смешана со второй группой
    assert.deepEqual(inv.summary.deliveryGroup.tiers.map((t) => t.qty), [4600, 1800, 7542]);
  });

  test('[lpl-112026.pdf] "Pojazdy (za dzień)": 5192 и 5193 по 1 дню × 300,00; Wynagrodzenie — Doręczenie (za dzień) 74 / 600,00', () => {
    ['5192', '5193'].forEach((id) => {
      const v = inv.vehicles.find((x) => x.id === id);
      assert.deepEqual(v.daily.map((l) => [l.name, l.qty, l.unitPrice, l.value]), [['Dni', 1, 30000, 30000]]);
    });
    const w = inv.summary.wynagrodzenie;
    assert.equal(formatPLN(w.doreczenie), '79 829,86');
    assert.equal(w.doreczenieQty, 14016);
    assert.equal(formatPLN(w.doreczenieDzien), '600,00');
    assert.equal(w.doreczenieDzienQty, 74);
    assert.equal(formatPLN(w.odbior), '7 329,40');
    assert.equal(formatPLN(w.uslugi), '-8 365,90');
    assert.equal(formatPLN(w.bonusMalus), '508,00');
    assert.equal(formatPLN(w.dodatkowePozycje), '5 841,98');
    assert.equal(formatPLN(w.ooh), '3 605,48');
    assert.equal(formatPLN(w.razem), '89 348,82');
    assert.equal(formatPLN(inv.summary.oplaty.razem), '2 854,40');
  });

  test('[lpl-112026.pdf] ОБЯЗАТЕЛЬНАЯ СВЕРКА: всё совпадает с PDF, включая обе группы и оплату за день', () => {
    const rows = reconcile(inv, report.printed);
    const bad = rows.filter((r) => !r.ok);
    assert.deepEqual(bad, [], JSON.stringify(bad, null, 2));
    const labels = rows.map((r) => r.label);
    assert.ok(labels.includes('Doręczenie — ogółem, grupa 5000000712/000016 (Wartość)'));
    assert.ok(labels.includes('Pojazd 5193 — Doręczenie, za dzień RAZEM'));
    assert.ok(labels.includes('Wynagrodzenie ogółem — Doręczenie (za dzień)'));
  });

  test('[lpl-112026.pdf] печать: 15 страниц, блоки на тех же страницах; обе сводки доставки, блоки за день, строка за день в итоге', () => {
    assertPrintStructureMatchesPdf(report, 'lpl-112026.pdf');
    const blocks = buildPrintModel(inv).blocks;
    const overall = blocks.filter((b) => b.kind === 'overall-delivery');
    assert.deepEqual(overall.map((b) => b.bars[1].code), ['5000000712/000010', '5000000712/000016']);
    assert.deepEqual(overall[1].tables[0].rows.map((r) => [r.name, r.qty, r.unitPrice]), [['Ponad 0', 74, 520]]);
    const d5192 = blocks.find((b) => b.key === 'delivery:5192');
    assert.equal(d5192.bars[1].code, '5000000712/000016');
    const daily = blocks.filter((b) => b.kind === 'daily').map((b) => b.vehicle);
    assert.deepEqual(daily, ['5192', '5193']);
    // порядок: доставка → за день → OOH (как в PDF)
    const kinds = blocks.map((b) => b.kind);
    assert.ok(kinds.lastIndexOf('delivery') < kinds.indexOf('daily') && kinds.lastIndexOf('daily') < kinds.indexOf('ooh'));
    const wyn = blocks.find((b) => b.kind === 'wynagrodzenie');
    assert.deepEqual(wyn.tables[0].rows.map((r) => r.name), ['Doręczenie (za paczkę)', 'Doręczenie (za dzień)', 'Odbiór (za paczkę)', 'Usługi', 'Bonus/Malus', 'Dodatkowe pozycje', 'OOH']);
    assert.deepEqual(wyn.tables[0].rows.slice(0, 2).map((r) => r.qty), [14016, 74]);
  });

  test('[lpl-112026.pdf] зарплаты: сумма баз машин = RAZEM (оплата за день входит в базу 5192/5193)', () => {
    const total = inv.vehicles.reduce((s, v) => s + vehicleBase(v), 0);
    assert.equal(total, inv.summary.wynagrodzenie.razem);
    assert.equal(vehicleBreakdown(inv.vehicles.find((v) => v.id === '5192')).dzien, 30000);
  });
}

let failed = 0;
for (const { name, fn } of tests) {
  try {
    // eslint-disable-next-line no-await-in-loop
    await fn();
    console.log(`  ok  ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`FAIL  ${name}`);
    console.log(`      ${err.message}`);
  }
}
console.log(`\n${tests.length - failed}/${tests.length} passed`);
if (failed > 0) process.exit(1);
