import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { TRANSACTION_TIMEOUT_MS, formatPersonName, translateError } from '@sto/shared';
import { PrismaService } from '../../prisma/prisma.service';
import { getLocale } from '../../common/tenant/tenant-context';
import { AuditService } from '../audit/audit.service';
import { CashService } from '../cash/cash.service';
import { money, moneyFromDecimal, sumMoney } from '../../common/utils/money';
import { calculatePagination } from '../../common/utils/pagination';
import { normalizeKyivDateRange } from '../../common/utils/kyiv-date';
import {
  allocateAccruedByWorkOrder,
  computeAccrued,
  daysInRanges,
  deriveRateParams,
  fixedPartOfPeriod,
  parseRateParams,
  parseRateScheme,
  parseSalaryRanges,
  salaryRangesFor,
  shareOfRanges,
  type DateRange,
  type ParsedRateScheme,
  type SalaryEmployment,
} from './payroll.calculator';
import {
  CreatePayrollPeriodDto,
  PaginatedPayrollPeriodsDto,
  type PayrollPeriodStatus,
  PayrollLineDto,
  PayrollLineWorkOrderDto,
  PayrollPeriodResponseDto,
  PayrollPreviewDto,
} from './payroll.dto';

// Розрахунок тепер тримає в транзакції два агрегати й чекає на блокування організації —
// спільних 5 с (TRANSACTION_TIMEOUT_MS) для цього замало.
const COMPUTE_TX_TIMEOUT_MS = 30_000;

// Межі періоду — київська доба зі спільного kyiv-date (раніше тут жила власна копія зсуву).
function normalizeDateRange(from: string, to: string) {
  const { fromDate, toDate } = normalizeKyivDateRange(from, to);
  if (fromDate > toDate)
    throw new BadRequestException(translateError('err.payroll.startAfterEnd', getLocale()));
  return { fromDate, toDate };
}

/** Клієнт БД для агрегатів: звичайний або транзакційний (розрахунок іде всередині транзакції). */
type PayrollDb = Pick<Prisma.TransactionClient, '$queryRaw' | 'employee' | 'payrollLine'>;

/** Рядок живого розрахунку + дні окладу, які compute() запише знімком (BR-PAYR-006/017). */
type AccrualLine = PayrollLineDto & { salaryRanges?: DateRange[] };

/** Параметри одного розрахунку: межі, календарні дати періоду, філія, поточна відомість. */
interface AccrualScope {
  fromDate: Date;
  toDate: Date;
  /** Календарні дати періоду `YYYY-MM-DD` — для частки окладу. */
  from: string;
  to: string;
  branchId?: string;
  /** Відомість, яку рахуємо: її власний знімок «уже нарахованим» не вважається. */
  periodId?: string;
}

/**
 * BR-PAYR-015: роботи наряду пропускаються, якщо пара (наряд, працівник) уже є в розшифровці
 * іншої невидаленої відомості у статусі COMPUTED або PAID. Періоди можуть перетинатись
 * (тижневі, «догнати» пізно закритий наряд) — двічі за ті самі роботи не платимо. Видалена
 * відомість свої наряди звільняє.
 */
function notAccruedElsewhere(orgId: string, periodId?: string): Prisma.Sql {
  return Prisma.sql`AND NOT EXISTS (
        SELECT 1
        FROM payroll_line_work_orders plw
        JOIN payroll_lines pl   ON pl.id = plw."payrollLineId"
        JOIN payroll_periods pp ON pp.id = pl."periodId"
        WHERE plw."orgId"       = ${orgId}::uuid
          AND plw."workOrderId" = wo.id
          AND pl."employeeId"   = wol."employeeId"
          AND pp."deletedAt" IS NULL
          AND pp."status" = ANY(ARRAY['COMPUTED','PAID']::"PayrollPeriodStatus"[])
          ${periodId ? Prisma.sql`AND pp.id <> ${periodId}::uuid` : Prisma.empty}
      )
      AND NOT EXISTS (
        -- BR-PAYR-018: відомість без розшифровки по нарядах (розрахована до її впровадження)
        -- займає свій період — наряди, завершені в її київських межах і в її філії, не беруться.
        SELECT 1
        FROM payroll_periods lp
        WHERE lp."orgId" = ${orgId}::uuid
          AND lp."deletedAt" IS NULL
          AND lp."status" = ANY(ARRAY['COMPUTED','PAID']::"PayrollPeriodStatus"[])
          ${periodId ? Prisma.sql`AND lp.id <> ${periodId}::uuid` : Prisma.empty}
          AND (lp."branchId" IS NULL OR lp."branchId" = wo."branchId")
          -- completedAt — timestamp без зони в UTC; межі — київська північ (BR-PAYR-002).
          AND wo."completedAt" >= (lp."periodStart"::timestamp AT TIME ZONE 'Europe/Kyiv') AT TIME ZONE 'UTC'
          AND wo."completedAt" < ((lp."periodEnd" + 1)::timestamp AT TIME ZONE 'Europe/Kyiv') AT TIME ZONE 'UTC'
          -- Множина «старих» відомостей не залежить від рядка роботи: некорельований IN
          -- рахується один раз на запит (hashed subplan), а не для кожного рядка робіт × відомість.
          -- lw."orgId" — щоб пошук розшифровки йшов індексом (orgId, payrollLineId).
          AND lp.id IN (
            SELECT ll."periodId"
            FROM payroll_lines ll
            WHERE ll."orgId" = ${orgId}::uuid
              AND ll."linesCount" > 0
              AND NOT EXISTS (
                SELECT 1
                FROM payroll_line_work_orders lw
                WHERE lw."orgId" = ${orgId}::uuid
                  AND lw."payrollLineId" = ll.id
              )
          )
      )`;
}

/** `@db.Date` → `YYYY-MM-DD` (Prisma віддає дату як північ UTC); порожня → null. */
function isoDate(d: Date | null | undefined): string | null {
  return d instanceof Date ? d.toISOString().slice(0, 10) : null;
}

/** Дати працівника для днів окладу (BR-PAYR-001, BR-PAYR-006): статус вирішує лише «FIRED без дати». */
function employmentOf(e: {
  dateOfHire?: Date | null;
  dateOfFire?: Date | null;
  status?: string | null;
}): SalaryEmployment {
  const dateOfFire = isoDate(e.dateOfFire);
  return {
    dateOfHire: isoDate(e.dateOfHire),
    dateOfFire,
    firedWithoutDate: e.status === 'FIRED' && dateOfFire === null,
  };
}

// Агрегований виробіток співробітника за завершеними роботами періоду.
interface WorkAggRow {
  employeeId: string;
  firstName: string;
  lastName: string;
  rateScheme: Prisma.JsonValue;
  dateOfHire: Date | null;
  dateOfFire: Date | null;
  status: string;
  totalNormoHours: number;
  totalAmount: number;
  linesCount: bigint;
}

// Розшифровка виробітку співробітника по нарядах (для snapshot розбивки нарахування).
interface WorkOrderAggRow {
  employeeId: string;
  workOrderId: string;
  workOrderNumber: string;
  make: string | null;
  model: string | null;
  licensePlate: string | null;
  worksCount: bigint;
  normoHours: number;
  baseAmount: number;
}

/**
 * Рядок живого розрахунку (BR-PAYR-001/006/016/017): нараховане, умови поточної схеми працівника
 * (їх compute() запише знімком), а для «оклад + бонус» — оклад лише за дні окладу (`ranges`:
 * дні роботи в періоді, ще не оплачені окладом в іншій відомості) і самі ці дні.
 */
function liveLine(
  base: Pick<PayrollLineDto, 'employeeId' | 'employeeName' | 'linesCount'>,
  scheme: ParsedRateScheme | null,
  work: { baseAmount: number; normoHours: number },
  ranges: DateRange[],
): AccrualLine {
  const share = scheme?.type === 'fixed_plus_bonus' ? shareOfRanges(ranges) : 0;
  return {
    ...base,
    rateSchemeType: scheme?.type ?? 'unknown',
    baseAmount: money(work.baseAmount),
    normoHours: work.normoHours,
    accruedAmount: computeAccrued(scheme, work, share),
    rateParams: scheme?.params ?? null,
    rateDerived: false,
    ...(scheme?.type === 'fixed_plus_bonus'
      ? {
          fixedPart: fixedPartOfPeriod(scheme.params.fixedMonthly, share),
          salaryDays: daysInRanges(ranges),
          salaryRanges: ranges,
        }
      : {}),
  };
}

// «Toyota Camry · AA1234BB» / «Toyota Camry» / «AA1234BB» / null — snapshot назви авто.
function formatVehicleName(
  make: string | null,
  model: string | null,
  plate: string | null,
): string | null {
  const name = [make, model].filter(Boolean).join(' ').trim();
  const p = plate?.trim();
  if (name && p) return `${name} · ${p}`;
  return name || p || null;
}

@Injectable()
export class PayrollService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly cash: CashService,
  ) {}

  /**
   * Агрегує виробіток по співробітниках за ЗАВЕРШЕНИМИ роботами періоду й рахує нарахування.
   * Джерело: work_order_lines, де наряд у статусі COMPLETED/INVOICED/PAID/ARCHIVED і completedAt-у-періоді
   * (логіка revenue(), НЕ workOrders()). Рахує лише primary employeeId (асистенти — поза v1).
   */
  private async aggregate(
    db: PayrollDb,
    orgId: string,
    scope: AccrualScope,
  ): Promise<AccrualLine[]> {
    const { fromDate, toDate, branchId } = scope;

    const rows = await db.$queryRaw<WorkAggRow[]>`
      SELECT
        wol."employeeId",
        e."firstName",
        e."lastName",
        e."rateScheme",
        e."dateOfHire",
        e."dateOfFire",
        e."status",
        COALESCE(SUM(wol."normoHours"), 0)::float AS "totalNormoHours",
        COALESCE(SUM(wol."amount"), 0)::float     AS "totalAmount",
        COUNT(*)                                   AS "linesCount"
      FROM work_order_lines wol
      JOIN work_orders wo ON wo.id = wol."workOrderId"
      JOIN employees e    ON e.id  = wol."employeeId"
      WHERE wol."orgId"     = ${orgId}::uuid
        AND wol."deletedAt" IS NULL
        AND wo."orgId"      = ${orgId}::uuid
        AND wo."deletedAt"  IS NULL
        AND e."deletedAt"   IS NULL
        AND wo."status"     = ANY(ARRAY['COMPLETED','INVOICED','PAID','ARCHIVED']::"WorkOrderStatus"[])
        AND wo."completedAt" >= ${fromDate}
        AND wo."completedAt" <= ${toDate}
        ${branchId ? Prisma.sql`AND wo."branchId" = ${branchId}::uuid` : Prisma.empty}
        ${notAccruedElsewhere(orgId, scope.periodId)}
      GROUP BY wol."employeeId", e."firstName", e."lastName", e."rateScheme",
               e."dateOfHire", e."dateOfFire", e."status"
      ORDER BY "totalAmount" DESC
    `;

    const withWork = rows.map(r => ({ row: r, scheme: parseRateScheme(r.rateScheme) }));
    const withoutWork = await this.salariedWithoutWork(
      db,
      orgId,
      scope,
      rows.map(r => r.employeeId),
    );
    // BR-PAYR-017: дні, уже оплачені окладом в інших відомостях, — ОДНИМ запитом на всіх окладників.
    const covered = await this.coveredSalaryDays(db, orgId, scope, [
      ...withWork.filter(w => w.scheme?.type === 'fixed_plus_bonus').map(w => w.row.employeeId),
      ...withoutWork.map(w => w.employee.id),
    ]);
    const period = { from: scope.from, to: scope.to };
    const rangesOf = (
      scheme: ParsedRateScheme | null,
      employeeId: string,
      employment: SalaryEmployment,
    ): DateRange[] =>
      scheme?.type === 'fixed_plus_bonus'
        ? salaryRangesFor(period, employment, covered.get(employeeId) ?? [])
        : [];

    const lines = withWork.map(({ row: r, scheme }) =>
      liveLine(
        {
          employeeId: r.employeeId,
          employeeName: formatPersonName(r.lastName, r.firstName),
          linesCount: Number(r.linesCount),
        },
        scheme,
        // ::float у SQL → вже number
        { baseAmount: money(r.totalAmount), normoHours: Number(r.totalNormoHours) },
        rangesOf(scheme, r.employeeId, employmentOf(r)),
      ),
    );
    const salaried: AccrualLine[] = [];
    for (const { employee: e, scheme } of withoutWork) {
      const ranges = rangesOf(scheme, e.id, employmentOf(e));
      // Без робіт рядок дає лише оклад: не лишилось жодного дня окладу — рядка немає.
      if (ranges.length === 0) continue;
      salaried.push(
        liveLine(
          {
            employeeId: e.id,
            employeeName: formatPersonName(e.lastName, e.firstName),
            linesCount: 0,
          },
          scheme,
          { baseAmount: 0, normoHours: 0 },
          ranges,
        ),
      );
    }
    return [...lines, ...salaried];
  }

  /**
   * BR-PAYR-017: дні, уже оплачені окладом кожному з працівників в інших невидалених відомостях
   * COMPUTED / PAID (будь-якої філії), що перетинаються з періодом. Рядок без знімка днів (до
   * 2026-12-04) займає весь період своєї відомості. Лише рядки «оклад + бонус»: дні на відсотку
   * окладом не оплачені. Розрахунок тримає блокування організації (BR-PAYR-015), тож перетинна
   * відомість, що рахується паралельно, тут уже видна або ще не почалась.
   */
  private async coveredSalaryDays(
    db: PayrollDb,
    orgId: string,
    scope: AccrualScope,
    employeeIds: string[],
  ): Promise<Map<string, DateRange[]>> {
    const covered = new Map<string, DateRange[]>();
    if (employeeIds.length === 0) return covered;
    // Без take свідомо (§1, findMany без take): обрізаний список загубив би оплачені дні — оклад
    // за них нарахувався б удруге. Рядків — окладники × відомості, що перетинаються з періодом.
    const rows = await db.payrollLine.findMany({
      where: {
        orgId,
        employeeId: { in: employeeIds },
        rateSchemeType: 'fixed_plus_bonus',
        ...(scope.periodId ? { periodId: { not: scope.periodId } } : {}),
        period: {
          orgId,
          deletedAt: null,
          status: { in: ['COMPUTED', 'PAID'] },
          periodStart: { lte: new Date(`${scope.to}T00:00:00Z`) },
          periodEnd: { gte: new Date(`${scope.from}T00:00:00Z`) },
        },
      },
      select: {
        employeeId: true,
        salaryRanges: true,
        period: { select: { periodStart: true, periodEnd: true } },
      },
    });
    for (const r of rows) {
      const ranges = parseSalaryRanges(r.salaryRanges) ?? [
        { from: isoDate(r.period.periodStart) ?? '', to: isoDate(r.period.periodEnd) ?? '' },
      ];
      covered.set(r.employeeId, [...(covered.get(r.employeeId) ?? []), ...ranges]);
    }
    return covered;
  }

  /**
   * BR-PAYR-001: працівник на окладі (`fixed_plus_bonus`) отримує рядок у відомості й без жодної
   * завершеної роботи за період — база 0, оклад за днями окладу. Раніше агрегат починався з
   * рядків робіт, і такий працівник у відомість не потрапляв узагалі.
   * Кандидати — невидалені працівники на окладі, прийняті не пізніше кінця періоду й не звільнені
   * до його початку; у відомості по філії — лише прив'язані до неї (або з доступом до всіх філій).
   * Статус не фільтрується: «У відпустці» отримує оклад, «Звільнений» без дати — ні (вирішує
   * `salaryRangesFor`, рішення власника 2026-12-04).
   */
  private async salariedWithoutWork(
    db: PayrollDb,
    orgId: string,
    scope: AccrualScope,
    withWorkIds: string[],
  ) {
    const periodStart = new Date(`${scope.from}T00:00:00Z`);
    const periodEnd = new Date(`${scope.to}T23:59:59.999Z`);
    const employees = await db.employee.findMany({
      where: {
        orgId,
        deletedAt: null,
        id: { notIn: withWorkIds },
        AND: [
          { OR: [{ dateOfHire: null }, { dateOfHire: { lte: periodEnd } }] },
          { OR: [{ dateOfFire: null }, { dateOfFire: { gte: periodStart } }] },
          ...(scope.branchId
            ? [
                {
                  OR: [
                    { allBranches: true },
                    { employeeBranches: { some: { branchId: scope.branchId } } },
                  ],
                },
              ]
            : []),
        ],
      },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        rateScheme: true,
        dateOfHire: true,
        dateOfFire: true,
        status: true,
      },
      orderBy: [{ lastName: 'asc' }, { firstName: 'asc' }],
      take: 1000,
    });
    return employees
      .map(employee => ({ employee, scheme: parseRateScheme(employee.rateScheme) }))
      .filter(e => e.scheme?.type === 'fixed_plus_bonus');
  }

  /** Філія відомості мусить існувати в організації й не бути видаленою (BR-PAYR-003). */
  private async assertBranch(orgId: string, branchId?: string | null): Promise<void> {
    if (!branchId) return;
    const branch = await this.prisma.garageBranch.findFirst({
      where: { id: branchId, orgId, deletedAt: null },
      select: { id: true },
    });
    if (!branch) throw new NotFoundException(translateError('err.branch.notFound', getLocale()));
  }

  /**
   * Розшифровка виробітку по нарядах (для кожного співробітника) за той самий період/фільтр, що й
   * aggregate(). Групування GROUP BY employeeId, workOrderId — по одному рядку на наряд.
   * Повертає Map<employeeId, WorkOrderAggRow[]> (для snapshot розбивки при compute()).
   */
  private async aggregateWorkOrders(
    db: PayrollDb,
    orgId: string,
    scope: AccrualScope,
  ): Promise<Map<string, WorkOrderAggRow[]>> {
    const { fromDate, toDate, branchId } = scope;
    const rows = await db.$queryRaw<WorkOrderAggRow[]>`
      SELECT
        wol."employeeId",
        wo.id                                      AS "workOrderId",
        wo."number"                                AS "workOrderNumber",
        v."make",
        v."model",
        v."licensePlate",
        COUNT(*)                                   AS "worksCount",
        COALESCE(SUM(wol."normoHours"), 0)::float  AS "normoHours",
        COALESCE(SUM(wol."amount"), 0)::float      AS "baseAmount"
      FROM work_order_lines wol
      JOIN work_orders wo  ON wo.id = wol."workOrderId"
      LEFT JOIN vehicles v ON v.id  = wo."vehicleId"
      WHERE wol."orgId"     = ${orgId}::uuid
        AND wol."deletedAt" IS NULL
        AND wo."orgId"      = ${orgId}::uuid
        AND wo."deletedAt"  IS NULL
        AND wo."status"     = ANY(ARRAY['COMPLETED','INVOICED','PAID','ARCHIVED']::"WorkOrderStatus"[])
        AND wo."completedAt" >= ${fromDate}
        AND wo."completedAt" <= ${toDate}
        ${branchId ? Prisma.sql`AND wo."branchId" = ${branchId}::uuid` : Prisma.empty}
        ${notAccruedElsewhere(orgId, scope.periodId)}
      GROUP BY wol."employeeId", wo.id, wo."number", v."make", v."model", v."licensePlate"
      ORDER BY "baseAmount" DESC
    `;
    const byEmployee = new Map<string, WorkOrderAggRow[]>();
    for (const r of rows) {
      const list = byEmployee.get(r.employeeId) ?? [];
      list.push(r);
      byEmployee.set(r.employeeId, list);
    }
    return byEmployee;
  }

  /** Попередній розрахунок (без збереження). */
  async preview(
    orgId: string,
    from: string,
    to: string,
    branchId?: string,
  ): Promise<PayrollPreviewDto> {
    const { fromDate, toDate } = normalizeDateRange(from, to);
    await this.assertBranch(orgId, branchId);
    const accrual = await this.aggregate(this.prisma, orgId, {
      fromDate,
      toDate,
      from,
      to,
      branchId,
    });
    // Дні окладу — внутрішній знімок для compute(); у відповідь іде лише їх кількість.
    const lines: PayrollLineDto[] = accrual.map(({ salaryRanges: _ranges, ...line }) => line);
    const totalAccrued = sumMoney(lines.map(l => l.accruedAmount));
    return { lines, totalAccrued, from, to };
  }

  /**
   * Сторінка періодів. `lines` НЕ несуть workOrders (важко) — drill-down тягне їх через findOne.
   * Фільтр статусу + пагінація: список росте щомісяця, плоский take:500 не тримає UI.
   */
  async findAll(
    orgId: string,
    page = 1,
    limit = 20,
    status?: PayrollPeriodStatus,
  ): Promise<PaginatedPayrollPeriodsDto> {
    const where: Prisma.PayrollPeriodWhereInput = { orgId, deletedAt: null };
    if (status) where.status = status;
    const { skip, take } = calculatePagination({ page, limit });
    const [periods, total] = await Promise.all([
      this.prisma.payrollPeriod.findMany({
        where,
        include: {
          lines: { include: { employee: { select: { firstName: true, lastName: true } } } },
        },
        // createdAt — первинний ключ сортування (конвенція документних списків проєкту,
        // пор. buildSortOrderBy fallback='createdAt'): щойно створений період ЗАВЖДИ на 1-й
        // сторінці, навіть якщо його periodStart у минулому (перерахунок старого місяця).
        orderBy: [{ createdAt: 'desc' }, { periodStart: 'desc' }],
        skip,
        take,
      }),
      this.prisma.payrollPeriod.count({ where }),
    ]);
    // page віддаємо НОРМАЛІЗОВАНИЙ (похідний від skip/take), а не сире query-значення:
    // інакше при page=0/-5 клієнт отримує skip=0 але page=-5 → Pagination малює хибний стан.
    return { items: periods.map(p => this.toDto(p)), total, page: skip / take + 1, limit: take };
  }

  /** Один період з ПОВНОЮ розшифровкою нарахувань по нарядах (findAll її не вантажить — важко). */
  async findOne(orgId: string, id: string): Promise<PayrollPeriodResponseDto> {
    const period = await this.prisma.payrollPeriod.findFirst({
      where: { id, orgId, deletedAt: null },
      include: {
        lines: {
          include: {
            employee: { select: { firstName: true, lastName: true } },
            // Порядок нарядів визначає, кому з рівних залишків дістанеться копійка (BR-PAYR-016):
            // без другого ключа наряди з однаковою сумою йдуть у фізичному порядку рядків
            // таблиці, і копійка «стрибає» між ними від читання до читання.
            workOrders: {
              orderBy: [{ baseAmount: 'desc' }, { workOrderNumber: 'asc' }, { id: 'asc' }],
            },
          },
        },
      },
    });
    if (!period)
      throw new NotFoundException(translateError('err.payroll.periodNotFound', getLocale()));
    return this.toDto(period);
  }

  async create(
    orgId: string,
    dto: CreatePayrollPeriodDto,
    userId?: string,
  ): Promise<PayrollPeriodResponseDto> {
    // Валідація діапазону (кидає BadRequest якщо from > to).
    normalizeDateRange(dto.periodStart, dto.periodEnd);
    if (dto.branchId) {
      const branch = await this.prisma.garageBranch.findFirst({
        where: { id: dto.branchId, orgId, deletedAt: null },
        select: { id: true },
      });
      if (!branch) throw new NotFoundException(translateError('err.branch.notFound', getLocale()));
    }
    const period = await this.prisma.payrollPeriod.create({
      data: {
        orgId,
        branchId: dto.branchId ?? null,
        periodStart: new Date(`${dto.periodStart}T00:00:00Z`),
        periodEnd: new Date(`${dto.periodEnd}T00:00:00Z`),
        note: dto.note ?? null,
        status: 'DRAFT',
      },
      include: { lines: true },
    });
    if (userId) {
      this.audit
        .record(orgId, 'PayrollPeriod', period.id, 'CREATE', userId, undefined, {
          periodStart: dto.periodStart,
          periodEnd: dto.periodEnd,
        })
        .catch(() => undefined);
    }
    return this.toDto(period);
  }

  /** DRAFT → COMPUTED: рахує та ФІКСУЄ нарахування у PayrollLine[] (snapshot). Atomic claim. */
  async compute(orgId: string, id: string, userId?: string): Promise<PayrollPeriodResponseDto> {
    const period = await this.prisma.payrollPeriod.findFirst({
      where: { id, orgId, deletedAt: null },
      select: { id: true, status: true, periodStart: true, periodEnd: true, branchId: true },
    });
    if (!period)
      throw new NotFoundException(translateError('err.payroll.periodNotFound', getLocale()));
    if (period.status !== 'DRAFT')
      throw new BadRequestException(translateError('err.payroll.onlyDraftCalculable', getLocale()));

    const fromStr = period.periodStart.toISOString().slice(0, 10);
    const toStr = period.periodEnd.toISOString().slice(0, 10);
    const { fromDate, toDate } = normalizeDateRange(fromStr, toStr);
    await this.assertBranch(orgId, period.branchId);
    const scope: AccrualScope = {
      fromDate,
      toDate,
      from: fromStr,
      to: toStr,
      branchId: period.branchId ?? undefined,
      periodId: id,
    };
    let lines: AccrualLine[] = [];

    await this.prisma.$transaction(
      async tx => {
        // BR-PAYR-015: розрахунки однієї організації йдуть по черзі. Без цього два одночасні
        // розрахунки перетинних відомостей обидва не побачили б знімок одне одного й нарахували
        // б ті самі наряди двічі. Блокування транзакційне — знімається разом із commit/rollback.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`payroll:${orgId}`}))`;
        // Атомарний claim: лише DRAFT → COMPUTED (переможець гонки — count===1).
        const claim = await tx.payrollPeriod.updateMany({
          // deletedAt: null — період, видалений між читанням і claim-ом, не розраховується.
          where: { id, orgId, deletedAt: null, status: 'DRAFT' },
          data: { status: 'COMPUTED', computedAt: new Date(), computedBy: userId ?? null },
        });
        if (claim.count === 0)
          throw new BadRequestException(
            translateError('err.payroll.calculateConcurrentChange', getLocale()),
          );
        // Фіксуємо рядки (перестворюємо на випадок повторного DRAFT після скидання — тут DRAFT гарантований).
        // Спершу видаляємо дочірню розшифровку (FK RESTRICT), потім самі рядки.
        const oldLines = await tx.payrollLine.findMany({
          where: { orgId, periodId: id },
          select: { id: true },
        });
        if (oldLines.length > 0) {
          await tx.payrollLineWorkOrder.deleteMany({
            where: { orgId, payrollLineId: { in: oldLines.map(l => l.id) } },
          });
        }
        await tx.payrollLine.deleteMany({ where: { orgId, periodId: id } });
        // Агрегати — у ТІЙ САМІЙ транзакції, після блокування: бачать знімки вже розрахованих
        // відомостей і не бачать власного (старі рядки щойно видалено, periodId виключено).
        lines = await this.aggregate(tx, orgId, scope);
        // Розбивка виробітку по нарядах (snapshot розшифровки нарахувань).
        const woByEmployee = await this.aggregateWorkOrders(tx, orgId, scope);
        if (lines.length > 0) {
          // createMany не повертає id — створюємо рядки по одному, щоб отримати lineId для розшифровки.
          for (const l of lines) {
            const created = await tx.payrollLine.create({
              data: {
                orgId,
                periodId: id,
                employeeId: l.employeeId,
                rateSchemeType: l.rateSchemeType,
                baseAmount: l.baseAmount,
                normoHours: l.normoHours,
                linesCount: l.linesCount,
                accruedAmount: l.accruedAmount,
                // BR-PAYR-016: знімок умов — зміна ставки працівника потім розшифровку не міняє.
                ...(l.rateParams ? { rateParams: l.rateParams } : {}),
                // BR-PAYR-006/017: оклад і дні, за які його нараховано, — наступна перетинна
                // відомість віднімає саме ці дні, розшифровка показує саме цю суму.
                ...(l.salaryRanges
                  ? { fixedAmount: l.fixedPart ?? 0, salaryRanges: l.salaryRanges }
                  : {}),
              },
              select: { id: true },
            });
            const wos = woByEmployee.get(l.employeeId) ?? [];
            if (wos.length > 0) {
              await tx.payrollLineWorkOrder.createMany({
                data: wos.map(w => ({
                  orgId,
                  payrollLineId: created.id,
                  workOrderId: w.workOrderId,
                  workOrderNumber: w.workOrderNumber,
                  vehicleName: formatVehicleName(w.make, w.model, w.licensePlate),
                  worksCount: Number(w.worksCount),
                  normoHours: Number(w.normoHours),
                  baseAmount: money(w.baseAmount), // ::float у SQL → вже number
                })),
              });
            }
          }
        }
      },
      { timeout: COMPUTE_TX_TIMEOUT_MS },
    );

    if (userId) {
      this.audit
        .record(orgId, 'PayrollPeriod', id, 'UPDATE', userId, undefined, {
          computed: true,
          linesCount: lines.length,
        })
        .catch(() => undefined);
    }
    return this.findOne(orgId, id);
  }

  /**
   * COMPUTED → PAID: фіксує виплату (paidAmount = accruedAmount по всіх рядках).
   * Якщо передано cashRegisterId — проводить видачу готівки з каси (cash-out reason=PAYROLL) на кожного
   * співробітника у ту саму транзакцію. Без cashRegisterId — лише фіксація факту (без руху каси).
   */
  async pay(
    orgId: string,
    id: string,
    userId?: string,
    cashRegisterId?: string,
  ): Promise<PayrollPeriodResponseDto> {
    const period = await this.prisma.payrollPeriod.findFirst({
      where: { id, orgId, deletedAt: null },
      select: { id: true, status: true },
    });
    if (!period)
      throw new NotFoundException(translateError('err.payroll.periodNotFound', getLocale()));
    if (period.status !== 'COMPUTED')
      throw new BadRequestException(
        translateError('err.payroll.onlyCalculatedPayable', getLocale()),
      );

    // Рядки нарахувань (для cash-out по кожному співробітнику). take: 1 рядок = 1 співробітник періоду
    // (обмежено штатом org), але явний cap як захист від OOM (§3.2).
    const lines = await this.prisma.payrollLine.findMany({
      where: { orgId, periodId: id },
      select: { employeeId: true, accruedAmount: true },
      take: 1000,
    });

    await this.prisma.$transaction(
      async tx => {
        const claim = await tx.payrollPeriod.updateMany({
          // deletedAt: null — видалений між читанням і claim-ом період не виплачується (BR-PAYR-012).
          where: { id, orgId, deletedAt: null, status: 'COMPUTED' },
          data: { status: 'PAID', paidAt: new Date(), paidBy: userId ?? null },
        });
        if (claim.count === 0)
          throw new BadRequestException(
            translateError('err.payroll.payConcurrentChange', getLocale()),
          );
        // paidAmount ← accruedAmount (повна виплата нарахованого).
        await tx.$executeRaw`
        UPDATE payroll_lines SET "paidAmount" = "accruedAmount", "updatedAt" = now()
        WHERE "orgId" = ${orgId}::uuid AND "periodId" = ${id}::uuid
      `;
        // Видача готівки з каси (опційно) — по одній cash-out операції на співробітника.
        if (cashRegisterId) {
          for (const l of lines) {
            const amount = Number(l.accruedAmount);
            if (amount <= 0) continue;
            await this.cash.createOperation(
              orgId,
              {
                cashRegisterId,
                direction: 'OUT',
                amount,
                reason: 'PAYROLL',
                employeeId: l.employeeId,
                documentType: 'PayrollPeriod',
                documentId: id,
                createdBy: userId ?? null,
              },
              tx,
            );
          }
        }
      },
      { timeout: TRANSACTION_TIMEOUT_MS },
    );

    if (userId) {
      this.audit
        .record(orgId, 'PayrollPeriod', id, 'UPDATE', userId, undefined, { paid: true })
        .catch(() => undefined);
    }
    return this.findOne(orgId, id);
  }

  /** Стан для видалення періоду: сам період і рознесений як його зарплата рядок виписки. */
  private removalState(orgId: string, id: string) {
    return Promise.all([
      this.prisma.payrollPeriod.findFirst({
        where: { id, orgId, deletedAt: null },
        select: { status: true },
      }),
      this.prisma.bankTransaction.findFirst({
        where: { orgId, payrollPeriodId: id, status: 'MATCHED', deletedAt: null },
        select: { id: true },
      }),
    ]);
  }

  private assertRemovable([period, reconciledLine]: [
    { status: string } | null,
    { id: string } | null,
  ]) {
    if (!period)
      throw new NotFoundException(translateError('err.payroll.periodNotFound', getLocale()));
    // Виплачений період — фінансовий факт, не видаляємо. DRAFT/COMPUTED/CANCELLED можна відкинути
    // (COMPUTED — це ще не проведена виплата, користувач може перерахувати після виправлення даних).
    if (period.status === 'PAID')
      throw new BadRequestException(translateError('err.payroll.paidNotDeletable', getLocale()));
    // Рядок виписки, рознесений як зарплата цього періоду (BR-BANK-032), посилався б на видалений
    // період (рішення власника №9, 2026-10-26): спершу скасувати рознесення.
    if (reconciledLine)
      throw new BadRequestException(translateError('err.payroll.hasReconciledLines', getLocale()));
  }

  /** Soft-delete періоду (не PAID і без рознесених на нього рядків виписки — BR-PAYR-012). */
  async remove(orgId: string, id: string, userId?: string): Promise<void> {
    this.assertRemovable(await this.removalState(orgId, id));
    // Умови «не PAID» і «без рознесених рядків» — у самому записі: виплата чи рознесення, що
    // пройшли між читанням і видаленням, інакше лишились би на видаленому періоді (гонка
    // «виплата / рознесення ‖ видалення»).
    const deleted = await this.prisma.payrollPeriod.updateMany({
      where: {
        id,
        orgId,
        deletedAt: null,
        status: { not: 'PAID' },
        bankTransactions: { none: { status: 'MATCHED', deletedAt: null } },
      },
      data: { deletedAt: new Date() },
    });
    if (deleted.count === 0) {
      // Запис не пройшов умов — перечитати й назвати точну причину.
      this.assertRemovable(await this.removalState(orgId, id));
      throw new BadRequestException(translateError('err.payroll.paidNotDeletable', getLocale()));
    }
    if (userId) {
      this.audit
        .record(orgId, 'PayrollPeriod', id, 'DELETE', userId, undefined, undefined)
        .catch(() => undefined);
    }
  }

  private toDto(period: {
    id: string;
    orgId: string;
    branchId: string | null;
    periodStart: Date;
    periodEnd: Date;
    status: string;
    note: string | null;
    computedAt: Date | null;
    paidAt: Date | null;
    createdAt: Date;
    updatedAt: Date;
    lines?: {
      employeeId: string;
      rateSchemeType: string;
      baseAmount: Prisma.Decimal;
      normoHours: number;
      linesCount: number;
      accruedAmount: Prisma.Decimal;
      paidAmount: Prisma.Decimal;
      rateParams?: Prisma.JsonValue;
      fixedAmount?: Prisma.Decimal | null;
      salaryRanges?: Prisma.JsonValue;
      employee?: { firstName: string; lastName: string };
      workOrders?: {
        workOrderId: string;
        workOrderNumber: string;
        vehicleName: string | null;
        worksCount: number;
        normoHours: number;
        baseAmount: Prisma.Decimal;
      }[];
    }[];
  }): PayrollPeriodResponseDto {
    const periodStart = period.periodStart.toISOString().slice(0, 10);
    const periodEnd = period.periodEnd.toISOString().slice(0, 10);
    const lines: PayrollLineDto[] | undefined = period.lines?.map(l => {
      const baseAmount = Number(l.baseAmount);
      const accruedAmount = Number(l.accruedAmount);
      // BR-PAYR-016: умови — зі знімка; рядок без знімка (до 2026-10-29) — ставка з підсумку.
      const scheme = parseRateParams(l.rateSchemeType, l.rateParams);
      const derived = scheme
        ? null
        : deriveRateParams(l.rateSchemeType, {
            accruedAmount,
            baseAmount,
            normoHours: l.normoHours,
          });
      const isSalary = l.rateSchemeType === 'fixed_plus_bonus';
      // BR-PAYR-006/017: оклад і дні — зі знімка; рядок до 2026-12-04 — увесь період.
      const fixedAmount =
        l.fixedAmount !== null && l.fixedAmount !== undefined ? Number(l.fixedAmount) : null;
      const salaryRanges = isSalary
        ? (parseSalaryRanges(l.salaryRanges) ?? [{ from: periodStart, to: periodEnd }])
        : null;
      const allocation = allocateAccruedByWorkOrder({
        rateSchemeType: l.rateSchemeType,
        accruedAmount,
        scheme,
        fixedAmount,
        periodStart,
        periodEnd,
        workOrders: (l.workOrders ?? []).map(w => ({
          baseAmount: Number(w.baseAmount),
          normoHours: w.normoHours,
        })),
      });
      const workOrders: PayrollLineWorkOrderDto[] | undefined = l.workOrders?.map((w, i) => ({
        workOrderId: w.workOrderId,
        workOrderNumber: w.workOrderNumber,
        vehicleName: w.vehicleName,
        worksCount: w.worksCount,
        normoHours: w.normoHours,
        baseAmount: Number(w.baseAmount),
        accruedAmount: allocation.amounts?.[i] ?? null,
      }));
      return {
        employeeId: l.employeeId,
        employeeName: l.employee ? formatPersonName(l.employee.lastName, l.employee.firstName) : '',
        rateSchemeType: l.rateSchemeType,
        baseAmount,
        normoHours: l.normoHours,
        linesCount: l.linesCount,
        accruedAmount,
        paidAmount: Number(l.paidAmount),
        rateParams: scheme?.params ?? derived,
        rateDerived: derived !== null,
        ...(allocation.fixedPart !== null ? { fixedPart: allocation.fixedPart } : {}),
        ...(salaryRanges ? { salaryDays: daysInRanges(salaryRanges) } : {}),
        ...(workOrders ? { workOrders } : {}),
      };
    });
    const totalAccrued = sumMoney((period.lines ?? []).map(l => moneyFromDecimal(l.accruedAmount)));
    const totalPaid = sumMoney((period.lines ?? []).map(l => moneyFromDecimal(l.paidAmount)));
    const iso = (d: Date | null) => (d instanceof Date ? d.toISOString() : (d ?? null));
    return {
      id: period.id,
      orgId: period.orgId,
      branchId: period.branchId,
      periodStart,
      periodEnd,
      status: period.status,
      note: period.note,
      totalAccrued,
      totalPaid,
      lines,
      computedAt: iso(period.computedAt),
      paidAt: iso(period.paidAt),
      createdAt: period.createdAt.toISOString(),
      updatedAt: period.updatedAt.toISOString(),
    };
  }
}
