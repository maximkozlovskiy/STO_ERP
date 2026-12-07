// Закупівлі, вкладка «Замовлення» — стандарт кліку по рядку (рішення власника 2026-10-13,
// `docs/PATTERNS.md` «Стандарт списку з боковою панеллю»): спільний набір `itFollowsRowClickStandard`.
// Панель повернень і «Зведення» — у `PurchaseOrdersPage.returns-panel.test.tsx`.

import { render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { vi, describe, beforeEach } from 'vitest';
import { urlStore } from '@/__tests__/url-store';
import { itFollowsRowClickStandard } from '@/__tests__/row-click-standard';
import type { PurchaseOrder } from '@/hooks/api/usePurchaseOrders';

// Картка замовлення — в адресі (`?open=<id>`), вкладка — `?tab=`.
vi.mock('next/navigation', async () =>
  (await import('@/__tests__/url-store')).navigationMock('/purchase-orders'),
);
vi.mock('@/lib/auth', () => ({
  useRequireAuth: () => ({ employee: { id: 'e1', role: 'OWNER' } }),
  useAuth: () => ({ employee: { id: 'e1', role: 'OWNER' } }),
}));

const apiFetchMock = vi.fn();
vi.mock('@/lib/api-client', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}));

const PO: PurchaseOrder = {
  id: '99999999-9999-4999-8999-999999999999',
  orgId: 'org-1',
  number: 'ЗП-0001',
  status: 'DRAFT',
  supplierId: 's-1',
  supplierName: 'ТОВ «Автозапчастини»',
  warehouseId: 'w-1',
  warehouseName: 'Основний склад',
  totalAmount: 900,
  totalVat: 0,
  linesCount: 1,
  lines: [],
  createdAt: '2026-10-13T08:00:00.000Z',
  updatedAt: '2026-10-13T08:00:00.000Z',
  deletedAt: null,
};
const PO_2: PurchaseOrder = {
  ...PO,
  id: '88888888-8888-4888-8888-888888888888',
  number: 'ЗП-0002',
};

vi.mock('@/hooks/api/usePurchaseOrders', async importOriginal => {
  const actual = await importOriginal<typeof import('@/hooks/api/usePurchaseOrders')>();
  return {
    ...actual,
    usePurchaseOrders: () => ({
      data: { items: [PO, PO_2], total: 2, page: 1, limit: 20 },
      isLoading: false,
      error: null,
    }),
  };
});
vi.mock('@/hooks/api/useCash', async importOriginal => {
  const actual = await importOriginal<typeof import('@/hooks/api/useCash')>();
  return { ...actual, useBaseCurrency: () => ({ data: { code: 'UAH', symbol: '₴' } }) };
});
// Картки — маркери з id документа, з яким їх відкрили.
vi.mock('@/components/ui/PurchaseOrderCreateModal', () => ({
  PurchaseOrderCreateModal: (p: { open: boolean; purchaseOrderId?: string }) =>
    p.open && p.purchaseOrderId ? <div data-testid="po-card">{p.purchaseOrderId}</div> : null,
}));
vi.mock('@/components/ui/SupplierReturnCreateModal', () => ({
  SupplierReturnCreateModal: () => null,
}));
vi.mock('@/components/ui/date-picker-input', () => ({ DatePickerInput: () => null }));

import PurchaseOrdersPage from '../page';

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <PurchaseOrdersPage />
    </QueryClientProvider>,
  );
}

describe('Закупівлі (замовлення) — стандарт кліку по рядку', () => {
  beforeEach(() => {
    urlStore.reset();
    localStorage.clear();
    apiFetchMock.mockReset();
    apiFetchMock.mockImplementation((path: string) => {
      if (path.endsWith('/lines-summary')) return Promise.resolve({ tables: [], executors: [] });
      if (path === `/purchase-orders/${PO.id}`) return Promise.resolve({ ...PO });
      return Promise.resolve({});
    });
  });

  itFollowsRowClickStandard({
    renderPage,
    panelKey: 'purchase-orders',
    rowText: 'ЗП-0001',
    panelTitle: 'ЗП-0001',
    pencil: row => within(row).getByTitle('Редагувати'),
    panelButton: 'Відкрити замовлення',
    isCardOpen: () => screen.queryByTestId('po-card')?.textContent === PO.id,
  });
});
