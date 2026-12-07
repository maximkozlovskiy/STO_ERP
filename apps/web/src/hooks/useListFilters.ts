'use client';

import { useCallback, useState } from 'react';

/** Те, що `useListFilters` бере зі стану списку (`useListPage` / `useListPageNoBulk`). */
export interface ListFiltersHost<F> {
  changeFilter: (apply: () => void) => void;
  filterSetter: <T>(set: (value: T) => void) => (value: T) => void;
  savedFilters: { save: (name: string, filters: F) => { id: string } };
  setActiveSavedFilterId: (id: string | null) => void;
}

/**
 * Фільтри списку одним об'єктом + збережені подання (`SavedFiltersBar`):
 *   · `setField('search')` — обробник поля: нове значення, перша сторінка, подання вже не активне;
 *   · `applyFilter(preset)` — застосувати подання поверх `initial` (поля, яких у поданні немає,
 *     скидаються) і позначити його активним;
 *   · `saveFilter(name)` — зберегти поточні фільтри поданням і позначити його активним;
 *   · `resetFilters()` — повернути `initial` («Скинути фільтри» порожнього списку).
 *
 * `initial` — константа модуля (стабільне посилання).
 *
 *   const { filters, setField, applyFilter, saveFilter } = useListFilters(listPage, EMPTY_FILTERS);
 */
export function useListFilters<F extends Record<string, unknown>>(
  host: ListFiltersHost<F>,
  initial: F,
) {
  const { changeFilter, filterSetter, savedFilters, setActiveSavedFilterId } = host;
  const save = savedFilters.save;
  const [filters, setFilters] = useState<F>(initial);
  const setField = useCallback(
    <K extends keyof F>(key: K) =>
      filterSetter((value: F[K]) => setFilters(f => ({ ...f, [key]: value }))),
    [filterSetter],
  );
  const applyFilter = useCallback(
    (preset: { id: string; filters: F }) => {
      changeFilter(() => setFilters({ ...initial, ...preset.filters }));
      setActiveSavedFilterId(preset.id);
    },
    [changeFilter, setActiveSavedFilterId, initial],
  );
  const saveFilter = useCallback(
    (name: string) => {
      const preset = save(name, filters);
      setActiveSavedFilterId(preset.id);
    },
    [save, filters, setActiveSavedFilterId],
  );
  const resetFilters = useCallback(
    () => changeFilter(() => setFilters(initial)),
    [changeFilter, initial],
  );
  return { filters, setFilters, setField, applyFilter, saveFilter, resetFilters };
}
