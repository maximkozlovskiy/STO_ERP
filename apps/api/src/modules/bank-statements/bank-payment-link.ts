import { BadRequestException } from '@nestjs/common';
import { PaymentSourceType, type Prisma } from '@prisma/client';
import { translateError } from '@sto/shared';
import { getLocale } from '../../common/tenant/tenant-context';
import { kyivDayEnd, kyivDayStart, kyivYmd } from '../../common/utils/kyiv-date';
import { paymentsInCashDesk } from '../payments/payment-cash-desk';

// BR-BANK-050 / 051: які наявні оплати клієнтів може підтвердити вхідний рядок виписки. Одне місце
// для кандидатів (`GET …/payment-candidates`), перевірки прив'язки, ознаки `hasPaymentCandidate`
// списку і пропуску авто-рознесення при автоматичному отриманні виписки — щоб «кандидат» і «можна
// прив'язати» не розійшлися. Нічого не пише.

/** Типовий період кандидатів: від дати операції мінус стільки днів — до кінця її київської доби. */
export const CANDIDATE_LOOKBACK_DAYS = 14;
/** Найдовший період пошуку кандидатів (днів між `from` і `to`). */
export const CANDIDATE_RANGE_MAX_DAYS = 92;
/** Скільки кандидатів віддає пошук (новіші першими). */
export const CANDIDATE_LIMIT = 200;

const DAY_MS = 86_400_000;

/** Поля рядка виписки, від яких залежить, які оплати він може підтвердити. */
export interface LinkTargetRow {
  bankAccountId: string;
  currencyId: string;
}

/** Суми в копійках рівні (поріг — пів копійки, гасить лише похибку Number). */
export const sameMoney = (a: Prisma.Decimal | number, b: Prisma.Decimal | number): boolean =>
  Math.abs(Number(a) - Number(b)) < 0.005;

/** Валюта оплати: `currencyId` або, без нього, базова (історичні оплати). */
const paymentCurrency = (currencyId: string | null, baseCurrencyId: string | null) =>
  currencyId ?? baseCurrencyId;

/**
 * Умови кандидата, що виражаються в `where` (BR-BANK-050): оплата цієї організації, не сторнована,
 * не створена з рядка виписки, не підтверджена іншим рядком, не в касі за призначенням, на рахунок
 * рядка або без банківського рахунку, у валюті рахунку рядка. Стара оплата без призначення з рядком
 * каси (`paymentsInCashDesk`) у `where` не виражається — її відсіює `withoutCashDesk`.
 */
export function linkableWhere(
  orgId: string,
  row: LinkTargetRow,
  baseCurrencyId: string | null,
): Prisma.PaymentWhereInput {
  const currency: Prisma.PaymentWhereInput =
    row.currencyId === baseCurrencyId
      ? { OR: [{ currencyId: null }, { currencyId: row.currencyId }] }
      : { currencyId: row.currencyId };
  return {
    orgId,
    reversedAt: null,
    originBankTransactionId: null,
    settledBankTransactionId: null,
    cashRegisterId: null,
    AND: [
      // `sourceType: { not: CASH_REGISTER }` відкинув би NULL (оплати без призначення) — явний OR.
      { OR: [{ sourceType: null }, { sourceType: PaymentSourceType.BANK_ACCOUNT }] },
      { OR: [{ bankAccountId: row.bankAccountId }, { bankAccountId: null }] },
      currency,
    ],
  };
}

/** Поля оплати, з яких видно, чи можна прив'язати її до рядка. */
export interface LinkablePaymentFields {
  id: string;
  amount: Prisma.Decimal | number;
  currencyId: string | null;
  bankAccountId: string | null;
  cashRegisterId: string | null;
  sourceType: PaymentSourceType | null;
  reversedAt: Date | null;
  originBankTransactionId: string | null;
  settledBankTransactionId: string | null;
}

/** Те саме, що `linkableWhere`, — над уже прочитаною оплатою (без перевірки каси за рядком каси). */
export function isLinkable(
  p: LinkablePaymentFields,
  row: LinkTargetRow,
  baseCurrencyId: string | null,
): boolean {
  return (
    p.reversedAt == null &&
    p.originBankTransactionId == null &&
    p.settledBankTransactionId == null &&
    p.cashRegisterId == null &&
    p.sourceType !== PaymentSourceType.CASH_REGISTER &&
    (p.bankAccountId == null || p.bankAccountId === row.bankAccountId) &&
    paymentCurrency(p.currencyId, baseCurrencyId) === row.currencyId
  );
}

/** Оплати без тих, що лежать у касі (зокрема старі без призначення з рядком каси, BR-PAY-024). */
export async function withoutCashDesk<
  T extends { id: string; sourceType: PaymentSourceType | null; cashRegisterId: string | null },
>(db: Pick<Prisma.TransactionClient, 'cashOperation'>, orgId: string, rows: T[]): Promise<T[]> {
  if (rows.length === 0) return rows;
  const inCash = await paymentsInCashDesk(db, orgId, rows);
  return inCash.size === 0 ? rows : rows.filter(r => !inCash.has(r.id));
}

/** `YYYY-MM-DD` дати операції (`@db.Date` — північ UTC, тож ISO-дата і є календарна дата). */
export const operationYmd = (d: Date): string => d.toISOString().slice(0, 10);

const shiftYmd = (ymd: string, days: number): string =>
  new Date(new Date(`${ymd}T00:00:00.000Z`).getTime() + days * DAY_MS).toISOString().slice(0, 10);

/**
 * Період кандидатів (BR-BANK-050): типово з `operationDate − 14 днів` до кінця київської доби
 * `operationDate`; задані межі — київські дні включно, не довше 92 днів, `from` ≤ `to`, інакше 400.
 * Повертає межі `createdAt` оплати.
 */
export function candidateWindow(
  operationDate: Date,
  from?: string,
  to?: string,
): { gte: Date; lte: Date } {
  const opYmd = operationYmd(operationDate);
  const toYmd = to ?? opYmd;
  const fromYmd = from ?? shiftYmd(toYmd, -CANDIDATE_LOOKBACK_DAYS);
  const days = (Date.parse(`${toYmd}T00:00:00Z`) - Date.parse(`${fromYmd}T00:00:00Z`)) / DAY_MS;
  if (!(days >= 0 && days <= CANDIDATE_RANGE_MAX_DAYS)) {
    throw new BadRequestException(
      translateError('err.bankStatement.paymentCandidatesRange', getLocale()),
    );
  }
  return { gte: kyivDayStart(fromYmd), lte: kyivDayEnd(toYmd) };
}

/** Як назвати оплату в помилці: номер рахунку чи наряду, інакше дата внесення (ДД.ММ.РРРР). */
export function paymentLabel(p: {
  createdAt: Date;
  invoice?: { number: string } | null;
  workOrder?: { number: string } | null;
}): string {
  if (p.invoice?.number) return p.invoice.number;
  if (p.workOrder?.number) return p.workOrder.number;
  const [y, m, d] = kyivYmd(p.createdAt).split('-');
  return `${d}.${m}.${y}`;
}

/** Рядок виписки, для якого шукається кандидат на ТУ САМУ суму (BR-BANK-051). */
export interface ExactCandidateRow extends LinkTargetRow {
  id: string;
  amount: Prisma.Decimal | number;
  operationDate: Date;
}

/**
 * BR-BANK-051: які з рядків мають кандидата на ту саму суму в типовому періоді — ОДИН запит оплат на
 * всі рядки (і, за потреби, один — рядків каси). `counterpartyId` — лише оплати цього контрагента
 * (авто-рознесення за IBAN). Повертає id рядків.
 */
export async function rowsWithExactCandidate(
  db: Pick<Prisma.TransactionClient, 'payment' | 'cashOperation'>,
  orgId: string,
  rows: readonly ExactCandidateRow[],
  baseCurrencyId: string | null,
  counterpartyId?: string,
): Promise<Set<string>> {
  const found = new Set<string>();
  if (rows.length === 0) return found;
  const windows = rows.map(r => ({ row: r, ...candidateWindow(r.operationDate) }));
  const gte = new Date(Math.min(...windows.map(w => w.gte.getTime())));
  const lte = new Date(Math.max(...windows.map(w => w.lte.getTime())));
  const accounts = [...new Set(rows.map(r => r.bankAccountId))];
  const currencies = [...new Set(rows.map(r => r.currencyId))];
  const amounts = [...new Set(rows.map(r => Number(r.amount).toFixed(2)))];
  const candidates = await db.payment.findMany({
    where: {
      orgId,
      reversedAt: null,
      originBankTransactionId: null,
      settledBankTransactionId: null,
      cashRegisterId: null,
      ...(counterpartyId ? { counterpartyId } : {}),
      amount: { in: amounts.map(Number) },
      createdAt: { gte, lte },
      AND: [
        { OR: [{ sourceType: null }, { sourceType: PaymentSourceType.BANK_ACCOUNT }] },
        { OR: [{ bankAccountId: { in: accounts } }, { bankAccountId: null }] },
        { OR: [{ currencyId: { in: currencies } }, { currencyId: null }] },
      ],
    },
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
      createdAt: true,
    },
    // Кандидатів на сторінку рядків небагато; стеля — проти аномальної бази.
    take: 1000,
  });
  const live = await withoutCashDesk(db, orgId, candidates);
  for (const { row, gte: from, lte: to } of windows) {
    const hit = live.some(
      p =>
        isLinkable(p, row, baseCurrencyId) &&
        sameMoney(p.amount, row.amount) &&
        p.createdAt >= from &&
        p.createdAt <= to,
    );
    if (hit) found.add(row.id);
  }
  return found;
}
