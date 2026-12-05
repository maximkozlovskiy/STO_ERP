'use client';

import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api-client';
import { useAuth } from '@/lib/auth';
import type { ApiSchema } from '@sto/shared';

/**
 * Знімок `GET /dashboard/summary` (згенерований тип). `null` у полі — підзапит сервера не встиг або
 * впав: показника немає, картка — «—»; `unpaidByCurrency` і `draftByCurrency` = `null` ще й для
 * ролі, що не читає рахунки (BR-DASH-003).
 */
export type DashboardSummary = ApiSchema<'DashboardSummaryDto'>;

/**
 * BR-DASH-004: свіжість знімка. Власні записи перезапитують його одразу (`sto:data-changed` →
 * `QueryProvider`), зміни з інших пристроїв — опитування раз на 10 с і повернення на вкладку.
 * Опитування, а не SSE: без постійного з'єднання й обхідної авторизації токеном у рядку запиту.
 */
export const DASHBOARD_POLL_MS = 10_000;
export function useDashboardStream() {
  const { employee } = useAuth();

  const { data, isSuccess } = useQuery<DashboardSummary>({
    queryKey: ['dashboard', 'summary'],
    queryFn: ({ signal }) => apiFetch('/dashboard/summary', { signal }),
    enabled: !!employee,
    staleTime: 5_000,
    refetchInterval: DASHBOARD_POLL_MS,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
  });

  return { data: data ?? null, isLive: isSuccess };
}
