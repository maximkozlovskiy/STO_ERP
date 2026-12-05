// Вікно «Рахунок іншому платнику» (BR-INV-029, BR-INV-030): платник — клієнт, не замовник наряду;
// сума в межах несплаченої частки замовника (порожня — вся частка); відмова сервера — у вікні.
//
// Mutation-verify: прибрати `.filter(c => c.id !== customerId)` → кейс «замовника в переліку немає»
// падає; `raw ? Number(raw) : maxAmount` → `Number(raw)` → кейс «порожня сума» падає.

import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { vi, it, expect, describe, beforeEach } from 'vitest';

import { ThirdPartyInvoiceModal } from '../ThirdPartyInvoiceModal';

const apiFetchMock = vi.fn();
vi.mock('@/lib/api-client', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}));

vi.mock('@/hooks/useUiFeatures', () => ({
  useUiFeatures: () => ({ toastEnabled: false, unsavedGuardEnabled: false }),
}));

const WO_ID = '11111111-1111-4111-8111-111111111111';

const counterparties = {
  items: [
    { id: 'cust', lastName: 'Клієнтенко', firstName: 'Іван' },
    { id: 'ins', companyName: 'Страхова «Захист»', phone: '+380441112233' },
  ],
};

function renderModal(maxAmount = 800) {
  const onCreated = vi.fn();
  const onClose = vi.fn();
  render(
    <ThirdPartyInvoiceModal
      open
      workOrderId={WO_ID}
      customerId="cust"
      maxAmount={maxAmount}
      currencySymbol="₴"
      onClose={onClose}
      onCreated={onCreated}
    />,
  );
  return { onCreated, onClose };
}

const pickInsurer = async () => {
  await userEvent.type(screen.getByRole('combobox', { name: 'Платник' }), 'Стр');
  await userEvent.click(await screen.findByText('Страхова «Захист»'));
};

const postCalls = () =>
  apiFetchMock.mock.calls.filter(c => (c[1] as { method?: string } | undefined)?.method === 'POST');

beforeEach(() => {
  apiFetchMock.mockReset();
  apiFetchMock.mockImplementation((path: string, init?: { method?: string }) => {
    if (path.startsWith('/counterparties')) return Promise.resolve(counterparties);
    if (init?.method === 'POST') return Promise.resolve({ id: 'inv-new', number: 'INV-9' });
    return Promise.resolve(null);
  });
});

describe('ThirdPartyInvoiceModal (BR-INV-029, BR-INV-030)', () => {
  // guards: BR-INV-029
  it('пошук платника — лише клієнти, замовника в переліку немає', async () => {
    renderModal();

    await userEvent.type(screen.getByRole('combobox', { name: 'Платник' }), 'К');

    expect(await screen.findByText('Страхова «Захист»')).toBeInTheDocument();
    expect(screen.queryByText(/Клієнтенко/)).toBeNull();
    const searchUrl = String(apiFetchMock.mock.calls[0]![0]);
    expect(searchUrl).toContain('types=CLIENT&types=BOTH');
  });

  // guards: BR-INV-029
  it('без платника → помилка у вікні, запиту немає', async () => {
    renderModal();

    await userEvent.click(screen.getByRole('button', { name: 'Створити рахунок' }));

    expect(screen.getByRole('alert')).toHaveTextContent('Оберіть платника');
    expect(postCalls()).toHaveLength(0);
  });

  // guards: BR-INV-030
  it('сума понад несплачену частку замовника → помилка у вікні, запиту немає', async () => {
    renderModal(800);
    await pickInsurer();

    await userEvent.type(screen.getByLabelText('Сума'), '800,01');
    await userEvent.click(screen.getByRole('button', { name: 'Створити рахунок' }));

    expect(screen.getByRole('alert')).toHaveTextContent('не більшою за 800,00 ₴');
    expect(postCalls()).toHaveLength(0);
  });

  // guards: BR-INV-029
  it('часткова сума з комою → POST рахунку платнику з цією сумою', async () => {
    const { onCreated } = renderModal(800);
    await pickInsurer();

    await userEvent.type(screen.getByLabelText('Сума'), '700,50');
    await userEvent.click(screen.getByRole('button', { name: 'Створити рахунок' }));

    await waitFor(() => expect(onCreated).toHaveBeenCalledWith({ id: 'inv-new', number: 'INV-9' }));
    expect(postCalls()).toEqual([
      [
        `/invoices/from-work-order/${WO_ID}`,
        { method: 'POST', body: JSON.stringify({ payerCounterpartyId: 'ins', amount: 700.5 }) },
      ],
    ]);
  });

  // guards: BR-INV-029
  it('порожня сума → уся несплачена частка замовника', async () => {
    renderModal(800);
    await pickInsurer();

    await userEvent.click(screen.getByRole('button', { name: 'Створити рахунок' }));

    await waitFor(() => expect(postCalls()).toHaveLength(1));
    expect(JSON.parse((postCalls()[0]![1] as { body: string }).body)).toEqual({
      payerCounterpartyId: 'ins',
      amount: 800,
    });
  });

  // guards: BR-INV-030
  it('відмова сервера (замовник уже сплатив) → текст сервера у вікні, вікно лишається', async () => {
    apiFetchMock.mockImplementation((path: string, init?: { method?: string }) => {
      if (path.startsWith('/counterparties')) return Promise.resolve(counterparties);
      if (init?.method === 'POST')
        return Promise.reject(new Error('Замовник уже сплатив 500.00 — спершу поверніть оплату'));
      return Promise.resolve(null);
    });
    const { onCreated } = renderModal(800);
    await pickInsurer();

    await userEvent.click(screen.getByRole('button', { name: 'Створити рахунок' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Замовник уже сплатив 500.00');
    expect(onCreated).not.toHaveBeenCalled();
  });
});
