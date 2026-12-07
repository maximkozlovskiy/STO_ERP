import { PaymentSourceType, type BankTransactionStatus, type Prisma } from '@prisma/client';
import { formatPersonName } from '@sto/shared';
import {
  PAYMENT_SETTLEMENT_TYPES,
  type PaymentRegistrySource,
  type PaymentSettlementType,
} from './payments.dto';
import { paymentsInCashDesk, type PaymentCashDeskFields } from './payment-cash-desk';

/**
 * BR-PAY-036: реєстр «Оплати клієнтів». Джерело оплати — одне з чотирьох, взаємовиключних; фільтр
 * (`paymentSourceWhere`) і поле рядка (`paymentRegistrySource`) — з одного опису, щоб рядок із
 * колонкою «Каса» не зникав із відбору «Каса».
 */
export function paymentRegistrySource(p: {
  onlinePaymentIntentId: string | null;
  sourceType: string | null;
  cashRegisterId: string | null;
}): PaymentRegistrySource {
  if (p.onlinePaymentIntentId) return 'ONLINE';
  if (p.sourceType === PaymentSourceType.CASH_REGISTER || p.cashRegisterId) return 'CASH_REGISTER';
  if (p.sourceType === PaymentSourceType.BANK_ACCOUNT) return 'BANK_ACCOUNT';
  return 'NONE';
}

/** Умова `where` для `?source=` — дзеркало `paymentRegistrySource`. */
export function paymentSourceWhere(source: PaymentRegistrySource): Prisma.PaymentWhereInput {
  switch (source) {
    case 'ONLINE':
      return { onlinePaymentIntentId: { not: null } };
    case 'CASH_REGISTER':
      return {
        onlinePaymentIntentId: null,
        OR: [{ sourceType: PaymentSourceType.CASH_REGISTER }, { cashRegisterId: { not: null } }],
      };
    case 'BANK_ACCOUNT':
      return {
        onlinePaymentIntentId: null,
        cashRegisterId: null,
        sourceType: PaymentSourceType.BANK_ACCOUNT,
      };
    case 'NONE':
      // `sourceType: null` — і без каси: оплата з касою, але без типу, — «Каса» (див. вище).
      return { onlinePaymentIntentId: null, cashRegisterId: null, sourceType: null };
    default: {
      const unknownSource: never = source;
      throw new Error(`Невідоме джерело оплати: ${String(unknownSource)}`);
    }
  }
}

/**
 * Рядок виписки, з якого створено оплату (BR-PAY-037 — походження, а не живий зв'язок `paymentId`,
 * який сторно знімає): живий (не видалений) — інакше оплата «не з виписки».
 */
const LIVE_BANK_ROW: Prisma.BankTransactionWhereInput = { deletedAt: null };

/** Умова `where` для `?fromBank=` — за походженням, тож і сторновані (BR-PAY-036, доповнення). */
export function paymentFromBankWhere(fromBank: boolean): Prisma.PaymentWhereInput {
  return fromBank
    ? { originBankTransaction: { is: LIVE_BANK_ROW } }
    : { NOT: { originBankTransaction: { is: LIVE_BANK_ROW } } };
}

/**
 * Умова `where` для `?reconciled=` (BR-PAY-036, доповнення 2026-12-07): `true` — є рядок походження
 * чи підтвердження (BR-BANK-050); `false` — безготівкова оплата на банківський рахунок (не в касі,
 * зокрема онлайн), не сторнована, без жодного з двох рядків — та, що ще чекає виписки.
 * Оплати без призначення (до BR-PAY-023) у `false` не входять: серед них є готівкові з рядком
 * каси, яких `where` не відрізнить (`paymentsInCashDesk`).
 */
export function paymentReconciledWhere(reconciled: boolean): Prisma.PaymentWhereInput {
  return reconciled
    ? {
        OR: [
          { originBankTransaction: { is: LIVE_BANK_ROW } },
          { settledBankTransactionId: { not: null } },
        ],
      }
    : {
        reversedAt: null,
        cashRegisterId: null,
        sourceType: PaymentSourceType.BANK_ACCOUNT,
        settledBankTransactionId: null,
        NOT: { originBankTransaction: { is: LIVE_BANK_ROW } },
      };
}

/** Що список читає понад поля самої оплати (номери документів, шлюз, рядок виписки, автор сторно). */
export const PAYMENT_REGISTRY_INCLUDE = {
  invoice: { select: { number: true } },
  workOrder: { select: { number: true } },
  onlinePaymentIntent: { select: { gateway: true } },
  // BR-PAY-037: рядок походження (лишається й після сторно); його `paymentId` і статус кажуть,
  // чи рядок звільнено сторно і чи рознесено заново.
  originBankTransaction: {
    select: { id: true, operationDate: true, deletedAt: true, paymentId: true, status: true },
  },
  // BR-BANK-050: рядок, що підтвердив наявну оплату.
  settledBankTransaction: { select: { id: true, operationDate: true } },
  reversedByEmployee: { select: { firstName: true, lastName: true } },
} satisfies Prisma.PaymentInclude;

/** Оплата, як її читає список (`PAYMENT_INCLUDE` + `PAYMENT_REGISTRY_INCLUDE`). */
export interface PaymentRegistrySourceRow extends PaymentCashDeskFields {
  onlinePaymentIntentId: string | null;
  invoice?: { number: string } | null;
  workOrder?: { number: string } | null;
  onlinePaymentIntent?: { gateway: string } | null;
  originBankTransaction?: {
    id: string;
    operationDate: Date;
    deletedAt: Date | null;
    paymentId: string | null;
    status: BankTransactionStatus;
  } | null;
  settledBankTransaction?: { id: string; operationDate: Date } | null;
  reversedByEmployee?: { firstName: string | null; lastName: string | null } | null;
}

/** Поля рядка реєстру (BR-PAY-036), що додаються до `PaymentResponseDto` у списку. */
export interface PaymentRegistryFields {
  source: PaymentRegistrySource;
  invoiceNumber: string | null;
  workOrderNumber: string | null;
  isOnline: boolean;
  gateway: string | null;
  inCashDesk: boolean;
  cashOperationId: string | null;
  cashOperationRegisterId: string | null;
  fromBankTransactionId: string | null;
  bankOperationDate: string | null;
  originBankRowReleased: boolean;
  originBankRowStatus: BankTransactionStatus | null;
  settledBankTransactionId: string | null;
  settledBankOperationDate: string | null;
  settlementKind: PaymentSettlementType | null;
  reversedByName: string | null;
}

const SETTLEMENT_KINDS = new Set<string>(PAYMENT_SETTLEMENT_TYPES);

/** `@db.Date`: дата без часу — північ UTC, тож ISO-дата і є календарна дата рядка виписки. */
const ymdOf = (d: Date): string => d.toISOString().slice(0, 10);

type RegistryDb = Pick<Prisma.TransactionClient, 'cashOperation' | 'settlementTransaction'>;

/**
 * Поля реєстру для сторінки оплат: три запити на сторінку, а не на рядок — ознака каси
 * (`paymentsInCashDesk`, та сама, що в «Пов'язаних документах» і відмові `reverseNonCash`),
 * первинні рядки каси (не сторно — у сторно `reversalOfId`; лише чинних кас) і проводки оплат (вид: оплата, аванс,
 * повернення; сторно має інший тип і сюди не потрапляє).
 */
export async function paymentRegistryFields(
  db: RegistryDb,
  orgId: string,
  payments: readonly PaymentRegistrySourceRow[],
): Promise<Map<string, PaymentRegistryFields>> {
  const out = new Map<string, PaymentRegistryFields>();
  if (payments.length === 0) return out;
  const ids = payments.map(p => p.id);
  const inCash = await paymentsInCashDesk(db, orgId, payments);
  const cashIds = ids.filter(id => inCash.has(id));
  const [cashRows, settlementRows] = await Promise.all([
    cashIds.length > 0
      ? db.cashOperation.findMany({
          where: {
            orgId,
            documentType: 'Payment',
            documentId: { in: cashIds },
            reversalOfId: null,
            // Видаленої каси сторінка «Каса» не показує: перехід туди не знайшов би рядка.
            cashRegister: { is: { deletedAt: null } },
          },
          select: { id: true, documentId: true, cashRegisterId: true },
          orderBy: { createdAt: 'asc' },
          take: cashIds.length * 2,
        })
      : Promise.resolve([]),
    db.settlementTransaction.findMany({
      where: {
        orgId,
        documentType: 'Payment',
        documentId: { in: ids },
        type: { in: [...PAYMENT_SETTLEMENT_TYPES] },
      },
      select: { documentId: true, type: true },
      orderBy: { createdAt: 'asc' },
      take: ids.length * 2,
    }),
  ]);
  const cashOpByPayment = new Map<string, { id: string; cashRegisterId: string }>();
  for (const r of cashRows) {
    if (r.documentId && !cashOpByPayment.has(r.documentId))
      cashOpByPayment.set(r.documentId, { id: r.id, cashRegisterId: r.cashRegisterId });
  }
  const kindByPayment = new Map<string, PaymentSettlementType>();
  for (const r of settlementRows) {
    if (r.documentId && !kindByPayment.has(r.documentId) && SETTLEMENT_KINDS.has(r.type))
      kindByPayment.set(r.documentId, r.type as PaymentSettlementType);
  }
  for (const p of payments) {
    const origin =
      p.originBankTransaction && !p.originBankTransaction.deletedAt
        ? p.originBankTransaction
        : null;
    const settled = p.settledBankTransaction ?? null;
    const reverser = p.reversedByEmployee;
    out.set(p.id, {
      source: paymentRegistrySource(p),
      invoiceNumber: p.invoice?.number ?? null,
      workOrderNumber: p.workOrder?.number ?? null,
      isOnline: p.onlinePaymentIntentId != null,
      gateway: p.onlinePaymentIntent?.gateway ?? null,
      inCashDesk: inCash.has(p.id),
      cashOperationId: cashOpByPayment.get(p.id)?.id ?? null,
      // Каса рядка, а не оплати: стара готівкова оплата (до BR-PAY-023) каси в собі не має.
      cashOperationRegisterId: cashOpByPayment.get(p.id)?.cashRegisterId ?? null,
      fromBankTransactionId: origin?.id ?? null,
      bankOperationDate: origin ? ymdOf(origin.operationDate) : null,
      // Сторно звільнило рядок (BR-BANK-040): він більше не вказує на цю оплату.
      originBankRowReleased: origin != null && origin.paymentId !== p.id,
      originBankRowStatus: origin?.status ?? null,
      settledBankTransactionId: settled?.id ?? null,
      settledBankOperationDate: settled ? ymdOf(settled.operationDate) : null,
      settlementKind: kindByPayment.get(p.id) ?? null,
      reversedByName: reverser
        ? formatPersonName(reverser.lastName, reverser.firstName) || null
        : null,
    });
  }
  return out;
}
