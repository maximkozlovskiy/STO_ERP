// Сторінка наряду: оплата замовника, коли частину наряду виставлено іншому платнику (страховій) —
// BR-PAY-034. «Оплатити» в шапці — оплата замовника: сума — його частка (сума наряду − виставлене
// іншим), сплачено — без оплат інших платників. Без сторонніх рахунків — як раніше, увесь наряд.
//
// Mutation-verify: повернути `amount: wo.totalAmount, paidAmount: wo.paidAmount` у ціль оплати →
// кейс «страхова виставлена» падає (1000 / 700 замість 300 / 0).

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { vi, it, expect, describe, beforeEach } from 'vitest';

const WO_ID = '11111111-1111-4111-8111-111111111111';

vi.mock('next/navigation', () => ({
  useParams: () => ({ id: WO_ID }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
  usePathname: () => `/work-orders/${WO_ID}`,
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock('@/lib/auth', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/auth')>()),
  useRequireAuth: () => undefined,
  useAuth: () => ({ employee: { id: 'e1', role: 'ADMIN' } }),
}));

const apiFetchMock = vi.fn();
vi.mock('@/lib/api-client', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
  apiBlobFetch: vi.fn(),
  apiMultipartFetch: vi.fn(),
}));
vi.mock('@/lib/ref-cache', () => ({ getCached: () => null, setCache: vi.fn() }));

// Вікно оплати — заглушка: тест про ціль оплати, яку сторінка передає вікну.
vi.mock('@/components/ui/ClientPaymentModal', () => ({
  ClientPaymentModal: ({ target }: { target: Record<string, unknown> | null }) => (
    <div data-testid="pay-target">{JSON.stringify(target)}</div>
  ),
}));

import WorkOrderCardPage from '../PageClient';

const wo = {
  id: WO_ID,
  number: 'WO-0042',
  status: 'INVOICED',
  branchId: 'b1',
  vehicleId: 'v1',
  counterpartyId: 'cust',
  totalLabor: 1000,
  totalActualLabor: 1000,
  totalParts: 0,
  totalAmount: 1000,
  paidAmount: 700,
  lines: [],
  parts: [],
  deletedAt: null,
};

const item = (over: Record<string, unknown>) => ({
  number: 'INV-1',
  status: 'SENT',
  amount: 300,
  paidAmount: 0,
  counterpartyName: 'Клієнт',
  isThirdParty: false,
  currencyCode: null,
  totalAmountBase: null,
  rateUsed: null,
  documentDate: null,
  ...over,
});

let payers: unknown = null;

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <WorkOrderCardPage />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  apiFetchMock.mockReset();
  apiFetchMock.mockImplementation((path: string) => {
    if (path.startsWith(`/work-orders/${WO_ID}?`)) return Promise.resolve(wo);
    if (path === `/work-orders/${WO_ID}/inspection`) return Promise.resolve(null);
    if (path.endsWith('/inspection/default-points')) return Promise.resolve([]);
    if (path === `/invoices/from-work-order/${WO_ID}/all`) return Promise.resolve(payers);
    if (path.startsWith('/invoices/from-work-order/')) return Promise.resolve(null);
    if (path.startsWith('/purchase-list-items/by-work-order/'))
      return Promise.resolve({ items: [], shortage: [] });
    if (path === '/warehouses') return Promise.resolve([]);
    return Promise.resolve({ items: [] });
  });
});

const openPay = async () => {
  await screen.findByText(/WO-0042/, undefined, { timeout: 5000 });
  const pay = await screen.findByRole('button', { name: 'Оплатити' });
  await waitFor(() =>
    expect(apiFetchMock.mock.calls.map(c => String(c[0]))).toContain(
      `/invoices/from-work-order/${WO_ID}/all`,
    ),
  );
  fireEvent.click(pay);
  return JSON.parse((await screen.findByTestId('pay-target')).textContent ?? '{}') as Record<
    string,
    unknown
  >;
};

describe('сторінка наряду — оплата замовника за частками платників (BR-PAY-034)', () => {
  // guards: BR-PAY-034
  it('страхова виставлена на 700 і сплатила: ціль оплати замовника — франшиза 300, сплачено 0', async () => {
    payers = {
      items: [
        item({ id: 'cust-inv', counterpartyId: 'cust' }),
        item({
          id: 'ins-inv',
          counterpartyId: 'ins',
          isThirdParty: true,
          status: 'PAID',
          amount: 700,
          paidAmount: 700,
        }),
      ],
      customerShare: 300,
      customerPaid: 0,
      thirdPartyIssued: 700,
    };
    renderPage();

    const target = await openPay();

    expect(target).toMatchObject({
      kind: 'workOrder',
      id: WO_ID,
      counterpartyId: 'cust',
      amount: 300,
      paidAmount: 0,
      // Вікно підписує суму «Частка замовника», а не «Сума наряду».
      customerShare: true,
    });
  });

  // guards: BR-PAY-034
  it('сторонніх рахунків немає — ціль оплати, як раніше, увесь наряд', async () => {
    payers = { items: [], customerShare: 1000, customerPaid: 700, thirdPartyIssued: 0 };
    renderPage();

    const target = await openPay();

    expect(target).toMatchObject({ amount: 1000, paidAmount: 700, customerShare: false });
  });

  // guards: BR-PAY-034
  it('частку замовника сплачено, страхова ще ні → «Оплатити» неактивна з підказкою', async () => {
    payers = {
      items: [
        item({ id: 'cust-inv', counterpartyId: 'cust', status: 'PAID', paidAmount: 300 }),
        item({ id: 'ins-inv', counterpartyId: 'ins', isThirdParty: true, amount: 700 }),
      ],
      customerShare: 300,
      customerPaid: 300,
      thirdPartyIssued: 700,
    };
    renderPage();

    await screen.findByText(/WO-0042/, undefined, { timeout: 5000 });
    // Друга «Оплатити» — у рядку рахунку страхової (оплата від її імені); тут — кнопка замовника.
    const pay = await screen.findByTitle(
      'Частку замовника сплачено — решту платить інший платник за своїм рахунком',
    );
    expect(pay).toHaveAccessibleName('Оплатити');
    expect(pay).toBeDisabled();
  });
});
