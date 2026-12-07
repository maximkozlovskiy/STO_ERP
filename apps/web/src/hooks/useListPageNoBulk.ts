'use client';

import { useMemo } from 'react';
import { useListPage, type UseListPageOptions } from './useListPage';
import type { ColumnDef } from './useTableColumns';

/**
 * `useListPage` для списку БЕЗ масових дій (реєстри, довідники за стандартом бокової панелі —
 * TECH-DEBT №25): `list` — той самий стан списку, але з вимкненими масовими діями, тож шапка
 * (`ListTableHeader`) і панель масових дій не показують прапорців вибору навіть тоді, коли масові
 * дії увімкнені в налаштуваннях інтерфейсу. `colSpan` — ширина рядка «завантаження / порожньо»:
 * колонки даних + колонка дій рядка (прапорця немає).
 *
 *   const { list, colSpan, detailPanel, panelConfig } = useListPageNoBulk<F>('units', columns);
 *   <PanelListTable list={list} … />
 */
export function useListPageNoBulk<
  TFilters extends Record<string, unknown> = Record<string, unknown>,
>(pageKey: string, columns: ColumnDef[], options?: UseListPageOptions) {
  const listPage = useListPage<TFilters>(pageKey, columns, options);
  const { features, visibleColumns } = listPage;
  const list = useMemo(
    () => ({ ...listPage, features: { ...features, bulkActionsEnabled: false } }),
    [listPage, features],
  );
  return { ...listPage, list, colSpan: visibleColumns.length + 1 };
}
