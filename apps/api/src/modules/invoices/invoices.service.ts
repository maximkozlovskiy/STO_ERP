import { Injectable, Logger, NotFoundException, BadRequestException } from '@nestjs/common';
import { InvoiceStatus, Prisma, type WorkOrderStatus } from '@prisma/client';
import {
  formatPersonName,
  TRANSACTION_TIMEOUT_MS,
  translateError,
  WO_INVOICE_CREATABLE_STATUSES,
  WORK_UNIT_SHORT_NAME,
  type InvoiceFromWorkOrderValues,
} from '@sto/shared';

import { getLocale } from '../../common/tenant/tenant-context';
import { LINKED_PAYMENT_SELECT, toLinkedPaymentRows } from '../payments/payment-cash-desk';
import { kyivToday, addDaysKyiv, dateOnlyRangeFilter } from '../../common/utils/kyiv-date';
import { safeCoeff } from '../../common/utils/math';
import { assertMoneyFits, money, moneyFromDecimal } from '../../common/utils/money';
import { sumLineTotals, calcLineVat } from '../../common/utils/vat';
import {
  buildInvoiceLinesFromWorkOrder,
  buildWorkOrderShareLine,
  WorkOrderTotalsMismatchError,
  workOrderVatRateLabel,
  type InvoiceLineDraft,
} from './work-order-invoice-lines';
import type { VatMode } from '@prisma/client';
import { calculatePagination, buildSortOrderBy } from '../../common/utils/pagination';
import { searchContains } from '../../common/utils/like-pattern';
import { assertFsmTransition } from '../../common/utils/fsm';
import { assertCounterpartyRole } from '../../common/utils/counterparty-role';
import { throwIfSerializationConflict } from '../../common/utils/prisma-errors';
import { uniqueDefinedIds, initCountsMap } from '../../common/utils/linked-counts';
import { PrismaService } from '../../prisma/prisma.service';
import { DocumentNumberService } from '../document-number/document-number.service';
import { PdfService } from '../pdf/pdf.service';
import { OrgPrintInfoService } from '../pdf/org-print-info.service';
import { SettlementsService } from '../settlements/settlements.service';
import { SettingsService } from '../settings/settings.service';
import { AuditService } from '../audit/audit.service';
import { ExchangeRatesService } from '../exchange-rates/exchange-rates.service';
import { INVOICEABLE_STATUSES } from '../work-orders/work-orders.fsm';
import { syncWorkOrderInvoicePaid } from './work-order-invoice-mirror';
import {
  assertIssueWithinWorkOrderTotal,
  assertThirdPartyAmount,
  customerUnpaidShare,
} from './work-order-invoice-limits';
import { returnDebtToCustomerInTx, transferDebtToPayerInTx } from './third-party-invoice-debt';
import {
  isIssuedInvoiceStatus,
  workOrderPayerSharesInTx,
} from '../work-orders/work-order-payer-shares';
import { lockWorkOrdersForUpdate } from '../work-orders/work-order-stock-requirements';
import { hasNetFx, netFxBalanceEffect } from '../settlements/fx-net';
import { recordDocumentEvent } from '../automation/record-document-event';
import {
  CreateInvoiceDto,
  UpdateInvoiceDto,
  CreateInvoiceLineDto,
  UpdateInvoiceLineDto,
  InvoiceLineResponseDto,
  InvoiceResponseDto,
  InvoiceByWorkOrderResponseDto,
  PaginatedInvoicesDto,
  WorkOrderInvoicesResponseDto,
} from './invoices.dto';

type InvStatus = InvoiceStatus;

export const INV_TRANSITIONS: Record<InvStatus, InvStatus[]> = {
  DRAFT: [InvoiceStatus.SENT, InvoiceStatus.CANCELLED],
  SENT: [InvoiceStatus.PAID, InvoiceStatus.CANCELLED],
  // PARTIALLY_PAID виставляється автоматично частковим платежем; вручну можна дозакрити
  // (PAID) або скасувати. Перехід у PARTIALLY_PAID роблять лише платежі, не FSM-endpoint.
  PARTIALLY_PAID: [InvoiceStatus.PAID, InvoiceStatus.CANCELLED],
  PAID: [],
  OVERDUE: [InvoiceStatus.PAID, InvoiceStatus.CANCELLED],
  CANCELLED: [],
};

// sto-optimize (cycle 3/3): sort-field whitelist hoisted from findAll body — static string-map,
// re-allocated on every list request under polling. Sibling to SP_SORT_FIELDS/WO_SORT/PO_SORT/SD_SORT.
/**
 * Рядок рахунку з товаром і його одиницею (Bug #868). `InvoiceLine.unitOfMeasureId` — це
 * `UnitOfMeasure.id`, як у рядку наряду: назву одиниці дає зв'язок рядка, коефіцієнт — пара
 * (товар, одиниця) у `GoodUoM` (`lineUoMs`). Без одиниці рядка — базова одиниця товару.
 */
const INVOICE_LINE_INCLUDE = {
  good: {
    select: {
      unit: true,
      unitOfMeasure: { select: { shortName: true, coefficient: true } },
    },
  },
  unitOfMeasure: { select: { shortName: true } },
} as const satisfies Prisma.InvoiceLineInclude;

type LineUoM = { coefficient: number; unitOfMeasure: { shortName: string } };

/**
 * Порядок рядків рахунку (картка, дублювання, друк). Ручні рядки мають `sortOrder` 0, тож без
 * вторинного ключа порядок однакових визначав Postgres — і рядок, змінений на місці (`updateLine`,
 * BR-INV-024), після збереження перескакував у кінець таблиці й друкованого рахунку.
 */
export const INVOICE_LINE_ORDER: Prisma.InvoiceLineOrderByWithRelationInput[] = [
  { sortOrder: 'asc' },
  { createdAt: 'asc' },
  { id: 'asc' },
];

// Поля відповіді щойно створеного рахунку (створення й дублювання — одна форма DTO).
const INVOICE_CREATED_INCLUDE = {
  counterparty: { select: { firstName: true, lastName: true, companyName: true } },
  workOrder: { select: { number: true } },
  currency: { select: { code: true } },
} as const;

const INV_SORT_FIELDS: Record<string, string> = {
  documentDate: 'documentDate',
  createdAt: 'createdAt',
  dueDate: 'dueDate',
  amount: 'amount',
};

/**
 * ПДВ рядка, введеного вручну (addLine / updateLine). Ціна рядка трактується за режимом
 * організації: «ПДВ у ціні» → ПДВ виділяється з суми, інакше — нараховується зверху. Раніше
 * ручний рядок завжди рахувався «зверху», і в організації «ПДВ у ціні» рахунок із наряду після
 * правки одного рядка дорожчав на ставку ПДВ.
 * Режим NONE з явною ставкою в запиті лишається «зверху» — ставку ввів користувач свідомо.
 */
function manualLineVat(
  lineSum: number,
  vatRate: number,
  vatMode: VatMode,
): { priceWithoutVat: number; vatAmount: number; priceWithVat: number } {
  if (vatMode === 'INCLUSIVE') {
    const v = calcLineVat(lineSum, 1, vatRate, 'INCLUSIVE');
    return {
      priceWithVat: v.priceWithVat,
      vatAmount: v.vatAmount,
      priceWithoutVat: money(v.priceWithVat - v.vatAmount),
    };
  }
  const priceWithoutVat = money(lineSum);
  const vatAmount = money(priceWithoutVat * (vatRate / 100));
  return { priceWithoutVat, vatAmount, priceWithVat: money(priceWithoutVat + vatAmount) };
}

@Injectable()
export class InvoicesService {
  private readonly logger = new Logger(InvoicesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly docNumbers: DocumentNumberService,
    private readonly pdf: PdfService,
    private readonly settlements: SettlementsService,
    private readonly settingsService: SettingsService,
    private readonly audit: AuditService,
    private readonly exchangeRates: ExchangeRatesService,
    // Реквізити, банківський рахунок і логотип організації для шапки друкованого рахунку.
    private readonly orgPrintInfo: OrgPrintInfoService,
  ) {}

  async findAll(
    orgId: string,
    page = 1,
    limit = 20,
    status?: string,
    q?: string,
    showDeleted = false,
    dateFrom?: string,
    dateTo?: string,
    sortBy?: string,
    sortDir?: 'asc' | 'desc',
    filters: { counterpartyId?: string; statuses?: InvStatus[] } = {},
  ): Promise<PaginatedInvoicesDto> {
    const where: Prisma.InvoiceWhereInput = {
      orgId,
      deletedAt: showDeleted ? undefined : null,
    };
    if (status) where.status = status as InvStatus;
    if (filters.statuses?.length) {
      // Разом зі `status` — перетин (обидва мають виконуватись).
      where.AND = [{ status: { in: filters.statuses } }];
    }
    if (filters.counterpartyId) where.counterpartyId = filters.counterpartyId;
    // `%` / `_` у тексті пошуку — буквальні символи, не шаблон (escapeLike).
    const search = searchContains(q);
    if (search) {
      where.OR = [
        { number: search },
        {
          counterparty: {
            OR: [{ firstName: search }, { lastName: search }, { companyName: search }],
          },
        },
      ];
    }
    // documentDate - date without time (@db.Date): bounds are calendar dates, no timezone shift.
    const documentDate = dateOnlyRangeFilter(dateFrom, dateTo);
    if (documentDate) where.documentDate = documentDate;

    const { skip, take } = calculatePagination({ page, limit });
    const orderBy = buildSortOrderBy(INV_SORT_FIELDS, sortBy, sortDir);
    const [items, total] = await Promise.all([
      this.prisma.invoice.findMany({
        where,
        skip,
        take,
        orderBy,
        include: {
          counterparty: { select: { firstName: true, lastName: true, companyName: true } },
          workOrder: { select: { number: true } },
          currency: { select: { code: true } },
        },
      }),
      this.prisma.invoice.count({ where }),
    ]);

    return { items: items.map(item => this.toDto(item)), total, page, limit: take };
  }

  /**
   * BR-WO-012: `withDeleted` знімає фільтр `deletedAt: null` (orgId лишається) — лише для
   * перегляду документа, позначеного на видалення. Прапорець передає ТІЛЬКИ маршрут `GET :id`;
   * усі внутрішні виклики йдуть без нього й бачать лише невидалені.
   */
  async findOne(
    orgId: string,
    id: string,
    opts: { withDeleted?: boolean } = {},
  ): Promise<InvoiceResponseDto> {
    const inv = await this.prisma.invoice.findFirst({
      where: { id, orgId, ...(opts.withDeleted === true ? {} : { deletedAt: null }) },
      include: {
        counterparty: { select: { firstName: true, lastName: true, companyName: true } },
        workOrder: { select: { number: true } },
        currency: { select: { code: true } },
        // good.unit + unitOfMeasure required: unitShortName/coefficient were always undefined
        // until includes were updated to match DTO fields.
        lines: {
          orderBy: INVOICE_LINE_ORDER,
          take: 500,
          include: INVOICE_LINE_INCLUDE,
        },
        // Сторнована оплата (BR-CASH-024) у «сплачено» не входить.
        payments: { where: { reversedAt: null }, select: { amount: true } },
      },
    });
    if (!inv) throw new NotFoundException(translateError('err.invoice.notFound', getLocale()));
    return this.toDto(inv, true, await this.lineUoMs(orgId, inv.lines));
  }

  /**
   * BR-INV-020 / BR-INV-029: рахунок з наряду. Без `opts.payerCounterpartyId` (чи з замовником) —
   * рахунок замовнику: на всю суму рядками наряду, а якщо вже виставлено рахунки іншим платникам — на
   * частку замовника (франшиза) одним підсумковим рядком. З іншим платником — рахунок іншому
   * платнику (страховій) на `opts.amount` (без суми — уся несплачена частка замовника), лише для
   * наряду в базовій валюті; межі суми — BR-INV-030 (I3).
   */
  async createFromWorkOrder(
    orgId: string,
    workOrderId: string,
    userId?: string,
    opts: InvoiceFromWorkOrderValues = {},
  ): Promise<InvoiceResponseDto> {
    // Pre-tx check WO existence + duplicate for fast 4xx feedback.
    // Race still possible — actual create wrapped in Serializable tx with re-check below.
    const wo = await this.prisma.workOrder.findFirst({
      // sto-optimize: narrow select — повний рядок наряду тут не потрібен.
      where: { id: workOrderId, orgId, deletedAt: null },
      // Мультивалюта (Фаза 3): валюта наряду → успадковується рахунком (amount у тій самій валюті).
      select: {
        id: true,
        number: true,
        status: true,
        counterpartyId: true,
        currencyId: true,
      },
    });
    if (!wo)
      throw new NotFoundException(translateError('err.invoice.workOrderNotFound', getLocale()));
    // BR-INV-020: ширше за INVOICEABLE_STATUSES (гейт «Оновити з наряду») — повністю сплачений
    // наряд стає «Оплачено» ще до рахунку, а рахунок для нього створити можна (акт, «Рахунок»).
    if (!WO_INVOICE_CREATABLE_STATUSES.includes(wo.status)) {
      throw new BadRequestException(
        translateError('err.invoice.onlyCompletedInvoiceable', getLocale()),
      );
    }
    const payerId = opts.payerCounterpartyId ?? wo.counterpartyId;
    const thirdParty = payerId !== wo.counterpartyId;
    if (thirdParty) await this.assertThirdPartyPayer(orgId, payerId, wo.currencyId);
    const activeExistsKey = thirdParty
      ? 'err.invoice.activeExistsForPayer'
      : 'err.invoice.activeExists';
    const existingPre = await this.prisma.invoice.findFirst({
      where: {
        workOrderId,
        orgId,
        counterpartyId: payerId,
        deletedAt: null,
        status: { not: InvoiceStatus.CANCELLED },
      },
      select: { id: true },
    });
    if (existingPre) throw new BadRequestException(translateError(activeExistsKey, getLocale()));

    // docNumbers.next() opens its own $tx (SELECT FOR UPDATE counter) — must run BEFORE
    // the outer Serializable tx to avoid nested-tx deadlock. Trade-off: if outer tx aborts
    // we burn one INVOICE number. Acceptable — invoice numbering tolerates gaps (CANCELLED
    // status reservation already creates similar gaps).
    const number = await this.docNumbers.next(orgId, 'INVOICE');

    // §13: термін оплати від дати документа за invoiceDueDays (обчислюємо ПОЗА Serializable
    // tx — settings-query не має триматись всередині короткої критичної секції).
    const documentDate = kyivToday();
    const dueDate = await this.resolveDueDate(orgId, undefined, documentDate);

    // Налаштування ПДВ читаємо ПОЗА Serializable tx (як і термін оплати). Режим рядків однаково
    // визначає сам наряд (work-order-invoice-lines.ts) — звідси береться лише ставка.
    const { settingsVat, taxRates } = await this.workOrderVatContext(orgId);

    // Serializable isolation + re-check `existing` within the tx prevents two concurrent
    // createFromWorkOrder calls from BOTH passing the pre-check and creating duplicate invoices.
    // On Serializable conflict, Prisma throws P2034 → map to BadRequestException.
    try {
      const inv = await this.prisma.$transaction(
        async tx => {
          // Рядок наряду — ПЕРШИЙ запис (блокування): той самий порядок «наряд → рахунок», що в
          // оплаті (BR-PAY-005). Оплата, що прийшла під час створення, чекає на коміт і потрапляє
          // в дзеркало нового рахунку, а не повз нього. Умова статусу — у самому записі.
          const locked = await tx.workOrder.updateMany({
            where: {
              id: workOrderId,
              orgId,
              deletedAt: null,
              status: { in: [...WO_INVOICE_CREATABLE_STATUSES] as WorkOrderStatus[] },
            },
            data: { syncVersion: { increment: 1 } },
          });
          if (locked.count === 0) {
            const gone = !(await tx.workOrder.findFirst({
              where: { id: workOrderId, orgId, deletedAt: null },
              select: { id: true },
            }));
            throw gone
              ? new NotFoundException(translateError('err.invoice.workOrderNotFound', getLocale()))
              : new BadRequestException(
                  translateError('err.invoice.onlyCompletedInvoiceable', getLocale()),
                );
          }
          // BR-INV-029: не більше одного активного рахунку на платника наряду.
          const existing = await tx.invoice.findFirst({
            where: {
              workOrderId,
              orgId,
              counterpartyId: payerId,
              deletedAt: null,
              status: { not: InvoiceStatus.CANCELLED },
            },
            select: { id: true },
          });
          if (existing) throw new BadRequestException(translateError(activeExistsKey, getLocale()));

          // Сума рахунку: undefined — уся сума наряду рядками наряду (як до BR-INV-029).
          const shareAmount = await this.workOrderInvoiceShareInTx(
            tx,
            orgId,
            workOrderId,
            thirdParty,
            opts.amount,
          );

          const created = await tx.invoice.create({
            data: {
              orgId,
              counterpartyId: payerId,
              workOrderId: wo.id,
              number,
              // суми й base-конвертацію одразу нижче пише writeLinesFromWorkOrder
              amount: 0,
              currencyId: wo.currencyId,
              // Явно STANDARD — без цього лягав Prisma-дефолт 'INVOICE' (поза UI-enum
              // STANDARD/PREPAYMENT/CREDIT_NOTE), і web-форма падала на zodResolver при
              // редагуванні рахунку виставленого з наряду (найчастіший шлях створення).
              invoiceType: 'STANDARD',
              dueDate,
              documentDate,
              notes: null,
              status: InvoiceStatus.DRAFT,
            },
            select: { id: true },
          });
          await recordDocumentEvent(tx, {
            orgId,
            documentType: 'INVOICE',
            documentId: created.id,
            kind: 'CREATED',
            toStatus: InvoiceStatus.DRAFT,
            actorId: userId ?? null,
          });
          // BR-INV-002: рядки й суми — одразу, у тій самій транзакції. Рахунок без рядків, який
          // треба було окремо «оновити з наряду», більше не існує ні на мить.
          await this.writeLinesFromWorkOrder(tx, orgId, created.id, workOrderId, {
            settingsVat,
            taxRates,
            currencyId: wo.currencyId,
            documentDate,
            shareAmount,
          });
          // BR-INV-020: рахунок одразу переносить сплачене за нарядом (дзеркало, BR-INV-018);
          // для сплаченого наряду — одразу «Оплачено» (BR-INV-032).
          await syncWorkOrderInvoicePaid(tx, orgId, workOrderId, userId, {
            promotePaidDraft: true,
          });
          return tx.invoice.findFirstOrThrow({
            where: { id: created.id, orgId },
            include: {
              counterparty: { select: { firstName: true, lastName: true, companyName: true } },
              workOrder: { select: { number: true } },
              currency: { select: { code: true } },
            },
          });
        },
        { isolationLevel: 'Serializable', timeout: 10_000 },
      );

      return this.toDto(inv);
    } catch (err) {
      throwIfSerializationConflict(
        err,
        translateError('err.invoice.concurrentIssueConflict', getLocale()),
      );
    }
  }

  /**
   * BR-INV-029: платник рахунку іншому платнику — живий контрагент організації з роллю клієнта, а
   * наряд — у базовій валюті (валюта рахунку = валюта наряду).
   */
  private async assertThirdPartyPayer(
    orgId: string,
    payerId: string,
    workOrderCurrencyId: string | null,
  ): Promise<void> {
    const [payer, baseCurrency] = await Promise.all([
      this.prisma.counterparty.findFirst({
        where: { id: payerId, orgId, deletedAt: null },
        select: { id: true, type: true },
      }),
      this.exchangeRates.sameCurrency(orgId, null, workOrderCurrencyId),
    ]);
    if (!payer)
      throw new NotFoundException(translateError('err.invoice.counterpartyNotFound', getLocale()));
    assertCounterpartyRole(payer.type, 'client'); // BR-CP-001
    if (!baseCurrency)
      throw new BadRequestException(
        translateError('err.invoice.thirdPartyBaseCurrencyOnly', getLocale()),
      );
  }

  /**
   * Сума нового рахунку наряду за частками платників (BR-INV-029/030), у транзакції після блокування
   * наряду. `undefined` — рахунок на всю суму наряду його рядками (рахунок замовнику, поки сторонніх
   * не виставлено; сторонній на всю суму наряду).
   */
  private async workOrderInvoiceShareInTx(
    tx: Prisma.TransactionClient,
    orgId: string,
    workOrderId: string,
    thirdParty: boolean,
    requested: number | undefined,
  ): Promise<number | undefined> {
    const shares = await workOrderPayerSharesInTx(tx, orgId, workOrderId);
    if (!shares) return undefined;
    if (thirdParty) {
      const amount = requested ?? customerUnpaidShare(shares);
      assertThirdPartyAmount(shares, amount);
      return Math.abs(amount - shares.total) < 1e-9 ? undefined : money(amount);
    }
    if (!(shares.thirdPartyIssued > 0)) return undefined;
    if (!(shares.customerShare > 0)) {
      throw new BadRequestException(translateError('err.invoice.nothingToInvoice', getLocale()));
    }
    return shares.customerShare;
  }

  /**
   * §13 config-over-hardcode: якщо термін оплати явно не заданий, обчислюємо його від
   * дати документа за OrganisationSettings.invoiceDueDays (дефолт 7). Kyiv DST-aware.
   * explicit === null/undefined → застосувати дефолт; explicit заданий → поважати його.
   */
  private async resolveDueDate(
    orgId: string,
    explicit: string | undefined,
    documentDate: Date,
  ): Promise<Date | null> {
    if (explicit) return new Date(explicit);
    let dueDays = 7;
    try {
      const s = await this.settingsService.getOrganisationSettings(orgId);
      const raw = Number((s as { invoiceDueDays?: number }).invoiceDueDays);
      if (Number.isFinite(raw) && raw >= 0) dueDays = Math.trunc(raw);
    } catch {
      /* налаштування недоступні → дефолт 7 днів */
    }
    return addDaysKyiv(documentDate, dueDays);
  }

  async create(orgId: string, dto: CreateInvoiceDto, userId?: string): Promise<InvoiceResponseDto> {
    // BR-INV-029: рахунок наряду — лише з наряду (`createFromWorkOrder`): там перевіряються платник,
    // межі суми й частки платників. Ручний рахунок з `workOrderId` обходив би їх усі.
    if (dto.workOrderId) {
      throw new BadRequestException(
        translateError('err.invoice.workOrderInvoiceFromWorkOrder', getLocale()),
      );
    }
    // Narrow projection — guard перевіряє лише існування (NotFoundException) і роль.
    const counterparty = await this.prisma.counterparty.findFirst({
      where: { id: dto.counterpartyId, orgId, deletedAt: null },
      select: { id: true, type: true },
    });
    if (!counterparty)
      throw new NotFoundException(translateError('err.invoice.counterpartyNotFound', getLocale()));
    assertCounterpartyRole(counterparty.type, 'client'); // BR-CP-001

    const number = await this.docNumbers.next(orgId, 'INVOICE');

    const documentDate = dto.documentDate ? new Date(dto.documentDate) : kyivToday();
    const dueDate = await this.resolveDueDate(orgId, dto.dueDate, documentDate);

    // Мультивалюта (Фаза 3): валюта рахунку — з DTO або базова org; base-сума по курсу на дату документа.
    const currencyId = dto.currencyId ?? (await this.exchangeRates.requireBaseCurrencyId(orgId));
    const conv = currencyId
      ? await this.exchangeRates.resolveBaseConversion(
          orgId,
          currencyId,
          documentDate,
          dto.amount,
          true,
        )
      : { rateUsed: 1, amountBase: dto.amount };

    // BR-AUT-060: подія «створено» — у тій самій транзакції, що й рахунок.
    const inv = await this.prisma.$transaction(
      async tx => {
        const created = await tx.invoice.create({
          data: {
            orgId,
            counterpartyId: dto.counterpartyId,
            workOrderId: null,
            number,
            amount: dto.amount,
            currencyId,
            totalAmountBase: conv.amountBase,
            rateUsed: conv.rateUsed,
            // 'STANDARD' — узгоджено з UI-enum (INVOICE_TYPE_VALUES); 'INVOICE' (старий Prisma-дефолт)
            // поза enum-ом і ламав zodResolver форми при редагуванні.
            invoiceType: dto.invoiceType ?? 'STANDARD',
            dueDate,
            documentDate,
            notes: dto.notes ?? null,
            status: InvoiceStatus.DRAFT,
          },
          include: INVOICE_CREATED_INCLUDE,
        });
        await recordDocumentEvent(tx, {
          orgId,
          documentType: 'INVOICE',
          documentId: created.id,
          kind: 'CREATED',
          toStatus: created.status,
          actorId: userId ?? null,
        });
        return created;
      },
      { timeout: TRANSACTION_TIMEOUT_MS },
    );

    // C1: аудит створення рахунку («хто виставив»). Best-effort post-commit.
    if (userId) {
      this.audit
        .record(orgId, 'Invoice', inv.id, 'CREATE', userId, undefined, {
          number: inv.number,
          counterpartyId: dto.counterpartyId,
          amount: Number(inv.amount),
        })
        .catch((e: unknown) =>
          this.logger.warn(`Audit record failed: ${e instanceof Error ? e.message : e}`),
        );
    }

    return this.toDto(inv);
  }

  async update(orgId: string, id: string, dto: UpdateInvoiceDto): Promise<InvoiceResponseDto> {
    // sto-optimize: status-only projection — guard перевіряє лише DRAFT, всі інші поля ігноруються.
    // Раніше тягнуло amount/dueDate/notes/totalWithVat/syncVersion + counterpartyId/workOrderId/orgId.
    const inv = await this.prisma.invoice.findFirst({
      where: { id, orgId, deletedAt: null },
      select: {
        status: true,
        counterpartyId: true,
        workOrderId: true,
        amount: true,
        workOrder: { select: { counterpartyId: true, currencyId: true } },
      },
    });
    if (!inv) throw new NotFoundException(translateError('err.invoice.notFound', getLocale()));
    if (inv.status !== InvoiceStatus.DRAFT)
      throw new BadRequestException(translateError('err.invoice.onlyDraftEditable', getLocale()));
    const payerChanged = !!dto.counterpartyId && dto.counterpartyId !== inv.counterpartyId;

    // Зміна контрагента: FK з тіла запиту має належати цій org (інакше рахунок можна було
    // переписати на контрагента чужої організації — update нижче перевіряє лише сам рахунок)
    // і проходити BR-CP-001. Той самий контрагент не перевіряється — рахунок, створений до
    // 2026-10-07 на постачальника, лишається редагованим.
    if (payerChanged && dto.counterpartyId) {
      const counterparty = await this.prisma.counterparty.findFirst({
        where: { id: dto.counterpartyId, orgId, deletedAt: null },
        select: { id: true, type: true },
      });
      if (!counterparty)
        throw new NotFoundException(
          translateError('err.invoice.counterpartyNotFound', getLocale()),
        );
      assertCounterpartyRole(counterparty.type, 'client'); // BR-CP-001
      // BR-INV-029: новий платник рахунку наряду, не замовник, — лише для наряду в базовій валюті.
      if (
        inv.workOrder &&
        dto.counterpartyId !== inv.workOrder.counterpartyId &&
        !(await this.exchangeRates.sameCurrency(orgId, null, inv.workOrder.currencyId))
      ) {
        throw new BadRequestException(
          translateError('err.invoice.thirdPartyBaseCurrencyOnly', getLocale()),
        );
      }
    }

    const data = {
      amount: dto.amount ?? undefined,
      invoiceType: dto.invoiceType ?? undefined,
      counterpartyId: dto.counterpartyId ?? undefined,
      // null → очистити термін; undefined → не чіпати (`dto.dueDate ? … : undefined` ковтав null).
      dueDate: dto.dueDate === null ? null : dto.dueDate ? new Date(dto.dueDate) : undefined,
      documentDate: dto.documentDate ? new Date(dto.documentDate) : undefined,
      // null → очистити нотатки; undefined → не чіпати (`?? undefined` ковтав очищення).
      notes: dto.notes,
      // Мультивалюта (Фаза 3): totalAmountBase/rateUsed лишаються зі старого курсу до
      // transition() (DRAFT→SENT нараховує CHARGE у base по свіжому currencyId) —
      // не перераховуємо тут, щоб не дублювати conversion-логіку поза FSM.
      // Мультивалюта (TD1): currencyId NOT NULL — не дозволяємо занулити (лише зміна на іншу валюту).
      currencyId: dto.currencyId ?? undefined,
    };
    const include = {
      counterparty: { select: { firstName: true, lastName: true, companyName: true } },
      workOrder: { select: { number: true } },
    } satisfies Prisma.InvoiceInclude;

    const workOrderId = inv.workOrderId ?? null;
    if (workOrderId === null) {
      const updated = await this.prisma.invoice.update({ where: { id, orgId }, data, include });
      return this.toDto(updated);
    }
    // BR-INV-018: зміна суми рахунку наряду перераховує сплачене `min(сплачено наряду, сума)` —
    // у тій самій транзакції, що й запис суми.
    const updated = await this.prisma.$transaction(
      async tx => {
        if (payerChanged && dto.counterpartyId) {
          await this.assertWorkOrderPayerChangeInTx(tx, orgId, id, workOrderId, {
            payerId: dto.counterpartyId,
            amount: dto.amount ?? moneyFromDecimal(inv.amount),
          });
        }
        await tx.invoice.update({ where: { id, orgId }, data });
        await syncWorkOrderInvoicePaid(tx, orgId, workOrderId);
        return tx.invoice.findFirstOrThrow({ where: { id, orgId }, include });
      },
      { timeout: TRANSACTION_TIMEOUT_MS },
    );
    return this.toDto(updated);
  }

  /**
   * BR-INV-029: зміна платника чернетки рахунку наряду — ті самі перевірки, що й створення (один
   * активний рахунок на платника, межі суми рахунку іншому платнику), під блокуванням наряду. За
   * рахунком уже є оплати → 400: вони лягли на баланс попереднього платника.
   */
  private async assertWorkOrderPayerChangeInTx(
    tx: Prisma.TransactionClient,
    orgId: string,
    invoiceId: string,
    workOrderId: string,
    next: { payerId: string; amount: number },
  ): Promise<void> {
    await lockWorkOrdersForUpdate(tx, orgId, [workOrderId]);
    const paidCount = await tx.payment.count({
      where: { orgId, invoiceId, reversedAt: null },
    });
    if (paidCount > 0) {
      throw new BadRequestException(
        translateError('err.invoice.payerChangeHasPayments', getLocale()),
      );
    }
    const shares = await workOrderPayerSharesInTx(tx, orgId, workOrderId);
    if (!shares) return;
    // Статус «Чернетка» перевірено до транзакції; виставлення тримає те саме блокування наряду, тож
    // тут він уже остаточний. Виставлений рахунок отримав би нового платника після проводок на старого.
    const own = shares.invoices.find(i => i.id === invoiceId);
    if (!own || own.status !== InvoiceStatus.DRAFT) {
      throw new BadRequestException(translateError('err.invoice.onlyDraftEditable', getLocale()));
    }
    const thirdParty = next.payerId !== shares.customerId;
    if (shares.invoices.some(i => i.id !== invoiceId && i.counterpartyId === next.payerId)) {
      throw new BadRequestException(
        translateError(
          thirdParty ? 'err.invoice.activeExistsForPayer' : 'err.invoice.activeExists',
          getLocale(),
        ),
      );
    }
    if (thirdParty) assertThirdPartyAmount(shares, next.amount);
  }

  async transition(
    orgId: string,
    id: string,
    newStatus: InvStatus,
    userId?: string,
  ): Promise<InvoiceResponseDto> {
    const inv = await this.prisma.invoice.findFirst({
      where: { id, orgId, deletedAt: null },
      select: {
        status: true,
        workOrderId: true,
        counterpartyId: true,
        amount: true,
        paidAmount: true,
        // Мультивалюта (Фаза 3): валюта + дата документа для CHARGE/PAYMENT у base.
        currencyId: true,
        documentDate: true,
        _count: { select: { lines: true } },
        workOrder: { select: { counterpartyId: true } },
      },
    });
    if (!inv) throw new NotFoundException(translateError('err.invoice.notFound', getLocale()));

    assertFsmTransition(INV_TRANSITIONS, inv.status, newStatus);
    // BR-INV-029: рахунок наряду іншому платнику (страховій) — платник не замовник наряду.
    const workOrderId = inv.workOrderId;
    const thirdParty =
      workOrderId !== null &&
      !!inv.workOrder &&
      inv.counterpartyId !== inv.workOrder.counterpartyId;
    if (
      thirdParty &&
      inv.status === InvoiceStatus.DRAFT &&
      newStatus === InvoiceStatus.SENT &&
      !(await this.exchangeRates.sameCurrency(orgId, null, inv.currencyId))
    ) {
      throw new BadRequestException(
        translateError('err.invoice.thirdPartyBaseCurrencyOnly', getLocale()),
      );
    }

    // BR-INV-023: рахунок без рядків не виставляється — ні standalone, ні рахунок наряду
    // (РАХ-2026-004310 пішов клієнту на 100,00 без жодного рядка). До CAS і до CHARGE (FIN-C2).
    // Fail-closed: лічильника немає (зміна select) → 0 рядків, а не пропуск перевірки.
    if (inv.status === InvoiceStatus.DRAFT && newStatus === InvoiceStatus.SENT) {
      const lineCount = inv._count?.lines ?? 0;
      if (!(lineCount > 0)) {
        throw new BadRequestException(translateError('err.invoice.noLinesToIssue', getLocale()));
      }
    }

    // BR-INV-019: рахунок наряду закривається лише оплатою наряду (дзеркало, BR-INV-018) — ручне
    // «Оплачено» записало б сплачене без грошей і розвело б рахунок із нарядом.
    if (newStatus === InvoiceStatus.PAID && inv.workOrderId !== null) {
      throw new BadRequestException(
        translateError('err.invoice.workOrderInvoicePaidViaPayment', getLocale()),
      );
    }

    // FIN-C2: борг (CHARGE) для STANDALONE-рахунку (без наряду) створюється при виставленні
    // (DRAFT→SENT). WO-рахунок НЕ чіпаємо — там CHARGE вже нараховано при COMPLETED наряду
    // (інакше подвійний борг). Оплата пізніше зробить PAYMENT → net-zero. У тій самій tx +
    // CAS-перехід (status:DRAFT у where) проти подвійного CHARGE при concurrent transition.
    const chargesStandaloneOnSend =
      inv.status === InvoiceStatus.DRAFT &&
      newStatus === InvoiceStatus.SENT &&
      inv.workOrderId === null;

    // Bug #675: ручний →PAID для STANDALONE-рахунку мусить закрити CHARGE дзеркальним PAYMENT,
    // інакше у леджері висить борг попри PAID. Тільки standalone (workOrderId=null) отримав CHARGE
    // на SEND; PAID досяжний лише з SENT/PARTIALLY_PAID/OVERDUE — усі пройшли SEND → CHARGE існує.
    // WO-рахунок НЕ чіпаємо (його CHARGE через COMPLETED, оплата йде окремо через payments-модуль).
    // Сума PAYMENT = непокритий залишок (amount − вже сплачене paidAmount), щоб не подвоїти
    // часткові оплати, зроблені раніше через payments-модуль.
    const paymentRemaining = money(moneyFromDecimal(inv.amount) - moneyFromDecimal(inv.paidAmount));
    const settlesStandaloneOnPaid =
      newStatus === InvoiceStatus.PAID && inv.workOrderId === null && paymentRemaining > 1e-9;

    // MV-H1 (BR-INV-022): скасування ВИСТАВЛЕНОГО standalone-рахунку мусить сторнувати непогашений
    // борг компенсуючим CREDIT_NOTE, інакше CHARGE висить у леджері вічно. CHARGE нараховується лише
    // на DRAFT→SENT, тож DRAFT→CANCELLED нічого не сторнує (CHARGE ще не було); SENT/PARTIALLY_PAID/
    // OVERDUE→CANCELLED сторнують рівно непогашене (amount − paidAmount), не повний amount — часткові
    // оплати лишаються. WO-рахунок цю гілку НЕ зачіпає (має власний шлях returnPartsAndCredit).
    const reversesStandaloneOnCancel =
      newStatus === InvoiceStatus.CANCELLED &&
      inv.workOrderId === null &&
      inv.status !== InvoiceStatus.DRAFT &&
      paymentRemaining > 1e-9;

    // Знімок статусу до запису — для події (BR-AUT-060).
    const fromStatus = inv.status;
    await this.prisma.$transaction(
      async tx => {
        // BR-INV-030: рахунок наряду — спершу блокування наряду, потім рахунок (той самий порядок, що
        // в оплаті наряду); межі сум і оплати стороннього рахунку перевіряються вже під блокуванням.
        let thirdPartyAmount = 0;
        if (workOrderId !== null) {
          await lockWorkOrdersForUpdate(tx, orgId, [workOrderId]);
          thirdPartyAmount = await this.assertWorkOrderInvoiceTransitionInTx(
            tx,
            orgId,
            {
              id,
              workOrderId,
              status: inv.status,
              thirdParty,
              amount: moneyFromDecimal(inv.amount),
            },
            newStatus,
          );
        }
        const moved = await tx.invoice.updateMany({
          // F6 (BR-INV-012): paidAmount у where — CAS має ловити й паралельну ОПЛАТУ, не лише зміну
          // статусу. Для PARTIALLY_PAID/OVERDUE→PAID paymentRemaining (:570, поза tx) рахується зі
          // стального paidAmount; якщо тим часом payments-модуль збільшив paidAmount, цей updateMany
          // без paidAmount у where однаково пройшов би (status той самий), затер paidAmount=amount і
          // створив дзеркальний PAYMENT на застарілий залишок → фантомний кредит клієнта в ledger.
          // Дзеркалить payments.service.ts (CAS payment) і work-order-invoice-mirror.ts.
          // Сума чернетки — теж у CAS: PATCH / «Оновити з наряду» між читанням і переходом змінили б
          // суму, а CHARGE (standalone) чи перенесення боргу на платника (BR-INV-031) пішли б на стару.
          where: {
            id,
            orgId,
            status: inv.status,
            paidAmount: inv.paidAmount,
            deletedAt: null,
            ...(inv.status === InvoiceStatus.DRAFT && { amount: inv.amount }),
          },
          // Ручний перехід у PAID синхронізує paidAmount=amount (щоб «залишок» був 0). CAS
          // (status+paidAmount у where) проти подвійного PAYMENT / фантомного кредиту при concurrent.
          data:
            newStatus === InvoiceStatus.PAID
              ? { status: newStatus, paidAmount: inv.amount }
              : { status: newStatus },
        });
        if (moved.count === 0) {
          throw new BadRequestException(translateError('err.invoice.statusChanged', getLocale()));
        }
        await recordDocumentEvent(tx, {
          orgId,
          documentType: 'INVOICE',
          documentId: id,
          kind: 'STATUS_CHANGED',
          fromStatus,
          toStatus: newStatus,
          actorId: userId ?? null,
        });
        // BR-INV-018: на DRAFT → SENT статус рахунку наряду береться за сплаченим наряду
        // (аванс уже міг покрити рахунок повністю чи частково). Дзеркало пише власну подію
        // SENT → PARTIALLY_PAID / PAID, якщо аванс уже є.
        if (workOrderId !== null && newStatus === InvoiceStatus.SENT) {
          await syncWorkOrderInvoicePaid(tx, orgId, workOrderId, userId);
        }
        // BR-INV-031 / BR-SETL-017: виставлення рахунку іншому платнику переносить на нього борг
        // наряду, скасування виставленого — повертає замовнику.
        if (thirdParty && inv.workOrder) {
          const debt = {
            invoiceId: id,
            payerId: inv.counterpartyId,
            customerId: inv.workOrder.counterpartyId,
            currencyId: inv.currencyId,
            userId,
          };
          if (inv.status === InvoiceStatus.DRAFT && newStatus === InvoiceStatus.SENT) {
            await transferDebtToPayerInTx(tx, this.settlements, orgId, {
              ...debt,
              amount: thirdPartyAmount,
            });
          } else if (newStatus === InvoiceStatus.CANCELLED && inv.status !== InvoiceStatus.DRAFT) {
            await returnDebtToCustomerInTx(tx, this.settlements, orgId, debt);
          }
        }
        if (chargesStandaloneOnSend) {
          await this.settlements.createTransaction(
            orgId,
            {
              counterpartyId: inv.counterpartyId,
              type: 'CHARGE',
              amount: Number(inv.amount),
              // Мультивалюта (Фаза 3): борг у base по курсу на дату документа рахунку.
              currencyId: inv.currencyId ?? undefined,
              date: inv.documentDate ?? undefined,
              fallbackToLatest: true,
              documentType: 'Invoice',
              documentId: id,
              createdBy: userId,
            },
            tx,
          );
        }
        if (settlesStandaloneOnPaid) {
          // Дзеркальний PAYMENT на непокритий залишок — закриває CHARGE у леджері (Bug #675).
          // moved.count===1 (CAS вище) гарантує, що це відбувається рівно раз на перехід.
          await this.settlements.createTransaction(
            orgId,
            {
              counterpartyId: inv.counterpartyId,
              type: 'PAYMENT',
              amount: paymentRemaining,
              currencyId: inv.currencyId ?? undefined,
              date: inv.documentDate ?? undefined,
              fallbackToLatest: true,
              documentType: 'Invoice',
              documentId: id,
              createdBy: userId,
            },
            tx,
          );

          // Курсові різниці (Bug #745): ручний →PAID іновалютного standalone-рахунку, який мав
          // ЧАСТКОВІ реальні оплати (payments-модуль, курс дати оплати) → CHARGE брав курс дати
          // документа, часткові PAYMENT — курс дати оплат, дзеркальний PAYMENT (вище) — знову курс
          // документа. Base-залишок НЕ нульовий (Σчасткові×(r_doc−r_pay)). Дзеркалить FX-хук
          // payments.service: одна проводка FX_GAIN/FX_LOSS обнуляє base-залишок. Тільки коли валюта
          // НЕ базова (base → CHARGE/PAYMENT в одному курсі, залишок і так 0). paidBase агрегується
          // ПІСЛЯ дзеркального PAYMENT — але дзеркальний PAYMENT — settlement-only (не Payment-рядок),
          // тож рахуємо base-залишок напряму з леджера цього документа.
          if (!(await this.exchangeRates.sameCurrency(orgId, null, inv.currencyId))) {
            // Idempotency: PAID термінальний (INV_TRANSITIONS PAID:[]), але guard симетричний із
            // payments.service — чиста FX рахунку ≠ 0 означає «вже визнано»; сторно, що зробило
            // рахунок не сплаченим, її обнуляє (BR-PAY-028).
            const fxNet = await netFxBalanceEffect(tx, orgId, [
              { documentType: 'Invoice', documentId: id },
            ]);
            if (!hasNetFx(fxNet)) {
              // Base-залишок цього рахунку = CHARGE(doc, курс документа) − дзеркальний PAYMENT(doc,
              // курс документа) − Σреальні_часткові_оплати (Payment.amountBase по invoiceId, курс
              // дати оплати). Реальні часткові оплати мають settlement documentType='Payment' (не
              // 'Invoice') → у леджері проти цього рахунку їх немає; беремо з Payment-таблиці. FX
              // обнуляє саме дрейф Σчасткові×(r_doc−r_pay). CHARGE−mirrorPAYMENT дає лише base(remaining).
              const [chargeAgg, payAgg, realPaidAgg] = await Promise.all([
                tx.settlementTransaction.aggregate({
                  where: { orgId, type: 'CHARGE', documentType: 'Invoice', documentId: id },
                  _sum: { amountBase: true },
                }),
                tx.settlementTransaction.aggregate({
                  where: { orgId, type: 'PAYMENT', documentType: 'Invoice', documentId: id },
                  _sum: { amountBase: true },
                }),
                tx.payment.aggregate({
                  where: { orgId, invoiceId: id, reversedAt: null },
                  _sum: { amountBase: true },
                }),
              ]);
              const chargeBase = moneyFromDecimal(chargeAgg._sum.amountBase);
              const docPaymentBase = moneyFromDecimal(payAgg._sum.amountBase); // дзеркальний PAYMENT (base)
              const realPaidBase = moneyFromDecimal(realPaidAgg._sum.amountBase);
              const fx = money(chargeBase - docPaymentBase - realPaidBase);
              if (Math.abs(fx) >= 0.005) {
                await this.settlements.createTransaction(
                  orgId,
                  {
                    counterpartyId: inv.counterpartyId,
                    // fx>0: нараховано більше base ніж отримано → збиток (гасить додатний залишок).
                    type: fx > 0 ? 'FX_LOSS' : 'FX_GAIN',
                    amount: Math.abs(fx),
                    // БЕЗ currencyId → base-дельта (rate=1); інакше re-конвертація зіпсує суму.
                    documentType: 'Invoice',
                    documentId: id,
                    notes: 'Курсова різниця (ручне закриття рахунку)',
                    createdBy: userId,
                  },
                  tx,
                );
              }
            }
          }
        }
        if (reversesStandaloneOnCancel) {
          // Сторно дзеркалить оригінальну CHARGE цього рахунку (курс, валюта), як WO-шлях
          // returnPartsAndCredit (work-order-stock-effects.service.ts:377-424), але на НЕПОГАШЕНИЙ
          // залишок (paymentRemaining), не на повний amount — частково оплачене лишається в леджері.
          const charge = await tx.settlementTransaction.findFirst({
            where: { orgId, type: 'CHARGE', documentType: 'Invoice', documentId: id },
            orderBy: { createdAt: 'asc' },
            select: { amountBase: true, rateUsed: true },
          });
          await this.settlements.createTransaction(
            orgId,
            {
              counterpartyId: inv.counterpartyId,
              type: 'CREDIT_NOTE',
              amount: paymentRemaining,
              // amountBase сторна = залишок × курс ОРИГІНАЛУ (не повний amountBase CHARGE — ми
              // сторнуємо лише непогашене). Legacy без збереженого курсу (amountBase/rateUsed null)
              // — re-конвертація за курсом на дату документа, як WO-fallback.
              ...(charge && charge.amountBase != null && charge.rateUsed != null
                ? {
                    currencyId: inv.currencyId ?? undefined,
                    conversion: {
                      rateUsed: Number(charge.rateUsed),
                      amountBase: money(paymentRemaining * Number(charge.rateUsed)),
                    },
                  }
                : {
                    currencyId: inv.currencyId ?? undefined,
                    date: inv.documentDate ?? undefined,
                    fallbackToLatest: true,
                  }),
              documentType: 'Invoice',
              documentId: id,
              createdBy: userId,
            },
            tx,
          );
        }
      },
      { timeout: 10_000 },
    ); // updateMany + до 3 settlement-write (CHARGE/PAYMENT/FX/CREDIT_NOTE) — узгоджено з іншими tx
    return this.findOne(orgId, id);
  }

  /**
   * Перевірки переходу рахунку наряду під блокуванням наряду (BR-INV-030/031). Повертає свіжу суму
   * рахунку (для проводок рахунку іншому платнику).
   *  - DRAFT → SENT: (I1) Σ виставлених рахунків наряду разом із цим ≤ суми наряду; для рахунку
   *    іншому платнику ще й (I3) межі суми за часткою замовника.
   *  - виставлений рахунок іншому платнику → CANCELLED: лише без оплат платника за ним.
   */
  private async assertWorkOrderInvoiceTransitionInTx(
    tx: Prisma.TransactionClient,
    orgId: string,
    inv: {
      id: string;
      workOrderId: string;
      status: InvStatus;
      thirdParty: boolean;
      amount: number;
    },
    newStatus: InvStatus,
  ): Promise<number> {
    const shares = await workOrderPayerSharesInTx(tx, orgId, inv.workOrderId);
    const own = shares?.invoices.find(i => i.id === inv.id);
    // Наряду чи рахунку вже немає серед активних — перевіряти нічого; CAS переходу нижче відкине
    // рахунок, що встиг змінитись (статус і `deletedAt` у його умові).
    if (!shares || !own) return inv.amount;
    if (own.status !== inv.status) {
      throw new BadRequestException(translateError('err.invoice.statusChanged', getLocale()));
    }
    if (inv.status === InvoiceStatus.DRAFT && newStatus === InvoiceStatus.SENT) {
      if (inv.thirdParty) assertThirdPartyAmount(shares, own.amount);
      assertIssueWithinWorkOrderTotal(shares, inv.id, own.amount);
    }
    if (
      inv.thirdParty &&
      newStatus === InvoiceStatus.CANCELLED &&
      isIssuedInvoiceStatus(inv.status) &&
      own.paidByPayer > 0
    ) {
      throw new BadRequestException(
        translateError('err.invoice.thirdPartyPaidCannotCancel', getLocale()),
      );
    }
    // BR-INV-031 (Bug #1078, рішення власника 2026-12-05): рахунок замовнику на франшизу вже
    // виставлено — скасування стороннього повернуло б борг замовнику, а документ лишився б на
    // франшизу. Спершу скасовують рахунок замовнику, потім сторонній, і виставляють замовнику заново.
    const issuedCustomerInvoice = shares.invoices.find(
      i => !i.thirdParty && isIssuedInvoiceStatus(i.status),
    );
    if (
      inv.thirdParty &&
      newStatus === InvoiceStatus.CANCELLED &&
      isIssuedInvoiceStatus(inv.status) &&
      issuedCustomerInvoice
    ) {
      // Bug #1081 (рішення власника 2026-12-05): оплачений рахунок замовнику не скасовується —
      // шлях лише через сторно його оплати; текст відмови називає саме цей крок.
      throw new BadRequestException(
        translateError(
          issuedCustomerInvoice.paidAmount > 0
            ? 'err.invoice.customerInvoicePaidCannotCancelThirdParty'
            : 'err.invoice.customerInvoiceIssuedCannotCancelThirdParty',
          getLocale(),
        ),
      );
    }
    return own.amount;
  }

  async clone(orgId: string, id: string, userId?: string): Promise<InvoiceResponseDto> {
    const original = await this.prisma.invoice.findFirst({
      where: { id, orgId, deletedAt: null },
      include: {
        counterparty: { select: { firstName: true, lastName: true, companyName: true } },
        workOrder: { select: { number: true } },
        // good.unitOfMeasure required for correct toDto(true) on clone completion.
        lines: {
          orderBy: INVOICE_LINE_ORDER,
          take: 500,
          include: INVOICE_LINE_INCLUDE,
        },
      },
    });
    if (!original) throw new NotFoundException(translateError('err.invoice.notFound', getLocale()));

    // Validate counterparty still exists (not soft-deleted) BEFORE create:
    // Prisma P2003 would surface as HTTP 500 instead of a friendly 404.
    const counterparty = await this.prisma.counterparty.findFirst({
      where: { id: original.counterpartyId, orgId, deletedAt: null },
      select: { id: true, type: true },
    });
    if (!counterparty)
      throw new NotFoundException(
        translateError('err.invoice.counterpartyDeletedNoClone', getLocale()),
      );
    assertCounterpartyRole(counterparty.type, 'client'); // BR-CP-001

    const number = await this.docNumbers.next(orgId, 'INVOICE');

    // Pre-compute VAT totals from original's lines so the cloned invoice ships consistent
    // totalWithoutVat/totalVat/totalWithVat; Prisma defaults leave them at 0 while
    // lines[].priceWithVat has real values. sumLineTotals — спільний single-pass суматор.
    const { totalWithoutVat, totalVat, totalWithVat } = sumLineTotals(original.lines);
    const clonedAmount =
      original.lines.length > 0 ? totalWithVat : moneyFromDecimal(original.amount);
    // Мультивалюта (Фаза 3): клон успадковує валюту оригіналу; base — по СВІЖОМУ курсу (новий DRAFT).
    const clonedConv = original.currencyId
      ? await this.exchangeRates.resolveBaseConversion(
          orgId,
          original.currencyId,
          new Date(),
          clonedAmount,
          true,
        )
      : { rateUsed: 1, amountBase: clonedAmount };

    // Clone must NOT inherit workOrderId: the same WO would accumulate duplicate invoices
    // and the WO→Invoice 1:1 invariant breaks (auto-invoice on completion creates a 3rd).
    // BR-AUT-060: подія «створено» — у тій самій транзакції, що й клон.
    const cloned = await this.prisma.$transaction(
      async tx => {
        const created = await tx.invoice.create({
          data: {
            orgId,
            counterpartyId: original.counterpartyId,
            workOrderId: null,
            number,
            // When the invoice has line items, sync `amount` with their total to
            // avoid mismatch between `amount` and recalculated VAT breakdown.
            // Fall back to `original.amount` when there are no lines.
            amount: clonedAmount,
            currencyId: original.currencyId ?? null,
            totalWithoutVat,
            totalVat,
            totalWithVat,
            totalAmountBase: clonedConv.amountBase,
            rateUsed: clonedConv.rateUsed,
            dueDate: original.dueDate,
            notes: original.notes,
            status: InvoiceStatus.DRAFT,
            lines: {
              create: original.lines.map(l => ({
                orgId,
                goodId: l.goodId,
                workId: l.workId,
                description: l.description,
                quantity: l.quantity,
                unitPrice: l.unitPrice,
                vatRate: l.vatRate,
                priceWithoutVat: l.priceWithoutVat,
                vatAmount: l.vatAmount,
                priceWithVat: l.priceWithVat,
                sortOrder: l.sortOrder,
                unitOfMeasureId: l.unitOfMeasureId,
              })),
            },
          },
          include: INVOICE_CREATED_INCLUDE,
        });
        await recordDocumentEvent(tx, {
          orgId,
          documentType: 'INVOICE',
          documentId: created.id,
          kind: 'CREATED',
          toStatus: created.status,
          actorId: userId ?? null,
        });
        return created;
      },
      { timeout: TRANSACTION_TIMEOUT_MS },
    );

    return this.toDto(cloned);
  }

  async addLine(
    orgId: string,
    invoiceId: string,
    dto: CreateInvoiceLineDto,
  ): Promise<InvoiceLineResponseDto> {
    // Tenant-guard invoice + FK validations (good/work) — all three independent
    // and already orgId-scoped. Saves one RTT vs the previous «invoice-first, then
    // parallel good+work» pattern.
    const [inv, good, work, goodUoM] = await Promise.all([
      this.prisma.invoice.findFirst({
        where: { id: invoiceId, orgId, deletedAt: null },
      }),
      dto.goodId
        ? this.prisma.good.findFirst({
            where: { id: dto.goodId, orgId, deletedAt: null },
            select: { id: true },
          })
        : Promise.resolve(null),
      dto.workId
        ? this.prisma.work.findFirst({
            where: { id: dto.workId, orgId, deletedAt: null },
            select: { id: true },
          })
        : Promise.resolve(null),
      // unitOfMeasureId — UnitOfMeasure.id (FK рядка), як у наряді; пара (товар, одиниця) — у
      // GoodUoM. Раніше шукали GoodUoM за власним id: GoodUoM.id давав 400 FK, а
      // UnitOfMeasure.id — 404, тож рядок з альтернативною одиницею не додавався взагалі (Bug #868).
      dto.unitOfMeasureId && dto.goodId
        ? this.prisma.goodUoM.findFirst({
            where: { unitOfMeasureId: dto.unitOfMeasureId, goodId: dto.goodId, orgId },
            select: { coefficient: true, unitOfMeasure: { select: { shortName: true } } },
          })
        : Promise.resolve(null),
    ]);
    if (!inv) throw new NotFoundException(translateError('err.invoice.notFound', getLocale()));
    if (inv.status !== InvoiceStatus.DRAFT)
      throw new BadRequestException(translateError('err.invoice.linesOnlyDraftAdd', getLocale()));
    if (dto.goodId && !good)
      throw new NotFoundException(translateError('err.invoice.partNotFound', getLocale()));
    if (dto.workId && !work)
      throw new NotFoundException(translateError('err.invoice.workNotFound', getLocale()));
    if (dto.unitOfMeasureId && dto.goodId && !goodUoM)
      throw new NotFoundException(translateError('err.invoice.unitNotFoundForGood', getLocale()));

    // §13: без явного vatRate — дефолт org (getDefaultVatRate вже дає 0 для vatMode NONE),
    // НЕ хардкод 20% (інакше NONE-org отримав би 20% ПДВ на ручному рядку). Дзеркалить
    // createFromWorkOrder/PO/WO.
    const settingsVat = await this.settingsService.getDefaultVatRate(orgId);
    const vatRate = dto.vatRate != null ? dto.vatRate : settingsVat.vatRate;
    // BR-FIN-MONEYCAP: кількість × ціна може перевищити Decimal(12,2) (priceWith*), хоч кожне поле в межах
    // стелі — 400 з назвою поля замість безіменної 500 numeric field overflow.
    assertMoneyFits(dto.quantity * dto.unitPrice, 'сума рядка рахунку');
    const { priceWithoutVat, vatAmount, priceWithVat } = manualLineVat(
      dto.quantity * dto.unitPrice,
      vatRate,
      settingsVat.vatMode,
    );
    // Bug #969: у колонку priceWithVat лягає сума З ПДВ (EXCLUSIVE: net × (1 + vatRate/100)) —
    // вона більша за net, тож net на межі стелі + ПДВ зверху все одно переповнює Decimal(12,2).
    // Перевіряємо саме те значення, що зберігається.
    assertMoneyFits(priceWithVat, 'сума рядка рахунку з ПДВ');

    const line = await this.prisma.invoiceLine.create({
      data: {
        orgId,
        invoiceId,
        goodId: dto.goodId ?? null,
        workId: dto.workId ?? null,
        description: dto.description,
        quantity: dto.quantity,
        unitPrice: dto.unitPrice,
        vatRate,
        priceWithoutVat,
        vatAmount,
        priceWithVat,
        sortOrder: dto.sortOrder ?? 0,
        unitOfMeasureId: dto.unitOfMeasureId ?? null,
      },
      // good + одиниця рядка — для unitShortName/coefficient у відповіді.
      include: INVOICE_LINE_INCLUDE,
    });

    await this.recalcTotals(orgId, invoiceId);
    return this.toLineDto({ ...line, goodUoM });
  }

  async updateLine(
    orgId: string,
    invoiceId: string,
    lineId: string,
    dto: UpdateInvoiceLineDto,
  ): Promise<InvoiceLineResponseDto> {
    // Independent reads: tenant-guard invoice + existing line. Both queries already
    // tenant-scoped via orgId → safe to parallelize. Throw checks stay after Promise.all
    // so the user still gets the "invoice-first" diagnostic message.
    const [inv, existing] = await Promise.all([
      this.prisma.invoice.findFirst({
        where: { id: invoiceId, orgId, deletedAt: null },
      }),
      this.prisma.invoiceLine.findFirst({
        where: { id: lineId, invoiceId, orgId },
      }),
    ]);
    if (!inv) throw new NotFoundException(translateError('err.invoice.notFound', getLocale()));
    if (inv.status !== InvoiceStatus.DRAFT)
      throw new BadRequestException(translateError('err.invoice.linesOnlyDraftEdit', getLocale()));
    if (!existing)
      throw new NotFoundException(translateError('err.invoice.lineNotFound', getLocale()));

    const quantity = dto.quantity ?? existing.quantity;
    const unitPrice =
      dto.unitPrice !== undefined ? money(dto.unitPrice) : moneyFromDecimal(existing.unitPrice);
    const vatRate = dto.vatRate !== undefined ? dto.vatRate : Number(existing.vatRate);
    const { vatMode } = await this.settingsService.getDefaultVatRate(orgId);
    // BR-FIN-MONEYCAP: кількість × ціна може перевищити Decimal(12,2) (priceWith*), хоч кожне поле в межах стелі.
    assertMoneyFits(quantity * unitPrice, 'сума рядка рахунку');
    const { priceWithoutVat, vatAmount, priceWithVat } = manualLineVat(
      quantity * unitPrice,
      vatRate,
      vatMode,
    );
    // Bug #969: priceWithVat (сума З ПДВ) лягає в Decimal(12,2) і більша за net — перевіряємо її.
    assertMoneyFits(priceWithVat, 'сума рядка рахунку з ПДВ');

    const updated = await this.prisma.invoiceLine.update({
      where: { id: lineId, orgId },
      data: {
        description: dto.description ?? undefined,
        quantity,
        unitPrice,
        vatRate,
        priceWithoutVat,
        vatAmount,
        priceWithVat,
        sortOrder: dto.sortOrder ?? undefined,
      },
      // good + одиниця рядка — для unitShortName/coefficient у відповіді.
      include: INVOICE_LINE_INCLUDE,
    });

    await this.recalcTotals(orgId, invoiceId);
    return this.toLineDto(updated, await this.lineUoMs(orgId, [updated]));
  }

  async removeLine(orgId: string, invoiceId: string, lineId: string): Promise<void> {
    // Parallelize tenant-guard invoice + existing line fetch — both queries are
    // independent and already tenant-scoped via orgId. Saves one RTT per call.
    // `inv` потрібен повним для status check; `existing` — лише для NotFoundException.
    const [inv, existing] = await Promise.all([
      this.prisma.invoice.findFirst({
        where: { id: invoiceId, orgId, deletedAt: null },
        select: { status: true },
      }),
      this.prisma.invoiceLine.findFirst({
        where: { id: lineId, invoiceId, orgId },
        select: { id: true },
      }),
    ]);
    if (!inv) throw new NotFoundException(translateError('err.invoice.notFound', getLocale()));
    if (inv.status !== InvoiceStatus.DRAFT)
      throw new BadRequestException(
        translateError('err.invoice.linesOnlyDraftRemove', getLocale()),
      );
    if (!existing)
      throw new NotFoundException(translateError('err.invoice.lineNotFound', getLocale()));

    // Defense-in-depth: atomic deleteMany with full compound where (sto-review pattern 2026-05-30).
    // Removes the race-window between the findFirst guard above and a plain delete-by-id.
    const result = await this.prisma.invoiceLine.deleteMany({
      where: { id: lineId, invoiceId, orgId },
    });
    if (result.count === 0)
      throw new NotFoundException(translateError('err.invoice.lineNotFound', getLocale()));
    await this.recalcTotals(orgId, invoiceId);
  }

  /** Ставка за замовчуванням і довідник податків (зокрема вимкнені) для рядків з наряду. */
  private async workOrderVatContext(orgId: string): Promise<{
    settingsVat: { vatMode: VatMode; vatRate: number };
    taxRates: number[];
  }> {
    const [settingsVat, rates] = await Promise.all([
      this.settingsService.getDefaultVatRate(orgId),
      this.settingsService.getTaxRates(orgId),
    ]);
    return { settingsVat, taxRates: rates.map(r => Number(r.rate)) };
  }

  /**
   * BR-INV-002: читає рядки наряду В ТРАНЗАКЦІЇ (закриває TOCTOU з конкурентним addLine/removePart),
   * пише рядки рахунку і його суми. Сума рахунку = `wo.totalAmount` — те, що вже нараховано боргом.
   * Спільне для createFromWorkOrder і refreshFromWorkOrder: раніше рядки вмів будувати лише refresh,
   * і щойно створений рахунок лишався порожнім, доки його не «оновлять з наряду».
   */
  private async writeLinesFromWorkOrder(
    tx: Prisma.TransactionClient,
    orgId: string,
    invoiceId: string,
    workOrderId: string,
    ctx: {
      settingsVat: { vatMode: VatMode; vatRate: number };
      /** Ставки довідника податків (зокрема вимкнені) — BR-INV-002, ставка рядків. */
      taxRates: readonly number[];
      currencyId: string | null;
      documentDate: Date;
      /**
       * BR-INV-029: рахунок на частину суми наряду — один підсумковий рядок на цю суму (ПДВ за
       * ставкою рядків наряду). Не задано — усі рядки наряду на його суму.
       */
      shareAmount?: number;
    },
  ): Promise<void> {
    const wo = await tx.workOrder.findFirst({
      where: { id: workOrderId, orgId, deletedAt: null },
      select: {
        number: true,
        totalNet: true,
        totalAmount: true,
        // Порядок рядків рахунку = порядок рядків наряду (як на екрані й в акті). Без orderBy
        // Postgres віддавав їх довільно, і «останній рядок», що забирає копійку округлення
        // (BR-INV-002), був випадковим (Bug #814).
        lines: {
          where: { deletedAt: null },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          select: {
            workId: true,
            price: true,
            normoHours: true,
            actualHours: true,
            work: { select: { name: true } },
          },
        },
        parts: {
          where: { deletedAt: null },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          select: {
            goodId: true,
            price: true,
            quantity: true,
            unitOfMeasureId: true,
            good: { select: { name: true } },
          },
        },
      },
    });
    if (!wo)
      throw new NotFoundException(translateError('err.invoice.workOrderNotFound', getLocale()));

    let drafts: InvoiceLineDraft[];
    try {
      drafts = buildInvoiceLinesFromWorkOrder(
        {
          totalNet: moneyFromDecimal(wo.totalNet),
          totalAmount: moneyFromDecimal(wo.totalAmount),
          // quantity = actualHours ?? normoHours — те саме, з чого наряд рахує totalActualLabor.
          lines: wo.lines.map(l => ({
            workId: l.workId,
            name: l.work?.name ?? null,
            quantity: Number(l.actualHours ?? l.normoHours ?? 0),
            unitPrice: Number(l.price),
          })),
          parts: wo.parts.map(p => ({
            goodId: p.goodId,
            name: p.good?.name ?? null,
            quantity: Number(p.quantity),
            unitPrice: Number(p.price),
            unitOfMeasureId: p.unitOfMeasureId,
          })),
        },
        ctx.settingsVat,
        ctx.taxRates,
      );
    } catch (err) {
      if (err instanceof WorkOrderTotalsMismatchError) {
        this.logger.warn(`Наряд ${workOrderId}: ${err.message}`);
        if (err.reason === 'vatRate') {
          // Bug #1030: завершений наряд не перерахувати (FSM), тож помилка називає його ставку — її
          // досить додати в довідник (вимкнені ставки теж беруться, BR-INV-002).
          throw new BadRequestException(
            translateError('err.invoice.workOrderVatRateUnknown', getLocale(), {
              rate: workOrderVatRateLabel(
                moneyFromDecimal(wo.totalNet),
                moneyFromDecimal(wo.totalAmount),
                getLocale(),
              ),
            }),
          );
        }
        throw new BadRequestException(
          translateError('err.invoice.workOrderTotalsMismatch', getLocale()),
        );
      }
      throw err;
    }

    let totalWithVat = moneyFromDecimal(wo.totalAmount);
    let totalWithoutVat = moneyFromDecimal(wo.totalNet);
    if (ctx.shareAmount !== undefined) {
      const share = buildWorkOrderShareLine({
        workOrderNumber: wo.number,
        amount: ctx.shareAmount,
        vatRate: drafts[0]?.vatRate ?? 0,
        vatIncluded: ctx.settingsVat.vatMode === 'INCLUSIVE',
      });
      drafts = [share];
      totalWithVat = money(share.priceWithVat);
      totalWithoutVat = money(share.priceWithoutVat);
    }

    if (drafts.length > 0) {
      await tx.invoiceLine.createMany({
        data: drafts.map(d => ({ ...d, orgId, invoiceId })),
      });
    }

    // Мультивалюта (Фаза 3): рахунок успадковує валюту наряду; base-сума — по курсу на дату рахунку
    // (rate-on-date per event; fallbackToLatest — документний потік). Без валюти → base (rate=1).
    const conv = ctx.currencyId
      ? await this.exchangeRates.resolveBaseConversion(
          orgId,
          ctx.currencyId,
          ctx.documentDate,
          totalWithVat,
          true,
        )
      : { rateUsed: 1, amountBase: totalWithVat };
    await tx.invoice.update({
      where: { id: invoiceId, orgId },
      data: {
        totalWithoutVat,
        totalVat: money(totalWithVat - totalWithoutVat),
        totalWithVat,
        amount: totalWithVat,
        totalAmountBase: conv.amountBase,
        rateUsed: conv.rateUsed,
      },
    });
  }

  private async recalcTotals(orgId: string, invoiceId: string): Promise<void> {
    // sto-optimize: Postgres aggregate замість JS reduce 3× по N рядків.
    // Раніше: findMany(take:1000) тягнув всі invoiceLine рядки + 3× JS reduce.
    // Тепер: prisma.aggregate({_sum: ...}) — 1 row response, Postgres counts.
    // Паралель з паттерном work-orders.recalcTotals (2026-05-31).
    // InvoiceLine uses hard delete (no deletedAt column) — where matches original findMany.
    const [result, inv] = await Promise.all([
      this.prisma.invoiceLine.aggregate({
        where: { invoiceId, orgId },
        _sum: { priceWithoutVat: true, vatAmount: true, priceWithVat: true },
      }),
      // Мультивалюта (Фаза 3): валюта + дата документа для base-конвертації тоталу.
      this.prisma.invoice.findFirst({
        where: { id: invoiceId, orgId },
        select: { currencyId: true, documentDate: true, workOrderId: true },
      }),
    ]);
    const totalWithoutVat = money(Number(result._sum.priceWithoutVat ?? 0));
    const totalVat = money(Number(result._sum.vatAmount ?? 0));
    const totalWithVat = money(Number(result._sum.priceWithVat ?? 0));
    // Bug #970: кожен рядок у межах стелі, але СУМА рядків (totalWithVat/amount) теж лягає в
    // Decimal(12,2) — два рядки близько стелі переповнюють агрегат. 400 з назвою поля замість 500.
    assertMoneyFits(totalWithVat, 'разом по рахунку');

    // Base-сума рахунку по курсу на дату документа (fallbackToLatest — документний потік).
    const conv = inv?.currencyId
      ? await this.exchangeRates.resolveBaseConversion(
          orgId,
          inv.currencyId,
          inv.documentDate ?? new Date(),
          totalWithVat,
          true,
        )
      : { rateUsed: 1, amountBase: totalWithVat };

    const data = {
      totalWithoutVat,
      totalVat,
      totalWithVat,
      amount: totalWithVat,
      totalAmountBase: conv.amountBase,
      rateUsed: conv.rateUsed,
    };
    const workOrderId = inv?.workOrderId ?? null;
    if (workOrderId === null) {
      await this.prisma.invoice.update({ where: { id: invoiceId, orgId }, data });
      return;
    }
    // BR-INV-018: нова сума рахунку наряду → сплачене `min(сплачено наряду, сума)` у тій самій
    // транзакції, що й запис суми.
    await this.prisma.$transaction(
      async tx => {
        await tx.invoice.update({ where: { id: invoiceId, orgId }, data });
        await syncWorkOrderInvoicePaid(tx, orgId, workOrderId);
      },
      { timeout: TRANSACTION_TIMEOUT_MS },
    );
  }

  async findByWorkOrder(
    orgId: string,
    workOrderId: string,
    // Мультивалюта (Фаза 3): валюта рахунку + base-сума + курс для invoice slot картки наряду —
    // InvoiceSection рендерить foreign+base пару. Без них UI мовчки падав би на base-символ ₴.
    // Крок 4: форма винесена в InvoiceByWorkOrderResponseDto, щоб потрапити у Swagger/кодоген.
  ): Promise<InvoiceByWorkOrderResponseDto | null> {
    // BR-INV-029: рахунок замовника — платник = замовник наряду (рахунки іншим платникам — `/all`).
    const wo = await this.prisma.workOrder.findFirst({
      where: { id: workOrderId, orgId, deletedAt: null },
      select: { counterpartyId: true },
    });
    if (!wo) return null;
    const inv = await this.prisma.invoice.findFirst({
      where: {
        workOrderId,
        orgId,
        counterpartyId: wo.counterpartyId,
        deletedAt: null,
        status: { not: InvoiceStatus.CANCELLED },
      },
      select: {
        id: true,
        number: true,
        status: true,
        amount: true,
        totalAmountBase: true,
        rateUsed: true,
        documentDate: true,
        currency: { select: { code: true } },
      },
    });
    if (!inv) return null;
    return {
      id: inv.id,
      number: inv.number,
      status: inv.status,
      amount: Number(inv.amount),
      currencyCode: inv.currency?.code ?? null,
      totalAmountBase: inv.totalAmountBase != null ? Number(inv.totalAmountBase) : null,
      rateUsed: inv.rateUsed != null ? Number(inv.rateUsed) : null,
      documentDate: inv.documentDate ? inv.documentDate.toISOString() : null,
    };
  }

  /**
   * BR-INV-029: усі активні рахунки наряду з платником і сплаченим (спершу рахунок замовнику) плюс
   * частка й сплачене замовника — для секції «Рахунки» картки наряду й межі його оплати (BR-PAY-034).
   */
  async findAllByWorkOrder(
    orgId: string,
    workOrderId: string,
  ): Promise<WorkOrderInvoicesResponseDto> {
    const shares = await workOrderPayerSharesInTx(this.prisma, orgId, workOrderId);
    if (!shares)
      throw new NotFoundException(translateError('err.invoice.workOrderNotFound', getLocale()));
    const ids = shares.invoices.map(i => i.id);
    const rows = ids.length
      ? await this.prisma.invoice.findMany({
          where: { id: { in: ids }, orgId, deletedAt: null },
          select: {
            id: true,
            number: true,
            totalAmountBase: true,
            rateUsed: true,
            documentDate: true,
            currency: { select: { code: true } },
            counterparty: { select: { firstName: true, lastName: true, companyName: true } },
          },
          take: ids.length,
        })
      : [];
    const byId = new Map(rows.map(r => [r.id, r]));
    const items = [...shares.invoices]
      .sort((a, b) => Number(a.thirdParty) - Number(b.thirdParty))
      .flatMap(inv => {
        const row = byId.get(inv.id);
        if (!row) return [];
        const cp = row.counterparty;
        return [
          {
            id: inv.id,
            number: row.number,
            status: inv.status,
            amount: inv.amount,
            paidAmount: inv.paidAmount,
            counterpartyId: inv.counterpartyId,
            counterpartyName: formatPersonName(cp?.lastName, cp?.firstName, cp?.companyName) || '',
            isThirdParty: inv.thirdParty,
            currencyCode: row.currency?.code ?? null,
            totalAmountBase: row.totalAmountBase != null ? Number(row.totalAmountBase) : null,
            rateUsed: row.rateUsed != null ? Number(row.rateUsed) : null,
            documentDate: row.documentDate ? row.documentDate.toISOString() : null,
          },
        ];
      });
    return {
      items,
      customerShare: shares.customerShare,
      customerPaid: shares.customerPaid,
      thirdPartyIssued: shares.thirdPartyIssued,
    };
  }

  async refreshFromWorkOrder(orgId: string, workOrderId: string): Promise<InvoiceResponseDto> {
    // Narrow pre-check outside tx: fast 4xx for missing WO / wrong status / no active invoice.
    // Lines+parts are fetched inside the tx to close the TOCTOU window between reading
    // WO contents and writing invoice lines (a concurrent addLine/removePart would otherwise
    // be silently missed).
    const woPre = await this.prisma.workOrder.findFirst({
      where: { id: workOrderId, orgId, deletedAt: null },
      select: { id: true, status: true, counterpartyId: true },
    });
    if (!woPre)
      throw new NotFoundException(translateError('err.invoice.workOrderNotFound', getLocale()));
    // BR-INV-029: оновлюється лише рахунок замовника (франшиза); рахунки іншим платникам — свої суми.
    const existing = await this.prisma.invoice.findFirst({
      where: {
        workOrderId,
        orgId,
        counterpartyId: woPre.counterpartyId,
        deletedAt: null,
        status: { not: InvoiceStatus.CANCELLED },
      },
      select: { id: true, status: true },
    });
    if (!INVOICEABLE_STATUSES.includes(woPre.status))
      throw new BadRequestException(
        translateError('err.invoice.onlyCompletedInvoiceable', getLocale()),
      );
    if (!existing)
      throw new NotFoundException(translateError('err.invoice.activeNotFound', getLocale()));
    // Guard: refreshFromWorkOrder must not overwrite SENT/PAID/OVERDUE lines — breaks bookkeeping.
    if (existing.status !== InvoiceStatus.DRAFT)
      throw new BadRequestException(translateError('err.invoice.onlyDraftRefresh', getLocale()));

    // Ставка ПДВ — з налаштувань org (НЕ хардкод 20%); режим рядків визначає сам наряд
    // (work-order-invoice-lines.ts): борг уже нараховано на wo.totalAmount, рахунок мусить вийти
    // рівно на цю суму.
    const { settingsVat, taxRates } = await this.workOrderVatContext(orgId);

    // WO lines+parts fetched inside tx to close TOCTOU between pre-check (reads WO contents)
    // and createMany (writes invoice lines). ReadCommitted allows concurrent addLine/refreshFromWorkOrder
    // to silently merge stale state. Serializable + inner re-check status — Postgres SSI catches
    // write-conflict → P2034 → 4xx instead of silent override.
    try {
      await this.prisma.$transaction(
        async tx => {
          const invInTx = await tx.invoice.findFirst({
            where: { id: existing.id, orgId, deletedAt: null },
            select: { status: true, currencyId: true, documentDate: true },
          });
          if (!invInTx)
            throw new NotFoundException(translateError('err.invoice.activeNotFound', getLocale()));
          if (invInTx.status !== InvoiceStatus.DRAFT)
            throw new BadRequestException(
              translateError('err.invoice.onlyDraftRefresh', getLocale()),
            );

          // Після виставлення рахунків іншим платникам — рахунок замовника на його частку.
          const shareAmount = await this.workOrderInvoiceShareInTx(
            tx,
            orgId,
            workOrderId,
            false,
            undefined,
          );
          await tx.invoiceLine.deleteMany({
            where: { invoiceId: existing.id, orgId },
          });
          await this.writeLinesFromWorkOrder(tx, orgId, existing.id, workOrderId, {
            settingsVat,
            taxRates,
            currencyId: invInTx.currencyId,
            documentDate: invInTx.documentDate ?? new Date(),
            shareAmount,
          });
          // BR-INV-018: сума рахунку могла змінитись — сплачене перераховується з наряду; рахунок
          // переписано цілком одним запитом — сплачений повністю стає «Оплачено» (BR-INV-032).
          await syncWorkOrderInvoicePaid(tx, orgId, workOrderId, undefined, {
            promotePaidDraft: true,
          });
        },
        { isolationLevel: 'Serializable', timeout: 10_000 },
      );
    } catch (err) {
      throwIfSerializationConflict(
        err,
        translateError('err.invoice.concurrentRefreshConflict', getLocale()),
      );
    }

    return this.findOne(orgId, existing.id);
  }

  async remove(orgId: string, id: string): Promise<void> {
    // Narrow tenant guard — потрібен лише `status` для business-check.
    const inv = await this.prisma.invoice.findFirst({
      where: { id, orgId, deletedAt: null },
      select: { status: true },
    });
    if (!inv) throw new NotFoundException(translateError('err.invoice.notFound', getLocale()));
    if (inv.status !== InvoiceStatus.DRAFT)
      throw new BadRequestException(translateError('err.invoice.onlyDraftDeletable', getLocale()));
    // Race-safe: updateMany з повним compound where (id+orgId+deletedAt:null)
    // блокує double-delete race.
    await this.prisma.invoice.updateMany({
      where: { id, orgId, deletedAt: null },
      data: { deletedAt: new Date() },
    });
  }

  private toDto(
    inv: {
      id: string;
      orgId: string;
      number: string;
      status: InvoiceStatus;
      counterpartyId: string;
      workOrderId: string | null;
      amount: Prisma.Decimal;
      paidAmount?: Prisma.Decimal | null;
      totalWithoutVat: Prisma.Decimal;
      totalVat: Prisma.Decimal;
      totalWithVat: Prisma.Decimal;
      currencyId?: string | null;
      totalAmountBase?: Prisma.Decimal | null;
      rateUsed?: Prisma.Decimal | null;
      currency?: { code: string } | null;
      invoiceType: string;
      notes: string | null;
      dueDate: Date | null;
      documentDate?: Date | null;
      createdAt: Date;
      updatedAt: Date;
      deletedAt?: Date | null;
      counterparty: {
        firstName: string | null;
        lastName: string | null;
        companyName: string | null;
      } | null;
      workOrder: { number: string } | null;
      payments?: Array<{ amount: Prisma.Decimal }>;
      lines?: Array<{
        id: string;
        invoiceId: string;
        goodId: string | null;
        workId: string | null;
        description: string;
        quantity: number;
        unitPrice: Prisma.Decimal;
        vatRate: Prisma.Decimal;
        priceWithoutVat: Prisma.Decimal;
        vatAmount: Prisma.Decimal;
        priceWithVat: Prisma.Decimal;
        sortOrder: number;
        unitOfMeasureId?: string | null;
        createdAt: Date;
        unitOfMeasure?: { shortName: string } | null;
      }>;
    },
    includeLines = false,
    uoms?: Map<string, LineUoM>,
  ): InvoiceResponseDto {
    const cp = inv.counterparty;
    const counterpartyName =
      cp?.companyName ?? [cp?.lastName, cp?.firstName].filter(Boolean).join(' ');
    // paidAmount — авторитетна колонка (оновлюється транзакційно при кожному платежі/ручному
    // PAID). Фолбек на суму payments лише якщо колонки немає у вибірці (старий шлях).
    const paidAmount =
      inv.paidAmount != null
        ? Number(inv.paidAmount)
        : inv.payments
          ? inv.payments.reduce((s, p) => s + Number(p.amount), 0)
          : undefined;
    return {
      id: inv.id,
      orgId: inv.orgId,
      number: inv.number,
      status: inv.status,
      counterpartyId: inv.counterpartyId,
      counterpartyName,
      workOrderId: inv.workOrderId ?? null,
      workOrderNumber: inv.workOrder?.number ?? null,
      amount: Number(inv.amount),
      totalWithoutVat: Number(inv.totalWithoutVat),
      totalVat: Number(inv.totalVat),
      totalWithVat: Number(inv.totalWithVat),
      currencyId: inv.currencyId ?? null,
      currencyCode: inv.currency?.code ?? null,
      totalAmountBase: inv.totalAmountBase != null ? Number(inv.totalAmountBase) : null,
      rateUsed: inv.rateUsed != null ? Number(inv.rateUsed) : null,
      invoiceType: inv.invoiceType,
      notes: inv.notes,
      dueDate: inv.dueDate instanceof Date ? inv.dueDate.toISOString() : (inv.dueDate ?? null),
      documentDate: inv.documentDate ? inv.documentDate.toISOString().slice(0, 10) : null,
      ...(paidAmount !== undefined ? { paidAmount } : {}),
      ...(includeLines && inv.lines ? { lines: inv.lines.map(l => this.toLineDto(l, uoms)) } : {}),
      createdAt: inv.createdAt instanceof Date ? inv.createdAt.toISOString() : inv.createdAt,
      updatedAt: inv.updatedAt instanceof Date ? inv.updatedAt.toISOString() : inv.updatedAt,
      deletedAt:
        inv.deletedAt instanceof Date ? inv.deletedAt.toISOString() : (inv.deletedAt ?? null),
    };
  }

  async generatePdf(orgId: string, id: string): Promise<Buffer> {
    const [inv, org] = await Promise.all([
      this.prisma.invoice.findFirst({
        where: { id, orgId, deletedAt: null },
        // PDF select narrow: тягнемо ЛИШЕ поля що реально рендеряться у docDef.
        // Не використовуються в PDF (раніше over-fetched через include): id/orgId/branchId/cashRegisterId/
        // counterpartyName(parent), counterparty.id/orgId/sync*; lines.id/invoiceId/goodId/workId/sortOrder/
        // priceWithoutVat/vatAmount, good.unit/unitOfMeasure.coefficient (PDF використовує лише shortName).
        select: {
          number: true,
          // Дата друкованого рахунку — дата документа (як у списку й у секції рахунку наряду),
          // а не мітка створення запису: заднім числом виставлений рахунок інакше мав би «сьогодні».
          documentDate: true,
          dueDate: true,
          totalWithoutVat: true,
          totalVat: true,
          totalWithVat: true,
          // Валюта рахунку — біля сум друкованого рахунку (Bug #865).
          currency: { select: { code: true } },
          counterparty: {
            select: {
              firstName: true,
              lastName: true,
              companyName: true,
              phone: true,
              edrpou: true,
            },
          },
          lines: {
            orderBy: INVOICE_LINE_ORDER,
            take: 500,
            select: {
              description: true,
              quantity: true,
              unitPrice: true,
              vatRate: true,
              priceWithVat: true,
              workId: true,
              // Одиниця рядка (як у наряді), інакше базова одиниця товару (Bug #868), робота — «год».
              unitOfMeasure: { select: { shortName: true } },
              good: {
                select: {
                  unit: true,
                  unitOfMeasure: { select: { shortName: true } },
                },
              },
            },
          },
        },
      }),
      this.orgPrintInfo.get(orgId),
    ]);
    if (!inv) throw new NotFoundException(translateError('err.invoice.notFound', getLocale()));

    const cp = inv.counterparty;
    // `companyName ?? [...].join(' ') ?? ''` had dead `?? ''` (join always returns string),
    // and failed when companyName='' (non-nullish → never reached lastName/firstName).
    // formatPersonName(...) || '' correctly handles companyName=null/undefined/''.
    const counterpartyName = formatPersonName(cp?.lastName, cp?.firstName, cp?.companyName) || '';

    return this.pdf.generateInvoicePdf({
      org,
      counterparty: { name: counterpartyName, phone: cp?.phone, edrpou: cp?.edrpou },
      number: inv.number,
      date: inv.documentDate,
      dueDate: inv.dueDate,
      lines: (inv.lines ?? []).map(l => ({
        description: l.description,
        quantity: l.quantity,
        unit:
          l.unitOfMeasure?.shortName ??
          l.good?.unitOfMeasure?.shortName ??
          l.good?.unit ??
          (l.workId ? WORK_UNIT_SHORT_NAME : 'шт'),
        unitPrice: Number(l.unitPrice),
        vatRate: Number(l.vatRate),
        total: Number(l.priceWithVat),
      })),
      subtotal: Number(inv.totalWithoutVat),
      vatTotal: Number(inv.totalVat),
      grandTotal: Number(inv.totalWithVat),
      currencyCode: inv.currency?.code,
    });
  }

  /** Коефіцієнти одиниць рядків: пара (товар, одиниця рядка) → GoodUoM, одним запитом. */
  private async lineUoMs(
    orgId: string,
    lines: { goodId: string | null; unitOfMeasureId?: string | null }[] | undefined,
  ): Promise<Map<string, LineUoM>> {
    // Точні пари (товар, одиниця), без повторів: `goodId IN … AND unitOfMeasureId IN …` тягнув би
    // перехресні пари, і `take` за кількістю пар тоді міг би відрізати потрібну.
    const pairs = new Map<string, { goodId: string; unitOfMeasureId: string }>();
    for (const l of lines ?? []) {
      if (l.goodId && l.unitOfMeasureId)
        pairs.set(`${l.goodId}|${l.unitOfMeasureId}`, {
          goodId: l.goodId,
          unitOfMeasureId: l.unitOfMeasureId,
        });
    }
    const map = new Map<string, LineUoM>();
    if (pairs.size === 0) return map;
    const rows = await this.prisma.goodUoM.findMany({
      // @@unique([orgId, goodId, unitOfMeasureId]) — на пару не більше одного рядка.
      where: { orgId, OR: [...pairs.values()] },
      take: pairs.size,
      select: {
        goodId: true,
        unitOfMeasureId: true,
        coefficient: true,
        unitOfMeasure: { select: { shortName: true } },
      },
    });
    for (const r of rows) map.set(`${r.goodId}|${r.unitOfMeasureId}`, r);
    return map;
  }

  private toLineDto(
    l: {
      id: string;
      invoiceId: string;
      goodId: string | null;
      workId: string | null;
      description: string;
      quantity: number;
      unitPrice: Prisma.Decimal;
      vatRate: Prisma.Decimal;
      priceWithoutVat: Prisma.Decimal;
      vatAmount: Prisma.Decimal;
      priceWithVat: Prisma.Decimal;
      sortOrder: number;
      unitOfMeasureId?: string | null;
      createdAt: Date;
      good?: {
        unit: string;
        unitOfMeasure: { shortName: string; coefficient: number } | null;
      } | null;
      unitOfMeasure?: { shortName: string } | null;
      goodUoM?: LineUoM | null;
    },
    uoms?: Map<string, LineUoM>,
  ): InvoiceLineResponseDto {
    const selectedUoM =
      l.goodUoM ??
      (l.goodId && l.unitOfMeasureId ? uoms?.get(`${l.goodId}|${l.unitOfMeasureId}`) : undefined);
    const baseUoM = l.good?.unitOfMeasure;
    return {
      id: l.id,
      invoiceId: l.invoiceId,
      goodId: l.goodId,
      workId: l.workId,
      description: l.description,
      unitOfMeasureId: l.unitOfMeasureId ?? null,
      unitShortName:
        selectedUoM?.unitOfMeasure.shortName ??
        l.unitOfMeasure?.shortName ??
        baseUoM?.shortName ??
        l.good?.unit ??
        (l.workId ? WORK_UNIT_SHORT_NAME : undefined),
      // safeCoeff() catches legacy/seed coefficient=0 — множник display↔base (qty_base = qty * coefficient).
      coefficient: safeCoeff(selectedUoM?.coefficient ?? baseUoM?.coefficient),
      quantity: l.quantity,
      unitPrice: Number(l.unitPrice),
      vatRate: Number(l.vatRate),
      priceWithoutVat: Number(l.priceWithoutVat),
      vatAmount: Number(l.vatAmount),
      priceWithVat: Number(l.priceWithVat),
      sortOrder: l.sortOrder,
      createdAt: l.createdAt instanceof Date ? l.createdAt.toISOString() : l.createdAt,
    };
  }

  // ─── Linked Documents ──────────────────────────────────

  async getLinkedDocuments(orgId: string, invoiceId: string) {
    // Один preload щоб дістати workOrderId/counterpartyId (потрібні для двох з трьох
    // секцій). Якщо рахунку немає (або чужий orgId) — повертаємо порожні секції без throw
    // (дзеркало WorkOrdersService.getLinkedDocuments — семантика "нема зв'язків").
    // BR-WO-012: видалений рахунок відкривається на перегляд — без фільтра `deletedAt`.
    const invoice = await this.prisma.invoice.findFirst({
      where: { id: invoiceId, orgId },
      select: { workOrderId: true, counterpartyId: true },
    });
    if (!invoice) {
      return { workOrder: [], payments: [], counterparty: [] };
    }

    // §3.2/§7.1: take: N — захист від OOM при патологічних обсягах (десятки часткових оплат).
    const TAKE = 500;
    const [workOrder, payments, counterparty] = await Promise.all([
      invoice.workOrderId
        ? this.prisma.workOrder.findFirst({
            where: { id: invoice.workOrderId, orgId, deletedAt: null },
            select: { id: true, number: true, status: true },
          })
        : Promise.resolve(null),
      // Payment — append-only модель без deletedAt (schema.prisma: model Payment).
      // Сторновані оплати показуємо з позначкою `reversedAt` (BR-CASH-024), не ховаємо.
      this.prisma.payment.findMany({
        where: { invoiceId, orgId },
        select: LINKED_PAYMENT_SELECT,
        orderBy: { createdAt: 'desc' },
        take: TAKE,
      }),
      this.prisma.counterparty.findFirst({
        where: { id: invoice.counterpartyId, orgId, deletedAt: null },
        select: {
          id: true,
          firstName: true,
          lastName: true,
          companyName: true,
          phone: true,
        },
      }),
    ]);

    // §13 API Contract: Prisma Decimal → number у DTO.
    return {
      workOrder: workOrder ? [workOrder] : [],
      // BR-PAY-024: ознаки «онлайн-оплата QR» і «лежить у касі» замість id наміру й каси.
      payments: await toLinkedPaymentRows(this.prisma, orgId, payments),
      counterparty: counterparty ? [counterparty] : [],
    };
  }

  async getLinkedCounts(orgId: string, ids: string[]) {
    if (!ids.length) return {};

    const [invoices, payments] = await Promise.all([
      // workOrder + counterparty присутність: 1 findMany на всі id.
      // BR-WO-012: видалений рахунок (список із «Показати видалені») — лічильник як у панелі.
      this.prisma.invoice.findMany({
        where: { id: { in: ids }, orgId },
        select: { id: true, workOrderId: true, counterpartyId: true },
      }),
      // payments — groupBy по invoiceId (Payment без deletedAt).
      this.prisma.payment.groupBy({
        by: ['invoiceId'],
        where: { invoiceId: { in: ids }, orgId },
        _count: { id: true },
      }),
    ]);

    // Bug #A: count має відповідати detail (getLinkedDocuments фільтрує deletedAt:null).
    // Наявність FK ≠ наявність живого запису: контрагента можна soft-delete-нути поки
    // на нього посилається PAID-рахунок (delete-guard блокує лише відкриті рахунки).
    // Без цієї перевірки badge показував би «1 контрагент», а панель — порожню секцію.
    // workOrder-ів у списку рахунків мало посилань → одна findMany на живі workOrderId.
    const woIds = uniqueDefinedIds(invoices.map(i => i.workOrderId));
    const cpIds = uniqueDefinedIds(invoices.map(i => i.counterpartyId));
    const [liveWo, liveCp] = await Promise.all([
      woIds.length
        ? this.prisma.workOrder.findMany({
            where: { id: { in: woIds }, orgId, deletedAt: null },
            select: { id: true },
          })
        : Promise.resolve([]),
      cpIds.length
        ? this.prisma.counterparty.findMany({
            where: { id: { in: cpIds }, orgId, deletedAt: null },
            select: { id: true },
          })
        : Promise.resolve([]),
    ]);
    const liveWoSet = new Set(liveWo.map(w => w.id));
    const liveCpSet = new Set(liveCp.map(c => c.id));

    const result = initCountsMap(ids, ['workOrder', 'payments', 'counterparty'] as const);
    invoices.forEach(inv => {
      const bucket = result[inv.id];
      if (!bucket) return;
      bucket.workOrder = inv.workOrderId && liveWoSet.has(inv.workOrderId) ? 1 : 0;
      bucket.counterparty = inv.counterpartyId && liveCpSet.has(inv.counterpartyId) ? 1 : 0;
    });
    payments.forEach(r => {
      if (r.invoiceId && result[r.invoiceId]) result[r.invoiceId].payments = r._count.id;
    });
    return result;
  }
}
