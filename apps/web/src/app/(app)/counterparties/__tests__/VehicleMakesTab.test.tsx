import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { QueryClientProvider } from '@tanstack/react-query';
import { createQueryWrapper, makeTestQueryClient } from '@/__tests__/query-utils';
import { urlStore } from '@/__tests__/url-store';
import { itFollowsRowClickStandard, panelShows, tableRow } from '@/__tests__/row-click-standard';
import { rowMenuItem, rowMenuItemNames, rowMenuTrigger } from '@/__tests__/row-menu';
import { vehicleMakesKeys } from '@/hooks/api/useVehicleMakes';
import VehicleMakesTab from '../VehicleMakesTab';

/**
 * Вкладка «Марки авто» (BR-VEH-006…013) за стандартом списку з боковою панеллю (TECH-DEBT №25):
 * клік по рядку марки — панель марки з її моделями; дії марки — у меню «⋯» рядка й у панелі
 * (однакові), дії моделі — у меню моделі в панелі; видалена марка — панель лише на перегляд
 * (TECH-DEBT №28); `?open=` / `?make=` — марка одразу в панелі. Мережа — таблиця маршрутів поверх
 * `apiFetch`.
 *
 * Мутація (прогнана): вимкнути `if (readOnly) return []` у `actionsFor` → падає «видалена марка:
 * лише перегляд». `setSelectedId` замість `setPendingId` після створення тест НЕ ловить: мок
 * відповідає миттєво, і список уже перечитаний до вибору (у браузері — ні).
 */
const apiFetchMock = vi.fn();
vi.mock('@/lib/api-client', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}));
let role = 'ADMIN';
vi.mock('@/lib/auth', () => ({
  useAuth: () => ({ employee: { role } }),
  useRequireAuth: () => undefined,
}));
vi.mock('next/navigation', async () =>
  (await import('@/__tests__/url-store')).navigationMock('/counterparties'),
);

const TOYOTA = { id: 'mk-1', name: 'Toyota', vehicleCount: 3, modelCount: 1, deletedAt: null };
const TYPO = { id: 'mk-2', name: 'Тойота', vehicleCount: 1, modelCount: 0, deletedAt: null };
const GONE = {
  id: 'mk-3',
  name: 'Lada',
  vehicleCount: 0,
  modelCount: 1,
  deletedAt: '2026-12-01T09:00:00.000Z',
};
const CAMRY = { id: 'md-1', makeId: 'mk-1', name: 'Camry', vehicleCount: 3, deletedAt: null };
const NIVA = { id: 'md-9', makeId: 'mk-3', name: 'Niva', vehicleCount: 0, deletedAt: null };

interface Call {
  method: string;
  path: string;
  body?: Record<string, unknown>;
}
let calls: Call[];
let deleteFails: boolean;
let makes: Array<typeof TOYOTA | typeof GONE>;

beforeEach(() => {
  role = 'ADMIN';
  calls = [];
  deleteFails = false;
  makes = [TOYOTA, TYPO];
  urlStore.reset();
  localStorage.clear();
  apiFetchMock.mockReset();
  apiFetchMock.mockImplementation((path: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = init?.body
      ? (JSON.parse(init.body as string) as Record<string, unknown>)
      : undefined;
    calls.push({ method, path, body });
    if (method === 'GET' && path.startsWith('/vehicle-makes/mk-1/models'))
      return Promise.resolve({ items: [CAMRY], total: 1 });
    if (method === 'GET' && path.startsWith('/vehicle-makes/mk-3/models'))
      return Promise.resolve({ items: [NIVA], total: 1 });
    if (method === 'GET' && path.startsWith('/vehicle-makes/'))
      return Promise.resolve({ items: [], total: 0 });
    if (method === 'GET' && path.startsWith('/vehicle-makes'))
      return Promise.resolve({ items: makes, total: makes.length });
    if (method === 'DELETE') {
      return deleteFails
        ? Promise.reject(
            new Error('Марку мають авто — видалити не можна. Злийте її з іншою маркою'),
          )
        : Promise.resolve(undefined);
    }
    if (method === 'POST' && path.endsWith('/merge')) return Promise.resolve(TOYOTA);
    if (method === 'POST' || method === 'PATCH') return Promise.resolve(TOYOTA);
    return Promise.reject(new Error(`unexpected ${method} ${path}`));
  });
});

const renderTab = () => render(<VehicleMakesTab />, { wrapper: createQueryWrapper() });
const loaded = () => screen.findByText('Toyota');
const mutations = () => calls.filter(c => c.method !== 'GET');

/** Корінь бокової панелі марки — блок-картка довкола її заголовка. */
const panelRoot = (title: string) =>
  screen
    .getAllByRole('heading', { level: 2 })
    .find(h => h.textContent === title)!
    .closest<HTMLElement>('.rounded-xl')!;

const openPanel = async (name: string) => {
  fireEvent.click(tableRow(name));
  await waitFor(() => expect(panelShows(name)).toBe(true));
  return panelRoot(name);
};

describe('VehicleMakesTab — стандарт кліку по рядку', () => {
  itFollowsRowClickStandard({
    renderPage: renderTab,
    panelKey: 'counterparty-vehicle-makes',
    rowText: 'Тойота',
    panelTitle: 'Тойота',
    // Картки марки немає — елемент рядка для «Enter на елементі»: меню «⋯».
    pencil: row => rowMenuTrigger(row)!,
    panelButton: null,
    isCardOpen: null,
  });
});

describe('VehicleMakesTab', () => {
  // guards: BR-VEH-013
  it('адмін: меню рядка — перейменувати, злити, видалити; додати марку, показ видалених', async () => {
    renderTab();
    await loaded();
    expect(rowMenuItemNames(tableRow('Toyota'))).toEqual(['Перейменувати', 'Злити в…', 'Видалити']);
    expect(screen.getByRole('button', { name: 'Марка' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Показати видалені' })).toBeInTheDocument();
  });

  // guards: BR-VEH-013
  it('приймальник: додати й перейменувати — так; видалити, злити, видалені — ні', async () => {
    role = 'RECEPTIONIST';
    renderTab();
    await loaded();
    expect(rowMenuItemNames(tableRow('Toyota'))).toEqual(['Перейменувати']);
    expect(screen.getByRole('button', { name: 'Марка' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Показати видалені' })).toBeNull();
  });

  // guards: BR-VEH-013
  it('бухгалтер: лише перегляд — ні меню рядка, ні «+ Марка», ні дій у панелі', async () => {
    role = 'ACCOUNTANT';
    renderTab();
    await loaded();
    expect(rowMenuTrigger(tableRow('Toyota'))).toBeNull();
    expect(screen.queryByRole('button', { name: 'Марка' })).toBeNull();
    const panel = await openPanel('Toyota');
    await within(panel).findByText('Camry');
    expect(within(panel).queryByRole('button', { name: 'Модель' })).toBeNull();
    expect(within(panel).queryByRole('button', { name: /Дії моделі/ })).toBeNull();
    expect(within(panel).queryByText('Дії')).toBeNull();
  });

  it('клік по рядку марки — панель із полями марки і її моделями', async () => {
    renderTab();
    await loaded();
    const panel = await openPanel('Toyota');
    expect(await within(panel).findByText('Camry')).toBeInTheDocument();
    expect(within(panel).getByText('Моделі Toyota')).toBeInTheDocument();
    expect(within(panel).getByText('Назва марки')).toBeInTheDocument();
  });

  it('дії марки в панелі — ті самі, що в меню рядка', async () => {
    renderTab();
    await loaded();
    const names = rowMenuItemNames(tableRow('Toyota'));
    const panel = await openPanel('Toyota');
    for (const name of names)
      expect(within(panel).getByRole('button', { name })).toBeInTheDocument();
  });

  // guards: BR-VEH-006
  it('панель: «+ Модель» — POST моделі цієї марки', async () => {
    renderTab();
    await loaded();
    const panel = await openPanel('Toyota');
    fireEvent.click(within(panel).getByRole('button', { name: 'Модель' }));
    const dialog = await screen.findByRole('dialog', { name: 'Нова модель' });
    fireEvent.change(within(dialog).getByLabelText(/^Назва моделі/), {
      target: { value: 'Corolla' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }));
    await waitFor(() =>
      expect(mutations()).toEqual([
        { method: 'POST', path: '/vehicle-makes/mk-1/models', body: { name: 'Corolla' } },
      ]),
    );
  });

  // guards: BR-VEH-006
  it('панель: перейменувати модель з її меню — PATCH /vehicle-models/:id', async () => {
    renderTab();
    await loaded();
    const panel = await openPanel('Toyota');
    const camry = (await within(panel).findByText('Camry')).closest('tr')!;
    fireEvent.click(within(camry).getByRole('button', { name: 'Дії моделі «Camry»' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Перейменувати' }));
    const dialog = await screen.findByRole('dialog', { name: 'Перейменувати модель' });
    fireEvent.change(within(dialog).getByLabelText(/^Назва моделі/), {
      target: { value: 'Camry XV70' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }));
    await waitFor(() =>
      expect(mutations()).toEqual([
        { method: 'PATCH', path: '/vehicle-models/md-1', body: { name: 'Camry XV70' } },
      ]),
    );
  });

  // TECH-DEBT №28: позначений на видалення запис — панель лише на перегляд.
  it('видалена марка: панель лише на перегляд — без «+ Модель» і дій моделей; лише «Відновити»', async () => {
    makes = [TOYOTA, GONE];
    renderTab();
    await loaded();
    fireEvent.click(screen.getByRole('button', { name: 'Показати видалені' }));
    await screen.findByText('Lada');
    expect(rowMenuItemNames(tableRow('Lada'))).toEqual(['Відновити']);
    const panel = await openPanel('Lada');
    expect(within(panel).getByTestId('vehicle-make-read-only-banner')).toBeInTheDocument();
    await within(panel).findByText('Niva');
    expect(within(panel).queryByRole('button', { name: 'Модель' })).toBeNull();
    expect(within(panel).queryByRole('button', { name: /Дії моделі/ })).toBeNull();
    expect(within(panel).queryByRole('button', { name: 'Перейменувати' })).toBeNull();

    fireEvent.click(within(panel).getByRole('button', { name: 'Відновити' }));
    await waitFor(() =>
      expect(mutations()).toEqual([{ method: 'POST', path: '/vehicle-makes/mk-3/restore' }]),
    );
  });

  it.each([['open'], ['make']])('?%s=<makeId> — марка одразу в панелі', async param => {
    urlStore.reset(`tab=vehicle-makes&${param}=mk-1`);
    renderTab();
    await waitFor(() => expect(panelShows('Toyota')).toBe(true));
    expect(await within(panelRoot('Toyota')).findByText('Camry')).toBeInTheDocument();
  });

  // guards: BR-VEH-009
  it('видалення марки з авто: 400 — текст сервера і кнопка злиття, що відкриває злиття', async () => {
    deleteFails = true;
    renderTab();
    await loaded();
    fireEvent.click(rowMenuItem(tableRow('Тойота'), 'Видалити')!);
    fireEvent.click(await screen.findByRole('button', { name: 'Так' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Злийте її з іншою маркою');
    fireEvent.click(within(alert).getByRole('button', { name: 'Злити в…' }));
    expect(await screen.findByRole('dialog', { name: 'Злити марку' })).toBeInTheDocument();
  });

  // guards: BR-VEH-010
  it('злиття: ціль — інша жива марка; після підтвердження POST /merge з targetId', async () => {
    renderTab();
    await loaded();
    fireEvent.click(rowMenuItem(tableRow('Тойота'), 'Злити в…')!);
    const dialog = await screen.findByRole('dialog', { name: 'Злити марку' });
    const target = within(dialog).getByLabelText(/^Марка, у яку злити/) as HTMLSelectElement;
    expect(
      Array.from(target.options)
        .filter(o => o.value)
        .map(o => o.text),
    ).toEqual(['Toyota']);
    const mergeButton = within(dialog).getByRole('button', { name: 'Злити' });
    expect(mergeButton).toBeDisabled();

    fireEvent.change(target, { target: { value: 'mk-1' } });
    fireEvent.click(mergeButton);
    // Без підтвердження нічого не шлеться.
    const confirm = await screen.findByRole('dialog', { name: 'Злити марки?' });
    expect(mutations()).toEqual([]);
    fireEvent.click(within(confirm).getByRole('button', { name: 'Злити' }));

    await waitFor(() =>
      expect(mutations()).toEqual([
        { method: 'POST', path: '/vehicle-makes/mk-2/merge', body: { targetId: 'mk-1' } },
      ]),
    );
    // Ціль злиття — у панелі з перенесеними моделями.
    await waitFor(() => expect(panelShows('Toyota')).toBe(true));
  });

  // guards: BR-VEH-006
  it('додати марку: POST /vehicle-makes з назвою; 409 сервера — у вікні', async () => {
    renderTab();
    await loaded();
    apiFetchMock.mockImplementationOnce(() =>
      Promise.reject(new Error('Марка з такою назвою вже є')),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Марка' }));
    const dialog = await screen.findByRole('dialog', { name: 'Нова марка' });
    fireEvent.change(within(dialog).getByLabelText(/^Назва марки/), {
      target: { value: 'toyota' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('вже є');
  });

  it('нова марка — одразу в панелі, щойно список її покаже', async () => {
    renderTab();
    await loaded();
    const SKODA = { ...TOYOTA, id: 'mk-9', name: 'Skoda', vehicleCount: 0, modelCount: 0 };
    apiFetchMock.mockImplementationOnce(() => {
      makes = [TOYOTA, TYPO, SKODA];
      return Promise.resolve(SKODA);
    });
    fireEvent.click(screen.getByRole('button', { name: 'Марка' }));
    const dialog = await screen.findByRole('dialog', { name: 'Нова марка' });
    fireEvent.change(within(dialog).getByLabelText(/^Назва марки/), {
      target: { value: 'Skoda' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }));
    await waitFor(() => expect(panelShows('Skoda')).toBe(true));
  });

  // guards: BR-VEH-006
  it('Enter двічі, поки збереження йде, — один POST (друга марка дала б 409)', async () => {
    renderTab();
    await loaded();
    let finish: (v: unknown) => void = () => undefined;
    apiFetchMock.mockImplementationOnce((path: string, init?: RequestInit) => {
      calls.push({ method: init?.method ?? 'GET', path });
      return new Promise(resolve => {
        finish = resolve;
      });
    });
    fireEvent.click(screen.getByRole('button', { name: 'Марка' }));
    const dialog = await screen.findByRole('dialog', { name: 'Нова марка' });
    const input = within(dialog).getByLabelText(/^Назва марки/);
    fireEvent.change(input, { target: { value: 'Skoda' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(mutations()).toHaveLength(1));
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }));
    finish({ ...TOYOTA, id: 'mk-9', name: 'Skoda' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Нова марка' })).toBeNull());
    expect(mutations()).toHaveLength(1);
  });

  // guards: BR-VEH-009
  it('кількість авто — свіжа при кожному відкритті, а не з 5-хв кешу форми авто (Bug #957)', async () => {
    // Форма авто щойно завантажила довідник (ще 0 авто), потім зберегла авто цієї марки.
    const qc = makeTestQueryClient();
    qc.setQueryData(vehicleMakesKeys.list(false), [{ ...TOYOTA, vehicleCount: 0 }]);
    qc.setQueryData(vehicleMakesKeys.modelList('mk-1', false), [{ ...CAMRY, vehicleCount: 0 }]);
    render(
      <QueryClientProvider client={qc}>
        <VehicleMakesTab />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(within(tableRow('Toyota')).getByText('3')).toBeInTheDocument());
    const panel = await openPanel('Toyota');
    const camryRow = (await within(panel).findByText('Camry')).closest('tr');
    if (!camryRow) throw new Error('рядок Camry не знайдено');
    await waitFor(() => expect(within(camryRow).getByText('3')).toBeInTheDocument());
  });
});
