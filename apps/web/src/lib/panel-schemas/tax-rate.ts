import type { PanelFieldDef } from '@/lib/panel-schema';

/**
 * Ставка ПДВ (`GET /settings/tax-rates`) — рядок вкладки «НДІ → Ставки ПДВ». Типу відповіді в
 * OpenAPI немає (`SettingsController.getTaxRates` без DTO відповіді), тож рядок описано тут.
 */
export interface TaxRateRow {
  id: string;
  name: string;
  rate: number;
  isDefault: boolean;
  isActive: boolean;
  /**
   * BR-INV-027: ставку вже застосовано в документах — її число не змінюється (лише назва й
   * активність). Є лише у відповіді списку, не в POST / PATCH.
   */
  inUse?: boolean;
}

/**
 * Бокова панель ставки ПДВ (TECH-DEBT №25). Назва — заголовок панелі. Ставка, стан і прапорці — з
 * перевизначень сторінки (відсоток, підписи з перекладу).
 */
export const TAX_RATE_PANEL_SCHEMA = [
  { key: 'rate', label: 'Ставка', always: true },
  { key: 'isActive', label: 'Стан' },
  { key: 'isDefault', label: 'За замовчуванням' },
  { key: 'inUse', label: 'Застосована в документах' },
] as const satisfies readonly PanelFieldDef<TaxRateRow>[];
