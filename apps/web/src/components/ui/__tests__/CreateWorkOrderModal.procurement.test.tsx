import { screen, waitFor, within } from '@testing-library/react';
import { renderWithQueryClient } from '@/__tests__/query-utils';
import userEvent from '@testing-library/user-event';
import { vi, it, expect, describe, beforeEach } from 'vitest';
import { CreateWorkOrderModal } from '../CreateWorkOrderModal';

/**
 * Картка наряду й закупівля (docs/objects/purchase-list.md): біля залишку збереженого рядка —
 * стан позицій списків купівлі й нестача (`GET /purchase-list-items/by-work-order/:id`), дія
 * «До списку купівлі» — ролям, що надсилають (BR-PL-015), з кількістю = нестача (BR-PL-003).
 *
 * Mutation-verify: прибрати `<ProcurementBadge>` у PartsTable → падає кейс «бейдж»; дати
 * механіку SEND_ROLES → падає кейс «механік».
 *
 * Нестачу рахує сервер за ЗБЕРЕЖЕНИМИ рядками, тож незбережені товари (нові рядки, змінені
 * кількості) картка спершу зберігає (рішення власника 2026-12-04; до того — лише попередження):
 * «Зберегти зміни й продовжити?» → збереження без закриття → наряд і нестача перечитуються →
 * діалог із уже свіжими рядками. Повторне збереження нових товарів не задвоює (`postedPartKeysRef`).
 * Mutation-verify: `unsavedParts={0}` у CreateWorkOrderModal → падає «змінена кількість»; відкривати
 * діалог із замикання кліку (без `openAfterSave`) або не чекати `invalidateProcurement` → нестача
 * стара; скидати `postedPartKeysRef`
 * до перечитування → падає «перечитати не вдалось»; рахувати всі рядки без порівняння з базою →
 * падає контроль «змінено лише шапку».
 */

const apiFetchMock = vi.fn();
vi.mock('@/lib/api-client', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}));

let role = 'RECEPTIONIST';
vi.mock('@/lib/auth', () => ({ useAuth: () => ({ employee: { role } }) }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn(), prefetch: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/',
}));
vi.mock('@/lib/ref-cache', () => ({ getCached: () => null, setCache: vi.fn() }));
vi.mock('@/hooks/api/useCash', () => ({
  useBaseCurrency: () => ({ data: { code: 'UAH', symbol: '₴' } }),
}));
const SAVE_FIRST = 'Зберегти зміни й продовжити?';

const WO = '10000000-0000-4000-8000-000000000001';
const B1 = '10000000-0000-4000-8000-000000000002';
const W1 = '10000000-0000-4000-8000-000000000005';
const G1 = '10000000-0000-4000-8000-000000000007';
const P1 = '10000000-0000-4000-8000-000000000008';
const G2 = '10000000-0000-4000-8000-000000000009';

type Init = { method?: string; body?: string } | undefined;

interface ServerPart {
  id: string;
  goodId: string;
  goodName: string;
  warehouseId: string;
  quantity: number;
  price: number;
}

/** Сервер у пам'яті: збережені товари наряду; нестача — кількість рядка мінус 2 (на складі 2). */
let serverParts: ServerPart[] = [];
let failReload = false;
let woLoads = 0;

const shortageOf = () =>
  serverParts
    .map(p => ({ workOrderPartId: p.id, shortage: p.quantity - 2 }))
    .filter(x => x.shortage > 0);

const delayed = <T,>(body: T) => new Promise<T>(r => setTimeout(() => r(body), 30));

const calls = (method: string, path: string) =>
  (apiFetchMock.mock.calls as [string, Init][]).filter(
    ([p, i]) => p === path && i?.method === method,
  );

function mockApi() {
  serverParts = [
    { id: P1, goodId: G1, goodName: 'Колодки гальмівні', warehouseId: W1, quantity: 3, price: 50 },
  ];
  failReload = false;
  woLoads = 0;
  apiFetchMock.mockImplementation((path: string, init?: Init) => {
    if (path === `/work-orders/${WO}/parts` && init?.method === 'POST') {
      const body = JSON.parse(init.body!) as { goodId: string; quantity: number; price: number };
      const id = `10000000-0000-4000-8000-00000000010${serverParts.length}`;
      serverParts.push({
        id,
        goodId: body.goodId,
        goodName: 'Фільтр масляний',
        warehouseId: W1,
        quantity: body.quantity,
        price: body.price,
      });
      return Promise.resolve({ id });
    }
    if (path.startsWith(`/work-orders/${WO}/parts/`) && init?.method === 'PATCH') {
      const part = serverParts.find(p => path.endsWith(p.id))!;
      part.quantity = (JSON.parse(init.body!) as { quantity: number }).quantity;
      return Promise.resolve({});
    }
    if (path === `/work-orders/${WO}` && init?.method === 'PATCH') return Promise.resolve({});
    if (path.startsWith('/goods?')) {
      return Promise.resolve({
        items: [{ id: G2, name: 'Фільтр масляний', salePrice: 100, unit: 'шт' }],
      });
    }
    if (path === '/branches') return Promise.resolve([{ id: B1, name: 'Філія №1' }]);
    if (path === '/warehouses') {
      return Promise.resolve([
        { id: W1, name: 'Склад №1', isMain: true, type: 'MAIN', branchId: B1 },
      ]);
    }
    if (path.startsWith('/employees')) return Promise.resolve({ items: [] });
    if (path.startsWith('/vehicles')) return Promise.resolve([]);
    if (path.includes('/contracts')) return Promise.resolve({ items: [] });
    if (path === '/settings/organisation') return Promise.resolve({ vatMode: 'NONE' });
    if (path === '/settings/tax-rates') return Promise.resolve([]);
    if (path.startsWith('/goods/stock-totals')) return Promise.resolve([]);
    if (path === `/work-orders/${WO}/linked-documents`) {
      return Promise.resolve({ invoices: [], payments: [], calendarSlots: [], warranties: [] });
    }
    if (path === `/purchase-list-items/by-work-order/${WO}`) {
      // Відповідь — із затримкою, як у мережі: діалог після збереження мусить ДОЧЕКАТИСЬ перечитаної
      // нестачі, а не відкритись зі старої (мутація «не чекати invalidateProcurement»).
      return delayed({
        items: [
          {
            id: 'i1',
            workOrderPartId: P1,
            status: 'ORDERED',
            listNumber: 'СК-2026-000001',
            purchaseOrderNumber: 'ЗП-7',
            purchaseOrderStatus: 'ORDERED',
            receivedQty: 0,
            reservedQty: 0,
          },
        ],
        shortage: shortageOf(),
      });
    }
    if (path === '/purchase-lists?status=OPEN&page=1&limit=100') {
      return Promise.resolve({ items: [], total: 0, page: 1, limit: 100 });
    }
    if (path === `/work-orders/${WO}?withDeleted=true`) {
      woLoads += 1;
      if (failReload && woLoads > 1) return Promise.reject(new Error('Сервер недоступний'));
      return Promise.resolve({
        id: WO,
        number: 'WO-001',
        status: 'APPROVED',
        branchId: B1,
        vehicleId: '10000000-0000-4000-8000-000000000003',
        counterpartyId: '10000000-0000-4000-8000-000000000004',
        counterpartyName: 'Тест',
        contractId: null,
        liftId: null,
        description: '',
        priority: 'NORMAL',
        repairCategory: '',
        documentDate: '2026-10-17',
        plannedAt: null,
        dueDate: null,
        plannedHours: null,
        actualHours: null,
        lines: [],
        parts: serverParts.map(p => ({ ...p })),
      });
    }
    return Promise.resolve({ items: [] });
  });
}

describe('CreateWorkOrderModal — закупівля товарів наряду', () => {
  beforeEach(() => {
    apiFetchMock.mockReset();
    mockApi();
    role = 'RECEPTIONIST';
  });

  // guards: BR-PL-015
  it('бейдж: замовлено й нестача біля залишку збереженого рядка', async () => {
    renderWithQueryClient(<CreateWorkOrderModal open onClose={vi.fn()} workOrderId={WO} />);
    const row = (await screen.findByText('Колодки гальмівні')).closest('tr')!;
    const badge = await within(row as HTMLElement).findByTestId('procurement-badge');
    expect(badge).toHaveTextContent('замовлено ЗП-7 (Замовлено)');
    expect(badge).toHaveTextContent('нестача 1');
  });

  // guards: BR-PL-003, BR-PL-015
  it('приймальня: «До списку купівлі» відкриває діалог з кількістю = нестача', async () => {
    const user = userEvent.setup();
    renderWithQueryClient(<CreateWorkOrderModal open onClose={vi.fn()} workOrderId={WO} />);
    await screen.findByTestId('procurement-badge');
    await user.click(screen.getByRole('button', { name: 'До списку купівлі' }));
    expect(await screen.findByLabelText('Кількість для Колодки гальмівні')).toHaveValue(1);
  });

  // Рішення власника 2026-12-04: «До списку купівлі» спершу зберігає незбережені товари.
  // guards: BR-PL-003
  it('змінена кількість: «Зберегти зміни й продовжити?» → PATCH, картка відкрита, діалог зі свіжою нестачею', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    renderWithQueryClient(<CreateWorkOrderModal open onClose={onClose} workOrderId={WO} />);
    await screen.findByTestId('procurement-badge');
    await user.click(screen.getByRole('button', { name: 'Редагувати товар' }));
    const row = screen.getByTitle('Зберегти').closest('tr')!;
    const qty = within(row).getByDisplayValue('3');
    await user.clear(qty);
    await user.type(qty, '5');
    await user.click(within(row).getByTitle('Зберегти'));

    await user.click(screen.getByRole('button', { name: 'До списку купівлі' }));
    const confirm = await screen.findByRole('dialog', { name: SAVE_FIRST });
    expect(confirm).toHaveTextContent('Незбережених товарів: 1');
    await user.click(within(confirm).getByRole('button', { name: 'Зберегти й продовжити' }));

    // Нестача вже за збереженими 5 шт (5 − 2), а не стара 1.
    expect(await screen.findByLabelText('Кількість для Колодки гальмівні')).toHaveValue(3);
    expect(calls('PATCH', `/work-orders/${WO}/parts/${P1}`)).toHaveLength(1);
    expect(onClose).not.toHaveBeenCalled();
  });

  // guards: BR-PL-003
  it('відмова від збереження: нічого не збережено, діалог не відкрито', async () => {
    const user = userEvent.setup();
    renderWithQueryClient(<CreateWorkOrderModal open onClose={vi.fn()} workOrderId={WO} />);
    await screen.findByTestId('procurement-badge');
    await user.click(screen.getByRole('button', { name: 'Редагувати товар' }));
    const row = screen.getByTitle('Зберегти').closest('tr')!;
    const qty = within(row).getByDisplayValue('3');
    await user.clear(qty);
    await user.type(qty, '5');
    await user.click(within(row).getByTitle('Зберегти'));

    await user.click(screen.getByRole('button', { name: 'До списку купівлі' }));
    const confirm = await screen.findByRole('dialog', { name: SAVE_FIRST });
    await user.click(within(confirm).getByRole('button', { name: 'Скасувати' }));

    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: SAVE_FIRST })).not.toBeInTheDocument(),
    );
    expect(screen.queryByLabelText('Кількість для Колодки гальмівні')).not.toBeInTheDocument();
    expect(calls('PATCH', `/work-orders/${WO}/parts/${P1}`)).toHaveLength(0);
  });

  async function addNewPart(user: ReturnType<typeof userEvent.setup>) {
    const addButtons = screen.getAllByRole('button', { name: 'Додати' });
    await user.click(addButtons[addButtons.length - 1]!);
    const row = screen.getByTitle('Зберегти рядок').closest('tr')!;
    const box = within(row as HTMLElement).getByRole('combobox', { name: 'Товар' });
    await user.type(box, 'Фільтр');
    await user.click(await screen.findByRole('option', { name: /Фільтр масляний/ }));
    const qty = within(row as HTMLElement).getByDisplayValue('1');
    await user.clear(qty);
    await user.type(qty, '4');
    await waitFor(() =>
      expect(within(row as HTMLElement).getByRole('combobox', { name: 'Склад' })).toHaveValue(W1),
    );
    await user.click(within(row as HTMLElement).getByTitle('Зберегти рядок'));
  }

  // guards: BR-PL-003
  it('новий товар: збережено один раз, діалог із ним; повторне «Зберегти зміни» його не задвоює', async () => {
    const user = userEvent.setup();
    renderWithQueryClient(<CreateWorkOrderModal open onClose={vi.fn()} workOrderId={WO} />);
    await screen.findByTestId('procurement-badge');
    await addNewPart(user);

    await user.click(screen.getByRole('button', { name: 'До списку купівлі' }));
    const confirm = await screen.findByRole('dialog', { name: SAVE_FIRST });
    await user.click(within(confirm).getByRole('button', { name: 'Зберегти й продовжити' }));

    expect(await screen.findByLabelText('Кількість для Фільтр масляний')).toHaveValue(2);
    expect(calls('POST', `/work-orders/${WO}/parts`)).toHaveLength(1);

    await user.keyboard('{Escape}');
    await waitFor(() =>
      expect(screen.queryByLabelText('Кількість для Фільтр масляний')).not.toBeInTheDocument(),
    );
    await user.click(screen.getByRole('button', { name: 'Зберегти зміни' }));
    await waitFor(() => expect(calls('PATCH', `/work-orders/${WO}`)).toHaveLength(2));
    expect(calls('POST', `/work-orders/${WO}/parts`)).toHaveLength(1);
  });

  // guards: BR-PL-003
  it('перечитати наряд після збереження не вдалось: помилка, діалогу немає, повторне збереження без дубля', async () => {
    const user = userEvent.setup();
    renderWithQueryClient(<CreateWorkOrderModal open onClose={vi.fn()} workOrderId={WO} />);
    await screen.findByTestId('procurement-badge');
    await addNewPart(user);
    failReload = true;

    await user.click(screen.getByRole('button', { name: 'До списку купівлі' }));
    const confirm = await screen.findByRole('dialog', { name: SAVE_FIRST });
    await user.click(within(confirm).getByRole('button', { name: 'Зберегти й продовжити' }));

    expect(await screen.findByText('Сервер недоступний')).toBeInTheDocument();
    expect(screen.queryByLabelText('Кількість для Фільтр масляний')).not.toBeInTheDocument();
    expect(calls('POST', `/work-orders/${WO}/parts`)).toHaveLength(1);

    await user.click(screen.getByRole('button', { name: 'Зберегти зміни' }));
    await waitFor(() => expect(calls('PATCH', `/work-orders/${WO}`)).toHaveLength(2));
    expect(calls('POST', `/work-orders/${WO}/parts`)).toHaveLength(1);
  });

  it('контроль: змінено лише шапку (форма «брудна»), товари збережені — діалог одразу, без збереження', async () => {
    const user = userEvent.setup();
    renderWithQueryClient(<CreateWorkOrderModal open onClose={vi.fn()} workOrderId={WO} />);
    await screen.findByTestId('procurement-badge');
    await user.type(screen.getByPlaceholderText('Заміна масла, колодок...'), 'Шум у гальмах');
    await user.click(screen.getByRole('button', { name: 'До списку купівлі' }));
    await screen.findByLabelText('Кількість для Колодки гальмівні');
    expect(screen.queryByRole('dialog', { name: SAVE_FIRST })).not.toBeInTheDocument();
    expect(calls('PATCH', `/work-orders/${WO}`)).toHaveLength(0);
  });

  // guards: BR-PL-002
  it('рядок у пакетах: нестача з базовою одиницею товару, а не одиницею рядка (Bug #886)', async () => {
    const base = apiFetchMock.getMockImplementation()!;
    apiFetchMock.mockImplementation(async (path: string, ...rest: unknown[]) => {
      if (path === `/purchase-list-items/by-work-order/${WO}`) {
        return { items: [], shortage: [{ workOrderPartId: P1, shortage: 6, goodUnit: 'шт' }] };
      }
      const res = await base(path, ...rest);
      if (path === `/work-orders/${WO}?withDeleted=true`) {
        // 1.5 пакета, 1 пакет = 4 шт → бракує 6 шт (BR-PL-002).
        res.parts = [{ ...res.parts[0], quantity: 1.5, unitShortName: 'Пак' }];
      }
      return res;
    });
    const user = userEvent.setup();
    renderWithQueryClient(<CreateWorkOrderModal open onClose={vi.fn()} workOrderId={WO} />);
    const badge = await screen.findByTestId('procurement-badge');
    expect(badge).toHaveTextContent('нестача 6 шт');
    await user.click(screen.getByRole('button', { name: 'До списку купівлі' }));
    const input = await screen.findByLabelText('Кількість для Колодки гальмівні');
    const dialogRow = input.closest('tr')!;
    expect(dialogRow).toHaveTextContent('6 шт');
    expect(dialogRow).not.toHaveTextContent('Пак');
  });

  // guards: BR-PL-015
  it('механік: стан бачить, а надсилати до списку не може', async () => {
    role = 'MECHANIC';
    renderWithQueryClient(<CreateWorkOrderModal open onClose={vi.fn()} workOrderId={WO} />);
    await screen.findByTestId('procurement-badge');
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'До списку купівлі' })).not.toBeInTheDocument(),
    );
  });
});
