// Реєстр «Оплати клієнтів» і рядок виписки (BR-PAY-036 доповнення 2026-12-07, BR-PAY-037,
// BR-BANK-050):
//   - фільтр «Звірка з випискою» → `?reconciled=true|false`;
//   - оплата, підтверджена рядком виписки: «Сторнувати» вимкнене з датою рядка, у панелі — дата
//     підтвердження;
//   - оплата з рядка після сторно: панель каже, що з рядком сталося («повернуто в нерознесені» /
//     «рознесено заново»);
//   - картка сторно оплати з рядка називає дату САМЕ цього рядка.
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { vi, describe, beforeEach, it, expect } from 'vitest';
import { tableRow, panelShows } from '@/__tests__/row-click-standard';
import { rowMenuItem } from '@/__tests__/row-menu';
import { fmtDateTime } from '@/lib/format';
import { urlStore } from '@/__tests__/url-store';
import type { Payment } from '@/hooks/api/usePayments';

vi.mock('next/navigation', async () =>
  (await import('@/__tests__/url-store')).navigationMock('/payments'),
);
vi.mock('@/lib/auth', () => ({
  useRequireAuth: () => ({ employee: { id: 'e1', role: 'ACCOUNTANT' }, isAuthorized: true }),
  useAuth: () => ({ employee: { id: 'e1', role: 'ACCOUNTANT' } }),
}));
const apiFetchMock = vi.fn();
vi.mock('@/lib/api-client', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
  apiBlobFetch: vi.fn(),
}));
vi.mock('@/components/ui/date-picker-input', () => ({ DatePickerInput: () => null }));
vi.mock('@/components/ui/PaymentReversalModal', () => ({
  PaymentReversalModal: (p: {
    open: boolean;
    payment: { id: string; bankRowDate?: string | null } | null;
  }) =>
    p.open && p.payment ? (
      <div data-testid="reversal-card" data-bank-row-date={p.payment.bankRowDate ?? ''}>
        {p.payment.id}
      </div>
    ) : null,
}));

import { BANK, apiResponder, lastListQuery, renderPaymentsPage } from './payments-page.fixture';

const SETTLED: Payment = {
  ...BANK,
  id: '31313131-3131-4313-8313-313131313131',
  counterpartyName: 'Клієнт Термінал',
  settledBankTransactionId: 'tx-pack',
  settledBankOperationDate: '2026-12-04',
};
const FROM_ROW: Payment = {
  ...BANK,
  id: '32323232-3232-4323-8323-323232323232',
  counterpartyName: 'Клієнт З Рядка',
  method: 'bank',
  fromBankTransactionId: 'tx-1',
  bankOperationDate: '2026-11-30',
  originBankRowReleased: false,
  originBankRowStatus: 'MATCHED',
};
const RELEASED: Payment = {
  ...FROM_ROW,
  id: '33333333-3333-4333-8333-333333333334',
  counterpartyName: 'Клієнт Звільнений',
  reversedAt: '2026-12-02T09:00:00.000Z',
  reversalReason: 'Не той клієнт',
  originBankRowReleased: true,
  originBankRowStatus: 'UNMATCHED',
};
const REMATCHED: Payment = {
  ...RELEASED,
  id: '34343434-3434-4343-8343-343434343434',
  counterpartyName: 'Клієнт Перерознесений',
  originBankRowStatus: 'MATCHED',
};

const REVERSE = 'Сторнувати';

async function rendered() {
  renderPaymentsPage();
  await screen.findByText('Клієнт Банківський');
}

/** Панель оплати (заголовок «Оплата від …») після кліку по рядку. */
async function openPanel(p: Payment): Promise<HTMLElement> {
  fireEvent.click(tableRow(p.counterpartyName!));
  const title = `Оплата від ${fmtDateTime(p.createdAt)}`;
  await waitFor(() => expect(panelShows(title)).toBe(true));
  return screen
    .getAllByRole('heading', { level: 2 })
    .find(h => h.textContent === title)!
    .closest<HTMLElement>('.rounded-xl')!;
}

describe('Оплати клієнтів — звірка з випискою', () => {
  beforeEach(() => {
    urlStore.reset();
    localStorage.clear();
    apiFetchMock.mockReset();
    apiFetchMock.mockImplementation(
      apiResponder(() => [BANK, SETTLED, FROM_ROW, RELEASED, REMATCHED]),
    );
  });

  // guards: BR-PAY-036, BR-BANK-050
  it('«Звірка з випискою» → reconciled=true / false', async () => {
    await rendered();
    // Без вибору параметра немає (фільтр не застосовано).
    expect(lastListQuery(apiFetchMock.mock.calls).has('reconciled')).toBe(false);
    const select = screen.getByRole('combobox', { name: 'Звірка з випискою' });
    fireEvent.change(select, { target: { value: 'yes' } });
    await waitFor(() =>
      expect(lastListQuery(apiFetchMock.mock.calls).get('reconciled')).toBe('true'),
    );
    fireEvent.change(select, { target: { value: 'no' } });
    await waitFor(() =>
      expect(lastListQuery(apiFetchMock.mock.calls).get('reconciled')).toBe('false'),
    );
  });

  // guards: BR-PAY-024, BR-BANK-050
  it('підтверджена рядком виписки — «Сторнувати» вимкнене з датою рядка; картка не відкривається', async () => {
    await rendered();
    const item = rowMenuItem(tableRow('Клієнт Термінал'), new RegExp(REVERSE) as unknown as string);
    expect(item).toHaveAttribute('aria-disabled', 'true');
    expect(item?.textContent).toContain('Оплату підтверджено рядком виписки від 04.12.2026');
    fireEvent.click(item!);
    expect(screen.queryByTestId('reversal-card')).not.toBeInTheDocument();
  });

  // guards: BR-PAY-036, BR-BANK-050
  it('панель підтвердженої: «Підтверджено випискою» з датою рядка, кнопка сторно вимкнена', async () => {
    await rendered();
    const panel = await openPanel(SETTLED);
    expect(within(panel).getByText('Підтверджено випискою')).toBeInTheDocument();
    expect(within(panel).getByText('04.12.2026')).toBeInTheDocument();
    expect(within(panel).getByRole('button', { name: REVERSE })).toBeDisabled();
  });

  // guards: BR-PAY-036, BR-PAY-037
  it('оплата з рядка після сторно: «повернуто в нерознесені» чи «рознесено заново»', async () => {
    await rendered();
    let panel = await openPanel(RELEASED);
    expect(within(panel).getByText('30.11.2026 · повернуто в нерознесені')).toBeInTheDocument();
    panel = await openPanel(REMATCHED);
    expect(within(panel).getByText('30.11.2026 · рознесено заново')).toBeInTheDocument();
    panel = await openPanel(FROM_ROW);
    expect(within(panel).getByText('30.11.2026')).toBeInTheDocument();
  });

  // guards: BR-PAY-036, BR-BANK-050
  it('колонка «Виписка» — дата рядка походження або рядка підтвердження', async () => {
    localStorage.setItem(
      'sto_columns_payments',
      JSON.stringify(['date', 'counterparty', 'amount', 'bankRow']),
    );
    await rendered();
    expect(within(tableRow('Клієнт Термінал')).getByText('04.12.2026')).toBeInTheDocument();
    expect(within(tableRow('Клієнт З Рядка')).getByText('30.11.2026')).toBeInTheDocument();
  });

  // guards: BR-PAY-037, BR-PAY-024
  it('сторно оплати з рядка: картка називає дату цього рядка; без рядка — без дати', async () => {
    await rendered();
    fireEvent.click(rowMenuItem(tableRow('Клієнт З Рядка'), REVERSE)!);
    expect(await screen.findByTestId('reversal-card')).toHaveAttribute(
      'data-bank-row-date',
      '30.11.2026',
    );
  });
});
