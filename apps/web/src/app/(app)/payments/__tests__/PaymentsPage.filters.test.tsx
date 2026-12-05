// Реєстр «Оплати клієнтів» — фільтри й колонки (BR-PAY-036): кожен фільтр стає параметром
// `GET /payments`, каса й рахунок — лише свого джерела, колонка «джерело» — «Каса: назва» тощо.
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { vi, describe, beforeEach, it, expect } from 'vitest';
import { urlStore } from '@/__tests__/url-store';
import { tableRow } from '@/__tests__/row-click-standard';

vi.mock('next/navigation', async () =>
  (await import('@/__tests__/url-store')).navigationMock('/payments'),
);
const auth = { role: 'OWNER', authorized: true };
vi.mock('@/lib/auth', () => ({
  useRequireAuth: () => ({
    employee: { id: 'e1', role: auth.role },
    isAuthorized: auth.authorized,
  }),
  useAuth: () => ({ employee: { id: 'e1', role: auth.role } }),
}));
const apiFetchMock = vi.fn();
vi.mock('@/lib/api-client', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
  apiBlobFetch: vi.fn(),
}));
vi.mock('@/components/ui/date-picker-input', () => ({ DatePickerInput: () => null }));

import {
  BANK,
  CASH,
  CASH_ORPHAN,
  ONLINE,
  REVERSED,
  apiResponder,
  lastListQuery,
  renderPaymentsPage,
} from './payments-page.fixture';

const query = () => lastListQuery(apiFetchMock.mock.calls);
const select = (name: string) => screen.getByRole('combobox', { name });

describe('Оплати клієнтів — фільтри й колонки', () => {
  beforeEach(() => {
    urlStore.reset();
    localStorage.clear();
    auth.role = 'OWNER';
    auth.authorized = true;
    apiFetchMock.mockReset();
    apiFetchMock.mockImplementation(
      apiResponder(() => [BANK, CASH, ONLINE, REVERSED, CASH_ORPHAN]),
    );
  });

  // guards: BR-PAY-036
  it('колонки: джерело з назвою, документ, спосіб із довідника, вид, стан, сума у валюті', async () => {
    renderPaymentsPage();
    const bank = await waitFor(() => tableRow('Клієнт Банківський'));
    expect(within(bank).getByText('Банк: ПриватБанк')).toBeInTheDocument();
    expect(within(bank).getByRole('button', { name: 'Рахунок РАХ-0042' })).toBeInTheDocument();
    await waitFor(() => expect(within(bank).getByText('Картка')).toBeInTheDocument());
    expect(within(bank).getByText('Оплата')).toBeInTheDocument();
    expect(within(bank).getByText(/1\s?250,00 ₴/)).toBeInTheDocument();

    const cash = tableRow('Клієнт Касовий');
    expect(within(cash).getByText('Каса: Каса 1')).toBeInTheDocument();
    expect(within(cash).getByRole('button', { name: 'Наряд НРД-0007' })).toBeInTheDocument();
    expect(within(cash).getByText('Аванс')).toBeInTheDocument();

    expect(within(tableRow('Клієнт Онлайн')).getByText('Онлайн: monobank')).toBeInTheDocument();
    // Каса зникла (сміття старого прибирання E2E) — джерело за типом, без назви й без падіння.
    expect(within(tableRow('Клієнт Без Каси')).getByText('Каса')).toBeInTheDocument();
    expect(within(tableRow('Клієнт Сторнований')).getByText('Сторновано')).toBeInTheDocument();
  });

  // guards: BR-PAY-036
  it('джерело, стан, чек, «з виписки», спосіб → параметри GET /payments', async () => {
    renderPaymentsPage();
    await screen.findByText('Клієнт Банківський');

    fireEvent.change(select('Джерело'), { target: { value: 'ONLINE' } });
    await waitFor(() => expect(query().get('source')).toBe('ONLINE'));

    fireEvent.change(select('Стан'), { target: { value: 'reversed' } });
    await waitFor(() => expect(query().get('reversed')).toBe('true'));
    fireEvent.change(select('Стан'), { target: { value: 'active' } });
    await waitFor(() => expect(query().get('reversed')).toBe('false'));

    fireEvent.change(select('Чек'), { target: { value: 'none' } });
    await waitFor(() => expect(query().get('fiscalStatus')).toBe('none'));

    fireEvent.change(select('Виписка'), { target: { value: 'yes' } });
    await waitFor(() => expect(query().get('fromBank')).toBe('true'));

    await waitFor(() => expect(within(select('Спосіб')).getByText('Готівка')).toBeInTheDocument());
    fireEvent.change(select('Спосіб'), { target: { value: 'cash' } });
    await waitFor(() => expect(query().get('method')).toBe('cash'));
  });

  // guards: BR-PAY-036
  it('каса — лише для джерела «Каса»; інше джерело скидає касу з відбору', async () => {
    renderPaymentsPage();
    await screen.findByText('Клієнт Банківський');
    expect(screen.queryByRole('combobox', { name: 'Каса' })).not.toBeInTheDocument();

    fireEvent.change(select('Джерело'), { target: { value: 'CASH_REGISTER' } });
    await waitFor(() => expect(within(select('Каса')).getByText('Каса 1')).toBeInTheDocument());
    fireEvent.change(select('Каса'), { target: { value: 'reg-1' } });
    await waitFor(() => expect(query().get('cashRegisterId')).toBe('reg-1'));

    fireEvent.change(select('Джерело'), { target: { value: 'BANK_ACCOUNT' } });
    await waitFor(() => expect(query().get('source')).toBe('BANK_ACCOUNT'));
    expect(query().get('cashRegisterId')).toBeNull();
    expect(screen.queryByRole('combobox', { name: 'Каса' })).not.toBeInTheDocument();
    await waitFor(() =>
      expect(within(select('Рахунок')).getByText('ПриватБанк')).toBeInTheDocument(),
    );
    fireEvent.change(select('Рахунок'), { target: { value: 'ba-1' } });
    await waitFor(() => expect(query().get('bankAccountId')).toBe('ba-1'));
  });

  // guards: BR-PAY-036
  it('приймальня: фільтра за банківським рахунком немає і список рахунків не запитується', async () => {
    auth.role = 'RECEPTIONIST';
    renderPaymentsPage();
    await screen.findByText('Клієнт Банківський');
    fireEvent.change(select('Джерело'), { target: { value: 'BANK_ACCOUNT' } });
    await waitFor(() => expect(query().get('source')).toBe('BANK_ACCOUNT'));
    expect(screen.queryByRole('combobox', { name: 'Рахунок' })).not.toBeInTheDocument();
    expect(apiFetchMock.mock.calls.map(c => String(c[0]))).not.toContain('/bank-accounts');
  });

  // T1.3-095: редирект на /403 іде ефектом — до нього сторінка не шле запитів ресурсу.
  it('роль поза переліком (механік) — жодного запиту оплат чи довідників, сторінка порожня', async () => {
    auth.role = 'MECHANIC';
    auth.authorized = false;
    const { container } = renderPaymentsPage();
    await new Promise(r => setTimeout(r, 20));
    const resources = apiFetchMock.mock.calls
      .map(c => String(c[0]))
      .filter(p => /^\/(payments|payment-methods|cash-registers|bank-accounts)/.test(p));
    expect(resources).toEqual([]);
    expect(container).toBeEmptyDOMElement();
  });

  it('без фільтрів — лише сторінка й ліміт (без порожніх параметрів)', async () => {
    renderPaymentsPage();
    await screen.findByText('Клієнт Банківський');
    expect([...query().keys()].sort()).toEqual(['limit', 'page']);
  });
});
