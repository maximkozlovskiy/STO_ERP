// Вкладка «Гарантії» сторінки нарядів — стандарт кліку по рядку (рішення власника 2026-10-13,
// `docs/PATTERNS.md` «Стандарт списку з боковою панеллю»): спільний набір `itFollowsRowClickStandard`.
//
// «Картка» гарантії — сторінка наряду, що її видав (`nav.toWorkOrder` → router.push). Олівця в рядку
// немає: роль «відкрити» в рядку грає № наряду — посилання на наряд (`next/link`). У тесті Link
// навігує через той самий router.push, як клієнтська навігація Next.

import type { MouseEvent, ReactNode } from 'react';
import { render, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { vi, describe, beforeEach } from 'vitest';
import { itFollowsRowClickStandard } from '@/__tests__/row-click-standard';

const push = vi.fn();
const replace = vi.fn();
const router = { push, replace };
vi.mock('next/navigation', () => ({
  useRouter: () => router,
  useSearchParams: () => new URLSearchParams(''),
  usePathname: () => '/work-orders',
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a
      href={href}
      {...rest}
      onClick={(e: MouseEvent) => {
        e.preventDefault();
        push(href);
      }}
    >
      {children}
    </a>
  ),
}));
vi.mock('@/lib/auth', () => ({
  useRequireAuth: () => ({ employee: { id: 'e1', role: 'OWNER' } }),
  useAuth: () => ({ employee: { id: 'e1', role: 'OWNER' } }),
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
const apiFetchMock = vi.fn();
vi.mock('@/lib/api-client', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
  apiBlobFetch: vi.fn(),
}));

import WarrantiesTab from '../WarrantiesTab';

const ROW = {
  id: '11111111-1111-4111-8111-111111111111',
  orgId: 'org-1',
  workOrderId: 'wo-1',
  counterpartyId: 'cp-1',
  expiresAt: '2026-11-20T00:00:00.000Z',
  description: 'Гарантія на виконані роботи',
  claimedAt: null,
  claimWoId: null,
  isActive: true,
  createdAt: '2026-10-21T08:00:00.000Z',
  workOrderNumber: 'НРД-2026-000101',
  counterpartyName: 'Петренко Іван',
  vehicleSummary: 'Toyota Corolla (AA1234BB)',
  state: 'EXPIRING' as const,
};
const ROWS = [
  ROW,
  {
    ...ROW,
    id: '22222222-2222-4222-8222-222222222222',
    workOrderId: 'wo-2',
    workOrderNumber: 'НРД-2026-000102',
  },
];

function renderTab() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <WarrantiesTab canClaim />
    </QueryClientProvider>,
  );
}

describe('Вкладка «Гарантії» — стандарт кліку по рядку', () => {
  beforeEach(() => {
    localStorage.clear();
    push.mockReset();
    replace.mockReset();
    apiFetchMock.mockReset();
    apiFetchMock.mockImplementation((path: string) => {
      if (path.startsWith('/warranties?')) {
        return Promise.resolve({ items: ROWS, total: ROWS.length, page: 1, limit: 20 });
      }
      return Promise.resolve({});
    });
  });

  itFollowsRowClickStandard({
    renderPage: renderTab,
    panelKey: 'work-orders-warranties',
    rowText: 'НРД-2026-000101',
    panelTitle: 'НРД-2026-000101',
    pencil: row => within(row).getByRole('link', { name: 'НРД-2026-000101' }),
    panelButton: 'Відкрити наряд',
    isCardOpen: () => push.mock.calls.some(c => c[0] === '/work-orders/wo-1'),
  });
});
