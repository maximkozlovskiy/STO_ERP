import type { ApiSchema } from '@sto/shared';
import type { PanelFieldDef } from '@/lib/panel-schema';

/** Склад (`GET /warehouses`) — рядок довідника «Інфраструктура → Склади». */
export type WarehouseRow = ApiSchema<'WarehouseResponseDto'>;

/**
 * Бокова панель складу (TECH-DEBT №25). Тип, філія й «основний» — з перевизначеннями сторінки
 * (підпис типу, назва філії, «Так / Ні»).
 */
export const WAREHOUSE_PANEL_SCHEMA = [
  { key: 'type', label: 'Тип', always: true },
  { key: 'branchId', label: 'Філія' },
  { key: 'isMain', label: 'Основний склад' },
  { key: 'createdAt', label: 'Створено', type: 'datetime' },
] as const satisfies readonly PanelFieldDef<WarehouseRow>[];
