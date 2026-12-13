// src/pdf/parse-invoice.js
// Разбор фактуры GLS из плоского потока токенов (см. tokenize.js) в нашу
// модель (model.js). Чистая функция — никакой зависимости от pdf.js, поэтому
// легко тестируется отдельно от чтения самого PDF.
//
// ГЛАВНЫЙ ПРИНЦИП: НИЧЕГО ИЗ ДАННЫХ ФАКТУРЫ НЕ ЗАХАРДКОЖЕНО. Мы трижды ловили
// баги из-за "констант", которые оказались переменными от фактуры к фактуре:
// границы тиров (3500→4600), код группы доставки (000010→000017), "Pojazd"
// без номера. Поэтому:
//   - номера машин — любые строки, любое их количество;
//   - код "Grupa pojazdów" читается дословно (invoice.groups), тип блока
//     (pickup/delivery) определяется ПО СОДЕРЖИМОМУ: подпись перед RAZEM:
//     ("Odbiór, za paczkę" / "Doręczenie, za paczkę"), а если её нет —
//     по числу строк (одна строка "Ponad 0" = pickup, несколько тиров =
//     delivery);
//   - тиров доставки любое число (2, 3, 4…), названия и ставки дословно;
//   - у машины может не быть ЛЮБОГО блока (GLS не печатает под-таблицу с
//     0 строк и блок pickup/delivery с 0 паczek) — дефолт для отсутствующего
//     блока берётся из ЭТОЙ ЖЕ фактуры (общая сводка/другая машина), а
//     константы model.js — только когда в фактуре вообще нет образца;
//   - блоки читаются в ЛЮБОМ порядке (диспетчер по якорю, см. parseTokens),
//     повторные вхождения блока для той же машины (перенос таблицы на
//     следующую страницу с повторной шапкой "Pojazd"+id) СКЛЕИВАЮТСЯ, а не
//     затирают предыдущее; повторно напечатанная шапка колонок внутри
//     таблицы пропускается.
//
// СТРУКТУРА ФАКТУРЫ (якоря):
//   header: "Specyfikacja miesięczna <period>" / "Data wydruku" / "Nazwa
//     dostawcy" / "Nr dostawcy" / "Nr kontraktu" — по одной паре
//     label→следующий токен на каждое поле.
//   "Łączny przegląd dla wszystkich grup pojazdów (za paczkę)" → "Grupa
//     pojazdów" <code> → строки тиров → подпись → "RAZEM:" qty value.
//     Таких сводок одного типа может быть НЕСКОЛЬКО — по одной на группу
//     (Listopad 2026: доставка .../000010 и .../000016); printed.*Groups[code].
//   "Pojazdy z grupy pojazdów (za paczkę)" → "Pojazd" <id> → "Grupa
//     pojazdów" <code> → то же самое, но на одну машину; код группы
//     запоминается у машины (v.deliveryGroup / v.pickupGroup).
//   "Pojazdy (za dzień)" → "Pojazd" <id> → строки ("Dni" N ставка сумма) до
//     "RAZEM:" (только сумма) — оплата за день, v.daily.
//   "OOH" → "Pojazd" <id?> → строки до "RAZEM:".
//   "Usługi pojazdów" → "Pojazd" <id?> → 0..3 под-таблицы подряд
//     (surcharges/bonusMalus/extra), у каждой своя подпись и "RAZEM:".
//     "Pojazd" без номера — общие позиции → виртуальная машина
//     VIRTUAL_VEHICLE_ID (readOptionalVehicleId).
//   "Wynagrodzenie ogółem (PLN)" → строки в любом порядке/наборе (WYN_ROWS,
//     в т.ч. "Doręczenie (za dzień)") + итоговый "RAZEM:".
//   Якоря OOH/Usługi/Pojazdy… — блок, только если за ними идёт "Pojazd"
//   (isBlockStartAt): строка "OOH" внутри Wynagrodzenie — не блок.
//   "Opłaty" → строки [Materiał, (Numer pojazdu?), Opis, Ilość, Cena,
//     Wartość] до "RAZEM:"; любые коды Materiał. Numer pojazdu отличаем от
//     Opis чисто по форме (весь из цифр, без пробела-разделителя тысяч).
//
// ПОРЯДОК БЛОКОВ (invoice.layout). Помимо сумм парсер записывает, В КАКОМ
// ПОРЯДКЕ блоки стоят в PDF и на какой странице каждый начинается — печать
// (print-model.js) воспроизводит ровно этот порядок, а вкладка сравнения
// показывает «блок/страница у нас ↔ в оригинале». Это важно, потому что GLS
// печатает для одной машины НЕСКОЛЬКО блоков "Usługi pojazdów" (325.pdf,
// LPL 09/2026: сначала у всех машин CashService/Exchange…, затем вторым
// проходом Rabat + Bonus/Malus + Dodatkowe pozycje) — суммы при склейке в одну
// таблицу сходятся, но структура распечатки от оригинала отличается. Поэтому
// каждый якорь "Usługi pojazdów"/"OOH" → отдельный seg (сквозной номер),
// строки получают line.seg, а перенос таблицы на следующую страницу (повторная
// шапка колонок без якоря) никаких новых seg не даёт.
//
// Все таблицы читаются "пока не встретим RAZEM:" — число строк в любом блоке
// произвольное. Подпись блока прямо перед RAZEM: распознаётся тем, что после
// неё не следует число.
//
// УСТОЙЧИВОСТЬ: каждый блок в try/catch; при сбое пишем warnings и
// перематываем курсор до ближайшего следующего известного якоря — единичный
// сбой не должен положить весь разбор.

import {
  createInvoice,
  createVehicle,
  DELIVERY_TIER_RATES,
  DELIVERY_TIER_LABELS,
  PICKUP_RATE,
  PICKUP_LABEL,
  VIRTUAL_VEHICLE_ID,
} from '../model.js';
import { parsePLN, parseIntPL } from '../format.js';

// re-export для обратной совместимости (print.js и тесты импортировали отсюда)
export { VIRTUAL_VEHICLE_ID };

const norm = (s) => String(s).replace(/\s+/g, '').toLowerCase();

const A_OVERALL = norm('Łączny przegląd dla wszystkich grup pojazdów (za paczkę)');
const A_VEHICLE_GROUP = norm('Pojazdy z grupy pojazdów (za paczkę)');
// Оплата «за день» (Listopad 2026): "Pojazdy (za dzień)" → "Pojazd" id →
// [Ilość, Cena, Wartość] → "Dni" N ставка сумма → "Doręczenie, za dzień" RAZEM: сумма.
const A_DAILY = norm('Pojazdy (za dzień)');
const A_OOH = norm('OOH');
const A_USLUGI = norm('Usługi pojazdów');
const A_WYNAGRODZENIE = norm('Wynagrodzenie ogółem (PLN)');
const A_OPLATY = norm('Opłaty');
const A_RAZEM = norm('RAZEM:');
const A_POJAZD = norm('Pojazd');
const ALL_ANCHORS = [A_OVERALL, A_VEHICLE_GROUP, A_DAILY, A_OOH, A_USLUGI, A_WYNAGRODZENIE, A_OPLATY];
// Якоря, после которых ОБЯЗАТЕЛЬНО идёт "Pojazd": тот же текст в другом месте
// (строка "OOH" внутри Wynagrodzenie ogółem) — не начало блока.
const NEEDS_POJAZD = new Set([A_VEHICLE_GROUP, A_DAILY, A_OOH, A_USLUGI]);

/** Начинается ли с позиции cur (+offset) настоящий блок, а не похожий текст. */
function isBlockStartAt(cur, offset = 0) {
  const tok = cur.peek(offset);
  if (tok === undefined) return false;
  const n = norm(tok);
  if (!ALL_ANCHORS.includes(n)) return false;
  if (NEEDS_POJAZD.has(n)) {
    const nxt = cur.peek(offset + 1);
    return nxt !== undefined && norm(nxt) === A_POJAZD;
  }
  return true;
}

// Неизвестный блок по форме «Pojazdy (za …)» / «Łączny przegląd … (za …)»: новый
// вид оплаты, которого не было в образцах. Разбирать его наугад нельзя — но и
// молча терять нельзя: даём понятное предупреждение с названием блока.
const isUnknownPayBlock = (tok) =>
  typeof tok === 'string' &&
  !ALL_ANCHORS.includes(norm(tok)) &&
  /^(pojazdy(zgrupypojazdów)?|łącznyprzegląd.*)\(za[^)]+\)$/.test(norm(tok));

const HEADER_CELLS = new Set([
  'paczki',
  'ilość',
  'cenajedn.(pln)',
  'wartość(pln)',
  'nazwausługi',
  'materiał',
  'numerpojazdu',
  'opis',
  'paczki(ilość)',
  'wynagrodzenie-razem',
]);

const isIntLike = (tok) => typeof tok === 'string' && /^-?\d[\d ]*$/.test(tok);
// Сумма в PDF всегда с двумя знаками после запятой: "1 430,00", "-46,50".
const isMoneyLike = (tok) => typeof tok === 'string' && /^-?\d[\d ]*,\d{2}$/.test(tok);
// "Numer pojazdu" в Opłaty — короткое число БЕЗ пробелов (5103, 1240); в
// отличие от Ilość у него никогда нет пробела-разделителя тысяч (реальные
// qty вроде "14 600" его содержат) — этим и отличаем поле от Ilość.
const isVehicleIdLike = (tok) => typeof tok === 'string' && /^\d+$/.test(tok);
const isHeaderCell = (tok) => typeof tok === 'string' && HEADER_CELLS.has(norm(tok));

function readOptionalVehicleId(cur) {
  if (!cur.atEnd() && isHeaderCell(cur.peek())) return VIRTUAL_VEHICLE_ID;
  return cur.next();
}

// Запись блока в layout (порядок как в PDF). page — страница PDF, на которой
// стоит якорь блока (tokenPages из tokenize.js), null если страницы неизвестны.
function pushLayout(ctx, entry) {
  ctx.layout.push(entry);
  return entry;
}
/** {page, y} текущего токена — позиция якоря блока в PDF. */
function anchorPos(cur) {
  return { page: cur.page(), y: cur.y() };
}

// Под-таблицы "Usługi pojazdów" распознаём по подписи перед их RAZEM:, а не
// по позиции — GLS печатает только непустые.
const SUBTABLE_KIND_BY_FOOTER = new Map([
  [norm('Usługi (Dopłaty)'), 'surcharges'],
  [norm('Bonus/Malus'), 'bonusMalus'],
  [norm('Dodatkowe pozycje'), 'extra'],
]);

class Cursor {
  constructor(tokens, tokenPages = null, tokenY = null) {
    this.tokens = tokens;
    this.tokenPages = tokenPages;
    this.tokenY = tokenY;
    this.pos = 0;
  }
  /** y текущего токена в pt от верха страницы, null если неизвестно. */
  y() {
    if (!this.tokenY) return null;
    const v = this.tokenY[this.pos];
    return Number.isFinite(v) ? v : null;
  }
  /** Номер страницы PDF у текущего токена (1…), null если неизвестно. */
  page() {
    if (!this.tokenPages) return null;
    const p = this.tokenPages[this.pos];
    return Number.isFinite(p) ? p : null;
  }
  peek(offset = 0) {
    return this.tokens[this.pos + offset];
  }
  next() {
    return this.tokens[this.pos++];
  }
  atEnd() {
    return this.pos >= this.tokens.length;
  }
}

function mustInt(tok) {
  const n = parseIntPL(tok);
  if (!Number.isFinite(n)) throw new Error(`ожидалось целое число, получили "${tok}"`);
  return n;
}
function mustMoney(tok) {
  const n = parsePLN(tok);
  if (!Number.isFinite(n)) throw new Error(`ожидалась сумма, получили "${tok}"`);
  return n;
}

function recoverToNextAnchor(cur) {
  while (!cur.atEnd() && !isBlockStartAt(cur)) {
    cur.next();
  }
}

/**
 * Хвост "RAZEM:" — одно число (сумма) или два (Ilość + сумма). Форма
 * определяется по самим токенам, а не по типу блока: в разных блоках и
 * разных фактурах GLS печатает то так, то так.
 * @returns {{qty: number|null, value: number}}
 */
function readRazemTail(cur) {
  if (isIntLike(cur.peek()) && isMoneyLike(cur.peek(1))) {
    const qty = mustInt(cur.next());
    return { qty, value: mustMoney(cur.next()) };
  }
  return { qty: null, value: mustMoney(cur.next()) };
}

function skipHeaderCells(cur, max = 8) {
  let count = 0;
  while (!cur.atEnd() && count < max && isHeaderCell(cur.peek())) {
    cur.next();
    count += 1;
  }
}

function takeValue(cur, warnings, section) {
  if (cur.atEnd()) {
    warnings.push({ section, message: 'ожидалось значение, поток токенов кончился' });
    return '';
  }
  return cur.next();
}

const HEADER_LABELS = new Set(['datawydruku', 'nazwadostawcy', 'nrdostawcy', 'nrkontraktu'].map(norm));
const isHeaderLabelOrAnchor = (tok) =>
  HEADER_LABELS.has(norm(tok)) || ALL_ANCHORS.includes(norm(tok)) || /^Specyfikacja miesięczna /.test(tok);

// Значение поля шапки может занимать НЕСКОЛЬКО строк (325.pdf: "LPL LOGISTICS
// SPOLKA Z OGRANICZONA" / "ODPOWIEDZIALNOSCIA") — дочитываем продолжения до
// следующей подписи/якоря и склеиваем через перевод строки, чтобы print.js перенёс
// строку ровно там же, где GLS.
function takeMultilineValue(cur, warnings, section) {
  const first = takeValue(cur, warnings, section);
  const parts = [first];
  while (!cur.atEnd() && parts.length < 4 && !isHeaderLabelOrAnchor(cur.peek())) {
    parts.push(cur.next());
  }
  return parts.join('\n');
}

function parseHeader(cur, header, warnings) {
  let guard = 0;
  while (!cur.atEnd() && guard < 20 && !ALL_ANCHORS.includes(norm(cur.peek()))) {
    guard += 1;
    const tok = cur.peek();
    const periodMatch = /^Specyfikacja miesięczna (.+)$/.exec(tok);
    if (periodMatch) {
      header.period = periodMatch[1];
      cur.next();
      continue;
    }
    const n = norm(tok);
    if (n === norm('Data wydruku')) {
      cur.next();
      header.printDate = takeValue(cur, warnings, 'header');
    } else if (n === norm('Nazwa dostawcy')) {
      cur.next();
      header.supplierName = takeMultilineValue(cur, warnings, 'header');
    } else if (n === norm('Nr dostawcy')) {
      cur.next();
      header.supplierNo = takeValue(cur, warnings, 'header');
    } else if (n === norm('Nr kontraktu')) {
      cur.next();
      header.contractNo = takeValue(cur, warnings, 'header');
    } else {
      // неизвестный токен в шапке — пропускаем, не падаем
      cur.next();
    }
  }
}

// ---------------------------------------------------------------------------
// pickup / delivery (строки-тиры [label, qty, rate, value])

function readSimpleTierRow(cur) {
  const label = cur.next();
  const qty = mustInt(cur.next());
  const rate = mustMoney(cur.next());
  const value = mustMoney(cur.next());
  return { label, qty, rate, value };
}

/**
 * Читает строки-тиры до текстовой подписи блока ("Odbiór, za paczkę" /
 * "Doręczenie, za paczkę") или до RAZEM:. Строка данных отличается от
 * подписи тем, что после label идёт целое число. Повторно напечатанная
 * шапка колонок (перенос на следующую страницу) пропускается.
 * @returns {{rows: object[], footerLabel: string|null}}
 */
function readTierRowsUntilFooter(cur) {
  const rows = [];
  let footerLabel = null;
  let guard = 0;
  while (!cur.atEnd() && norm(cur.peek()) !== A_RAZEM) {
    guard += 1;
    if (guard > 50) throw new Error('слишком много строк-тиров в блоке pickup/delivery');
    if (isHeaderCell(cur.peek())) {
      cur.next();
      continue;
    }
    if (isIntLike(cur.peek(1))) {
      rows.push(readSimpleTierRow(cur));
    } else {
      footerLabel = cur.next(); // подпись блока перед RAZEM:
    }
  }
  return { rows, footerLabel };
}

/**
 * Тип блока pickup/delivery ПО СОДЕРЖИМОМУ — никаких номеров групп:
 *  1) подпись перед RAZEM: ("Odbiór, za paczkę" → pickup, "Doręczenie, za
 *     paczkę" → delivery) — самый надёжный признак, он есть в каждом блоке;
 *  2) иначе по строкам: одна строка (в образцах "Ponad 0") → pickup,
 *     две и больше (тиры) → delivery.
 */
function tierKind(rows, footerLabel) {
  const f = norm(footerLabel || '');
  if (f.startsWith(norm('Odbiór'))) return 'pickup';
  if (f.startsWith(norm('Doręczenie'))) return 'delivery';
  if (rows.length === 1) return 'pickup';
  if (rows.length >= 2) return 'delivery';
  return null;
}

// Запоминаем код группы (дословно из PDF). Первый встреченный код типа —
// ОСНОВНАЯ группа фактуры (invoice.groups[kind]); другие коды того же типа —
// это не ошибка, а ещё одна группа (Listopad 2026: доставка .../000010 и
// .../000016), машины таких групп помнят свой код (v.deliveryGroup).
function rememberGroupCode(groups, kind, code) {
  if (!code) return;
  if (!groups[kind]) groups[kind] = code;
}

function readTierBlockTail(cur, section, warnings) {
  const { rows, footerLabel } = readTierRowsUntilFooter(cur);
  if (cur.atEnd() || norm(cur.peek()) !== A_RAZEM) {
    warnings.push({ section, message: 'не найден RAZEM: для блока pickup/delivery' });
    return null;
  }
  cur.next(); // 'RAZEM:'
  const tailRazem = readRazemTail(cur);
  const razemQty = tailRazem.qty ?? rows.reduce((s, r) => s + r.qty, 0);
  return { rows, kind: tierKind(rows, footerLabel), razemQty, razemValue: tailRazem.value };
}

function parseOverallGroupBlock(cur, ctx) {
  const { printed, groups, warnings } = ctx;
  const { page, y } = anchorPos(cur);
  try {
    cur.next(); // anchor
    let code = null;
    if (!cur.atEnd() && norm(cur.peek()) === norm('Grupa pojazdów')) {
      cur.next();
      code = cur.next();
    }
    skipHeaderCells(cur);
    const tail = readTierBlockTail(cur, 'Łączny przegląd', warnings);
    if (!tail) return;
    const { rows, kind, razemQty, razemValue } = tail;
    if (!kind) {
      warnings.push({ section: 'Łączny przegląd', message: `не удалось определить тип сводки (код "${code}", строк ${rows.length}) — сводка пропущена` });
      return;
    }
    rememberGroupCode(groups, kind, code);
    const groupCode = code || groups[kind];
    // сводки — по коду группы; повтор сводки той же группы (перенос) — складываем
    const byCode = kind === 'pickup' ? printed.pickupGroups : printed.deliveryGroups;
    const prev = byCode[groupCode];
    byCode[groupCode] = prev
      ? { qty: prev.qty + razemQty, value: prev.value + razemValue, rows: mergeTierRows(prev.rows, rows) }
      : { qty: razemQty, value: razemValue, rows };
    if (!prev) pushLayout(ctx, { kind: 'overall', sub: kind, code: groupCode, page, y });
  } catch (err) {
    warnings.push({ section: 'Łączny przegląd', message: `ошибка разбора: ${err.message}` });
    recoverToNextAnchor(cur);
  }
}

// Склейка строк-тиров при повторе блока для той же машины: одинаковый label
// → суммируем qty/value, новый label → добавляем в конец.
function mergeTierRows(prevRows, rows) {
  const out = prevRows.map((r) => ({ ...r }));
  for (const r of rows) {
    const same = out.find((o) => norm(o.label) === norm(r.label));
    if (same) {
      same.qty += r.qty;
      same.value += r.value;
    } else {
      out.push({ ...r });
    }
  }
  return out;
}

function parseVehicleGroupBlock(cur, ctx) {
  const { getVehicle, printed, groups, warnings } = ctx;
  const { page, y } = anchorPos(cur);
  try {
    cur.next(); // anchor
    cur.next(); // 'Pojazd'
    const id = readOptionalVehicleId(cur);
    let code = null;
    if (!cur.atEnd() && norm(cur.peek()) === norm('Grupa pojazdów')) {
      cur.next();
      code = cur.next();
    }
    skipHeaderCells(cur);
    const tail = readTierBlockTail(cur, `Pojazd ${id ?? '?'}`, warnings);
    if (!tail) return;
    const { rows, kind, razemQty, razemValue } = tail;
    if (!id || !kind) {
      warnings.push({ section: 'Pojazdy z grupy pojazdów', message: `не удалось определить машину/тип блока (id=${id}, code=${code})` });
      return;
    }
    const v = getVehicle(id);
    rememberGroupCode(groups, kind, code);
    // код группы — у самой машины (групп одного типа в фактуре может быть несколько)
    const codeKey = kind === 'pickup' ? 'pickupGroup' : 'deliveryGroup';
    if (code) {
      if (v[codeKey] && v[codeKey] !== code) {
        warnings.push({ section: `Pojazd ${id}`, message: `у машины два кода группы ${kind}: "${v[codeKey]}" и "${code}" — строки склеены в первую, требует проверки` });
      } else {
        v[codeKey] = code;
      }
    }
    const p = printed.vehicles[id];
    // первый блок этого типа у машины — в layout; повтор (перенос) — склейка
    if (!p[kind]) pushLayout(ctx, { kind, vehicle: id, page, y });
    if (kind === 'pickup') {
      v.pickupRows = v.pickupRows ? mergeTierRows(v.pickupRows, rows) : rows;
      p.pickup = p.pickup
        ? { qty: p.pickup.qty + razemQty, value: p.pickup.value + razemValue }
        : { qty: razemQty, value: razemValue };
    } else {
      // названия/ставки тиров — дословно из PDF, число тиров любое
      v.deliveryRows = v.deliveryRows ? mergeTierRows(v.deliveryRows, rows) : rows;
      p.delivery = p.delivery
        ? { qty: p.delivery.qty + razemQty, value: p.delivery.value + razemValue }
        : { qty: razemQty, value: razemValue };
    }
  } catch (err) {
    warnings.push({ section: 'Pojazdy z grupy pojazdów', message: `ошибка разбора: ${err.message}` });
    recoverToNextAnchor(cur);
  }
}

// ---------------------------------------------------------------------------
// строки [name, qty, unitPrice, value] (OOH / Usługi pojazdów)

/**
 * Читает строки до "RAZEM:". Текстовая подпись блока прямо перед RAZEM:
 * (например "Bonus/Malus") не похожа на строку данных (после неё не идёт
 * число) — она проглатывается, но запоминается как footerLabel. Повторно
 * напечатанная шапка колонок внутри таблицы (перенос страницы) пропускается.
 */
function readQuadRowsUntilRazem(cur, warnings, sectionLabel) {
  const rows = [];
  let footerLabel = null;
  let guard = 0;
  while (!cur.atEnd() && norm(cur.peek()) !== A_RAZEM) {
    guard += 1;
    if (guard > 500) {
      warnings.push({ section: sectionLabel, message: 'слишком много строк без RAZEM: — прерываю блок' });
      break;
    }
    if (isHeaderCell(cur.peek()) && !isIntLike(cur.peek(1))) {
      cur.next(); // повторная шапка колонок
      continue;
    }
    const name = cur.next();
    if (cur.atEnd() || !isIntLike(cur.peek())) {
      footerLabel = name;
      continue;
    }
    const qty = mustInt(cur.next());
    const unitPrice = mustMoney(cur.next());
    const value = mustMoney(cur.next());
    rows.push({ name, qty, unitPrice, value });
  }
  if (cur.atEnd()) {
    warnings.push({ section: sectionLabel, message: 'не найден RAZEM: — блок не закрыт, часть строк могла потеряться' });
    return { rows, razemValue: null, razemQty: null, footerLabel };
  }
  cur.next(); // 'RAZEM:'
  const tail = readRazemTail(cur);
  return { rows, razemValue: tail.value, razemQty: tail.qty, footerLabel };
}

function appendLines(v, kind, rows, seg) {
  const tagged = seg === undefined ? rows : rows.map((r) => ({ ...r, seg }));
  v[kind] = v[kind] && v[kind].length ? v[kind].concat(tagged) : tagged;
}
function addPrinted(p, kind, razemValue) {
  if (razemValue === null) return;
  const prev = p[kind];
  p[kind] = { value: (prev ? prev.value : 0) + razemValue };
}

// "Pojazdy (za dzień)" — оплата машины за день. Каждый якорь — отдельный
// печатный блок (seg), строки дописываются (как OOH), печатный RAZEM
// складывается для сверки.
function parseDailyBlock(cur, ctx) {
  const { getVehicle, printed, warnings } = ctx;
  const { page, y } = anchorPos(cur);
  const label = 'Pojazdy (za dzień)';
  try {
    cur.next(); // anchor
    if (!cur.atEnd() && norm(cur.peek()) === A_POJAZD) cur.next();
    const id = readOptionalVehicleId(cur);
    // код группы в этом блоке в образце не печатается; если появится — пропускаем
    if (!cur.atEnd() && norm(cur.peek()) === norm('Grupa pojazdów')) {
      cur.next();
      cur.next();
    }
    skipHeaderCells(cur);
    const { rows, razemValue, footerLabel } = readQuadRowsUntilRazem(cur, warnings, `${label} — Pojazd ${id ?? '?'}`);
    if (!id) {
      warnings.push({ section: label, message: 'не удалось определить id машины' });
      return;
    }
    if (footerLabel && !norm(footerLabel).startsWith(norm('Doręczenie'))) {
      warnings.push({ section: `${label} — Pojazd ${id}`, message: `необычная подпись блока "${footerLabel}" — строки учтены как оплата за день, требует проверки` });
    }
    const v = getVehicle(id);
    const seg = ctx.nextSeg();
    pushLayout(ctx, { kind: 'daily', vehicle: id, seg, page, y });
    appendLines(v, 'daily', rows, seg);
    addPrinted(printed.vehicles[id], 'daily', razemValue);
  } catch (err) {
    warnings.push({ section: label, message: `ошибка разбора: ${err.message}` });
    recoverToNextAnchor(cur);
  }
}

function parseOohBlock(cur, ctx) {
  const { getVehicle, printed, warnings } = ctx;
  const { page, y } = anchorPos(cur);
  try {
    cur.next(); // 'OOH'
    if (!cur.atEnd() && norm(cur.peek()) === norm('Pojazd')) cur.next();
    const id = readOptionalVehicleId(cur);
    skipHeaderCells(cur);
    const { rows, razemValue } = readQuadRowsUntilRazem(cur, warnings, `OOH — Pojazd ${id ?? '?'}`);
    if (!id) {
      warnings.push({ section: 'OOH', message: 'не удалось определить id машины' });
      return;
    }
    const v = getVehicle(id);
    // каждый якорь "OOH" — отдельный печатный блок (seg); строки дописываем,
    // не затираем (повтор для той же машины = второй блок в PDF)
    const seg = ctx.nextSeg();
    pushLayout(ctx, { kind: 'ooh', vehicle: id, seg, page, y });
    appendLines(v, 'ooh', rows, seg);
    addPrinted(printed.vehicles[id], 'ooh', razemValue);
  } catch (err) {
    warnings.push({ section: 'OOH', message: `ошибка разбора: ${err.message}` });
    recoverToNextAnchor(cur);
  }
}

function parseUslugiBlock(cur, ctx) {
  const { getVehicle, printed, warnings } = ctx;
  const label = 'Usługi pojazdów';
  const { page, y } = anchorPos(cur);
  try {
    cur.next(); // 'Usługi pojazdów'
    if (!cur.atEnd() && norm(cur.peek()) === norm('Pojazd')) cur.next();
    const id = readOptionalVehicleId(cur);
    if (!id) {
      warnings.push({ section: label, message: 'не удалось определить id машины' });
      recoverToNextAnchor(cur);
      return;
    }
    const v = getVehicle(id);

    // 0..3 под-таблицы, только те, что реально есть (SUBTABLE_KIND_BY_FOOTER).
    // Каждый якорь "Usługi pojazdów" + "Pojazd" — ОТДЕЛЬНЫЙ печатный блок
    // (seg) со своими под-таблицами и RAZEM: GLS печатает для одной машины
    // несколько таких блоков. Строки ДОПИСЫВАЕМ (с пометкой seg), печатный
    // RAZEM по типу под-таблицы СКЛАДЫВАЕМ (сверка идёт по машине целиком).
    const seg = ctx.nextSeg();
    const entry = pushLayout(ctx, { kind: 'uslugi', vehicle: id, seg, tables: [], page, y });
    let guard = 0;
    while (!cur.atEnd() && guard < 5 && isHeaderCell(cur.peek())) {
      guard += 1;
      skipHeaderCells(cur);
      const { rows, razemValue, footerLabel } = readQuadRowsUntilRazem(cur, warnings, `${label} — Pojazd ${id}`);
      const kind = SUBTABLE_KIND_BY_FOOTER.get(norm(footerLabel || ''));
      if (!kind) {
        warnings.push({
          section: `${label} — Pojazd ${id}`,
          message: `не удалось определить тип под-таблицы (подпись "${footerLabel}") — строки (${rows.length}) пропущены, требует проверки`,
        });
        continue;
      }
      if (!entry.tables.includes(kind)) entry.tables.push(kind);
      appendLines(v, kind, rows, seg);
      addPrinted(printed.vehicles[id], kind, razemValue);
    }
    if (!entry.tables.length) ctx.layout.splice(ctx.layout.indexOf(entry), 1); // пустой блок — не печатался
  } catch (err) {
    warnings.push({ section: label, message: `ошибка разбора: ${err.message}` });
    recoverToNextAnchor(cur);
  }
}

// ---------------------------------------------------------------------------
// Wynagrodzenie ogółem / Opłaty

// Строки "Wynagrodzenie ogółem": подпись → ключ. Строки читаются в ЛЮБОМ
// порядке и в любом наборе (Listopad 2026 добавил "Doręczenie (za dzień)"
// между доставкой и отбором); у строки 1 число (Wartość) или 2 (Paczki +
// Wartość). Порядок строк запоминается в layout — печать повторит его.
export const WYN_ROWS = [
  ['doreczenie', 'Doręczenie (za paczkę)', true],
  ['doreczenieDzien', 'Doręczenie (za dzień)', true],
  ['odbior', 'Odbiór (za paczkę)', true],
  ['uslugi', 'Usługi', false],
  ['bonusMalus', 'Bonus/Malus', false],
  ['dodatkowePozycje', 'Dodatkowe pozycje', false],
  ['ooh', 'OOH', false],
];
const WYN_KEY_BY_LABEL = new Map(WYN_ROWS.map(([key, label]) => [norm(label), key]));
const WYN_WITH_QTY = new Set(WYN_ROWS.filter(([, , q]) => q).map(([key]) => key));

function parseWynagrodzenieBlock(cur, ctx) {
  const { printed, warnings } = ctx;
  const entry = pushLayout(ctx, { kind: 'wynagrodzenie', rows: [], ...anchorPos(cur) });
  const section = 'Wynagrodzenie ogółem';
  try {
    cur.next(); // anchor
    skipHeaderCells(cur);
    const w = {};
    let guard = 0;
    while (!cur.atEnd() && norm(cur.peek()) !== A_RAZEM && guard < 40) {
      guard += 1;
      if (isHeaderCell(cur.peek())) {
        cur.next();
        continue;
      }
      if (isBlockStartAt(cur) && !WYN_KEY_BY_LABEL.has(norm(cur.peek()))) break; // блок кончился без RAZEM
      const label = cur.next();
      const nums = [];
      while (!cur.atEnd() && nums.length < 2 && (isIntLike(cur.peek()) || isMoneyLike(cur.peek()))) nums.push(cur.next());
      if (!nums.length) {
        warnings.push({ section, message: `строка "${label}" без суммы — пропущена` });
        continue;
      }
      const value = mustMoney(nums[nums.length - 1]);
      const qty = nums.length === 2 ? mustInt(nums[0]) : null;
      const key = WYN_KEY_BY_LABEL.get(norm(label));
      if (!key) {
        (w.other = w.other || []).push({ label, qty, value });
        entry.rows.push(`other:${label}`);
        warnings.push({ section, message: `новая строка "${label}" (${nums.join(' / ')}) — в пересчёт не входит, проверьте RAZEM в сверке` });
        continue;
      }
      w[key] = WYN_WITH_QTY.has(key) ? { qty, value } : value;
      entry.rows.push(key);
    }
    if (!cur.atEnd() && norm(cur.peek()) === A_RAZEM) {
      cur.next();
      w.razem = readRazemTail(cur).value;
    } else {
      warnings.push({ section, message: 'не найден итоговый RAZEM:' });
    }
    printed.wynagrodzenie = w;
  } catch (err) {
    warnings.push({ section, message: `ошибка разбора: ${err.message}` });
    recoverToNextAnchor(cur);
  }
}

function readFeesRowsUntilRazem(cur, warnings) {
  const rows = [];
  const info = {};
  let guard = 0;
  while (!cur.atEnd() && norm(cur.peek()) !== A_RAZEM) {
    guard += 1;
    if (guard > 200) {
      warnings.push({ section: 'Opłaty', message: 'слишком много строк без RAZEM: — прерываю блок' });
      break;
    }
    if (isHeaderCell(cur.peek())) {
      cur.next(); // повторная шапка колонок (перенос страницы)
      continue;
    }
    const code = cur.next();
    // "Numer pojazdu" — не у каждой строки есть; когда есть — ЛЮБОЙ номер
    // машины, необязательно из уже встреченных в фактуре. Отличаем от Opis
    // чисто по форме: весь из цифр без пробела.
    let vehicle = '';
    if (!cur.atEnd() && isVehicleIdLike(cur.peek())) {
      vehicle = cur.next();
    }
    if (cur.atEnd()) {
      warnings.push({ section: 'Opłaty', message: `строка "${code}" оборвана до конца потока` });
      break;
    }
    const opis = cur.next();
    if (cur.atEnd() || !isIntLike(cur.peek())) {
      warnings.push({ section: 'Opłaty', message: `не удалось разобрать строку "${code}" — требует проверки` });
      continue;
    }
    const qty = mustInt(cur.next());
    const unitPrice = mustMoney(cur.next());
    const value = mustMoney(cur.next());
    // vehicle/opis — на самой строке: один код может повториться для разных
    // машин (NP_PNLT_KU_NPD для 1220 и 1240 в 092026.pdf); per-code map
    // (info, оставлен для обратной совместимости) такую пару теряет.
    rows.push({ name: code, qty, unitPrice, value, vehicle, opis });
    info[code] = { vehicle, opis };
  }
  if (cur.atEnd()) {
    warnings.push({ section: 'Opłaty', message: 'не найден RAZEM: — блок Opłaty не закрыт' });
    return { rows, info, razemValue: null };
  }
  cur.next();
  const razemValue = readRazemTail(cur).value;
  return { rows, info, razemValue };
}

function parseOplatyBlock(cur, ctx) {
  const { printed, feesInfo, warnings } = ctx;
  if (!ctx.layout.some((e) => e.kind === 'oplaty')) pushLayout(ctx, { kind: 'oplaty', ...anchorPos(cur) });
  try {
    cur.next(); // anchor
    skipHeaderCells(cur);
    const { rows, info, razemValue } = readFeesRowsUntilRazem(cur, warnings);
    // повтор "Opłaty" (перенос таблицы с повторным якорем) — склеиваем
    const prev = printed.oplaty && printed.oplaty.rows ? printed.oplaty : null;
    printed.oplaty = prev
      ? { rows: prev.rows.concat(rows), razem: razemValue === null ? prev.razem : (prev.razem || 0) + razemValue }
      : { rows, razem: razemValue };
    Object.assign(feesInfo, info);
  } catch (err) {
    warnings.push({ section: 'Opłaty', message: `ошибка разбора: ${err.message}` });
    recoverToNextAnchor(cur);
  }
}

// ---------------------------------------------------------------------------

/**
 * @param {string[]} tokens — плоский поток ячеек (см. tokenize.js).
 * @param {number[]|null} tokenPages — страница PDF каждого токена (tokenize.js/tokenPages);
 *   необязательно — без неё layout[*].page = null.
 * @param {number[]|null} tokenY — y каждого токена от верха страницы, pt (tokenize.js/tokenY) → layout[*].y.
 * @returns {{invoice: object, printed: object, feesInfo: object, warnings: {section:string,message:string}[]}}
 *   invoice — ещё БЕЗ recalc() (вызывающий код сам решает, когда пересчитывать);
 *     invoice.layout — порядок печатных блоков дословно из PDF (см. шапку файла).
 *   printed — то, что напечатано в самом PDF (для сверки с recalc), см. reconcile.js.
 */
export function parseTokens(tokens, tokenPages = null, tokenY = null) {
  const cur = new Cursor(tokens, tokenPages, tokenY);
  const warnings = [];
  const header = { period: '', printDate: '', supplierName: '', supplierNo: '', contractNo: '' };
  // pickupGroups/deliveryGroups — печатные сводки по КОДУ группы;
  // pickupGroup/deliveryGroup (ниже) — сводка основной группы, как раньше.
  const printed = { pickupGroup: null, deliveryGroup: null, pickupGroups: {}, deliveryGroups: {}, vehicles: {}, wynagrodzenie: {}, oplaty: {} };
  const feesInfo = {};
  // коды "Grupa pojazdów" дословно из PDF; если какого-то блока в PDF нет,
  // createInvoice подставит DEFAULT_GROUP_CODES
  const groups = {};
  const vehiclesById = new Map();

  function getVehicle(id) {
    if (!vehiclesById.has(id)) {
      // Никаких дефолтов тиров/ставок здесь: что у машины реально напечатано
      // (deliveryRows/pickupRows), то и будет; для отсутствующих блоков
      // шаблон подбирается ниже из ЭТОЙ ЖЕ фактуры (см. tierTemplate).
      vehiclesById.set(id, { id, deliveryRows: null, pickupRows: null, daily: [], ooh: [], surcharges: [], bonusMalus: [], extra: [] });
      printed.vehicles[id] = {};
    }
    return vehiclesById.get(id);
  }

  const layout = [];
  let segCounter = 0;
  const ctx = { getVehicle, printed, groups, feesInfo, warnings, layout, nextSeg: () => (segCounter += 1) };

  parseHeader(cur, header, warnings);

  // Диспетчер по якорю: блоки в ЛЮБОМ порядке и в любом количестве
  // (повторы для той же машины склеиваются внутри обработчиков).
  const HANDLERS = new Map([
    [A_OVERALL, parseOverallGroupBlock],
    [A_VEHICLE_GROUP, parseVehicleGroupBlock],
    [A_DAILY, parseDailyBlock],
    [A_OOH, parseOohBlock],
    [A_USLUGI, parseUslugiBlock],
    [A_WYNAGRODZENIE, parseWynagrodzenieBlock],
    [A_OPLATY, parseOplatyBlock],
  ]);
  let seenWynagrodzenie = false;
  let seenOplaty = false;
  // нераспознанные куски документа: [{start, count}] — каждое отдельно в warnings
  const unknownRuns = [];
  let run = null;
  while (!cur.atEnd()) {
    const key = norm(cur.peek());
    const handler = isBlockStartAt(cur) ? HANDLERS.get(key) : null;
    if (!handler) {
      const tok = cur.next();
      if (!run) {
        run = { start: tok, count: 0, page: cur.tokenPages ? cur.tokenPages[cur.pos - 1] : null };
        unknownRuns.push(run);
      }
      run.count += 1;
      continue;
    }
    run = null;
    if (key === A_WYNAGRODZENIE) seenWynagrodzenie = true;
    if (key === A_OPLATY) seenOplaty = true;
    const before = cur.pos;
    handler(cur, ctx);
    if (cur.pos === before) cur.next(); // защита от зацикливания
  }
  if (!seenWynagrodzenie) warnings.push({ section: 'Wynagrodzenie ogółem', message: 'блок не найден' });
  if (!seenOplaty) warnings.push({ section: 'Opłaty', message: 'блок не найден' });
  unknownRuns.forEach((r) => {
    const where = r.page ? ` (стр. ${r.page})` : '';
    warnings.push({
      section: 'document',
      message: isUnknownPayBlock(r.start)
        ? `новый вид блока «${r.start}»${where} — программа его ещё не знает, ${r.count} ячеек пропущено; суммы этого блока не учтены, сверка RAZEM покажет разницу`
        : `нераспознанные токены вне блоков (${r.count})${where}, начиная с "${r.start}"`,
    });
  });

  // printed.pickupGroup/deliveryGroup — сводка ОСНОВНОЙ группы (первый код)
  printed.pickupGroup = (groups.pickup && printed.pickupGroups[groups.pickup]) || null;
  printed.deliveryGroup = (groups.delivery && printed.deliveryGroups[groups.delivery]) || null;

  // Шаблон тиров/ставок для машин, у которых блок в PDF не напечатан
  // (0 paczek): сначала общая сводка ОСНОВНОЙ группы этой фактуры, иначе
  // первая машина основной группы с блоком, иначе любая, и только если в
  // фактуре вообще нет образца — константы model.js. Такие машины — в
  // основной группе (кода у них нет).
  const allVehicles = [...vehiclesById.values()];
  const inMain = (v, kind) => {
    const c = kind === 'pickup' ? v.pickupGroup : v.deliveryGroup;
    return !c || c === groups[kind];
  };
  const deliveryTemplate =
    (printed.deliveryGroup && printed.deliveryGroup.rows) ||
    (allVehicles.find((v) => v.deliveryRows && inMain(v, 'delivery')) || allVehicles.find((v) => v.deliveryRows) || {}).deliveryRows ||
    DELIVERY_TIER_LABELS.map((label, i) => ({ label, rate: DELIVERY_TIER_RATES[i] }));
  const pickupTemplate =
    (printed.pickupGroup && printed.pickupGroup.rows && printed.pickupGroup.rows[0]) ||
    (allVehicles.find((v) => v.pickupRows && inMain(v, 'pickup')) || allVehicles.find((v) => v.pickupRows) || { pickupRows: null }).pickupRows?.[0] ||
    { label: PICKUP_LABEL, rate: PICKUP_RATE };

  const vehicles = allVehicles.map((v) => {
    const dRows = v.deliveryRows || deliveryTemplate.map((t) => ({ label: t.label, rate: t.rate, qty: 0 }));
    const pRow = v.pickupRows ? v.pickupRows[0] : { label: pickupTemplate.label, rate: pickupTemplate.rate, qty: 0 };
    return createVehicle({
      id: v.id,
      deliveryQtys: dRows.map((r) => r.qty),
      deliveryRates: dRows.map((r) => r.rate),
      deliveryLabels: dRows.map((r) => r.label),
      pickupQty: pRow.qty,
      pickupRate: pRow.rate,
      pickupLabel: pRow.label,
      // код группы храним только если он не основной — у основной его нет
      deliveryGroup: v.deliveryGroup && v.deliveryGroup !== groups.delivery ? v.deliveryGroup : undefined,
      pickupGroup: v.pickupGroup && v.pickupGroup !== groups.pickup ? v.pickupGroup : undefined,
      daily: v.daily,
      ooh: v.ooh,
      surcharges: v.surcharges,
      bonusMalus: v.bonusMalus,
      extra: v.extra,
    });
  });

  const fees = (printed.oplaty && printed.oplaty.rows) || [];
  const invoice = createInvoice({ header, groups, vehicles, fees, layout });

  return { invoice, printed, feesInfo, warnings };
}
