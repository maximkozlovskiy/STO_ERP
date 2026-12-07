'use client';

import { useCallback } from 'react';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { infraKeys } from '@/hooks/api/useInfrastructure';
import { apiFetch } from '@/lib/api-client';
import { setCache, type RefCacheKey } from '@/lib/ref-cache';

/** Вкладка «Інфраструктури» = її endpoint (`/branches`, `/zones`, `/lifts`, `/warehouses`). */
export type InfraKind = 'branches' | 'zones' | 'lifts' | 'warehouses';

export const INFRA_KINDS: readonly InfraKind[] = ['branches', 'zones', 'lifts', 'warehouses'];

/** Спільне в рядках усіх чотирьох довідників. */
export interface InfraRow {
  id: string;
  name: string;
  deletedAt?: string | null;
}

// Порядок ключів для селектів — мітки з namespace infrastructure (zoneType/liftType/…).
export const ZONE_TYPE_KEYS = [
  'MECHANICAL',
  'BODY',
  'TIRE',
  'WASH',
  'ELECTRICAL',
  'OTHER',
] as const;
export const LIFT_TYPE_KEYS = [
  'TWO_POST',
  'FOUR_POST',
  'ALIGNMENT',
  'STENCIL',
  'STAND',
  'PIT',
  'RAMP',
  'OTHER',
] as const;
export const LIFT_STATUS_KEYS = ['ACTIVE', 'MAINTENANCE', 'BROKEN', 'DECOMMISSIONED'] as const;
export const WAREHOUSE_TYPE_KEYS = ['MAIN', 'WORKSHOP', 'TIRE_HOTEL', 'MOBILE'] as const;

/** Чи є ключ у переліку (звужує `string` до літерала переліку). */
export function isKnownKey<K extends string>(keys: readonly K[], value: string): value is K {
  return (keys as readonly string[]).includes(value);
}

const REF_CACHE_KEY: Record<InfraKind, RefCacheKey> = {
  branches: 'cache:branches',
  zones: 'cache:zones',
  lifts: 'cache:lifts',
  warehouses: 'cache:warehouses',
};

/**
 * Список довідника. Ключ — `[...infraKeys.<kind>, showDeleted]`: той самий префікс, що в
 * `useBranches` / `useZones` / …, тож `invalidateQueries(infraKeys.all)` після дії оновлює й
 * селекти інших сторінок. Список без видалених кладемо ще й у ref-cache (офлайн-довідники).
 */
export function useInfraList<T extends InfraRow>(
  kind: InfraKind,
  showDeleted: boolean,
  enabled = true,
) {
  return useQuery<T[]>({
    queryKey: [...infraKeys[kind], showDeleted],
    queryFn: ({ signal }) =>
      apiFetch<T[]>(`/${kind}${showDeleted ? '?showDeleted=true' : ''}`, { signal }).then(d => {
        if (!showDeleted)
          setCache(
            REF_CACHE_KEY[kind],
            d.filter(r => !r.deletedAt),
          );
        return d;
      }),
    enabled,
    staleTime: 5 * 60_000,
    placeholderData: keepPreviousData,
  });
}

/**
 * Скинути кеш усієї інфраструктури після дії (збереження, видалення, «основний склад»). Фонова
 * інвалідація: TanStack сам перезапитує списки й сам тримає їх стан помилки — чекати нічого.
 * `refetchType: 'all'`: у режимі «Показати видалені» список БЕЗ видалених неактивний, а саме його
 * запит пише ref-cache (офлайн-вибір філії / зони / підйомника в картках) — без перечитування кеш
 * лишав би щойно видалений запис до перемикання режиму.
 */
export function useInvalidateInfra(): () => void {
  const qc = useQueryClient();
  return useCallback(() => {
    void qc.invalidateQueries({ queryKey: infraKeys.all, refetchType: 'all' });
  }, [qc]);
}

/** Текст помилки запиту для смуги над таблицею чи у вікні. */
export function errorText(e: unknown, fallback: string): string {
  return e instanceof Error && e.message ? e.message : fallback;
}
