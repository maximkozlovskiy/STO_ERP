// Складські документи — стандарт кліку по рядку (рішення власника 2026-10-13, `docs/PATTERNS.md`
// «Стандарт списку з боковою панеллю»): спільний набір `itFollowsRowClickStandard`. Окремі кейси
// панелі (поля схеми, «Зведення», рядок зник зі списку) — у `StockDocumentsPage.detail-panel.test.tsx`.

import { render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { vi, describe, beforeEach } from 'vitest';
import { urlStore } from '@/__tests__/url-store';
import { itFollowsRowClickStandard } from '@/__tests__/row-click-standard';
import type { StockDoc } from '@/hooks/api/useStockDocuments';

// Картка — в адресі (`?open=<id>`): адреса мусить реагувати на push / replace / back.
vi.mock('next/navigation', async () =>
  (await import('@/__tests__/url-store')).navigationMock('/stock-documents'),
);
vi.mock('@/lib/auth', () => ({
  useRequireAuth: () => ({ employee: { id: 'e1', role: 'OWNER' } }),
  useAuth: () => ({ employee: { id: 'e1', role: 'OWNER' } }),
}));

const apiFetchMock = vi.fn();
vi.mock('@/lib/api-client', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}));

const DOC: StockDoc = {
  id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
  orgId: 'org-1',
  number: 'СП-0001',
  type: 'WRITEOFF',
  status: 'DRAFT',
  branchId: 'b-1',
  branchName: 'Головна філія',
  warehouseId: 'w-1',
  warehouseName: 'Основний склад',
  targetWarehouseId: null,
  targetWarehouseName: null,
  notes: null,
  confirmedAt: null,
  documentDate: '2026-10-13T00:00:00.000Z',
  lines: [],
  linesCount: 1,
  createdAt: '2026-10-13T08:00:00.000Z',
  updatedAt: '2026-10-13T08:00:00.000Z',
  deletedAt: null,
};
const DOC_2: StockDoc = { ...DOC, id: 'ffffffff-ffff-4fff-8fff-ffffffffffff', number: 'СП-0002' };

vi.mock('@/hooks/api/useStockDocuments', async importOriginal => {
  const actual = await importOriginal<typeof import('@/hooks/api/useStockDocuments')>();
  return {
    ...actual,
    useStockDocuments: () => ({
      data: { items: [DOC, DOC_2], total: 2, page: 1, limit: 20 },
      isLoading: false,
    }),
  };
});
vi.mock('../StockMovementsTab', () => ({ StockMovementsTab: () => null }));
// Картка документа — маркер із id документа, з яким її відкрили.
vi.mock('@/components/ui/StockDocumentCreateModal', () => ({
  StockDocumentCreateModal: (p: { open: boolean; stockDocumentId?: string }) =>
    p.open && p.stockDocumentId ? <div data-testid="edit-card">{p.stockDocumentId}</div> : null,
}));
vi.mock('@/components/ui/date-picker-input', () => ({ DatePickerInput: () => null }));

import StockDocumentsPage from '../page';

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <StockDocumentsPage />
    </QueryClientProvider>,
  );
}

describe('Складські документи — стандарт кліку по рядку', () => {
  beforeEach(() => {
    urlStore.reset();
    localStorage.clear();
    apiFetchMock.mockReset();
    apiFetchMock.mockImplementation((path: string) => {
      if (path.endsWith('/lines-summary')) return Promise.resolve({ tables: [], executors: [] });
      if (path === `/stock-documents/${DOC.id}`) return Promise.resolve({ ...DOC });
      return Promise.resolve({});
    });
  });

  itFollowsRowClickStandard({
    renderPage,
    panelKey: 'stock-documents',
    rowText: 'СП-0001',
    panelTitle: 'СП-0001',
    pencil: row => within(row).getByTitle('Відкрити документ'),
    panelButton: 'Відкрити документ',
    isCardOpen: () => screen.queryByTestId('edit-card')?.textContent === DOC.id,
  });
});
