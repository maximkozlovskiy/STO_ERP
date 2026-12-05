import { Injectable, Logger } from '@nestjs/common';
import type { Prisma, SettlementTransactionType, WorkOrderStatus } from '@prisma/client';
import { WO_EDITABLE_STATUSES } from '@sto/shared';
import { PrismaService } from '../../prisma/prisma.service';
import { money, moneyFromDecimal } from '../../common/utils/money';
import { CacheService } from '../../redis/cache.service';
import { normalizeKyivDateRange, kyivYmd } from '../../common/utils/kyiv-date';
import type { DashboardSummaryDto, UnpaidByCurrencyDto } from './dashboard.dto';
import { dashboardCacheKey } from './dashboard-cache-key';

// Знімок спільний для org і живе 25 с; запис через API скидає його одразу
// (DashboardInvalidationInterceptor, BR-DASH-004), фонові зміни (черги) — лише по TTL.
const DASHBOARD_TTL = 25;

/**
 * BR-PAY-030: «Виручка сьогодні» — чиста, у базовій валюті: оплати й аванси клієнтів мінус
 * повернення клієнтам і сторно оплат; сторно повернення повертає суму назад. Знак — внесок у виручку.
 */
const REVENUE_SIGN: Partial<Record<SettlementTransactionType, 1 | -1>> = {
  PAYMENT: 1,
  PREPAYMENT: 1,
  REFUND_OUT: -1,
  REFUND_OUT_CANCEL: 1,
  PAYMENT_CANCEL: -1,
  PREPAYMENT_CANCEL: -1,
};
const REVENUE_TYPES = Object.keys(REVENUE_SIGN) as SettlementTransactionType[];

// Each sub-query has 8s hard ceiling — на повільному Postgres або при connection
// pool starvation один запит не повинен блокувати SSE tick. Timeout повертає null,
// поле у відповіді теж null (не 0); основний контракт getSummary() ніколи не кидає exception.
const SUBQUERY_TIMEOUT_MS = 8_000;

/** BR-DASH-001: «Очікують» — редаговані статуси наряду (одне джерело з FSM). */
const WAITING_WO_STATUSES = WO_EDITABLE_STATUSES as readonly WorkOrderStatus[];

/**
 * BR-DASH-003: суми неоплачених бачать ролі, що читають рахунки — дзеркало `@Roles` на
 * `GET /invoices` (і web `DASHBOARD_READ_ROLES.invoices`).
 */
const INVOICE_READ_ROLES: ReadonlySet<string> = new Set([
  'OWNER',
  'ADMIN',
  'ACCOUNTANT',
  'RECEPTIONIST',
]);

/**
 * Виставлені рахунки «до сплати» — і для кількості, і для сум за валютами (BR-DASH-002). Чернетки
 * (`DRAFT`) рахуються окремо — `draftInvoices` / `draftByCurrency` (рішення власника 2026-12-05).
 */
const PENDING_INVOICE_STATUSES = ['SENT', 'PARTIALLY_PAID', 'OVERDUE'] as const;

@Injectable()
export class DashboardService {
  private readonly logger = new Logger(DashboardService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly cache: CacheService,
  ) {}

  /**
   * Promise.race з timeout — обгортка для sub-queries у getSummary.
   * При timeout resolve(null) замість reject — щоб одне повільне поле не валило
   * увесь дашборд. setTimeout.unref() щоб не тримати event loop alive.
   */
  private withTimeout<T>(p: Promise<T>, ms: number): Promise<T | null> {
    return Promise.race([
      p,
      new Promise<null>(resolve => {
        const id = setTimeout(() => resolve(null), ms);
        if (typeof id === 'object' && id !== null && 'unref' in id) {
          (id as { unref: () => void }).unref();
        }
      }),
    ]);
  }

  /**
   * Знімок дашборду організації. Кеш спільний для org (25 с), а суми неоплачених для ролі без
   * читання рахунків прибираються вже з готового знімка (BR-DASH-003).
   */
  async getSummary(orgId: string, role: string): Promise<DashboardSummaryDto> {
    const cacheKey = dashboardCacheKey(orgId);
    const cached = await this.cache.get<DashboardSummaryDto>(cacheKey);
    const summary = cached ?? (await this.compute(orgId, cacheKey));
    return INVOICE_READ_ROLES.has(role)
      ? summary
      : { ...summary, unpaidByCurrency: null, draftByCurrency: null };
  }

  private async compute(orgId: string, cacheKey: string): Promise<DashboardSummaryDto> {
    const now = new Date();
    // «Сьогодні» = Kyiv-доба (не server-local). На UTC-контейнері `new Date(y,m,d)` дало б
    // UTC-північ → виручка зсунута на TZ-offset і не збігалася б зі звітами (усі на Kyiv).
    const todayKyiv = kyivYmd(now);
    const today = normalizeKyivDateRange(todayKyiv, todayKyiv);
    // До сплати лишається щось: рахунок, повністю віддзеркалений з оплаченого наряду
    // (paidAmount = amount), боргу не має (TECH-DEBT §10 п. 18).
    const unpaidLeft = { lt: this.prisma.invoice.fields.amount };
    const pendingInvoice: Prisma.InvoiceWhereInput = {
      orgId,
      deletedAt: null,
      // PARTIALLY_PAID — теж «до сплати»: залишок рахунку ще не погашено (Bug #854).
      status: { in: [...PENDING_INVOICE_STATUSES] },
      paidAmount: unpaidLeft,
    };
    const draftInvoice: Prisma.InvoiceWhereInput = {
      orgId,
      deletedAt: null,
      status: 'DRAFT',
      paidAmount: unpaidLeft,
    };

    // Кожен sub-query обгорнутий у withTimeout: 8s ceiling — slow Postgres або
    // connection-pool starvation не повинен зривати SSE tick. Timeout → null,
    // поле стане null. Promise.allSettled поверх — додатковий захист від exceptions.
    const [
      activeWoCount,
      waitingWoCount,
      completedTodayCount,
      todayRevenueData,
      pendingInvoiceCount,
      unpaidData,
      draftInvoiceCount,
      draftData,
      lowStockCount,
    ] = await Promise.allSettled([
      this.withTimeout(
        this.prisma.workOrder.count({
          where: { orgId, deletedAt: null, status: { in: ['IN_PROGRESS', 'ON_HOLD'] } },
        }),
        SUBQUERY_TIMEOUT_MS,
      ),

      // BR-DASH-001: «Очікують» — сервер, а не перші 200 записів списку.
      this.withTimeout(
        this.prisma.workOrder.count({
          where: { orgId, deletedAt: null, status: { in: [...WAITING_WO_STATUSES] } },
        }),
        SUBQUERY_TIMEOUT_MS,
      ),

      // BR-DASH-001: «завершено сьогодні» — completedAt у київській добі, скасовані не рахуються.
      this.withTimeout(
        this.prisma.workOrder.count({
          where: {
            orgId,
            deletedAt: null,
            status: { not: 'CANCELLED' },
            completedAt: { gte: today.fromDate, lte: today.toDate },
          },
        }),
        SUBQUERY_TIMEOUT_MS,
      ),

      // BR-PAY-030: проводки виручки за київську добу (журнал лише дописується — без deletedAt),
      // сума в базовій валюті за типом; знак — REVENUE_SIGN.
      this.withTimeout(
        this.prisma.settlementTransaction.groupBy({
          by: ['type'],
          where: {
            orgId,
            type: { in: REVENUE_TYPES },
            createdAt: { gte: today.fromDate, lte: today.toDate },
          },
          _sum: { amountBase: true },
        }),
        SUBQUERY_TIMEOUT_MS,
      ),

      this.withTimeout(this.prisma.invoice.count({ where: pendingInvoice }), SUBQUERY_TIMEOUT_MS),

      this.withTimeout(this.unpaidByCurrency(orgId, pendingInvoice), SUBQUERY_TIMEOUT_MS),

      // BR-DASH-002: чернетки — окремо від виставлених (рішення власника 2026-12-05).
      this.withTimeout(this.prisma.invoice.count({ where: draftInvoice }), SUBQUERY_TIMEOUT_MS),

      this.withTimeout(this.unpaidByCurrency(orgId, draftInvoice), SUBQUERY_TIMEOUT_MS),

      // Низькі залишки: StockItem де `quantity <= minStock` (per-warehouse minStock).
      // Raw COUNT via $queryRaw: Prisma does not support cross-field comparison in where
      // (quantity <= minStock), so we use SQL directly. Aligned with /stock-items/low endpoint.
      // Schema has no @map → Postgres columns are camelCase → double-quotes required.
      this.withTimeout(
        this.prisma.$queryRaw<Array<{ count: bigint }>>`
          SELECT COUNT(*)::bigint AS count
          FROM stock_items si
          JOIN goods g ON g.id = si."goodId"
          JOIN warehouses w ON w.id = si."warehouseId"
          WHERE si."orgId" = ${orgId}::uuid
            AND si."deletedAt" IS NULL
            AND g."deletedAt" IS NULL
            AND w."deletedAt" IS NULL
            AND si."minStock" IS NOT NULL
            AND si.quantity <= si."minStock"
        `,
        SUBQUERY_TIMEOUT_MS,
      ),
    ]);

    const activeWo = this.settled('activeWo', activeWoCount);
    const waitingWo = this.settled('waitingWo', waitingWoCount);
    const completedTodayWo = this.settled('completedTodayWo', completedTodayCount);
    const revenueGroups = this.settled('todayRevenue', todayRevenueData);
    const pendingInvoices = this.settled('pendingInvoices', pendingInvoiceCount);
    const unpaidByCurrency = this.settled('unpaidByCurrency', unpaidData);
    const draftInvoices = this.settled('draftInvoices', draftInvoiceCount);
    const draftByCurrency = this.settled('draftByCurrency', draftData);
    const lowStockRows = this.settled('lowStock', lowStockCount);

    // `amountBase` — Prisma.Decimal; порожня група (проводок не було) — 0, а не відмова підзапиту.
    const todayRevenue =
      revenueGroups === null
        ? null
        : money(
            revenueGroups.reduce(
              (sum, g) =>
                sum + (REVENUE_SIGN[g.type] ?? 0) * moneyFromDecimal(g._sum.amountBase ?? null),
              0,
            ),
          );

    // `$queryRaw` returns Array<{ count: bigint }>; extract the single row.
    // `Number(bigint)` is safe — low-stock counts are far below 2^53.
    const lowStock =
      lowStockRows === null ? null : lowStockRows.length > 0 ? Number(lowStockRows[0].count) : 0;

    const result: DashboardSummaryDto = {
      activeWo,
      waitingWo,
      completedTodayWo,
      todayRevenue,
      pendingInvoices,
      draftInvoices,
      unpaidByCurrency,
      draftByCurrency,
      lowStockCount: lowStock,
      timestamp: now.toISOString(),
    };
    // Деградований знімок (хоч одне поле null) не кешуємо: інакше «—» трималось би весь TTL, хоча
    // наступне опитування могло б уже дати число.
    const degraded = Object.values(result).some(v => v === null);
    if (!degraded) await this.cache.set(cacheKey, result, DASHBOARD_TTL);
    return result;
  }

  /** Значення підзапиту або `null` (впав чи не встиг) — з попередженням у журналі. */
  private settled<T>(name: string, r: PromiseSettledResult<T | null>): T | null {
    if (r.status === 'rejected') {
      this.logger.warn(`${name} failed: ${r.reason}`);
      return null;
    }
    if (r.value === null) this.logger.warn(`${name} timeout (${SUBQUERY_TIMEOUT_MS}ms)`);
    return r.value;
  }

  /**
   * BR-DASH-002: залишок до сплати за кожною валютою окремо — суми різних валют не додаються.
   * Базова валюта (`OrganisationSettings.currency`) першою, далі за кодом.
   */
  private async unpaidByCurrency(
    orgId: string,
    where: Prisma.InvoiceWhereInput,
  ): Promise<UnpaidByCurrencyDto[]> {
    const [groups, settings] = await Promise.all([
      this.prisma.invoice.groupBy({
        by: ['currencyId'],
        where,
        _sum: { amount: true, paidAmount: true },
        _count: { _all: true },
      }),
      this.prisma.organisationSettings.findFirst({ where: { orgId }, select: { currency: true } }),
    ]);
    if (groups.length === 0) return [];
    // Видалена валюта теж підписує свої рахунки — без фільтра deletedAt (набір id — з рахунків).
    const currencies = await this.prisma.currency.findMany({
      where: { orgId, id: { in: groups.map(g => g.currencyId) } },
      select: { id: true, code: true },
      take: groups.length,
    });
    const codeById = new Map(currencies.map(c => [c.id, c.code]));
    const base = settings?.currency ?? null;
    return groups
      .map(g => ({
        currencyCode: codeById.get(g.currencyId) ?? '—',
        amount: money(moneyFromDecimal(g._sum.amount) - moneyFromDecimal(g._sum.paidAmount)),
        count: g._count._all,
      }))
      .sort(
        (a, b) =>
          Number(b.currencyCode === base) - Number(a.currencyCode === base) ||
          a.currencyCode.localeCompare(b.currencyCode),
      );
  }
}
