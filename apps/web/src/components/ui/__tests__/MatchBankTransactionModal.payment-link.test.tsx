// BR-BANK-050 / BR-BANK-051: вікно рознесення вхідного рядка, режим «Наявні оплати» — рядок
// виписки підтверджує вже внесені оплати клієнтів (пакет еквайра з комісією), нова оплата не
// створюється. Сервер мокнуто на рівні `apiFetch`: тест бачить, ЯКИЙ запит іде і з яким тілом.

import { screen, waitFor, fireEvent, within } from '@testing-library/react';
import { vi, it, expect, describe, beforeEach } from 'vitest';

import { MatchBankTransactionModal } from '../MatchBankTransactionModal';
import { renderWithQueryClient } from '../../../__tests__/query-utils';
import type { BankTransaction, PaymentCandidate } from '@/hooks/api/useBankStatements';

const apiFetchMock = vi.fn();
vi.mock('@/lib/api-client', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
  apiMultipartFetch: (...args: unknown[]) => apiFetchMock(...args),
}));

vi.mock('@/lib/toast', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

const PAY_A = 'a1000001-0000-4000-8000-000000000001';
const PAY_B = 'a1000001-0000-4000-8000-000000000002';
const PAY_EXACT = 'a1000001-0000-4000-8000-000000000003';
const FEE_CATEGORY = 'e1000001-0000-4000-8000-000000000001';

const TX: BankTransaction = {
  id: 'tx-1',
  orgId: 'org-1',
  bankAccountId: 'ba-1',
  direction: 'IN',
  amount: 1500,
  currencyId: 'UAH',
  operationDate: '2026-09-01T00:00:00.000Z',
  payerName: 'ПриватБанк еквайринг',
  purpose: 'Відшкодування за операціями з картками',
  externalId: 'ext-1',
  source: 'FILE_IMPORT',
  status: 'UNMATCHED',
  supplierPaymentFromRow: false,
  settledPaymentsCount: 0,
  createdAt: '2026-09-01T00:00:00.000Z',
};

const candidate = (over: Partial<PaymentCandidate>): PaymentCandidate => ({
  id: PAY_A,
  createdAt: '2026-08-30T10:00:00.000Z',
  counterpartyId: 'c1000001-0000-4000-8000-000000000001',
  counterpartyName: 'Іван Петренко',
  method: 'card',
  amount: 1000,
  currencyCode: null,
  invoiceNumber: null,
  workOrderNumber: null,
  isOnline: false,
  exactAmount: false,
  ...over,
});

const CANDIDATES: PaymentCandidate[] = [
  candidate({ id: PAY_A, amount: 1000, invoiceNumber: 'INV-0042' }),
  candidate({ id: PAY_B, amount: 600, counterpartyName: 'ТОВ Ромашка', workOrderNumber: 'WO-7' }),
  candidate({ id: PAY_EXACT, amount: 1500, counterpartyName: 'Олена Коваль', exactAmount: true }),
];

const CATEGORIES = {
  items: [
    {
      id: FEE_CATEGORY,
      name: 'Банківські комісії',
      type: 'EXPENSE',
      isActive: true,
      parentId: null,
      children: [],
    },
  ],
  total: 1,
};

function mockServer(matchResult: () => Promise<unknown> = () => Promise.resolve({})) {
  apiFetchMock.mockImplementation((path: string, opts?: { method?: string }) => {
    if (path.includes('/payment-candidates')) return Promise.resolve(CANDIDATES);
    if (path.startsWith('/expense-categories')) return Promise.resolve(CATEGORIES);
    if (path.includes('/match') && opts?.method === 'POST') return matchResult();
    return Promise.resolve({ items: [] });
  });
}

const matchCalls = () =>
  apiFetchMock.mock.calls.filter(c => typeof c[0] === 'string' && String(c[0]).includes('/match'));

function renderModal(tx: BankTransaction = { ...TX, hasPaymentCandidate: true }) {
  const onMatched = vi.fn();
  renderWithQueryClient(
    <MatchBankTransactionModal open onClose={() => {}} transaction={tx} onMatched={onMatched} />,
  );
  return { onMatched };
}

const row = (text: string) => screen.getByText(text).closest('label') as HTMLElement;
const tick = (text: string) => fireEvent.click(within(row(text)).getByRole('checkbox'));
const submit = () => screen.getByRole('button', { name: 'Рознести' }) as HTMLButtonElement;

describe('MatchBankTransactionModal — «Наявні оплати» (BR-BANK-050)', () => {
  beforeEach(() => {
    apiFetchMock.mockReset();
  });

  // guards: BR-BANK-051
  it('є оплата на ту саму суму — вікно відкривається в «Наявні оплати»; немає — «Нова оплата»', async () => {
    mockServer();
    renderModal();
    expect(screen.getByRole('button', { name: 'Наявні оплати' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await screen.findByText('Олена Коваль');
  });

  // guards: BR-BANK-051
  it('без hasPaymentCandidate — «Нова оплата», кандидати не запитуються до перемикання', async () => {
    mockServer();
    renderModal(TX);
    expect(screen.getByRole('button', { name: 'Нова оплата' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(apiFetchMock.mock.calls.some(c => String(c[0]).includes('/payment-candidates'))).toBe(
      false,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Наявні оплати' }));
    await screen.findByText('Олена Коваль');
  });

  // guards: BR-BANK-050
  it('типовий період кандидатів — дата операції − 14 днів … дата операції', async () => {
    mockServer();
    renderModal();
    await screen.findByText('Олена Коваль');
    const url = String(
      apiFetchMock.mock.calls.find(c => String(c[0]).includes('/payment-candidates'))![0],
    );
    expect(url).toBe(
      '/bank-statements/transactions/tx-1/payment-candidates?from=2026-08-18&to=2026-09-01',
    );
  });

  // guards: BR-BANK-050
  it('пакет еквайра: дві оплати 1000 + 600 проти 1500 — комісія 100, без статті запит не йде, зі статтею — PAYMENT_LINK', async () => {
    mockServer(() => Promise.resolve({ ...TX, status: 'MATCHED', matchedType: 'PAYMENT_LINK' }));
    const { onMatched } = renderModal();
    await screen.findByText('Іван Петренко');
    tick('Іван Петренко');
    tick('ТОВ Ромашка');

    const summary = screen.getByRole('status');
    expect(summary.textContent).toMatch(/Вибрано 2: 1\s600,00 ₴ · платіж: 1\s500,00 ₴/);
    expect(summary.textContent).toMatch(/Комісія: 100,00 ₴ \(6,3\s?%\)/);

    // Комісія > 0 без статті витрат: помилка біля поля, запиту немає.
    fireEvent.click(submit());
    expect(await screen.findByText(/Оберіть статтю витрат для комісії 100,00 ₴/)).toBeVisible();
    expect(matchCalls()).toHaveLength(0);

    const category = await screen.findByRole('combobox', { name: /Стаття витрат для комісії/ });
    await within(category).findByRole('option', { name: /Банківські комісії/ });
    fireEvent.change(category, { target: { value: FEE_CATEGORY } });
    fireEvent.click(submit());

    await waitFor(() => expect(matchCalls()).toHaveLength(1));
    const body = JSON.parse((matchCalls()[0]![1] as { body: string }).body);
    expect(body).toEqual({
      type: 'PAYMENT_LINK',
      paymentIds: [PAY_A, PAY_B],
      expenseCategoryId: FEE_CATEGORY,
    });
    await waitFor(() => expect(onMatched).toHaveBeenCalled());
  });

  // guards: BR-BANK-050
  it('1:1 без комісії: «Без комісії», статті не питає, тіло без expenseCategoryId', async () => {
    mockServer(() => Promise.resolve({ ...TX, status: 'MATCHED' }));
    renderModal();
    await screen.findByText('Олена Коваль');
    tick('Олена Коваль');

    expect(screen.getByRole('status').textContent).toContain('Без комісії');
    expect(screen.queryByRole('combobox', { name: /Стаття витрат/ })).toBeNull();

    fireEvent.click(submit());
    await waitFor(() => expect(matchCalls()).toHaveLength(1));
    expect(JSON.parse((matchCalls()[0]![1] as { body: string }).body)).toEqual({
      type: 'PAYMENT_LINK',
      paymentIds: [PAY_EXACT],
    });
  });

  // guards: BR-BANK-050
  it('сума вибраних менша за платіж — помилка до відправки, кнопка вимкнена', async () => {
    mockServer();
    renderModal();
    await screen.findByText('Іван Петренко');
    tick('Іван Петренко');

    expect(
      screen.getByText(/Сума вибраних оплат 1\s000,00 ₴ менша за платіж 1\s500,00 ₴/),
    ).toBeVisible();
    expect(submit().disabled).toBe(true);
    expect(matchCalls()).toHaveLength(0);
  });

  // guards: BR-BANK-050
  it('нічого не вибрано — «Виберіть хоча б одну оплату», запиту немає', async () => {
    mockServer();
    renderModal();
    await screen.findByText('Іван Петренко');
    fireEvent.click(submit());
    expect(await screen.findByText('Виберіть хоча б одну оплату')).toBeVisible();
    expect(matchCalls()).toHaveLength(0);
  });

  // guards: BR-BANK-050 (Bug #1084)
  it('вибрану оплату вже забрав інший рядок: після відмови її немає серед кандидатів — у списку вона лишається, її можна зняти', async () => {
    let taken = false;
    apiFetchMock.mockImplementation((path: string, opts?: { method?: string }) => {
      if (path.includes('/payment-candidates'))
        return Promise.resolve(taken ? CANDIDATES.filter(c => c.id !== PAY_EXACT) : CANDIDATES);
      if (path.startsWith('/expense-categories')) return Promise.resolve(CATEGORIES);
      if (path.includes('/match') && opts?.method === 'POST') {
        taken = true;
        return Promise.reject(new Error('Оплату 30.08.2026 не можна підтвердити цим платежем'));
      }
      return Promise.resolve({ items: [] });
    });
    renderModal();
    await screen.findByText('Олена Коваль');
    tick('Олена Коваль');
    fireEvent.click(submit());
    await screen.findByText('Оплату 30.08.2026 не можна підтвердити цим платежем');
    // Кандидатів перечитано (onSettled) — сервер її вже не віддає.
    await waitFor(() =>
      expect(
        apiFetchMock.mock.calls.filter(c => String(c[0]).includes('/payment-candidates')).length,
      ).toBeGreaterThan(1),
    );
    const checkbox = within(row('Олена Коваль')).getByRole('checkbox') as HTMLInputElement;
    expect(checkbox.checked).toBe(true);
    fireEvent.click(checkbox);
    expect(screen.queryByText('Олена Коваль')).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
  });

  // guards: BR-BANK-050 (Bug #1084)
  it('вибрана оплата, яку пошук не повертає, видно в списку — сума не «невидима»', async () => {
    apiFetchMock.mockImplementation((path: string) => {
      if (path.includes('/payment-candidates'))
        return Promise.resolve(
          path.includes('q=')
            ? CANDIDATES.filter(c => c.counterpartyName.includes('Ромашка'))
            : CANDIDATES,
        );
      return Promise.resolve({ items: [] });
    });
    renderModal();
    await screen.findByText('Іван Петренко');
    tick('Іван Петренко');
    fireEvent.change(screen.getByLabelText('Пошук: клієнт, рахунок, наряд'), {
      target: { value: 'Ромашка' },
    });
    // Відповідь із пошуком: Ромашка є, Коваль — ні (а не проміжний стан завантаження).
    await waitFor(() => {
      expect(screen.queryByText('Олена Коваль')).toBeNull();
      expect(screen.getByText('ТОВ Ромашка')).toBeVisible();
    });
    expect(within(row('Іван Петренко')).getByRole('checkbox')).toBeChecked();
    expect(within(row('ТОВ Ромашка')).getByRole('checkbox')).not.toBeChecked();
  });

  // guards: BR-BANK-050 (Bug #1085)
  it('стеля вибору — 200 оплат (як на сервері): решта прапорців вимкнена, пояснення у вікні', async () => {
    const many = Array.from({ length: 201 }, (_, i) =>
      candidate({
        id: `b1000001-0000-4000-8000-${String(i).padStart(12, '0')}`,
        counterpartyName: `Клієнт ${i}`,
        amount: 10,
      }),
    );
    apiFetchMock.mockImplementation((path: string) => {
      if (path.includes('/payment-candidates')) return Promise.resolve(many);
      return Promise.resolve({ items: [] });
    });
    renderModal();
    await screen.findByText('Клієнт 0');
    // Прапорці — одним запитом до DOM (getByText на кожен із 200 рядків — десяток секунд).
    const boxes = screen.getAllByRole('checkbox');
    for (const box of boxes.slice(0, 200)) fireEvent.click(box);
    const last = within(row('Клієнт 200')).getByRole('checkbox') as HTMLInputElement;
    expect(last.disabled).toBe(true);
    expect(screen.getByText(/Не більше 200 оплат/)).toBeVisible();
    // Зняти одну — знову можна вибрати іншу.
    tick('Клієнт 0');
    expect(last.disabled).toBe(false);
  });

  // guards: BR-BANK-050
  it('відмова сервера (оплату вже підтвердив інший рядок) — текст сервера у вікні', async () => {
    mockServer(() =>
      Promise.reject(new Error('Оплату INV-0042 не можна підтвердити цим платежем')),
    );
    renderModal();
    await screen.findByText('Олена Коваль');
    tick('Олена Коваль');
    fireEvent.click(submit());
    expect(
      await screen.findByText('Оплату INV-0042 не можна підтвердити цим платежем'),
    ).toBeVisible();
  });
});
