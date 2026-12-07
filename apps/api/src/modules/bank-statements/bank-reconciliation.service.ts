import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  Prisma,
  BankTransactionDirection,
  BankTransactionMatchType,
  BankTransactionSource,
  CounterpartyType,
} from '@prisma/client';
import { kyivTodayYmd, TRANSACTION_TIMEOUT_MS, translateError } from '@sto/shared';
import { getLocale } from '../../common/tenant/tenant-context';
import { assertCounterpartyRole } from '../../common/utils/counterparty-role';
import { dateOnlyRangeFilter, isCalendarDate } from '../../common/utils/kyiv-date';
import { searchContains } from '../../common/utils/like-pattern';
import { formatMoneyForMessage } from '../../common/utils/money';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { CashService } from '../cash/cash.service';
import { ExchangeRatesService } from '../exchange-rates/exchange-rates.service';
import {
  PaymentsService,
  type CreatedPayment,
  type PreparedPayment,
} from '../payments/payments.service';
import type { PaymentSettlementType } from '../payments/payments.dto';
import { SettlementsService } from '../settlements/settlements.service';
import {
  SupplierPaymentsService,
  type PreparedSupplierPayment,
} from '../supplier-payments/supplier-payments.service';
import {
  NO_OUTGOING_LINKS,
  assertOutgoingDirection,
  resolveOutgoingPlan,
  type OutgoingPlan,
  type OutgoingRow,
} from './bank-outgoing-refs';
import {
  CANDIDATE_LIMIT,
  candidateWindow,
  isLinkable,
  linkableWhere,
  paymentLabel,
  rowsWithExactCandidate,
  sameMoney,
  withoutCashDesk,
} from './bank-payment-link';
import { extractDocumentNumberCandidates, parsePurpose } from './purpose-parser';
import {
  ApplyImportDto,
  type ApplyImportResultDto,
  BANK_TX_AMOUNT_MAX,
  BANK_TX_IN_MATCH_TYPES,
  BankTransactionAllocationDto,
  BankTransactionResponseDto,
  type BankTxInMatchType,
  type BankTxOutMatchType,
  CreateBankTransactionDto,
  ReconcileTransactionDto,
  SupplierPaymentCandidateDto,
  UnreconcileTransactionDto,
  IgnoreTransactionDto,
  ListQueryDto,
  MatchTransactionDto,
  PaginatedBankTransactionsDto,
  PaymentCandidateDto,
  PaymentCandidatesQueryDto,
  PreviewCandidateDto,
  PreviewMatchReason,
  PreviewMatchStatus,
  PreviewRowDto,
  type SkippedImportRowDto,
  isInAllocationType,
  toBankTransactionResponseDto,
} from './bank-statement.dto';

/** Сира транзакція для резолву/імпорту (мінімум полів для авто-матчу). */
export interface RawTx {
  externalId: string;
  operationDate: Date;
  /** BR-BANK-017: напрям рядка; не задано — вхідний. */
  direction?: BankTransactionDirection;
  /** Завжди > 0: знак у базі не зберігається, напрям — у `direction`. */
  amount: number;
  payerName?: string | null;
  payerIban?: string | null;
  payerEdrpou?: string | null;
  purpose?: string | null;
  rawData?: Prisma.InputJsonValue;
}

/** Результат авто-матчу однієї транзакції. */
export interface MatchResult {
  status: PreviewMatchStatus;
  counterpartyId?: string;
  counterpartyName?: string;
  matchType?: BankTransactionMatchType;
  invoiceId?: string;
  confidence?: number;
  reason?: PreviewMatchReason;
  candidates: PreviewCandidateDto[];
}

/** Нормалізація IBAN для порівняння: upper-case + прибрати всі пробіли. */
function normalizeIban(iban: string | null | undefined): string | null {
  if (!iban) return null;
  const norm = iban.toUpperCase().replace(/\s+/g, '');
  return norm.length > 0 ? norm : null;
}

/** Ім'я контрагента для UI (компанія → прізвище+ім'я → '—'). */
function counterpartyName(cp: {
  companyName: string | null;
  firstName: string | null;
  lastName: string | null;
}): string {
  if (cp.companyName) return cp.companyName;
  const parts = [cp.lastName, cp.firstName].filter(Boolean);
  return parts.length ? parts.join(' ') : '—';
}

/** Календарний день `@db.Date`-значення як `YYYY-MM-DD`. */
const ymdOf = (d: Date): string => d.toISOString().slice(0, 10);

/**
 * Підказка виду рознесення для знайденого контрагента. Вхідний рядок — `SERVICE` (BR-BANK-004),
 * а від контрагента лише з роллю постачальника — `SUPPLIER_REFUND_IN` (BR-BANK-048): оплату
 * клієнта йому не рознести (BR-BANK-045). Вихідний — `SUPPLIER_PAYMENT`, лише якщо контрагент має
 * роль постачальника (BR-BANK-036); для клієнта підказки немає: повернення це чи щось інше — з
 * виписки не видно.
 */
function hintMatchType(
  direction: BankTransactionDirection,
  type: CounterpartyType,
): BankTransactionMatchType | undefined {
  if (direction === 'IN') return type === 'SUPPLIER' ? 'SUPPLIER_REFUND_IN' : 'SERVICE';
  return type === 'SUPPLIER' || type === 'BOTH' ? 'SUPPLIER_PAYMENT' : undefined;
}

/**
 * BR-BANK-002: ключ транзакції банку в межах рахунку — `externalId` і напрям (унікальний індекс
 * `orgId + bankAccountId + externalId + direction`). Той самий `externalId` з іншим напрямом — інша
 * транзакція. Ключ мапи авто-матчу (`resolveBatch`), дедупу прев'ю й пропущених дублів імпорту.
 */
export const bankTxKey = (externalId: string, direction: BankTransactionDirection): string =>
  `${direction}|${externalId}`;

/** Ключ «імовірного ручного дубля»: дата + сума + напрям у межах одного рахунку (BR-BANK-037). */
const manualDuplicateKey = (
  date: Date,
  amount: Prisma.Decimal | number,
  direction: BankTransactionDirection,
): string => `${ymdOf(date)}|${Number(amount).toFixed(2)}|${direction}`;

/**
 * Join-и підписів рядка для списку й відповідей рознесення — один запит, без N+1.
 * Форма збігається з тим, що читає `toBankTransactionResponseDto`.
 */
const BANK_TX_INCLUDE = {
  bankAccount: {
    select: { name: true, ibanUA: true, currency: { select: { code: true } } },
  },
  counterparty: { select: { companyName: true, firstName: true, lastName: true } },
  // Походження оплати — ознака «створена з цього рядка» (BR-BANK-039) для вікна скасування.
  supplierPayment: { select: { number: true, originBankTransactionId: true } },
  expenseCategory: { select: { name: true } },
  payrollPeriod: { select: { periodStart: true, periodEnd: true } },
  employee: { select: { firstName: true, lastName: true } },
  transferBankAccount: { select: { name: true } },
  // PAYMENT_LINK (BR-BANK-050): «Оплат: N · комісія X» у рядку списку.
  _count: { select: { settledPayments: true } },
} satisfies Prisma.BankTransactionInclude;

/** Стан рядка після скасування рознесення / відкату: без виду, посилань і позначки «хто розніс». */
const UNMATCHED_STATE = {
  status: 'UNMATCHED',
  matchedType: null,
  ...NO_OUTGOING_LINKS,
  cashOperationId: null,
  feeAmount: null,
  matchedAt: null,
  matchedBy: null,
} satisfies Prisma.BankTransactionUpdateManyMutationInput &
  Prisma.BankTransactionUncheckedUpdateManyInput;

/** BR-BANK-041: що зробити з рядком, внесеним разом із рознесенням (усе вже перевірено). */
type AllocationPlan =
  | { kind: 'INCOMING'; match: IncomingMatch }
  | { kind: 'OUTGOING'; type: BankTxOutMatchType; plan: OutgoingPlan };

type NewSupplierPaymentPlan = Extract<OutgoingPlan, { kind: 'NEW_SUPPLIER_PAYMENT' }>;

/**
 * План, готовий до запису в транзакції: нова оплата постачальнику — з уже перевіреною оплатою
 * (`prepareCreateAndConfirm`: постачальник, замовлення, курс на дату операції), решта — як є.
 */
type ReadyOutgoingPlan =
  | Exclude<OutgoingPlan, { kind: 'NEW_SUPPLIER_PAYMENT' }>
  | (NewSupplierPaymentPlan & { prepared: PreparedSupplierPayment });

/** Поля рядка, з яких береться оплата (сума й рахунок — з рядка, ніколи з запиту, BR-BANK-008). */
interface PaymentSourceRow {
  amount: Prisma.Decimal | number;
  bankAccountId: string;
}

/** Рознесення вхідного рядка, що СТВОРЮЄ оплату клієнта (BR-BANK-008…010): контрагент обов'язковий. */
interface IncomingMatch {
  type: BankTxInMatchType;
  counterpartyId: string;
  invoiceId?: string;
}

/** Поля ручного рядка до вставки — з них же рознесення бере суму, валюту й дату. */
type ManualRowData = Prisma.BankTransactionUncheckedCreateInput & {
  currencyId: string;
  amount: number;
  operationDate: Date;
};

function isInMatchType(type: BankTransactionMatchType | null): boolean {
  return type != null && (BANK_TX_IN_MATCH_TYPES as readonly string[]).includes(type);
}

@Injectable()
export class BankReconciliationService {
  private readonly logger = new Logger(BankReconciliationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly exchangeRates: ExchangeRatesService,
    private readonly payments: PaymentsService,
    private readonly settlements: SettlementsService,
    private readonly cash: CashService,
    private readonly supplierPayments: SupplierPaymentsService,
    private readonly audit: AuditService,
  ) {}

  /**
   * BULK авто-матч батчу транзакцій БЕЗ N+1 (макс. 5 findMany на весь батч незалежно від розміру).
   * Пріоритет: (а) payerIban exact-1 → matched 1.0 'iban'; (б) payerEdrpou exact-1 → matched 0.9
   * 'edrpou'; (в) purpose → matched 0.7 'purpose': вхідний рядок — Invoice/WorkOrder за номером,
   * вихідний — PurchaseOrder за номером (BR-BANK-036); інакше notFound.
   * >1 збіг на будь-якому кроці → ambiguous з кандидатами. Повертає Map<bankTxKey, MatchResult>.
   * Для вихідного рядка це лише ПІДКАЗКА: вид — `SUPPLIER_PAYMENT` для постачальника, інакше без виду.
   * Ключ мапи — `bankTxKey(externalId, direction)` (BR-BANK-002).
   */
  async resolveBatch(orgId: string, txs: RawTx[]): Promise<Map<string, MatchResult>> {
    const result = new Map<string, MatchResult>();
    if (txs.length === 0) return result;
    // BR-BANK-002: транзакція банку — externalId І напрям; той самий externalId з іншим напрямом —
    // окремий рядок зі своїм матчем.
    const keyOf = (t: RawTx): string => bankTxKey(t.externalId, t.direction ?? 'IN');
    const directionByTx = new Map(txs.map(t => [keyOf(t), t.direction ?? 'IN'] as const));
    const directionOf = (key: string): BankTransactionDirection => directionByTx.get(key) ?? 'IN';

    // Ті, що ще не розв'язані (проходять далі по каскаду ознак).
    const unresolved = new Set(txs.map(keyOf));
    const markResolved = (key: string, r: MatchResult) => {
      result.set(key, r);
      unresolved.delete(key);
    };

    // ── (а) IBAN ──────────────────────────────────────────────────────────────
    const ibanByTx = new Map<string, string>(); // bankTxKey → normIban
    for (const t of txs) {
      const norm = normalizeIban(t.payerIban);
      if (norm) ibanByTx.set(keyOf(t), norm);
    }
    const uniqueIbans = Array.from(new Set(ibanByTx.values()));
    if (uniqueIbans.length) {
      const cps = await this.prisma.counterparty.findMany({
        where: { orgId, deletedAt: null, iban: { in: uniqueIbans } },
        select: {
          id: true,
          iban: true,
          type: true,
          companyName: true,
          firstName: true,
          lastName: true,
        },
      });
      // Групуємо за нормалізованим IBAN (у БД можуть бути з пробілами → нормалізуємо ключ).
      const byIban = new Map<string, typeof cps>();
      for (const cp of cps) {
        const key = normalizeIban(cp.iban);
        if (!key) continue;
        const arr = byIban.get(key);
        if (arr) arr.push(cp);
        else byIban.set(key, [cp]);
      }
      for (const t of txs) {
        if (!unresolved.has(keyOf(t))) continue;
        const norm = ibanByTx.get(keyOf(t));
        if (!norm) continue;
        const matches = byIban.get(norm) ?? [];
        if (matches.length === 1) {
          const cp = matches[0];
          markResolved(keyOf(t), {
            status: 'matched',
            counterpartyId: cp.id,
            counterpartyName: counterpartyName(cp),
            matchType: hintMatchType(directionOf(keyOf(t)), cp.type),
            confidence: 1,
            reason: 'iban',
            candidates: [],
          });
        } else if (matches.length > 1) {
          markResolved(keyOf(t), {
            status: 'ambiguous',
            reason: 'iban',
            candidates: matches.map(cp => ({
              counterpartyId: cp.id,
              counterpartyName: counterpartyName(cp),
            })),
          });
        }
      }
    }

    // ── (б) ЄДРПОУ ────────────────────────────────────────────────────────────
    const edrpouByTx = new Map<string, string>();
    for (const t of txs) {
      if (!unresolved.has(keyOf(t))) continue;
      const e = t.payerEdrpou?.trim();
      if (e) edrpouByTx.set(keyOf(t), e);
    }
    const uniqueEdrpou = Array.from(new Set(edrpouByTx.values()));
    if (uniqueEdrpou.length) {
      const cps = await this.prisma.counterparty.findMany({
        where: { orgId, deletedAt: null, edrpou: { in: uniqueEdrpou } },
        select: {
          id: true,
          edrpou: true,
          type: true,
          companyName: true,
          firstName: true,
          lastName: true,
        },
      });
      const byEdrpou = new Map<string, typeof cps>();
      for (const cp of cps) {
        const key = cp.edrpou?.trim();
        if (!key) continue;
        const arr = byEdrpou.get(key);
        if (arr) arr.push(cp);
        else byEdrpou.set(key, [cp]);
      }
      for (const [key, edrpou] of edrpouByTx) {
        if (!unresolved.has(key)) continue;
        const matches = byEdrpou.get(edrpou) ?? [];
        if (matches.length === 1) {
          const cp = matches[0];
          markResolved(key, {
            status: 'matched',
            counterpartyId: cp.id,
            counterpartyName: counterpartyName(cp),
            matchType: hintMatchType(directionOf(key), cp.type),
            confidence: 0.9,
            reason: 'edrpou',
            candidates: [],
          });
        } else if (matches.length > 1) {
          markResolved(key, {
            status: 'ambiguous',
            reason: 'edrpou',
            candidates: matches.map(cp => ({
              counterpartyId: cp.id,
              counterpartyName: counterpartyName(cp),
            })),
          });
        }
      }
    }

    // ── (в) purpose → Invoice / WorkOrder (вхідні) | PurchaseOrder (вихідні) ───────────────
    const parsedByTx = new Map<string, ReturnType<typeof parsePurpose>>();
    const poCandidatesByTx = new Map<string, string[]>();
    const invoiceNumbers = new Set<string>();
    const workOrderNumbers = new Set<string>();
    const purchaseOrderNumbers = new Set<string>();
    for (const t of txs) {
      if (!unresolved.has(keyOf(t))) continue;
      if (directionOf(keyOf(t)) === 'OUT') {
        const candidates = extractDocumentNumberCandidates(t.purpose);
        poCandidatesByTx.set(keyOf(t), candidates);
        for (const c of candidates) purchaseOrderNumbers.add(c);
        continue;
      }
      const parsed = parsePurpose(t.purpose);
      parsedByTx.set(keyOf(t), parsed);
      if (parsed.invoiceNumber) invoiceNumbers.add(parsed.invoiceNumber);
      if (parsed.workOrderNumber) workOrderNumbers.add(parsed.workOrderNumber);
    }

    const [invoices, workOrders, purchaseOrders] = await Promise.all([
      invoiceNumbers.size
        ? this.prisma.invoice.findMany({
            where: { orgId, deletedAt: null, number: { in: Array.from(invoiceNumbers) } },
            select: {
              id: true,
              number: true,
              counterpartyId: true,
              counterparty: {
                select: { companyName: true, firstName: true, lastName: true },
              },
            },
          })
        : Promise.resolve([]),
      workOrderNumbers.size
        ? this.prisma.workOrder.findMany({
            where: { orgId, deletedAt: null, number: { in: Array.from(workOrderNumbers) } },
            select: {
              id: true,
              number: true,
              counterpartyId: true,
              counterparty: {
                select: { companyName: true, firstName: true, lastName: true },
              },
            },
          })
        : Promise.resolve([]),
      purchaseOrderNumbers.size
        ? this.prisma.purchaseOrder.findMany({
            where: {
              orgId,
              deletedAt: null,
              number: { in: Array.from(purchaseOrderNumbers) },
              supplier: { deletedAt: null },
            },
            select: {
              number: true,
              supplierId: true,
              supplier: {
                select: { type: true, companyName: true, firstName: true, lastName: true },
              },
            },
          })
        : Promise.resolve([]),
    ]);
    const invByNumber = new Map(invoices.map(i => [i.number, i]));
    const woByNumber = new Map(workOrders.map(w => [w.number, w]));
    const poByNumber = new Map(purchaseOrders.map(p => [p.number, p]));

    for (const t of txs) {
      if (!unresolved.has(keyOf(t))) continue;
      const poCandidates = poCandidatesByTx.get(keyOf(t));
      if (poCandidates) {
        // Постачальники замовлень, чиї номери згадано в призначенні (один постачальник — один раз).
        const suppliers = new Map<string, (typeof purchaseOrders)[number]>();
        for (const number of poCandidates) {
          const po = poByNumber.get(number);
          if (po) suppliers.set(po.supplierId, po);
        }
        const found = Array.from(suppliers.values());
        if (found.length === 1) {
          const po = found[0];
          markResolved(keyOf(t), {
            status: 'matched',
            counterpartyId: po.supplierId,
            counterpartyName: counterpartyName(po.supplier),
            matchType: hintMatchType('OUT', po.supplier.type),
            confidence: 0.7,
            reason: 'purpose',
            candidates: [],
          });
        } else if (found.length > 1) {
          markResolved(keyOf(t), {
            status: 'ambiguous',
            reason: 'purpose',
            candidates: found.map(po => ({
              counterpartyId: po.supplierId,
              counterpartyName: counterpartyName(po.supplier),
            })),
          });
        } else {
          markResolved(keyOf(t), { status: 'notFound', candidates: [] });
        }
        continue;
      }
      const parsed = parsedByTx.get(keyOf(t));
      if (!parsed) {
        markResolved(keyOf(t), { status: 'notFound', candidates: [] });
        continue;
      }
      const inv = parsed.invoiceNumber ? invByNumber.get(parsed.invoiceNumber) : undefined;
      if (inv?.counterpartyId) {
        markResolved(keyOf(t), {
          status: 'matched',
          counterpartyId: inv.counterpartyId,
          counterpartyName: counterpartyName(inv.counterparty),
          matchType: 'INVOICE',
          invoiceId: inv.id,
          confidence: 0.7,
          reason: 'purpose',
          candidates: [],
        });
        continue;
      }
      const wo = parsed.workOrderNumber ? woByNumber.get(parsed.workOrderNumber) : undefined;
      if (wo?.counterpartyId) {
        markResolved(keyOf(t), {
          status: 'matched',
          counterpartyId: wo.counterpartyId,
          counterpartyName: counterpartyName(wo.counterparty),
          matchType: 'SERVICE',
          confidence: 0.7,
          reason: 'purpose',
          candidates: [],
        });
        continue;
      }
      markResolved(keyOf(t), { status: 'notFound', candidates: [] });
    }

    return result;
  }

  /**
   * Прев'ю імпорту виписки: авто-матч (resolveBatch) + дедуп-check проти вже наявних BankTransaction
   * за ключем externalId + напрям (bulk, BR-BANK-002). Нічого не пише. Наявний ключ →
   * matchStatus='duplicate'.
   */
  async previewImport(
    orgId: string,
    bankAccountId: string,
    rows: RawTx[],
  ): Promise<PreviewRowDto[]> {
    const matches = await this.resolveBatch(orgId, rows);

    // Два запити на батч (паралельно), обидва — лише у своєму рахунку:
    //  - дедуп: які externalId + напрям уже імпортовано (разом із видаленими — унікальний ключ їх
    //    теж тримає);
    //  - BR-BANK-037: внесені ВРУЧНУ живі рядки на дати батчу — у них інший externalId
    //    (`MANUAL-…`), тож ключ ідемпотентності такий дубль не ловить.
    const externalIds = Array.from(new Set(rows.map(r => r.externalId)));
    const dates = Array.from(new Set(rows.map(r => ymdOf(r.operationDate)))).map(
      d => new Date(`${d}T00:00:00.000Z`),
    );
    const [existing, manual] = rows.length
      ? await Promise.all([
          this.prisma.bankTransaction.findMany({
            where: { orgId, bankAccountId, externalId: { in: externalIds } },
            select: { externalId: true, direction: true },
          }),
          this.prisma.bankTransaction.findMany({
            where: {
              orgId,
              bankAccountId,
              deletedAt: null,
              source: 'MANUAL',
              operationDate: { in: dates },
            },
            select: { operationDate: true, amount: true, direction: true },
          }),
        ])
      : [[], []];
    const existingSet = new Set(existing.map(e => bankTxKey(e.externalId, e.direction)));
    const manualKeys = new Set(
      manual.map(e => manualDuplicateKey(e.operationDate, e.amount, e.direction)),
    );

    return rows.map((r, idx) => {
      const direction = r.direction ?? 'IN';
      const key = bankTxKey(r.externalId, direction);
      const m = matches.get(key);
      const isDuplicate = existingSet.has(key);
      const matchStatus: PreviewMatchStatus = isDuplicate ? 'duplicate' : (m?.status ?? 'notFound');
      return {
        rowIndex: idx,
        direction,
        possibleManualDuplicate: manualKeys.has(
          manualDuplicateKey(r.operationDate, r.amount, direction),
        ),
        operationDate:
          r.operationDate instanceof Date ? r.operationDate.toISOString() : r.operationDate,
        amount: r.amount,
        payerName: r.payerName ?? null,
        payerIban: r.payerIban ?? null,
        payerEdrpou: r.payerEdrpou ?? null,
        purpose: r.purpose ?? null,
        externalId: r.externalId,
        matchStatus,
        suggestedCounterpartyId: m?.counterpartyId ?? null,
        suggestedCounterpartyName: m?.counterpartyName ?? null,
        suggestedMatchType: m?.matchType ?? null,
        suggestedInvoiceId: m?.invoiceId ?? null,
        matchReason: m?.reason ?? null,
        matchConfidence: m?.confidence ?? null,
        candidates: m?.candidates ?? [],
      };
    });
  }

  /**
   * BR-BANK-042: еквівалент у базовій валюті мусить вміститися в `amountBase Decimal(12,2)`.
   * Сума рядка обмежена DTO (`BANK_TX_AMOUNT_MAX`), але валютна сума × курс може вийти за межу —
   * тоді БД відповідала 500 (`numeric field overflow`). Порівнюємо округлене до копійки — саме
   * так значення ляже в колонку.
   */
  private assertAmountBaseFits(amountBase: number): void {
    const stored = Math.round(Math.abs(amountBase) * 100) / 100;
    if (!Number.isFinite(stored) || stored > BANK_TX_AMOUNT_MAX) {
      throw new BadRequestException(
        translateError('err.bankStatement.amountBaseOverflow', getLocale()),
      );
    }
  }

  /**
   * Guarded-парс operationDate з ApplyRowDto (money-critical: визначає курс для amountBase).
   * Мірорить rollover-guard провайдерів/парсера: '2026-02-31' тихо перекочує у 03-02, 'garbage' →
   * Invalid Date. Приймаємо YYYY-MM-DD (компонентна звірка) та повний ISO з зоною/часом (нативний
   * парсер: V8 відкидає неможливі компоненти у NaN). Невалідне → 400 BadRequest.
   */
  private parseApplyRowDate(value: string): Date {
    const s = (value ?? '').trim();
    const isoDate = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
    if (isoDate) {
      const y = Number(isoDate[1]);
      const mo = Number(isoDate[2]) - 1;
      const day = Number(isoDate[3]);
      const d = new Date(Date.UTC(y, mo, day));
      if (
        !Number.isNaN(d.getTime()) &&
        d.getUTCFullYear() === y &&
        d.getUTCMonth() === mo &&
        d.getUTCDate() === day
      ) {
        return d;
      }
    } else if (/^\d{4}-\d{2}-\d{2}[T ]/.test(s)) {
      // Повний ISO з часом/зоною: неможливі компоненти → V8 дає NaN (не rollover).
      const d = new Date(s);
      if (!Number.isNaN(d.getTime())) return d;
    }
    throw new BadRequestException(
      translateError('err.bankStatement.invalidOperationDate', getLocale(), { value: s }),
    );
  }

  /** Наш банківський рахунок організації (невидалений) або 404 — спільне для імпорту й ручного внесення. */
  private async findBankAccountOrThrow(orgId: string, bankAccountId: string) {
    const bankAccount = await this.prisma.bankAccount.findFirst({
      where: { id: bankAccountId, orgId, deletedAt: null },
      select: { id: true, currencyId: true, ibanUA: true },
    });
    if (!bankAccount) {
      throw new NotFoundException(
        translateError('err.bankStatement.bankAccountNotFound', getLocale()),
      );
    }
    return bankAccount;
  }

  /**
   * Застосувати імпорт виписки: валідація рахунку + запис UNMATCHED-транзакцій зі skipDuplicates
   * (унікальний ключ externalId + напрям — ідемпотентність повторного імпорту, BR-BANK-002).
   * amountBase рахуємо по валюті рахунку на дату операції. Повертає `{created, skipped,
   * skippedRows}` — пропущені дублі поіменно (BR-BANK-049).
   */
  async applyImport(
    orgId: string,
    dto: ApplyImportDto,
    source: BankTransactionSource = 'FILE_IMPORT',
  ): Promise<ApplyImportResultDto> {
    const bankAccount = await this.findBankAccountOrThrow(orgId, dto.bankAccountId);
    const ownIban = normalizeIban(bankAccount.ibanUA);

    // Обчислюємо amountBase для кожного рядка (валюта = валюта рахунку) ДО транзакції — конвертація
    // читає курси (не мутує), тож поза $transaction (коротша транзакція, менше lock-hold).
    const prepared = await Promise.all(
      dto.rows.map(async row => {
        // MONEY-CRITICAL: operationDate визначає курс для amountBase (resolveBaseConversion).
        // ApplyRowDto.operationDate — лише @IsString (public POST import/apply), тож НЕ можна довіряти
        // нативному `new Date(...)`: '2026-02-31' тихо перекочує у 03-02 → неправильний курс, а
        // 'garbage' → Invalid Date → падіння на @db.Date. Той самий rollover-guard, що й у провайдерах
        // (privat24/parser). Невалідна дата → 400 (не тихе спотворення).
        const operationDate = this.parseApplyRowDate(row.operationDate);
        const conv = await this.exchangeRates.resolveBaseConversion(
          orgId,
          bankAccount.currencyId,
          operationDate,
          row.amount,
          true, // fallbackToLatest: імпорт виписки — документний потік
        );
        this.assertAmountBaseFits(conv.amountBase);
        // BR-BANK-020: payerIban — IBAN КОНТРАГЕНТА. Виписки часто мають колонку з нашим власним
        // рахунком; збережений як IBAN контрагента, він зводив би авто-матч до пошуку нас самих.
        const normIban = normalizeIban(row.payerIban);
        const iban = normIban && normIban === ownIban ? null : normIban;
        return {
          orgId,
          bankAccountId: bankAccount.id,
          direction: row.direction ?? ('IN' as const),
          amount: row.amount,
          currencyId: bankAccount.currencyId,
          amountBase: conv.amountBase,
          rateUsed: conv.rateUsed,
          operationDate,
          payerName: row.payerName ?? null,
          payerIban: iban,
          payerEdrpou: row.payerEdrpou?.trim() || null,
          purpose: row.purpose ?? null,
          externalId: row.externalId,
          source,
          status: 'UNMATCHED' as const,
          rawData: row.rawData ?? Prisma.JsonNull,
        };
      }),
    );

    // BR-BANK-049: повтор ключа в самому файлі — дубль першого входження, у запис не йде.
    const seen = new Set<string>();
    const unique: typeof prepared = [];
    const repeated = new Set<number>();
    prepared.forEach((row, idx) => {
      const key = bankTxKey(row.externalId, row.direction);
      if (seen.has(key)) repeated.add(idx);
      else {
        seen.add(key);
        unique.push(row);
      }
    });

    // Ключ, що вже є в рахунку (зокрема серед видалених), відкидає ON CONFLICT DO NOTHING;
    // які саме рядки записано — каже RETURNING, тож пропущені відомі поіменно навіть при гонці
    // двох імпортів того самого файла.
    const inserted = unique.length
      ? await this.prisma.$transaction(
          tx =>
            tx.bankTransaction.createManyAndReturn({
              data: unique,
              skipDuplicates: true,
              select: { externalId: true, direction: true },
            }),
          { timeout: TRANSACTION_TIMEOUT_MS },
        )
      : [];
    const insertedKeys = new Set(inserted.map(r => bankTxKey(r.externalId, r.direction)));

    const skippedRows: SkippedImportRowDto[] = [];
    prepared.forEach((row, idx) => {
      if (!repeated.has(idx) && insertedKeys.has(bankTxKey(row.externalId, row.direction))) return;
      skippedRows.push({
        externalId: row.externalId,
        operationDate: ymdOf(row.operationDate),
        amount: row.amount,
        direction: row.direction,
        payerName: row.payerName,
        purpose: row.purpose,
      });
    });

    return { created: inserted.length, skipped: skippedRows.length, skippedRows };
  }

  /** Список банк-транзакцій (пагінація, фільтр статусу). orderBy operationDate desc. */
  async list(orgId: string, query: ListQueryDto): Promise<PaginatedBankTransactionsDto> {
    const safeLimit = Math.min(Math.max(query.limit ?? 20, 1), 200);
    const safePage = Math.max(query.page ?? 1, 1);

    const where: Prisma.BankTransactionWhereInput = { orgId, deletedAt: null };
    if (query.status) where.status = query.status;
    if (query.direction) where.direction = query.direction;
    const operationDate = dateOnlyRangeFilter(query.dateFrom, query.dateTo);
    if (operationDate) where.operationDate = operationDate;
    const contains = searchContains(query.q);
    if (contains) {
      where.OR = [
        { payerName: contains },
        { purpose: contains },
        // IBAN зберігається нормалізованим (UPPERCASE, без пробілів — BR-BANK-006): шукаємо так само
        { payerIban: searchContains(query.q?.replace(/\s+/g, '')) },
        { payerEdrpou: contains },
      ];
    }

    const skip = (safePage - 1) * safeLimit;
    const [items, total] = await Promise.all([
      this.prisma.bankTransaction.findMany({
        where,
        skip,
        take: safeLimit,
        orderBy: { operationDate: 'desc' },
        // Назва/IBAN + код валюти нашого рахунку — для колонки «Рахунок» і коректного символу валюти
        // суми (multi-bank: рахунок може бути USD/EUR — не хардкодимо ₴); решта join-ів — підписи
        // колонки «Рознесено як».
        include: BANK_TX_INCLUDE,
      }),
      this.prisma.bankTransaction.count({ where }),
    ]);
    const withCandidate = await this.unmatchedWithExactCandidate(orgId, items);
    return {
      items: items.map(item => {
        const dto = toBankTransactionResponseDto(item);
        return item.direction === 'IN' && item.status === 'UNMATCHED'
          ? { ...dto, hasPaymentCandidate: withCandidate.has(item.id) }
          : dto;
      }),
      total,
      page: safePage,
      limit: safeLimit,
    };
  }

  /**
   * BR-BANK-051: вхідні нерознесені рядки сторінки, для яких є наявна оплата на ту саму суму в
   * типовому періоді (BR-BANK-050) — підказка «Схоже, оплату вже внесено». Один запит оплат на
   * сторінку, а не на рядок.
   */
  private async unmatchedWithExactCandidate(
    orgId: string,
    items: ReadonlyArray<{
      id: string;
      direction: BankTransactionDirection;
      status: string;
      bankAccountId: string;
      currencyId: string;
      amount: Prisma.Decimal;
      operationDate: Date;
    }>,
  ): Promise<Set<string>> {
    const rows = items.filter(i => i.direction === 'IN' && i.status === 'UNMATCHED');
    if (rows.length === 0) return new Set();
    const base = await this.exchangeRates.getBaseCurrency(orgId);
    return rowsWithExactCandidate(this.prisma, orgId, rows, base.id);
  }

  /**
   * BR-BANK-051: чи є для вхідного рядка наявна оплата ЦЬОГО контрагента на ту саму суму —
   * автоматичне отримання виписки тоді не розносить рядок (друга оплата задвоїла б борг).
   */
  async hasExactCandidateOf(orgId: string, txId: string, counterpartyId: string): Promise<boolean> {
    const row = await this.prisma.bankTransaction.findFirst({
      where: { id: txId, orgId, deletedAt: null, direction: 'IN', status: 'UNMATCHED' },
      select: {
        id: true,
        bankAccountId: true,
        currencyId: true,
        amount: true,
        operationDate: true,
      },
    });
    if (!row) return false;
    const base = await this.exchangeRates.getBaseCurrency(orgId);
    const found = await rowsWithExactCandidate(this.prisma, orgId, [row], base.id, counterpartyId);
    return found.has(row.id);
  }

  /**
   * Рознесення вхідного рядка на контрагента зі створенням оплати (BR-BANK-007…010) — ОДНА
   * транзакція БД (Bug #1023): CAS-захоплення рядка, оплата (`PaymentsService.createInTx` з усіма
   * BR-PAY-*) і посилання `paymentId`. Відмова на будь-якому кроці відкочує все — рядок лишається
   * `UNMATCHED`, оплати немає. Читання й перевірки оплати (`prepareCreate`) — до транзакції;
   * пост-комітні ефекти (чек, бали, події наряду, аудит) — після коміту. Відповідь читається в
   * транзакції: маршрут під ключем ідемпотентності.
   */
  async matchTransaction(
    orgId: string,
    txId: string,
    dto: MatchTransactionDto,
    userId?: string,
  ): Promise<BankTransactionResponseDto> {
    if (dto.type === 'PAYMENT_LINK') return this.linkPayments(orgId, txId, dto, userId);
    // DTO вимагає контрагента для решти видів; повтор — для викликів повз ValidationPipe.
    if (!dto.counterpartyId) {
      throw new BadRequestException(
        translateError('err.bankStatement.fieldRequiredForType', getLocale()),
      );
    }
    const match: IncomingMatch = {
      type: dto.type,
      counterpartyId: dto.counterpartyId,
      invoiceId: dto.invoiceId,
    };
    await this.assertIncomingRefs(orgId, match);
    const row = await this.prisma.bankTransaction.findFirst({
      where: { id: txId, orgId, deletedAt: null },
      select: { amount: true, bankAccountId: true, direction: true, status: true },
    });
    if (!row) {
      throw new NotFoundException(translateError('err.bankStatement.txNotFound', getLocale()));
    }
    // BR-BANK-025: швидка відмова до перевірок оплати; авторитетна — `direction: 'IN'` у CAS.
    if (row.status === 'UNMATCHED' && row.direction === 'OUT') {
      throw new BadRequestException(
        translateError('err.bankStatement.wrongDirection', getLocale()),
      );
    }
    // BR-BANK-007: уже рознесений рядок — 409 ДО перевірок оплати. Інакше повтор (подвійний клік,
    // застарілий екран) отримав би відмову оплати від наслідків першого рознесення — «сума понад
    // залишок наряду» замість «вже рознесено». Авторитетний — CAS у транзакції.
    if (row.status !== 'UNMATCHED') {
      throw new ConflictException(translateError('err.bankStatement.alreadyMatched', getLocale()));
    }
    const prepared = await this.payments.prepareCreate(
      orgId,
      this.incomingPaymentInput(match, row),
      userId,
    );
    const { created, response } = await this.prisma.$transaction(
      async tx => {
        const payment = await this.postIncoming(tx, orgId, txId, match, prepared, row, userId);
        return { created: payment, response: await this.loadResponse(orgId, txId, tx) };
      },
      { timeout: TRANSACTION_TIMEOUT_MS },
    );
    await this.afterIncoming(prepared, created);
    return response;
  }

  /**
   * BR-BANK-010: вхід рознесення вхідного платежу — до захоплення рядка (і до вставки рядка при
   * внесенні з рознесенням, BR-BANK-041). Нічого не пише.
   */
  private async assertIncomingRefs(orgId: string, dto: IncomingMatch): Promise<void> {
    if (dto.type === 'INVOICE' && !dto.invoiceId) {
      throw new BadRequestException(
        translateError('err.bankStatement.invoiceRequiredForType', getLocale()),
      );
    }

    // Валідація контрагента (у межах org) — до CAS, щоб не блокувати транзакцію на битому вводі.
    const counterparty = await this.prisma.counterparty.findFirst({
      where: { id: dto.counterpartyId, orgId, deletedAt: null },
      select: { id: true, type: true },
    });
    if (!counterparty) {
      throw new NotFoundException(
        translateError('err.bankStatement.counterpartyNotFound', getLocale()),
      );
    }
    // BR-BANK-045: вхідні види — оплата КЛІЄНТА (проводка PAYMENT / PREPAYMENT / REFUND); гроші від
    // постачальника — окремий вид «Повернення від постачальника» (BR-BANK-046).
    assertCounterpartyRole(counterparty.type, 'client');
    if (dto.type === 'INVOICE' && dto.invoiceId) {
      const inv = await this.prisma.invoice.findFirst({
        where: { id: dto.invoiceId, orgId, deletedAt: null },
        select: { id: true, counterpartyId: true },
      });
      if (!inv) {
        throw new NotFoundException(
          translateError('err.bankStatement.invoiceNotFound', getLocale()),
        );
      }
      // BR-BANK-010 / BR-PAY-016: рахунок закриває лише його платник. PaymentsService.create
      // відмовив би так само, але вже після захоплення рядка — тут відмовляємо ДО CAS, щоб не
      // робити захоплення й відкат на завідомо хибному вводі.
      if (inv.counterpartyId !== dto.counterpartyId) {
        throw new BadRequestException(
          translateError('err.payment.invoiceNotForCounterparty', getLocale()),
        );
      }
    }
  }

  /** Оплата клієнта з вхідного рядка (BR-BANK-008): сума й рахунок — з рядка, вид — з рознесення. */
  private incomingPaymentInput(dto: IncomingMatch, row: PaymentSourceRow) {
    const settlementType: PaymentSettlementType =
      dto.type === 'PREPAYMENT' ? 'PREPAYMENT' : dto.type === 'REFUND' ? 'REFUND' : 'PAYMENT';
    return {
      counterpartyId: dto.counterpartyId,
      invoiceId: dto.type === 'INVOICE' ? dto.invoiceId : undefined,
      amount: Number(row.amount),
      method: 'bank',
      sourceType: 'BANK_ACCOUNT' as const,
      bankAccountId: row.bankAccountId,
      settlementType,
    };
  }

  /**
   * Рознесення вхідного рядка в транзакції викликача (BR-BANK-007…009): CAS-захоплення → оплата →
   * посилання `paymentId`. `expected` — сума й рахунок, з якими оплату підготовано до транзакції:
   * рядок, захоплений з іншими (його мали б іншим), не розноситься.
   */
  private async postIncoming(
    tx: Prisma.TransactionClient,
    orgId: string,
    txId: string,
    dto: IncomingMatch,
    prepared: PreparedPayment,
    expected: PaymentSourceRow,
    userId?: string,
  ): Promise<CreatedPayment> {
    // CAS-mark MATCHED — атомарний захват рядка (проти подвійного match). BR-BANK-025:
    // `direction: 'IN'` у самому CAS — вихідний рядок цей шлях не захопить ніколи, інакше списання
    // стало б оплатою клієнта.
    const marked = await tx.bankTransaction.updateMany({
      where: {
        id: txId,
        orgId,
        deletedAt: null,
        direction: 'IN',
        status: 'UNMATCHED',
        paymentId: null,
      },
      data: {
        status: 'MATCHED',
        counterpartyId: dto.counterpartyId,
        matchedType: dto.type,
        matchedAt: new Date(),
        matchedBy: userId ?? null,
      },
    });
    if (marked.count === 0) {
      throw await this.incomingCaptureFailure(tx, orgId, txId);
    }
    // Захоплений рядок — тією ж транзакцією: оплата має бути саме на його суму й рахунок.
    const captured = await tx.bankTransaction.findFirst({
      where: { id: txId, orgId },
      select: { amount: true, bankAccountId: true },
    });
    if (
      !captured ||
      captured.bankAccountId !== expected.bankAccountId ||
      !sameMoney(captured.amount, expected.amount)
    ) {
      throw new ConflictException(translateError('err.bankStatement.alreadyMatched', getLocale()));
    }

    // BR-PAY-037: оплата пам'ятає рядок, з якого її створено, і після сторно (рядок звільняється).
    const created = await this.payments.createInTx(tx, prepared, { originBankTransactionId: txId });
    await this.linkIncomingPayment(tx, orgId, txId, created.payment.id);
    return created;
  }

  /** Посилання на оплату в захопленому рядку (одна оплата ↔ один рядок, `@unique paymentId`). */
  private async linkIncomingPayment(
    tx: Prisma.TransactionClient,
    orgId: string,
    txId: string,
    paymentId: string,
  ): Promise<void> {
    const linked = await tx.bankTransaction.updateMany({
      where: { id: txId, orgId, status: 'MATCHED', paymentId: null },
      data: { paymentId },
    });
    if (linked.count === 0) {
      throw new ConflictException(translateError('err.bankStatement.alreadyMatched', getLocale()));
    }
  }

  /** Чому CAS вхідного рядка нічого не захопив: немає (404), вихідний (400) чи вже оброблений (409). */
  private async incomingCaptureFailure(
    tx: Prisma.TransactionClient,
    orgId: string,
    txId: string,
  ): Promise<NotFoundException | BadRequestException | ConflictException> {
    const exists = await tx.bankTransaction.findFirst({
      where: { id: txId, orgId, deletedAt: null },
      select: { id: true, status: true, direction: true },
    });
    if (!exists) {
      return new NotFoundException(translateError('err.bankStatement.txNotFound', getLocale()));
    }
    if (exists.status === 'UNMATCHED' && exists.direction === 'OUT') {
      return new BadRequestException(
        translateError('err.bankStatement.wrongDirection', getLocale()),
      );
    }
    return new ConflictException(translateError('err.bankStatement.alreadyMatched', getLocale()));
  }

  /**
   * Пост-комітні ефекти оплати клієнта (чек, бали, події наряду, аудит) — лише після коміту
   * рознесення. Оплата й рядок уже записані: збій тут не скасовує їх і не має перетворити успішне
   * рознесення на 500 (повтор отримав би 409 «вже рознесено» замість відповіді).
   */
  private async afterIncoming(prepared: PreparedPayment, created: CreatedPayment): Promise<void> {
    await this.payments
      .afterCreate(prepared, created)
      .catch((e: unknown) =>
        this.logger.error(
          `Оплата ${created.payment.id}: пост-комітні ефекти не виконано: ${e instanceof Error ? e.message : String(e)}`,
        ),
      );
  }

  // ─── Вихідні платежі: ручне внесення, рознесення, скасування ─────────────────────────────

  /** Рядок із підписами (join-и `BANK_TX_INCLUDE`) → response DTO. */
  private async loadResponse(
    orgId: string,
    txId: string,
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<BankTransactionResponseDto> {
    const row = await db.bankTransaction.findFirstOrThrow({
      where: { id: txId, orgId },
      include: BANK_TX_INCLUDE,
    });
    return toBankTransactionResponseDto(row);
  }

  /** Чому CAS зі статусу `UNMATCHED` нічого не захопив: рядка немає (404) чи він уже оброблений (409). */
  private async captureFailure(
    db: Prisma.TransactionClient | PrismaService,
    orgId: string,
    txId: string,
  ): Promise<NotFoundException | ConflictException> {
    const exists = await db.bankTransaction.findFirst({
      where: { id: txId, orgId, deletedAt: null },
      select: { id: true },
    });
    return exists
      ? new ConflictException(translateError('err.bankStatement.alreadyMatched', getLocale()))
      : new NotFoundException(translateError('err.bankStatement.txNotFound', getLocale()));
  }

  /**
   * BR-BANK-023: ручне внесення платежу (обидва напрямки), `source=MANUAL`, `status=UNMATCHED`.
   * BR-BANK-041: з `allocation` — внесення й рознесення однією дією; не вдалося рознести —
   * платежу немає (див. `createAllocated`).
   */
  async createManual(
    orgId: string,
    dto: CreateBankTransactionDto,
    userId: string,
  ): Promise<BankTransactionResponseDto> {
    const bankAccount = await this.findBankAccountOrThrow(orgId, dto.bankAccountId);
    // DTO вже відсіює неіснуючу дату; повтор тут — для викликів повз ValidationPipe: дата визначає
    // курс, а `new Date('2026-02-31T…')` — Invalid Date, що впав би на `@db.Date` із 500.
    if (!isCalendarDate(dto.operationDate)) {
      throw new BadRequestException(
        translateError('err.bankStatement.invalidOperationDate', getLocale(), {
          value: dto.operationDate,
        }),
      );
    }
    // BR-BANK-021: операція ще не відбулась — «сьогодні» київське, не UTC (о 01:30 за Києвом UTC
    // ще вчора, і завтрашня дата пройшла б). Рядки однакового формату `YYYY-MM-DD` порівнюються як дати.
    if (dto.operationDate > kyivTodayYmd()) {
      throw new BadRequestException(
        translateError('err.bankStatement.operationDateInFuture', getLocale()),
      );
    }
    // BR-BANK-041: усі перевірки рознесення — ДО вставки рядка: відмова тут не лишає нічого.
    const allocation = dto.allocation
      ? await this.planAllocation(orgId, dto.allocation, {
          direction: dto.direction,
          bankAccountId: bankAccount.id,
          currencyId: bankAccount.currencyId,
          amount: dto.amount,
        })
      : null;
    // `@db.Date`: календарний день без часу, тому UTC-північ, а не мить із зсувом на пояс.
    const operationDate = new Date(`${dto.operationDate}T00:00:00.000Z`);
    const conv = await this.exchangeRates.resolveBaseConversion(
      orgId,
      bankAccount.currencyId,
      operationDate,
      dto.amount,
      true,
    );
    this.assertAmountBaseFits(conv.amountBase);
    const normIban = normalizeIban(dto.payerIban);

    const data = {
      orgId,
      bankAccountId: bankAccount.id,
      direction: dto.direction,
      amount: dto.amount,
      currencyId: bankAccount.currencyId,
      amountBase: conv.amountBase,
      rateUsed: conv.rateUsed,
      operationDate,
      payerName: dto.payerName?.trim() || null,
      // BR-BANK-020: власний IBAN рахунку не зберігається як IBAN контрагента.
      payerIban: normIban && normIban === normalizeIban(bankAccount.ibanUA) ? null : normIban,
      payerEdrpou: dto.payerEdrpou?.trim() || null,
      purpose: dto.purpose?.trim() || null,
      externalId: `MANUAL-${randomUUID()}`,
      source: 'MANUAL',
      status: 'UNMATCHED',
      createdBy: userId,
    } satisfies Prisma.BankTransactionUncheckedCreateInput;

    if (allocation) return this.createAllocated(orgId, data, allocation, userId);

    const created = await this.prisma.bankTransaction.create({ data, include: BANK_TX_INCLUDE });
    return toBankTransactionResponseDto(created);
  }

  /**
   * BR-BANK-041 / 025: вид рознесення проти напряму і всі його посилання — без жодного запису.
   * Вхідні види — як у `match` (BR-BANK-010), вихідні й переказ — як у `reconcile`
   * (`resolveOutgoingPlan` бере суму, рахунок і валюту з запиту, бо рядка ще немає).
   */
  private async planAllocation(
    orgId: string,
    alloc: BankTransactionAllocationDto,
    row: OutgoingRow,
  ): Promise<AllocationPlan> {
    if (isInAllocationType(alloc.type)) {
      if (row.direction !== 'IN') {
        throw new BadRequestException(
          translateError('err.bankStatement.wrongDirection', getLocale()),
        );
      }
      if (!alloc.counterpartyId) {
        throw new BadRequestException(
          translateError('err.bankStatement.fieldRequiredForType', getLocale()),
        );
      }
      const match: IncomingMatch = {
        type: alloc.type,
        counterpartyId: alloc.counterpartyId,
        invoiceId: alloc.invoiceId,
      };
      await this.assertIncomingRefs(orgId, match);
      return { kind: 'INCOMING', match };
    }
    assertOutgoingDirection(row.direction, alloc.type);
    // Без `supplierPaymentId`: оплата постачальнику при внесенні — лише нова (DTO його не приймає).
    const reconcile: ReconcileTransactionDto = {
      type: alloc.type,
      counterpartyId: alloc.counterpartyId,
      purchaseOrderId: alloc.purchaseOrderId,
      expenseCategoryId: alloc.expenseCategoryId,
      payrollPeriodId: alloc.payrollPeriodId,
      employeeId: alloc.employeeId,
      transferBankAccountId: alloc.transferBankAccountId,
      cashRegisterId: alloc.cashRegisterId,
    };
    const plan = await resolveOutgoingPlan(
      this.prisma,
      orgId,
      row,
      reconcile,
      async () => (await this.exchangeRates.getBaseCurrency(orgId)).id,
    );
    return { kind: 'OUTGOING', type: alloc.type, plan };
  }

  /**
   * BR-BANK-041: внесення з рознесенням — ОДНА транзакція БД для всіх видів (Bug #1023): вставка
   * рядка, рознесення (CAS, оплата чи проведення, посилання) і відповідь. Відмова на будь-якому
   * кроці не лишає нічого — ні рядка, ні оплати, ні проведення, номер документа не витрачено.
   * Перевірки й курс оплати — до транзакції; пост-комітні ефекти оплати клієнта — після коміту.
   */
  private async createAllocated(
    orgId: string,
    data: ManualRowData,
    allocation: AllocationPlan,
    userId: string,
  ): Promise<BankTransactionResponseDto> {
    const incoming =
      allocation.kind === 'INCOMING'
        ? {
            match: allocation.match,
            prepared: await this.payments.prepareCreate(
              orgId,
              this.incomingPaymentInput(allocation.match, data),
              userId,
            ),
          }
        : null;
    const outgoing =
      allocation.kind === 'OUTGOING'
        ? {
            type: allocation.type,
            plan: await this.prepareOutgoingPlan(orgId, data, allocation.plan),
          }
        : null;

    // Відповідь — з цієї ж транзакції (маршрут під ключем ідемпотентності): читання після
    // коміту, що впало, зняло б резервацію ключа, і повтор вніс і розніс би рядок удруге.
    const { created, response } = await this.prisma.$transaction(
      async tx => {
        const row = await tx.bankTransaction.create({ data, select: { id: true } });
        let payment: CreatedPayment | null = null;
        if (incoming) {
          payment = await this.postIncoming(
            tx,
            orgId,
            row.id,
            incoming.match,
            incoming.prepared,
            data,
            userId,
          );
        } else if (outgoing) {
          await this.applyOutgoingPlan(
            tx,
            orgId,
            row.id,
            data,
            outgoing.type,
            outgoing.plan,
            userId,
          );
        }
        return { created: payment, response: await this.loadResponse(orgId, row.id, tx) };
      },
      { timeout: TRANSACTION_TIMEOUT_MS },
    );
    if (incoming && created) await this.afterIncoming(incoming.prepared, created);
    return response;
  }

  /** BR-BANK-024: soft delete лише ручного нерознесеного рядка (CAS); інакше 400 / 404 / 409. */
  async removeManual(orgId: string, txId: string): Promise<void> {
    const removed = await this.prisma.bankTransaction.updateMany({
      where: { id: txId, orgId, deletedAt: null, source: 'MANUAL', status: 'UNMATCHED' },
      data: { deletedAt: new Date() },
    });
    if (removed.count > 0) return;

    const exists = await this.prisma.bankTransaction.findFirst({
      where: { id: txId, orgId, deletedAt: null },
      select: { source: true },
    });
    if (!exists) {
      throw new NotFoundException(translateError('err.bankStatement.txNotFound', getLocale()));
    }
    if (exists.source !== 'MANUAL') {
      throw new BadRequestException(translateError('err.bankStatement.notManual', getLocale()));
    }
    throw new ConflictException(translateError('err.bankStatement.notUnmatched', getLocale()));
  }

  /**
   * BR-BANK-050: наявні оплати клієнтів, які може підтвердити вхідний нерознесений рядок — ті самі
   * умови, що й у прив'язці (`linkableWhere`), період за датою створення оплати (`candidateWindow`),
   * пошук за контрагентом, номером рахунку чи наряду. Рядок не вхідний чи вже оброблений → `[]`.
   */
  async listPaymentCandidates(
    orgId: string,
    txId: string,
    query: PaymentCandidatesQueryDto,
  ): Promise<PaymentCandidateDto[]> {
    const row = await this.prisma.bankTransaction.findFirst({
      where: { id: txId, orgId, deletedAt: null },
      select: {
        direction: true,
        status: true,
        bankAccountId: true,
        currencyId: true,
        amount: true,
        operationDate: true,
      },
    });
    if (!row) {
      throw new NotFoundException(translateError('err.bankStatement.txNotFound', getLocale()));
    }
    const createdAt = candidateWindow(row.operationDate, query.from, query.to);
    if (row.direction !== 'IN' || row.status !== 'UNMATCHED') return [];
    const base = await this.exchangeRates.getBaseCurrency(orgId);
    const contains = searchContains(query.q);
    const where: Prisma.PaymentWhereInput = {
      ...linkableWhere(orgId, row, base.id),
      createdAt,
    };
    if (contains) {
      where.OR = [
        {
          counterparty: {
            OR: [{ companyName: contains }, { lastName: contains }, { firstName: contains }],
          },
        },
        { invoice: { number: contains } },
        { workOrder: { number: contains } },
      ];
    }
    const found = await this.prisma.payment.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: CANDIDATE_LIMIT,
      select: {
        id: true,
        createdAt: true,
        counterpartyId: true,
        method: true,
        amount: true,
        sourceType: true,
        cashRegisterId: true,
        onlinePaymentIntentId: true,
        counterparty: { select: { companyName: true, firstName: true, lastName: true } },
        currency: { select: { code: true } },
        invoice: { select: { number: true } },
        workOrder: { select: { number: true } },
      },
    });
    const live = await withoutCashDesk(this.prisma, orgId, found);
    return live.map(p => ({
      id: p.id,
      createdAt: p.createdAt.toISOString(),
      counterpartyId: p.counterpartyId,
      counterpartyName: counterpartyName(p.counterparty),
      method: p.method,
      amount: Number(p.amount),
      currencyCode: p.currency?.code ?? null,
      invoiceNumber: p.invoice?.number ?? null,
      workOrderNumber: p.workOrder?.number ?? null,
      isOnline: p.onlinePaymentIntentId != null,
      exactAmount: sameMoney(p.amount, row.amount),
    }));
  }

  /**
   * BR-BANK-050: вхідний рядок підтверджує НАЯВНІ оплати клієнтів — переказ 1:1 чи пакет еквайра
   * з комісією. Нічого не проводиться: борг погасила сама оплата. Перевірки (рядок, оплати, сума,
   * стаття комісії) — до транзакції; у транзакції: CAS рядка `UNMATCHED → MATCHED` першим, потім
   * `FOR UPDATE` оплат з умовами прив'язки (порядок «рядок → оплати», як у BR-BANK-027) і посилання
   * `settledBankTransactionId`. Будь-яка відмова відкочує все.
   */
  private async linkPayments(
    orgId: string,
    txId: string,
    dto: MatchTransactionDto,
    userId?: string,
  ): Promise<BankTransactionResponseDto> {
    const locale = getLocale();
    const ids = dto.paymentIds ?? [];
    if (ids.length === 0) {
      throw new BadRequestException(
        translateError('err.bankStatement.fieldRequiredForType', locale),
      );
    }
    if (new Set(ids).size !== ids.length) {
      throw new BadRequestException(
        translateError('err.bankStatement.paymentLinkDuplicate', locale),
      );
    }
    const row = await this.prisma.bankTransaction.findFirst({
      where: { id: txId, orgId, deletedAt: null },
      select: {
        direction: true,
        status: true,
        bankAccountId: true,
        currencyId: true,
        amount: true,
      },
    });
    if (!row) {
      throw new NotFoundException(translateError('err.bankStatement.txNotFound', locale));
    }
    if (row.direction !== 'IN') {
      throw new BadRequestException(translateError('err.bankStatement.wrongDirection', locale));
    }
    if (row.status !== 'UNMATCHED') {
      throw new ConflictException(translateError('err.bankStatement.alreadyMatched', locale));
    }

    const base = await this.exchangeRates.getBaseCurrency(orgId);
    const payments = await this.prisma.payment.findMany({
      where: { orgId, id: { in: ids } },
      select: {
        id: true,
        amount: true,
        currencyId: true,
        bankAccountId: true,
        cashRegisterId: true,
        sourceType: true,
        reversedAt: true,
        originBankTransactionId: true,
        settledBankTransactionId: true,
        counterpartyId: true,
        createdAt: true,
        invoice: { select: { number: true } },
        workOrder: { select: { number: true } },
      },
      take: ids.length,
    });
    const mismatch = (label: string) =>
      new BadRequestException(
        translateError('err.bankStatement.paymentLinkMismatch', locale, { payment: label }),
      );
    if (payments.length !== ids.length) {
      throw mismatch(ids.find(id => !payments.some(p => p.id === id)) ?? '');
    }
    // Не в касі — і стара оплата без призначення з рядком каси (`paymentsInCashDesk`).
    const liveIds = new Set((await withoutCashDesk(this.prisma, orgId, payments)).map(p => p.id));
    for (const p of payments) {
      if (!liveIds.has(p.id) || !isLinkable(p, row, base.id)) throw mismatch(paymentLabel(p));
    }

    // Комісія = Σ оплат − сума рядка; рахує сервер. Копійки — цілими, щоб 0,1 + 0,2 не дало хвоста.
    const totalCents = payments.reduce((acc, p) => acc + Math.round(Number(p.amount) * 100), 0);
    const rowCents = Math.round(Number(row.amount) * 100);
    const feeCents = totalCents - rowCents;
    if (feeCents < 0) {
      throw new BadRequestException(
        translateError('err.bankStatement.paymentLinkShort', locale, {
          // Розряди й кома за мовою запиту («1 500,49»), як решта сум у помилках (Bug #1086).
          selected: formatMoneyForMessage(totalCents / 100, locale),
          row: formatMoneyForMessage(rowCents / 100, locale),
        }),
      );
    }
    const feeAmount = feeCents > 0 ? feeCents / 100 : null;
    let expenseCategoryId: string | null = null;
    if (feeAmount != null) {
      if (!dto.expenseCategoryId) {
        throw new BadRequestException(
          translateError('err.bankStatement.paymentLinkFeeCategory', locale, {
            fee: formatMoneyForMessage(feeAmount, locale),
          }),
        );
      }
      const category = await this.prisma.expenseCategory.findFirst({
        where: { id: dto.expenseCategoryId, orgId, deletedAt: null },
        select: { type: true, isActive: true },
      });
      if (!category || !category.isActive || category.type !== 'EXPENSE') {
        throw new BadRequestException(
          translateError('err.bankStatement.expenseCategoryInvalid', locale),
        );
      }
      expenseCategoryId = dto.expenseCategoryId;
    }
    const counterparties = new Set(payments.map(p => p.counterpartyId));
    const counterpartyId = counterparties.size === 1 ? [...counterparties][0] : null;
    const sortedIds = [...ids].sort();

    const response = await this.prisma.$transaction(
      async tx => {
        const captured = await tx.bankTransaction.updateMany({
          where: {
            id: txId,
            orgId,
            deletedAt: null,
            direction: 'IN',
            status: 'UNMATCHED',
            paymentId: null,
          },
          data: {
            status: 'MATCHED',
            matchedType: 'PAYMENT_LINK',
            counterpartyId,
            expenseCategoryId,
            feeAmount,
            matchedAt: new Date(),
            matchedBy: userId ?? null,
          },
        });
        if (captured.count === 0) throw await this.incomingCaptureFailure(tx, orgId, txId);

        // Паралельне сторно (`reverse` — CAS з `settledBankTransactionId: null`) чи прив'язка іншим
        // рядком: хто перший заблокував оплату, той і виграв; програвший тут отримує менше рядків.
        const locked = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id FROM payments
          WHERE "orgId" = ${orgId}::uuid
            AND id = ANY(${sortedIds}::uuid[])
            AND "reversedAt" IS NULL
            AND "originBankTransactionId" IS NULL
            AND "settledBankTransactionId" IS NULL
            AND "cashRegisterId" IS NULL
            AND "sourceType" IS DISTINCT FROM 'CASH_REGISTER'
            AND ("bankAccountId" IS NULL OR "bankAccountId" = ${row.bankAccountId}::uuid)
          ORDER BY id
          FOR UPDATE
        `;
        if (locked.length !== ids.length) {
          const lockedIds = new Set(locked.map(l => l.id));
          const lost = payments.find(p => !lockedIds.has(p.id));
          throw mismatch(lost ? paymentLabel(lost) : '');
        }
        const settled = await tx.payment.updateMany({
          where: { orgId, id: { in: ids }, reversedAt: null, settledBankTransactionId: null },
          data: { settledBankTransactionId: txId },
        });
        if (settled.count !== ids.length) throw mismatch('');
        return this.loadResponse(orgId, txId, tx);
      },
      { timeout: TRANSACTION_TIMEOUT_MS },
    );

    if (!userId) return response;
    await this.audit
      .record(
        orgId,
        'BankTransaction',
        txId,
        'UPDATE',
        userId,
        { status: 'UNMATCHED' },
        {
          status: 'MATCHED',
          matchedType: 'PAYMENT_LINK',
          paymentIds: sortedIds,
          feeAmount,
          expenseCategoryId,
        },
      )
      .catch(e =>
        this.logger.warn(
          `Аудит прив'язки оплат до рядка ${txId} не записано: ${e instanceof Error ? e.message : e}`,
        ),
      );
    return response;
  }

  /**
   * BR-BANK-027: проведені оплати постачальнику, до яких можна прив'язати цей вихідний рядок —
   * той самий рахунок, валюта й сума, ще не прив'язані до іншого рядка. Для рядка, який
   * прив'язати не можна (вхідний або вже оброблений), — порожній список.
   */
  async listSupplierPaymentCandidates(
    orgId: string,
    txId: string,
  ): Promise<SupplierPaymentCandidateDto[]> {
    const row = await this.prisma.bankTransaction.findFirst({
      where: { id: txId, orgId, deletedAt: null },
      select: {
        direction: true,
        status: true,
        bankAccountId: true,
        currencyId: true,
        amount: true,
      },
    });
    if (!row) {
      throw new NotFoundException(translateError('err.bankStatement.txNotFound', getLocale()));
    }
    if (row.direction !== 'OUT' || row.status !== 'UNMATCHED') return [];

    const payments = await this.prisma.supplierPayment.findMany({
      where: {
        orgId,
        deletedAt: null,
        status: 'CONFIRMED',
        sourceType: 'BANK_ACCOUNT',
        bankAccountId: row.bankAccountId,
        currencyId: row.currencyId,
        amount: row.amount,
        bankTransaction: null,
      },
      orderBy: { documentDate: 'desc' },
      take: 20,
      select: {
        id: true,
        number: true,
        documentDate: true,
        amount: true,
        supplierId: true,
        purchaseOrderId: true,
        supplier: { select: { companyName: true, firstName: true, lastName: true } },
        purchaseOrder: { select: { number: true } },
      },
    });
    return payments.map(p => ({
      id: p.id,
      number: p.number,
      documentDate: ymdOf(p.documentDate),
      amount: Number(p.amount),
      supplierId: p.supplierId,
      supplierName: counterpartyName(p.supplier),
      purchaseOrderId: p.purchaseOrderId ?? null,
      purchaseOrderNumber: p.purchaseOrder?.number ?? null,
    }));
  }

  /**
   * BR-BANK-025…034: рознесення рядка за `dto.type`. Порядок: рядок (404) → напрям проти виду
   * (400) → посилання виду (400 / 404 / 409) → дія. До дії рядок не чіпається.
   *
   * Усі види — ОДНА транзакція БД (нова оплата постачальнику теж — Bug #1023): CAS-захоплення зі
   * статусу `UNMATCHED` разом із посиланнями, потім ефект (проведення / касова операція / нова
   * оплата). Програний CAS → 409 без другого ефекту; помилка ефекту відкочує й захоплення — рядок
   * лишається `UNMATCHED`. Відповідь читається в тій самій транзакції. Суму, рахунок, валюту й дату
   * бере з рядка, ніколи з запиту (BR-BANK-026).
   */
  async reconcile(
    orgId: string,
    txId: string,
    dto: ReconcileTransactionDto,
    userId: string,
  ): Promise<BankTransactionResponseDto> {
    const row = await this.prisma.bankTransaction.findFirst({
      where: { id: txId, orgId, deletedAt: null },
      select: {
        id: true,
        direction: true,
        bankAccountId: true,
        currencyId: true,
        amount: true,
        operationDate: true,
        purpose: true,
        status: true,
      },
    });
    if (!row) {
      throw new NotFoundException(translateError('err.bankStatement.txNotFound', getLocale()));
    }
    assertOutgoingDirection(row.direction, dto.type);
    const plan = await resolveOutgoingPlan(
      this.prisma,
      orgId,
      row,
      dto,
      async () => (await this.exchangeRates.getBaseCurrency(orgId)).id,
    );
    // BR-BANK-007: уже рознесений рядок — 409 ДО перевірок нової оплати постачальнику (замовлення,
    // курс): саме так відповідав би програний CAS, і так було, доки ці перевірки йшли після нього.
    if (row.status !== 'UNMATCHED') {
      throw new ConflictException(translateError('err.bankStatement.alreadyMatched', getLocale()));
    }

    const ready = await this.prepareOutgoingPlan(orgId, row, plan);

    try {
      return await this.prisma.$transaction(
        async tx => {
          await this.applyOutgoingPlan(tx, orgId, txId, row, dto.type, ready, userId);
          return this.loadResponse(orgId, txId, tx);
        },
        { timeout: TRANSACTION_TIMEOUT_MS },
      );
    } catch (e: unknown) {
      // Одна оплата постачальнику ↔ один рядок: друга прив'язка впирається в унікальний індекс.
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw new ConflictException(
          translateError('err.bankStatement.supplierPaymentAlreadyLinked', getLocale()),
        );
      }
      throw e;
    }
  }

  /**
   * BR-BANK-028: нова оплата постачальнику — перевірки й курс на дату операції рядка ДО
   * транзакції (`prepareCreateAndConfirm`, усі правила BR-SUPPAY-*). Інші плани — без змін.
   */
  private async prepareOutgoingPlan(
    orgId: string,
    row: {
      bankAccountId: string;
      amount: Prisma.Decimal | number;
      operationDate: Date;
      purpose?: string | null;
    },
    plan: OutgoingPlan,
  ): Promise<ReadyOutgoingPlan> {
    if (plan.kind !== 'NEW_SUPPLIER_PAYMENT') return plan;
    const prepared = await this.supplierPayments.prepareCreateAndConfirm(
      orgId,
      {
        supplierId: plan.supplierId,
        sourceType: 'BANK_ACCOUNT',
        bankAccountId: row.bankAccountId,
        amount: Number(row.amount),
        method: 'bank',
        documentDate: ymdOf(row.operationDate),
        purchaseOrderId: plan.purchaseOrderId,
        notes: row.purpose ?? undefined,
      },
      // Гроші пішли в день операції з виписки, а не в день, коли бухгалтер розніс рядок.
      { rateDate: row.operationDate },
    );
    return { ...plan, prepared };
  }

  /**
   * Рознесення за готовим планом усередині транзакції БД (BR-BANK-026, 030, 034): CAS-захоплення
   * зі статусу `UNMATCHED` разом із посиланнями, потім ефект — проведення чи касова операція.
   * Спільне для `reconcile` (рядок уже є) і внесення з рознесенням (рядок щойно вставлено в цю ж
   * транзакцію, BR-BANK-041). Сума, валюта й дата — з рядка.
   */
  private async applyOutgoingPlan(
    tx: Prisma.TransactionClient,
    orgId: string,
    txId: string,
    row: { currencyId: string; amount: Prisma.Decimal | number; operationDate: Date },
    type: BankTxOutMatchType,
    plan: ReadyOutgoingPlan,
    userId: string,
  ): Promise<void> {
    if (plan.kind === 'NEW_SUPPLIER_PAYMENT') {
      await this.reconcileNewSupplierPayment(tx, orgId, txId, plan, userId);
      return;
    }
    const captured = await tx.bankTransaction.updateMany({
      where: { id: txId, orgId, deletedAt: null, status: 'UNMATCHED' },
      data: {
        status: 'MATCHED',
        matchedType: type,
        ...plan.links,
        matchedAt: new Date(),
        matchedBy: userId,
      },
    });
    if (captured.count === 0) {
      throw await this.captureFailure(tx, orgId, txId);
    }

    // BR-BANK-027 / BR-SUPPAY-017: статус оплати перевірено до транзакції, а паралельне сторно
    // (`POST /supplier-payments/:id/reverse`) бачить лише закомічені прив'язки — обидва пройшли б,
    // лишивши рядок прив'язаним до сторнованої оплати. Блокування рядка оплати з умовою «Проведено»:
    // сторно, що вже йде, дочекається нашого коміту й побачить прив'язку (воно блокує оплату першим
    // записом і читає рядки виписки після); сторно, що встигло раніше, дає тут 0 рядків → 400 і
    // відкат захоплення. Порядок «рядок виписки → оплата» — той самий, що в скасуванні рознесення.
    if (plan.kind === 'LINK' && plan.links.supplierPaymentId) {
      const locked = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM supplier_payments
        WHERE "orgId" = ${orgId}::uuid AND id = ${plan.links.supplierPaymentId}::uuid
          AND "deletedAt" IS NULL AND status = 'CONFIRMED'
        FOR UPDATE
      `;
      if (locked.length === 0) {
        throw new BadRequestException(
          translateError('err.bankStatement.supplierPaymentMismatch', getLocale()),
        );
      }
    }

    if (plan.kind === 'CLIENT_REFUND') {
      // BR-BANK-044: не більше переплати клієнта в базовій валюті (рахунок розрахунків блокується
      // до кінця транзакції); відмова відкочує й захоплення рядка.
      const conversion = await this.refundConversionWithinBalance(
        tx,
        orgId,
        plan.counterpartyId,
        'client',
        row,
      );
      // BR-BANK-030: гроші повернуто клієнту → він знову винен / його аванс зменшився.
      // Курс — на дату операції рядка; саме проведення датується моментом рознесення (BR-BANK-035).
      await this.settlements.createTransaction(
        orgId,
        {
          counterpartyId: plan.counterpartyId,
          type: 'REFUND_OUT',
          amount: Number(row.amount),
          currencyId: row.currencyId,
          conversion,
          documentType: 'BankTransaction',
          documentId: txId,
          createdBy: userId,
        },
        tx,
      );
    }

    if (plan.kind === 'SUPPLIER_REFUND_IN') {
      // BR-BANK-046: постачальник повернув гроші → наш аванс йому меншає (як повернення в касі,
      // BR-CASH-019); не більше аванса в базовій валюті.
      const conversion = await this.refundConversionWithinBalance(
        tx,
        orgId,
        plan.counterpartyId,
        'supplier',
        row,
      );
      await this.settlements.createTransaction(
        orgId,
        {
          counterpartyId: plan.counterpartyId,
          type: 'SUPPLIER_PAYMENT_RETURN',
          amount: Number(row.amount),
          currencyId: row.currencyId,
          conversion,
          documentType: 'BankTransaction',
          documentId: txId,
          createdBy: userId,
        },
        tx,
      );
    }

    if (plan.kind === 'CASH_WITHDRAWAL') {
      // BR-BANK-034: готівка, знята з рахунку, надходить у касу приводом «Зняття з банку»
      // (BR-BANK-047). Без статті руху коштів — це переміщення власних грошей, а не дохід.
      // Фіскальна каса без відкритої зміни → 400 із CashService, і транзакція відкочує
      // захоплення рядка.
      const operation = await this.cash.createOperation(
        orgId,
        {
          cashRegisterId: plan.cashRegisterId,
          direction: 'IN',
          reason: 'BANK_WITHDRAWAL',
          // Стаття, закріплена за приводом (BR-CASH-022), зробила б зняття з рахунку доходом
          // у звіті за статтями.
          withoutCategory: true,
          amount: Number(row.amount),
          documentType: 'BankTransaction',
          documentId: txId,
          createdBy: userId,
        },
        tx,
      );
      await tx.bankTransaction.updateMany({
        where: { id: txId, orgId },
        data: { cashOperationId: operation.id },
      });
    }
  }

  /**
   * BR-BANK-044 / 046: курс рядка на дату операції (BR-BANK-035) і перевірка, що сума в базовій
   * валюті не більша за переплату клієнта / аванс постачальнику. Повертає ту саму конверсію, якою
   * проводиться повернення: звірене й проведене — одна сума. Рахунок розрахунків блокується до
   * кінця транзакції — дві паралельні видачі на ту саму переплату не пройдуть обидві.
   */
  private async refundConversionWithinBalance(
    tx: Prisma.TransactionClient,
    orgId: string,
    counterpartyId: string,
    side: 'client' | 'supplier',
    row: { currencyId: string; amount: Prisma.Decimal | number; operationDate: Date },
  ): Promise<{ rateUsed: number; amountBase: number }> {
    const available = await this.settlements.lockRefundAvailable(orgId, counterpartyId, side, tx);
    const conv = await this.exchangeRates.resolveBaseConversion(
      orgId,
      row.currencyId,
      row.operationDate,
      Number(row.amount),
      true,
    );
    await this.settlements.assertRefundWithin(orgId, side, available, conv.amountBase);
    return conv;
  }

  /**
   * BR-BANK-028 / 029: нова оплата постачальнику з рядка — у транзакції викликача (Bug #1023):
   *  1) CAS-захоплення рядка (програний → 409 / 404, оплата не створюється);
   *  2) оплата з номером і одразу проведена (`createAndConfirmInTx`, усі BR-SUPPAY-*), з
   *     походженням — цим рядком (`originBankTransactionId`, BR-BANK-039);
   *  3) посилання `supplierPaymentId` у рядку.
   * Відмова будь-якого кроку відкочує всю транзакцію: ні оплати, ні проведення, номер не витрачено,
   * рядок `UNMATCHED`. Проміжного стану, який могло б перехопити скасування рознесення, немає.
   */
  private async reconcileNewSupplierPayment(
    tx: Prisma.TransactionClient,
    orgId: string,
    txId: string,
    plan: NewSupplierPaymentPlan & { prepared: PreparedSupplierPayment },
    userId: string,
  ): Promise<void> {
    const captured = await tx.bankTransaction.updateMany({
      where: { id: txId, orgId, deletedAt: null, status: 'UNMATCHED' },
      data: {
        status: 'MATCHED',
        matchedType: 'SUPPLIER_PAYMENT',
        counterpartyId: plan.supplierId,
        matchedAt: new Date(),
        matchedBy: userId,
      },
    });
    if (captured.count === 0) {
      throw await this.captureFailure(tx, orgId, txId);
    }
    const payment = await this.supplierPayments.createAndConfirmInTx(tx, plan.prepared, userId, {
      originBankTransactionId: txId,
    });
    await this.linkSupplierPayment(tx, orgId, txId, payment.id);
  }

  /** Посилання на створену оплату постачальнику в захопленому рядку (одна оплата ↔ один рядок). */
  private async linkSupplierPayment(
    tx: Prisma.TransactionClient,
    orgId: string,
    txId: string,
    supplierPaymentId: string,
  ): Promise<void> {
    const linked = await tx.bankTransaction.updateMany({
      where: {
        id: txId,
        orgId,
        status: 'MATCHED',
        matchedType: 'SUPPLIER_PAYMENT',
        supplierPaymentId: null,
      },
      data: { supplierPaymentId },
    });
    if (linked.count === 0) {
      throw new ConflictException(translateError('err.bankStatement.alreadyMatched', getLocale()));
    }
  }

  /**
   * BR-BANK-039 / 040: скасування рознесення з обов'язковою причиною. Для рядка, рознесеного через
   * `reconcile`, і для `PAYMENT_LINK` (BR-BANK-050: відв'язуються підтверджені оплати, знімається
   * комісія): вхідний, рознесений через `match` зі створенням Payment, → 400 — його знімає лише
   * сторно оплати (`POST /payments/:id/reverse`, BR-PAY-024, «Сторнувати оплату»); не `MATCHED` → 409.
   *
   * Одна транзакція БД: CAS зі статусу `MATCHED` (програний → 409 без другого зворотного запису),
   * потім зворотний ефект. Його збій (наприклад, у касі вже немає готівки) відкочує й CAS —
   * рядок лишається `MATCHED`.
   */
  async unreconcile(
    orgId: string,
    txId: string,
    dto: UnreconcileTransactionDto,
    userId: string,
  ): Promise<BankTransactionResponseDto> {
    const row = await this.prisma.bankTransaction.findFirst({
      where: { id: txId, orgId, deletedAt: null },
      select: {
        status: true,
        matchedType: true,
        paymentId: true,
        amount: true,
        currencyId: true,
        operationDate: true,
        counterpartyId: true,
        supplierPaymentId: true,
        expenseCategoryId: true,
        payrollPeriodId: true,
        employeeId: true,
        transferBankAccountId: true,
        cashOperationId: true,
        feeAmount: true,
        matchedAt: true,
        // BR-BANK-039: оплату, створену з цього рядка, скасування сторнує; прив'язану — лише відв'язує.
        supplierPayment: { select: { originBankTransactionId: true } },
      },
    });
    if (!row) {
      throw new NotFoundException(translateError('err.bankStatement.txNotFound', getLocale()));
    }
    // Вхідний вид без paymentId — рядок, що застряг до 2026-11-06 (рознесення йшло кількома
    // комітами, Bug #1023): теж не наш випадок — його знімає лише сторно оплати.
    if (row.paymentId || (row.status === 'MATCHED' && isInMatchType(row.matchedType))) {
      throw new BadRequestException(
        translateError('err.bankStatement.unmatchIncomingUnsupported', getLocale()),
      );
    }
    const matchedType = row.matchedType;
    if (row.status !== 'MATCHED' || !matchedType) {
      throw new ConflictException(translateError('err.bankStatement.notMatched', getLocale()));
    }
    const reason = dto.reason.trim();
    const amount = Number(row.amount);
    const notMatched = () =>
      new ConflictException(translateError('err.bankStatement.notMatched', getLocale()));

    // BR-BANK-050: скільки підтверджених оплат відв'язано (лише PAYMENT_LINK).
    let releasedPayments: number | undefined;
    await this.prisma.$transaction(
      async tx => {
        const released = await tx.bankTransaction.updateMany({
          where: {
            id: txId,
            orgId,
            deletedAt: null,
            status: 'MATCHED',
            paymentId: null,
            matchedType,
            // Звільняємо саме ТЕ рознесення, яке прочитали вище: між читанням і цим записом рядок
            // могли скасувати й рознести знову тим самим видом на іншого контрагента чи касу —
            // тоді сторно пішло б на старі дані. `matchedAt` — мітка рознесення; посилання, що
            // визначають зворотний запис, звіряються теж.
            matchedAt: row.matchedAt,
            counterpartyId: row.counterpartyId,
            supplierPaymentId: row.supplierPaymentId,
            cashOperationId: row.cashOperationId,
          },
          data: {
            ...UNMATCHED_STATE,
            unmatchReason: reason,
            unmatchedAt: new Date(),
            unmatchedBy: userId,
          },
        });
        if (released.count === 0) {
          throw notMatched();
        }

        if (matchedType === 'PAYMENT_LINK') {
          // BR-BANK-050: оплати лишаються як є (борг погасили вони самі) — знімається лише
          // підтвердження; комісія зникає з P&L разом із рознесенням рядка (BR-BANK-052).
          const unlinked = await tx.payment.updateMany({
            where: { orgId, settledBankTransactionId: txId },
            data: { settledBankTransactionId: null },
          });
          releasedPayments = unlinked.count;
        }

        if (matchedType === 'CLIENT_REFUND' || matchedType === 'SUPPLIER_REFUND_IN') {
          if (!row.counterpartyId) throw notMatched();
          const toClient = matchedType === 'CLIENT_REFUND';
          // Сторно дзеркалить ПОЧАТКОВЕ проведення: його суму, валюту, курс і суму в базовій
          // валюті (CLIENT_REFUND; BR-BANK-046 — SUPPLIER_REFUND_IN). Перераховувати за курсом на
          // `operationDate` не можна — курс на цю дату могли додати чи виправити вже після
          // рознесення, і в балансі контрагента лишилась би різниця. Останнє початкове проведення
          // цього рядка — саме те, що скасовуємо: кожне попереднє вже має сторно.
          const original = await tx.settlementTransaction.findFirst({
            where: {
              orgId,
              documentType: 'BankTransaction',
              documentId: txId,
              type: toClient ? 'REFUND_OUT' : 'SUPPLIER_PAYMENT_RETURN',
            },
            orderBy: { createdAt: 'desc' },
            select: { amount: true, currencyId: true, amountBase: true, rateUsed: true },
          });
          if (!original || original.amountBase == null || original.rateUsed == null) {
            throw notMatched();
          }
          await this.settlements.createTransaction(
            orgId,
            {
              counterpartyId: row.counterpartyId,
              type: toClient ? 'REFUND_OUT_CANCEL' : 'SUPPLIER_PAYMENT_RETURN_CANCEL',
              amount: Number(original.amount),
              currencyId: original.currencyId ?? undefined,
              conversion: {
                rateUsed: Number(original.rateUsed),
                amountBase: Number(original.amountBase),
              },
              documentType: 'BankTransaction',
              documentId: txId,
              notes: reason,
              createdBy: userId,
            },
            tx,
          );
        }

        if (matchedType === 'CASH_WITHDRAWAL') {
          // Готівка повертається з ТІЄЇ Ж каси, куди надійшла, приводом «Здача в банк» (BR-BANK-047).
          // Каса append-only: початкова операція лишається, додається зворотна. Овердрафт → 400 із
          // CashService і відкат усієї транзакції.
          const original = row.cashOperationId
            ? await tx.cashOperation.findFirst({
                where: { id: row.cashOperationId, orgId },
                select: { cashRegisterId: true, amountBase: true, rateUsed: true },
              })
            : null;
          if (!original) throw notMatched();
          // F9: сторно дзеркалить курс і базову суму ОРИГІНАЛУ (як CLIENT_REFUND вище), а не
          // перераховує за now(). Інакше для валютної каси два amountBase розходяться й base-view
          // готівки дрейфує. Legacy-операції без збереженого курсу (amountBase/rateUsed null) —
          // поточний now()-fallback (cash.createOperation конвертує сам).
          const conversion =
            original.amountBase != null && original.rateUsed != null
              ? {
                  rateUsed: Number(original.rateUsed),
                  amountBase: Number(original.amountBase),
                }
              : undefined;
          await this.cash.createOperation(
            orgId,
            {
              cashRegisterId: original.cashRegisterId,
              direction: 'OUT',
              reason: 'BANK_DEPOSIT',
              withoutCategory: true, // зворотний рух того самого переміщення — теж без статті
              amount,
              ...(conversion ? { conversion } : {}),
              documentType: 'BankTransaction',
              documentId: txId,
              notes: reason,
              createdBy: userId,
            },
            tx,
          );
        }
        // SUPPLIER_PAYMENT: оплату, СТВОРЕНУ з цього рядка, — сторно в цій самій транзакції (борг
        // постачальнику повертається, BR-SUPPAY-012; документ проводки — рядок); оплату, до якої
        // рядок лише прив'язали, — лише відв'язка (вона була проведена окремою дією і лишається).
        // Уже сторнована оплата → 400 і відкат звільнення рядка.
        if (
          matchedType === 'SUPPLIER_PAYMENT' &&
          row.supplierPaymentId &&
          row.supplierPayment?.originBankTransactionId === txId
        ) {
          await this.supplierPayments.reverse(
            orgId,
            row.supplierPaymentId,
            { bankTransactionId: txId, reason, userId },
            tx,
          );
        }
        // EXPENSE / PAYROLL / TRANSFER — знімається сама класифікація.
      },
      { timeout: TRANSACTION_TIMEOUT_MS },
    );

    // Рядок зберігає лише ОСТАННЄ скасування; повна історія — у журналі аудиту (поза транзакцією,
    // як у CashService: збій запису аудиту не має відкочувати вже проведене сторно).
    await this.audit
      .record(
        orgId,
        'BankTransaction',
        txId,
        'UPDATE',
        userId,
        {
          status: 'MATCHED',
          matchedType,
          counterpartyId: row.counterpartyId,
          supplierPaymentId: row.supplierPaymentId,
          expenseCategoryId: row.expenseCategoryId,
          payrollPeriodId: row.payrollPeriodId,
          employeeId: row.employeeId,
          transferBankAccountId: row.transferBankAccountId,
          cashOperationId: row.cashOperationId,
          feeAmount: row.feeAmount != null ? Number(row.feeAmount) : null,
          unmatchReason: null,
        },
        {
          status: 'UNMATCHED',
          matchedType: null,
          ...NO_OUTGOING_LINKS,
          cashOperationId: null,
          feeAmount: null,
          unmatchReason: reason,
          ...(releasedPayments !== undefined ? { releasedPayments } : {}),
        },
      )
      .catch(e =>
        this.logger.warn(
          `Аудит скасування рознесення ${txId} не записано: ${e instanceof Error ? e.message : e}`,
        ),
      );

    const response = await this.loadResponse(orgId, txId);
    return releasedPayments !== undefined ? { ...response, releasedPayments } : response;
  }

  /** Позначити транзакцію IGNORED (CAS UNMATCHED→IGNORED + причина). Payment НЕ створюється. */
  async ignoreTransaction(
    orgId: string,
    txId: string,
    dto: IgnoreTransactionDto,
  ): Promise<BankTransactionResponseDto> {
    const marked = await this.prisma.bankTransaction.updateMany({
      where: { id: txId, orgId, deletedAt: null, status: 'UNMATCHED', paymentId: null },
      data: { status: 'IGNORED', ignoreReason: dto.reason },
    });
    if (marked.count === 0) {
      const exists = await this.prisma.bankTransaction.findFirst({
        where: { id: txId, orgId, deletedAt: null },
        select: { id: true },
      });
      if (!exists) {
        throw new NotFoundException(translateError('err.bankStatement.txNotFound', getLocale()));
      }
      throw new ConflictException(translateError('err.bankStatement.notUnmatched', getLocale()));
    }
    const updated = await this.prisma.bankTransaction.findFirstOrThrow({
      where: { id: txId, orgId },
    });
    return toBankTransactionResponseDto(updated);
  }
}
