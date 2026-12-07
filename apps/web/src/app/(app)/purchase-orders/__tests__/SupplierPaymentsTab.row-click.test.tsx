// «Оплати постачальникам» — стандарт списку з боковою панеллю (TECH-DEBT №25, `docs/PATTERNS.md`):
// окремої картки оплати немає, тож панель увімкнена — клік показує/ховає панель, вимкнена — рядок не
// клікабельний; дії меню «⋯» рядка й панелі — ті самі. Посилання `?openPayment=<id>` (журнал
// автоматизації, дзвіночок, стара адреса `/supplier-payments/<id>`, TECH-DEBT №79) — перелік,
// відібраний до цієї оплати, вона в панелі.
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { vi, describe, beforeEach, it, expect } from 'vitest';
import { makeTestQueryClient } from '@/__tests__/query-utils';
import { urlStore } from '@/__tests__/url-store';
import { itFollowsRowClickStandard, panelShows, tableRow } from '@/__tests__/row-click-standard';
import { rowMenuItemNames, rowMenuTrigger } from '@/__tests__/row-menu';

vi.mock('next/navigation', async () =>
  (await import('@/__tests__/url-store')).navigationMock('/purchase-orders'),
);
vi.mock('@/lib/auth', () => ({ useAuth: () => ({ employee: { id: 'e1', role: 'ACCOUNTANT' } }) }));
vi.mock('@/hooks/useUiFeatures', () => ({
  useUiFeatures: () => ({
    toastEnabled: false,
    savedFiltersEnabled: true,
    bulkActionsEnabled: true,
  }),
}));
vi.mock('@/components/ui/date-picker-input', () => ({ DatePickerInput: () => null }));
type Init = { method?: string; headers?: Record<string, string>; body?: string } | undefined;
const apiFetchMock = vi.fn();
vi.mock('@/lib/api-client', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
  apiPost: (path: string, body?: unknown, headers?: Record<string, string>) =>
    apiFetchMock(path, {
      method: 'POST',
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(headers ? { headers } : {}),
    }),
}));

import { SupplierPaymentsTab } from '../SupplierPaymentsTab';

const BANK = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  number: 'ОПП-2026-000043',
  status: 'CONFIRMED',
  supplierId: 'ssssssss-ssss-4sss-8sss-ssssssssssss',
  supplierName: 'АвтоДеталь ТОВ',
  sourceType: 'BANK_ACCOUNT',
  sourceName: 'ПриватБанк USD',
  purchaseOrderId: 'pppppppp-pppp-4ppp-8ppp-pppppppppppp',
  purchaseOrderNumber: 'ЗАМ-2026-000007',
  amount: 300,
  currencyCode: 'USD',
  totalAmountBase: 12345.6,
  rateUsed: 41.152,
  method: 'bank_transfer',
  documentDate: '2026-10-20',
  createdAt: '2026-10-20T10:00:00.000Z',
};
const DRAFT = {
  ...BANK,
  id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  number: 'ОПП-2026-000042',
  status: 'DRAFT',
  sourceType: 'CASH_REGISTER',
  sourceName: 'Грн каса',
  currencyCode: null,
  totalAmountBase: null,
  rateUsed: null,
};
const BANK_TITLE = `Оплата ${BANK.number}`;

function respond(items: unknown[], linked: unknown = BANK) {
  apiFetchMock.mockImplementation((path: string, init: Init) => {
    if (path.startsWith('/supplier-payments?'))
      return Promise.resolve({ items, total: items.length, page: 1, limit: 20 });
    if (path === `/supplier-payments/${BANK.id}`)
      return linked instanceof Error ? Promise.reject(linked) : Promise.resolve(linked);
    if (path === '/payment-methods')
      return Promise.resolve([{ code: 'bank_transfer', name: 'Безготівковий переказ' }]);
    if (init?.method === 'POST') return Promise.resolve({ id: 'x' });
    return Promise.resolve({});
  });
}

const calls = () => (apiFetchMock.mock.calls as Array<[string, Init]>).map(c => c[0]);

function renderTab(onOpenOrder = vi.fn()) {
  const qc = makeTestQueryClient();
  const utils = render(
    <QueryClientProvider client={qc}>
      <SupplierPaymentsTab onOpenOrder={onOpenOrder} />
    </QueryClientProvider>,
  );
  return { ...utils, qc, onOpenOrder };
}

/** Корінь бокової панелі — блок-картка довкола її заголовка. */
const panel = (title: string) =>
  screen
    .getAllByRole('heading', { level: 2 })
    .find(h => h.textContent === title)!
    .closest<HTMLElement>('.rounded-xl')!;

/** Секція «Дії» панелі (заголовок секції — `<p>`). */
const actionsSection = (title: string) =>
  within(panel(title)).getByText('Дії', { selector: 'p' }).parentElement!;

describe('Оплати постачальникам — стандарт кліку по рядку', () => {
  beforeEach(() => {
    urlStore.reset();
    localStorage.clear();
    apiFetchMock.mockReset();
    respond([BANK, DRAFT]);
  });

  itFollowsRowClickStandard({
    renderPage: () => void renderTab(),
    panelKey: 'supplier-payments',
    rowText: BANK.number,
    panelTitle: BANK_TITLE,
    // Олівця немає (картки немає) — елемент рядка для «Enter на елементі»: меню «⋯».
    pencil: row => rowMenuTrigger(row)!,
    panelButton: null,
    isCardOpen: null,
  });

  // guards: TECH-DEBT №25
  it('панель — поля зі схеми: статус, сума у валюті оплати, гривневий еквівалент, джерело «Банк: …», спосіб, замовлення', async () => {
    renderTab();
    await screen.findByText(BANK.number);
    fireEvent.click(tableRow(BANK.number));
    await waitFor(() => expect(panelShows(BANK_TITLE)).toBe(true));
    const p = panel(BANK_TITLE);
    expect(within(p).getByText('Проведено')).toBeInTheDocument();
    expect(within(p).getByText(/^300,00\sUSD$/)).toBeInTheDocument();
    expect(within(p).getByText(/^12\s345,60\s₴$/)).toBeInTheDocument();
    expect(within(p).getByText('Банк: ПриватБанк USD')).toBeInTheDocument();
    expect(await within(p).findByText('Безготівковий переказ')).toBeInTheDocument();
    expect(
      within(p).getByRole('button', { name: 'Відкрити замовлення ЗАМ-2026-000007' }),
    ).toBeInTheDocument();
    // Джерело в рядку — той самий підпис.
    expect(within(tableRow(BANK.number)).getByText('Банк: ПриватБанк USD')).toBeInTheDocument();
  });

  it('гривнева оплата — без «Сума в гривні» й «Курс» у панелі', async () => {
    renderTab();
    await screen.findByText(DRAFT.number);
    fireEvent.click(tableRow(DRAFT.number));
    const title = `Оплата ${DRAFT.number}`;
    await waitFor(() => expect(panelShows(title)).toBe(true));
    expect(within(panel(title)).queryByText('Сума в гривні')).toBeNull();
    expect(within(panel(title)).queryByText('Курс')).toBeNull();
  });

  // guards: TECH-DEBT №25 — дії рядка = дії панелі
  it('дії панелі — ті самі, що в меню рядка (банківська проведена й чернетка)', async () => {
    renderTab();
    await screen.findByText(BANK.number);
    for (const [num, title] of [
      [BANK.number, BANK_TITLE],
      [DRAFT.number, `Оплата ${DRAFT.number}`],
    ] as const) {
      const menu = rowMenuItemNames(tableRow(num));
      fireEvent.click(tableRow(num));
      await waitFor(() => expect(panelShows(title)).toBe(true));
      const section = actionsSection(title);
      const buttons = within(section)
        .getAllByRole('button')
        .map(b => b.textContent);
      expect(buttons).toEqual(menu);
    }
  });

  // guards: BR-SUPPAY-017
  it('«Сторнувати оплату» з панелі відкриває вікно причини; сторно скидає кеш переліку, замовлень і балансів', async () => {
    const { qc } = renderTab();
    const spy = vi.spyOn(qc, 'invalidateQueries');
    await screen.findByText(BANK.number);
    fireEvent.click(tableRow(BANK.number));
    await waitFor(() => expect(panelShows(BANK_TITLE)).toBe(true));
    fireEvent.click(within(panel(BANK_TITLE)).getByRole('button', { name: 'Сторнувати оплату' }));

    const dialog = await screen.findByRole('dialog', { name: 'Сторно оплати постачальнику' });
    fireEvent.change(within(dialog).getByLabelText(/^Причина сторно/), {
      target: { value: 'помилкова оплата' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Сторнувати' }));
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Так, сторнувати' }));

    await waitFor(() => expect(calls()).toContain(`/supplier-payments/${BANK.id}/reverse`));
    await waitFor(() => {
      const keys = spy.mock.calls.map(([f]) => (f?.queryKey as unknown[] | undefined)?.[0]);
      expect(keys).toEqual(
        expect.arrayContaining(['supplier-payments', 'purchase-orders', 'counterparties']),
      );
    });
  });

  // guards: BR-SUPPAY-014
  it('«Провести» з панелі чернетки — підтвердження → POST confirm', async () => {
    renderTab();
    await screen.findByText(DRAFT.number);
    fireEvent.click(tableRow(DRAFT.number));
    const title = `Оплата ${DRAFT.number}`;
    await waitFor(() => expect(panelShows(title)).toBe(true));
    fireEvent.click(within(panel(title)).getByRole('button', { name: 'Провести' }));
    const dialog = await screen.findByRole('dialog', { name: `Провести оплату ${DRAFT.number}?` });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Провести' }));
    await waitFor(() => expect(calls()).toContain(`/supplier-payments/${DRAFT.id}/confirm`));
  });

  // guards: TECH-DEBT №25
  it('«Відкрити замовлення» з панелі й з меню рядка відкриває картку замовлення', async () => {
    const { onOpenOrder } = renderTab();
    await screen.findByText(BANK.number);
    fireEvent.click(tableRow(BANK.number));
    await waitFor(() => expect(panelShows(BANK_TITLE)).toBe(true));
    const section = actionsSection(BANK_TITLE);
    fireEvent.click(within(section).getByRole('button', { name: 'Відкрити замовлення' }));
    expect(onOpenOrder).toHaveBeenCalledWith(BANK.purchaseOrderId);
  });
});

describe('Оплати постачальникам — посилання ?openPayment=<id> (TECH-DEBT №79)', () => {
  beforeEach(() => {
    urlStore.reset();
    localStorage.clear();
    apiFetchMock.mockReset();
  });

  // guards: TECH-DEBT №79
  it('перелік відібраний до оплати за посиланням (GET /supplier-payments/:id), вона в панелі; «Показати всі» знімає відбір', async () => {
    urlStore.reset(`tab=payments&openPayment=${BANK.id}`);
    respond([DRAFT]);
    renderTab();

    await waitFor(() => expect(panelShows(BANK_TITLE)).toBe(true));
    expect(calls()).toContain(`/supplier-payments/${BANK.id}`);
    expect(screen.getByText('Показано одну оплату за посиланням.')).toBeInTheDocument();
    // Фільтр статусу «Чернетки» за посиланням не діє: проведена оплата видна.
    expect(screen.queryByRole('group', { name: 'Статус' })).toBeNull();
    expect(screen.queryByText(DRAFT.number)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Показати всі оплати' }));
    expect(await screen.findByText(DRAFT.number)).toBeInTheDocument();
    expect(urlStore.search).toBe('tab=payments');
    expect(screen.getByRole('group', { name: 'Статус' })).toBeInTheDocument();
  });

  // guards: TECH-DEBT №79
  it('оплати за посиланням немає (404) — повідомлення, а не порожній список чи помилка', async () => {
    urlStore.reset(`openPayment=${BANK.id}`);
    respond([], Object.assign(new Error('Не знайдено'), { status: 404 }));
    renderTab();
    expect(
      (await screen.findAllByText('Оплату за посиланням не знайдено.')).length,
    ).toBeGreaterThan(0);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  // guards: TECH-DEBT №79
  it('за посиланням з вимкненою панеллю — тогл у банері: увімкнув — оплата в панелі', async () => {
    localStorage.setItem('sto_detail_panel_supplier-payments', 'false');
    urlStore.reset(`openPayment=${BANK.id}`);
    respond([]);
    renderTab();
    const toggle = await screen.findByRole('button', { name: 'Показати бокову панель' });
    await screen.findByText(BANK.number);
    expect(panelShows(BANK_TITLE)).toBe(false);
    fireEvent.click(toggle);
    await waitFor(() => expect(panelShows(BANK_TITLE)).toBe(true));
  });

  // `open` на сторінці «Купівля» — картка замовлення: оплата за `?open=` не відбирається.
  it('?open=<id> (картка замовлення) перелік оплат не відбирає', async () => {
    urlStore.reset(`open=${BANK.id}`);
    respond([DRAFT]);
    renderTab();
    expect(await screen.findByText(DRAFT.number)).toBeInTheDocument();
    expect(calls()).not.toContain(`/supplier-payments/${BANK.id}`);
  });
});
