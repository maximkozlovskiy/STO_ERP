import type { ApiSchema, operations } from '@sto/shared';
import { usePaginatedList } from './usePaginatedList';

/**
 * Оплата клієнта — рядок реєстру «Оплати клієнтів» (`GET /payments`, BR-PAY-036). Тип — зі
 * згенерованого OpenAPI: поля реєстру (`source`, `inCashDesk`, `cashOperationId`, `settlementKind`…)
 * сервер віддає лише в списку.
 */
export type Payment = ApiSchema<'PaymentResponseDto'>;

/** Джерело оплати — куди лягли гроші (BR-PAY-036). */
export type PaymentRegistrySource = NonNullable<Payment['source']>;

type PaymentsQuery = NonNullable<
  operations['PaymentsController_findAll_v1']['parameters']['query']
>;

/** Фільтр реєстру: параметри `GET /payments` (page / limit — числами). */
export interface PaymentsFilter
  extends
    Record<string, unknown>,
    Pick<
      PaymentsQuery,
      | 'q'
      | 'counterpartyId'
      | 'dateFrom'
      | 'dateTo'
      | 'method'
      | 'fiscalStatus'
      | 'source'
      | 'cashRegisterId'
      | 'bankAccountId'
      | 'reversed'
      | 'fromBank'
      | 'reconciled'
    > {
  page?: number;
  limit?: number;
}

/**
 * Кеш клієнтських оплат. `paymentsKeys.all` скидає `invalidatePaymentSideEffects`
 * (`lib/cache-invalidation.ts`) після оплати, сторно в касі чи безготівкового сторно — реєстр
 * перечитується сам. Повтор фіскального чека — `useRetryCashFiscal` у `useCash.ts`.
 */
export const paymentsKeys = {
  all: ['payments'] as const,
  lists: () => [...paymentsKeys.all, 'list'] as const,
  list: (filters: PaymentsFilter) => [...paymentsKeys.lists(), filters] as const,
};

/** `enabled` — сторінка з `useRequireAuth([ролі])` не шле запит ролі поза переліком (до /403). */
export function usePayments(filters: PaymentsFilter = {}, enabled = true) {
  return usePaginatedList<Payment>('/payments', filters, { queryKey: 'payments', enabled });
}
