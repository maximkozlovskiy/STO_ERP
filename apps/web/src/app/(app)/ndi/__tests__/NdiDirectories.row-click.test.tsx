// НДІ → «Оплата», «Ставки ПДВ», «Валюти», «Курси валют» — стандарт списку з боковою панеллю
// (TECH-DEBT №25, рішення власника 2026-12-07: виняток для довідників скасовано). До цього кожна
// вкладка була стосом карток-div без панелі, а ставки ПДВ правились просто в рядку. Тепер: клік і
// Enter по рядку → панель (вимкнена — картка), меню «⋯» рядка = дії панелі («Редагувати» → картка в
// адресі `?open=<id>`, «Увімкнути / Вимкнути», «Видалити»), системний запис не видаляється.
//
// Мутації: прибрати `open:` у `activate` (NdiDirectoryList) → падає «панель вимкнена: клік
// відкриває картку»; `canDelete` способу без `!pm.isSystem` → падає «системний спосіб без
// «Видалити»»; `rateLocked ? { name } : …` у TaxRateModal → `{ name, rate }` → падає кейс BR-INV-027.

import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { vi, it, expect, describe, beforeEach } from 'vitest';
import { urlStore } from '@/__tests__/url-store';
import { itFollowsRowClickStandard, tableRow, panelShows } from '@/__tests__/row-click-standard';
import { rowMenuItem, rowMenuItemNames } from '@/__tests__/row-menu';

vi.mock('next/navigation', async () =>
  (await import('@/__tests__/url-store')).navigationMock('/ndi'),
);

const apiFetchMock = vi.fn();
vi.mock('@/lib/api-client', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
  apiBlobFetch: vi.fn(),
}));
vi.mock('@/lib/ref-cache', () => ({ getCached: () => null, setCache: vi.fn() }));
vi.mock('@/hooks/api/useCash', () => ({ useCashRegisters: () => ({ data: [] }) }));
vi.mock('@/hooks/api/useBankStatements', () => ({ useBankAccountOptions: () => ({ data: [] }) }));
vi.mock('@/components/ui/template-picker-modal', () => ({ TemplatePickerModal: () => null }));

import PaymentsTab from '../PaymentsTab';
import TaxRatesTab from '../TaxRatesTab';
import CurrenciesTab from '../CurrenciesTab';
import ExchangeRatesTab from '../ExchangeRatesTab';

const STAMP = {
  orgId: 'org-1',
  createdAt: '2026-11-01T08:00:00.000Z',
  updatedAt: '2026-11-02T08:00:00.000Z',
};

const PM_CARD = {
  ...STAMP,
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
  code: 'card',
  name: 'Картка',
  isActive: true,
  isSystem: false,
  sortOrder: 2,
  requiresFiscal: true,
  isCash: false,
  defaultSourceType: null,
  defaultCashRegisterId: null,
  defaultBankAccountId: null,
  defaultDestinationName: null,
  defaultDestinationCurrencyCode: null,
};
const PM_CASH = {
  ...PM_CARD,
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
  code: 'cash',
  name: 'Готівка',
  isSystem: true,
  isCash: true,
};
const TAX_20 = {
  id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
  name: 'ПДВ 20%',
  rate: 20,
  isDefault: true,
  isActive: true,
  inUse: false,
};
const TAX_USED = {
  ...TAX_20,
  id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2',
  name: 'ПДВ 7%',
  rate: 7,
  isDefault: false,
  inUse: true,
};
const USD = {
  ...STAMP,
  id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
  name: 'Долар США',
  code: 'USD',
  symbol: '$',
  fullName: null,
  internationalName: 'US Dollar',
  isSystem: false,
  nbuFetchEnabled: true,
  nbuMarkupPercent: 1.5,
};
const UAH = {
  ...USD,
  id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2',
  name: 'Гривня',
  code: 'UAH',
  symbol: '₴',
  internationalName: null,
  isSystem: true,
  nbuFetchEnabled: false,
  nbuMarkupPercent: null,
};
const RATE_USD = {
  ...STAMP,
  id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
  currencyId: USD.id,
  currencyCode: 'USD',
  currencyName: 'Долар США',
  date: '2026-12-01',
  rate: 41.25,
  coefficient: 1,
};

const isWrite = (init?: { method?: string }) => !!init?.method && init.method !== 'GET';

beforeEach(() => {
  urlStore.reset();
  localStorage.clear();
  apiFetchMock.mockReset();
  apiFetchMock.mockImplementation(
    (path: string, init?: { method?: string; body?: string }): Promise<unknown> => {
      if (isWrite(init)) {
        if (init?.method === 'DELETE') return Promise.resolve(undefined);
        const id = path.split('/').pop();
        const current = [PM_CARD, PM_CASH, TAX_20, TAX_USED, USD, UAH, RATE_USD].find(
          r => r.id === id,
        );
        return Promise.resolve({ ...current, ...(JSON.parse(init?.body ?? '{}') as object) });
      }
      if (path === '/payment-methods') return Promise.resolve([PM_CARD, PM_CASH]);
      if (path === '/settings/tax-rates') return Promise.resolve([TAX_20, TAX_USED]);
      if (path === '/currencies') return Promise.resolve({ items: [USD, UAH] });
      if (path === '/exchange-rates') return Promise.resolve({ items: [RATE_USD] });
      if (path === '/settings/organisation') return Promise.resolve({ nbuFetchHour: 12 });
      return Promise.resolve([]);
    },
  );
});

function renderTab(tab: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}>{tab}</QueryClientProvider>);
}

/** Відкрита картка — діалог із цим заголовком. */
const cardOpen = (title: string) =>
  screen.queryAllByRole('dialog').some(d => (d.textContent ?? '').includes(title));

/** «Олівець» рядка — пункт «Редагувати» меню «⋯». */
const pencil = (row: HTMLElement) => rowMenuItem(row, 'Редагувати')!;

/** Корінь бокової панелі — блок-картка довкола її заголовка. */
const panelRoot = (title: string) =>
  screen
    .getAllByRole('heading', { level: 2 })
    .find(h => h.textContent === title)!
    .closest<HTMLElement>('.rounded-xl')!;

const TABS = [
  {
    name: 'Оплата',
    tab: () => <PaymentsTab />,
    panelKey: 'ndi-payment-methods',
    row: PM_CARD,
    rowText: 'Картка',
    panelTitle: 'Картка',
    editTitle: 'Редагувати метод оплати',
    url: `/payment-methods/${PM_CARD.id}`,
  },
  {
    name: 'Ставки ПДВ',
    tab: () => <TaxRatesTab />,
    panelKey: 'ndi-tax-rates',
    row: TAX_20,
    rowText: 'ПДВ 20%',
    panelTitle: 'ПДВ 20%',
    editTitle: 'Редагувати ставку ПДВ',
    url: `/settings/tax-rates/${TAX_20.id}`,
  },
  {
    name: 'Валюти',
    tab: () => <CurrenciesTab />,
    panelKey: 'ndi-currencies',
    row: USD,
    rowText: 'Долар США',
    panelTitle: 'Долар США',
    editTitle: 'Редагувати валюту',
    url: `/currencies/${USD.id}`,
  },
  {
    name: 'Курси валют',
    tab: () => <ExchangeRatesTab />,
    panelKey: 'ndi-exchange-rates',
    row: RATE_USD,
    rowText: 'Долар США',
    panelTitle: 'USD на 01.12.2026',
    editTitle: 'Редагувати курс',
    url: `/exchange-rates/${RATE_USD.id}`,
  },
];

describe.each(TABS)('НДІ → $name — стандарт списку з боковою панеллю', cfg => {
  itFollowsRowClickStandard({
    renderPage: () => renderTab(cfg.tab()),
    panelKey: cfg.panelKey,
    rowText: cfg.rowText,
    panelTitle: cfg.panelTitle,
    pencil,
    panelButton: 'Редагувати',
    isCardOpen: () => cardOpen(cfg.editTitle),
  });

  it('клік по рядку (панель вимкнена) пише картку в адресу, вкладка лишається', async () => {
    urlStore.reset('tab=x');
    localStorage.setItem(`sto_detail_panel_${cfg.panelKey}`, 'false');
    renderTab(cfg.tab());
    await screen.findByText(cfg.rowText);
    await screen.findByRole('button', { name: 'Показати бокову панель' });

    fireEvent.click(tableRow(cfg.rowText));

    await waitFor(() => expect(cardOpen(cfg.editTitle)).toBe(true));
    const params = new URLSearchParams(urlStore.search);
    expect(params.get('open')).toBe(cfg.row.id);
    expect(params.get('tab')).toBe('x');
  });

  it('посилання `?open=<id>` одразу відкриває картку рядка', async () => {
    urlStore.reset(`tab=x&open=${cfg.row.id}`);
    renderTab(cfg.tab());

    await waitFor(() => expect(cardOpen(cfg.editTitle)).toBe(true));
  });

  it('«Видалити» в панелі: підтвердження → DELETE, рядок зникає, панель закривається', async () => {
    renderTab(cfg.tab());
    await screen.findByText(cfg.rowText);
    await screen.findByRole('button', { name: 'Сховати бокову панель' });
    fireEvent.click(tableRow(cfg.rowText));
    await waitFor(() => expect(panelShows(cfg.panelTitle)).toBe(true));

    fireEvent.click(within(panelRoot(cfg.panelTitle)).getByText('Видалити'));
    fireEvent.click(await screen.findByRole('button', { name: 'Так' }));

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        cfg.url,
        expect.objectContaining({ method: 'DELETE' }),
      ),
    );
    await waitFor(() => expect(panelShows(cfg.panelTitle)).toBe(false));
    expect(screen.queryByText(cfg.rowText)).not.toBeInTheDocument();
  });

  it('меню «⋯» рядка і секція «Дії» панелі — ті самі дії', async () => {
    renderTab(cfg.tab());
    await screen.findByText(cfg.rowText);
    await screen.findByRole('button', { name: 'Сховати бокову панель' });
    const menu = rowMenuItemNames(tableRow(cfg.rowText));
    fireEvent.click(tableRow(cfg.rowText));
    await waitFor(() => expect(panelShows(cfg.panelTitle)).toBe(true));

    const panel = panelRoot(cfg.panelTitle);
    for (const name of menu)
      expect(within(panel).getByRole('button', { name })).toBeInTheDocument();
    expect(menu[0]).toBe('Редагувати');
    expect(menu.at(-1)).toBe('Видалити');
  });
});

describe('НДІ → Оплата: увімкнення й системний спосіб', () => {
  it('«Вимкнути» з меню «⋯» шле PATCH isActive=false; рядок показує вимкнений перемикач', async () => {
    renderTab(<PaymentsTab />);
    await screen.findByText('Картка');

    fireEvent.click(rowMenuItem(tableRow('Картка'), 'Вимкнути')!);

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(`/payment-methods/${PM_CARD.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ isActive: false }),
      }),
    );
    await waitFor(() =>
      expect(screen.getByRole('switch', { name: 'Активний: Картка' })).toHaveAttribute(
        'aria-checked',
        'false',
      ),
    );
    // Клік по перемикачу не вибирає рядок.
    expect(panelShows('Картка')).toBe(false);
  });

  it('системний спосіб: «Видалити» немає ні в меню, ні в панелі', async () => {
    renderTab(<PaymentsTab />);
    await screen.findByText('Готівка');
    await screen.findByRole('button', { name: 'Сховати бокову панель' });

    expect(rowMenuItemNames(tableRow('Готівка'))).toEqual(['Редагувати', 'Вимкнути']);
    fireEvent.click(tableRow('Готівка'));
    await waitFor(() => expect(panelShows('Готівка')).toBe(true));
    const panel = panelRoot('Готівка');
    expect(within(panel).queryByText('Видалити')).not.toBeInTheDocument();
    expect(within(panel).getByText('Системний')).toBeInTheDocument();
    expect(within(panel).getByText('Активний')).toBeInTheDocument();
  });
});

describe('НДІ → Ставки ПДВ: картка замість правки в рядку', () => {
  // guards: BR-INV-027
  it('застосована ставка: поле числа вимкнене з поясненням, PATCH несе лише назву', async () => {
    urlStore.reset(`tab=taxrates&open=${TAX_USED.id}`);
    renderTab(<TaxRatesTab />);
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(within(dialog).getByDisplayValue('ПДВ 7%')).toBeInTheDocument());

    expect(within(dialog).getByRole('spinbutton', { name: /Ставка, %/ })).toBeDisabled();
    expect(within(dialog).getByText(/Ставку вже застосовано в документах/)).toBeInTheDocument();
    fireEvent.change(within(dialog).getByDisplayValue('ПДВ 7%'), {
      target: { value: 'ПДВ 7% (стара)' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }));

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(`/settings/tax-rates/${TAX_USED.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ name: 'ПДВ 7% (стара)' }),
      }),
    );
    await waitFor(() => expect(new URLSearchParams(urlStore.search).get('open')).toBeNull());
    expect(await screen.findByText('ПДВ 7% (стара)')).toBeInTheDocument();
  });

  it('«Додати ставку» відкриває картку створення; POST несе назву й число', async () => {
    renderTab(<TaxRatesTab />);
    await screen.findByText('ПДВ 20%');

    fireEvent.click(screen.getByRole('button', { name: 'Додати ставку' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Нова ставка')).toBeInTheDocument();
    fireEvent.change(within(dialog).getByRole('textbox', { name: /Назва/ }), {
      target: { value: 'ПДВ 14%' },
    });
    fireEvent.change(within(dialog).getByRole('spinbutton', { name: /Ставка, %/ }), {
      target: { value: '14' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }));

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith('/settings/tax-rates', {
        method: 'POST',
        body: JSON.stringify({ name: 'ПДВ 14%', rate: 14 }),
      }),
    );
    expect(urlStore.search).toBe('');
  });
});

describe('НДІ → Валюти й Курси: системна валюта, пошук', () => {
  it('системна валюта: «Видалити» немає, панель пояснює обмеження', async () => {
    renderTab(<CurrenciesTab />);
    await screen.findByText('Гривня');
    await screen.findByRole('button', { name: 'Сховати бокову панель' });

    expect(rowMenuItemNames(tableRow('Гривня'))).toEqual(['Редагувати']);
    fireEvent.click(tableRow('Гривня'));
    await waitFor(() => expect(panelShows('Гривня')).toBe(true));
    expect(
      within(panelRoot('Гривня')).getByText(/Системну валюту не можна перейменовувати/),
    ).toBeInTheDocument();
  });

  it('пошук за кодом відбирає валюти; порожній результат — «Скинути фільтри» повертає список', async () => {
    renderTab(<CurrenciesTab />);
    await screen.findByText('Гривня');

    fireEvent.change(screen.getByRole('textbox', { name: 'Пошук...' }), {
      target: { value: 'usd' },
    });
    await waitFor(() => expect(screen.queryByText('Гривня')).not.toBeInTheDocument());
    expect(tableRow('Долар США')).toBeInTheDocument();

    fireEvent.change(screen.getByRole('textbox', { name: 'Пошук...' }), {
      target: { value: 'zzz' },
    });
    fireEvent.click(await screen.findByTestId('empty-reset-filters'));
    expect(await screen.findByText('Гривня')).toBeInTheDocument();
  });

  it('панель курсу: «1 USD = 41.25 UAH», назва валюти — підзаголовок', async () => {
    renderTab(<ExchangeRatesTab />);
    await screen.findByText('Долар США');
    await screen.findByRole('button', { name: 'Сховати бокову панель' });

    fireEvent.click(tableRow('Долар США'));

    await waitFor(() => expect(panelShows('USD на 01.12.2026')).toBe(true));
    expect(
      within(panelRoot('USD на 01.12.2026')).getByText('1 USD = 41.25 UAH'),
    ).toBeInTheDocument();
  });
});
