import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api-client';
import { kyivToday } from '@/lib/format';
import type { ApiSchema } from '@sto/shared';

// kyivWeekStart needs its own formatter; kyivToday is from lib/format
const KYIV_YMD = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Kyiv' });
function kyivWeekStart() {
  return KYIV_YMD.format(new Date(Date.now() - 6 * 86_400_000));
}

export const dashboardKeys = {
  all: ['dashboard-data'] as const,
  orders: () => ['dashboard-data', 'orders'] as const,
  lowStock: () => ['dashboard-data', 'low-stock'] as const,
  invoices: () => ['dashboard-data', 'invoices'] as const,
  revenue: (weekStart: string, today: string) =>
    ['dashboard-data', 'revenue', weekStart, today] as const,
  maintenance: () => ['dashboard-data', 'maintenance'] as const,
  pnl: (monthStart: string, today: string) => ['dashboard-data', 'pnl', monthStart, today] as const,
};

const OPTS = { staleTime: 60_000, gcTime: 5 * 60_000 } as const;

/**
 * Хто читає списки, з яких дашборд рахує показники, — дзеркало `@Roles` їхніх ендпоінтів (Bug #879;
 * збіг стереже `useDashboardData.roles.test.ts`). Ролі поза списком запиту не шлють: 403 давав банер
 * помилки й порожній дашборд механіку й приймальні. Лічильники всім ролям віддає
 * `GET /dashboard/summary` (`useDashboardStream`).
 */
export const DASHBOARD_READ_ROLES = {
  /** `GET /work-orders` */
  orders: ['OWNER', 'ADMIN', 'RECEPTIONIST', 'MECHANIC', 'ACCOUNTANT'],
  /** `GET /stock-items/low` */
  lowStock: ['OWNER', 'ADMIN', 'STOREKEEPER'],
  /** `GET /invoices` */
  invoices: ['OWNER', 'ADMIN', 'ACCOUNTANT', 'RECEPTIONIST'],
  /** `GET /reports/revenue` і `GET /reports/pnl` (KPI місяця, BR-RPT-030) — ті самі ролі */
  revenue: ['OWNER', 'ADMIN', 'ACCOUNTANT'],
  /** `GET /maintenance-schedules/upcoming` */
  maintenance: ['OWNER', 'ADMIN', 'RECEPTIONIST'],
  /** `GET /calendar/slots` (і `GET /lifts`) — підсумки місяця календаря (BR-CAL-013) */
  calendar: ['OWNER', 'ADMIN', 'RECEPTIONIST', 'MECHANIC'],
} as const satisfies Record<string, readonly string[]>;

export type DashboardAccess = Record<keyof typeof DASHBOARD_READ_ROLES, boolean>;

/** Які списки дашборда роль може читати; без ролі (до входу) — жодного. */
export function dashboardAccess(role: string | null | undefined): DashboardAccess {
  const can = (roles: readonly string[]) => !!role && roles.includes(role);
  return {
    orders: can(DASHBOARD_READ_ROLES.orders),
    lowStock: can(DASHBOARD_READ_ROLES.lowStock),
    invoices: can(DASHBOARD_READ_ROLES.invoices),
    revenue: can(DASHBOARD_READ_ROLES.revenue),
    maintenance: can(DASHBOARD_READ_ROLES.maintenance),
    calendar: can(DASHBOARD_READ_ROLES.calendar),
  };
}

export function useDashboardOrders(enabled: boolean) {
  return useQuery({
    queryKey: dashboardKeys.orders(),
    queryFn: ({ signal }) => apiFetch('/work-orders?limit=200', { signal }),
    enabled,
    ...OPTS,
  });
}

export function useDashboardLowStock(enabled: boolean) {
  return useQuery({
    queryKey: dashboardKeys.lowStock(),
    queryFn: ({ signal }) => apiFetch('/stock-items/low', { signal }),
    enabled,
    ...OPTS,
  });
}

/**
 * Неоплачені рахунки для запасного шляху дашборда — ті самі статуси, що рахує сервер
 * (`GET /dashboard/summary`, Bug #854): лише `SENT` губив частково оплачені й прострочені
 * (TECH-DEBT §10 п. 26). Чернетки — окремо (BR-DASH-002, 2026-12-05), у запасний лічильник не входять.
 * Одна адреса для хука й prefetch у `TopShell` — ключ кешу спільний.
 */
export const DASHBOARD_INVOICES_URL = '/invoices?statuses=SENT,PARTIALLY_PAID,OVERDUE&limit=200';

export function useDashboardInvoices(enabled: boolean) {
  return useQuery({
    queryKey: dashboardKeys.invoices(),
    queryFn: ({ signal }) => apiFetch(DASHBOARD_INVOICES_URL, { signal }),
    enabled,
    ...OPTS,
  });
}

export function useDashboardRevenue(enabled: boolean) {
  const today = kyivToday();
  const weekStart = kyivWeekStart();
  return useQuery({
    queryKey: dashboardKeys.revenue(weekStart, today),
    queryFn: ({ signal }) => apiFetch(`/reports/revenue?from=${weekStart}&to=${today}`, { signal }),
    enabled,
    ...OPTS,
  });
}

/**
 * P&L поточного київського місяця (BR-RPT-030): KPI «Виручка за місяць (без ПДВ)» і «Чистий прибуток
 * за місяць». Доступ — `access.revenue` (ті самі ролі, що `GET /reports/pnl`).
 */
export function useDashboardPnl(enabled: boolean) {
  const today = kyivToday();
  const monthStart = `${today.slice(0, 7)}-01`;
  return useQuery<ApiSchema<'PnlReportDto'>>({
    queryKey: dashboardKeys.pnl(monthStart, today),
    queryFn: ({ signal }) => apiFetch(`/reports/pnl?from=${monthStart}&to=${today}`, { signal }),
    enabled,
    ...OPTS,
  });
}

export function useDashboardMaintenance(enabled: boolean) {
  return useQuery({
    queryKey: dashboardKeys.maintenance(),
    queryFn: ({ signal }) => apiFetch('/maintenance-schedules/upcoming?days=30', { signal }),
    enabled,
    ...OPTS,
  });
}
