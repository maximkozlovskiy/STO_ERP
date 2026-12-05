import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import { QueryProvider } from '../QueryProvider';
import { queryClient } from '@/lib/query-client';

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
