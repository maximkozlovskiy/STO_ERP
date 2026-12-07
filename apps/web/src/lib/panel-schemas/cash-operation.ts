import type { ApiSchema } from '@sto/shared';
import type { PanelFieldDef } from '@/lib/panel-schema';

/** Рядок історії каси (`GET /cash-registers/:id/operations`) — вкладка «Каса → Операції». */
export type CashOperationRow = ApiSchema<'CashOperationResponseDto'>;

/**
 * Бокова панель касової операції (TECH-DEBT №25). Операція, суми, привід, підстава, чек і обидва
 * боки сторно — з перевизначеннями сторінки (підписи напряму й приводу, валюта каси, посилання на
 * підставу, бейдж чека, перехід до пари сторно).
 */
export const CASH_OPERATION_PANEL_SCHEMA = [
  { key: 'direction', label: 'Операція', always: true },
  { key: 'amount', label: 'Сума', always: true },
  { key: 'amountBase', label: 'У базовій валюті' },
  { key: 'reason', label: 'Привід' },
  { key: 'expenseCategoryName', label: 'Стаття' },
  { key: 'counterpartyName', label: 'Контрагент' },
  { key: 'employeeName', label: 'Працівник' },
  { key: 'baseDocumentNumber', label: 'Підстава' },
  { key: 'documentNumber', label: 'Документ' },
  { key: 'fiscalStatus', label: 'Чек ПРРО' },
  { key: 'notes', label: 'Примітка' },
  { key: 'reversedBy', label: 'Сторновано' },
  { key: 'reversalOfId', label: 'Сторно операції' },
  { key: 'createdAt', label: 'Дата', type: 'datetime' },
] as const satisfies readonly PanelFieldDef<CashOperationRow>[];
