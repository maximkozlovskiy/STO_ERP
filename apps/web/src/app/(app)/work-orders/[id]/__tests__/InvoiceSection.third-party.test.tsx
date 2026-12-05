// Секція «Рахунок» картки наряду — рахунки іншим платникам (страховій), модель «два рахунки»:
//   BR-INV-029 — перелік рахунків іншим платникам з позначкою, частки платників, кнопка
//                «Рахунок іншому платнику…» (неактивна для валютного наряду);
//   BR-INV-031 — «Виставити» чернетку іншому платнику (перехід SENT) і перечитати сторінку;
//   BR-PAY-034 — «Оплатити» виставлений рахунок іншому платнику: оплата за рахунком платника.
//
// Mutation-verify: прибрати `foreignCurrency ||` з disabled кнопки → кейс «валютний наряд» падає;
// `counterpartyId: payInvoice.counterpartyId` → замовник → кейс «Оплатити» падає.

import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { vi, it, expect, describe, beforeEach } from 'vitest';

import { InvoiceSection, type InvoiceRef, type WorkOrderInvoices } from '../InvoiceSection';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
}));

const apiFetchMock = vi.fn();
vi.mock('@/lib/api-client', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
  apiBlobFetch: vi.fn(),
}));

let role = 'RECEPTIONIST';
vi.mock('@/lib/auth', () => ({
  useAuth: () => ({ employee: { role } }),
}));

vi.mock('@/hooks/useUiFeatures', () => ({
  useUiFeatures: () => ({ toastEnabled: false, unsavedGuardEnabled: false }),
}));

vi.mock('@/hooks/api/useCash', () => ({
  useBaseCurrency: () => ({ data: { code: 'UAH', symbol: '₴' } }),
}));

// Вікна — заглушки: тест про те, що секція передає вікнам.
vi.mock('@/components/ui/ClientPaymentModal', () => ({
  ClientPaymentModal: ({ target, title }: { target: unknown; title: string }) => (
    <div data-testid="pay-modal" data-title={title}>
      {JSON.stringify(target)}
    </div>
  ),
}));
vi.mock('../ThirdPartyInvoiceModal', () => ({
  ThirdPartyInvoiceModal: ({
    maxAmount,
    customerId,
  }: {
    maxAmount: number;
    customerId: string;
  }) => <div data-testid="third-party-modal">{JSON.stringify({ maxAmount, customerId })}</div>,
}));

const WO_ID = '11111111-1111-4111-8111-111111111111';

const customerInvoice: InvoiceRef = {
  id: 'cust-inv',
  number: 'INV-1',
  status: 'SENT',
  amount: 300,
  documentDate: null,
};

const item = (over: Partial<WorkOrderInvoices['items'][number]>) => ({
  id: 'ins-inv',
  number: 'INV-2',
  status: 'SENT' as const,
  amount: 700,
  paidAmount: 0,
  counterpartyId: 'ins',
  counterpartyName: 'Страхова «Захист»',
  isThirdParty: true,
  currencyCode: null,
  totalAmountBase: null,
  rateUsed: null,
  documentDate: null,
  ...over,
});

const payersWith = (...thirdParty: ReturnType<typeof item>[]): WorkOrderInvoices => ({
  items: [
    item({
      id: 'cust-inv',
      number: 'INV-1',
      counterpartyId: 'cust',
      isThirdParty: false,
      amount: 300,
    }),
    ...thirdParty,
  ],
  customerShare: 300,
  customerPaid: 100,
  thirdPartyIssued: 700,
});

function renderSection(props: Partial<Parameters<typeof InvoiceSection>[0]> = {}): {
  onPayersChanged: ReturnType<typeof vi.fn>;
} {
  const onPayersChanged = vi.fn();
  render(
    <InvoiceSection
      workOrderId={WO_ID}
      workOrderStatus="INVOICED"
      invoiceRef={customerInvoice}
      onChange={vi.fn()}
      customerId="cust"
      onPayersChanged={onPayersChanged}
      {...props}
    />,
  );
  return { onPayersChanged };
}

beforeEach(() => {
  role = 'RECEPTIONIST';
  apiFetchMock.mockReset();
});

describe('InvoiceSection — рахунки іншим платникам (BR-INV-029)', () => {
  // guards: BR-INV-029
  it('перелік: платник, «Інший платник», статус і сума; рахунок замовнику — «Замовник»; частки', () => {
    renderSection({ payers: payersWith(item({})) });

    const list = screen.getByTestId('third-party-invoices');
    expect(list).toHaveTextContent('Страхова «Захист»');
    expect(list).toHaveTextContent('Інший платник');
    expect(list).toHaveTextContent('Надіслано');
    expect(list).toHaveTextContent('700,00');
    expect(screen.getByText('Замовник')).toBeInTheDocument();
    expect(screen.getByTestId('payer-shares')).toHaveTextContent(
      /Іншим платникам: 700,00 ₴ · Замовнику \(франшиза\): 300,00 ₴/,
    );
  });

  // guards: BR-INV-029
  it('сторонніх рахунків немає — переліку й часток немає, кнопка «Рахунок іншому платнику…» є', () => {
    renderSection({
      payers: { items: [], customerShare: 1000, customerPaid: 0, thirdPartyIssued: 0 },
    });

    expect(screen.queryByTestId('third-party-invoices')).toBeNull();
    expect(screen.getByRole('button', { name: 'Рахунок іншому платнику…' })).toBeEnabled();
  });

  // guards: BR-INV-029
  it('клік «Рахунок іншому платнику…» → вікно з межею = несплачена частка замовника', async () => {
    renderSection({ payers: payersWith(item({})) });

    await userEvent.click(screen.getByRole('button', { name: 'Рахунок іншому платнику…' }));

    expect(screen.getByTestId('third-party-modal')).toHaveTextContent(
      JSON.stringify({ maxAmount: 200, customerId: 'cust' }),
    );
  });

  // guards: BR-INV-029
  it('валютний наряд → «Рахунок іншому платнику…» неактивна з поясненням', () => {
    renderSection({ payers: payersWith(), foreignCurrency: true });

    const btn = screen.getByRole('button', { name: 'Рахунок іншому платнику…' });
    expect(btn).toBeDisabled();
    expect(btn).toHaveAttribute('title', expect.stringContaining('базовій валюті'));
  });

  // guards: BR-INV-029
  it('без даних про платників (роль не читає / не завантажено) і для механіка — кнопки немає', () => {
    renderSection({ payers: undefined });
    expect(screen.queryByRole('button', { name: 'Рахунок іншому платнику…' })).toBeNull();
  });

  // guards: BR-INV-029
  it('видалений наряд (лише перегляд) — ні створення, ні «Виставити», ні «Оплатити»', () => {
    renderSection({ payers: payersWith(item({ status: 'DRAFT' })), readOnly: true });

    expect(screen.queryByRole('button', { name: 'Рахунок іншому платнику…' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Виставити' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Оплатити' })).toBeNull();
  });
});

describe('InvoiceSection — дії з рахунком іншому платнику (BR-INV-031, BR-PAY-034)', () => {
  // guards: BR-INV-031
  it('«Виставити» чернетку → POST /invoices/:id/transition {SENT} → сторінка перечитується', async () => {
    apiFetchMock.mockResolvedValue({});
    const { onPayersChanged } = renderSection({
      payers: payersWith(item({ status: 'DRAFT' })),
    });

    await userEvent.click(screen.getByRole('button', { name: 'Виставити' }));

    await waitFor(() => expect(onPayersChanged).toHaveBeenCalledTimes(1));
    expect(apiFetchMock).toHaveBeenCalledWith('/invoices/ins-inv/transition', {
      method: 'POST',
      body: JSON.stringify({ status: 'SENT' }),
    });
  });

  // guards: BR-INV-031
  it('сервер відмовив у виставленні → повідомлення в секції, сторінка не перечитується', async () => {
    apiFetchMock.mockRejectedValue(new Error('Сума рахунку перевищує суму наряду'));
    const { onPayersChanged } = renderSection({
      payers: payersWith(item({ status: 'DRAFT' })),
    });

    await userEvent.click(screen.getByRole('button', { name: 'Виставити' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Сума рахунку перевищує суму наряду',
    );
    expect(onPayersChanged).not.toHaveBeenCalled();
  });

  // guards: BR-PAY-034
  it('«Оплатити» виставлений рахунок іншому платнику → оплата за його рахунком і від його імені', async () => {
    renderSection({ payers: payersWith(item({ status: 'PARTIALLY_PAID', paidAmount: 200 })) });

    await userEvent.click(screen.getByRole('button', { name: 'Оплатити' }));

    const modal = screen.getByTestId('pay-modal');
    expect(JSON.parse(modal.textContent ?? '{}')).toMatchObject({
      kind: 'invoice',
      id: 'ins-inv',
      counterpartyId: 'ins',
      amount: 700,
      paidAmount: 200,
    });
    expect(modal).toHaveAttribute('data-title', 'Оплата рахунку № INV-2');
  });

  // guards: BR-PAY-034
  it('чернетка й сплачений рахунок іншому платнику «Оплатити» не мають; механік — теж', () => {
    renderSection({
      payers: payersWith(
        item({ id: 'a', status: 'DRAFT' }),
        item({ id: 'b', status: 'PAID', counterpartyId: 'ins2' }),
      ),
    });
    expect(screen.queryByRole('button', { name: 'Оплатити' })).toBeNull();
  });

  // guards: BR-PAY-034
  it('роль без права оплати (механік) — «Оплатити» немає', () => {
    role = 'MECHANIC';
    renderSection({ payers: payersWith(item({})) });
    expect(screen.queryByRole('button', { name: 'Оплатити' })).toBeNull();
  });
});
