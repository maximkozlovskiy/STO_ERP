import type { ApiSchema } from '@sto/shared';
import type { PanelFieldDef } from '@/lib/panel-schema';

/** Бренд (`GET /brands`) — рядок довідника «Каталог → Бренди». */
export type BrandRow = ApiSchema<'BrandResponseDto'>;

/**
 * Бокова панель бренду (TECH-DEBT №25). Синоніми — з перевизначення сторінки (перелік через кому,
 * порожній — «—»).
 */
export const BRAND_PANEL_SCHEMA = [
  { key: 'name', label: 'Назва бренду', always: true },
  { key: 'synonyms', label: 'Синоніми' },
  { key: 'createdAt', label: 'Створено', type: 'datetime' },
  { key: 'updatedAt', label: 'Змінено', type: 'datetime' },
] as const satisfies readonly PanelFieldDef<BrandRow>[];
