// Каса → Каси: стандарт списку з боковою панеллю (TECH-DEBT №25, рішення власника 2026-12-07).
//
// Що стереже:
//   - клік / Enter по рядку — панель каси; з вимкненою панеллю — картка (вікно редагування);
//     олівець і «Відкрити картку» в панелі — картка; картка в адресі (`?open=<id>`);
//   - «Позначити на видалення» в панелі вимкнена з поясненням, поки на касі є гроші (BR-CASH-035);
//     каса з нульовим залишком — підтвердження й DELETE;
//   - роль без керування касами (бухгалтер): панель без дій, з вимкненою панеллю рядок не
//     клікабельний.
//
// Mutation-verify (2026-12-07):
//   - `disabledReason: hasMoney(r) ? … : undefined` → `undefined` → «гроші на касі» падає;
//   - `open: canManage ? … : undefined` → `undefined` → кейси «панель вимкнена: картка» падають.

import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { vi, it, expect, describe, beforeEach } from 'vitest';
import { itFollowsRowClickStandard, panelShows, tableRow } from '@/__tests__/row-click-standard';

vi.mock('next/navigation', async () =>
  (await import('@/__tests__/url-store')).navigationMock('/cash'),
);
import { urlStore } from '@/__tests__/url-store';

vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/api-client', () => ({
  apiFetch: vi.fn(() => Promise.resolve([])),
}));

const USD_ID = '00000000-0000-4000-8000-0000000000a1';
const EMPTY_ID = '00000000-0000-4000-8000-0000000000a2';
const register = (id: string, name: string, balance: number) => ({
  id,
  orgId: 'o1',
  name,
  branchId: 'br-1',
  branchName: 'Головна філія',
  isFiscal: false,
  balance,
  initialBalance: 0,
  currencyId: 'c1',
  currencyCode: 'USD',
  currencySymbol: '$',
  createdAt: '2026-10-01T09:00:00.000Z',
  updatedAt: '2026-10-01T09:00:00.000Z',
});
const deleteMutateAsync = vi.fn(() => Promise.resolve());
// Стабільний масив, як у react-query: новий об'єкт на кожен рендер — не те, що дає справжній хук.
const REGISTERS = [register(USD_ID, 'Каса USD', 120), register(EMPTY_ID, 'Порожня каса', 0)];
vi.mock('@/hooks/api/useCash', () => ({
  useCashRegisters: () => ({ isLoading: false, data: REGISTERS }),
  useCreateCashRegister: () => ({ mutateAsync: vi.fn() }),
  useUpdateCashRegister: () => ({ mutateAsync: vi.fn() }),
  useDeleteCashRegister: () => ({ mutateAsync: deleteMutateAsync }),
}));

import CashRegistersTab from '../CashRegistersTab';

/** Відкрита картка каси: діалог «Редагувати касу» з назвою каси в полі. */
const cardOpenFor = (name: string) =>
  screen.queryAllByRole('dialog').some(
    d =>
      (d.textContent ?? '').includes('Редагувати касу') &&
      within(d)
        .queryAllByRole('textbox')
        .some(i => (i as HTMLInputElement).value === name),
  );
const panelOf = (title: string) =>
  screen
    .getAllByRole('heading', { level: 2 })
    .find(h => h.textContent === title)!
    .closest<HTMLElement>('.rounded-xl')!;

beforeEach(() => {
  localStorage.clear();
  urlStore.reset('tab=registers');
  deleteMutateAsync.mockClear();
});

describe('Каса → Каси — стандарт кліку по рядку', () => {
  itFollowsRowClickStandard({
    renderPage: () => render(<CashRegistersTab canManage />),
    panelKey: 'cash-registers',
    rowText: 'Каса USD',
    panelTitle: 'Каса USD',
    pencil: row => within(row).getByRole('button', { name: 'Редагувати' }),
    panelButton: 'Відкрити картку',
    isCardOpen: () => cardOpenFor('Каса USD'),
  });
});

describe('Каса → Каси — бокова панель і картка', () => {
  it('картка в адресі: `?open=<id>` відкриває вікно редагування цієї каси', async () => {
    urlStore.reset(`tab=registers&open=${USD_ID}`);
    render(<CashRegistersTab canManage />);
    await waitFor(() => expect(cardOpenFor('Каса USD')).toBe(true));
  });

  // guards: BR-CASH-035
  it('на касі є гроші: «Позначити на видалення» в панелі вимкнена з поясненням', async () => {
    render(<CashRegistersTab canManage />);
    fireEvent.click(tableRow('Каса USD'));
    await waitFor(() => expect(panelShows('Каса USD')).toBe(true));

    const panel = panelOf('Каса USD');
    expect(within(panel).getByRole('button', { name: 'Позначити на видалення' })).toBeDisabled();
    expect(within(panel).getByText(/На касі є гроші/)).toBeInTheDocument();
  });

  // guards: BR-CASH-035
  it('порожня каса: «Позначити на видалення» з панелі — підтвердження й DELETE', async () => {
    render(<CashRegistersTab canManage />);
    fireEvent.click(tableRow('Порожня каса'));
    await waitFor(() => expect(panelShows('Порожня каса')).toBe(true));

    const button = within(panelOf('Порожня каса')).getByRole('button', {
      name: 'Позначити на видалення',
    });
    expect(button).toBeEnabled();
    fireEvent.click(button);
    fireEvent.click(await screen.findByRole('button', { name: 'Так' }));

    await waitFor(() => expect(deleteMutateAsync).toHaveBeenCalledWith(EMPTY_ID));
  });

  it('бухгалтер (без керування касами): панель без дій; з вимкненою панеллю рядок не клікабельний', async () => {
    const { unmount } = render(<CashRegistersTab />);
    fireEvent.click(tableRow('Каса USD'));
    await waitFor(() => expect(panelShows('Каса USD')).toBe(true));
    expect(within(panelOf('Каса USD')).queryByText('Дії')).not.toBeInTheDocument();
    unmount();

    localStorage.setItem('sto_detail_panel_cash-registers', 'false');
    render(<CashRegistersTab />);
    await screen.findByRole('button', { name: 'Показати бокову панель' });
    expect(tableRow('Каса USD')).not.toHaveAttribute('tabindex');
    fireEvent.click(tableRow('Каса USD'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});
