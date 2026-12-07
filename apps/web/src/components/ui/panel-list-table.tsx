'use client';

import type { ComponentProps, ReactNode } from 'react';
import { ListTableLayout } from './list-table-layout';
import { RowActionsMenu, type RowMenuAction } from './row-actions-menu';
import { ListTableHeader, TableBody, TableCell, TableLoadingRow, TableRow } from './table';

/** Порожній масовий вибір — для списку без масових дій (прапорців вибору немає). */
export const NO_BULK_SELECTION = {
  count: 0,
  selected: new Set<string>() as ReadonlySet<string>,
  clear: () => undefined,
  allSelected: false,
  someSelected: false,
  toggleAll: () => undefined,
};

/** Колонок, сортованих на сервері, немає — порядок задає сервер (чи сторінка). */
export const NO_SORT_KEYS: Readonly<Partial<Record<string, string>>> = {};

type HeaderProps = ComponentProps<typeof ListTableHeader>;

interface PanelListTableProps {
  /** Стан списку без масових дій — `list` із `useListPageNoBulk`. */
  list: HeaderProps['list'];
  /** Сортування (`useSortState()`). */
  sorting: HeaderProps['sorting'];
  /** Колонка → поле сортування; типово сортованих колонок немає. */
  sortKeys?: HeaderProps['sortKeys'];
  /** Колонки чисел/сум — підпис праворуч, над числами. */
  rightAligned?: readonly string[];
  /** Заголовок колонки дій рядка (лічильник «активних / в архіві»); типово порожній. */
  actionsHead?: ReactNode;
  /** Бокова панель вибраного рядка (`SchemaDetailPanel` / `DetailPanel`). */
  panel: ReactNode;
  /** Список вантажиться — рядок зі спінером замість рядків даних. */
  loading: boolean;
  /**
   * Вміст рядка «порожньо» (зазвичай `ListEmptyState`) — на всю ширину таблиці; `false` / `null`
   * — рядка немає. Показується лише після завантаження.
   */
  empty?: ReactNode;
  /** Класи рядка «завантаження» (типово `py-10`). */
  loadingClassName?: string;
  /** Рядки даних — рендеряться лише після завантаження. */
  children: ReactNode;
}

/**
 * Таблиця списку з боковою панеллю й без масових дій (стандарт TECH-DEBT №25,
 * `docs/PATTERNS.md`): каркас `ListTableLayout`, шапка `ListTableHeader` без прапорців вибору,
 * рядки «завантаження» і «порожньо» на всю ширину (колонки даних + колонка дій рядка).
 * Сторінка передає лише панель, стан порожнього списку й рядки.
 *
 *   <PanelListTable list={list} sorting={sorting} loading={loading} panel={<SchemaDetailPanel …/>}
 *     empty={!error && rows.length === 0 && <ListEmptyState … />}>
 *     {rows.map(r => <TableRow …/>)}
 *   </PanelListTable>
 */
export function PanelListTable({
  list,
  sorting,
  sortKeys = NO_SORT_KEYS,
  rightAligned,
  actionsHead,
  panel,
  loading,
  empty,
  loadingClassName = 'py-10',
  children,
}: PanelListTableProps) {
  const colSpan = list.visibleColumns.length + 1;
  return (
    <ListTableLayout list={list} bulk={NO_BULK_SELECTION} bulkActions={[]} panel={panel}>
      <ListTableHeader
        list={list}
        sorting={sorting}
        sortKeys={sortKeys}
        {...(rightAligned ? { rightAligned } : {})}
        bulk={NO_BULK_SELECTION}
        selectAllLabel=""
        {...(actionsHead ? { actionsHead } : {})}
      />
      <TableBody>
        {loading && <TableLoadingRow colSpan={colSpan} className={loadingClassName} />}
        {!loading && empty && (
          <TableRow>
            <TableCell colSpan={colSpan} className="p-0">
              {empty}
            </TableCell>
          </TableRow>
        )}
        {!loading && children}
      </TableBody>
    </ListTableLayout>
  );
}

/**
 * Остання комірка рядка — меню «⋯» з діями рядка (ті самі дії, що в секції «Дії» панелі). Клік
 * по меню не вибирає рядок і не відкриває картку.
 */
export function RowActionsCell({ actions }: { actions: RowMenuAction[] }) {
  return (
    <TableCell className="text-right" onClick={e => e.stopPropagation()}>
      <RowActionsMenu actions={actions} />
    </TableCell>
  );
}
