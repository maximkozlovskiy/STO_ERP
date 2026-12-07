import type { ApiSchema } from '@sto/shared';
import type { PanelFieldDef } from '@/lib/panel-schema';

/** Каса (`GET /cash-registers`) — рядок вкладки «Каса → Каси». */
export type CashRegisterRow = ApiSchema<'CashRegisterResponseDto'>;

/**
 * Бокова панель каси (TECH-DEBT №25). Назва — заголовок панелі, філія — підзаголовок. Тип, ПРРО,
 * валюта й суми — з перевизначеннями сторінки (підпис типу, назва провайдера, символ валюти каси).
 */
export const CASH_REGISTER_PANEL_SCHEMA = [
  { key: 'balance', label: 'Залишок', always: true },
  { key: 'isFiscal', label: 'Тип' },
  { key: 'currencyCode', label: 'Валюта' },
  { key: 'branchName', label: 'Філія' },
  { key: 'fiscalProvider', label: 'ПРРО' },
  { key: 'providerCashRegisterId', label: 'ID каси в ПРРО' },
  { key: 'initialBalance', label: 'Початковий залишок' },
  { key: 'createdAt', label: 'Створено', type: 'datetime' },
] as const satisfies readonly PanelFieldDef<CashRegisterRow>[];
