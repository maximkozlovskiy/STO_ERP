'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Plus, X, type LucideIcon } from 'lucide-react';
import { apiFetch } from '@/lib/api-client';
import { useConfirm } from '@/hooks/useConfirm';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { TableColumnsDropdown } from '@/components/ui/columns-dropdown';
import { PanelField } from '@/components/ui/detail-panel';
import { DetailPanelToggle } from '@/components/ui/detail-panel-toggle';
import { ListEmptyState } from '@/components/ui/empty-state';
import { ListLoadError } from '@/components/ui/list-load-error';
import { ListSearchInput } from '@/components/ui/list-search-input';
import { ListFiltersRow } from '@/components/ui/list-toolbar';
import { PanelListTable, RowActionsCell } from '@/components/ui/panel-list-table';
import type { RowMenuAction } from '@/components/ui/row-actions-menu';
import { PanelActionsSection, SchemaDetailPanel } from '@/components/ui/schema-detail-panel';
import { TableCell, TableRow } from '@/components/ui/table';
import { useListPageNoBulk } from '@/hooks/useListPageNoBulk';
import { useSelectedRowId } from '@/hooks/useSelectedRowId';
import { useSortState } from '@/hooks/useSortState';
import { useTranslatedColumns } from '@/hooks/useTranslatedColumns';
import { buildPanelFields, type PanelFieldDef } from '@/lib/panel-schema';
import { useUrlCard } from '@/lib/url-card';
import { cn } from '@/lib/utils';

/** Колонка довідника: ключ і ключ перекладу підпису (простір `ndi`). */
export interface DirectoryColumn {
  key: string;
  labelKey: string;
}

const errText = (e: unknown, fallback: string) =>
  e instanceof Error && e.message ? e.message : fallback;

/**
 * Рядки довідника з сервера: завантаження з `AbortSignal` (відповідь розмонтованої вкладки не
 * пишеться в стан), помилка завантаження окремо від помилки дії (`actionError` — смуга над
 * списком), `reload` — «Повторити». `initial` — рядки з кешу (`ref-cache`): видні одразу, без
 * рядка «завантаження». Відповіді збереження зливаються в рядок (`mergeRow`): поле, якого немає у
 * відповіді PATCH (`inUse` ставки ПДВ), лишається.
 */
export function useDirectoryRows<T extends { id: string }>(
  load: (signal: AbortSignal) => Promise<T[]>,
  initial?: () => T[] | null,
) {
  const [rows, setRows] = useState<T[]>(() => initial?.() ?? []);
  const [loading, setLoading] = useState(rows.length === 0);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [actionError, setActionError] = useState('');
  const [reloadKey, setReloadKey] = useState(0);
  const reload = useCallback(() => setReloadKey(k => k + 1), []);
  // Функція завантаження — з останнього рендеру; перезапуск — лише за `reload`.
  const loadRef = useRef(load);
  useEffect(() => {
    loadRef.current = load;
  });

  useEffect(() => {
    const controller = new AbortController();
    setLoadError(null);
    loadRef
      .current(controller.signal)
      .then(next => {
        if (!controller.signal.aborted) setRows(next);
      })
      .catch((e: unknown) => {
        if (!controller.signal.aborted) setLoadError(e);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [reloadKey]);

  const mergeRow = useCallback(
    (updated: T) =>
      setRows(prev => prev.map(r => (r.id === updated.id ? { ...r, ...updated } : r))),
    [],
  );
  const appendRows = useCallback((created: T[]) => {
    if (created.length > 0) setRows(prev => [...prev, ...created]);
  }, []);
  const dropRow = useCallback((id: string) => setRows(prev => prev.filter(r => r.id !== id)), []);

  return {
    rows,
    setRows,
    loading,
    loadError,
    reload,
    actionError,
    setActionError,
    mergeRow,
    appendRows,
    dropRow,
  };
}

type DirectoryRows<T extends { id: string }> = ReturnType<typeof useDirectoryRows<T>>;

/**
 * «Увімкнути / Вимкнути» запису довідника (`PATCH <url> { isActive }`): одна дія за раз,
 * відповідь — у рядок, відмова — у смугу помилки. `action(row)` — пункт меню «⋯» і кнопка панелі.
 */
export function useActiveToggle<T extends { id: string; isActive: boolean }>(
  urlOf: (row: T) => string,
  dir: DirectoryRows<T>,
) {
  const { t } = useTranslation('ndi');
  const [togglingId, setTogglingId] = useState<string | null>(null);
  // Ref, а не стан: два кліки в одному кадрі бачать той самий застарілий `togglingId`.
  const inFlight = useRef(false);
  const { mergeRow, setActionError } = dir;

  const toggle = async (row: T) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setActionError('');
    setTogglingId(row.id);
    try {
      mergeRow(
        await apiFetch<T>(urlOf(row), {
          method: 'PATCH',
          body: JSON.stringify({ isActive: !row.isActive }),
        }),
      );
    } catch (e: unknown) {
      setActionError(errText(e, t('common.error')));
    } finally {
      inFlight.current = false;
      setTogglingId(null);
    }
  };
  const action = (row: T): RowMenuAction => ({
    key: 'toggle',
    label: row.isActive ? t('list.deactivate') : t('list.activate'),
    onSelect: () => void toggle(row),
  });
  const isBusy = (row: T, a: RowMenuAction) => a.key === 'toggle' && togglingId === row.id;

  return { togglingId, toggle, action, isBusy };
}

/**
 * «Видалити» запису довідника: підтвердження (`ConfirmDialog` з `dialogProps` рендерить вкладка) →
 * `DELETE <url>` → рядок зникає зі списку; відмова сервера — у смугу помилки.
 */
export function useConfirmedDelete<T extends { id: string }>(
  confirmTitle: string,
  urlOf: (row: T) => string,
  dir: DirectoryRows<T>,
) {
  const { t } = useTranslation('ndi');
  const { confirm, dialogProps } = useConfirm();
  const { dropRow, setActionError } = dir;
  const remove = async (row: T) => {
    if (!(await confirm({ title: confirmTitle, variant: 'destructive' }))) return;
    setActionError('');
    try {
      await apiFetch(urlOf(row), { method: 'DELETE' });
      dropRow(row.id);
    } catch (e: unknown) {
      setActionError(errText(e, t('common.error')));
    }
  };
  return { remove: (row: T) => void remove(row), dialogProps };
}

/** Що бачить картка (вікно правки / створення) довідника. */
export interface DirectoryCardSlot<T> {
  /** Картка наявного рядка відкрита (`?open=<id>`). */
  editOpen: boolean;
  /** Рядок картки; під час анімації закриття — той самий рядок, а не «новий». */
  editItem: T | null;
  /** Відкрите вікно створення (адреси не має). */
  creating: boolean;
  /** Закрити картку чи вікно створення. */
  close: () => void;
}

type PanelOverrides<T> = Partial<
  Record<Extract<keyof T, string>, (value: unknown, row: T) => ReactNode>
>;

interface NdiDirectoryListProps<T extends { id: string }> {
  /** Ключ сторінки: колонки, тогл панелі (`sto_detail_panel_<pageKey>`), налаштування полів. */
  pageKey: string;
  columns: readonly DirectoryColumn[];
  /** Колонки чисел — праворуч. */
  rightAligned?: readonly string[];
  /** Усі рядки довідника (стабільний масив: стан сторінки). */
  rows: readonly T[];
  loading: boolean;
  loadError: unknown;
  onRetry: () => void;
  /** Помилка останньої дії (зберегти, видалити, увімкнути) — смуга над списком. */
  actionError?: string;
  onDismissError?: () => void;
  /** Тексти рядка, за якими шукає пошук (функція рівня модуля — стабільна). */
  searchText: (row: T) => ReadonlyArray<string | null | undefined>;
  /** Комірка колонки `key` рядка (`TableCell`). */
  renderCell: (row: T, key: string) => ReactNode;
  /** Поля панелі — лише зі схеми (`lib/panel-schemas/*`). */
  schema: readonly PanelFieldDef<T>[];
  panelOverrides?: (row: T) => PanelOverrides<T>;
  panelTitle: (row: T) => string;
  panelSubtitle?: (row: T) => string | undefined;
  /** Пояснення над полями панелі (системний запис тощо). */
  panelNote?: (row: T) => ReactNode;
  /** Дії рядка між «Редагувати» (картка) і «Видалити»: увімкнути / вимкнути тощо. */
  extraActions?: (row: T) => RowMenuAction[];
  /** «Видалити» (з підтвердженням — його показує вкладка); немає — дії немає. */
  onDelete?: (row: T) => void;
  /** Рядок можна видалити (системний — ні); типово — так. */
  canDelete?: (row: T) => boolean;
  /** Дія рядка зараз виконується — кнопка панелі зі спінером. */
  isBusy?: (row: T, action: RowMenuAction) => boolean;
  /** Додаткові класи рядка (вимкнений запис — блідіший). */
  rowClassName?: (row: T) => string | false | undefined;
  /** Кнопки перед «Додати» («З шаблону»). */
  toolbar?: ReactNode;
  addLabel: string;
  emptyIcon: LucideIcon;
  emptyTitle: string;
  /** Блок над рядком фільтрів (налаштування автозавантаження курсів). */
  above?: ReactNode;
  /** Вікна правки й створення вкладки. */
  renderCard: (slot: DirectoryCardSlot<T>) => ReactNode;
  /**
   * Лише перегляд (роль без права змінювати довідник — сервер відповів би 403): ні «Додати», ні
   * дій рядка, ні картки; рядки видно в таблиці й у панелі.
   */
  readOnly?: boolean;
}

/**
 * Картка довідника: наявний рядок — в адресі (`?open=<id>`, `useUrlCard`: посилання, «Назад»),
 * створення — локальний стан (адреси не має). Поки вікно закривається з анімацією, воно показує
 * той самий рядок, а не «новий» (`shownItem` пам'ятає останній відкритий).
 */
function useDirectoryCard<T extends { id: string }>(rows: readonly T[]) {
  const { id: openId, open: openCard, close: closeUrl } = useUrlCard();
  const [creating, setCreating] = useState(false);
  const openItem = openId === null ? null : (rows.find(r => r.id === openId) ?? null);
  const [shownItem, setShownItem] = useState<T | null>(null);
  useEffect(() => {
    if (openItem !== null) setShownItem(openItem);
  }, [openItem]);
  // Відкрили наявний рядок (посилання, «Назад») — вікно створення поступається йому.
  useEffect(() => {
    if (openId !== null) setCreating(false);
  }, [openId]);

  const close = useCallback(
    () => (creating ? setCreating(false) : closeUrl()),
    [creating, closeUrl],
  );
  const openCreate = () => {
    if (openId !== null) closeUrl();
    setCreating(true);
  };
  const slot: DirectoryCardSlot<T> = {
    editOpen: openItem !== null,
    editItem: creating ? null : (openItem ?? shownItem),
    creating,
    close,
  };
  return { openCard, openCreate, slot };
}

/**
 * Довідник НДІ за стандартом списку з боковою панеллю (TECH-DEBT №25, `docs/PATTERNS.md`):
 *   · таблиця з пошуком, налаштуванням колонок і тоглом панелі;
 *   · клік / Enter по рядку — `activateRow`: панель увімкнена → показати / сховати панель,
 *     вимкнена → картка (вікно правки);
 *   · картка — в адресі (`?tab=…&open=<id>`, `useUrlCard`); створення адреси не має;
 *   · меню «⋯» рядка = секція «Дії» панелі: «Редагувати» (картка), дії вкладки, «Видалити».
 * Записи, позначені на видалення, сервер у ці довідники не віддає — перегляду видалених немає.
 */
export function NdiDirectoryList<T extends { id: string }>({
  pageKey,
  columns,
  rightAligned,
  rows,
  loading,
  loadError,
  onRetry,
  actionError,
  onDismissError,
  searchText,
  renderCell,
  schema,
  panelOverrides,
  panelTitle,
  panelSubtitle,
  panelNote,
  extraActions,
  onDelete,
  canDelete,
  isBusy,
  rowClassName,
  toolbar,
  addLabel,
  emptyIcon,
  emptyTitle,
  above,
  renderCard,
  readOnly = false,
}: NdiDirectoryListProps<T>) {
  const { t } = useTranslation('ndi');
  const { t: tc } = useTranslation('common');

  const columnDefs = useTranslatedColumns(columns, t);
  const listPage = useListPageNoBulk(pageKey, columnDefs);
  const { list, visibleColumns, detailPanel, panelConfig } = listPage;
  // Порядок задає сервер; сортованих колонок немає.
  const sorting = useSortState('name', 'asc');
  const defaultKeysJson = useMemo(() => JSON.stringify(columns.map(c => c.key)), [columns]);

  const [search, setSearch] = useState('');
  const needle = search.trim().toLowerCase();
  const visibleRows = useMemo(() => {
    if (!needle) return rows;
    const hit = (v: string | null | undefined) => !!v && v.toLowerCase().includes(needle);
    return rows.filter(r => searchText(r).some(hit));
  }, [rows, needle, searchText]);

  // ── Бокова панель: вибір за id — панель показує свіжий рядок (після правки — нові дані).
  // Рядок пішов зі списку (пошук, видалення) — вибір забувається.
  const panelOn = detailPanel.enabled;
  const rowSelection = useSelectedRowId(visibleRows, { panelEnabled: panelOn, loading });
  const { selected, deselect } = rowSelection;

  const cardState = useDirectoryCard(rows);
  const { openCard } = cardState;

  /** Дії рядка — однакові в меню «⋯» і в секції «Дії» панелі. */
  const actionsFor = (r: T): RowMenuAction[] => (readOnly ? [] : editActions(r));
  const editActions = (r: T): RowMenuAction[] => [
    { key: 'edit', label: tc('edit'), onSelect: () => openCard(r.id) },
    ...(extraActions?.(r) ?? []),
    ...(onDelete && (canDelete?.(r) ?? true)
      ? [{ key: 'delete', label: tc('delete'), destructive: true, onSelect: () => onDelete(r) }]
      : []),
  ];

  const panelTabs = (r: T) => [
    {
      key: 'info',
      label: tc('refList.tabInfo'),
      content: (
        <div className="space-y-3">
          {panelNote?.(r)}
          {buildPanelFields(r, schema, panelConfig.config, panelOverrides?.(r)).map(f => (
            <PanelField
              key={f.key}
              fieldKey={f.key}
              label={f.label}
              value={f.value}
              hidden={f.hidden}
            />
          ))}
          <PanelActionsSection
            title={tc('actions')}
            actions={actionsFor(r)}
            isBusy={a => isBusy?.(r, a) ?? false}
          />
        </div>
      ),
    },
  ];

  return (
    <div className="flex flex-col flex-1 min-h-0 gap-3">
      {above}

      <ListFiltersRow
        actions={
          <>
            <TableColumnsDropdown table={listPage.tableColumns} defaultKeysJson={defaultKeysJson} />
            <DetailPanelToggle enabled={detailPanel.enabled} onToggle={detailPanel.toggle} />
            {!readOnly && toolbar}
            {!readOnly && (
              <Button leftIcon={<Plus className="h-4 w-4" />} onClick={cardState.openCreate}>
                {addLabel}
              </Button>
            )}
          </>
        }
      >
        <ListSearchInput value={search} onChange={setSearch} label={tc('searchPlaceholder')} />
      </ListFiltersRow>

      <ListLoadError error={loadError} onRetry={onRetry} className="shrink-0" />
      {actionError && (
        <div
          role="alert"
          className="flex items-center justify-between gap-3 text-sm text-destructive-text bg-destructive-subtle border border-destructive-border rounded-lg px-4 py-2 shrink-0"
        >
          <span>{actionError}</span>
          {onDismissError && (
            <Button
              variant="ghost"
              size="icon-sm"
              title={tc('close')}
              aria-label={tc('close')}
              onClick={onDismissError}
            >
              <X className="h-4 w-4" />
            </Button>
          )}
        </div>
      )}

      <PanelListTable
        list={list}
        sorting={sorting}
        {...(rightAligned ? { rightAligned } : {})}
        loading={loading}
        empty={
          !loadError &&
          visibleRows.length === 0 && (
            <ListEmptyState
              withoutDates
              icon={emptyIcon}
              title={needle ? tc('nothingFound') : emptyTitle}
              filtered={!!needle}
              onResetFilters={() => setSearch('')}
            />
          )
        }
        panel={
          <SchemaDetailPanel
            open={!!selected && panelOn}
            onClose={deselect}
            title={selected ? panelTitle(selected) : ''}
            subtitle={selected ? panelSubtitle?.(selected) : undefined}
            tabs={selected ? panelTabs(selected) : undefined}
            schema={schema}
            panelConfig={panelConfig}
          />
        }
      >
        {visibleRows.map(r => (
          <TableRow
            key={r.id}
            onClick={() => rowSelection.activate(r.id, readOnly ? undefined : () => openCard(r.id))}
            className={cn(
              'group',
              rowClassName?.(r),
              panelOn && rowSelection.selectedId === r.id && 'bg-primary/5',
            )}
          >
            {visibleColumns.map(col => renderCell(r, col.key))}
            <RowActionsCell actions={actionsFor(r)} />
          </TableRow>
        ))}
      </PanelListTable>

      {!readOnly && renderCard(cardState.slot)}
    </div>
  );
}

/** Підпис «так / ні» прапорця в панелі довідника. */
export function useYesNo() {
  const { t: tc } = useTranslation('common');
  return useCallback((v: unknown) => (v ? tc('yes') : tc('no')), [tc]);
}

/** Стан запису в панелі: «Активний» / «Вимкнений». */
export function ActiveBadge({ active }: { active: boolean }) {
  const { t } = useTranslation('ndi');
  return (
    <Badge variant={active ? 'success' : 'secondary'}>
      {active ? t('list.active') : t('list.inactive')}
    </Badge>
  );
}

/**
 * Комірка «Стан» з перемикачем: швидке вмикання без меню «⋯». Перемикач — елемент рядка: клік по
 * ньому не вибирає рядок і не відкриває картку.
 */
export function ActiveSwitchCell({
  active,
  busy,
  label,
  onToggle,
}: {
  active: boolean;
  busy: boolean;
  /** Підпис для читача екрана («Активний: Готівка»). */
  label: string;
  onToggle: () => void;
}) {
  return (
    <TableCell onClick={e => e.stopPropagation()}>
      <button
        type="button"
        onClick={onToggle}
        disabled={busy}
        role="switch"
        aria-checked={active}
        aria-label={label}
        className={cn(
          'relative inline-flex h-5 w-9 rounded-full transition-colors',
          active ? 'bg-primary' : 'bg-border',
        )}
      >
        <span
          className={cn(
            'inline-block h-4 w-4 rounded-full bg-surface shadow transform transition-transform mt-0.5',
            active ? 'translate-x-4' : 'translate-x-0.5',
          )}
        />
      </button>
    </TableCell>
  );
}
