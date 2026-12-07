import type { ApiSchema } from '@sto/shared';
import type { PanelFieldDef } from '@/lib/panel-schema';

/** Курс валюти (`GET /exchange-rates`) — рядок вкладки «НДІ → Курси валют». */
export type ExchangeRateRow = ApiSchema<'ExchangeRateResponseDto'>;

/**
 * Бокова панель курсу валюти (TECH-DEBT №25). Код валюти й дата — заголовок панелі, назва валюти —
 * підзаголовок. Курс — з перевизначення сторінки («1 USD = 41,25 UAH»).
 */
export const EXCHANGE_RATE_PANEL_SCHEMA = [
  { key: 'rate', label: 'Курс', always: true },
  { key: 'date', label: 'Дата', type: 'date' },
  { key: 'coefficient', label: 'Кількість одиниць', type: 'number' },
  { key: 'currencyName', label: 'Валюта' },
  { key: 'updatedAt', label: 'Змінено', type: 'datetime' },
] as const satisfies readonly PanelFieldDef<ExchangeRateRow>[];
