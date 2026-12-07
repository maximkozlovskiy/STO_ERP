import type { PanelFieldDef } from '@/lib/panel-schema';

/**
 * Рядок панелі кольорової мітки довідника (статус товару `GoodStatusResponseDto`, статус
 * контрагента `CounterpartyStatusResponseDto`). Лічильник позначених записів у двох DTO зветься
 * по-різному (`goodCount` / `counterpartyCount`), тож панель отримує його спільним полем
 * `assignedCount` (`StatusLabelsTab` рахує його пропом `countOf`).
 */
export interface StatusLabelPanelRow {
  id: string;
  name: string;
  color: string;
  assignedCount: number;
  deletedAt?: string | null;
  createdAt?: string;
}

/**
 * Бокова панель кольорової мітки (TECH-DEBT №25). Підпис лічильника залежить від довідника
 * («Товарів» / «Контрагентів») — його дає місце виклику; колір — з перевизначення (зразок мітки).
 */
export function statusLabelPanelSchema(countLabel: string) {
  return [
    { key: 'name', label: 'Назва статусу', always: true },
    { key: 'color', label: 'Колір' },
    { key: 'assignedCount', label: countLabel, type: 'number' },
    { key: 'createdAt', label: 'Створено', type: 'datetime' },
  ] as const satisfies readonly PanelFieldDef<StatusLabelPanelRow>[];
}
