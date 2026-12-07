import type { ApiSchema } from '@sto/shared';
import type { PanelFieldDef } from '@/lib/panel-schema';

/** Рядок банківської виписки (`GET /bank-statements/transactions`) — «Банківські платежі». */
export type BankTransactionRow = ApiSchema<'BankTransactionResponseDto'>;

/**
 * Бокова панель рядка виписки (TECH-DEBT №25). Статус, сума зі знаком і валютою рахунку, джерело,
 * вид рознесення (з «Оплат: N · комісія X» для PAYMENT_LINK, BR-BANK-050), пов'язані контрагент,
 * оплата клієнта, оплата постачальнику, стаття, період зарплати, рахунок переказу, підказка
 * «Схоже, оплату вже внесено» (BR-BANK-051) і причини ігнорування / скасування рознесення — з
 * перевизначеннями вкладки (ті самі підписи, що в колонках таблиці).
 */
export const BANK_TRANSACTION_PANEL_SCHEMA = [
  { key: 'status', label: 'Статус', always: true },
  { key: 'amount', label: 'Сума', always: true },
  { key: 'operationDate', label: 'Дата операції', type: 'date' },
  { key: 'amountBase', label: 'У базовій валюті' },
  { key: 'payerName', label: 'Контрагент з виписки' },
  { key: 'payerIban', label: 'IBAN контрагента' },
  { key: 'payerEdrpou', label: 'ЄДРПОУ / ІПН контрагента' },
  { key: 'purpose', label: 'Призначення' },
  { key: 'bankAccountName', label: 'Рахунок' },
  { key: 'source', label: 'Джерело' },
  { key: 'hasPaymentCandidate', label: 'Підказка' },
  { key: 'matchedType', label: 'Рознесено як' },
  { key: 'counterpartyName', label: 'Контрагент' },
  { key: 'paymentId', label: 'Оплата клієнта' },
  { key: 'supplierPaymentNumber', label: 'Оплата постачальнику' },
  { key: 'expenseCategoryName', label: 'Стаття' },
  { key: 'payrollPeriodStart', label: 'Період зарплати' },
  { key: 'employeeName', label: 'Працівник' },
  { key: 'transferBankAccountName', label: 'Рахунок переказу' },
  { key: 'matchedAt', label: 'Рознесено', type: 'datetime' },
  { key: 'ignoreReason', label: 'Причина ігнорування' },
  { key: 'unmatchReason', label: 'Рознесення скасовано' },
  { key: 'createdAt', label: 'Внесено в систему', type: 'datetime' },
] as const satisfies readonly PanelFieldDef<BankTransactionRow>[];
