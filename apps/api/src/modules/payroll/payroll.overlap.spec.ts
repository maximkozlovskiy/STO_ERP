/**
 * Перетин відомостей (BR-PAYR-017, BR-PAYR-018; рішення власника 2026-10-30 №2 і №4).
 *
 * BR-PAYR-017 — оклад за день лише один раз: розрахунок віднімає дні, уже оплачені окладом цьому
 * працівнику в інших невидалених відомостях COMPUTED / PAID будь-якої філії. Запит «оплачених днів»
 * тут ВИКОНУЄТЬСЯ: фейковий `payrollLine.findMany` фільтрує сховище рядків за `where` і віддає лише
 * поля `select` — тест бачить результат фільтра, а не заготовку. Невідомий ключ `where` → помилка,
 * щоб зміна запиту не пройшла повз фейк непоміченою.
 *
 * BR-PAYR-018 — відомість без розшифровки займає свій період. Умова живе в сирому SQL ($queryRaw —
 * мок): тут — що вона Є в обох агрегатах і з якими межами; результат на живій БД —
 * payroll.accrual.integration.spec.ts.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import {
  ORG,
  PID,
  aggRow,
  makePayrollFixture,
  periodRow,
  sqlText,
  sqlValues,
} from './payroll.spec-fixture';

const SALARY = { type: 'fixed_plus_bonus', params: { fixedMonthly: 30_000, bonusPercent: 10 } };
const OTHER_ORG = '99999999-9999-4999-8999-999999999999';
const BRANCH_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const BRANCH_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

interface StoredPeriod {
  id: string;
  orgId: string;
  branchId: string | null;
  deletedAt: Date | null;
  status: string;
  periodStart: Date;
  periodEnd: Date;
}
interface StoredLine {
  orgId: string;
  employeeId: string;
  rateSchemeType: string;
  periodId: string;
  salaryRanges: unknown;
  period: StoredPeriod;
}

const day = (d: string) => new Date(`${d}T00:00:00Z`);

function storedPeriod(over: Partial<StoredPeriod> = {}): StoredPeriod {
  return {
    id: 'p-other',
    orgId: ORG,
    branchId: null,
    deletedAt: null,
    status: 'COMPUTED',
    periodStart: day('2026-11-08'),
    periodEnd: day('2026-11-14'),
    ...over,
  };
}

function storedLine(period: StoredPeriod, over: Partial<StoredLine> = {}): StoredLine {
  return {
    orgId: period.orgId,
    employeeId: 'e-salary',
    rateSchemeType: 'fixed_plus_bonus',
    periodId: period.id,
    salaryRanges: null,
    period,
    ...over,
  };
}

type Where = Record<string, unknown>;

function assertKeys(obj: Where, allowed: string[], where: string) {
  for (const k of Object.keys(obj)) {
    if (!allowed.includes(k)) throw new Error(`фейк findMany: невідомий ключ ${where}.${k}`);
  }
}

/** Виконує `where` запиту «оплачених днів» над сховищем і повертає лише поля `select`. */
function executeFindMany(store: StoredLine[], args: { where: Where; select: Where }) {
  const w = args.where;
  assertKeys(w, ['orgId', 'employeeId', 'rateSchemeType', 'periodId', 'period'], 'where');
  const pw = (w.period ?? {}) as Where;
  assertKeys(pw, ['orgId', 'deletedAt', 'status', 'periodStart', 'periodEnd'], 'where.period');
  const rows = store.filter(l => {
    if (w.orgId !== undefined && l.orgId !== w.orgId) return false;
    const emp = w.employeeId as { in: string[] } | undefined;
    if (emp && !emp.in.includes(l.employeeId)) return false;
    if (w.rateSchemeType !== undefined && l.rateSchemeType !== w.rateSchemeType) return false;
    const pid = w.periodId as { not: string } | undefined;
    if (pid && l.periodId === pid.not) return false;
    const p = l.period;
    if (pw.orgId !== undefined && p.orgId !== pw.orgId) return false;
    if (pw.deletedAt === null && p.deletedAt !== null) return false;
    const st = pw.status as { in: string[] } | undefined;
    if (st && !st.in.includes(p.status)) return false;
    const ps = pw.periodStart as { lte: Date } | undefined;
    if (ps && !(p.periodStart.getTime() <= ps.lte.getTime())) return false;
    const pe = pw.periodEnd as { gte: Date } | undefined;
    if (pe && !(p.periodEnd.getTime() >= pe.gte.getTime())) return false;
    return true;
  });
  const sel = args.select as {
    employeeId?: boolean;
    salaryRanges?: boolean;
    period?: { select: Record<string, boolean> };
  };
  return Promise.resolve(
    rows.map(l => ({
      ...(sel.employeeId ? { employeeId: l.employeeId } : {}),
      ...(sel.salaryRanges ? { salaryRanges: l.salaryRanges } : {}),
      ...(sel.period
        ? {
            period: Object.fromEntries(
              Object.keys(sel.period.select).map(k => [k, l.period[k as keyof StoredPeriod]]),
            ),
          }
        : {}),
    })),
  );
}

describe('BR-PAYR-017 — оклад у перетинних відомостях', () => {
  let f: ReturnType<typeof makePayrollFixture>;
  let store: StoredLine[];

  const salaried = (over: Record<string, unknown> = {}) => ({
    id: 'e-salary',
    firstName: 'Олена',
    lastName: 'Бондар',
    rateScheme: SALARY,
    dateOfHire: null,
    dateOfFire: null,
    status: 'ACTIVE',
    ...over,
  });

  beforeEach(() => {
    f = makePayrollFixture();
    store = [];
    const fake = (args: { where: Where; select: Where }) => executeFindMany(store, args);
    f.prisma.payrollLine.findMany.mockImplementation(fake);
  });

  const novPreview = () => f.service.preview(ORG, '2026-11-01', '2026-11-30');

  // guards: BR-PAYR-017
  it('листопад після тижневої 08–14.11 → 23/30 окладу (23 000), 23 дні', async () => {
    store.push(
      storedLine(storedPeriod(), { salaryRanges: [{ from: '2026-11-08', to: '2026-11-14' }] }),
    );
    f.prisma.employee.findMany.mockResolvedValueOnce([salaried()]);

    const res = await novPreview();

    expect(res.lines).toHaveLength(1);
    expect(res.lines[0]).toMatchObject({
      accruedAmount: 23_000,
      fixedPart: 23_000,
      salaryDays: 23,
    });
  });

  // guards: BR-PAYR-017
  it('дві відомості по різних філіях за той самий місяць разом дають один оклад', async () => {
    // Філія А вже розрахувала 01–15.11; рахуємо філію Б за весь листопад.
    store.push(
      storedLine(
        storedPeriod({
          id: 'p-branch-a',
          branchId: BRANCH_A,
          periodStart: day('2026-11-01'),
          periodEnd: day('2026-11-30'),
        }),
        { salaryRanges: [{ from: '2026-11-01', to: '2026-11-15' }] },
      ),
    );
    f.prisma.employee.findMany.mockResolvedValueOnce([salaried()]);

    const res = await f.service.preview(ORG, '2026-11-01', '2026-11-30', BRANCH_B);

    // 15 000 у філії А + 15 000 тут = рівно один оклад 30 000.
    expect(res.lines[0]).toMatchObject({ fixedPart: 15_000, salaryDays: 15 });
  });

  // guards: BR-PAYR-017
  it('рядок без знімка днів (до 2026-12-04) займає весь період своєї відомості', async () => {
    store.push(storedLine(storedPeriod(), { salaryRanges: null }));
    f.prisma.employee.findMany.mockResolvedValueOnce([salaried()]);

    const res = await novPreview();

    expect(res.lines[0]).toMatchObject({ fixedPart: 23_000, salaryDays: 23 });
  });

  // guards: BR-PAYR-017
  it('не займають днів: видалена, чернетка, рядок на відсотку, інший працівник, інша організація, без перетину дат', async () => {
    const week = { salaryRanges: [{ from: '2026-11-08', to: '2026-11-14' }] };
    store.push(
      storedLine(storedPeriod({ id: 'p-deleted', deletedAt: new Date() }), week),
      storedLine(storedPeriod({ id: 'p-draft', status: 'DRAFT' }), week),
      storedLine(storedPeriod({ id: 'p-percent' }), { ...week, rateSchemeType: 'percent_normo' }),
      storedLine(storedPeriod({ id: 'p-colleague' }), { ...week, employeeId: 'e-colleague' }),
      storedLine(storedPeriod({ id: 'p-foreign', orgId: OTHER_ORG }), week),
      storedLine(
        storedPeriod({
          id: 'p-october',
          periodStart: day('2026-10-01'),
          periodEnd: day('2026-10-31'),
        }),
        // Зіпсований знімок «займав би все» — але відомість не перетинається з листопадом.
        { salaryRanges: null },
      ),
    );
    f.prisma.employee.findMany.mockResolvedValueOnce([salaried()]);

    const res = await novPreview();

    expect(res.lines[0]).toMatchObject({ fixedPart: 30_000, salaryDays: 30 });
  });

  // guards: BR-PAYR-017
  it('виплачена відомість займає дні так само, як розрахована', async () => {
    store.push(
      storedLine(storedPeriod({ status: 'PAID' }), {
        salaryRanges: [{ from: '2026-11-08', to: '2026-11-14' }],
      }),
    );
    f.prisma.employee.findMany.mockResolvedValueOnce([salaried()]);

    expect((await novPreview()).lines[0]).toMatchObject({ salaryDays: 23 });
  });

  // guards: BR-PAYR-017
  it('усі дні оплачено, робіт немає → рядка немає', async () => {
    store.push(
      storedLine(storedPeriod({ periodStart: day('2026-11-01'), periodEnd: day('2026-11-30') }), {
        salaryRanges: [{ from: '2026-11-01', to: '2026-11-30' }],
      }),
    );
    f.prisma.employee.findMany.mockResolvedValueOnce([salaried()]);

    expect((await novPreview()).lines).toEqual([]);
  });

  // guards: BR-PAYR-017
  it('усі дні оплачено, роботи є → рядок із бонусом, оклад 0; розрахунок пише знімок «0 і жодного дня»', async () => {
    store.push(
      storedLine(storedPeriod({ periodStart: day('2026-11-01'), periodEnd: day('2026-11-30') }), {
        salaryRanges: [{ from: '2026-11-01', to: '2026-11-30' }],
      }),
    );
    f.tx.payrollLine.findMany
      .mockResolvedValueOnce([]) // старі рядки поточної відомості
      .mockImplementationOnce((args: { where: Where; select: Where }) =>
        executeFindMany(store, args),
      );
    f.prisma.payrollPeriod.findFirst
      .mockResolvedValueOnce(
        periodRow({
          status: 'DRAFT',
          periodStart: day('2026-11-01'),
          periodEnd: day('2026-11-30'),
        }),
      )
      .mockResolvedValueOnce(periodRow({ status: 'COMPUTED' }));
    f.prisma.$queryRaw
      .mockResolvedValueOnce([aggRow({ employeeId: 'e-salary', rateScheme: SALARY })])
      .mockResolvedValueOnce([]);

    await f.service.compute(ORG, PID, 'user-1');

    expect(f.tx.payrollLine.create).toHaveBeenCalledTimes(1);
    expect(f.tx.payrollLine.create.mock.calls[0][0].data).toMatchObject({
      employeeId: 'e-salary',
      accruedAmount: 500, // лише 10 % від 5 000
      fixedAmount: 0,
      salaryRanges: [],
    });
  });

  // guards: BR-PAYR-017
  it('розрахунок: власна відомість «чужою» не вважається, запит іде через транзакцію після блокування', async () => {
    f.prisma.payrollPeriod.findFirst
      .mockResolvedValueOnce(
        periodRow({
          status: 'DRAFT',
          periodStart: day('2026-11-01'),
          periodEnd: day('2026-11-30'),
        }),
      )
      .mockResolvedValueOnce(periodRow({ status: 'COMPUTED' }));
    f.prisma.employee.findMany.mockResolvedValueOnce([salaried()]);

    await f.service.compute(ORG, PID, 'user-1');

    // 1-й виклик tx.payrollLine.findMany — старі рядки, 2-й — оплачені дні.
    const args = f.tx.payrollLine.findMany.mock.calls[1]![0] as { where: Where };
    expect(args.where).toMatchObject({
      orgId: ORG,
      employeeId: { in: ['e-salary'] },
      rateSchemeType: 'fixed_plus_bonus',
      periodId: { not: PID },
      period: {
        orgId: ORG,
        deletedAt: null,
        status: { in: ['COMPUTED', 'PAID'] },
        periodStart: { lte: day('2026-11-30') },
        periodEnd: { gte: day('2026-11-01') },
      },
    });
    expect(f.prisma.payrollLine.findMany).not.toHaveBeenCalled();
    const order = (m: { mock: { invocationCallOrder: number[] } }, i = 0) =>
      m.mock.invocationCallOrder[i];
    expect(order(f.tx.$executeRaw)).toBeLessThan(order(f.tx.payrollLine.findMany, 1));
  });

  // guards: BR-PAYR-017
  it('один запит оплачених днів на розрахунок для всіх окладників; без окладників — жодного', async () => {
    f.prisma.$queryRaw.mockResolvedValueOnce([
      aggRow({ employeeId: 'e-work', rateScheme: SALARY }),
      aggRow({ employeeId: 'e-percent' }),
    ]);
    f.prisma.employee.findMany.mockResolvedValueOnce([
      salaried({ id: 'e-a' }),
      salaried({ id: 'e-b' }),
    ]);

    await novPreview();

    expect(f.prisma.payrollLine.findMany).toHaveBeenCalledTimes(1);
    const where = (f.prisma.payrollLine.findMany.mock.calls[0]![0] as { where: Where }).where;
    // Відсотковий працівник окладом не оплачується — його днів не питаємо; preview без periodId.
    expect(where.employeeId).toEqual({ in: ['e-work', 'e-a', 'e-b'] });
    expect(where).not.toHaveProperty('periodId');

    f.prisma.payrollLine.findMany.mockClear();
    f.prisma.$queryRaw.mockResolvedValueOnce([aggRow({ employeeId: 'e-percent' })]);
    await novPreview();
    expect(f.prisma.payrollLine.findMany).not.toHaveBeenCalled();
  });
});

describe('BR-PAYR-018 — відомість без розшифровки займає свій період', () => {
  let f: ReturnType<typeof makePayrollFixture>;
  beforeEach(() => {
    f = makePayrollFixture();
  });

  /** Остання інтерполяція агрегату — фрагмент «наряд уже нараховано деінде». */
  const exclusion = (call: number) => {
    const values = sqlValues(f.prisma.$queryRaw, call);
    const frag = values[values.length - 1] as { strings: string[] };
    return frag.strings.join('?').replace(/\s+/g, ' ');
  };

  const assertLegacyClause = (sql: string) => {
    const legacy = sql.slice(sql.indexOf('FROM payroll_periods lp'));
    expect(legacy).toContain('lp."deletedAt" IS NULL');
    expect(legacy).toContain(`lp."status" = ANY(ARRAY['COMPUTED','PAID']`);
    expect(legacy).toContain('lp."branchId" IS NULL OR lp."branchId" = wo."branchId"');
    // Київські межі: від півночі дня початку до півночі дня ПІСЛЯ кінця, кінець не включно.
    expect(legacy).toContain(
      `wo."completedAt" >= (lp."periodStart"::timestamp AT TIME ZONE 'Europe/Kyiv') AT TIME ZONE 'UTC'`,
    );
    expect(legacy).toContain(
      `wo."completedAt" < ((lp."periodEnd" + 1)::timestamp AT TIME ZONE 'Europe/Kyiv') AT TIME ZONE 'UTC'`,
    );
    // «Без розшифровки»: рядок із роботами, у якого немає жодного рядка розшифровки.
    // Некорельований IN: множина старих відомостей рахується один раз на запит.
    expect(legacy).toContain('lp.id IN ( SELECT ll."periodId" FROM payroll_lines ll');
    expect(legacy).toContain('ll."linesCount" > 0');
    expect(legacy).toContain('NOT EXISTS ( SELECT 1 FROM payroll_line_work_orders lw');
    // orgId у пошуку розшифровки — індекс (orgId, payrollLineId).
    expect(legacy).toContain('lw."orgId" = ?::uuid AND lw."payrollLineId" = ll.id');
  };

  // guards: BR-PAYR-018
  it('обидва агрегати розрахунку пропускають наряди в межах старої відомості (крім поточної)', async () => {
    f.prisma.payrollPeriod.findFirst
      .mockResolvedValueOnce(periodRow({ status: 'DRAFT' }))
      .mockResolvedValueOnce(periodRow({ status: 'COMPUTED' }));

    await f.service.compute(ORG, PID, 'user-1');

    for (const call of [0, 1]) {
      const sql = exclusion(call);
      expect(sql).toContain('AND NOT EXISTS ( -- BR-PAYR-018');
      assertLegacyClause(sql);
      expect(sql).toContain('lp.id <>');
    }
  });

  // guards: BR-PAYR-018
  it('попередній розрахунок застосовує ту саму умову — без виключення «поточної» відомості', async () => {
    await f.service.preview(ORG, '2026-11-01', '2026-11-30');

    const sql = exclusion(0);
    assertLegacyClause(sql);
    expect(sql).not.toContain('lp.id <>');
  });

  // guards: BR-PAYR-018
  it('умова не залежить від працівника: зайнятий період — для всіх', async () => {
    await f.service.preview(ORG, '2026-11-01', '2026-11-30');

    const sql = exclusion(0);
    const legacy = sql.slice(sql.indexOf('FROM payroll_periods lp'));
    expect(legacy).not.toContain('employeeId');
    // Сам агрегат іде по всьому SQL — фрагмент підставлено в обидва запити.
    expect(sqlText(f.prisma.$queryRaw, 0)).toContain('wo."completedAt" >=');
  });
});
