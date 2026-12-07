// Каталог → Одиниці виміру й Бренди — стандарт списку з боковою панеллю (TECH-DEBT №25, рішення
// власника 2026-12-07: виняток для довідників скасовано). Клік і Enter по рядку → панель (вимкнена —
// картка), олівець і «Відкрити картку» → картка в адресі (`?open=<id>`), рядок, позначений на
// видалення, — панель і картка лише на перегляд (TECH-DEBT №28); системна одиниця — теж лише
// перегляд. До цього клік по рядку одиниці вмикав редагування просто в рядку, а рядок бренду кліку
// не мав зовсім.
//
// Мутації: прибрати `open:` з activateRow у вкладці → падає «панель вимкнена: клік відкриває
// картку»; прибрати `fieldset disabled={readOnly}` у картці → падає «картка лише на перегляд»;
// `isEditable` без `!u.isSystem` → падають кейси системної одиниці.

import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { vi, it, expect, describe, beforeEach } from 'vitest';
import { urlStore } from '@/__tests__/url-store';
import {
  itFollowsRowClickStandard,
  tableRow,
  panelShows,
} from '../../../../__tests__/row-click-standard';

// Картка — в адресі (`?open=<id>`): адреса мусить реагувати на push / replace / back.
vi.mock('next/navigation', async () =>
  (await import('@/__tests__/url-store')).navigationMock('/catalog'),
);

const apiFetchMock = vi.fn();
vi.mock('@/lib/api-client', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
  apiBlobFetch: vi.fn(),
}));
vi.mock('@/lib/ref-cache', () => ({ getCached: () => null, setCache: vi.fn() }));
vi.mock('@/components/ui/xlsx-import-button', () => ({ XlsxImportButton: () => null }));

import UnitsTab from '../UnitsTab';
import BrandsTab from '../BrandsTab';

const DELETED_AT = '2026-12-01T09:00:00.000Z';
const STAMP = { orgId: 'org-1', createdAt: '2026-11-01T08:00:00.000Z', updatedAt: DELETED_AT };

const UNIT_OWN = {
  ...STAMP,
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
  name: 'Упаковка',
  shortName: 'Пак',
  isSystem: false,
  coefficient: 10,
  width: 0.3,
  height: null,
  depth: null,
  volume: null,
  weight: null,
  deletedAt: null as string | null,
};
const UNIT_SYS = {
  ...UNIT_OWN,
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
  name: 'Штука',
  shortName: 'шт',
  isSystem: true,
  coefficient: 1,
  width: null,
};
const BRAND_A = {
  ...STAMP,
  id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
  name: 'Bosch',
  synonyms: ['Бош', 'BOSH'],
  deletedAt: null as string | null,
};
const BRAND_B = {
  ...BRAND_A,
  id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2',
  name: 'Mann',
  synonyms: [],
};

let units = [UNIT_OWN, UNIT_SYS];
let brands = [BRAND_A, BRAND_B];

function renderTab(tab: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}>{tab}</QueryClientProvider>);
}

/** Відкрита картка: діалог із цим заголовком і назвою рядка в полі. */
const cardOpen = (title: string, name: string) =>
  screen.queryAllByRole('dialog').some(
    d =>
      (d.textContent ?? '').includes(title) &&
      within(d)
        .queryAllByRole('textbox')
        .some(i => (i as HTMLInputElement).value === name),
  );

const pencil = (row: HTMLElement) =>
  within(row).queryByRole('button', { name: 'Редагувати' }) ??
  within(row).getByRole('button', { name: 'Відкрити картку' });

/** Корінь бокової панелі — блок-картка довкола її заголовка. */
const panelRoot = (title: string) =>
  screen
    .getAllByRole('heading', { level: 2 })
    .find(h => h.textContent === title)!
    .closest<HTMLElement>('.rounded-xl')!;

const isWrite = (init?: { method?: string }) => !!init?.method && init.method !== 'GET';

beforeEach(() => {
  urlStore.reset();
  localStorage.clear();
  units = [UNIT_OWN, UNIT_SYS];
  brands = [BRAND_A, BRAND_B];
  apiFetchMock.mockReset();
  apiFetchMock.mockImplementation((path: string, init?: { method?: string }) => {
    if (isWrite(init)) return Promise.resolve({});
    if (path.startsWith('/units')) return Promise.resolve(units);
    if (path.startsWith('/brands')) return Promise.resolve({ items: brands, total: brands.length });
    return Promise.resolve([]);
  });
});

const TABS = [
  {
    name: 'Одиниці виміру',
    tab: () => <UnitsTab />,
    panelKey: 'catalog-units',
    row: UNIT_OWN,
    editTitle: 'Редагувати одиницю виміру',
    viewTitle: 'Одиниця виміру — перегляд',
    deleteLabel: 'Позначити на видалення',
    banner: 'unit-read-only-banner',
    setDeleted: () => (units = [{ ...UNIT_OWN, deletedAt: DELETED_AT }, UNIT_SYS]),
  },
  {
    name: 'Бренди',
    tab: () => <BrandsTab />,
    panelKey: 'catalog-brands',
    row: BRAND_A,
    editTitle: 'Редагувати бренд',
    viewTitle: 'Бренд — перегляд',
    deleteLabel: 'Помітити на видалення',
    banner: 'brand-deleted-banner',
    setDeleted: () => (brands = [{ ...BRAND_A, deletedAt: DELETED_AT }, BRAND_B]),
  },
];

describe.each(TABS)('Каталог → $name — стандарт списку з боковою панеллю', cfg => {
  itFollowsRowClickStandard({
    renderPage: () => renderTab(cfg.tab()),
    panelKey: cfg.panelKey,
    rowText: cfg.row.name,
    panelTitle: cfg.row.name,
    pencil,
    panelButton: 'Відкрити картку',
    isCardOpen: () => cardOpen(cfg.editTitle, cfg.row.name),
  });

  it('клік по рядку пише картку в адресу (`?open=<id>`), а посилання з `open` відкриває картку', async () => {
    localStorage.setItem(`sto_detail_panel_${cfg.panelKey}`, 'false');
    renderTab(cfg.tab());
    await screen.findByText(cfg.row.name);
    await screen.findByRole('button', { name: 'Показати бокову панель' });

    fireEvent.click(tableRow(cfg.row.name));

    await waitFor(() => expect(cardOpen(cfg.editTitle, cfg.row.name)).toBe(true));
    expect(new URLSearchParams(urlStore.search).get('open')).toBe(cfg.row.id);
  });

  it('посилання `?open=<id>` одразу відкриває картку рядка', async () => {
    urlStore.reset(`tab=x&open=${cfg.row.id}`);
    renderTab(cfg.tab());

    await waitFor(() => expect(cardOpen(cfg.editTitle, cfg.row.name)).toBe(true));
  });

  it('видалений рядок, панель увімкнена: панель лише на перегляд — «Відновити» замість видалення', async () => {
    cfg.setDeleted();
    renderTab(cfg.tab());
    await screen.findByText(cfg.row.name);
    await screen.findByRole('button', { name: 'Сховати бокову панель' });
    // Кошика в рядку немає — рядок уже позначено; є «Відновити».
    const row = tableRow(cfg.row.name);
    expect(within(row).queryByRole('button', { name: cfg.deleteLabel })).not.toBeInTheDocument();
    expect(within(row).getByRole('button', { name: 'Відновити' })).toBeInTheDocument();

    fireEvent.click(row);

    await waitFor(() => expect(panelShows(cfg.row.name)).toBe(true));
    const panel = panelRoot(cfg.row.name);
    expect(within(panel).getByTestId(cfg.banner)).toBeInTheDocument();
    expect(within(panel).queryByText(cfg.deleteLabel)).not.toBeInTheDocument();
    expect(within(panel).getByText('Відкрити картку')).toBeInTheDocument();

    fireEvent.click(within(panel).getByText('Відновити'));
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        `/${cfg.panelKey.replace('catalog-', '')}/${cfg.row.id}/restore`,
        { method: 'POST' },
      ),
    );
  });

  it('видалений рядок, панель вимкнена: картка лише на перегляд — поля вимкнені, без «Зберегти»', async () => {
    cfg.setDeleted();
    localStorage.setItem(`sto_detail_panel_${cfg.panelKey}`, 'false');
    renderTab(cfg.tab());
    await screen.findByText(cfg.row.name);
    await screen.findByRole('button', { name: 'Показати бокову панель' });

    fireEvent.click(tableRow(cfg.row.name));

    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText(cfg.viewTitle);
    expect(within(dialog).getByTestId(cfg.banner)).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Зберегти' })).not.toBeInTheDocument();
    const nameInput = within(dialog)
      .getAllByRole('textbox')
      .find(i => (i as HTMLInputElement).value === cfg.row.name)!;
    expect(nameInput).toBeDisabled();
  });

  it('«Помітити / Позначити на видалення» в панелі: підтвердження → DELETE і перечитаний список', async () => {
    renderTab(cfg.tab());
    await screen.findByText(cfg.row.name);
    await screen.findByRole('button', { name: 'Сховати бокову панель' });
    fireEvent.click(tableRow(cfg.row.name));
    await waitFor(() => expect(panelShows(cfg.row.name)).toBe(true));
    const listCalls = () => apiFetchMock.mock.calls.filter(c => !isWrite(c[1])).length;
    const before = listCalls();

    fireEvent.click(within(panelRoot(cfg.row.name)).getByText(cfg.deleteLabel));
    fireEvent.click(await screen.findByRole('button', { name: 'Так' }));

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        expect.stringMatching(new RegExp(`/${cfg.row.id}$`)),
        expect.objectContaining({ method: 'DELETE' }),
      ),
    );
    await waitFor(() => expect(listCalls()).toBeGreaterThan(before));
  });

  it('картка: «Зберегти» шле PATCH рядка, закриває картку й перечитує список', async () => {
    urlStore.reset(`open=${cfg.row.id}`);
    renderTab(cfg.tab());
    await waitFor(() => expect(cardOpen(cfg.editTitle, cfg.row.name)).toBe(true));
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByDisplayValue(cfg.row.name), {
      target: { value: `${cfg.row.name} 2` },
    });
    const listCalls = () => apiFetchMock.mock.calls.filter(c => !isWrite(c[1])).length;
    const before = listCalls();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }));

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        expect.stringMatching(new RegExp(`/${cfg.row.id}$`)),
        expect.objectContaining({ method: 'PATCH' }),
      ),
    );
    await waitFor(() => expect(new URLSearchParams(urlStore.search).get('open')).toBeNull());
    expect(listCalls()).toBeGreaterThan(before);
  });
});

describe('Каталог → Одиниці виміру — системна одиниця лише на перегляд', () => {
  it('панель: смуга «Системна одиниця», без видалення й відновлення; кошика в рядку немає', async () => {
    renderTab(<UnitsTab />);
    await screen.findByText('Штука');
    await screen.findByRole('button', { name: 'Сховати бокову панель' });
    const row = tableRow('Штука');
    expect(row).toHaveAttribute('tabindex', '0');
    expect(
      within(row).queryByRole('button', { name: 'Позначити на видалення' }),
    ).not.toBeInTheDocument();
    expect(within(row).getByRole('button', { name: 'Відкрити картку' })).toBeInTheDocument();

    fireEvent.keyDown(row, { key: 'Enter' });

    await waitFor(() => expect(panelShows('Штука')).toBe(true));
    const panel = panelRoot('Штука');
    expect(within(panel).getByText('Системна одиниця — лише перегляд')).toBeInTheDocument();
    expect(within(panel).getByText('Системна')).toBeInTheDocument();
    expect(within(panel).queryByText('Позначити на видалення')).not.toBeInTheDocument();
    expect(within(panel).queryByText('Відновити')).not.toBeInTheDocument();
  });

  it('картка системної одиниці — лише перегляд: поля вимкнені, без «Зберегти»', async () => {
    urlStore.reset(`open=${UNIT_SYS.id}`);
    renderTab(<UnitsTab />);

    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('Одиниця виміру — перегляд');
    expect(within(dialog).getByText('Системна одиниця — лише перегляд')).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Зберегти' })).not.toBeInTheDocument();
    expect(within(dialog).getByDisplayValue('Штука')).toBeDisabled();
  });

  it('панель власної одиниці показує габарити зі схеми (ширину), порожні — ні', async () => {
    renderTab(<UnitsTab />);
    await screen.findByText('Упаковка');
    await screen.findByRole('button', { name: 'Сховати бокову панель' });

    fireEvent.click(tableRow('Упаковка'));

    await waitFor(() => expect(panelShows('Упаковка')).toBe(true));
    const panel = panelRoot('Упаковка');
    expect(within(panel).getByText('Ширина, м')).toBeInTheDocument();
    expect(within(panel).getByText('0.3')).toBeInTheDocument();
    expect(within(panel).getByText('Власна')).toBeInTheDocument();
  });
});

describe('Каталог → пошук у довіднику', () => {
  it('бренд знаходиться за синонімом; порожній результат — «Скинути фільтри» повертає список', async () => {
    renderTab(<BrandsTab />);
    await screen.findByText('Mann');

    fireEvent.change(screen.getByRole('textbox', { name: 'Пошук...' }), {
      target: { value: 'бош' },
    });
    await waitFor(() => expect(screen.queryByText('Mann')).not.toBeInTheDocument());
    expect(tableRow('Bosch')).toBeInTheDocument();

    fireEvent.change(screen.getByRole('textbox', { name: 'Пошук...' }), {
      target: { value: 'zzz' },
    });
    fireEvent.click(await screen.findByTestId('empty-reset-filters'));
    expect(await screen.findByText('Mann')).toBeInTheDocument();
  });
});
