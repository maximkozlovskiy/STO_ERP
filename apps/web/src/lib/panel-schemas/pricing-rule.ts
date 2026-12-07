/**
 * Бокова панель правила ціноутворення (`/pricing-rules`, TECH-DEBT №25).
 *
 * Окремий файл, а не `lib/panel-schema.ts`: схема належить лише сторінці правил. Значення (для
 * грейдів — їх перелік), область, тип, статус і постачальник — з перевизначеннями сторінки
 * (переклад типів, підпис області «Товари: N / Категорія / Весь асортимент» — той самий, що в
 * колонці таблиці).
 */
import type { PanelFieldDef } from '@/lib/panel-schema';
import type { PricingRule } from '@/hooks/api/usePricingRules';

export const PRICING_RULE_PANEL_SCHEMA = [
  { key: 'isActive', label: 'Статус', always: true },
  { key: 'type', label: 'Тип' },
  { key: 'percentValue', label: 'Значення' },
  { key: 'roundTo', label: 'Округлення' },
  { key: 'priority', label: 'Пріоритет', type: 'number' },
  { key: 'supplierName', label: 'Постачальник' },
  { key: 'brandName', label: 'Бренд' },
  { key: 'goodsCount', label: 'Область' },
  { key: 'goodsPreview', label: 'Товари' },
  { key: 'createdAt', label: 'Дата створення', type: 'date' },
] as const satisfies readonly PanelFieldDef<PricingRule>[];
