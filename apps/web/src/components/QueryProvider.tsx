'use client';

import { type ReactNode, useEffect, useSyncExternalStore } from 'react';
import dynamic from 'next/dynamic';
import { QueryClientProvider } from '@tanstack/react-query';
import { queryClient } from '@/lib/query-client';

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

export function QueryProvider({ children }: { children: ReactNode }) {
  const devtoolsEnabled = useDevtoolsEnabled();
  useClearCacheOnLogout();
  return (
    <QueryClientProvider client={queryClient}>
      {children}
      {ReactQueryDevtools && devtoolsEnabled && <ReactQueryDevtools initialIsOpen={false} />}
    </QueryClientProvider>
  );
}
