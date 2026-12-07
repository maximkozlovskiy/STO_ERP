'use client';

import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Pencil, X, type LucideIcon } from 'lucide-react';
import { apiFetch } from '@/lib/api-client';
import { useListPage } from '@/hooks/useListPage';
import { useSortState } from '@/hooks/useSortState';
import { useConfirm } from '@/hooks/useConfirm';
import { EMPTY_ITEMS } from '@/hooks/api/usePaginatedList';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { ListEmptyState } from '@/components/ui/empty-state';
import { ListLoadError } from '@/components/ui/list-load-error';
import { ListToolbar } from '@/components/ui/list-view-actions';
import { ListTableLayout } from '@/components/ui/list-table-layout';
import { RowDeleteButton } from '@/components/ui/row-delete-button';
import { SavedFiltersBar } from '@/components/ui/saved-filters-bar';
import {
  TableBody,
  TableRow,
  TableCell,
  TableLoadingRow,
  ListTableHeader,
} from '@/components/ui/table';
import { DetailPanel, PanelField, PanelSection } from '@/components/ui/detail-panel';
import {
  buildPanelFields,
  schemaToPanelConfigFields,
  type PanelFieldDef,
} from '@/lib/panel-schema';
import { activateRow } from '@/lib/row-activation';
import { useUrlCard } from '@/lib/url-card';
import { cn } from '@/lib/utils';
import {
  errorText,
  useInfraList,
  useInvalidateInfra,
  type InfraKind,
  type InfraRow,
} from './infra-data';

/** Що отримує вікно (картка) рядка довідника. */
export interface InfraEditorProps<T> {
  open: boolean;
  /** Рядок, відкритий карткою; `null` — створення нового. */
  item: T | null;
  /** Рядок позначено на видалення — картка лише на перегляд (TECH-DEBT №28). */
  readOnly: boolean;
  onClose: () => void;
}

export interface InfraColumn {
  key: string;
  labelKey: string;
}

type Overrides<T> = Partial<Record<Extract<keyof T, string>, (v: unknown, r: T) => ReactNode>>;

interface InfraListTabProps<T extends InfraRow> {
  kind: InfraKind;
  /** Колонки таблиці; `name` рендерить сам список (з позначкою «видалено»). */
  columns: readonly InfraColumn[];
  /** Колонки чисел — підпис праворуч, над числами. */
  rightAligned?: readonly string[];
  /** Пошук за рядком (`q` — уже в нижньому регістрі, без пробілів по краях). */
  matches: (row: T, q: string) => boolean;
  /** Комірка колонки, окрім `name`. */
  renderCell: (row: T, colKey: string) => ReactNode;
  schema: readonly PanelFieldDef<T>[];
  panelOverrides: (row: T) => Overrides<T>;
  panelSubtitle?: (row: T) => string | undefined;
  /** Додаткові дії панелі для рядка, не позначеного на видалення (склад: «Зробити основним»). */
  extraPanelActions?: (row: T) => ReactNode;
  emptyIcon: LucideIcon;
  renderEditor: (props: InfraEditorProps<T>) => ReactNode;
  /** Помилка дії вкладки поза списком (склад: «Зробити основним») — у тій самій смузі. */
  externalError?: string;
  /** Закрити смугу `externalError`. */
  onDismissExternalError?: () => void;
}

interface InfraFilters extends Record<string, unknown> {
  search: string;
}

/** Сортування — порядок сервера; сортованих колонок немає. */
const NO_SORT_KEYS: Partial<Record<string, string>> = {};

/** Масових дій у довідниках немає. */
const NO_BULK = {
  count: 0,
  selected: new Set<string>() as ReadonlySet<string>,
  clear: () => undefined,
  allSelected: false,
  someSelected: false,
  toggleAll: () => undefined,
};

/**
 * Вкладка довідника «Інфраструктура» за стандартом списку з боковою панеллю (TECH-DEBT №25,
 * PATTERNS «Стандарт списку з боковою панеллю»):
 *   · клік / Enter по рядку — `activateRow`: панель увімкнена → показати / сховати панель,
 *     вимкнена → картка (вікно редагування);
 *   · картка — в адресі (`?open=<id>`, `useUrlCard`); створення адреси не має;
 *   · олівець рядка й «Відкрити картку» в панелі — картка; кошик рядка й панелі — позначити на
 *     видалення;
 *   · рядок, позначений на видалення, — панель і картка лише на перегляд (TECH-DEBT №28).
 */
export function InfraListTab<T extends InfraRow>({
  kind,
  columns,
  rightAligned,
  matches,
  renderCell,
  schema,
  panelOverrides,
  panelSubtitle,
  extraPanelActions,
  emptyIcon,
  renderEditor,
  externalError,
  onDismissExternalError,
}: InfraListTabProps<T>) {
  const { t } = useTranslation('infrastructure');
  const { t: tc } = useTranslation('common');

  const columnDefs = useMemo(
    () => columns.map(c => ({ key: c.key, label: t(c.labelKey), defaultVisible: true })),
    [columns, t],
  );
  const columnsDefaultKeysJson = useMemo(() => JSON.stringify(columns.map(c => c.key)), [columns]);
  const listPage = useListPage<InfraFilters>(`infrastructure-${kind}`, columnDefs);
  const {
    showDeleted,
    changeFilter,
    visibleColumns,
    detailPanel,
    panelConfig,
    savedFilters: { saved: savedFilters, save: saveFilter, remove: removeFilter },
    features,
    activeSavedFilterId,
    setActiveSavedFilterId,
  } = listPage;
  // Масових дій немає — прапорців вибору теж (шапка й ширина рядка без них).
  const list = useMemo(
    () => ({ ...listPage, features: { ...features, bulkActionsEnabled: false } }),
    [listPage, features],
  );
  const colSpan = visibleColumns.length + 1;
  const sorting = useSortState('name', 'asc');

  const [search, setSearch] = useState('');
  const q = search.trim().toLowerCase();

  const { data, isLoading: loading, error, refetch } = useInfraList<T>(kind, showDeleted);
  const rows = data ?? (EMPTY_ITEMS as unknown as T[]);
  const filtered = useMemo(() => (q ? rows.filter(r => matches(r, q)) : rows), [rows, q, matches]);

  // ── Бокова панель: вибір за id, тож панель завжди показує свіжий рядок списку ──
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = selectedId ? (filtered.find(r => r.id === selectedId) ?? null) : null;
  useEffect(() => {
    if (!detailPanel.enabled) setSelectedId(null);
  }, [detailPanel.enabled]);
  // Рядок пішов зі списку (пошук, видалення без «видалених») — вибір забуваємо, щоб панель не
  // відкрилась сама, коли рядок повернеться.
  useEffect(() => {
    if (selectedId && !loading && !filtered.some(r => r.id === selectedId)) setSelectedId(null);
  }, [selectedId, filtered, loading]);

  // ── Картка (вікно редагування): `?open=<id>` в адресі; створення — локальний стан ──
  const card = useUrlCard();
  const { open: openCard, close: closeCard } = card;
  const [creating, setCreating] = useState(false);
  const cardItem = card.id ? (rows.find(r => r.id === card.id) ?? null) : null;
  // Під час анімації закриття вікно показує той самий рядок, а не «нове».
  const [lastCardItem, setLastCardItem] = useState<T | null>(null);
  useEffect(() => {
    if (cardItem) setLastCardItem(cardItem);
  }, [cardItem]);
  useEffect(() => {
    if (card.id) setCreating(false);
  }, [card.id]);
  const editorItem = creating ? null : (cardItem ?? lastCardItem);
  const closeEditor = useCallback(() => {
    if (creating) setCreating(false);
    else closeCard();
  }, [creating, closeCard]);
  const openCreate = useCallback(() => {
    if (card.id) closeCard();
    setCreating(true);
  }, [card.id, closeCard]);

  // ── Позначити на видалення ──
  const invalidate = useInvalidateInfra();
  const { confirm, dialogProps } = useConfirm();
  const [actionError, setActionError] = useState('');
  const remove = async (row: T) => {
    if (!(await confirm({ title: t('common.confirmDeleteTitle'), variant: 'destructive' }))) return;
    setActionError('');
    try {
      await apiFetch<void>(`/${kind}/${row.id}`, { method: 'DELETE' });
      invalidate();
    } catch (e: unknown) {
      // «не знайдено» = уже видалено (застарілий кеш чи паралельний запит) — лише оновлюємо список.
      const msg = errorText(e, '');
      if (/не знайдено|not found/i.test(msg)) invalidate();
      else setActionError(msg || t('common.deleteError'));
    }
  };

  // ── Збережені подання (лише пошук) ──
  const applyFilter = useCallback(
    (preset: { id: string; filters: InfraFilters }) => {
      changeFilter(() => setSearch(preset.filters.search ?? ''));
      setActiveSavedFilterId(preset.id);
    },
    [changeFilter, setActiveSavedFilterId],
  );
  const handleSaveFilter = useCallback(
    (name: string) => {
      const preset = saveFilter(name, { search });
      setActiveSavedFilterId(preset.id);
    },
    [saveFilter, search, setActiveSavedFilterId],
  );
  const resetFilters = () => changeFilter(() => setSearch(''));

  const panelTabs = (row: T) => {
    const isDeleted = !!row.deletedAt;
    return [
      {
        key: 'info',
        label: t('panel.tabInfo'),
        content: (
          <div className="space-y-3">
            {isDeleted && <InfraDeletedBanner />}
            {buildPanelFields(row, schema, panelConfig.config, panelOverrides(row)).map(f => (
              <PanelField
                key={f.key}
                fieldKey={f.key}
                label={f.label}
                value={f.value}
                hidden={f.hidden}
              />
            ))}
            <PanelSection title={t('panel.sectionActions')}>
              <div className="flex flex-col gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  className="w-full"
                  onClick={() => openCard(row.id)}
                >
                  {tc('openCard')}
                </Button>
                {!isDeleted && extraPanelActions?.(row)}
                {!isDeleted && (
                  <Button
                    variant="destructive"
                    size="sm"
                    className="w-full"
                    onClick={() => void remove(row)}
                  >
                    {t('actions.markForDeletion')}
                  </Button>
                )}
              </div>
            </PanelSection>
          </div>
        ),
      },
    ];
  };

  return (
    <>
      {features.savedFiltersEnabled && (
        <SavedFiltersBar<InfraFilters>
          saved={savedFilters}
          activeId={activeSavedFilterId}
          onApply={applyFilter}
          onSave={handleSaveFilter}
          onRemove={removeFilter}
          hideSaveButton
        />
      )}

      <ListToolbar
        list={list}
        defaultKeysJson={columnsDefaultKeysJson}
        onSaveFilter={handleSaveFilter}
        onAdd={openCreate}
        addLabel={t(`add.${kind}`)}
        search={[search, setSearch]}
        searchLabel={t('filters.searchPlaceholder')}
      />

      <ListLoadError error={error} onRetry={() => void refetch()} />
      {(actionError || externalError) && (
        <div
          role="alert"
          className="flex items-center justify-between gap-3 text-sm text-destructive-text bg-destructive-subtle border border-destructive/20 rounded-lg px-4 py-2 shrink-0"
        >
          <span>{actionError || externalError}</span>
          <Button
            variant="ghost"
            size="icon-sm"
            title={tc('close')}
            aria-label={tc('close')}
            onClick={() => {
              setActionError('');
              onDismissExternalError?.();
            }}
          >
            <X className="h-4 w-4" />
          </Button>
        </div>
      )}

      <ListTableLayout
        list={list}
        bulk={NO_BULK}
        bulkActions={[]}
        panel={
          <DetailPanel
            open={!!selected && detailPanel.enabled}
            onClose={() => setSelectedId(null)}
            title={selected?.name ?? ''}
            subtitle={selected ? panelSubtitle?.(selected) : undefined}
            tabs={selected ? panelTabs(selected) : undefined}
            configFields={schemaToPanelConfigFields(schema, panelConfig.config)}
            onToggleField={panelConfig.toggleField}
            onReorderFields={panelConfig.reorderFields}
            onReset={panelConfig.reset}
          />
        }
      >
        <ListTableHeader
          list={list}
          sorting={sorting}
          sortKeys={NO_SORT_KEYS}
          rightAligned={rightAligned}
          bulk={NO_BULK}
          selectAllLabel=""
        />
        <TableBody>
          {loading && <TableLoadingRow colSpan={colSpan} className="py-10" />}
          {!loading && !error && filtered.length === 0 && (
            <TableRow>
              <TableCell colSpan={colSpan} className="p-0">
                <ListEmptyState
                  icon={emptyIcon}
                  title={t(`empty.${kind}`)}
                  filtered={!!q}
                  onResetFilters={resetFilters}
                />
              </TableCell>
            </TableRow>
          )}
          {!loading &&
            filtered.map(row => {
              const isDeleted = !!row.deletedAt;
              const isSelected = selectedId === row.id;
              return (
                <TableRow
                  key={row.id}
                  onClick={() =>
                    activateRow({
                      panelEnabled: detailPanel.enabled,
                      isSelected,
                      select: () => setSelectedId(row.id),
                      deselect: () => setSelectedId(null),
                      open: () => openCard(row.id),
                    })
                  }
                  className={cn(
                    'group',
                    isDeleted && 'opacity-60',
                    isSelected && detailPanel.enabled && 'bg-primary/5',
                  )}
                >
                  {visibleColumns.map(col =>
                    col.key === 'name' ? (
                      <TableCell key="name" className="text-[13px] font-medium text-foreground">
                        {row.name}
                        {isDeleted && (
                          <Badge variant="secondary" className="ml-2 text-xs">
                            {t('badge.deleted')}
                          </Badge>
                        )}
                      </TableCell>
                    ) : (
                      renderCell(row, col.key)
                    ),
                  )}
                  <TableCell className="text-right" onClick={e => e.stopPropagation()}>
                    <div className="flex items-center justify-end gap-1">
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        title={isDeleted ? tc('openCard') : tc('edit')}
                        aria-label={isDeleted ? tc('openCard') : tc('edit')}
                        className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100 text-muted-foreground hover:text-foreground"
                        onClick={() => openCard(row.id)}
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </Button>
                      {!isDeleted && (
                        <RowDeleteButton
                          title={t('actions.markForDeletion')}
                          onClick={() => void remove(row)}
                        />
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              );
            })}
        </TableBody>
      </ListTableLayout>

      {renderEditor({
        open: creating || !!cardItem,
        item: editorItem,
        readOnly: !creating && !!editorItem?.deletedAt,
        onClose: closeEditor,
      })}
      <ConfirmDialog {...dialogProps} />
    </>
  );
}

/** Смуга «позначено на видалення — лише перегляд» у панелі й картці рядка довідника. */
export function InfraDeletedBanner({ className }: { className?: string }) {
  const { t } = useTranslation('infrastructure');
  return (
    <div
      role="status"
      data-testid="infra-deleted-banner"
      className={cn(
        'rounded-lg border border-warning/40 bg-warning-subtle px-3 py-2 text-[13px] font-medium text-foreground',
        className,
      )}
    >
      {t('readOnly.banner')}
    </div>
  );
}

/** Смуга помилки збереження всередині картки. */
export function InfraFormError({ message }: { message: string }) {
  if (!message) return null;
  return (
    <div
      role="alert"
      className="mb-3 text-sm text-destructive-text bg-destructive-subtle border border-destructive/20 rounded-lg px-3 py-2"
    >
      {message}
    </div>
  );
}
