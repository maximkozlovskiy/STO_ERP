'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Eye, Pencil, Plus, RotateCcw, Ruler, X } from 'lucide-react';
import { apiFetch } from '@/lib/api-client';
import { getCached, setCache } from '@/lib/ref-cache';
import { useListPage } from '@/hooks/useListPage';
import { useSortState } from '@/hooks/useSortState';
import { useConfirm } from '@/hooks/useConfirm';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { DetailPanel, PanelField, PanelSection } from '@/components/ui/detail-panel';
import { ListEmptyState } from '@/components/ui/empty-state';
import { Input } from '@/components/ui/input';
import { ListLoadError } from '@/components/ui/list-load-error';
import { ListSearchInput } from '@/components/ui/list-search-input';
import { ListTableLayout } from '@/components/ui/list-table-layout';
import { ListFiltersRow } from '@/components/ui/list-toolbar';
import { ListViewActions } from '@/components/ui/list-view-actions';
import { Modal } from '@/components/ui/modal';
import { RowDeleteButton } from '@/components/ui/row-delete-button';
import { SavedFiltersBar } from '@/components/ui/saved-filters-bar';
import {
  ListTableHeader,
  TableBody,
  TableCell,
  TableLoadingRow,
  TableRow,
} from '@/components/ui/table';
import { TemplatePickerModal, type SystemTemplate } from '@/components/ui/template-picker-modal';
import { XlsxImportButton } from '@/components/ui/xlsx-import-button';
import { buildPanelFields, schemaToPanelConfigFields } from '@/lib/panel-schema';
import { UNIT_PANEL_SCHEMA, type UnitRow } from '@/lib/panel-schemas/unit';
import { activateRow } from '@/lib/row-activation';
import { useUrlCard } from '@/lib/url-card';
import { cn } from '@/lib/utils';

interface UnitFilters extends Record<string, unknown> {
  search: string;
}

const COLUMNS = [
  { key: 'shortName', labelKey: 'units.colShortName' },
  { key: 'name', labelKey: 'units.colName' },
  { key: 'coefficient', labelKey: 'units.colCoefficient' },
] as const;
const RIGHT_ALIGNED = ['coefficient'] as const;
const DEFAULT_KEYS_JSON = JSON.stringify(COLUMNS.map(c => c.key));

/** Сортування — порядок сервера; масових дій у довіднику немає. */
const NO_SORT_KEYS: Partial<Record<string, string>> = {};
const NO_BULK = {
  count: 0,
  selected: new Set<string>() as ReadonlySet<string>,
  clear: () => undefined,
  allSelected: false,
  someSelected: false,
  toggleAll: () => undefined,
};

/** Системну й позначену на видалення одиницю не редагують — картка й панель лише на перегляд. */
const isEditable = (u: UnitRow) => !u.deletedAt && !u.isSystem;

const errText = (e: unknown, fallback: string) =>
  e instanceof Error && e.message ? e.message : fallback;

/**
 * Одиниці виміру за стандартом списку з боковою панеллю (TECH-DEBT №25, рішення власника
 * 2026-12-07 — без винятку для довідників):
 *   · клік / Enter по рядку — `activateRow`: панель увімкнена → показати / сховати панель,
 *     вимкнена → картка; до цього клік по рядку вмикав редагування просто в рядку;
 *   · картка (вікно правки) — в адресі (`?open=<id>`, `useUrlCard`); створення адреси не має;
 *   · олівець рядка й «Відкрити картку» в панелі — картка; кошик — позначити на видалення;
 *     «Відновити» — у рядку й у панелі позначеної одиниці;
 *   · системна одиниця й позначена на видалення — панель і картка лише на перегляд (TECH-DEBT №28).
 */
export default function UnitsTab() {
  const { t } = useTranslation('catalog');
  const { t: tc } = useTranslation('common');

  const columnDefs = useMemo(
    () => COLUMNS.map(c => ({ key: c.key, label: t(c.labelKey), defaultVisible: true })),
    [t],
  );
  const listPage = useListPage<UnitFilters>('catalog-units', columnDefs);
  const { showDeleted, changeFilter, visibleColumns, detailPanel, panelConfig, features } =
    listPage;
  const list = useMemo(
    () => ({ ...listPage, features: { ...features, bulkActionsEnabled: false } }),
    [listPage, features],
  );
  const colSpan = visibleColumns.length + 1;
  const sorting = useSortState('shortName', 'asc');

  const [search, setSearch] = useState('');
  const q = search.trim().toLowerCase();

  // ── Завантаження. Кеш `cache:units` (вибір одиниці в картці товару) — лише активні ──
  const [units, setUnits] = useState<UnitRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const reload = useCallback(() => setReloadKey(k => k + 1), []);
  useEffect(() => {
    // AbortController: відповідь попереднього режиму («видалені») не перетирає нову.
    const controller = new AbortController();
    const cached = !showDeleted && reloadKey === 0 ? getCached<UnitRow[]>('cache:units') : null;
    if (cached) {
      setUnits(cached);
      setLoading(false);
    } else if (reloadKey === 0) setLoading(true);
    setLoadError(null);
    apiFetch<UnitRow[]>(showDeleted ? '/units?showDeleted=true' : '/units', {
      signal: controller.signal,
    })
      .then(d => {
        if (controller.signal.aborted) return;
        setUnits(d);
        setCache('cache:units', showDeleted ? d.filter(u => !u.deletedAt) : d);
      })
      .catch((e: unknown) => {
        if (controller.signal.aborted) return;
        if (!cached) setLoadError(e);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [showDeleted, reloadKey]);

  const filtered = useMemo(
    () =>
      q
        ? units.filter(
            u => u.shortName.toLowerCase().includes(q) || u.name.toLowerCase().includes(q),
          )
        : units,
    [units, q],
  );

  // ── Бокова панель: вибір за id — панель завжди показує свіжий рядок списку ──
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = selectedId ? (filtered.find(u => u.id === selectedId) ?? null) : null;
  useEffect(() => {
    if (!detailPanel.enabled) setSelectedId(null);
  }, [detailPanel.enabled]);
  // Рядок пішов зі списку (пошук, видалення без «видалених») — вибір забуваємо.
  useEffect(() => {
    if (selectedId && !loading && !filtered.some(u => u.id === selectedId)) setSelectedId(null);
  }, [selectedId, filtered, loading]);

  // ── Картка: `?open=<id>` в адресі; створення — локальний стан ──
  const card = useUrlCard();
  const { open: openCard, close: closeCard } = card;
  const [creating, setCreating] = useState(false);
  const cardItem = card.id ? (units.find(u => u.id === card.id) ?? null) : null;
  // Під час анімації закриття вікно показує ту саму одиницю, а не «нову».
  const [lastCardItem, setLastCardItem] = useState<UnitRow | null>(null);
  useEffect(() => {
    if (cardItem) setLastCardItem(cardItem);
  }, [cardItem]);
  useEffect(() => {
    if (card.id) setCreating(false);
  }, [card.id]);
  const closeEditor = useCallback(() => {
    if (creating) setCreating(false);
    else closeCard();
  }, [creating, closeCard]);
  const openCreate = () => {
    if (card.id) closeCard();
    setCreating(true);
  };

  // ── Позначити на видалення / відновити ──
  const { confirm, dialogProps } = useConfirm();
  const [actionError, setActionError] = useState('');
  const [restoringIds, setRestoringIds] = useState<ReadonlySet<string>>(new Set());
  // Ref, а не стан: два кліки в одному кадрі бачать той самий застарілий `restoringIds` —
  // другий POST restore давав 404 і хибну помилку.
  const restoreInFlight = useRef(new Set<string>());
  const remove = async (u: UnitRow) => {
    const ok = await confirm({
      title: t('units.removeConfirmTitle'),
      message: t('units.removeConfirmMessage'),
      variant: 'destructive',
    });
    if (!ok) return;
    setActionError('');
    try {
      await apiFetch<void>(`/units/${u.id}`, { method: 'DELETE' });
      reload();
    } catch (e: unknown) {
      setActionError(errText(e, t('common.deleteError')));
    }
  };
  const restore = async (u: UnitRow) => {
    if (restoreInFlight.current.has(u.id)) return;
    restoreInFlight.current.add(u.id);
    setRestoringIds(prev => new Set(prev).add(u.id));
    setActionError('');
    try {
      await apiFetch<UnitRow>(`/units/${u.id}/restore`, { method: 'POST' });
      reload();
    } catch (e: unknown) {
      setActionError(errText(e, t('common.restoreError')));
    } finally {
      restoreInFlight.current.delete(u.id);
      setRestoringIds(prev => {
        const next = new Set(prev);
        next.delete(u.id);
        return next;
      });
    }
  };

  // ── Збережені подання (лише пошук) ──
  const { saved: savedFilters, save: saveFilter, remove: removeFilter } = listPage.savedFilters;
  const { activeSavedFilterId, setActiveSavedFilterId } = listPage;
  const applyFilter = (preset: { id: string; filters: UnitFilters }) => {
    changeFilter(() => setSearch(preset.filters.search ?? ''));
    setActiveSavedFilterId(preset.id);
  };
  const handleSaveFilter = (name: string) =>
    setActiveSavedFilterId(saveFilter(name, { search }).id);

  const [templatePicker, setTemplatePicker] = useState(false);

  const panelOverrides = (u: UnitRow) => ({
    isSystem: () => (u.isSystem ? t('units.typeSystem') : t('units.typeCustom')),
  });

  const panelTabs = (u: UnitRow) => [
    {
      key: 'info',
      label: tc('refList.tabInfo'),
      content: (
        <div className="space-y-3">
          {u.deletedAt ? (
            <UnitReadOnlyBanner text={tc('refList.readOnlyBanner')} />
          ) : (
            u.isSystem && <UnitReadOnlyBanner text={t('units.systemReadOnly')} />
          )}
          {buildPanelFields(u, UNIT_PANEL_SCHEMA, panelConfig.config, panelOverrides(u)).map(f => (
            <PanelField
              key={f.key}
              fieldKey={f.key}
              label={f.label}
              value={f.value}
              hidden={f.hidden}
            />
          ))}
          <PanelSection title={tc('actions')}>
            <div className="flex flex-col gap-2">
              <Button variant="outline" size="sm" className="w-full" onClick={() => openCard(u.id)}>
                {tc('openCard')}
              </Button>
              {u.deletedAt && (
                <Button
                  variant="outline"
                  size="sm"
                  className="w-full"
                  loading={restoringIds.has(u.id)}
                  disabled={restoringIds.has(u.id)}
                  onClick={() => void restore(u)}
                >
                  {t('common.restore')}
                </Button>
              )}
              {isEditable(u) && (
                <Button
                  variant="destructive"
                  size="sm"
                  className="w-full"
                  onClick={() => void remove(u)}
                >
                  {t('units.markForDeletion')}
                </Button>
              )}
            </div>
          </PanelSection>
        </div>
      ),
    },
  ];

  const renderCell = (u: UnitRow, key: string) => {
    switch (key) {
      case 'shortName':
        return (
          <TableCell key={key} className="text-[13px] font-medium text-foreground">
            <span>{u.shortName}</span>
            {u.deletedAt && (
              <Badge variant="secondary" className="ml-2 text-xs">
                {t('common.deleted')}
              </Badge>
            )}
          </TableCell>
        );
      case 'name':
        return (
          <TableCell key={key} className="text-[13px] text-muted-foreground">
            <span>{u.name}</span>
            {u.isSystem && (
              <span className="ml-2 text-[11px] px-1.5 py-0.5 bg-info-subtle text-info rounded">
                {t('units.system')}
              </span>
            )}
          </TableCell>
        );
      case 'coefficient':
        return (
          <TableCell key={key} className="text-right tabular-nums text-muted-foreground">
            {u.coefficient !== 1 ? u.coefficient : '—'}
          </TableCell>
        );
      default:
        return null;
    }
  };

  return (
    <div className="flex flex-col flex-1 min-h-0 gap-2">
      <p className="text-[13px] text-muted-foreground shrink-0">{t('units.description')}</p>

      {features.savedFiltersEnabled && (
        <SavedFiltersBar<UnitFilters>
          saved={savedFilters}
          activeId={activeSavedFilterId}
          onApply={applyFilter}
          onSave={handleSaveFilter}
          onRemove={removeFilter}
          hideSaveButton
        />
      )}

      <ListFiltersRow
        actions={
          <>
            <ListViewActions
              list={list}
              defaultKeysJson={DEFAULT_KEYS_JSON}
              onSaveFilter={handleSaveFilter}
              addLabel=""
            />
            <Button variant="outline" onClick={() => setTemplatePicker(true)}>
              {t('units.fromTemplate')}
            </Button>
            <XlsxImportButton
              templateType="units"
              importUrl="/xlsx/import/units"
              onImportComplete={reload}
            />
            <Button leftIcon={<Plus className="h-4 w-4" />} onClick={openCreate}>
              {t('units.addButton')}
            </Button>
          </>
        }
      >
        <ListSearchInput
          value={search}
          onChange={listPage.filterSetter(setSearch)}
          label={tc('searchPlaceholder')}
        />
      </ListFiltersRow>

      <ListLoadError error={loadError} onRetry={reload} />
      {actionError && (
        <div
          role="alert"
          className="flex items-center justify-between gap-3 text-sm text-destructive-text bg-destructive-subtle border border-destructive/20 rounded-lg px-4 py-2 shrink-0"
        >
          <span>{actionError}</span>
          <Button
            variant="ghost"
            size="icon-sm"
            title={tc('close')}
            aria-label={tc('close')}
            onClick={() => setActionError('')}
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
            subtitle={selected?.shortName}
            tabs={selected ? panelTabs(selected) : undefined}
            configFields={schemaToPanelConfigFields(UNIT_PANEL_SCHEMA, panelConfig.config)}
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
          bulk={NO_BULK}
          selectAllLabel=""
        />
        <TableBody>
          {loading && <TableLoadingRow colSpan={colSpan} className="py-10" />}
          {!loading && !loadError && filtered.length === 0 && (
            <TableRow>
              <TableCell colSpan={colSpan} className="p-0">
                <ListEmptyState
                  icon={Ruler}
                  title={t('units.empty')}
                  filtered={!!q}
                  onResetFilters={() => changeFilter(() => setSearch(''))}
                />
              </TableCell>
            </TableRow>
          )}
          {!loading &&
            filtered.map(u => {
              const isSelected = selectedId === u.id;
              const editable = isEditable(u);
              const openLabel = editable ? t('units.editTitle') : tc('openCard');
              return (
                <TableRow
                  key={u.id}
                  onClick={() =>
                    activateRow({
                      panelEnabled: detailPanel.enabled,
                      isSelected,
                      select: () => setSelectedId(u.id),
                      deselect: () => setSelectedId(null),
                      open: () => openCard(u.id),
                    })
                  }
                  className={cn(
                    'group',
                    u.deletedAt && 'opacity-60',
                    isSelected && detailPanel.enabled && 'bg-primary/5',
                  )}
                >
                  {visibleColumns.map(col => renderCell(u, col.key))}
                  <TableCell className="text-right" onClick={e => e.stopPropagation()}>
                    <div className="flex items-center justify-end gap-1">
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        title={openLabel}
                        aria-label={openLabel}
                        className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100 text-muted-foreground hover:text-foreground"
                        onClick={() => openCard(u.id)}
                      >
                        {editable ? (
                          <Pencil className="h-3.5 w-3.5" />
                        ) : (
                          <Eye className="h-3.5 w-3.5" />
                        )}
                      </Button>
                      {u.deletedAt ? (
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          title={t('common.restore')}
                          aria-label={t('common.restore')}
                          loading={restoringIds.has(u.id)}
                          disabled={restoringIds.has(u.id)}
                          className="text-success/70 hover:text-success hover:bg-success/10"
                          onClick={() => void restore(u)}
                        >
                          <RotateCcw className="h-3.5 w-3.5" />
                        </Button>
                      ) : (
                        editable && (
                          <RowDeleteButton
                            title={t('units.markForDeletion')}
                            onClick={() => void remove(u)}
                          />
                        )
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              );
            })}
        </TableBody>
      </ListTableLayout>

      <TemplatePickerModal
        open={templatePicker}
        onClose={() => setTemplatePicker(false)}
        entityType="unit_of_measure"
        title={t('units.templateModalTitle')}
        existingKeys={units.filter(u => !u.deletedAt).map(u => u.shortName)}
        onImport={async (templates: SystemTemplate[]) => {
          // Кожен POST незалежний (унікальні shortName у шаблонах) — паралельно; reload однаково
          // перечитує повний список.
          await Promise.allSettled(
            templates.map(tpl =>
              apiFetch<UnitRow>('/units', { method: 'POST', body: JSON.stringify(tpl.data) }),
            ),
          );
          reload();
        }}
      />
      <UnitModal
        open={creating || !!cardItem}
        item={creating ? null : (cardItem ?? lastCardItem)}
        onClose={closeEditor}
        onSaved={reload}
      />
      <ConfirmDialog {...dialogProps} />
    </div>
  );
}

/** Смуга «лише перегляд» у панелі й картці одиниці: позначена на видалення або системна. */
function UnitReadOnlyBanner({ text, className }: { text: string; className?: string }) {
  return (
    <div
      role="status"
      data-testid="unit-read-only-banner"
      className={cn(
        'rounded-lg border border-warning/40 bg-warning-subtle px-3 py-2 text-[13px] font-medium text-foreground',
        className,
      )}
    >
      {text}
    </div>
  );
}

const EMPTY_FORM = {
  name: '',
  shortName: '',
  coefficient: '1',
  width: '',
  height: '',
  depth: '',
  volume: '',
  weight: '',
};
type UnitForm = typeof EMPTY_FORM;
type DimKey = 'width' | 'height' | 'depth' | 'volume' | 'weight';

const DIM_FIELDS: ReadonlyArray<{ key: DimKey; labelKey: string }> = [
  { key: 'width', labelKey: 'units.fieldWidth' },
  { key: 'height', labelKey: 'units.fieldHeight' },
  { key: 'depth', labelKey: 'units.fieldDepth' },
  { key: 'volume', labelKey: 'units.fieldVolume' },
  { key: 'weight', labelKey: 'units.fieldWeight' },
];

const optionalNumber = (v: string) => (v ? Number(v) : undefined);

/**
 * Картка одиниці виміру: створення (з габаритами), правка (скорочення, назва, коефіцієнт — як
 * і раніше в рядку) і перегляд системної чи позначеної на видалення одиниці.
 */
function UnitModal({
  open,
  item,
  onClose,
  onSaved,
}: {
  open: boolean;
  /** Відкрита одиниця; `null` — нова. */
  item: UnitRow | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { t } = useTranslation('catalog');
  const { t: tc } = useTranslation('common');
  const [form, setForm] = useState<UnitForm>(EMPTY_FORM);
  const [saving, setSaving] = useState(false);
  // Подвійний клік / Ctrl+Enter до перемальовки — один запит (стан `saving` ще старий).
  const inFlightRef = useRef(false);
  const [error, setError] = useState('');
  const readOnly = !!item && !isEditable(item);

  const itemId = item?.id ?? null;
  useEffect(() => {
    if (!open) return;
    setForm(
      item
        ? {
            ...EMPTY_FORM,
            name: item.name,
            shortName: item.shortName,
            coefficient: String(item.coefficient),
          }
        : EMPTY_FORM,
    );
    setError('');
    // eslint-disable-next-line react-hooks/exhaustive-deps -- лише відкриття / інша одиниця
  }, [open, itemId]);

  const set = (key: keyof UnitForm) => (e: { target: { value: string } }) => {
    setForm(f => ({ ...f, [key]: e.target.value }));
    setError('');
  };

  const canSave = !readOnly && !!form.name.trim() && !!form.shortName.trim();
  const save = async () => {
    if (!canSave || inFlightRef.current) return;
    // coefficient — множник (qty_base = qty * coefficient); 0 / від'ємний зіпсували б кількість.
    const coefficient = optionalNumber(form.coefficient);
    if (coefficient !== undefined && (!Number.isFinite(coefficient) || coefficient <= 0)) {
      setError(t('units.coefficientValidation'));
      return;
    }
    inFlightRef.current = true;
    setSaving(true);
    setError('');
    try {
      const base = { name: form.name.trim(), shortName: form.shortName.trim(), coefficient };
      const body = item
        ? base
        : {
            ...base,
            ...Object.fromEntries(DIM_FIELDS.map(d => [d.key, optionalNumber(form[d.key])])),
          };
      await apiFetch<UnitRow>(item ? `/units/${item.id}` : '/units', {
        method: item ? 'PATCH' : 'POST',
        body: JSON.stringify(body),
      });
      onSaved();
      onClose();
    } catch (e: unknown) {
      setError(errText(e, t('common.saveError')));
    } finally {
      inFlightRef.current = false;
      setSaving(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={
        readOnly
          ? t('units.viewTitle')
          : item
            ? t('units.editModalTitle')
            : t('units.createModalTitle')
      }
      onSubmit={() => void save()}
      footer={
        readOnly ? undefined : (
          <Button
            onClick={() => void save()}
            loading={saving}
            disabled={!canSave}
            className="w-full"
          >
            {t('units.save')}
          </Button>
        )
      }
    >
      {item?.deletedAt ? (
        <UnitReadOnlyBanner text={tc('refList.readOnlyBanner')} className="mb-4" />
      ) : (
        item?.isSystem && <UnitReadOnlyBanner text={t('units.systemReadOnly')} className="mb-4" />
      )}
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
          label={t('units.fieldShortName')}
          required
          value={form.shortName}
          onChange={set('shortName')}
          placeholder={t('units.placeholderShort')}
          autoFocus={!readOnly}
          className="h-8 text-[13px]"
        />
        <Input
          label={t('units.fieldName')}
          required
          value={form.name}
          onChange={set('name')}
          placeholder={t('units.placeholderName')}
          className="h-8 text-[13px]"
        />
        <Input
          label={t('units.fieldCoefficient')}
          type="number"
          min="0"
          step="any"
          value={form.coefficient}
          onChange={set('coefficient')}
          placeholder={t('units.placeholderCoefficient')}
          hint={t('units.coefficientHint')}
          className="h-8 text-[13px]"
        />
        {/* Габарити задаються при створенні; в існуючої одиниці — у боковій панелі. */}
        {!item && (
          <div className="grid grid-cols-3 gap-2">
            {DIM_FIELDS.map(d => (
              <Input
                key={d.key}
                label={t(d.labelKey)}
                type="number"
                min="0"
                value={form[d.key]}
                onChange={set(d.key)}
                placeholder={t('units.dimPlaceholder')}
                className="h-8 text-[13px]"
              />
            ))}
          </div>
        )}
      </fieldset>
    </Modal>
  );
}
