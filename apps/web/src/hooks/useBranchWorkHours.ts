'use client';

import { useCallback, useMemo } from 'react';
import { useQueries, useQuery, type QueryClient, type UseQueryResult } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api-client';
import { DEFAULT_WORK_DAYS } from '@sto/shared';
import {
  DEFAULT_WORK_HOURS_WINDOW,
  type WorkHoursWindow,
} from '@/components/ui/work-order/planned-dates';

interface WorkHoursResponse {
  workStartHour: number;
  workEndHour: number;
  /** Робочі дні ISO (1 = пн … 7 = нд); старий сервер поля не віддає. */
  workDays?: unknown;
}

/**
 * Ключі кешу робочих годин: `all` — для скидання після збереження годин філії в налаштуваннях;
 * `null` замість філії — основна філія організації (`GET /settings/work-hours` без `branchId`).
 */
export const workHoursKeys = {
  all: ['settings', 'work-hours'] as const,
  branch: (branchId: string | null) => ['settings', 'work-hours', branchId] as const,
};

function isHours(v: unknown): v is WorkHoursResponse {
  const r = v as WorkHoursResponse | null;
  return (
    !!r &&
    Number.isInteger(r.workStartHour) &&
    Number.isInteger(r.workEndHour) &&
    r.workStartHour >= 0 &&
    r.workEndHour <= 24 &&
    r.workEndHour > r.workStartHour
  );
}

/**
 * Робочі дні з відповіді: цілі 1..7 без повторів. Поля немає, воно не масив чи в ньому жодного
 * валідного дня — пн–пт (`DEFAULT_WORK_DAYS`), як сервер (BR-CAL-016).
 */
function parseWorkDays(raw: unknown): readonly number[] {
  if (!Array.isArray(raw)) return DEFAULT_WORK_DAYS;
  const days = [
    ...new Set(raw.filter((d): d is number => Number.isInteger(d) && d >= 1 && d <= 7)),
  ].sort((a, b) => a - b);
  return days.length > 0 ? days : DEFAULT_WORK_DAYS;
}

async function fetchWorkHours(
  branchId: string | null,
  signal: AbortSignal,
): Promise<WorkHoursWindow> {
  const query = branchId ? `?branchId=${encodeURIComponent(branchId)}` : '';
  const r = await apiFetch<unknown>(`/settings/work-hours${query}`, { signal });
  if (!isHours(r)) return DEFAULT_WORK_HOURS_WINDOW;
  return {
    startHour: r.workStartHour,
    endHour: r.workEndHour,
    workDays: parseWorkDays(r.workDays),
  };
}

/**
 * Робочі години й дні філії поза рендером — обробник перетягування запису (BR-CAL-020): той самий
 * кеш і запит, що й `useBranchWorkHoursQuery`; `branchId` порожній — основна філія. До відповіді
 * нічого не показується, тож при збої — типові 09–18, пн–пт, як на сервері.
 */
export function fetchBranchWorkHours(
  queryClient: QueryClient,
  branchId: string | null | undefined,
): Promise<WorkHoursWindow> {
  const key = branchId || null;
  return queryClient
    .fetchQuery({
      queryKey: workHoursKeys.branch(key),
      queryFn: ({ signal }) => fetchWorkHours(key, signal),
      staleTime: 60_000,
    })
    .catch(() => DEFAULT_WORK_HOURS_WINDOW);
}

/**
 * Робочі години й дні філії, як їх віддав сервер; `null` — ще не завантажено, запит вимкнено чи він
 * упав. Для місць, де до відповіді краще взяти ІНШІ години, а не типові: форма запису календаря
 * рахує за годинами основної філії, доки не прочитано години філії підйомника (BR-CAL-017).
 */
export function useBranchWorkHoursQuery(
  branchId: string | null | undefined,
  { mainBranch = false, enabled = true }: { mainBranch?: boolean; enabled?: boolean } = {},
): WorkHoursWindow | null {
  const key = branchId || null;
  const { data } = useQuery({
    queryKey: workHoursKeys.branch(key),
    queryFn: ({ signal }) => fetchWorkHours(key, signal),
    // `enabled: false` — роль без доступу до сторінки, що показує години (дашборд, Bug #879).
    enabled: enabled && (key !== null || mainBranch),
    staleTime: 60_000,
  });
  return data ?? null;
}

/**
 * Робочі години й робочі дні філії для пікера планових дат наряду й автокінця (BR-WO-019) і сітки
 * календаря — той самий `GET /settings/work-hours`, що й сервер, який перевіряє дати й ділить
 * запис на дні (вихідні — BR-CAL-016).
 * `branchId` порожній: `mainBranch` — години основної філії (сітка календаря), інакше — типові
 * 09–18, пн–пт без запиту (картка наряду, доки філію не обрано). Доки не завантажено чи при збої —
 * типові 09–18, пн–пт, як на сервері. Години змінюються рідко (сервер тримає їх у кеші 60 с) —
 * одне читання на хвилину на філію, а не на кожне відкриття картки.
 */
export function useBranchWorkHours(
  branchId: string | null | undefined,
  opts: { mainBranch?: boolean; enabled?: boolean } = {},
): WorkHoursWindow {
  return useBranchWorkHoursQuery(branchId, opts) ?? DEFAULT_WORK_HOURS_WINDOW;
}

/**
 * Робочі години кількох філій — той самий кеш і запит, що й `useBranchWorkHoursQuery`, по запиту на
 * філію. У мапі лише ті, що вже прочитано; решту місце виклику бере за своїми запасними годинами
 * («N год з M» у «Дні» — за годинами основної філії, BR-CAL-011).
 */
export function useBranchesWorkHours(
  branchIds: readonly string[],
): ReadonlyMap<string, WorkHoursWindow> {
  const ids = useMemo(() => [...new Set(branchIds)].sort(), [branchIds]);
  // `combine` — стабільним посиланням: вбудований TanStack викликає щорендер, а `replaceEqualDeep`
  // `Map` не порівнює (лише масиви й прості об'єкти) — нова мапа щорендеру перераховувала б усе,
  // що від неї залежить (`loadByLift` у «Дні»).
  const combine = useCallback(
    (results: UseQueryResult<WorkHoursWindow>[]): ReadonlyMap<string, WorkHoursWindow> => {
      const map = new Map<string, WorkHoursWindow>();
      results.forEach((r, i) => {
        const id = ids[i];
        if (id && r.data) map.set(id, r.data);
      });
      return map;
    },
    [ids],
  );
  return useQueries({
    queries: ids.map(id => ({
      queryKey: workHoursKeys.branch(id),
      queryFn: ({ signal }: { signal: AbortSignal }) => fetchWorkHours(id, signal),
      staleTime: 60_000,
    })),
    combine,
  });
}
