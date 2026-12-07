'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Eye, Pencil, Plus, RotateCcw, Tag, X } from 'lucide-react';
import { apiFetch } from '@/lib/api-client';
import { useListFilters } from '@/hooks/useListFilters';
import { useListPageNoBulk } from '@/hooks/useListPageNoBulk';
import { useSelectedRowId } from '@/hooks/useSelectedRowId';
import { useSortState } from '@/hooks/useSortState';
import { useTranslatedColumns } from '@/hooks/useTranslatedColumns';
import { useConfirm } from '@/hooks/useConfirm';
import { useDeletableRefList } from '@/hooks/useDeletableRefList';
import { useRemoveRestore } from '@/hooks/useRemoveRestore';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { PanelField, PanelSection } from '@/components/ui/detail-panel';
import { ListEmptyState } from '@/components/ui/empty-state';
import { Input } from '@/components/ui/input';
import { ListLoadError } from '@/components/ui/list-load-error';
import { ListSearchInput } from '@/components/ui/list-search-input';
import { ListFiltersRow } from '@/components/ui/list-toolbar';
import { ListViewActions } from '@/components/ui/list-view-actions';
import { Modal } from '@/components/ui/modal';
import { PanelListTable } from '@/components/ui/panel-list-table';
import { RowDeleteButton } from '@/components/ui/row-delete-button';
import { SavedFiltersBar } from '@/components/ui/saved-filters-bar';
import { SchemaDetailPanel } from '@/components/ui/schema-detail-panel';
import { TableCell, TableHead, TableRow } from '@/components/ui/table';
import { XlsxImportButton } from '@/components/ui/xlsx-import-button';
import { buildPanelFields } from '@/lib/panel-schema';
import { BRAND_PANEL_SCHEMA, type BrandRow } from '@/lib/panel-schemas/brand';
import { useUrlCard } from '@/lib/url-card';
import { cn } from '@/lib/utils';

/**
 * Adds `raw` to the synonym list: trimmed, skipped when empty or already present
 * (case-insensitive). Shared by the "+" button, Enter and Save.
 */
export function withSynonym(list: string[], raw: string): string[] {
  const value = raw.trim();
  if (!value) return list;
  const lower = value.toLowerCase();
  return list.some(s => s.toLowerCase() === lower) ? list : [...list, value];
}

interface BrandFilters extends Record<string, unknown> {
  search: string;
}

const EMPTY_FILTERS: BrandFilters = { search: '' };

const COLUMNS = [
  { key: 'name', labelKey: 'brands.colName' },
  { key: 'synonyms', labelKey: 'brands.colSynonyms' },
] as const;
const DEFAULT_KEYS_JSON = JSON.stringify(COLUMNS.map(c => c.key));

/** Бренд — за назвою чи будь-яким синонімом (`q` уже в нижньому регістрі). */
const brandMatches = (b: BrandRow, q: string) =>
  b.name.toLowerCase().includes(q) || (b.synonyms ?? []).some(s => s.toLowerCase().includes(q));

/**
 * Бренди за стандартом списку з боковою панеллю (TECH-DEBT №25, рішення власника 2026-12-07 —
 * без винятку для довідників): клік / Enter по рядку — `activateRow` (панель увімкнена → панель,
 * вимкнена → картка); картка — вікно бренду в адресі (`?open=<id>`); олівець і «Відкрити картку»
 * — картка; кошик / «Помітити на видалення» і «Відновити» — у рядку й у панелі. Бренд, позначений
 * на видалення, — панель і картка лише на перегляд (TECH-DEBT №28).
 */
export default function BrandsTab() {
  const { t } = useTranslation('catalog');
  const { t: tc } = useTranslation('common');

  const columnDefs = useTranslatedColumns(COLUMNS, t);
  const listPage = useListPageNoBulk<BrandFilters>('catalog-brands', columnDefs);
  const { list, showDeleted, visibleColumns, detailPanel, panelConfig, features } = listPage;
  const sorting = useSortState('name', 'asc');

  const { filters, setField, applyFilter, saveFilter, resetFilters } = useListFilters(
    listPage,
    EMPTY_FILTERS,
  );
  const q = filters.search.trim().toLowerCase();

  const [loadError, setLoadError] = useState('');
  const [actionError, setActionError] = useState('');
  // Після відновлення: синоніми, яких бренд не отримав назад (BR-GOOD-007) — банер, а не лише тост,
  // щоб перелік не зник за кілька секунд.
  const [skippedNotice, setSkippedNotice] = useState('');
  const {
    items: brands,
    loading,
    reload,
  } = useDeletableRefList<BrandRow>({
    url: '/brands?limit=200',
    urlWithDeleted: '/brands?limit=200&showDeleted=true',
    cacheKey: 'cache:brands',
    showDeleted,
    setError: setLoadError,
    loadErrorText: t('common.loadError'),
  });
  const retryLoad = () => {
    setLoadError('');
    reload();
  };
  const filtered = useMemo(
    () => (q ? brands.filter(b => brandMatches(b, q)) : brands),
    [brands, q],
  );

  // ── Бокова панель: вибір за id — панель завжди показує свіжий рядок списку ──
  // Рядок пішов зі списку (пошук, видалення без «видалених») — вибір забуваємо.
  const { selectedId, selected, deselect, activate } = useSelectedRowId(filtered, {
    panelEnabled: detailPanel.enabled,
    loading,
  });

  // ── Картка: `?open=<id>` в адресі; створення — локальний стан ──
  const card = useUrlCard();
  const [creating, setCreating] = useState(false);
  const cardBrand = card.id ? (brands.find(b => b.id === card.id) ?? null) : null;
  // Під час анімації закриття вікно показує той самий бренд, а не «новий».
  const [shownBrand, setShownBrand] = useState<BrandRow | null>(null);
  useEffect(() => {
    if (cardBrand) setShownBrand(cardBrand);
  }, [cardBrand]);
  useEffect(() => {
    if (card.id) setCreating(false);
  }, [card.id]);

  // ── Позначити на видалення / відновити ──
  const { confirm, dialogProps } = useConfirm();
  // Відновлення повертає синоніми, яких бренд не отримав назад: їх уже має інший бренд (BR-GOOD-007).
  const noteSkipped = (restored: BrandRow) =>
    setSkippedNotice(
      restored.skippedSynonyms?.length
        ? t('brands.restoredSkippedSynonyms', {
            name: restored.name,
            synonyms: restored.skippedSynonyms.join(', '),
          })
        : '',
    );
  const {
    restoringIds,
    remove: removeItem,
    restore: restoreItem,
  } = useRemoveRestore({
    basePath: '/brands',
    confirm,
    afterChange: reload,
    setError: setActionError,
    fallbackError: { remove: t('common.deleteError'), restore: t('common.restoreError') },
  });
  const remove = (b: BrandRow) =>
    removeItem(b.id, {
      title: t('brands.removeConfirmTitle'),
      message: t('brands.removeConfirmMessage'),
      variant: 'destructive',
    });
  const restore = (b: BrandRow) =>
    restoreItem<BrandRow>(b.id, { successToast: t('brands.restored'), onRestored: noteSkipped });

  // ── Збережені подання (лише пошук) ──
  const { saved: savedFilters, remove: removeFilter } = listPage.savedFilters;
  const { activeSavedFilterId } = listPage;

  const activeCount = brands.filter(b => !b.deletedAt).length;
  const deletedCount = brands.length - activeCount;

  const brandPanel = (b: BrandRow) => (
    <div className="space-y-3">
      {b.deletedAt && <BrandDeletedBanner />}
      {buildPanelFields(b, BRAND_PANEL_SCHEMA, panelConfig.config, {
        synonyms: () => (b.synonyms?.length ? b.synonyms.join(', ') : '—'),
      }).map(f => (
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
          <Button variant="outline" size="sm" className="w-full" onClick={() => card.open(b.id)}>
            {tc('openCard')}
          </Button>
          {b.deletedAt ? (
            <Button
              variant="outline"
              size="sm"
              className="w-full"
              loading={restoringIds.has(b.id)}
              disabled={restoringIds.has(b.id)}
              onClick={() => void restore(b)}
            >
              {t('common.restore')}
            </Button>
          ) : (
            <Button
              variant="destructive"
              size="sm"
              className="w-full"
              onClick={() => void remove(b)}
            >
              {t('common.markForDeletion')}
            </Button>
          )}
        </div>
      </PanelSection>
    </div>
  );

  return (
    <div className="flex flex-col flex-1 min-h-0 gap-2">
      <p className="text-[13px] text-muted-foreground shrink-0">{t('brands.description')}</p>

      {features.savedFiltersEnabled && (
        <SavedFiltersBar<BrandFilters>
          saved={savedFilters}
          activeId={activeSavedFilterId}
          onApply={applyFilter}
          onSave={saveFilter}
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
              onSaveFilter={saveFilter}
              addLabel=""
            />
            <XlsxImportButton
              templateType="brands"
              importUrl="/xlsx/import/brands"
              onImportComplete={reload}
            />
            <Button
              leftIcon={<Plus className="h-4 w-4" />}
              onClick={() => {
                if (card.id) card.close();
                setCreating(true);
              }}
            >
              {t('brands.addButton')}
            </Button>
          </>
        }
      >
        <ListSearchInput
          value={filters.search}
          onChange={setField('search')}
          label={tc('searchPlaceholder')}
        />
      </ListFiltersRow>

      <ListLoadError error={loadError ? new Error(loadError) : null} onRetry={retryLoad} />
      {actionError && (
        <DismissibleBanner role="alert" tone="error" onClose={() => setActionError('')}>
          {actionError}
        </DismissibleBanner>
      )}
      {skippedNotice && (
        <DismissibleBanner role="status" tone="warning" onClose={() => setSkippedNotice('')}>
          {skippedNotice}
        </DismissibleBanner>
      )}

      <PanelListTable
        list={list}
        sorting={sorting}
        actionsHead={
          <TableHead className="text-right">
            {activeCount > 0 && (
              <span className="text-[12px] text-muted-foreground font-normal normal-case tracking-normal">
                {t('brands.active', { count: activeCount })}
                {deletedCount > 0 && !showDeleted && t('brands.archived', { count: deletedCount })}
              </span>
            )}
          </TableHead>
        }
        loading={loading}
        empty={
          !loadError &&
          filtered.length === 0 && (
            <ListEmptyState
              withoutDates
              icon={Tag}
              title={t('brands.emptyTitle')}
              description={t('brands.emptyDescription')}
              filtered={!!q}
              onResetFilters={resetFilters}
            />
          )
        }
        panel={
          <SchemaDetailPanel
            open={!!selected && detailPanel.enabled}
            onClose={deselect}
            title={selected?.name ?? ''}
            tabs={
              selected
                ? [{ key: 'info', label: tc('refList.tabInfo'), content: brandPanel(selected) }]
                : undefined
            }
            schema={BRAND_PANEL_SCHEMA}
            panelConfig={panelConfig}
          />
        }
      >
        {filtered.map(b => {
          const isDeleted = !!b.deletedAt;
          const isSelected = selectedId === b.id;
          const synonyms = b.synonyms ?? [];
          const extraCount = synonyms.length - 3;
          const openLabel = isDeleted ? tc('openCard') : tc('edit');
          return (
            <TableRow
              key={b.id}
              onClick={() => activate(b.id, () => card.open(b.id))}
              className={cn(
                'group',
                isDeleted && 'opacity-60',
                isSelected && detailPanel.enabled && 'bg-primary/5',
              )}
            >
              {visibleColumns.map(col =>
                col.key === 'name' ? (
                  <TableCell key="name" className="text-[13px] font-medium text-foreground">
                    <span>{b.name}</span>
                    {isDeleted && (
                      <Badge variant="secondary" className="ml-2 text-xs">
                        {t('common.deleted')}
                      </Badge>
                    )}
                  </TableCell>
                ) : (
                  <TableCell key="synonyms">
                    <div className="flex flex-wrap gap-1">
                      {synonyms.slice(0, 3).map(s => (
                        <Badge key={s} variant="secondary" className="text-[11px]">
                          {s}
                        </Badge>
                      ))}
                      {extraCount > 0 && (
                        <Badge variant="secondary" className="text-[11px] text-muted-foreground">
                          +{extraCount}
                        </Badge>
                      )}
                      {synonyms.length === 0 && (
                        <span className="text-[12px] text-muted-foreground">—</span>
                      )}
                    </div>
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
                    onClick={() => card.open(b.id)}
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
                      loading={restoringIds.has(b.id)}
                      disabled={restoringIds.has(b.id)}
                      onClick={() => void restore(b)}
                      className="text-success/70 hover:text-success hover:bg-success/10"
                      title={t('common.restore')}
                      aria-label={t('common.restore')}
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                    </Button>
                  ) : (
                    <RowDeleteButton
                      title={t('common.markForDeletion')}
                      onClick={() => void remove(b)}
                    />
                  )}
                </div>
              </TableCell>
            </TableRow>
          );
        })}
      </PanelListTable>

      <BrandModal
        open={creating || !!cardBrand}
        brand={creating ? null : (cardBrand ?? shownBrand)}
        onClose={() => (creating ? setCreating(false) : card.close())}
        onSaved={reload}
      />
      <ConfirmDialog {...dialogProps} />
    </div>
  );
}

/** Смуга над списком, яку користувач закриває сам: помилка дії чи пропущені синоніми. */
function DismissibleBanner({
  role,
  tone,
  onClose,
  children,
}: {
  role: 'alert' | 'status';
  tone: 'error' | 'warning';
  onClose: () => void;
  children: string;
}) {
  const { t } = useTranslation('common');
  return (
    <div
      role={role}
      className={cn(
        'flex items-start justify-between gap-2 text-[13px] rounded-lg px-4 py-2.5 shrink-0 border',
        tone === 'error'
          ? 'text-destructive-text bg-destructive-subtle border-destructive-border'
          : 'text-warning-text bg-warning-subtle border-warning/20',
      )}
    >
      <span>{children}</span>
      <button
        type="button"
        onClick={onClose}
        aria-label={t('close')}
        className="shrink-0 hover:opacity-70"
      >
        <X className="h-4 w-4" aria-hidden="true" />
      </button>
    </div>
  );
}

/** Смуга «позначено на видалення — лише перегляд» у панелі й картці бренду. */
function BrandDeletedBanner({ className }: { className?: string }) {
  const { t } = useTranslation('common');
  return (
    <div
      role="status"
      data-testid="brand-deleted-banner"
      className={cn(
        'rounded-lg border border-warning/40 bg-warning-subtle px-3 py-2 text-[13px] font-medium text-foreground',
        className,
      )}
    >
      {t('refList.readOnlyBanner')}
    </div>
  );
}

/** Картка бренду: створення, правка й перегляд позначеного на видалення (поля вимкнені). */
function BrandModal({
  open,
  brand,
  onClose,
  onSaved,
}: {
  open: boolean;
  /** Відкритий бренд; `null` — новий. */
  brand: BrandRow | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { t } = useTranslation('catalog');
  const [name, setName] = useState('');
  const [synonyms, setSynonyms] = useState<string[]>([]);
  const [synonymInput, setSynonymInput] = useState('');
  const [saving, setSaving] = useState(false);
  // Подвійний клік / Ctrl+Enter до перемальовки — один запит (стан `saving` ще старий).
  const inFlightRef = useRef(false);
  const [error, setError] = useState('');
  const readOnly = !!brand?.deletedAt;

  const brandId = brand?.id ?? null;
  useEffect(() => {
    if (!open) return;
    setName(brand?.name ?? '');
    setSynonyms(brand?.synonyms ?? []);
    setSynonymInput('');
    setError('');
    // eslint-disable-next-line react-hooks/exhaustive-deps -- лише відкриття / інший бренд
  }, [open, brandId]);

  // Будь-яка правка форми знімає текст попередньої помилки (напр. 409 «синонім уже зайнятий»):
  // інакше банер висів над уже виправленим полем до наступного «Зберегти».
  const addSynonym = () => {
    setSynonyms(list => withSynonym(list, synonymInput));
    setSynonymInput('');
    setError('');
  };
  const removeSynonym = (s: string) => {
    setSynonyms(list => list.filter(x => x !== s));
    setError('');
  };

  const canSave = !readOnly && !!name.trim();
  const save = async () => {
    if (!canSave || inFlightRef.current) return;
    inFlightRef.current = true;
    setSaving(true);
    setError('');
    try {
      // The text still sitting in the input counts too: saving right after typing, without
      // pressing "+" or Enter, used to drop it silently (owner report 2026-10-12).
      const payload = { name: name.trim(), synonyms: withSynonym(synonyms, synonymInput) };
      await apiFetch<BrandRow>(brand ? `/brands/${brand.id}` : '/brands', {
        method: brand ? 'PATCH' : 'POST',
        body: JSON.stringify(payload),
      });
      setSynonymInput('');
      onSaved();
      onClose();
    } catch (e: unknown) {
      setError(e instanceof Error && e.message ? e.message : t('common.saveError'));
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
        readOnly ? t('brands.viewTitle') : brand ? t('brands.editTitle') : t('brands.createTitle')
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
            {t('brands.save')}
          </Button>
        )
      }
    >
      {readOnly && <BrandDeletedBanner className="mb-4" />}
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
          label={t('brands.fieldName')}
          required
          value={name}
          onChange={e => {
            setName(e.target.value);
            setError('');
          }}
          placeholder={t('brands.fieldNamePlaceholder')}
          autoFocus={!readOnly}
          className="h-8 text-[13px]"
        />

        <div>
          <label className="block text-[13px] font-medium text-foreground mb-1.5">
            {t('brands.synonyms')}{' '}
            <span className="text-muted-foreground font-normal">
              {t('brands.synonymsOptional')}
            </span>
          </label>
          <p className="text-[12px] text-muted-foreground mb-2">{t('brands.synonymsHint')}</p>

          {synonyms.length > 0 && (
            <div className="flex flex-wrap gap-1.5 mb-2">
              {synonyms.map(s => (
                <span
                  key={s}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-secondary text-[12px] text-foreground"
                >
                  {s}
                  {!readOnly && (
                    <button
                      type="button"
                      onClick={() => removeSynonym(s)}
                      className="text-muted-foreground hover:text-destructive transition-colors"
                      aria-label={t('brands.removeSynonym', { synonym: s })}
                    >
                      <X className="h-3 w-3" aria-hidden="true" />
                    </button>
                  )}
                </span>
              ))}
            </div>
          )}

          {!readOnly && (
            <div className="flex gap-2">
              <input
                type="text"
                value={synonymInput}
                onChange={e => {
                  setSynonymInput(e.target.value);
                  setError('');
                }}
                onKeyDown={e => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    addSynonym();
                  }
                }}
                placeholder={t('brands.synonymPlaceholder')}
                className="flex-1 h-8 rounded-lg border border-border bg-transparent px-3 text-[13px] placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-primary/30 focus:border-primary"
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={addSynonym}
                disabled={!synonymInput.trim()}
                className="shrink-0"
              >
                <Plus className="h-3.5 w-3.5" />
              </Button>
            </div>
          )}
        </div>
      </fieldset>
    </Modal>
  );
}
