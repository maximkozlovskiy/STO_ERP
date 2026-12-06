// Реєстр «Оплати клієнтів» — дія «Сторнувати» (BR-PAY-024, BR-PAY-036): та сама логіка, що в
// «Пов'язаних документах» (`paymentReversalAction`). Чотири гілки: без дії (сторнована, онлайн);
// чек у черзі — вимкнена дія з підказкою; касова — «Відкрити в касі» з підсвіткою рядка; безготівкова
// — картка сторно. Ролі сторно — `PAYMENT_REVERSAL_ROLES`.
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { vi, describe, beforeEach, it, expect } from 'vitest';
import { tableRow, panelShows } from '@/__tests__/row-click-standard';
import { rowMenuItem, rowMenuItemNames } from '@/__tests__/row-menu';
import { fmtDateTime } from '@/lib/format';

const push = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, replace: vi.fn(), back: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/payments',
  useSearchParams: () => new URLSearchParams(''),
}));
const auth = { role: 'OWNER' };
vi.mock('@/lib/auth', () => ({
  useRequireAuth: () => ({ employee: { id: 'e1', role: auth.role }, isAuthorized: true }),
  useAuth: () => ({ employee: { id: 'e1', role: auth.role } }),
}));
const apiFetchMock = vi.fn();
vi.mock('@/lib/api-client', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
  apiBlobFetch: vi.fn(),
}));
vi.mock('@/components/ui/date-picker-input', () => ({ DatePickerInput: () => null }));
// Картка сторно — маркер з оплатою, з якою її відкрили (сама картка має власні тести).
vi.mock('@/components/ui/PaymentReversalModal', () => ({
  PaymentReversalModal: (p: {
    open: boolean;
    payment: {
      id: string;
      amountText: string;
      fromBankStatement?: boolean;
      methodLabel?: string | null;
    } | null;
  }) =>
    p.open && p.payment ? (
      <div data-testid="reversal-card" data-method={p.payment.methodLabel ?? ''}>
        {p.payment.id}|{p.payment.amountText}|{String(p.payment.fromBankStatement)}
      </div>
    ) : null,
}));

import {
  BANK,
  CASH,
  CASH_ORPHAN,
  ONLINE,
  QUEUED,
  REVERSED,
  apiResponder,
  renderPaymentsPage,
} from './payments-page.fixture';

const REVERSE = 'Сторнувати';
const OPEN_CASH = 'Відкрити в касі';

async function rendered() {
  renderPaymentsPage();
  await screen.findByText('Клієнт Банківський');
}

describe('Оплати клієнтів — сторно з реєстру', () => {
  beforeEach(() => {
    localStorage.clear();
    auth.role = 'OWNER';
    push.mockReset();
    apiFetchMock.mockReset();
    apiFetchMock.mockImplementation(
      apiResponder(() => [BANK, CASH, ONLINE, REVERSED, QUEUED, CASH_ORPHAN]),
    );
  });

  // guards: BR-PAY-036
  it('безготівкова → «Сторнувати» відкриває картку сторно цієї оплати', async () => {
    await rendered();
    fireEvent.click(rowMenuItem(tableRow('Клієнт Банківський'), REVERSE)!);
    const card = await screen.findByTestId('reversal-card');
    expect(card.textContent).toMatch(new RegExp(`^${BANK.id}\\|1\\s?250,00 ₴\\|false$`));
  });

  // Оплату з рядка виписки сервер пише службовим кодом `bank` — у довіднику НДІ його немає, тож
  // колонка й картка сторно показували сирий «bank» (Bug #1082).
  // guards: BR-PAY-036
  it('оплата з виписки (код `bank`) — «Банківська виписка» в колонці й у картці сторно', async () => {
    const FROM_BANK = {
      ...BANK,
      id: '12121212-1212-4121-8121-121212121212',
      counterpartyName: 'Клієнт Виписка',
      method: 'bank',
      fromBankTransactionId: 'tx-1',
      bankOperationDate: '2026-12-01',
    };
    apiFetchMock.mockImplementation(apiResponder(() => [BANK, FROM_BANK]));
    await rendered();
    const row = tableRow('Клієнт Виписка');
    await waitFor(() => expect(row).toHaveTextContent('Банківська виписка'));
    expect(within(row).queryByText('bank')).toBeNull();
    fireEvent.click(rowMenuItem(row, REVERSE)!);
    const card = await screen.findByTestId('reversal-card');
    expect(card).toHaveAttribute('data-method', 'Банківська виписка');
    expect(card.textContent).toMatch(/\|true$/);
  });

  // guards: BR-PAY-036
  it('сторнована й онлайн-оплата QR — меню дій немає', async () => {
    await rendered();
    expect(rowMenuItemNames(tableRow('Клієнт Сторнований'))).toEqual([]);
    expect(rowMenuItemNames(tableRow('Клієнт Онлайн'))).toEqual([]);
  });

  // guards: BR-PAY-036
  it('чек у черзі ПРРО — «Сторнувати» вимкнене з підказкою, картка не відкривається', async () => {
    await rendered();
    const item = rowMenuItem(tableRow('Клієнт Черга'), new RegExp(REVERSE) as unknown as string);
    expect(item).toHaveAttribute('aria-disabled', 'true');
    expect(item?.textContent).toContain('Чек ще відправляється в ПРРО');
    fireEvent.click(item!);
    expect(screen.queryByTestId('reversal-card')).not.toBeInTheDocument();
  });

  // guards: BR-PAY-036
  it('касова → «Відкрити в касі»: каса, київський день і рядок каси в адресі; сторно немає', async () => {
    await rendered();
    const row = tableRow('Клієнт Касовий');
    expect(rowMenuItemNames(row)).toEqual([OPEN_CASH]);
    fireEvent.click(rowMenuItem(row, OPEN_CASH)!);
    expect(push).toHaveBeenCalledTimes(1);
    const url = new URL(String(push.mock.calls[0]![0]), 'http://x');
    expect(url.pathname).toBe('/cash');
    // 23:30 UTC 01.12 = 01:30 02.12 за Києвом.
    expect(Object.fromEntries(url.searchParams)).toEqual({
      register: 'reg-1',
      op: 'op-1',
      date: '2026-12-02',
    });
  });

  // guards: BR-PAY-036
  it.each([
    ['каса зникла', 'Клієнт Без Каси'],
    ['каса є, рядка каси немає', 'Клієнт Без Рядка'],
  ])('касова, %s — переходу немає, сторно вимкнене з поясненням', async (_n, name) => {
    apiFetchMock.mockImplementation(
      apiResponder(() => [
        BANK,
        CASH_ORPHAN,
        {
          ...CASH,
          id: '99999999-9999-4999-8999-999999999999',
          counterpartyName: 'Клієнт Без Рядка',
          cashOperationId: null,
          cashOperationRegisterId: null,
        },
      ]),
    );
    await rendered();
    const row = tableRow(name);
    expect(rowMenuItemNames(row)).not.toContain(OPEN_CASH);
    const item = rowMenuItem(row, new RegExp(REVERSE) as unknown as string);
    expect(item).toHaveAttribute('aria-disabled', 'true');
    expect(item?.textContent).toContain('Рядка каси не знайдено');
  });

  // guards: BR-PAY-036
  it.each(['RECEPTIONIST'])('%s: без «Сторнувати», але «Відкрити в касі» лишається', async role => {
    auth.role = role;
    await rendered();
    expect(rowMenuItemNames(tableRow('Клієнт Банківський'))).toEqual([]);
    expect(rowMenuItemNames(tableRow('Клієнт Черга'))).toEqual([]);
    expect(rowMenuItemNames(tableRow('Клієнт Касовий'))).toEqual([OPEN_CASH]);
  });

  // guards: BR-PAY-036
  it.each(['OWNER', 'ADMIN', 'ACCOUNTANT'])('%s бачить «Сторнувати» безготівкової', async role => {
    auth.role = role;
    await rendered();
    expect(rowMenuItemNames(tableRow('Клієнт Банківський'))).toEqual([REVERSE]);
  });

  // guards: BR-PAY-036
  it('панель: ті самі дії, що в меню рядка; сторнована — причина й хто сторнував', async () => {
    await rendered();
    fireEvent.click(tableRow('Клієнт Банківський'));
    const title = `Оплата від ${fmtDateTime(BANK.createdAt)}`;
    await waitFor(() => expect(panelShows(title)).toBe(true));
    const panel = screen
      .getAllByRole('heading', { level: 2 })
      .find(h => h.textContent === title)!
      .closest<HTMLElement>('.rounded-xl')!;
    fireEvent.click(within(panel).getByRole('button', { name: REVERSE }));
    expect(await screen.findByTestId('reversal-card')).toHaveTextContent(BANK.id);

    fireEvent.click(tableRow('Клієнт Сторнований'));
    const rTitle = `Оплата від ${fmtDateTime(REVERSED.createdAt)}`;
    await waitFor(() => expect(screen.getByText('Помилкова оплата')).toBeInTheDocument());
    const rPanel = screen
      .getAllByRole('heading', { level: 2 })
      .find(h => h.textContent === rTitle)!
      .closest<HTMLElement>('.rounded-xl')!;
    expect(within(rPanel).getByText('Коваль Олена')).toBeInTheDocument();
    expect(within(rPanel).queryByRole('button', { name: REVERSE })).not.toBeInTheDocument();
  });
});
