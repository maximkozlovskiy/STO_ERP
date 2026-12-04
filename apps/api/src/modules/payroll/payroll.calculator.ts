import { money, ZERO_MONEY, type Money } from '../../common/utils/money';

/**
 * Розрахунок нарахування ЗП одному співробітнику за rateScheme та виробітком за період.
 * Чиста функція — юніт-тестується ізольовано. Гроші квантуються money() (копійка,
 * half-away-from-zero) і повертаються брендованим типом Money — див. MP-B13.
 *
 * Виробіток (base) береться з ЗАВЕРШЕНИХ робіт періоду (completedAt + статус наряду):
 *  - baseAmount = Σ WorkOrderLine.amount (сума виконаних робіт)
 *  - normoHours = Σ WorkOrderLine.normoHours
 *
 * Режими rateScheme:
 *  - percent_normo    { percent }              → percent% від baseAmount
 *  - per_normo_hour   { ratePerHour }          → ratePerHour × normoHours
 *  - fixed_plus_bonus { fixedMonthly, bonusPercent } → fixedMonthly × частка періоду в місяці
 *                                                      + bonusPercent% від baseAmount
 */
export interface PayrollWork {
  baseAmount: number;
  normoHours: number;
}

// Тип rateScheme дзеркалить employees.dto Zod (discriminated union). Тут — runtime-safe парсинг
// (rateScheme у БД — Json, тож валідуємо форму перед розрахунком).
export type ParsedRateScheme =
  | { type: 'percent_normo'; params: { percent: number } }
  | { type: 'per_normo_hour'; params: { ratePerHour: number } }
  | { type: 'fixed_plus_bonus'; params: { fixedMonthly: number; bonusPercent: number } };

/** Безпечно розбирає rateScheme з Json. Повертає null, якщо форма невалідна. */
export function parseRateScheme(raw: unknown): ParsedRateScheme | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as { type?: unknown; params?: unknown };
  const p = (r.params ?? {}) as Record<string, unknown>;
  const num = (v: unknown): number | null => (typeof v === 'number' && isFinite(v) ? v : null);

  if (r.type === 'percent_normo') {
    const percent = num(p.percent);
    return percent === null ? null : { type: 'percent_normo', params: { percent } };
  }
  if (r.type === 'per_normo_hour') {
    const ratePerHour = num(p.ratePerHour);
    return ratePerHour === null ? null : { type: 'per_normo_hour', params: { ratePerHour } };
  }
  if (r.type === 'fixed_plus_bonus') {
    const fixedMonthly = num(p.fixedMonthly);
    const bonusPercent = num(p.bonusPercent);
    return fixedMonthly === null || bonusPercent === null
      ? null
      : { type: 'fixed_plus_bonus', params: { fixedMonthly, bonusPercent } };
  }
  return null;
}

const DAY_MS = 86_400_000;

/**
 * Частка місячного окладу, що припадає на період (BR-PAYR-006): для кожного календарного місяця,
 * який зачіпає період, — `днів періоду в цьому місяці / днів у місяці`; частки складаються.
 * Дати — календарні `YYYY-MM-DD`, обидві включно. Повний місяць → 1; 01–07 вересня → 7/30;
 * 25.09–05.10 → 6/30 + 5/31. До 2026-10-08 оклад додавався повністю в КОЖНУ відомість, тож
 * чотири тижневі відомості за місяць давали чотири оклади.
 * Невалідні дати або початок пізніше кінця → 0 (сервіс відхиляє такий період раніше).
 */
export function monthShareOfPeriod(from: string, to: string): number {
  const start = Date.parse(`${from}T00:00:00Z`);
  const end = Date.parse(`${to}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) return 0;
  let share = 0;
  let cursor = new Date(start);
  while (cursor.getTime() <= end) {
    const year = cursor.getUTCFullYear();
    const month = cursor.getUTCMonth();
    const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    const monthEnd = Date.UTC(year, month, daysInMonth);
    const lastDay = Math.min(monthEnd, end);
    const days = Math.round((lastDay - cursor.getTime()) / DAY_MS) + 1;
    share += days / daysInMonth;
    cursor = new Date(Date.UTC(year, month + 1, 1));
  }
  return share;
}

/** Календарні дні `YYYY-MM-DD`, обидві межі включно (дні окладу, BR-PAYR-006/017). */
// type, а не interface: знімок пишеться в Json-колонку, а Prisma.InputJsonValue вимагає
// індексної сигнатури, якої інтерфейс не має.
export type DateRange = {
  from: string;
  to: string;
};

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** `YYYY-MM-DD` → номер дня від епохи (UTC); невалідна дата → null. */
function dayNumber(date: string): number | null {
  if (!DATE_RE.test(date)) return null;
  const ms = Date.parse(`${date}T00:00:00Z`);
  // Date.parse приймає 2026-02-30 як 02.03 — така дата не є календарною, відкидаємо.
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== date) return null;
  return ms / DAY_MS;
}

function dayString(day: number): string {
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

/** Дати працівника, що визначають право на оклад (BR-PAYR-001, BR-PAYR-006). */
export interface SalaryEmployment {
  /** Дата прийому `YYYY-MM-DD`; null — без межі. */
  dateOfHire: string | null;
  /** Дата звільнення `YYYY-MM-DD` (останній оплачуваний день); null — без межі. */
  dateOfFire: string | null;
  /** `FIRED` без дати звільнення — за які дні платити, невідомо → оклад 0 (рішення 2026-12-04). */
  firedWithoutDate: boolean;
}

/**
 * Дні окладу працівника в періоді (BR-PAYR-006, BR-PAYR-017): період ∩ [найм, звільнення] (обидві
 * включно; порожня дата — без межі) мінус дні, уже оплачені окладом в інших відомостях (`covered`;
 * діапазони можуть перетинатись між собою). Результат — відсортовані діапазони без перетинів;
 * порожній масив — окладу за цей період немає. Невалідні діапазони `covered` ігноруються.
 */
export function salaryRangesFor(
  period: DateRange,
  employment: SalaryEmployment,
  covered: readonly DateRange[],
): DateRange[] {
  if (employment.firedWithoutDate) return [];
  let start = dayNumber(period.from);
  let end = dayNumber(period.to);
  if (start === null || end === null) return [];
  const hire = employment.dateOfHire ? dayNumber(employment.dateOfHire) : null;
  const fire = employment.dateOfFire ? dayNumber(employment.dateOfFire) : null;
  if (hire !== null) start = Math.max(start, hire);
  if (fire !== null) end = Math.min(end, fire);
  if (start > end) return [];

  const holes = covered
    .map(c => ({ from: dayNumber(c.from), to: dayNumber(c.to) }))
    .filter((c): c is { from: number; to: number } => c.from !== null && c.to !== null)
    .filter(c => c.from <= c.to)
    .sort((a, b) => a.from - b.from);

  const result: DateRange[] = [];
  let cursor = start;
  for (const h of holes) {
    if (h.to < cursor) continue;
    if (h.from > end) break;
    if (h.from > cursor) result.push({ from: dayString(cursor), to: dayString(h.from - 1) });
    cursor = Math.max(cursor, h.to + 1);
    if (cursor > end) return result;
  }
  if (cursor <= end) result.push({ from: dayString(cursor), to: dayString(end) });
  return result;
}

/** Частка місячного окладу за дні окладу — Σ `monthShareOfPeriod` по діапазонах (BR-PAYR-006). */
export function shareOfRanges(ranges: readonly DateRange[]): number {
  return ranges.reduce((s, r) => s + monthShareOfPeriod(r.from, r.to), 0);
}

/** Кількість календарних днів у діапазонах (обидві межі включно). */
export function daysInRanges(ranges: readonly DateRange[]): number {
  return ranges.reduce((s, r) => {
    const from = dayNumber(r.from);
    const to = dayNumber(r.to);
    return from === null || to === null || from > to ? s : s + (to - from + 1);
  }, 0);
}

/**
 * Читає знімок `PayrollLine.salaryRanges` (Json). Невідома форма → null (тоді рядок вважається
 * таким, що оплатив окладом увесь свій період — BR-PAYR-017: двічі не платимо).
 */
export function parseSalaryRanges(raw: unknown): DateRange[] | null {
  if (!Array.isArray(raw)) return null;
  const ranges: DateRange[] = [];
  for (const r of raw as unknown[]) {
    if (!r || typeof r !== 'object') return null;
    const { from, to } = r as { from?: unknown; to?: unknown };
    if (typeof from !== 'string' || typeof to !== 'string') return null;
    if (dayNumber(from) === null || dayNumber(to) === null) return null;
    ranges.push({ from, to });
  }
  return ranges;
}

/**
 * Обчислює суму нарахування (грн) за схемою і виробітком. Невалідна схема → 0.
 * `monthShare` — частка місяця, яку покриває період (`monthShareOfPeriod`); впливає лише на
 * фіксовану частину `fixed_plus_bonus`. Параметр обов'язковий навмисно: значення за
 * замовчуванням повернуло б «повний оклад у кожну відомість».
 */
export function computeAccrued(
  scheme: ParsedRateScheme | null,
  work: PayrollWork,
  monthShare: number,
): Money {
  if (!scheme) return ZERO_MONEY;
  const base = Math.max(0, work.baseAmount || 0);
  const hours = Math.max(0, work.normoHours || 0);
  switch (scheme.type) {
    case 'percent_normo':
      return money((base * scheme.params.percent) / 100);
    case 'per_normo_hour':
      return money(hours * scheme.params.ratePerHour);
    case 'fixed_plus_bonus':
      return money(
        scheme.params.fixedMonthly * Math.max(0, monthShare) +
          (base * scheme.params.bonusPercent) / 100,
      );
  }
}

/** Знімок параметрів схеми в рядку відомості (BR-PAYR-016) — те саме, що `ParsedRateScheme.params`. */
export type RateParams = ParsedRateScheme['params'];

/**
 * Читає знімок `PayrollLine.rateParams` (Json) через ту саму перевірку, що й живу схему: невідомий
 * тип рядка, неповні чи нечислові параметри → null (рядок поводиться як «без знімка»).
 */
export function parseRateParams(rateSchemeType: string, raw: unknown): ParsedRateScheme | null {
  if (raw === null || raw === undefined) return null;
  return parseRateScheme({ type: rateSchemeType, params: raw });
}

/** Ставка, виведена з підсумку рядка без знімка (BR-PAYR-016): 2 знаки, база 0 → null. */
export function deriveRateParams(
  rateSchemeType: string,
  line: { accruedAmount: number; baseAmount: number; normoHours: number },
): RateParams | null {
  const round2 = (v: number) => Math.round(v * 100) / 100;
  if (rateSchemeType === 'percent_normo') {
    return line.baseAmount > 0
      ? { percent: round2((line.accruedAmount / line.baseAmount) * 100) }
      : null;
  }
  if (rateSchemeType === 'per_normo_hour') {
    return line.normoHours > 0
      ? { ratePerHour: round2(line.accruedAmount / line.normoHours) }
      : null;
  }
  return null;
}

/** Оклад за період схеми «оклад + бонус» — та сама частка місяця, що в `computeAccrued`. */
export function fixedPartOfPeriod(fixedMonthly: number, monthShare: number): Money {
  return money(fixedMonthly * Math.max(0, monthShare));
}

/** Результат розкладу нарахування рядка по нарядах (BR-PAYR-016). */
export interface AccruedAllocation {
  /** Оклад за період («оклад + бонус») — окремий рядок розшифровки; для інших схем null. */
  fixedPart: Money | null;
  /** Нараховано по кожному наряду, у порядку вхідних нарядів; null — розклад невідомий. */
  amounts: Money[] | null;
}

/**
 * BR-PAYR-016: ділить змінну частину нарахування рядка між нарядами.
 *  - `percent_normo` і невідома схема — уся сума пропорційно сумі робіт наряду;
 *  - `per_normo_hour` — уся сума пропорційно нормо-годинам наряду;
 *  - `fixed_plus_bonus` — спершу оклад окремо, залишок (бонус) — пропорційно сумі робіт. Оклад —
 *    знімок рядка `fixedAmount` (BR-PAYR-006/017: лише дні роботи, ще не оплачені іншою
 *    відомістю); без знімка (рядки до 2026-12-04) — `fixedMonthly × monthShareOfPeriod` усього
 *    періоду; без знімка ні суми, ні параметрів оклад невідомий → розкладу немає (`amounts: null`).
 * Копійки — методом найбільшого залишку: Σ amounts = змінна частина до копійки. Рівні залишки
 * отримують копійку в порядку нарядів. Від'ємна база наряду вважається нулем (як у
 * `computeAccrued`); якщо бази немає взагалі, а сума є (розбіжні дані), — порівну.
 */
export function allocateAccruedByWorkOrder(input: {
  rateSchemeType: string;
  accruedAmount: number;
  scheme: ParsedRateScheme | null;
  periodStart: string;
  periodEnd: string;
  workOrders: readonly PayrollWork[];
  /** Знімок окладу рядка (`PayrollLine.fixedAmount`); null/відсутній — рядок до 2026-12-04. */
  fixedAmount?: number | null;
}): AccruedAllocation {
  const { rateSchemeType, scheme, workOrders } = input;
  let fixedPart: Money | null = null;
  if (rateSchemeType === 'fixed_plus_bonus') {
    if (input.fixedAmount !== null && input.fixedAmount !== undefined) {
      fixedPart = money(Math.max(0, input.fixedAmount));
    } else if (scheme?.type === 'fixed_plus_bonus') {
      fixedPart = fixedPartOfPeriod(
        scheme.params.fixedMonthly,
        monthShareOfPeriod(input.periodStart, input.periodEnd),
      );
    } else {
      return { fixedPart: null, amounts: null };
    }
  }
  const variable = Math.max(0, input.accruedAmount - (fixedPart ?? 0));
  const weights = workOrders.map(w =>
    Math.max(0, (rateSchemeType === 'per_normo_hour' ? w.normoHours : w.baseAmount) || 0),
  );
  return { fixedPart, amounts: splitByLargestRemainder(variable, weights) };
}

/** Ділить суму на частки за вагами з точністю до копійки (метод найбільшого залишку). */
function splitByLargestRemainder(total: number, weights: readonly number[]): Money[] {
  if (weights.length === 0) return [];
  const totalCents = Math.round(total * 100);
  const weightSum = weights.reduce((s, w) => s + w, 0);
  const effective = weightSum > 0 ? weights : weights.map(() => 1);
  const effectiveSum = weightSum > 0 ? weightSum : weights.length;
  const raw = effective.map(w => (totalCents * w) / effectiveSum);
  const cents = raw.map(Math.floor);
  let rest = totalCents - cents.reduce((s, c) => s + c, 0);
  const order = raw
    .map((r, i) => ({ i, frac: r - Math.floor(r) }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (const { i } of order) {
    if (rest <= 0) break;
    cents[i] += 1;
    rest -= 1;
  }
  return cents.map(c => money(c / 100));
}
