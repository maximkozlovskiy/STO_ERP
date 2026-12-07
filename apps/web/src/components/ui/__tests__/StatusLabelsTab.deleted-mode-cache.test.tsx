// Кеш статусів (`cache:good-statuses`, `cache:counterparty-statuses` — вибір статусу в картці)
// тримає лише АКТИВНІ мітки. До злиття двох вкладок у `StatusLabelsTab` (TECH-DEBT, review блоку 4,
// 2026-11-15) кожна вкладка сама писала кеш лише в режимі без видалених: після видалення чи
// відновлення в режимі «Показати видалені» вибір статусу бачив видалений і не бачив відновленого.
//
// Мутація: прибрати окремий запит активного списку з `reload()` у `useDeletableRefList`
// (гілка `if (showDeleted)`) → усі кейси падають.

import { render, screen, fireEvent, within, waitFor } from '@testing-library/react';
import { vi, it, expect, describe, beforeEach } from 'vitest';
import { urlStore } from '@/__tests__/url-store';
import type { ComponentType } from 'react';

const apiFetchMock = vi.fn();
const setCacheMock = vi.fn();
// Картка — в адресі (`?open=<id>`, TECH-DEBT №25): адреса реагує на push / replace / back.
vi.mock('next/navigation', async () =>
  (await import('@/__tests__/url-store')).navigationMock('/catalog'),
);
vi.mock('@/lib/api-client', () => ({
  apiFetch: (...a: unknown[]) => apiFetchMock(...a),
}));
vi.mock('@/lib/ref-cache', () => ({
  getCached: () => null,
  setCache: (...a: unknown[]) => setCacheMock(...a),
}));

import GoodStatusesTab from '@/app/(app)/catalog/GoodStatusesTab';
import CounterpartyStatusesTab from '@/app/(app)/counterparties/CounterpartyStatusesTab';

const KEEP = { id: 's-keep', name: 'Акція', color: '#f59e0b', deletedAt: null };
const GONE = {
  id: 's-gone',
  name: 'Знято',
  color: '#ef4444',
  deletedAt: '2026-11-01T10:00:00.000Z',
};

// Чиста адреса й налаштування списку (панель, колонки) — картка з минулого кейсу не відкривається сама.
beforeEach(() => {
  urlStore.reset();
  localStorage.clear();
});

describe.each<[string, ComponentType, string, string, string]>([
  ['товарів', GoodStatusesTab, '/good-statuses', 'cache:good-statuses', 'goodCount'],
  [
    'контрагентів',
    CounterpartyStatusesTab,
    '/counterparty-statuses',
    'cache:counterparty-statuses',
    'counterpartyCount',
  ],
])(
  'вкладка статусів %s — кеш у режимі «Показати видалені»',
  (_l, Tab, base, cacheKey, countField) => {
    const keep = { ...KEEP, [countField]: 0 };
    const gone = { ...GONE, [countField]: 0 };
    let active: object[] = [keep];

    beforeEach(() => {
      active = [keep];
      setCacheMock.mockReset();
      apiFetchMock.mockReset();
      apiFetchMock.mockImplementation((url: string, init?: { method?: string }) => {
        if (init?.method === 'POST' && url === `${base}/s-gone/restore`) {
          active = [keep, { ...gone, deletedAt: null }];
          return Promise.resolve({ ...gone, deletedAt: null });
        }
        if (init?.method === 'DELETE' && url === `${base}/s-keep`) {
          active = [];
          return Promise.resolve(undefined);
        }
        if (url === `${base}?showDeleted=true`)
          return Promise.resolve({ items: [...active, gone], total: active.length + 1 });
        if (url === base) return Promise.resolve({ items: active, total: active.length });
        return Promise.reject(new Error(`unexpected ${url}`));
      });
    });

    async function openDeletedMode() {
      render(<Tab />);
      await screen.findByText('Акція');
      fireEvent.click(screen.getByTitle('Показати видалені'));
      await screen.findByText('Знято');
      setCacheMock.mockClear();
    }

    it('відновлення оновлює кеш активних (відновлена мітка в ньому є)', async () => {
      await openDeletedMode();

      fireEvent.click(within(screen.getByText('Знято').closest('tr')!).getByTitle('Відновити'));

      await waitFor(() =>
        expect(setCacheMock).toHaveBeenCalledWith(cacheKey, [keep, { ...gone, deletedAt: null }]),
      );
    });

    it('видалення оновлює кеш активних (видаленої мітки в ньому немає)', async () => {
      await openDeletedMode();

      fireEvent.click(
        within(screen.getByText('Акція').closest('tr')!).getByTitle('Помітити на видалення'),
      );
      fireEvent.click(await screen.findByRole('button', { name: /видалити|так|підтвердити/i }));

      await waitFor(() => expect(setCacheMock).toHaveBeenCalledWith(cacheKey, []));
    });
  },
);
