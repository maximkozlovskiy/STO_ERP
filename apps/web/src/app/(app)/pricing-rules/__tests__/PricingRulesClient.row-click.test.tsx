// Правила ціноутворення — повний стандарт списку з боковою панеллю (TECH-DEBT №25, рішення
// власника 2026-12-07; `docs/PATTERNS.md` «Стандарт списку з боковою панеллю»).
//
// «Картка» правила — форма редагування `RuleFormModal`: олівець, кнопка «Редагувати» в панелі і
// клік по рядку з вимкненою панеллю відкривають її (лише OWNER / ADMIN). Комірник бачить панель без
// дій, а з вимкненою панеллю рядок не клікабельний — форма дала б 403 на збереженні.
//
// Мутації (перевірено вручну 2026-12-07): `open: undefined` в activateRow → падає «панель вимкнена:
// клік відкриває картку»; прибрати `closeCard()` в ефекті `?open` → падає «параметр знято»;
// `clickable = true` для всіх → падає кейс комірника з вимкненою панеллю.

import { screen, fireEvent, waitFor, within } from '@testing-library/react';
import { vi, it, expect, describe, beforeEach } from 'vitest';
import { renderWithQueryClient } from '@/__tests__/query-utils';
import { urlStore } from '@/__tests__/url-store';
import { itFollowsRowClickStandard, panelShows, tableRow } from '@/__tests__/row-click-standard';
import type { PricingRule } from '../types';

vi.mock('next/navigation', async () =>
  (await import('@/__tests__/url-store')).navigationMock('/pricing-rules'),
);
const apiFetchMock = vi.fn();
vi.mock('@/lib/api-client', () => ({
  apiFetch: (...a: unknown[]) => apiFetchMock(...a),
  apiMultipartFetch: vi.fn(),
}));
vi.mock('@/lib/ref-cache', () => ({ getCached: () => null, setCache: vi.fn() }));
const toastError = vi.fn();
vi.mock('@/lib/toast', () => ({
  toast: { success: vi.fn(), error: (m: string) => toastError(m) },
}));
// Форма правила (окремий chunk) — маркер з id правила, з яким її відкрили (`new` — створення).
vi.mock('next/dynamic', () => ({
  default: () => (p: { open: boolean; ruleId?: string | null }) =>
    p.open ? <div data-testid="rule-form" data-rule={p.ruleId ?? 'new'} /> : null,
}));
let role = 'OWNER';
vi.mock('@/lib/auth', () => ({
  useAuth: () => ({ employee: { id: 'e1', role } }),
  useRequireAuth: () => undefined,
}));

import PricingRulesClient from '../PricingRulesClient';

const rule = (patch: Partial<PricingRule>): PricingRule => ({
  id: '00000000-0000-4000-8000-00000000000a',
  name: 'Правило',
  type: 'PERCENT',
  priority: 10,
  goodsCount: 0,
  hasGoodsList: false,
  goodsPreview: [],
  goodCategoryId: null,
  goodCategoryName: null,
  goodCategory: null,
  goodType: null,
  brandId: null,
  brandName: null,
  supplierId: null,
  supplierName: null,
  percentValue: 30,
  fixedAmount: null,
  fixedPrice: null,
  roundTo: null,
  isActive: true,
  createdAt: '2026-10-01T10:00:00.000Z',
  tiers: [],
  ...patch,
});

const RULE_A = rule({ name: 'Запчастини +30%' });
const RULE_B = rule({
  id: '00000000-0000-4000-8000-00000000000b',
  name: 'Мастила +15%',
  percentValue: 15,
  isActive: false,
  goodsCount: 2,
  hasGoodsList: true,
});
let rules: PricingRule[] = [RULE_A, RULE_B];

beforeEach(() => {
  role = 'OWNER';
  rules = [RULE_A, RULE_B];
  localStorage.clear();
  urlStore.reset();
  toastError.mockReset();
  apiFetchMock.mockReset();
  apiFetchMock.mockImplementation((path: string, init?: { method?: string }) => {
    if (path === '/pricing-rules') return Promise.resolve({ items: rules, total: rules.length });
    if (path === '/brands') return Promise.resolve({ items: [], total: 0 });
    if (init?.method === 'DELETE' && path.startsWith('/pricing-rules/')) {
      const id = path.split('/')[2];
      rules = rules.filter(r => r.id !== id);
      return Promise.resolve(undefined);
    }
    // user-preferences, ui-features — типові налаштування.
    return Promise.reject(new Error(`unexpected ${path}`));
  });
});

const renderPage = () => renderWithQueryClient(<PricingRulesClient />);
const formOpenFor = (id: string) =>
  screen.queryAllByTestId('rule-form').some(el => el.dataset.rule === id);
const pencil = (row: HTMLElement) => within(row).getByRole('button', { name: /^Редагувати:/ });
/** Корінь бокової панелі — картка довкола її заголовка. */
const panelOf = (title: string) =>
  screen
    .getAllByRole('heading', { level: 2 })
    .find(h => h.textContent === title)!
    .closest<HTMLElement>('.rounded-xl')!;

describe('Правила ціноутворення — стандарт кліку по рядку', () => {
  itFollowsRowClickStandard({
    renderPage,
    panelKey: 'pricing-rules',
    rowText: RULE_A.name,
    panelTitle: RULE_A.name,
    pencil,
    panelButton: 'Редагувати',
    isCardOpen: () => formOpenFor(RULE_A.id),
  });
});

describe('Правила ціноутворення — панель', () => {
  it('поля панелі зі схеми: статус, значення, область', async () => {
    renderPage();
    await screen.findByRole('button', { name: 'Сховати бокову панель' });
    fireEvent.click(tableRow(RULE_B.name));
    await waitFor(() => expect(panelShows(RULE_B.name)).toBe(true));

    const panel = within(panelOf(RULE_B.name));
    expect(panel.getByText('Вимкнено')).toBeInTheDocument();
    expect(panel.getByText('+15%')).toBeInTheDocument();
    expect(panel.getByText('Товари: 2')).toBeInTheDocument();
  });

  it('«Видалити» в панелі: підтвердження → DELETE → рядок і панель зникають', async () => {
    renderPage();
    await screen.findByRole('button', { name: 'Сховати бокову панель' });
    fireEvent.click(tableRow(RULE_A.name));
    await waitFor(() => expect(panelShows(RULE_A.name)).toBe(true));

    fireEvent.click(within(panelOf(RULE_A.name)).getByText('Видалити'));
    fireEvent.click(await screen.findByRole('button', { name: 'Так' }));

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(`/pricing-rules/${RULE_A.id}`, {
        method: 'DELETE',
      }),
    );
    // Кеш списку скинуто: перечитаний список без правила — рядок і панель зникли.
    await waitFor(() => expect(screen.queryByText(RULE_A.name)).not.toBeInTheDocument());
    expect(panelShows(RULE_A.name)).toBe(false);
  });

  it('комірник: панель без дій; з вимкненою панеллю рядок не клікабельний', async () => {
    role = 'STOREKEEPER';
    renderPage();
    await screen.findByRole('button', { name: 'Сховати бокову панель' });
    fireEvent.click(tableRow(RULE_A.name));
    await waitFor(() => expect(panelShows(RULE_A.name)).toBe(true));
    const panel = within(panelOf(RULE_A.name));
    expect(panel.queryByText('Редагувати')).not.toBeInTheDocument();
    expect(panel.queryByText('Видалити')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Сховати бокову панель' }));
    await waitFor(() => expect(panelShows(RULE_A.name)).toBe(false));
    const row = tableRow(RULE_A.name);
    expect(row).not.toHaveAttribute('tabindex');
    expect(row).not.toHaveClass('cursor-pointer');
    fireEvent.click(row);
    expect(formOpenFor(RULE_A.id)).toBe(false);
  });

  it('статус «Вимкнені» лишає тільки вимкнені правила', async () => {
    renderPage();
    await screen.findByText(RULE_A.name);
    fireEvent.click(screen.getByRole('button', { name: 'Вимкнені' }));
    await waitFor(() => expect(screen.queryByText(RULE_A.name)).not.toBeInTheDocument());
    expect(screen.getByText(RULE_B.name)).toBeInTheDocument();
  });
});

describe('Правила ціноутворення — посилання ?open=<id>', () => {
  it('панель увімкнена: правило в панелі, параметр знято з адреси', async () => {
    urlStore.reset(`open=${RULE_B.id}`);
    renderPage();
    await waitFor(() => expect(panelShows(RULE_B.name)).toBe(true));
    expect(urlStore.search).toBe('');
    expect(formOpenFor(RULE_B.id)).toBe(false);
  });

  it('панель вимкнена: керівнику відкривається форма правила', async () => {
    localStorage.setItem('sto_detail_panel_pricing-rules', 'false');
    urlStore.reset(`open=${RULE_B.id}`);
    renderPage();
    await waitFor(() => expect(formOpenFor(RULE_B.id)).toBe(true));
    expect(panelShows(RULE_B.name)).toBe(false);
    expect(urlStore.search).toBe('');
  });

  it('правила немає (видалене) — повідомлення, панель не відкривається', async () => {
    urlStore.reset('open=00000000-0000-4000-8000-0000000000ff');
    renderPage();
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith(
        'Правило за посиланням не знайдено — можливо, його видалено',
      ),
    );
    expect(urlStore.search).toBe('');
  });
});
