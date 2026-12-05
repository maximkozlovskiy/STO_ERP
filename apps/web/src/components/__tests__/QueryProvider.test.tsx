import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import { QueryProvider } from '../QueryProvider';
import { queryClient } from '@/lib/query-client';
import { DATA_CHANGED_EVENT } from '@/lib/api-client';

afterEach(() => {
  cleanup();
  queryClient.clear();
});

// guards: BR-DASH-003 (Bug #1074): ключ `['dashboard','summary']` не містить ролі — без очищення кешу
// механік після власника в тій самій вкладці бачив суми рахунків до staleTime.
describe('QueryProvider — кеш запитів після виходу', () => {
  it('sto:logout очищує кеш: знімок попереднього користувача не дістається наступному', () => {
    render(
      <QueryProvider>
        <div />
      </QueryProvider>,
    );
    queryClient.setQueryData(['dashboard', 'summary'], { unpaidByCurrency: [{ amount: 1 }] });
    expect(queryClient.getQueryData(['dashboard', 'summary'])).toBeDefined();

    act(() => {
      window.dispatchEvent(new Event('sto:logout'));
    });

    expect(queryClient.getQueryData(['dashboard', 'summary'])).toBeUndefined();
    expect(queryClient.getQueryCache().getAll()).toHaveLength(0);
  });

  it('після розмонтування провайдера слухач знятий — подія кеш не чіпає', () => {
    const { unmount } = render(
      <QueryProvider>
        <div />
      </QueryProvider>,
    );
    unmount();
    queryClient.setQueryData(['x'], 1);
    window.dispatchEvent(new Event('sto:logout'));
    expect(queryClient.getQueryData(['x'])).toBe(1);
  });
});

// guards: BR-DASH-004 — власний запис позначає знімок і списки дашборда застарілими; інші ключі живі.
describe('QueryProvider — дашборд після власного запису', () => {
  it('sto:data-changed інвалідовує знімок і списки дашборда, решту не чіпає', () => {
    render(
      <QueryProvider>
        <div />
      </QueryProvider>,
    );
    queryClient.setQueryData(['dashboard', 'summary'], { activeOrders: 1 });
    queryClient.setQueryData(['dashboard-data', 'invoices'], []);
    queryClient.setQueryData(['work-orders', 'list'], []);

    act(() => {
      window.dispatchEvent(new Event(DATA_CHANGED_EVENT));
    });

    const state = (key: readonly unknown[]) => queryClient.getQueryState(key);
    expect(state(['dashboard', 'summary'])?.isInvalidated).toBe(true);
    expect(state(['dashboard-data', 'invoices'])?.isInvalidated).toBe(true);
    expect(state(['work-orders', 'list'])?.isInvalidated).toBe(false);
  });
});
