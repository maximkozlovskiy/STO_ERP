'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Eye, Pencil, RotateCcw, Tag, X } from 'lucide-react';
import { apiFetch } from '@/lib/api-client';
import type { RefCacheKey } from '@/lib/ref-cache';
import { useListPage } from '@/hooks/useListPage';
import { useSortState } from '@/hooks/useSortState';
import { useConfirm } from '@/hooks/useConfirm';
import { useDeletableRefList } from '@/hooks/useDeletableRefList';
import { useRemoveRestore } from '@/hooks/useRemoveRestore';
import { buildPanelFields, schemaToPanelConfigFields } from '@/lib/panel-schema';
import { statusLabelPanelSchema, type StatusLabelPanelRow } from '@/lib/panel-schemas/status-label';
import { activateRow } from '@/lib/row-activation';
import { useUrlCard } from '@/lib/url-card';
import { cn } from '@/lib/utils';
import { Badge } from './badge';
import { Button } from './button';
import { ConfirmDialog } from './confirm-dialog';
import { DetailPanel, PanelField, PanelSection } from './detail-panel';
import { ListEmptyState } from './empty-state';
import { Input } from './input';
import { ListLoadError } from './list-load-error';
import { ListSearchInput } from './list-search-input';
import { ListTableLayout } from './list-table-layout';
import { ListFiltersRow } from './list-toolbar';
import { ListViewActions } from './list-view-actions';
import { Modal } from './modal';
import { RowDeleteButton } from './row-delete-button';
import { SavedFiltersBar } from './saved-filters-bar';
import {
  ListTableHeader,
  TableBody,
  TableCell,
  TableHead,
  TableLoadingRow,
  TableRow,
} from './table';

/** Кастомна кольорова мітка довідника (статус товару, статус контрагента). */
export interface StatusLabel {
  id: string;
  name: string;
  color: string;
  deletedAt?: string | null;
  createdAt?: string;
}

/** Підписи вкладки — уже перекладені місцем виклику (ключі в просторах імен різні). */
export interface StatusLabelsTabLabels {
  description: string;
  addButton: string;
  colName: string;
  colCount: string;
  active: (count: number) => string;
  archived: (count: number) => string;
  emptyTitle: string;
  emptyDescription: string;
  deleted: string;
  restore: string;
  restored: string;
  markForDeletion: string;
  removeConfirmTitle: string;
  removeConfirmMessage: (assignedCount: number) => string;
  createTitle: string;
  editTitle: string;
  save: string;
  fieldName: string;
  fieldNamePlaceholder: string;
  nameRequired: string;
  color: string;
  colorAria: (color: string) => string;
  customColor: string;
  previewLabel: string;
  previewFallback: string;
  loadError: string;
  saveError: string;
  deleteError: string;
  restoreError: string;
}

export const STATUS_LABEL_DEFAULT_COLOR = '#6b7280';

/** Пресет-палітра для швидкого вибору кольору мітки. */
const PRESET_COLORS = [
  '#ef4444', // червоний
  '#f59e0b', // бурштиновий
  '#10b981', // зелений
  '#3b82f6', // синій
  '#8b5cf6', // фіолетовий
  '#ec4899', // рожевий
  STATUS_LABEL_DEFAULT_COLOR, // сірий
  '#0ea5e9', // блакитний
] as const;

interface StatusFilters extends Record<string, unknown> {
  search: string;
}

/** Сортування — порядок сервера; масових дій у довіднику немає. */
const NO_SORT_KEYS: Partial<Record<string, string>> = {};
const NO_BULK_SELECTION = {
  count: 0,
  selected: new Set<string>() as ReadonlySet<string>,
  clear: () => undefined,
  allSelected: false,
  someSelected: false,
  toggleAll: () => undefined,
};
const RIGHT_ALIGNED = ['count'] as const;
const DEFAULT_KEYS_JSON = JSON.stringify(['name', 'count']);

/** Кольорова мітка — так, як її видно в картці товару / контрагента. */
function LabelChip({ name, color }: { name: string; color: string | null | undefined }) {
  return (
    <span
      className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[12px] font-medium text-white"
      style={{ backgroundColor: color ?? STATUS_LABEL_DEFAULT_COLOR }}
    >
      {name}
    </span>
  );
}

/**
 * Вкладка кольорових міток довідника за стандартом списку з боковою панеллю (TECH-DEBT №25,
 * рішення власника 2026-12-07 — без винятку для довідників). Одна на два маршрути:
 * `/catalog?tab=good-statuses` і `/counterparties?tab=statuses`; ключ налаштувань списку
 * (колонки, панель, подання) — з `basePath`, тож у двох довідників вони свої.
 *   · клік / Enter по рядку — `activateRow` (панель увімкнена → панель, вимкнена → картка);
 *   · картка — вікно мітки в адресі (`?open=<id>`); олівець і «Відкрити картку» — картка;
 *   · кошик / «Помітити на видалення» і «Відновити» — у рядку й у панелі;
 *   · мітка, позначена на видалення, — панель і картка лише на перегляд (TECH-DEBT №28).
 * Кеш довідника (`cacheKey`) тримає лише активні мітки й оновлюється і з режиму з видаленими
 * (`useDeletableRefList`) — інакше вибір статусу в картці бачив видалений і не бачив відновленого.
 */
export function StatusLabelsTab<T extends StatusLabel>({
  basePath,
  cacheKey,
  countOf,
  labels,
}: {
  /** Шлях ресурсу: `/good-statuses`. */
  basePath: string;
  cacheKey: RefCacheKey;
  /** Скільки записів позначено міткою (колонка й текст підтвердження видалення). */
  countOf: (status: T) => number;
  labels: StatusLabelsTabLabels;
}) {
  const { t } = useTranslation('common');
  const schema = useMemo(() => statusLabelPanelSchema(labels.colCount), [labels.colCount]);

  const columnDefs = useMemo(
    () => [
      { key: 'name', label: labels.colName, defaultVisible: true },
      { key: 'count', label: labels.colCount, defaultVisible: true },
    ],
    [labels.colName, labels.colCount],
  );
  // `/good-statuses` → `status-labels-good-statuses`: свій ключ у кожного довідника.
  const listKey = `status-labels-${basePath.replace(/^\/+/, '').replace(/\//g, '-')}`;
  const listPage = useListPage<StatusFilters>(listKey, columnDefs);
  const { showDeleted, changeFilter, visibleColumns, detailPanel, panelConfig, features } =
    listPage;
  const list = useMemo(
    () => ({ ...listPage, features: { ...features, bulkActionsEnabled: false } }),
    [listPage, features],
  );
  const sorting = useSortState('name', 'asc');
  const [search, setSearch] = useState('');
  const q = search.trim().toLowerCase();

  const [loadError, setLoadError] = useState('');
  const [actionError, setActionError] = useState('');
  const {
    items: statuses,
    loading,
    reload,
  } = useDeletableRefList<T>({
    url: basePath,
    urlWithDeleted: `${basePath}?showDeleted=true`,
    cacheKey,
    showDeleted,
    setError: setLoadError,
    loadErrorText: labels.loadError,
  });
  const filtered = useMemo(
    () => (q ? statuses.filter(s => s.name.toLowerCase().includes(q)) : statuses),
    [statuses, q],
  );

  const { confirm, dialogProps } = useConfirm();
  const { restoringIds, remove, restore } = useRemoveRestore({
    basePath,
    confirm,
    afterChange: reload,
    setError: setActionError,
    fallbackError: { remove: labels.deleteError, restore: labels.restoreError },
  });
  const removeStatus = (s: T) =>
    remove(s.id, {
      title: labels.removeConfirmTitle,
      message: labels.removeConfirmMessage(countOf(s)),
      variant: 'destructive',
    });
  const restoreStatus = (s: T) => restore(s.id, { successToast: labels.restored });

  // ── Бокова панель: вибір за id — панель завжди показує свіжий рядок списку ──
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = selectedId ? (filtered.find(s => s.id === selectedId) ?? null) : null;
  useEffect(() => {
    if (!detailPanel.enabled) setSelectedId(null);
  }, [detailPanel.enabled]);
  // Рядок пішов зі списку (пошук, видалення без «видалених») — вибір забуваємо.
  useEffect(() => {
    if (selectedId && !loading && !filtered.some(s => s.id === selectedId)) setSelectedId(null);
  }, [selectedId, filtered, loading]);

  // ── Картка: `?open=<id>` в адресі; створення — локальний стан ──
  const card = useUrlCard();
  const [creating, setCreating] = useState(false);
  const cardStatus = card.id ? (statuses.find(s => s.id === card.id) ?? null) : null;
  // Під час анімації закриття вікно показує ту саму мітку, а не «нову».
  const [shownStatus, setShownStatus] = useState<T | null>(null);
  useEffect(() => {
    if (cardStatus) setShownStatus(cardStatus);
  }, [cardStatus]);
  useEffect(() => {
    if (card.id) setCreating(false);
  }, [card.id]);

  const { saved: savedFilters, save: saveFilter, remove: removeFilter } = listPage.savedFilters;
  const { activeSavedFilterId, setActiveSavedFilterId } = listPage;
  const onSaveFilter = (name: string) => setActiveSavedFilterId(saveFilter(name, { search }).id);

  const activeCount = statuses.filter(s => !s.deletedAt).length;
  const deletedCount = statuses.length - activeCount;
  const colSpan = visibleColumns.length + 1;

  const statusPanel = (s: T) => {
    const row: StatusLabelPanelRow = { ...s, assignedCount: countOf(s) };
    return (
      <div className="space-y-3">
        {s.deletedAt && <StatusDeletedBanner />}
        {buildPanelFields(row, schema, panelConfig.config, {
          color: () => <LabelChip name={s.name} color={s.color} />,
        }).map(f => (
          <PanelField
            key={f.key}
            fieldKey={f.key}
            label={f.label}
            value={f.value}
            hidden={f.hidden}
          />
        ))}
        <PanelSection title={t('actions')}>
          <div className="flex flex-col gap-2">
            <Button variant="outline" size="sm" className="w-full" onClick={() => card.open(s.id)}>
              {t('openCard')}
            </Button>
            {s.deletedAt ? (
              <Button
                variant="outline"
                size="sm"
                className="w-full"
                loading={restoringIds.has(s.id)}
                disabled={restoringIds.has(s.id)}
                onClick={() => void restoreStatus(s)}
              >
                {labels.restore}
              </Button>
            ) : (
              <Button
                variant="destructive"
                size="sm"
                className="w-full"
                onClick={() => void removeStatus(s)}
              >
                {labels.markForDeletion}
              </Button>
            )}
          </div>
        </PanelSection>
      </div>
    );
  };

  return (
    <div className="flex flex-col flex-1 min-h-0 gap-2">
      <p className="text-[13px] text-muted-foreground shrink-0">{labels.description}</p>

      {features.savedFiltersEnabled && (
        <SavedFiltersBar<StatusFilters>
          saved={savedFilters}
          activeId={activeSavedFilterId}
          onApply={preset => {
            changeFilter(() => setSearch(preset.filters.search ?? ''));
            setActiveSavedFilterId(preset.id);
          }}
          onSave={onSaveFilter}
          onRemove={removeFilter}
          hideSaveButton
        />
      )}

      <ListFiltersRow
        actions={
          <ListViewActions
            list={list}
            defaultKeysJson={DEFAULT_KEYS_JSON}
            onSaveFilter={onSaveFilter}
            onAdd={() => {
              if (card.id) card.close();
              setCreating(true);
            }}
            addLabel={labels.addButton}
          />
        }
      >
        <ListSearchInput
          value={search}
          onChange={listPage.filterSetter(setSearch)}
          label={t('searchPlaceholder')}
        />
      </ListFiltersRow>

      <ListLoadError
        error={loadError ? new Error(loadError) : null}
        onRetry={() => {
          setLoadError('');
          reload();
        }}
      />
      {actionError && (
        <div
          role="alert"
          className="flex items-center justify-between gap-3 text-sm text-destructive-text bg-destructive-subtle border border-destructive-border rounded-lg px-4 py-2 shrink-0"
        >
          <span>{actionError}</span>
          <Button
            variant="ghost"
            size="icon-sm"
            title={t('close')}
            aria-label={t('close')}
            onClick={() => setActionError('')}
          >
            <X className="h-4 w-4" />
          </Button>
        </div>
      )}

      <ListTableLayout
        list={list}
        bulk={NO_BULK_SELECTION}
        bulkActions={[]}
        panel={
          <DetailPanel
            open={!!selected && detailPanel.enabled}
            onClose={() => setSelectedId(null)}
            title={selected?.name ?? ''}
            tabs={
              selected
                ? [{ key: 'info', label: t('refList.tabInfo'), content: statusPanel(selected) }]
                : undefined
            }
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
          rightAligned={RIGHT_ALIGNED}
          bulk={NO_BULK_SELECTION}
          selectAllLabel=""
          actionsHead={
            <TableHead className="text-right">
              {activeCount > 0 && (
                <span className="text-[12px] text-muted-foreground font-normal normal-case tracking-normal">
                  {labels.active(activeCount)}
                  {deletedCount > 0 && !showDeleted && labels.archived(deletedCount)}
                </span>
              )}
            </TableHead>
          }
        />
        <TableBody>
          {loading && <TableLoadingRow colSpan={colSpan} className="py-10" />}
          {!loading && !loadError && filtered.length === 0 && (
            <TableRow>
              <TableCell colSpan={colSpan} className="p-0">
                <ListEmptyState
                  icon={Tag}
                  title={labels.emptyTitle}
                  description={labels.emptyDescription}
                  filtered={!!q}
                  onResetFilters={() => changeFilter(() => setSearch(''))}
                />
              </TableCell>
            </TableRow>
          )}
          {!loading &&
            filtered.map(s => {
              const isDeleted = !!s.deletedAt;
              const isSelected = selectedId === s.id;
              const openLabel = isDeleted ? t('openCard') : labels.editTitle;
              return (
                <TableRow
                  key={s.id}
                  onClick={() =>
                    activateRow({
                      panelEnabled: detailPanel.enabled,
                      isSelected,
                      select: () => setSelectedId(s.id),
                      deselect: () => setSelectedId(null),
                      open: () => card.open(s.id),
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
                      <TableCell key="name">
                        <div className="flex items-center gap-2">
                          <LabelChip name={s.name} color={s.color} />
                          {isDeleted && <Badge variant="secondary">{labels.deleted}</Badge>}
                        </div>
                      </TableCell>
                    ) : (
                      <TableCell
                        key="count"
                        className="text-right tabular-nums text-[13px] text-muted-foreground"
                      >
                        {countOf(s)}
                      </TableCell>
                    ),
                  )}
                  <TableCell className="text-right" onClick={e => e.stopPropagation()}>
                    <div className="flex items-center justify-end gap-1">
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        title={openLabel}
                        aria-label={openLabel}
                        className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100 text-muted-foreground hover:text-foreground"
                        onClick={() => card.open(s.id)}
                      >
                        {isDeleted ? (
                          <Eye className="h-3.5 w-3.5" />
                        ) : (
                          <Pencil className="h-3.5 w-3.5" />
                        )}
                      </Button>
                      {isDeleted ? (
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          loading={restoringIds.has(s.id)}
                          disabled={restoringIds.has(s.id)}
                          onClick={() => void restoreStatus(s)}
                          className="text-success/70 hover:text-success hover:bg-success/10"
                          title={labels.restore}
                          aria-label={labels.restore}
                        >
                          <RotateCcw className="h-3.5 w-3.5" />
                        </Button>
                      ) : (
                        <RowDeleteButton
                          title={labels.markForDeletion}
                          onClick={() => void removeStatus(s)}
                        />
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              );
            })}
        </TableBody>
      </ListTableLayout>

      <StatusLabelModal
        open={creating || !!cardStatus}
        status={creating ? null : (cardStatus ?? shownStatus)}
        basePath={basePath}
        labels={labels}
        onClose={() => (creating ? setCreating(false) : card.close())}
        onSaved={reload}
      />
      <ConfirmDialog {...dialogProps} />
    </div>
  );
}

/** Смуга «позначено на видалення — лише перегляд» у панелі й картці мітки. */
function StatusDeletedBanner({ className }: { className?: string }) {
  const { t } = useTranslation('common');
  return (
    <div
      role="status"
      data-testid="status-label-deleted-banner"
      className={cn(
        'rounded-lg border border-warning/40 bg-warning-subtle px-3 py-2 text-[13px] font-medium text-foreground',
        className,
      )}
    >
      {t('refList.readOnlyBanner')}
    </div>
  );
}

/** Картка мітки: створення, правка й перегляд позначеної на видалення (поля вимкнені). */
function StatusLabelModal({
  open,
  status,
  basePath,
  labels,
  onClose,
  onSaved,
}: {
  open: boolean;
  /** Відкрита мітка; `null` — нова. */
  status: StatusLabel | null;
  basePath: string;
  labels: StatusLabelsTabLabels;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { t } = useTranslation('common');
  const [name, setName] = useState('');
  const [color, setColor] = useState(STATUS_LABEL_DEFAULT_COLOR);
  const [saving, setSaving] = useState(false);
  // Подвійний клік / Ctrl+Enter до перемальовки — один запит (стан `saving` ще старий).
  const inFlightRef = useRef(false);
  const [error, setError] = useState('');
  const readOnly = !!status?.deletedAt;

  const statusId = status?.id ?? null;
  useEffect(() => {
    if (!open) return;
    setName(status?.name ?? '');
    setColor(status?.color ?? STATUS_LABEL_DEFAULT_COLOR);
    setError('');
    // eslint-disable-next-line react-hooks/exhaustive-deps -- лише відкриття / інша мітка
  }, [open, statusId]);

  const canSave = !readOnly && !!name.trim();
  const save = async () => {
    if (!canSave || inFlightRef.current) return;
    inFlightRef.current = true;
    setSaving(true);
    setError('');
    try {
      await apiFetch<StatusLabel>(status ? `${basePath}/${status.id}` : basePath, {
        method: status ? 'PATCH' : 'POST',
        body: JSON.stringify({ name: name.trim(), color }),
      });
      onSaved();
      onClose();
    } catch (e: unknown) {
      setError(e instanceof Error && e.message ? e.message : labels.saveError);
    } finally {
      inFlightRef.current = false;
      setSaving(false);
    }
  };

  return (
    <Modal
      title={
        readOnly ? t('refList.statusViewTitle') : status ? labels.editTitle : labels.createTitle
      }
      open={open}
      onClose={onClose}
      onSubmit={() => void save()}
      footer={
        readOnly ? undefined : (
          <Button
            onClick={() => void save()}
            loading={saving}
            disabled={!canSave}
            className="w-full"
          >
            {labels.save}
          </Button>
        )
      }
    >
      {readOnly && <StatusDeletedBanner className="mb-4" />}
      {error && (
        <div
          role="alert"
          className="mb-4 text-[13px] text-destructive-text bg-destructive-subtle border border-destructive-border rounded-lg px-3 py-2"
        >
          {error}
        </div>
      )}
      <fieldset disabled={readOnly} className="space-y-4">
        <Input
          label={labels.fieldName}
          required
          value={name}
          onChange={e => setName(e.target.value)}
          placeholder={labels.fieldNamePlaceholder}
          autoFocus={!readOnly}
          className="h-8 text-[13px]"
        />

        <div>
          <label className="block text-[13px] font-medium text-foreground mb-1.5">
            {labels.color}
          </label>
          <div className="flex items-center gap-2 flex-wrap">
            {PRESET_COLORS.map(c => (
              <button
                key={c}
                type="button"
                onClick={() => setColor(c)}
                className={cn(
                  'h-7 w-7 rounded-full border-2 transition-transform hover:scale-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:hover:scale-100',
                  color === c ? 'border-foreground' : 'border-transparent',
                )}
                style={{ backgroundColor: c }}
                aria-label={labels.colorAria(c)}
                aria-pressed={color === c}
              />
            ))}
            <input
              type="color"
              value={color}
              onChange={e => setColor(e.target.value)}
              className="h-7 w-9 rounded border border-border bg-transparent cursor-pointer"
              aria-label={labels.customColor}
            />
          </div>

          <div className="mt-3 flex items-center gap-2">
            <span className="text-[12px] text-muted-foreground">{labels.previewLabel}</span>
            <LabelChip name={name.trim() || labels.previewFallback} color={color} />
          </div>
        </div>
      </fieldset>
    </Modal>
  );
}
