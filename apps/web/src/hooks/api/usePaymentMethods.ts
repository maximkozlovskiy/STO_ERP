import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import type { ApiSchema } from '@sto/shared';
import { apiFetch } from '@/lib/api-client';
import { useAuth } from '@/lib/auth';

type PaymentMethod = Pick<ApiSchema<'PaymentMethodResponseDto'>, 'code' | 'name'>;

export const paymentMethodsKeys = {
  all: ['payment-methods'] as const,
};

/**
 * Службові коди способу, яких немає в довіднику НДІ: оплату з рознесеного рядка банківської виписки
 * сервер записує кодом `bank` (`bank-reconciliation.service.ts`). Підпис — ключ `payments:methodSystem.*`.
 */
const SYSTEM_METHOD_CODES: ReadonlySet<string> = new Set(['bank']);

/**
 * Підпис способу оплати: назва з довідника, службовий код — його підпис, інакше `null` (показує
 * код той, хто викликає). Одна функція для реєстру «Оплати клієнтів» і картки сторно.
 */
export function paymentMethodDisplayName(
  methods: unknown,
  code: string,
  systemLabel: (code: string) => string,
): string | null {
  const name = Array.isArray(methods)
    ? (methods as PaymentMethod[]).find(m => m.code === code)?.name
    : undefined;
  if (name) return name;
  return SYSTEM_METHOD_CODES.has(code) ? systemLabel(code) : null;
}

/**
 * Назва способу оплати з довідника (НДІ → «Оплата») за кодом документа. Рядки оплат несуть лише
 * код (`cash`, `bank_transfer`, `<провайдер>_qr`), а людина має бачити «Готівка», а не код. Поки
 * довідник не завантажився або способу немає (видалений) — `null`: показує код той, хто викликає.
 */
export function usePaymentMethodName(code: string | null | undefined): string | null {
  const { t } = useTranslation('payments');
  const { data } = usePaymentMethodOptions(!!code);
  if (!code) return null;
  // Чужа форма відповіді (кеш, мок, стара версія api) — не падати, а показати код.
  return paymentMethodDisplayName(data, code, c => t(`methodSystem.${c}`));
}

/**
 * Довідник способів оплати (код і назва) — для фільтра й підписів у списку оплат: один запит на
 * сторінку, той самий ключ кешу, що в `usePaymentMethodName`.
 */
export function usePaymentMethodOptions(enabled = true) {
  const { employee } = useAuth();
  return useQuery({
    queryKey: paymentMethodsKeys.all,
    queryFn: ({ signal }) => apiFetch<PaymentMethod[]>('/payment-methods', { signal }),
    enabled: !!employee && enabled,
    staleTime: 5 * 60_000,
  });
}
