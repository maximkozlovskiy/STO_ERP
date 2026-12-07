/**
 * Параметр адреси оплати постачальнику за посиланням: `openPayment`, а не `open` — `open` на сторінці
 * «Купівля» відкриває картку замовлення (як `openReturn` — повернення). Читає `SupplierPaymentsTab`.
 */
export const SUPPLIER_PAYMENT_URL_PARAM = 'openPayment';

/**
 * Адреса оплати постачальнику в переліку: «Купівля», вкладка «Оплати постачальникам», оплата — у
 * боковій панелі (TECH-DEBT №79). Без id — сама вкладка.
 */
export function supplierPaymentListHref(id: string | null): string {
  return id
    ? `/purchase-orders?tab=payments&${SUPPLIER_PAYMENT_URL_PARAM}=${encodeURIComponent(id)}`
    : '/purchase-orders?tab=payments';
}
