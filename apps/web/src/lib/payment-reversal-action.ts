/** Хто сторнує оплату — ті самі ролі, що в маршруту `POST /payments/:id/reverse` і в касі. */
export const PAYMENT_REVERSAL_ROLES = ['OWNER', 'ADMIN', 'ACCOUNTANT'] as const;

/** Поля оплати, з яких видно, яке сторно їй доступне. */
export interface PaymentReversalSubject {
  reversedAt?: string | null;
  isOnline?: boolean;
  fiscalStatus?: string | null;
  /** Ознака сервера: оплата лежить у касі (стара готівкова без `sourceType` теж). */
  inCashDesk?: boolean;
  sourceType?: string | null;
}

/** Яку дію «Сторнувати» пропонує оплата — див. `paymentReversalAction`. */
export type PaymentReversalAction = 'none' | 'fiscalQueued' | 'cashDesk' | 'reverse';

/**
 * Що робить дія «Сторнувати» для оплати клієнта (BR-PAY-024, BR-PAY-036):
 * - `none` — сторнована або онлайн-оплата QR (`err.payment.reversalOnlineQr`): дії немає;
 * - `fiscalQueued` — чек ще в черзі ПРРО (BR-PAY-029): сторно відмовить, лише підказка;
 * - `cashDesk` — оплата в касі: сторнують лише в касі (там сторно — ще й рядок протилежного
 *   напряму, BR-CASH-023); у реєстрі — перехід у касу до її рядка, у «Пов'язаних» — підказка;
 * - `reverse` — безготівкова: вікно сторно з причиною (`PaymentReversalModal`).
 *
 * Одна функція для «Пов'язаних документів» наряду й рахунку (`lib/linked-configs.tsx`) і реєстру
 * «Оплати клієнтів» (`app/(app)/payments`), щоб два входи не розійшлись.
 */
export function paymentReversalAction(row: PaymentReversalSubject): PaymentReversalAction {
  if (row.reversedAt || row.isOnline) return 'none';
  if (row.fiscalStatus === 'QUEUED') return 'fiscalQueued';
  if (row.inCashDesk || row.sourceType === 'CASH_REGISTER') return 'cashDesk';
  return 'reverse';
}

/**
 * Адреса каси з переходом до первинного рядка оплати: каса, київська дата рядка (історія каси
 * фільтрується за днем) і рядок для підсвітки (`CashOperationsTab`).
 */
export function cashOperationHref(target: {
  cashRegisterId: string;
  cashOperationId: string;
  day: string;
}): string {
  const qs = new URLSearchParams({
    register: target.cashRegisterId,
    op: target.cashOperationId,
    date: target.day,
  });
  return `/cash?${qs.toString()}`;
}
