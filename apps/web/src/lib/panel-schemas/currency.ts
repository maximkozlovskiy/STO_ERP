import type { ApiSchema } from '@sto/shared';
import type { PanelFieldDef } from '@/lib/panel-schema';

/** Валюта (`GET /currencies`) — рядок вкладки «НДІ → Валюти». */
export type CurrencyRow = ApiSchema<'CurrencyResponseDto'>;

/**
 * Бокова панель валюти (TECH-DEBT №25). Назва — заголовок панелі, код — підзаголовок. Тип,
 * автозавантаження НБУ й надбавка — з перевизначень сторінки.
 */
export const CURRENCY_PANEL_SCHEMA = [
  { key: 'code', label: 'Код (ISO 4217)', always: true },
  { key: 'symbol', label: 'Символ' },
  { key: 'fullName', label: 'Повна назва' },
  { key: 'internationalName', label: 'Міжнародна назва' },
  { key: 'isSystem', label: 'Тип' },
  { key: 'nbuFetchEnabled', label: 'Курс з НБУ' },
  { key: 'nbuMarkupPercent', label: 'Надбавка до курсу НБУ' },
  { key: 'createdAt', label: 'Створено', type: 'datetime' },
] as const satisfies readonly PanelFieldDef<CurrencyRow>[];
