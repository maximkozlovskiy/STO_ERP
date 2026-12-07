import type { ApiSchema } from '@sto/shared';
import type { PanelFieldDef } from '@/lib/panel-schema';

/** Стаття руху коштів (`GET /expense-categories`, вузол дерева) — вкладка «Каса → Статті». */
export type ExpenseCategoryRow = ApiSchema<'ExpenseCategoryResponseDto'>;

/**
 * Бокова панель статті руху коштів (TECH-DEBT №25). Назва — заголовок панелі. Тип, батьківська
 * стаття, привід, стан і підстатті — з перевизначеннями сторінки (переклад типу й приводу, назва
 * батька замість id, кількість підстатей).
 */
export const EXPENSE_CATEGORY_PANEL_SCHEMA = [
  { key: 'type', label: 'Тип', always: true },
  { key: 'isActive', label: 'Стан' },
  { key: 'parentId', label: 'Батьківська стаття' },
  { key: 'defaultReason', label: 'Привід за замовчуванням' },
  { key: 'children', label: 'Підстатті' },
  { key: 'createdAt', label: 'Створено', type: 'datetime' },
  { key: 'deletedAt', label: 'Позначено на видалення', type: 'datetime' },
] as const satisfies readonly PanelFieldDef<ExpenseCategoryRow>[];
