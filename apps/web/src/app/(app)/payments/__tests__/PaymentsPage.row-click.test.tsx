// Реєстр «Оплати клієнтів» — стандарт кліку по рядку (BR-PAY-036, `docs/PATTERNS.md`). Окремої
// картки оплати немає: панель увімкнена — клік показує/ховає панель; вимкнена — рядок не клікабельний.
import { screen, waitFor } from '@testing-library/react';
import { vi, describe, beforeEach, it, expect } from 'vitest';
import { urlStore } from '@/__tests__/url-store';
import { itFollowsRowClickStandard, panelShows } from '@/__tests__/row-click-standard';
import { rowMenuTrigger } from '@/__tests__/row-menu';
import { fmtDateTime } from '@/lib/format';

vi.mock('next/navigation', async () =>
  (await import('@/__tests__/url-store')).navigationMock('/payments'),
);
vi.mock('@/lib/auth', () => ({
  useRequireAuth: () => ({ employee: { id: 'e1', role: 'OWNER' }, isAuthorized: true }),
  useAuth: () => ({ employee: { id: 'e1', role: 'OWNER' } }),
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
  apiResponder,
  lastListQuery,
  renderPaymentsPage,
} from './payments-page.fixture';

const BANK_TITLE = `Оплата від ${fmtDateTime(BANK.createdAt)}`;

describe('Оплати клієнтів — стандарт кліку по рядку', () => {
  beforeEach(() => {
    urlStore.reset();
    localStorage.clear();
    apiFetchMock.mockReset();
    apiFetchMock.mockImplementation(apiResponder(() => [BANK, CASH]));
  });

  itFollowsRowClickStandard({
    renderPage: renderPaymentsPage,
    panelKey: 'payments',
    rowText: 'Клієнт Банківський',
    panelTitle: BANK_TITLE,
    // Олівця немає (картки немає) — елемент рядка для «Enter на елементі»: меню «⋯».
    pencil: row => rowMenuTrigger(row)!,
    panelButton: null,
    isCardOpen: null,
  });

  // guards: BR-PAY-036
  it('?open=<id> — реєстр відібраний до цієї оплати, вона в панелі; «Показати всі» знімає відбір', async () => {
    urlStore.reset(`open=${BANK.id}`);
    apiFetchMock.mockImplementation(apiResponder(() => [BANK]));
    renderPaymentsPage();
    await waitFor(() => expect(panelShows(BANK_TITLE)).toBe(true));
    const q = lastListQuery(apiFetchMock.mock.calls);
    expect(q.get('id')).toBe(BANK.id);
    expect(screen.getByText('Показано одну оплату за посиланням.')).toBeInTheDocument();

    apiFetchMock.mockImplementation(apiResponder(() => [BANK, CASH]));
    screen.getByRole('button', { name: 'Показати всі оплати' }).click();
    await screen.findByText('Клієнт Касовий');
    expect(urlStore.search).toBe('');
    expect(lastListQuery(apiFetchMock.mock.calls).get('id')).toBeNull();
  });

  // guards: BR-PAY-036
  it('?open=<id> з вимкненою панеллю — тогл панелі в банері (рядка фільтрів немає): увімкнув — оплата в панелі', async () => {
    localStorage.setItem('sto_detail_panel_payments', 'false');
    urlStore.reset(`open=${BANK.id}`);
    apiFetchMock.mockImplementation(apiResponder(() => [BANK]));
    renderPaymentsPage();
    const toggle = await screen.findByRole('button', { name: 'Показати бокову панель' });
    expect(panelShows(BANK_TITLE)).toBe(false);
    toggle.click();
    await waitFor(() => expect(panelShows(BANK_TITLE)).toBe(true));
  });

  // Збережене подання за посиланням нічого не відбирало (список — одна оплата за id), а кнопка
  // подання ставала активною (Bug #1083): за посиланням поданих немає, як і рядка фільтрів.
  // guards: BR-PAY-036
  it('?open=<id> — збережених подань немає; без посилання — є', async () => {
    localStorage.setItem(
      'sto_filters_payments',
      JSON.stringify([{ id: 'v1', name: 'Лише банк', filters: { source: 'BANK_ACCOUNT' } }]),
    );
    urlStore.reset(`open=${BANK.id}`);
    apiFetchMock.mockImplementation(apiResponder(() => [BANK]));
    const { unmount } = renderPaymentsPage();
    await screen.findByText('Показано одну оплату за посиланням.');
    expect(screen.queryByRole('button', { name: 'Лише банк' })).toBeNull();
    unmount();

    urlStore.reset();
    renderPaymentsPage();
    expect(await screen.findByRole('button', { name: 'Лише банк' })).toBeInTheDocument();
  });

  // guards: BR-PAY-036
  it('?open=<id> оплати, якої немає (чужа чи не існує) — повідомлення, а не порожній список', async () => {
    urlStore.reset(`open=${BANK.id}`);
    apiFetchMock.mockImplementation(apiResponder(() => []));
    renderPaymentsPage();
    expect(await screen.findByText('Оплату за посиланням не знайдено.')).toBeInTheDocument();
  });
});
