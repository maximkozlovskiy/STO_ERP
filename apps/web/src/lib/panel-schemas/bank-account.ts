import type { ApiSchema } from '@sto/shared';
import type { PanelFieldDef } from '@/lib/panel-schema';

/** Банківський рахунок (`GET /bank-accounts`) — рядок вкладки «Банківські платежі → Банк. рахунки». */
export type BankAccountRow = ApiSchema<'BankAccountResponseDto'>;

/**
 * Бокова панель банківського рахунку (TECH-DEBT №25). Назва — заголовок панелі, IBAN —
 * підзаголовок. Автозавантаження виписки й банк-провайдер — з перевизначень сторінки (людська
 * назва банку з метаданих провайдерів).
 */
export const BANK_ACCOUNT_PANEL_SCHEMA = [
  { key: 'ibanUA', label: 'IBAN', always: true },
  { key: 'currencyCode', label: 'Валюта' },
  { key: 'bankName', label: 'Назва банку' },
  { key: 'mfo', label: 'МФО' },
  { key: 'edrpou', label: 'ЄДРПОУ банку' },
  { key: 'bankAddress', label: 'Адреса банку' },
  { key: 'branchName', label: 'Філія' },
  { key: 'autoPullEnabled', label: 'Авто-підтягування виписки' },
  { key: 'provider', label: 'Банк для авто-підтягування' },
  { key: 'lastPulledAt', label: 'Останнє завантаження', type: 'datetime' },
  { key: 'createdAt', label: 'Створено', type: 'datetime' },
] as const satisfies readonly PanelFieldDef<BankAccountRow>[];
