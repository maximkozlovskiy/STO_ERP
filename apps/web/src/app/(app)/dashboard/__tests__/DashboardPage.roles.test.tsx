// Bug #879: дашборд механіка й приймальні показував банер помилки й «Немає даних», бо слав запити
// до списків, які їхня роль не читає (403 → isError, kpi = null). Тепер запити — лише дозволені,
// показники без доступу — «—», а картки показників рендеряться.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { vi, it, expect, describe, beforeEach } from 'vitest';
import { kyivToday } from '@/lib/format';

let role = 'MECHANIC';
vi.mock('@/lib/auth', () => ({
  useRequireAuth: () => ({ employee: { id: 'e1', role, firstName: 'Тест' } }),
  useAuth: () => ({ employee: { id: 'e1', role, firstName: 'Тест' } }),
}));
let streamData: Record<string, unknown> | null = null;
/** Повний знімок `GET /dashboard/summary` без збоїв; кейс перекриває потрібні поля. */
const summary = () => ({
  activeWo: 0,
  waitingWo: 0,
  completedTodayWo: 0,
  todayRevenue: 0,
  pendingInvoices: 0,
  draftInvoices: 0,
  unpaidByCurrency: [] as unknown[],
  draftByCurrency: [] as unknown[],
  lowStockCount: 0,
  timestamp: 'x',
});
vi.mock('@/hooks/useDashboardStream', () => ({
  useDashboardStream: () => ({ data: streamData, isLive: false }),
}));
vi.mock('../RevenueChart', () => ({ default: () => null }));

const apiFetchMock = vi.fn();
vi.mock('@/lib/api-client', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}));

/** Ролі ендпоінтів — як `@Roles` api; інша роль отримує 403, як на сервері. */
const ALLOWED: [RegExp, string[]][] = [
  [/^\/work-orders\?/, ['OWNER', 'ADMIN', 'RECEPTIONIST', 'MECHANIC', 'ACCOUNTANT']],
  [/^\/stock-items\/low/, ['OWNER', 'ADMIN', 'STOREKEEPER']],
  [/^\/invoices\?/, ['OWNER', 'ADMIN', 'ACCOUNTANT', 'RECEPTIONIST']],
  [/^\/reports\/revenue/, ['OWNER', 'ADMIN', 'ACCOUNTANT']],
  [/^\/reports\/pnl/, ['OWNER', 'ADMIN', 'ACCOUNTANT']],
  [/^\/maintenance-schedules\/upcoming/, ['OWNER', 'ADMIN', 'RECEPTIONIST']],
  [/^\/calendar\/slots/, ['OWNER', 'ADMIN', 'RECEPTIONIST', 'MECHANIC']],
  [/^\/lifts/, ['OWNER', 'ADMIN', 'RECEPTIONIST', 'MECHANIC']],
];

let orders: unknown[] = [];
let invoices: unknown[] = [];
/** `total` відповіді списку, коли сервер має більше за віддані `items` (null — `items.length`). */
let ordersTotal: number | null = null;
let invoicesTotal: number | null = null;
/** Рядки графіка тижня (`/reports/revenue`) і P&L місяця (`/reports/pnl`, BR-RPT-030). */
let weekRows: unknown[] = [];
let pnl: Record<string, unknown> = {};
const pnlOf = (revenue: number, net: number, payrollMissingMonths: string[] = []) => ({
  months: ['2026-10'],
  rows: [
    { key: 'revenue', amounts: [revenue], total: revenue },
    { key: 'netProfit', amounts: [net], total: net },
  ],
  unknownCostPartsCount: 0,
  payrollMissingMonths,
  from: '2026-10-01',
  to: '2026-10-29',
});

function fakeApi(path: string) {
  const rule = ALLOWED.find(([re]) => re.test(path));
  if (rule && !rule[1].includes(role)) return Promise.reject(new Error('403 Forbidden'));
  if (path.startsWith('/work-orders')) {
    return Promise.resolve({ items: orders, total: ordersTotal ?? orders.length });
  }
  if (path.startsWith('/invoices'))
    return Promise.resolve({ items: invoices, total: invoicesTotal ?? invoices.length });
  if (path.startsWith('/reports/revenue')) return Promise.resolve({ rows: weekRows });
  if (path.startsWith('/reports/pnl')) return Promise.resolve(pnl);
  if (path.startsWith('/tasks')) return Promise.resolve({ items: [], total: 0 });
  return Promise.resolve([]);
}

import DashboardPage from '../page';

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <DashboardPage />
    </QueryClientProvider>,
  );
}

const requested = () => apiFetchMock.mock.calls.map(c => String(c[0]));

/** Значення й підпис тренду картки показника за її назвою (розмітка `KpiCard`). */
function kpi(label: string) {
  const value = screen.getByText(label).nextElementSibling;
  const norm = (t: string | null | undefined) => (t ?? '').replace(/\s+/g, ' ').trim();
  return { value: norm(value?.textContent), trend: norm(value?.nextElementSibling?.textContent) };
}

function resetData() {
  streamData = null;
  ordersTotal = null;
  invoicesTotal = null;
  orders = [{ status: 'IN_PROGRESS', completedAt: null }];
  invoices = [{ amount: 100 }];
  weekRows = [];
  pnl = pnlOf(0, 0);
}

describe('Дашборд — запити лише дозволені ролі (Bug #879)', () => {
  beforeEach(() => {
    resetData();
    apiFetchMock.mockReset();
    apiFetchMock.mockImplementation((p: string) => fakeApi(p));
  });

  it('механік: лише наряди; картки показників без банера помилки, недоступні — «—»', async () => {
    role = 'MECHANIC';
    renderPage();
    expect(await screen.findByText('В роботі')).toBeInTheDocument();
    // Наряди й календар (підсумки місяця, BR-CAL-013) — більше нічого.
    await waitFor(() => expect(requested().some(p => p.startsWith('/calendar/slots'))).toBe(true));
    const calendarOnly = /^\/(work-orders|calendar\/slots|lifts|tasks|settings\/work-hours)/;
    expect(requested().filter(p => !calendarOnly.test(p))).toEqual([]);
    expect(screen.queryByText(/Не вдалося завантажити/)).not.toBeInTheDocument();
    expect(screen.queryByText('Немає даних')).not.toBeInTheDocument();
    // Рахунки, склад і виручка механіку не віддаються — не «0», а «—».
    expect(screen.getAllByText('—').length).toBeGreaterThanOrEqual(3);
    // guards: BR-RPT-030 — чистого прибутку механік не бачить і запиту P&L не шле.
    expect(screen.queryByText('Чистий прибуток за місяць')).not.toBeInTheDocument();
  });

  it('приймальня: без складу й виручки, решта — запитується', async () => {
    role = 'RECEPTIONIST';
    renderPage();
    expect(await screen.findByText('В роботі')).toBeInTheDocument();
    await waitFor(() => expect(requested().some(p => p.startsWith('/calendar/slots'))).toBe(true));
    const paths = requested();
    expect(paths.some(p => p.startsWith('/stock-items'))).toBe(false);
    expect(paths.some(p => p.startsWith('/reports'))).toBe(false);
    expect(paths.some(p => p.startsWith('/invoices'))).toBe(true);
    expect(paths.some(p => p.startsWith('/maintenance-schedules'))).toBe(true);
    expect(screen.queryByText(/Не вдалося завантажити/)).not.toBeInTheDocument();
  });

  it('власник: усі пʼять списків і календар; запиту гарантій немає', async () => {
    role = 'OWNER';
    renderPage();
    expect(await screen.findByText('В роботі')).toBeInTheDocument();
    const prefixes = [
      '/work-orders',
      '/stock-items/low',
      '/invoices',
      '/reports/revenue',
      '/reports/pnl?from=',
      '/maintenance-schedules/upcoming',
      '/calendar/slots?from=',
      '/lifts',
      '/tasks',
    ];
    await waitFor(() =>
      expect(prefixes.filter(pre => !requested().some(p => p.startsWith(pre)))).toEqual([]),
    );
    expect(requested().some(p => p.startsWith('/warranties'))).toBe(false);
    expect(await screen.findByTestId('dashboard-calendar-summary')).toBeInTheDocument();
  });

  // guards: BR-CAL-013
  it('бухгалтер: без календаря — ні запитів записів і підйомників, ні картки', async () => {
    role = 'ACCOUNTANT';
    renderPage();
    expect(await screen.findByText('В роботі')).toBeInTheDocument();
    await waitFor(() => expect(requested().some(p => p.startsWith('/invoices'))).toBe(true));
    expect(requested().some(p => /^\/(calendar|lifts)/.test(p))).toBe(false);
    expect(screen.queryByTestId('dashboard-calendar-summary')).not.toBeInTheDocument();
    expect(screen.queryByText(/Не вдалося завантажити/)).not.toBeInTheDocument();
  });
});

describe('Дашборд — показники (TECH-DEBT §8, §10 п. 26)', () => {
  beforeEach(() => {
    resetData();
    role = 'OWNER';
    apiFetchMock.mockReset();
    apiFetchMock.mockImplementation((p: string) => fakeApi(p));
  });

  it('«Оплати сьогодні»: null від сервера (підзапит не встиг) → «—», а не 0', async () => {
    streamData = {
      activeWo: null,
      todayRevenue: null,
      pendingInvoices: null,
      lowStockCount: null,
      timestamp: 'x',
    };
    renderPage();
    expect(await screen.findByText('Оплати сьогодні')).toBeInTheDocument();
    expect(kpi('Оплати сьогодні').value).toBe('—');
    // Решта null-полів — запасні значення зі списків web, а не «0» сервера.
    expect(kpi('В роботі').value).toBe('1');
    expect(kpi('Несплачені рахунки').value).toBe('1');
  });

  it('«Оплати сьогодні»: 0 від сервера — справжній нуль, «0,00 ₴»', async () => {
    streamData = {
      activeWo: 0,
      todayRevenue: 0,
      pendingInvoices: 0,
      lowStockCount: 0,
      timestamp: 'x',
    };
    renderPage();
    expect(await screen.findByText('Оплати сьогодні')).toBeInTheDocument();
    expect(kpi('Оплати сьогодні').value).toBe('0,00 ₴');
  });

  // Рішення власника 2026-10-30 (TECH-DEBT (б) №39): картка показує чисту суму — «?» пояснює склад.
  // guards: BR-PAY-030
  it('«Оплати сьогодні»: «?» поза посиланням картки пояснює, що сума чиста', async () => {
    streamData = {
      activeWo: 0,
      todayRevenue: 990,
      pendingInvoices: 0,
      lowStockCount: 0,
      timestamp: 'x',
    };
    renderPage();
    const help = await screen.findByRole('button', { name: 'Як рахуються оплати сьогодні' });
    // Кнопка всередині <a> недійсна й ламає клавіатуру — «?» стоїть поруч із посиланням.
    expect(help.closest('a')).toBeNull();
    fireEvent.click(help);
    expect(await screen.findByRole('dialog', { name: 'Оплати сьогодні' })).toHaveTextContent(
      /мінус повернення клієнтам і сторно оплат/,
    );
  });

  // guards: BR-DASH-001
  it('«Очікують» і «завершено сьогодні» — числа сервера, не з перших 200 записів списку', async () => {
    const now = new Date().toISOString();
    orders = [
      { status: 'DRAFT', completedAt: null },
      { status: 'COMPLETED', completedAt: now },
      { status: 'COMPLETED', completedAt: now },
    ];
    streamData = { ...summary(), waitingWo: 42, completedTodayWo: 7 };
    renderPage();
    expect(await screen.findByText('В роботі')).toBeInTheDocument();
    expect(kpi('Очікують').value).toBe('42');
    expect(kpi('В роботі').trend).toBe('↑ 7 завершено сьогодні');
  });

  // guards: BR-DASH-001
  it('підзапит не встиг (null) чи знімка ще немає → «—», а не підрахунок списку', async () => {
    orders = [
      { status: 'DRAFT', completedAt: null },
      { status: 'COMPLETED', completedAt: new Date().toISOString() },
    ];
    streamData = { ...summary(), waitingWo: null, completedTodayWo: null };
    renderPage();
    expect(await screen.findByText('В роботі')).toBeInTheDocument();
    expect(kpi('Очікують').value).toBe('—');
    expect(kpi('В роботі').trend).toBe('— завершено сьогодні');
  });

  // guards: BR-DASH-002
  it('«Несплачені рахунки»: рядок на валюту з сервера, суми різних валют не додаються', async () => {
    invoices = [{ amount: 999_999 }];
    streamData = {
      ...summary(),
      pendingInvoices: 3,
      unpaidByCurrency: [
        { currencyCode: 'UAH', amount: 12_500, count: 2 },
        { currencyCode: 'USD', amount: 300, count: 1 },
      ],
    };
    renderPage();
    expect(await screen.findByText('Несплачені рахунки')).toBeInTheDocument();
    expect(kpi('Несплачені рахунки').value).toBe('3');
    const lines = within(screen.getByTestId('kpi-lines')).getAllByText(/./);
    expect(lines.map(l => l.textContent?.replace(/\s+/g, ' '))).toEqual([
      '12 500,00 ₴',
      '300,00 USD',
    ]);
  });

  // guards: BR-DASH-002
  it('чернетки — окремим рядком «Чернетки: N · суми», не в числі й сумах виставлених', async () => {
    streamData = {
      ...summary(),
      pendingInvoices: 1,
      draftInvoices: 3,
      unpaidByCurrency: [{ currencyCode: 'UAH', amount: 1_000, count: 1 }],
      draftByCurrency: [
        { currencyCode: 'UAH', amount: 700, count: 2 },
        { currencyCode: 'USD', amount: 40, count: 1 },
      ],
    };
    renderPage();
    expect(await screen.findByText('Несплачені рахунки')).toBeInTheDocument();
    expect(kpi('Несплачені рахунки').value).toBe('1');
    const lines = within(screen.getByTestId('kpi-lines')).getAllByText(/./);
    expect(lines.map(l => l.textContent?.replace(/\s+/g, ' '))).toEqual([
      '1 000,00 ₴',
      'Чернетки: 3 · 700,00 ₴ · 40,00 USD',
    ]);
  });

  // guards: BR-DASH-002 (Bug #1075)
  it('лише чернетки, жодного виставленого: картка 0 і рядок чернеток', async () => {
    streamData = {
      ...summary(),
      pendingInvoices: 0,
      draftInvoices: 2,
      unpaidByCurrency: [],
      draftByCurrency: [{ currencyCode: 'UAH', amount: 1_500, count: 2 }],
    };
    renderPage();
    expect(await screen.findByText('Несплачені рахунки')).toBeInTheDocument();
    expect(kpi('Несплачені рахунки').value).toBe('0');
    const lines = within(screen.getByTestId('kpi-lines')).getAllByText(/./);
    expect(lines.map(l => l.textContent?.replace(/\s+/g, ' '))).toEqual([
      'Чернетки: 2 · 1 500,00 ₴',
    ]);
  });

  // guards: BR-DASH-003
  it('роль без читання рахунків: чернетки — лише кількість', async () => {
    role = 'MECHANIC';
    streamData = {
      ...summary(),
      pendingInvoices: 4,
      draftInvoices: 2,
      unpaidByCurrency: null,
      draftByCurrency: null,
    };
    renderPage();
    expect(await screen.findByText('Несплачені рахунки')).toBeInTheDocument();
    const lines = within(screen.getByTestId('kpi-lines')).getAllByText(/./);
    expect(lines.map(l => l.textContent)).toEqual(['Чернетки: 2']);
  });

  // guards: BR-DASH-002
  it('запасний лічильник — зі списку (лише із залишком); суми зі списку не рахуються', async () => {
    invoices = [
      { amount: 100, paidAmount: 100 }, // чернетка, віддзеркалена з оплаченого наряду — боргу 0
      { amount: 300, paidAmount: 120.5 },
      { amount: 50 },
    ];
    renderPage();
    expect(await screen.findByText('Несплачені рахунки')).toBeInTheDocument();
    expect(requested()).toContain('/invoices?statuses=SENT,PARTIALLY_PAID,OVERDUE&limit=200');
    expect(kpi('Несплачені рахунки')).toEqual({ value: '2', trend: '' });
    expect(screen.queryByTestId('kpi-lines')).not.toBeInTheDocument();
  });

  // guards: BR-DASH-003
  it('роль без читання рахунків: unpaidByCurrency null → суми немає, кількість є', async () => {
    role = 'MECHANIC';
    streamData = { ...summary(), pendingInvoices: 4, unpaidByCurrency: null };
    renderPage();
    expect(await screen.findByText('Несплачені рахунки')).toBeInTheDocument();
    expect(kpi('Несплачені рахунки')).toEqual({ value: '4', trend: '' });
    expect(screen.queryByTestId('kpi-lines')).not.toBeInTheDocument();
  });

  // Bug #987: запасне «В роботі» — ті самі статуси, що `activeWo` сервера (IN_PROGRESS + ON_HOLD);
  // список, урізаний `limit=200` (total > items), — не точне число, а «—».
  // Mutation-verify: фільтр лише `IN_PROGRESS` → перший кейс «1» замість «2»; прибрати
  // `!ordersPartial` / `!invoicesPartial` → другий кейс показує «2» / «1» і суму.
  it('запасне «В роботі»: у роботі й на паузі, як лічильник сервера', async () => {
    orders = [
      { status: 'IN_PROGRESS', completedAt: null },
      { status: 'ON_HOLD', completedAt: null },
      { status: 'DRAFT', completedAt: null },
    ];
    streamData = {
      activeWo: null,
      todayRevenue: 0,
      pendingInvoices: null,
      lowStockCount: 0,
      timestamp: 'x',
    };
    renderPage();
    expect(await screen.findByText('В роботі')).toBeInTheDocument();
    expect(kpi('В роботі').value).toBe('2');
  });

  it('запасні лічильники з урізаного списку (total > items) — «—», не часткове число', async () => {
    orders = [
      { status: 'IN_PROGRESS', completedAt: null },
      { status: 'ON_HOLD', completedAt: null },
    ];
    ordersTotal = 878;
    invoices = [{ amount: 100 }];
    invoicesTotal = 878;
    streamData = {
      activeWo: null,
      todayRevenue: 0,
      pendingInvoices: null,
      lowStockCount: 0,
      timestamp: 'x',
    };
    renderPage();
    expect(await screen.findByText('Несплачені рахунки')).toBeInTheDocument();
    // Показникам потрібні наряди й рахунки (календар дашборду шле свої запити окремо).
    await waitFor(() =>
      expect(
        ['/work-orders', '/invoices'].every(pre => requested().some(p => p.startsWith(pre))),
      ).toBe(true),
    );
    expect(kpi('В роботі').value).toBe('—');
    expect(kpi('Несплачені рахунки')).toEqual({ value: '—', trend: '' });
  });

  // guards: BR-RPT-030
  it('виручка й чистий прибуток місяця — з P&L поточного місяця, не з графіка тижня', async () => {
    weekRows = [{ date: kyivToday(), revenue: 111, count: 1 }];
    pnl = pnlOf(25_000, 7_500.5);
    renderPage();
    expect(await screen.findByText('Чистий прибуток за місяць')).toBeInTheDocument();
    const month = kyivToday().slice(0, 7);
    await waitFor(() =>
      expect(requested()).toContain(`/reports/pnl?from=${month}-01&to=${kyivToday()}`),
    );
    await waitFor(() => expect(kpi('Виручка за місяць (без ПДВ)').value).toBe('25 000,00 ₴'));
    expect(kpi('Чистий прибуток за місяць')).toEqual({ value: '7 500,50 ₴', trend: '' });
  });

  // guards: BR-RPT-030
  it('збиток — червона картка; місяць без зарплати — підказка під чистим прибутком', async () => {
    pnl = pnlOf(1000, -250, [kyivToday().slice(0, 7)]);
    renderPage();
    expect(await screen.findByText('Чистий прибуток за місяць')).toBeInTheDocument();
    await waitFor(() =>
      expect(kpi('Чистий прибуток за місяць')).toEqual({
        value: '-250,00 ₴',
        trend: '↓ зарплату не розраховано',
      }),
    );
    expect(screen.getByTestId('kpi-net-profit-month').firstElementChild?.className).toContain(
      'kpi-card-red',
    );
  });
});
