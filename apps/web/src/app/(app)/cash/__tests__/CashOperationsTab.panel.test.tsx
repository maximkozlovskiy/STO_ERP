// Каса → Операції: стандарт списку з боковою панеллю (TECH-DEBT №25, рішення власника 2026-12-07).
//
// Що стереже:
//   - клік / Enter по рядку показує й ховає панель операції (`activateRow`); окремої картки
//     операції немає, тож з вимкненою панеллю рядок не клікабельний;
//   - перехід `?register=&op=&date=` (BR-PAY-036) і посилання `?open=<id>` показують операцію в
//     панелі, а не лише підсвічують рядок;
//   - дії панелі = дії рядка: «Сторнувати» відкриває картку сторно саме цієї операції; чек у черзі
//     ПРРО — дія вимкнена з поясненням (BR-PAY-029); сторнована операція — без сторно, з переходом
//     до рядка сторно; приймальня — без дій;
//   - після сторно панель показує свіжий рядок (вибір за id, а не копія рядка).
//
// Mutation-verify (2026-12-07):
//   - прибрати `if (detailPanel.enabled) setPanelOpId(target)` у переході → «перехід показує
//     операцію в панелі» падає;
//   - `panelActionsFor` без `reverseActionFor(op)` → «Сторнувати з панелі» падає;
//   - `panelOp` як знімок рядка замість `opsById.get(panelOpId)` → «після сторно» падає.

import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { vi, it, expect, describe, beforeEach } from 'vitest';
import { ROW_MENU_LABEL } from '@/__tests__/row-menu';
import { itFollowsRowClickStandard, panelShows, tableRow } from '@/__tests__/row-click-standard';
import type { CashOperation } from '@/hooks/api/useCash';

vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/format', () => ({
  fmtMoney: (v: number) => String(v),
  fmtDateTime: (v: string) => `дата ${v.slice(0, 10)}`,
  kyivToday: () => '2026-10-14',
}));
vi.mock('@/components/ui/date-picker-input', () => ({ DatePickerInput: () => null }));
vi.mock('@/lib/linked-nav', () => ({
  useLinkedNav: () => ({ canOpen: () => true, toWorkOrder: vi.fn(), toPurchaseOrder: vi.fn() }),
}));

let operations: CashOperation[] = [];
vi.mock('@/hooks/api/useCash', () => ({
  useCashRegisters: () => ({
    data: [
      {
        id: 'reg-1',
        name: 'Каса №1',
        branchId: 'br-1',
        currencyCode: 'UAH',
        currencySymbol: '₴',
        isFiscal: false,
        initialBalance: 0,
        balance: 0,
      },
    ],
    isLoading: false,
  }),
  useCashOperations: () => ({ data: operations, isLoading: false }),
  useCreateCashOperation: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useRetryCashFiscal: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useReverseCashOperation: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useBaseCurrency: () => ({ data: { code: 'UAH', symbol: '₴' } }),
}));
vi.mock('@/hooks/api/useExpenseCategories', () => ({
  useExpenseCategories: () => ({ data: [] }),
  flattenActiveByType: () => [],
}));
vi.mock('@/hooks/api/useCashShift', () => ({
  useCurrentShift: () => ({ data: null, isLoading: false }),
  useOpenShift: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useCloseShift: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));

import CashOperationsTab from '../CashOperationsTab';

const op = (over: Partial<CashOperation>): CashOperation => ({
  id: 'op',
  cashRegisterId: 'reg-1',
  direction: 'IN',
  amount: 100,
  reason: 'MANUAL_IN',
  createdAt: '2026-10-14T09:00:00.000Z',
  ...over,
});

const PLAIN = op({
  id: 'plain',
  amount: 250,
  counterpartyName: 'Коваль Олег',
  createdAt: '2026-10-14T09:00:00.000Z',
});
const OTHER = op({
  id: 'other',
  direction: 'OUT',
  reason: 'EXPENSE',
  amount: 40,
  counterpartyName: 'Петренко Іван',
  createdAt: '2026-10-13T09:00:00.000Z',
});
const PLAIN_TITLE = 'Внесення · дата 2026-10-14';
const OTHER_TITLE = 'Видача · дата 2026-10-13';

/** Корінь бокової панелі, що показує заголовок `title`. */
const panelOf = (title: string) =>
  screen
    .getAllByRole('heading', { level: 2 })
    .find(h => h.textContent === title)!
    .closest<HTMLElement>('.rounded-xl')!;

describe('Каса → Операції — стандарт кліку по рядку', () => {
  beforeEach(() => {
    localStorage.clear();
    operations = [PLAIN, OTHER];
  });

  itFollowsRowClickStandard({
    renderPage: () => render(<CashOperationsTab canOperate />),
    panelKey: 'cash-operations',
    rowText: 'Коваль Олег',
    panelTitle: PLAIN_TITLE,
    // Олівця в історії каси немає — елемент рядка тут меню «⋯» (сторно).
    pencil: row => within(row).getByRole('button', { name: ROW_MENU_LABEL }),
    panelButton: null,
    isCardOpen: null,
  });
});

describe('Каса → Операції — бокова панель', () => {
  beforeEach(() => {
    localStorage.clear();
    operations = [PLAIN, OTHER];
  });

  // guards: BR-PAY-036
  it('перехід з реєстру оплат (`?register=&op=&date=`) показує операцію в панелі', async () => {
    render(
      <CashOperationsTab
        canOperate
        jump={{ registerId: 'reg-1', operationId: 'other', day: '2026-10-13' }}
      />,
    );
    await waitFor(() => expect(panelShows(OTHER_TITLE)).toBe(true));
    expect(tableRow('Петренко Іван')).toHaveClass('bg-warning-subtle');
  });

  it('посилання `?open=<id>` показує операцію з поточної історії в панелі', async () => {
    render(<CashOperationsTab canOperate openId="plain" />);
    await waitFor(() => expect(panelShows(PLAIN_TITLE)).toBe(true));
  });

  it('панель вимкнена: перехід лише підсвічує рядок, панелі немає', async () => {
    localStorage.setItem('sto_detail_panel_cash-operations', 'false');
    render(<CashOperationsTab canOperate openId="plain" />);
    await screen.findByRole('button', { name: 'Показати бокову панель' });
    await waitFor(() => expect(tableRow('Коваль Олег')).toHaveClass('bg-warning-subtle'));
    expect(panelShows(PLAIN_TITLE)).toBe(false);
  });

  // guards: BR-CASH-023
  it('«Сторнувати» з панелі відкриває картку сторно саме цієї операції', async () => {
    render(<CashOperationsTab canOperate />);
    fireEvent.click(tableRow('Коваль Олег'));
    await waitFor(() => expect(panelShows(PLAIN_TITLE)).toBe(true));

    fireEvent.click(within(panelOf(PLAIN_TITLE)).getByRole('button', { name: 'Сторнувати' }));

    const dialog = await screen.findByRole('dialog', { name: 'Сторно касової операції' });
    expect(within(dialog).getAllByText(/250/).length).toBeGreaterThan(0);
    expect(within(dialog).getByText('Коваль Олег')).toBeInTheDocument();
  });

  // guards: BR-PAY-029
  it('чек у черзі ПРРО: «Сторнувати» в панелі вимкнена з поясненням', async () => {
    operations = [{ ...PLAIN, fiscalStatus: 'QUEUED', documentId: 'pay-1' }, OTHER];
    render(<CashOperationsTab canOperate />);
    fireEvent.click(tableRow('Коваль Олег'));
    await waitFor(() => expect(panelShows(PLAIN_TITLE)).toBe(true));

    const panel = panelOf(PLAIN_TITLE);
    expect(within(panel).getByRole('button', { name: 'Сторнувати' })).toBeDisabled();
    expect(within(panel).getByText(/Чек ще відправляється в ПРРО/)).toBeInTheDocument();
  });

  // guards: BR-CASH-023
  it('сторнована операція: у панелі позначка сторно й перехід до рядка сторно, без «Сторнувати»', async () => {
    const reversal = op({
      id: 'rev',
      direction: 'OUT',
      amount: 250,
      counterpartyName: 'Коваль Олег (сторно)',
      reversalOfId: 'plain',
      createdAt: '2026-10-14T12:00:00.000Z',
    });
    operations = [
      { ...PLAIN, reversedBy: { id: 'rev', createdAt: reversal.createdAt, reason: 'помилка' } },
      reversal,
    ];
    render(<CashOperationsTab canOperate />);
    fireEvent.click(tableRow('Коваль Олег'));
    await waitFor(() => expect(panelShows(PLAIN_TITLE)).toBe(true));

    const panel = panelOf(PLAIN_TITLE);
    expect(within(panel).getByText('помилка, дата 2026-10-14')).toBeInTheDocument();
    expect(within(panel).queryByRole('button', { name: 'Сторнувати' })).not.toBeInTheDocument();

    fireEvent.click(within(panel).getByRole('button', { name: 'Показати рядок сторно' }));
    await waitFor(() => expect(panelShows('Видача · дата 2026-10-14')).toBe(true));
    expect(
      within(panelOf('Видача · дата 2026-10-14')).getByText(/операція від дата 2026-10-14/),
    ).toBeInTheDocument();
  });

  it('після сторно панель показує свіжий рядок: «Сторнувати» зникає', async () => {
    const { rerender } = render(<CashOperationsTab canOperate />);
    fireEvent.click(tableRow('Коваль Олег'));
    await waitFor(() => expect(panelShows(PLAIN_TITLE)).toBe(true));
    expect(
      within(panelOf(PLAIN_TITLE)).getByRole('button', { name: 'Сторнувати' }),
    ).toBeInTheDocument();

    // Перечитана історія (після сторно кеш каси скидає useReverseCashOperation).
    operations = [
      { ...PLAIN, reversedBy: { id: 'rev', createdAt: '2026-10-14T12:00:00.000Z', reason: 'x' } },
      OTHER,
    ];
    rerender(<CashOperationsTab canOperate />);

    await waitFor(() =>
      expect(
        within(panelOf(PLAIN_TITLE)).queryByRole('button', { name: 'Сторнувати' }),
      ).not.toBeInTheDocument(),
    );
  });

  it('приймальня: панель операції без дій', async () => {
    render(<CashOperationsTab receptionist />);
    fireEvent.click(tableRow('Коваль Олег'));
    await waitFor(() => expect(panelShows(PLAIN_TITLE)).toBe(true));
    expect(within(panelOf(PLAIN_TITLE)).queryByText('Дії')).not.toBeInTheDocument();
    expect(
      within(panelOf(PLAIN_TITLE)).queryAllByRole('button', { name: 'Сторнувати' }),
    ).toHaveLength(0);
  });
});
