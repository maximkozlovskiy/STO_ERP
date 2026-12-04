import { describe, it, expect } from 'vitest';
import {
  computeAccrued,
  daysInRanges,
  parseRateScheme,
  parseSalaryRanges,
  salaryRangesFor,
  shareOfRanges,
} from './payroll.calculator';

describe('parseRateScheme', () => {
  it('percent_normo валідний', () => {
    expect(parseRateScheme({ type: 'percent_normo', params: { percent: 40 } })).toEqual({
      type: 'percent_normo',
      params: { percent: 40 },
    });
  });

  it('per_normo_hour валідний', () => {
    expect(parseRateScheme({ type: 'per_normo_hour', params: { ratePerHour: 150 } })).toEqual({
      type: 'per_normo_hour',
      params: { ratePerHour: 150 },
    });
  });

  it('fixed_plus_bonus валідний', () => {
    expect(
      parseRateScheme({
        type: 'fixed_plus_bonus',
        params: { fixedMonthly: 8000, bonusPercent: 10 },
      }),
    ).toEqual({ type: 'fixed_plus_bonus', params: { fixedMonthly: 8000, bonusPercent: 10 } });
  });

  // guards: BR-PAYR-007
  it('сміття/невідомий тип/нечислові params → null', () => {
    expect(parseRateScheme(null)).toBeNull();
    expect(parseRateScheme({})).toBeNull();
    expect(parseRateScheme({ type: 'unknown', params: {} })).toBeNull();
    expect(parseRateScheme({ type: 'percent_normo', params: { percent: 'x' } })).toBeNull();
    expect(parseRateScheme({ type: 'per_normo_hour', params: {} })).toBeNull();
  });
});

describe('computeAccrued', () => {
  const work = { baseAmount: 10000, normoHours: 20 };

  // guards: BR-PAYR-004
  it('percent_normo: % від суми робіт', () => {
    const s = parseRateScheme({ type: 'percent_normo', params: { percent: 40 } });
    expect(computeAccrued(s, work, 1)).toBe(4000); // 40% від 10000
  });

  // guards: BR-PAYR-005
  it('per_normo_hour: ставка × нормо-години', () => {
    const s = parseRateScheme({ type: 'per_normo_hour', params: { ratePerHour: 150 } });
    expect(computeAccrued(s, work, 1)).toBe(3000); // 150 × 20
  });

  // guards: BR-PAYR-006
  it('fixed_plus_bonus: фікс + % від суми', () => {
    const s = parseRateScheme({
      type: 'fixed_plus_bonus',
      params: { fixedMonthly: 8000, bonusPercent: 10 },
    });
    expect(computeAccrued(s, work, 1)).toBe(9000); // 8000 + 10% від 10000
  });

  // guards: BR-PAYR-008
  it('округлення до копійки (half-away-from-zero)', () => {
    const s = parseRateScheme({ type: 'percent_normo', params: { percent: 33.33 } });
    // 33.33% від 100.10 = 33.363... → 33.36
    expect(computeAccrued(s, { baseAmount: 100.1, normoHours: 0 }, 1)).toBe(33.36);
  });

  // guards: BR-PAYR-007
  it('невалідна схема → 0', () => {
    expect(computeAccrued(null, work, 1)).toBe(0);
  });

  // guards: BR-PAYR-008
  it('відʼємний/нульовий виробіток → 0 (clamp)', () => {
    const s = parseRateScheme({ type: 'percent_normo', params: { percent: 40 } });
    expect(computeAccrued(s, { baseAmount: 0, normoHours: 0 }, 1)).toBe(0);
    expect(computeAccrued(s, { baseAmount: -500, normoHours: 0 }, 1)).toBe(0);
  });

  // guards: BR-PAYR-006
  it('fixed_plus_bonus з нульовим виробітком → лише фікс', () => {
    const s = parseRateScheme({
      type: 'fixed_plus_bonus',
      params: { fixedMonthly: 8000, bonusPercent: 10 },
    });
    expect(computeAccrued(s, { baseAmount: 0, normoHours: 0 }, 1)).toBe(8000);
  });

  // guards: BR-PAYR-008
  it('рівно пів копійки округлюється від нуля: 0.5 год × 0.25 грн = 0.125 → 0.13', () => {
    const s = parseRateScheme({ type: 'per_normo_hour', params: { ratePerHour: 0.25 } });
    expect(computeAccrued(s, { baseAmount: 0, normoHours: 0.5 }, 1)).toBe(0.13);
  });

  // guards: BR-PAYR-008
  it('fixed_plus_bonus: сума фіксу й бонусу округлюється до копійки один раз', () => {
    const s = parseRateScheme({
      type: 'fixed_plus_bonus',
      params: { fixedMonthly: 8000, bonusPercent: 10 },
    });
    // 8000 + 10% від 12345.67 = 9234.567 → 9234.57
    expect(computeAccrued(s, { baseAmount: 12345.67, normoHours: 0 }, 1)).toBe(9234.57);
  });

  // guards: BR-PAYR-008
  it('відʼємні нормо-години рахуються як 0 (per_normo_hour не дає мінуса)', () => {
    const s = parseRateScheme({ type: 'per_normo_hour', params: { ratePerHour: 150 } });
    expect(computeAccrued(s, { baseAmount: 0, normoHours: -4 }, 1)).toBe(0);
  });

  // guards: BR-PAYR-006, BR-PAYR-008
  it('fixed_plus_bonus: відʼємна база не зменшує фіксовану частину', () => {
    const s = parseRateScheme({
      type: 'fixed_plus_bonus',
      params: { fixedMonthly: 8000, bonusPercent: 10 },
    });
    expect(computeAccrued(s, { baseAmount: -5000, normoHours: 0 }, 1)).toBe(8000);
  });

  // guards: BR-PAYR-005
  it('per_normo_hour не залежить від суми робіт, percent_normo — від нормо-годин', () => {
    const perHour = parseRateScheme({ type: 'per_normo_hour', params: { ratePerHour: 150 } });
    expect(computeAccrued(perHour, { baseAmount: 999999, normoHours: 2 }, 1)).toBe(300);
    const percent = parseRateScheme({ type: 'percent_normo', params: { percent: 40 } });
    expect(computeAccrued(percent, { baseAmount: 1000, normoHours: 999 }, 1)).toBe(400);
  });
});

describe('salaryRangesFor — дні окладу в періоді', () => {
  const NOV = { from: '2026-11-01', to: '2026-11-30' };
  const free = { dateOfHire: null, dateOfFire: null, firedWithoutDate: false };

  // guards: BR-PAYR-006
  it('без дат і без оплачених днів — увесь період', () => {
    expect(salaryRangesFor(NOV, free, [])).toEqual([NOV]);
  });

  // guards: BR-PAYR-006
  it('прийнятий 15.11 → 15–30.11 (16/30 окладу); звільнений 10.11 → 01–10.11 (10/30)', () => {
    const hired = salaryRangesFor(NOV, { ...free, dateOfHire: '2026-11-15' }, []);
    expect(hired).toEqual([{ from: '2026-11-15', to: '2026-11-30' }]);
    expect(shareOfRanges(hired)).toBeCloseTo(16 / 30, 10);
    expect(daysInRanges(hired)).toBe(16);

    const fired = salaryRangesFor(NOV, { ...free, dateOfFire: '2026-11-10' }, []);
    expect(fired).toEqual([{ from: '2026-11-01', to: '2026-11-10' }]);
    expect(shareOfRanges(fired)).toBeCloseTo(10 / 30, 10);
  });

  // guards: BR-PAYR-006
  it('прийнятий і звільнений усередині періоду; дата найму/звільнення — день включно', () => {
    expect(
      salaryRangesFor(NOV, { ...free, dateOfHire: '2026-11-05', dateOfFire: '2026-11-05' }, []),
    ).toEqual([{ from: '2026-11-05', to: '2026-11-05' }]);
    // прийнятий до періоду і звільнений після — межі не обрізають
    expect(
      salaryRangesFor(NOV, { ...free, dateOfHire: '2026-01-01', dateOfFire: '2027-01-01' }, []),
    ).toEqual([NOV]);
  });

  // guards: BR-PAYR-006
  it('найнятий після кінця або звільнений до початку періоду → днів немає', () => {
    expect(salaryRangesFor(NOV, { ...free, dateOfHire: '2026-12-01' }, [])).toEqual([]);
    expect(salaryRangesFor(NOV, { ...free, dateOfFire: '2026-10-31' }, [])).toEqual([]);
  });

  // guards: BR-PAYR-006
  it('«Звільнений» без дати звільнення → оклад 0 (днів немає), навіть без інших обмежень', () => {
    expect(salaryRangesFor(NOV, { ...free, firedWithoutDate: true }, [])).toEqual([]);
  });

  // guards: BR-PAYR-017
  it('мінус оплачений тиждень 08–14.11 → 01–07 і 15–30 (23/30 окладу)', () => {
    const ranges = salaryRangesFor(NOV, free, [{ from: '2026-11-08', to: '2026-11-14' }]);
    expect(ranges).toEqual([
      { from: '2026-11-01', to: '2026-11-07' },
      { from: '2026-11-15', to: '2026-11-30' },
    ]);
    expect(shareOfRanges(ranges)).toBeCloseTo(23 / 30, 10);
    expect(daysInRanges(ranges)).toBe(23);
  });

  // guards: BR-PAYR-017
  it('оплачені діапазони перетинаються між собою й виходять за період — віднімаються один раз', () => {
    const ranges = salaryRangesFor(NOV, free, [
      { from: '2026-11-20', to: '2026-12-10' },
      { from: '2026-10-25', to: '2026-11-03' },
      { from: '2026-11-02', to: '2026-11-05' },
      { from: '2026-11-21', to: '2026-11-22' },
    ]);
    expect(ranges).toEqual([{ from: '2026-11-06', to: '2026-11-19' }]);
    expect(daysInRanges(ranges)).toBe(14);
  });

  // guards: BR-PAYR-017
  it('увесь період оплачено (зокрема двома суміжними відомостями) → днів немає', () => {
    expect(
      salaryRangesFor(NOV, free, [
        { from: '2026-11-01', to: '2026-11-15' },
        { from: '2026-11-16', to: '2026-11-30' },
      ]),
    ).toEqual([]);
  });

  // guards: BR-PAYR-006, BR-PAYR-017
  it('найм обрізає період, оплачене віднімається вже від обрізаного; межа на найм — без зсуву', () => {
    const ranges = salaryRangesFor(NOV, { ...free, dateOfHire: '2026-11-15' }, [
      { from: '2026-11-01', to: '2026-11-15' },
    ]);
    expect(ranges).toEqual([{ from: '2026-11-16', to: '2026-11-30' }]);
  });

  // guards: BR-PAYR-006
  it('через межу місяців: 25.09–05.10 мінус 01.10 → 6/30 + 4/31', () => {
    const ranges = salaryRangesFor({ from: '2026-09-25', to: '2026-10-05' }, free, [
      { from: '2026-10-01', to: '2026-10-01' },
    ]);
    expect(ranges).toEqual([
      { from: '2026-09-25', to: '2026-09-30' },
      { from: '2026-10-02', to: '2026-10-05' },
    ]);
    expect(shareOfRanges(ranges)).toBeCloseTo(6 / 30 + 4 / 31, 10);
  });

  it('невалідні оплачені діапазони (сміття, кінець раніше початку) ігноруються', () => {
    expect(
      salaryRangesFor(NOV, free, [
        { from: 'сміття', to: '2026-11-10' },
        { from: '2026-11-20', to: '2026-11-10' },
        { from: '2026-02-30', to: '2026-11-30' },
      ]),
    ).toEqual([NOV]);
  });
});

describe('parseSalaryRanges — знімок днів окладу з Json', () => {
  it('валідний масив → діапазони; порожній масив — «жодного дня»', () => {
    expect(parseSalaryRanges([{ from: '2026-11-01', to: '2026-11-07' }])).toEqual([
      { from: '2026-11-01', to: '2026-11-07' },
    ]);
    expect(parseSalaryRanges([])).toEqual([]);
  });

  // guards: BR-PAYR-017
  it('null чи зіпсована форма → null (сервіс тоді вважає оплаченим увесь період рядка)', () => {
    expect(parseSalaryRanges(null)).toBeNull();
    expect(parseSalaryRanges({ from: '2026-11-01', to: '2026-11-07' })).toBeNull();
    expect(parseSalaryRanges([{ from: '2026-11-01' }])).toBeNull();
    expect(parseSalaryRanges([{ from: '01.11.2026', to: '2026-11-07' }])).toBeNull();
  });
});
