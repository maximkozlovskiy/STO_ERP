/**
 * Бокова панель оплати постачальнику (вкладка «Оплати постачальникам» у «Купівлі», TECH-DEBT №25).
 *
 * Окремий файл, а не `lib/panel-schema.ts`: схема належить лише цьому списку. Сума (у валюті
 * оплати), джерело («Каса: …» / «Банк: …»), спосіб, замовлення-підстава й статус — з
 * перевизначеннями списку (ті самі підписи, що в колонках таблиці).
 */
import type { PanelFieldDef } from '@/lib/panel-schema';
import type { SupplierPayment } from '@/hooks/api/useSupplierPayments';

export const SUPPLIER_PAYMENT_PANEL_SCHEMA = [
  { key: 'status', label: 'Статус', always: true },
  { key: 'documentDate', label: 'Дата', type: 'date' },
  { key: 'supplierName', label: 'Постачальник' },
  { key: 'amount', label: 'Сума' },
  { key: 'totalAmountBase', label: 'Сума в гривні', type: 'money' },
  { key: 'rateUsed', label: 'Курс' },
  { key: 'sourceName', label: 'Джерело' },
  { key: 'method', label: 'Спосіб' },
  { key: 'purchaseOrderNumber', label: 'Замовлення' },
  { key: 'notes', label: 'Опис' },
  { key: 'createdAt', label: 'Створено', type: 'datetime' },
] as const satisfies readonly PanelFieldDef<SupplierPayment>[];
