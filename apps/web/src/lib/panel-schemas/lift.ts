import type { ApiSchema } from '@sto/shared';
import type { PanelFieldDef } from '@/lib/panel-schema';

/** Пост / підйомник (`GET /lifts`) — рядок довідника «Інфраструктура → Пости». */
export type LiftRow = ApiSchema<'LiftResponseDto'>;

/**
 * Бокова панель поста (TECH-DEBT №25): сюди переїхало розкриття рядка з датами ТО. Статус, тип,
 * зона, філія й наступне ТО — з перевизначеннями сторінки (бейдж, підписи, назви, «незабаром»).
 */
export const LIFT_PANEL_SCHEMA = [
  { key: 'status', label: 'Статус', always: true },
  { key: 'type', label: 'Тип' },
  { key: 'zoneId', label: 'Зона' },
  { key: 'branchId', label: 'Філія' },
  { key: 'maxWeightKg', label: 'Вантажність, кг', type: 'number' },
  { key: 'serialNumber', label: 'Серійний номер' },
  { key: 'purchaseDate', label: 'Дата купівлі', type: 'date' },
  { key: 'warrantyUntil', label: 'Гарантія до', type: 'date' },
  { key: 'maintenanceIntervalDays', label: 'Інтервал ТО, днів', type: 'number' },
  { key: 'lastMaintenanceDate', label: 'Останнє ТО', type: 'date' },
  { key: 'nextMaintenanceDate', label: 'Наступне ТО', type: 'date' },
] as const satisfies readonly PanelFieldDef<LiftRow>[];
