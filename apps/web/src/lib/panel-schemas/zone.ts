import type { ApiSchema } from '@sto/shared';
import type { PanelFieldDef } from '@/lib/panel-schema';

/** Зона (`GET /zones`) — рядок довідника «Інфраструктура → Зони». */
export type ZoneRow = ApiSchema<'ZoneResponseDto'>;

/**
 * Бокова панель зони (TECH-DEBT №25). Тип і філія — з перевизначеннями сторінки (підпис типу з
 * перекладу, назва філії замість id).
 */
export const ZONE_PANEL_SCHEMA = [
  { key: 'type', label: 'Тип', always: true },
  { key: 'branchId', label: 'Філія' },
  { key: 'createdAt', label: 'Створено', type: 'datetime' },
] as const satisfies readonly PanelFieldDef<ZoneRow>[];
