import type { ApiSchema } from '@sto/shared';
import type { PanelFieldDef } from '@/lib/panel-schema';

/** Спосіб оплати (`GET /payment-methods`) — рядок вкладки «НДІ → Оплата». */
export type PaymentMethodRow = ApiSchema<'PaymentMethodResponseDto'>;

/**
 * Бокова панель способу оплати (TECH-DEBT №25). Назва — заголовок панелі, код — підзаголовок.
 * Стан, надходження коштів, прапорці й тип — з перевизначень сторінки (підписи з перекладу,
 * назва каси чи рахунку від сервера).
 */
export const PAYMENT_METHOD_PANEL_SCHEMA = [
  { key: 'isActive', label: 'Стан', always: true },
  { key: 'defaultSourceType', label: 'Надходження' },
  { key: 'isCash', label: 'Готівка' },
  { key: 'requiresFiscal', label: 'Фіскальний (ПРРО)' },
  { key: 'isSystem', label: 'Тип' },
  { key: 'updatedAt', label: 'Змінено', type: 'datetime' },
] as const satisfies readonly PanelFieldDef<PaymentMethodRow>[];
