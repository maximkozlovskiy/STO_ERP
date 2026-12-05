'use client';

import { type ReactNode, useEffect, useSyncExternalStore } from 'react';
import dynamic from 'next/dynamic';
import { QueryClientProvider } from '@tanstack/react-query';
import { queryClient } from '@/lib/query-client';
import { DATA_CHANGED_EVENT } from '@/lib/api-client';
import { dashboardKeys } from '@/hooks/api/useDashboardData';

const ReactQueryDevtools =
  process.env.NODE_ENV === 'development'
    ? dynamic(() => import('@tanstack/react-query-devtools').then(m => m.ReactQueryDevtools), {
        ssr: false,
      })
    : null;

function useDevtoolsEnabled(): boolean {
  return useSyncExternalStore(
    () => () => {},
    () => {
      try {
        return localStorage.getItem('sto_e2e_disable_devtools') !== '1';
      } catch {
        return true;
      }
    },
    () => true,
  );
}

/**
 * Вихід (ручний, «на всіх пристроях», протермінована сесія — усі кидають `sto:logout`) очищує кеш
 * запитів. Ключі не містять ролі (`['dashboard','summary']`), а `staleTime`/`gcTime` тримали б знімок
 * попереднього користувача: механік після власника бачив суми рахунків (Bug #1074, BR-DASH-003).
 */
function useClearCacheOnLogout(): void {
  useEffect(() => {
    const onLogout = () => queryClient.clear();
    window.addEventListener('sto:logout', onLogout);
    return () => window.removeEventListener('sto:logout', onLogout);
  }, []);
}

/**
 * BR-DASH-004: після власного запису (оплата, рахунок, наряд) дашборд — знімок і списки — застаріває
 * одразу. Перезапит іде лише для змонтованих запитів; на інших сторінках подія лише позначає ключі
 * застарілими, і дашборд перечитає їх при відкритті.
 */
function useRefreshDashboardOnDataChange(): void {
  useEffect(() => {
    const onChange = () => {
      void queryClient.invalidateQueries({ queryKey: ['dashboard'] });
      void queryClient.invalidateQueries({ queryKey: dashboardKeys.all });
    };
    window.addEventListener(DATA_CHANGED_EVENT, onChange);
    return () => window.removeEventListener(DATA_CHANGED_EVENT, onChange);
  }, []);
}

export function QueryProvider({ children }: { children: ReactNode }) {
  const devtoolsEnabled = useDevtoolsEnabled();
  useClearCacheOnLogout();
  useRefreshDashboardOnDataChange();
  return (
    <QueryClientProvider client={queryClient}>
      {children}
      {ReactQueryDevtools && devtoolsEnabled && <ReactQueryDevtools initialIsOpen={false} />}
    </QueryClientProvider>
  );
}
