import type { ApiSchema } from '@sto/shared';
import type { PanelFieldDef } from '@/lib/panel-schema';

/** Одиниця виміру (`GET /units`) — рядок довідника «Каталог → Одиниці виміру». */
export type UnitRow = ApiSchema<'UnitResponseDto'>;

/**
 * Бокова панель одиниці виміру (TECH-DEBT №25). «Тип» (системна / власна) — з перевизначення
 * сторінки (підпис із перекладу); незадані габарити панель показує «—», сховати їх — налаштування
 * полів панелі.
 */
export const UNIT_PANEL_SCHEMA = [
  { key: 'shortName', label: 'Скорочення', always: true },
  { key: 'name', label: 'Повна назва' },
  { key: 'coefficient', label: 'Коефіцієнт', type: 'number' },
  { key: 'isSystem', label: 'Тип' },
  { key: 'width', label: 'Ширина, м', type: 'number' },
  { key: 'height', label: 'Висота, м', type: 'number' },
  { key: 'depth', label: 'Глибина, м', type: 'number' },
  { key: 'volume', label: "Об'єм, м³", type: 'number' },
  { key: 'weight', label: 'Вага, кг', type: 'number' },
  { key: 'createdAt', label: 'Створено', type: 'datetime' },
] as const satisfies readonly PanelFieldDef<UnitRow>[];
