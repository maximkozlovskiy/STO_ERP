// Каса → Статті руху коштів: стандарт списку з боковою панеллю (TECH-DEBT №25, рішення власника
// 2026-12-07). Дерево лишається деревом — рядки таблиці з відступом і згортанням.
//
// Що стереже:
//   - клік / Enter по рядку статті — панель; з вимкненою панеллю — картка (вікно редагування);
//     олівець і «Відкрити картку» в панелі — картка; картка в адресі (`?open=<id>`);
//   - стаття, позначена на видалення: панель і картка лише на перегляд (смуга, поля вимкнені, без
//     «Зберегти»), дія панелі — «Відновити» (TECH-DEBT №28);
//   - дерево: згорнутий вузол ховає підстатті; пошук показує знахідку разом із предком;
//   - панель показує батьківську статтю за назвою.
//
// Mutation-verify (2026-12-07):
//   - `readOnly = !creating && !!editing?.deletedAt` → `false` → «картка лише на перегляд» падає;
//   - `if (q || !collapsed.has(node.id))` → без `q ||` → «пошук показує предка» падає (дочірній
//     рядок згорнутого вузла не видно);
//   - прибрати `node.deletedAt` гілку в `actionsFor` → «видалена: Відновити» падає.

import { screen, fireEvent, waitFor, within } from '@testing-library/react';
import { vi, it, expect, describe, beforeEach } from 'vitest';
import { itFollowsRowClickStandard, panelShows, tableRow } from '@/__tests__/row-click-standard';
import { renderWithQueryClient } from '@/__tests__/query-utils';

vi.mock('next/navigation', async () =>
  (await import('@/__tests__/url-store')).navigationMock('/cash'),
);
import { urlStore } from '@/__tests__/url-store';

const apiFetchMock = vi.fn();
vi.mock('@/lib/api-client', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import ExpenseCategoriesTab from '../ExpenseCategoriesTab';

const RENT = '00000000-0000-4000-8000-0000000000b1';
const UTILITIES = '00000000-0000-4000-8000-0000000000b2';
const POWER = '00000000-0000-4000-8000-0000000000b3';
const OLD = '00000000-0000-4000-8000-0000000000b4';

type Node = {
  id: string;
  orgId: string;
  parentId: string | null;
  name: string;
  type: 'EXPENSE' | 'INCOME';
  sortOrder: number;
  isActive: boolean;
  defaultReason: string | null;
  children: Node[];
  deletedAt: string | null;
  createdAt: string;
  updatedAt: string;
};
const node = (id: string, name: string, over: Partial<Node> = {}): Node => ({
  id,
  orgId: 'o1',
  parentId: null,
  name,
  type: 'EXPENSE',
  sortOrder: 0,
  isActive: true,
  defaultReason: null,
  children: [],
  deletedAt: null,
  createdAt: '2026-10-01T09:00:00.000Z',
  updatedAt: '2026-10-01T09:00:00.000Z',
  ...over,
});

let tree: Node[] = [];
const baseTree = () => [
  node(RENT, 'Оренда'),
  node(UTILITIES, 'Комунальні', {
    children: [node(POWER, 'Електроенергія', { parentId: UTILITIES })],
  }),
];

const cardOpenFor = (name: string) =>
  screen.queryAllByRole('dialog').some(d =>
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
  urlStore.reset('tab=expenses');
  tree = baseTree();
  apiFetchMock.mockReset();
  apiFetchMock.mockImplementation((path: string) =>
    path.startsWith('/expense-categories')
      ? Promise.resolve({ items: tree, total: tree.length })
      : Promise.reject(new Error(`неочікуваний запит ${path}`)),
  );
});

describe('Каса → Статті — стандарт кліку по рядку', () => {
  itFollowsRowClickStandard({
    renderPage: () => renderWithQueryClient(<ExpenseCategoriesTab canManage />),
    panelKey: 'cash-expense-categories',
    rowText: 'Оренда',
    panelTitle: 'Оренда',
    pencil: row => within(row).getByTitle('Редагувати'),
    panelButton: 'Відкрити картку',
    isCardOpen: () => cardOpenFor('Оренда'),
  });
});

describe('Каса → Статті — дерево, панель і картка', () => {
  it('панель підстатті: батьківська стаття за назвою', async () => {
    renderWithQueryClient(<ExpenseCategoriesTab canManage />);
    await screen.findByText('Електроенергія');
    fireEvent.click(tableRow('Електроенергія'));
    await waitFor(() => expect(panelShows('Електроенергія')).toBe(true));
    expect(within(panelOf('Електроенергія')).getByText('Комунальні')).toBeInTheDocument();
  });

  it('згорнутий вузол ховає підстатті; пошук показує знахідку разом із предком', async () => {
    renderWithQueryClient(<ExpenseCategoriesTab canManage />);
    await screen.findByText('Електроенергія');

    fireEvent.click(within(tableRow('Комунальні')).getByRole('button', { name: /Згорнути/ }));
    expect(screen.queryByText('Електроенергія')).not.toBeInTheDocument();

    fireEvent.change(screen.getByRole('textbox', { name: 'Пошук статті' }), {
      target: { value: 'електро' },
    });
    expect(await screen.findByText('Електроенергія')).toBeInTheDocument();
    expect(screen.getByText('Комунальні')).toBeInTheDocument();
    expect(screen.queryByText('Оренда')).not.toBeInTheDocument();
  });

  it('картка в адресі: `?open=<id>` відкриває вікно редагування статті', async () => {
    urlStore.reset(`tab=expenses&open=${RENT}`);
    renderWithQueryClient(<ExpenseCategoriesTab canManage />);
    await waitFor(() => expect(cardOpenFor('Оренда')).toBe(true));
    expect(screen.getByRole('button', { name: 'Зберегти' })).toBeInTheDocument();
  });

  // guards: TECH-DEBT №28
  it('видалена стаття: панель лише на перегляд з «Відновити»; картка без збереження', async () => {
    tree = [...baseTree(), node(OLD, 'Стара стаття', { deletedAt: '2026-11-01T09:00:00.000Z' })];
    localStorage.setItem('sto_detail_panel_cash-expense-categories', 'true');
    renderWithQueryClient(<ExpenseCategoriesTab canManage />);
    await screen.findByText('Стара стаття');

    fireEvent.click(tableRow('Стара стаття'));
    await waitFor(() => expect(panelShows('Стара стаття')).toBe(true));
    const panel = panelOf('Стара стаття');
    expect(within(panel).getByTestId('expense-deleted-banner')).toBeInTheDocument();
    expect(within(panel).getByRole('button', { name: 'Відновити' })).toBeInTheDocument();
    expect(
      within(panel).queryByRole('button', { name: 'Позначити на видалення' }),
    ).not.toBeInTheDocument();
    expect(within(panel).queryByRole('button', { name: 'Вимкнути' })).not.toBeInTheDocument();

    fireEvent.click(within(panel).getByRole('button', { name: 'Відкрити картку' }));
    await waitFor(() => expect(cardOpenFor('Стара стаття')).toBe(true));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByTestId('expense-deleted-banner')).toBeInTheDocument();
    expect(within(dialog).getByRole('textbox')).toBeDisabled();
    expect(within(dialog).queryByRole('button', { name: 'Зберегти' })).not.toBeInTheDocument();
  });

  it('«Відновити» з панелі шле POST …/restore', async () => {
    tree = [node(OLD, 'Стара стаття', { deletedAt: '2026-11-01T09:00:00.000Z' })];
    apiFetchMock.mockImplementation((path: string, init?: { method?: string }) => {
      if (init?.method === 'POST') return Promise.resolve({ id: OLD });
      return Promise.resolve({ items: tree, total: tree.length });
    });
    renderWithQueryClient(<ExpenseCategoriesTab canManage />);
    await screen.findByText('Стара стаття');
    fireEvent.click(tableRow('Стара стаття'));
    await waitFor(() => expect(panelShows('Стара стаття')).toBe(true));

    fireEvent.click(within(panelOf('Стара стаття')).getByRole('button', { name: 'Відновити' }));

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(`/expense-categories/${OLD}/restore`, {
        method: 'POST',
      }),
    );
  });

  it('роль без керування статтями: панель без дій, з вимкненою панеллю рядок не клікабельний', async () => {
    localStorage.setItem('sto_detail_panel_cash-expense-categories', 'false');
    renderWithQueryClient(<ExpenseCategoriesTab />);
    await screen.findByText('Оренда');
    await screen.findByRole('button', { name: 'Показати бокову панель' });
    expect(tableRow('Оренда')).not.toHaveAttribute('tabindex');

    fireEvent.click(screen.getByRole('button', { name: 'Показати бокову панель' }));
    fireEvent.click(tableRow('Оренда'));
    await waitFor(() => expect(panelShows('Оренда')).toBe(true));
    expect(within(panelOf('Оренда')).queryByText('Дії')).not.toBeInTheDocument();
  });
});
