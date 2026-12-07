// Інфраструктура (філії / зони / пости / склади) — стандарт списку з боковою панеллю
// (TECH-DEBT №25, рішення власника 2026-12-07): клік і Enter по рядку → панель (вимкнена — картка),
// олівець і «Відкрити картку» → картка (`?open=<id>`), рядок, позначений на видалення, — панель і
// картка лише на перегляд (TECH-DEBT №28). Розкриття рядка поста з датами ТО переїхало в панель.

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
  (await import('@/__tests__/url-store')).navigationMock('/infrastructure'),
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
vi.mock('@/lib/ref-cache', () => ({ getCached: () => null, setCache: vi.fn() }));

import BranchesTab from '../BranchesTab';
import ZonesTab from '../ZonesTab';
import LiftsTab from '../LiftsTab';
import WarehousesTab from '../WarehousesTab';

const DELETED_AT = '2026-12-01T09:00:00.000Z';
const STAMP = { orgId: 'org-1', createdAt: '2026-11-01T08:00:00.000Z', updatedAt: DELETED_AT };

const BRANCH_A = {
  ...STAMP,
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
  name: 'Головна філія',
  address: 'вул. Гагаріна 12',
  timezone: 'Europe/Kyiv',
  deletedAt: null as string | null,
};
const BRANCH_B = {
  ...BRANCH_A,
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
  name: 'Друга філія',
  address: 'вул. Шевченка 1',
};
const ZONE_A = {
  ...STAMP,
  id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
  branchId: BRANCH_A.id,
  name: 'Механічна зона',
  type: 'MECHANICAL' as const,
  deletedAt: null as string | null,
};
const ZONE_B = { ...ZONE_A, id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2', name: 'Кузовна зона' };
const LIFT_A = {
  ...STAMP,
  id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
  zoneId: ZONE_A.id,
  branchId: BRANCH_A.id,
  name: 'Пост №1',
  type: 'TWO_POST' as const,
  status: 'ACTIVE' as const,
  maxWeightKg: 3500,
  serialNumber: 'SN-777',
  purchaseDate: null as string | null,
  warrantyUntil: null as string | null,
  maintenanceIntervalDays: 180,
  lastMaintenanceDate: '2026-06-01T00:00:00.000Z',
  nextMaintenanceDate: '2026-11-28T00:00:00.000Z',
  deletedAt: null as string | null,
};
const LIFT_B = { ...LIFT_A, id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2', name: 'Пост №2' };
const WH_A = {
  ...STAMP,
  id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
  branchId: BRANCH_A.id,
  name: 'Основний склад',
  type: 'MAIN' as const,
  isMain: true,
  deletedAt: null as string | null,
};
const WH_B = {
  ...WH_A,
  id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd2',
  name: 'Цеховий склад',
  isMain: false,
};

let branches = [BRANCH_A, BRANCH_B];
let zones = [ZONE_A, ZONE_B];
let lifts = [LIFT_A, LIFT_B];
let warehouses = [WH_A, WH_B];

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

beforeEach(() => {
  urlStore.reset();
  localStorage.clear();
  branches = [BRANCH_A, BRANCH_B];
  zones = [ZONE_A, ZONE_B];
  lifts = [LIFT_A, LIFT_B];
  warehouses = [WH_A, WH_B];
  apiFetchMock.mockReset();
  apiFetchMock.mockImplementation((path: string, init?: { method?: string }) => {
    if (init?.method && init.method !== 'GET') return Promise.resolve({ id: 'new-id' });
    if (path.startsWith('/branches')) return Promise.resolve(branches);
    if (path.startsWith('/zones')) return Promise.resolve(zones);
    if (path.startsWith('/lifts')) return Promise.resolve(lifts);
    if (path.startsWith('/warehouses')) return Promise.resolve(warehouses);
    return Promise.resolve([]);
  });
});

const TABS = [
  {
    name: 'Філії',
    tab: () => <BranchesTab />,
    panelKey: 'infrastructure-branches',
    row: BRANCH_A,
    editTitle: 'Редагувати філію',
    viewTitle: 'Філія — перегляд',
    setDeleted: () => (branches = [{ ...BRANCH_A, deletedAt: DELETED_AT }, BRANCH_B]),
  },
  {
    name: 'Зони',
    tab: () => <ZonesTab />,
    panelKey: 'infrastructure-zones',
    row: ZONE_A,
    editTitle: 'Редагувати зону',
    viewTitle: 'Зона — перегляд',
    setDeleted: () => (zones = [{ ...ZONE_A, deletedAt: DELETED_AT }, ZONE_B]),
  },
  {
    name: 'Пости',
    tab: () => <LiftsTab />,
    panelKey: 'infrastructure-lifts',
    row: LIFT_A,
    editTitle: 'Редагувати пост',
    viewTitle: 'Пост — перегляд',
    setDeleted: () => (lifts = [{ ...LIFT_A, deletedAt: DELETED_AT }, LIFT_B]),
  },
  {
    name: 'Склади',
    tab: () => <WarehousesTab />,
    panelKey: 'infrastructure-warehouses',
    row: WH_A,
    editTitle: 'Редагувати склад',
    viewTitle: 'Склад — перегляд',
    setDeleted: () => (warehouses = [{ ...WH_A, deletedAt: DELETED_AT }, WH_B]),
  },
];

describe.each(TABS)('Інфраструктура → $name — стандарт списку з боковою панеллю', cfg => {
  itFollowsRowClickStandard({
    renderPage: () => renderTab(cfg.tab()),
    panelKey: cfg.panelKey,
    rowText: cfg.row.name,
    panelTitle: cfg.row.name,
    pencil,
    panelButton: 'Відкрити картку',
    isCardOpen: () => cardOpen(cfg.editTitle, cfg.row.name),
  });

  it('клік по рядку пише картку в адресу (`?open=<id>`), а адреса з `open` відкриває картку', async () => {
    localStorage.setItem(`sto_detail_panel_${cfg.panelKey}`, 'false');
    renderTab(cfg.tab());
    await screen.findByText(cfg.row.name);
    await screen.findByRole('button', { name: 'Показати бокову панель' });

    fireEvent.click(tableRow(cfg.row.name));

    await waitFor(() => expect(cardOpen(cfg.editTitle, cfg.row.name)).toBe(true));
    expect(new URLSearchParams(urlStore.search).get('open')).toBe(cfg.row.id);
  });

  it('посилання `?open=<id>` одразу відкриває картку рядка', async () => {
    urlStore.reset(`open=${cfg.row.id}`);
    renderTab(cfg.tab());

    await waitFor(() => expect(cardOpen(cfg.editTitle, cfg.row.name)).toBe(true));
  });

  it('видалений рядок, панель увімкнена: панель лише на перегляд — без «Позначити на видалення»', async () => {
    cfg.setDeleted();
    renderTab(cfg.tab());
    await screen.findByText(cfg.row.name);
    await screen.findByRole('button', { name: 'Сховати бокову панель' });
    // Кошика в рядку немає — рядок уже позначено.
    expect(
      within(tableRow(cfg.row.name)).queryByRole('button', { name: 'Позначити на видалення' }),
    ).not.toBeInTheDocument();

    fireEvent.click(tableRow(cfg.row.name));

    await waitFor(() => expect(panelShows(cfg.row.name)).toBe(true));
    const panel = panelRoot(cfg.row.name);
    expect(within(panel).getByTestId('infra-deleted-banner')).toBeInTheDocument();
    expect(within(panel).queryByText('Позначити на видалення')).not.toBeInTheDocument();
    expect(within(panel).getByText('Відкрити картку')).toBeInTheDocument();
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
    expect(within(dialog).getByTestId('infra-deleted-banner')).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Зберегти' })).not.toBeInTheDocument();
    const nameInput = within(dialog)
      .getAllByRole('textbox')
      .find(i => (i as HTMLInputElement).value === cfg.row.name)!;
    expect(nameInput).toBeDisabled();
  });

  it('«Позначити на видалення» в панелі: підтвердження → DELETE і перечитаний список', async () => {
    renderTab(cfg.tab());
    await screen.findByText(cfg.row.name);
    await screen.findByRole('button', { name: 'Сховати бокову панель' });
    fireEvent.click(tableRow(cfg.row.name));
    await waitFor(() => expect(panelShows(cfg.row.name)).toBe(true));
    const listCalls = () =>
      apiFetchMock.mock.calls.filter(c => !(c[1] as { method?: string } | undefined)?.method)
        .length;
    const before = listCalls();

    fireEvent.click(within(panelRoot(cfg.row.name)).getByText('Позначити на видалення'));
    fireEvent.click(await screen.findByRole('button', { name: 'Так' }));

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        expect.stringMatching(new RegExp(`/${cfg.row.id}$`)),
        expect.objectContaining({ method: 'DELETE' }),
      ),
    );
    // Скинутий кеш інфраструктури — список перечитано.
    await waitFor(() => expect(listCalls()).toBeGreaterThan(before));
  });
});

describe('Інфраструктура → Пости — дати ТО в панелі (замість розкриття рядка)', () => {
  it('панель поста показує останнє й наступне ТО, зону й серійний номер', async () => {
    renderTab(<LiftsTab />);
    await screen.findByText(LIFT_A.name);
    await screen.findByRole('button', { name: 'Сховати бокову панель' });

    fireEvent.click(tableRow(LIFT_A.name));

    await waitFor(() => expect(panelShows(LIFT_A.name)).toBe(true));
    const panel = panelRoot(LIFT_A.name);
    expect(within(panel).getByText('Останнє ТО')).toBeInTheDocument();
    expect(within(panel).getByText('01.06.2026')).toBeInTheDocument();
    expect(within(panel).getByText('Наступне ТО')).toBeInTheDocument();
    expect(within(panel).getByText('28.11.2026')).toBeInTheDocument();
    expect(within(panel).getByText('SN-777')).toBeInTheDocument();
    expect(within(panel).getAllByText(ZONE_A.name).length).toBeGreaterThan(0);
  });

  it('новий пост із паспортом: POST без паспорта (CreateLiftDto), паспорт — PATCH створеного', async () => {
    apiFetchMock.mockImplementation((path: string, init?: { method?: string }) => {
      if (init?.method === 'POST') return Promise.resolve({ ...LIFT_B, id: 'new-lift-id' });
      if (init?.method) return Promise.resolve({});
      if (path.startsWith('/zones')) return Promise.resolve(zones);
      if (path.startsWith('/branches')) return Promise.resolve(branches);
      return Promise.resolve(lifts);
    });
    renderTab(<LiftsTab />);
    await screen.findByText(LIFT_A.name);

    fireEvent.click(screen.getByRole('button', { name: 'Пост' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByPlaceholderText('Пост №1'), {
      target: { value: 'Пост №3' },
    });
    fireEvent.change(within(dialog).getByPlaceholderText('SN-12345'), {
      target: { value: 'SN-1' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }));

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        '/lifts/new-lift-id',
        expect.objectContaining({ method: 'PATCH' }),
      ),
    );
    const post = apiFetchMock.mock.calls.find(
      c => (c[1] as { method?: string } | undefined)?.method === 'POST',
    )!;
    const postBody = JSON.parse((post[1] as { body: string }).body) as Record<string, unknown>;
    expect(postBody).toMatchObject({ zoneId: ZONE_A.id, name: 'Пост №3', type: 'TWO_POST' });
    expect(postBody).not.toHaveProperty('serialNumber');
    expect(postBody).not.toHaveProperty('status');
    const patch = apiFetchMock.mock.calls.find(c => c[0] === '/lifts/new-lift-id')!;
    expect(JSON.parse((patch[1] as { body: string }).body)).toMatchObject({
      serialNumber: 'SN-1',
    });
  });
});
