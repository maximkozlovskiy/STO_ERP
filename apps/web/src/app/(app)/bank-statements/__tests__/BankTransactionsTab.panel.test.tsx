// «Банківські платежі» — стандарт списку з боковою панеллю (TECH-DEBT №25, рішення власника
// 2026-12-07): клік і Enter по рядку → панель рядка виписки (повторний клік ховає); окремої картки
// рядка немає — з вимкненою панеллю рядок не клікабельний; `?open=<id>` показує рядок у панелі; поля
// панелі — зі схеми `BANK_TRANSACTION_PANEL_SCHEMA`; дії панелі — ті самі, що в меню «⋯» рядка, і
// відкривають ті самі наявні модалки (логіку модалок тест не чіпає — вони стуби-маркери).
//
// Мутації (перевірено тимчасовою правкою компонента):
//   - `onClick={detailPanel.enabled ? … : undefined}` → завжди обробник → падає «панель вимкнена:
//     картки у списку немає»;
//   - прибрати `actions={actionsFor(tx)}` з PanelActionsSection → падають кейси «дії панелі»;
//   - прибрати ефект `appliedOpenRef` → падає «?open= показує рядок».

import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { vi, it, expect, describe, beforeEach } from 'vitest';
import { urlStore } from '@/__tests__/url-store';
import { rowMenuItemNames } from '@/__tests__/row-menu';
import {
  itFollowsRowClickStandard,
  tableRow,
  panelShows,
} from '../../../../__tests__/row-click-standard';

vi.mock('next/navigation', async () =>
  (await import('@/__tests__/url-store')).navigationMock('/bank-statements'),
);
vi.mock('@/lib/format', () => ({
  fmtMoney: (v: number) => String(v),
  fmtDate: (v: string) => `d:${v}`,
  fmtDateTime: (v: string) => `dt:${v}`,
  fmtBankCurrencySuffix: (c: string | null | undefined) => (!c || c === 'UAH' ? '₴' : c),
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
// Посилання на контрагента / оплату — текстом (роль без доступу): навігація не мета тесту.
vi.mock('@/lib/linked-nav', () => ({ useLinkedNav: () => ({ canOpen: () => false }) }));

interface StubProps {
  open: boolean;
  transaction?: { id: string } | null;
  allowedTypes?: readonly string[];
  payment?: { id: string } | null;
}
vi.mock('@/components/ui/MatchBankTransactionModal', () => ({
  MatchBankTransactionModal: (p: StubProps) =>
    p.open ? <div data-testid="match-in">{p.transaction?.id}</div> : null,
}));
vi.mock('@/components/ui/MatchOutgoingBankTransactionModal', () => ({
  MatchOutgoingBankTransactionModal: (p: StubProps) =>
    p.open ? (
      <div data-testid="match-out" data-allowed={(p.allowedTypes ?? []).join(',')}>
        {p.transaction?.id}
      </div>
    ) : null,
}));
vi.mock('@/components/ui/UnreconcileBankTransactionModal', () => ({
  UnreconcileBankTransactionModal: (p: StubProps) =>
    p.open ? <div data-testid="unreconcile">{p.transaction?.id}</div> : null,
}));
vi.mock('@/components/ui/PaymentReversalModal', () => ({
  PaymentReversalModal: (p: StubProps) =>
    p.open && p.payment ? <div data-testid="payment-reversal" data-id={p.payment.id} /> : null,
}));
vi.mock('@/components/ui/BankTransactionCreateModal', () => ({
  BankTransactionCreateModal: () => null,
}));
vi.mock('@/components/ui/BankStatementImportModal', () => ({
  BankStatementImportModal: () => null,
}));

const useBankTransactionsMock = vi.fn();
vi.mock('@/hooks/api/useBankStatements', () => ({
  useBankTransactions: (...a: unknown[]) => useBankTransactionsMock(...a),
  useIgnoreBankTransaction: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useDeleteBankTransaction: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));

import BankTransactionsTab from '../BankTransactionsTab';

const ID_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const ID_B = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';

const tx = (over: Record<string, unknown> = {}) => ({
  id: ID_A,
  orgId: 'o1',
  bankAccountId: 'ba1',
  direction: 'IN',
  amount: 1500,
  currencyId: 'c1',
  operationDate: '2026-10-20',
  payerName: 'Коваль Олег',
  purpose: 'Оплата за ремонт',
  externalId: 'ext1',
  source: 'MANUAL',
  status: 'UNMATCHED',
  matchedType: null,
  paymentId: null,
  settledPaymentsCount: 0,
  supplierPaymentFromRow: false,
  createdAt: '2026-10-20T08:00:00.000Z',
  bankAccountName: 'Основний',
  bankAccountCurrencyCode: 'UAH',
  ...over,
});

let rows: ReturnType<typeof tx>[] = [];
const show = (...items: ReturnType<typeof tx>[]) => {
  rows = items;
};

const PANEL_A = 'Платіж від d:2026-10-20';
const ROW_MENU = 'Дії рядка';

/** Корінь бокової панелі — блок-картка довкола її заголовка. */
const panelRoot = (title: string) =>
  screen
    .getAllByRole('heading', { level: 2 })
    .find(h => h.textContent === title)!
    .closest<HTMLElement>('.rounded-xl')!;

/** Назви кнопок секції «Дії» панелі. */
const panelActionNames = (title: string) => {
  const panel = panelRoot(title);
  const heading = within(panel).queryByText('Дії');
  if (!heading) return [];
  const section = heading.parentElement!;
  return within(section)
    .getAllByRole('button')
    .map(b => b.textContent ?? '');
};

const openPanel = async (rowText: string, title = PANEL_A) => {
  fireEvent.click(tableRow(rowText));
  await waitFor(() => expect(panelShows(title)).toBe(true));
};

beforeEach(() => {
  urlStore.reset();
  localStorage.clear();
  useBankTransactionsMock.mockReset();
  useBankTransactionsMock.mockImplementation(() => ({
    data: { items: rows, total: rows.length },
    isLoading: false,
  }));
  show(tx(), tx({ id: ID_B, payerName: 'ТОВ Постачальник', operationDate: '2026-10-21' }));
});

describe('BankTransactionsTab — стандарт кліку по рядку', () => {
  itFollowsRowClickStandard({
    renderPage: () => render(<BankTransactionsTab />),
    panelKey: 'bank-transactions',
    rowText: 'Коваль Олег',
    panelTitle: PANEL_A,
    pencil: row => within(row).getByRole('button', { name: ROW_MENU }),
    panelButton: null,
    isCardOpen: null,
  });

  it('клік по «⋯» і по «Рознести» в рядку рядок не вибирає', async () => {
    render(<BankTransactionsTab />);
    const row = tableRow('Коваль Олег');
    fireEvent.click(within(row).getByRole('button', { name: ROW_MENU }));
    fireEvent.click(within(row).getByRole('button', { name: 'Рознести' }));
    expect(screen.getByTestId('match-in')).toHaveTextContent(ID_A);
    expect(panelShows(PANEL_A)).toBe(false);
  });
});

describe('BankTransactionsTab — поля панелі', () => {
  it('нерознесений вхідний: сума зі знаком, рахунок, джерело, підказка BR-BANK-051', async () => {
    show(tx({ hasPaymentCandidate: true, payerIban: 'UA213223130000026007233566001' }));
    render(<BankTransactionsTab />);
    await openPanel('Коваль Олег');
    const panel = panelRoot(PANEL_A);
    expect(within(panel).getByText('Не рознесено')).toBeInTheDocument();
    expect(within(panel).getByText('+1500 ₴')).toHaveClass('tabular-nums', 'text-success');
    expect(within(panel).getByText('UA213223130000026007233566001')).toBeInTheDocument();
    expect(within(panel).getByText('Внесено вручну')).toBeInTheDocument();
    expect(within(panel).getByText('Схоже, оплату вже внесено')).toBeInTheDocument();
  });

  // guards: BR-BANK-050
  it('PAYMENT_LINK: вид, «Оплат: N · комісія X» у валюті рахунку і стаття комісії', async () => {
    show(
      tx({
        status: 'MATCHED',
        matchedType: 'PAYMENT_LINK',
        source: 'FILE_IMPORT',
        feeAmount: 100,
        settledPaymentsCount: 2,
        expenseCategoryName: 'Банківські комісії',
        bankAccountCurrencyCode: 'USD',
      }),
    );
    render(<BankTransactionsTab />);
    await openPanel('Коваль Олег');
    const panel = panelRoot(PANEL_A);
    expect(within(panel).getByText('Підтвердження оплат')).toBeInTheDocument();
    expect(within(panel).getByText('Оплат: 2 · комісія 100 USD')).toBeInTheDocument();
    expect(within(panel).getByText('Банківські комісії')).toBeInTheDocument();
  });

  it('вихідний рознесений на оплату постачальнику: мінус, контрагент і номер оплати', async () => {
    show(
      tx({
        direction: 'OUT',
        status: 'MATCHED',
        matchedType: 'SUPPLIER_PAYMENT',
        source: 'FILE_IMPORT',
        counterpartyName: 'ТОВ Запчастини',
        supplierPaymentNumber: 'SP-0007',
      }),
    );
    render(<BankTransactionsTab />);
    await openPanel('Коваль Олег');
    const panel = panelRoot(PANEL_A);
    expect(within(panel).getByText('−1500 ₴')).toHaveClass('text-destructive');
    expect(within(panel).getByText('ТОВ Запчастини')).toBeInTheDocument();
    expect(within(panel).getByText('Оплата № SP-0007')).toBeInTheDocument();
  });

  it('проігнорований: причина ігнорування, без секції «Дії»', async () => {
    show(tx({ status: 'IGNORED', ignoreReason: 'дубль' }));
    render(<BankTransactionsTab />);
    await openPanel('Коваль Олег');
    expect(within(panelRoot(PANEL_A)).getByText('дубль')).toBeInTheDocument();
    expect(panelActionNames(PANEL_A)).toEqual([]);
  });
});

describe('BankTransactionsTab — дії панелі = дії меню рядка', () => {
  it.each([
    ['нерознесений вхідний ручний', tx()],
    ['нерознесений вихідний з виписки', tx({ direction: 'OUT', source: 'FILE_IMPORT' })],
    [
      'рознесений на оплату',
      tx({ status: 'MATCHED', matchedType: 'SERVICE', paymentId: 'pay-1', source: 'FILE_IMPORT' }),
    ],
    [
      'рознесений через reconcile',
      tx({ direction: 'OUT', status: 'MATCHED', matchedType: 'EXPENSE', source: 'FILE_IMPORT' }),
    ],
  ])('%s', async (_n, row) => {
    show(row);
    render(<BankTransactionsTab />);
    const menu = rowMenuItemNames(tableRow('Коваль Олег'));
    expect(menu.length).toBeGreaterThan(0);
    await openPanel('Коваль Олег');
    expect(panelActionNames(PANEL_A)).toEqual(menu);
  });

  it('«Рознести» в панелі відкриває наявну модалку вхідного платежу', async () => {
    render(<BankTransactionsTab />);
    await openPanel('Коваль Олег');
    fireEvent.click(within(panelRoot(PANEL_A)).getByRole('button', { name: 'Рознести' }));
    expect(screen.getByTestId('match-in')).toHaveTextContent(ID_A);
  });

  it('«Переказ між рахунками» в панелі — модалка reconcile лише з видом TRANSFER', async () => {
    render(<BankTransactionsTab />);
    await openPanel('Коваль Олег');
    fireEvent.click(
      within(panelRoot(PANEL_A)).getByRole('button', { name: 'Переказ між рахунками' }),
    );
    expect(screen.getByTestId('match-out')).toHaveAttribute('data-allowed', 'TRANSFER');
  });

  it('«Видалити платіж» у панелі питає підтвердження', async () => {
    render(<BankTransactionsTab />);
    await openPanel('Коваль Олег');
    fireEvent.click(within(panelRoot(PANEL_A)).getByRole('button', { name: 'Видалити платіж' }));
    expect(screen.getByRole('dialog', { name: 'Видалити платіж?' })).toBeInTheDocument();
  });

  // guards: BR-PAY-024, BR-BANK-040
  it('«Сторнувати оплату» в панелі відкриває картку сторно оплати', async () => {
    show(tx({ status: 'MATCHED', matchedType: 'SERVICE', paymentId: 'pay-1' }));
    render(<BankTransactionsTab />);
    await openPanel('Коваль Олег');
    fireEvent.click(within(panelRoot(PANEL_A)).getByRole('button', { name: 'Сторнувати оплату' }));
    expect(screen.getByTestId('payment-reversal')).toHaveAttribute('data-id', 'pay-1');
  });

  // guards: BR-BANK-050, BR-BANK-039
  it('«Зняти рознесення» в панелі відкриває свою модалку', async () => {
    show(tx({ status: 'MATCHED', matchedType: 'PAYMENT_LINK', settledPaymentsCount: 1 }));
    render(<BankTransactionsTab />);
    await openPanel('Коваль Олег');
    fireEvent.click(within(panelRoot(PANEL_A)).getByRole('button', { name: 'Зняти рознесення' }));
    expect(screen.getByTestId('unreconcile')).toHaveTextContent(ID_A);
  });
});

describe('BankTransactionsTab — ?open=<id>', () => {
  it('рядок за посиланням одразу в панелі; клік по ньому ховає панель і прибирає open з адреси', async () => {
    urlStore.reset(`open=${ID_B}`);
    render(<BankTransactionsTab />);
    const title = 'Платіж від d:2026-10-21';
    await waitFor(() => expect(panelShows(title)).toBe(true));

    fireEvent.click(tableRow('ТОВ Постачальник'));
    await waitFor(() => expect(panelShows(title)).toBe(false));
    expect(urlStore.search).not.toContain('open=');
  });

  it('рядка за посиланням на сторінці немає — панель закрита', async () => {
    urlStore.reset('open=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb9');
    render(<BankTransactionsTab />);
    await screen.findByText('Коваль Олег');
    expect(panelShows(PANEL_A)).toBe(false);
    expect(panelShows('Платіж від d:2026-10-21')).toBe(false);
  });
});
