// Чиста логіка часткової оплати рахунку (money-model Phase 1). Винесено з
// invoices/page.tsx щоб оптимістичний статус і залишок були одиницею правди й
// покривались unit-тестами (review-fix «Оплатити лишається доступним при частковій оплаті»).
//
// Дзеркалить backend CAS у PaymentsService.create:
//   newPaid >= amount − epsilon ? PAID : PARTIALLY_PAID
// з тим самим epsilon (1e-9) — щоб FE-оптимістичний стан не розходився з persist-станом.

const EPSILON = 1e-9;

/** Залишок до сплати = сума − уже сплачено, не менше 0. */
export function invoiceRemaining(amount: number, paidAmount?: number | null): number {
  return Math.max(amount - (paidAmount ?? 0), 0);
}

/**
 * Оптимістичний статус рахунку ПІСЛЯ оплати `payAmount`.
 * Повне покриття залишку → 'PAID'; часткове → 'PARTIALLY_PAID'
 * (тоді кнопка «Оплатити» лишається доступною).
 */
export function optimisticInvoiceStatus(
  amount: number,
  prevPaid: number | null | undefined,
  payAmount: number,
): 'PAID' | 'PARTIALLY_PAID' {
  const newPaidTotal = (prevPaid ?? 0) + payAmount;
  return newPaidTotal >= amount - EPSILON ? 'PAID' : 'PARTIALLY_PAID';
}

/** Частки платників наряду з `GET /invoices/from-work-order/:id/all` (BR-INV-029). */
export interface WorkOrderPayerShareSums {
  thirdPartyIssued: number;
  customerShare: number;
  customerPaid: number;
}

/** Що платить замовник наряду: сума і сплачене, на яких стоїть межа його оплати. */
export interface CustomerPaySums {
  amount: number;
  paidAmount: number;
  /** Частину наряду виставлено іншим платникам — сума тут лише частка замовника. */
  customerShare: boolean;
}

/**
 * BR-PAY-034: частину наряду виставлено іншим платникам (страховій) — замовник платить лише свою
 * частку (сума наряду − виставлене іншим), а сплачене ним — без оплат інших платників. Без
 * виставлених рахунків іншим платникам (чи без даних про них) — сума й сплачене наряду. Одне місце
 * для всіх «Оплатити» наряду (сторінка й картка наряду): межу тримає сервер, і вікно, що пропонує
 * залишок усього наряду, отримало б відмову «Сума перевищує несплачену частку замовника».
 */
export function customerPaySums(
  wo: { totalAmount: number; paidAmount?: number | null },
  shares?: WorkOrderPayerShareSums | null,
): CustomerPaySums {
  if (shares && shares.thirdPartyIssued > 0) {
    return { amount: shares.customerShare, paidAmount: shares.customerPaid, customerShare: true };
  }
  return { amount: wo.totalAmount, paidAmount: wo.paidAmount ?? 0, customerShare: false };
}
