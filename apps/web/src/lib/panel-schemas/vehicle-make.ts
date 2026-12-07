import type { ApiSchema } from '@sto/shared';
import type { PanelFieldDef } from '@/lib/panel-schema';

/** Марка авто (`GET /vehicle-makes`) — рядок довідника «Контрагенти → Марки авто». */
export type VehicleMakeRow = ApiSchema<'VehicleMakeResponseDto'>;

/**
 * Бокова панель марки авто (TECH-DEBT №25). Моделі марки — окремою секцією панелі під полями
 * (`VehicleMakeModels`), не полем схеми: це список із власними діями, а не значення.
 */
export const VEHICLE_MAKE_PANEL_SCHEMA = [
  { key: 'name', label: 'Назва марки', always: true },
  { key: 'vehicleCount', label: 'Авто', type: 'number' },
  { key: 'modelCount', label: 'Моделей', type: 'number' },
] as const satisfies readonly PanelFieldDef<VehicleMakeRow>[];
