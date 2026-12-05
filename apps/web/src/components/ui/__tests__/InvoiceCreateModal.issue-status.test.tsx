// Bug #1080: після «Виставити» картка ставила статус натиснутої кнопки, а не той, що повернув сервер.
// Рахунок наряду, вже покритий оплатами наряду, на DRAFT → SENT сервер одразу переводить у «Оплачено»
// (BR-INV-018, BR-INV-032) — картка показувала «Надіслано» з дією «Скасовано», якої сервер не прийме.
//
// Мутація: повернути `setCurrentStatus(newStatus)` у `doTransition` → перший кейс червоний.

import { fireEvent, render, screen } from '@testing-library/react';
import { vi, it, expect, describe, beforeEach } from 'vitest';

import { InvoiceCreateModal } from '../InvoiceCreateModal';

const apiFetchMock = vi.fn();
vi.mock('@/lib/api-client', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: vi.fn(),
    replace: vi.fn(),
    back: vi.fn(),
    forward: vi.fn(),
    refresh: vi.fn(),
    prefetch: vi.fn(),
  }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock('@/lib/auth', () => ({
  useAuth: () => ({ employee: { role: 'OWNER' } }),
}));

vi.mock('@/lib/ref-cache', () => ({
  getCached: () => null,
  setCache: vi.fn(),
}));

vi.mock('@/hooks/api/useCash', () => ({
  useBaseCurrency: () => ({ data: { code: 'UAH', symbol: '₴' } }),
}));

const LINE = {
  id: 'line-1',
  goodId: null,
  workId: null,
  description: 'Діагностика',
  quantity: 1,
  unitPrice: 300,
  vatRate: 0,
  priceWithVat: 300,
};

const DOC = {
  id: 'inv-1',
  number: 'РАХ-0001',
  status: 'DRAFT',
  invoiceType: 'STANDARD',
  counterpartyId: 'cp-1',
  counterpartyName: 'Клієнт',
  amount: 300,
  paidAmount: 300,
  dueDate: null,
  documentDate: '2026-12-05T00:00:00.000Z',
  notes: null,
  deletedAt: null,
  workOrderId: 'wo-1',
  workOrderNumber: 'НРД-0001',
  lines: [LINE],
};

function serve(transitionResponse: unknown) {
  apiFetchMock.mockImplementation((path: string) => {
    if (path === '/invoices/inv-1?withDeleted=true') return Promise.resolve(DOC);
    if (path === '/invoices/inv-1/transition') return Promise.resolve(transitionResponse);
    return Promise.resolve({ items: [] });
  });
}

/** Кнопка поточного статусу в шапці (відкриває меню переходів). */
const statusButton = (name: string) => screen.findByRole('button', { name });

beforeEach(() => {
  apiFetchMock.mockReset();
});

describe('Картка рахунку — статус після «Виставити» з відповіді сервера (Bug #1080)', () => {
  // guards: BR-INV-032
  it('сплачена чернетка рахунку наряду: «Надіслано» → картка «Оплачено» без «Скасовано»', async () => {
    serve({ ...DOC, status: 'PAID', paidAmount: 300 });
    render(<InvoiceCreateModal open invoiceId="inv-1" onClose={vi.fn()} />);
    await screen.findByText('Діагностика');

    const arrows = await screen.findAllByRole('button', { name: /Надіслано/ });
    fireEvent.click(arrows[0]!);

    await statusButton('Оплачено');
    expect(screen.queryByRole('button', { name: /Скасовано/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Надіслано' })).not.toBeInTheDocument();
  });

  it('відповідь без тіла — картка лишається на натиснутому статусі', async () => {
    serve(null);
    render(<InvoiceCreateModal open invoiceId="inv-1" onClose={vi.fn()} />);
    await screen.findByText('Діагностика');

    const arrows = await screen.findAllByRole('button', { name: /Надіслано/ });
    fireEvent.click(arrows[0]!);

    await statusButton('Надіслано');
  });
});
