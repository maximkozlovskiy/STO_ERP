'use client';

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import dynamic from 'next/dynamic';
import { Pencil, Trash2, Upload, Tag, RefreshCw, Plus } from 'lucide-react';
import { useAuth, useRequireAuth } from '@/lib/auth';
import { apiFetch } from '@/lib/api-client';
import { toast } from '@/lib/toast';
import { pricingRulesKeys, usePricingRules } from '@/hooks/api/usePricingRules';
import { useQueryClient } from '@tanstack/react-query';
import { useDebounce } from '@/hooks/useDebounce';
import { useListPage } from '@/hooks/useListPage';
import { useSortState } from '@/hooks/useSortState';
import { useConfirm } from '@/hooks/useConfirm';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { ListEmptyState } from '@/components/ui/empty-state';
import { ListLoadError } from '@/components/ui/list-load-error';
import { ListFiltersRow, ListStatusRow } from '@/components/ui/list-toolbar';
import { ListSearchInput } from '@/components/ui/list-search-input';
import { StatusPill } from '@/components/ui/status-pill';
import { SavedFiltersBar, SaveFilterButton } from '@/components/ui/saved-filters-bar';
import { TableColumnsDropdown } from '@/components/ui/columns-dropdown';
import { DetailPanelToggle } from '@/components/ui/detail-panel-toggle';
import { ListTableLayout } from '@/components/ui/list-table-layout';
import { DetailPanel, PanelField, PanelSection } from '@/components/ui/detail-panel';
import {
  TableBody,
  TableRow,
  TableCell,
  TableLoadingRow,
  ListTableHeader,
} from '@/components/ui/table';
import { CatalogHelp } from '@/components/ui/help-popover';
import { buildPanelFields, schemaToPanelConfigFields } from '@/lib/panel-schema';
import { PRICING_RULE_PANEL_SCHEMA } from '@/lib/panel-schemas/pricing-rule';
import { activateRow } from '@/lib/row-activation';
import { useUrlCard } from '@/lib/url-card';
import { fmtMoney, fmtDate } from '@/lib/format';
import { cn } from '@/lib/utils';
import {
  type Brand,
  type PricingRule,
  type RuleForm,
  EMPTY_FORM,
  TYPE_LABELS,
  GOOD_TYPE_OPTIONS,
  buildCreatePayload,
  buildUpdatePayload,
  ruleToForm,
} from './types';
import PriceListImportModal from './PriceListImportModal';
import { getCached, setCache } from '@/lib/ref-cache';

// Heavy form modal — лише при першому відкритті (Створити/Редагувати правило).
// Виносимо у окремий chunk: Modal + 8+ Input/Select/Tier rows = ~350 LOC JSX, не
// потрібні поки користувач переглядає таблицю правил.
const RuleFormModal = dynamic(() => import('./RuleFormModal'), { ssr: false });

/**
 * Хто керує правилами: створює, змінює, видаляє, перераховує, бере шаблон списку розцінки.
 * Сервер на ці дії пускає лише OWNER / ADMIN (шаблон — ще XLSX_MANAGER, але сторінка йому
 * закрита). Комірник бачить правила й розцінює список — кнопки, що дали б 403, йому не показуємо.
 */
const RULE_MANAGER_ROLES = ['OWNER', 'ADMIN'];

const COLUMN_DEFS: Array<{ key: string; labelKey: string; defaultVisible?: boolean }> = [
  { key: 'date', labelKey: 'table.date', defaultVisible: true },
  { key: 'name', labelKey: 'table.name', defaultVisible: true },
  { key: 'type', labelKey: 'table.type', defaultVisible: true },
  { key: 'supplier', labelKey: 'table.supplier', defaultVisible: true },
  { key: 'brand', labelKey: 'table.brand', defaultVisible: true },
  { key: 'scope', labelKey: 'table.scope', defaultVisible: true },
  { key: 'value', labelKey: 'table.value', defaultVisible: true },
  { key: 'priority', labelKey: 'table.priority', defaultVisible: true },
  { key: 'status', labelKey: 'table.status', defaultVisible: true },
];
const COLUMNS_DEFAULT_KEYS_JSON = JSON.stringify(COLUMN_DEFS.map(c => c.key));
const RIGHT_ALIGNED = ['value', 'priority'] as const;

/** Порядок — серверний (новіші першими); сортованих колонок немає. */
const NO_SORT_KEYS: Partial<Record<string, string>> = {};

/** Масових дій немає: правила змінюються по одному. */
const NO_BULK = {
  count: 0,
  selected: new Set<string>() as ReadonlySet<string>,
  clear: () => undefined,
  allSelected: false,
  someSelected: false,
  toggleAll: () => undefined,
};

type StatusFilter = '' | 'active' | 'inactive';
const STATUS_FILTERS: readonly StatusFilter[] = ['', 'active', 'inactive'];

interface PricingRuleFilters extends Record<string, unknown> {
  search: string;
  status: StatusFilter;
}
const EMPTY_FILTERS: PricingRuleFilters = { search: '', status: '' };

function valueLabel(rule: PricingRule, t: TFunction): string {
  switch (rule.type) {
    case 'PERCENT':
    case 'COMPETITOR_PLUS':
      return rule.percentValue != null ? `+${rule.percentValue}%` : '—';
    case 'FIXED_AMOUNT':
      return rule.fixedAmount != null ? `+${fmtMoney(rule.fixedAmount)} ₴` : '—';
    case 'FIXED_PRICE':
      return rule.fixedPrice != null ? `${fmtMoney(rule.fixedPrice)} ₴` : '—';
    case 'COST_TIER':
      return rule.tiers && rule.tiers.length > 0
        ? t('value.grades', { count: rule.tiers.length })
        : '—';
    default:
      return '—';
  }
}

/** Колонка «Область»: список товарів > категорія (нова / стара текстова) > тип > усе. */
function scopeLabel(rule: PricingRule, t: TFunction): string {
  if (rule.goodsCount > 0) return t('row.goods', { n: rule.goodsCount });
  // Список є, але всі його товари видалені: правило ні на що не діє — це не «весь асортимент».
  if (rule.hasGoodsList) return t('row.goodsAllDeleted');
  if (rule.goodCategoryId) return t('row.category', { name: rule.goodCategoryName ?? '—' });
  if (rule.goodCategory) return t('row.categoryLegacy', { name: rule.goodCategory });
  if (rule.goodType) {
    const opt = GOOD_TYPE_OPTIONS.find(o => o.value === rule.goodType);
    return opt ? t(opt.labelKey) : rule.goodType;
  }
  return t('row.allAssortment');
}

/** Підказка до «Товари: N»: назви, якщо всі вони вмістились у `goodsPreview` (N ≤ 3). */
function scopeTitle(rule: PricingRule): string | undefined {
  if (rule.goodsCount === 0 || rule.goodsCount > rule.goodsPreview.length) return undefined;
  return rule.goodsPreview.map(g => g.name).join(', ');
}

const typeLabel = (rule: PricingRule, t: TFunction): string =>
  TYPE_LABELS[rule.type] ? t(TYPE_LABELS[rule.type]) : rule.type;

const supplierLabel = (rule: PricingRule, t: TFunction): string =>
  rule.supplierId ? (rule.supplierName ?? '—') : t('row.allAssortment');

function StatusBadge({ active }: { active: boolean }) {
  const { t } = useTranslation('pricingRules');
  return (
    <Badge variant={active ? 'success' : 'secondary'}>
      {active ? t('row.active') : t('row.inactive')}
    </Badge>
  );
}

function TiersList({ rule }: { rule: PricingRule }) {
  return (
    <div className="text-[12px] text-muted-foreground space-y-0.5 tabular-nums">
      {rule.tiers.map(tier => (
        <div key={tier.id}>
          {tier.costMin}–{tier.costMax ?? '∞'} ₴ → {tier.percentValue}%
        </div>
      ))}
    </div>
  );
}

// ─── Main page ────────────────────────────────────────────────────────────────

function PricingRulesInner() {
  useRequireAuth(['OWNER', 'ADMIN', 'STOREKEEPER']);
  const { employee } = useAuth();
  const canManage = RULE_MANAGER_ROLES.includes(employee?.role ?? '');

  const { t } = useTranslation('pricingRules');
  const { confirm, dialogProps } = useConfirm();
  const qc = useQueryClient();
  const { data: rules = [], isLoading: loading, error: loadError, refetch } = usePricingRules();
  // Фонова інвалідація: TanStack сам перезапитує активні queries. Чекати нічого — тому `: void`.
  const invalidateRules = useCallback(
    (): void => void qc.invalidateQueries({ queryKey: pricingRulesKeys.all }),
    [qc],
  );

  const columns = useMemo(() => COLUMN_DEFS.map(c => ({ ...c, label: t(c.labelKey) })), [t]);
  const listPage = useListPage<PricingRuleFilters>('pricing-rules', columns);
  const {
    changeFilter,
    filterSetter,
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
  const sorting = useSortState('createdAt', 'desc');

  const [filters, setFilters] = useState<PricingRuleFilters>(EMPTY_FILTERS);
  const setField = useCallback(
    <K extends keyof PricingRuleFilters>(key: K) =>
      filterSetter((value: PricingRuleFilters[K]) => setFilters(f => ({ ...f, [key]: value }))),
    [filterSetter],
  );
  const debouncedSearch = useDebounce(filters.search);

  const [brands, setBrands] = useState<Brand[]>([]);
  const [error, setError] = useState('');
  const [modal, setModal] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [editRule, setEditRule] = useState<PricingRule | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [applyingId, setApplyingId] = useState<string | null>(null);

  // tracking mounted state — refetch після create/update/delete не повинен setState
  // на unmounted компонент (race коли користувач перейшов на іншу сторінку).
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Пошук і статус — на клієнті: сервер віддає всі правила організації одним списком.
  const filteredRules = useMemo(() => {
    const q = debouncedSearch.trim().toLowerCase();
    return rules.filter(r => {
      if (filters.status === 'active' && !r.isActive) return false;
      if (filters.status === 'inactive' && r.isActive) return false;
      if (!q) return true;
      return (
        r.name.toLowerCase().includes(q) ||
        (r.supplierName ?? '').toLowerCase().includes(q) ||
        (r.brandName ?? '').toLowerCase().includes(q) ||
        (r.goodCategoryName ?? '').toLowerCase().includes(q) ||
        (r.goodCategory ?? '').toLowerCase().includes(q) ||
        r.goodsPreview.some(g => g.name.toLowerCase().includes(q))
      );
    });
  }, [rules, debouncedSearch, filters.status]);

  // ─── Вибір рядка (бокова панель) ────────────────────────────────────────────
  // Вибір — за id: панель завжди показує свіжий рядок списку (після редагування — нові дані).
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = selectedId ? (filteredRules.find(r => r.id === selectedId) ?? null) : null;
  useEffect(() => {
    if (!detailPanel.enabled) setSelectedId(null);
  }, [detailPanel.enabled]);
  // Рядок пішов зі списку (фільтр, видалення) — вибір забуваємо, щоб панель не відкрилась сама,
  // коли рядок повернеться.
  useEffect(() => {
    if (selectedId && !loading && !filteredRules.some(r => r.id === selectedId))
      setSelectedId(null);
  }, [selectedId, filteredRules, loading]);

  // `?open=<id>` — посилання на правило: панель увімкнена → правило в панелі; вимкнена → форма
  // редагування (керівникам). Параметр знімається після першого застосування, щоб вибір іншого
  // рядка не розходився з адресою.
  // Список не завантажився — посилання не «не знайдене»: чекаємо, поки помилку покаже банер.
  const { id: openId, close: closeCard } = useUrlCard();
  const handledOpenRef = useRef<string | null>(null);
  useEffect(() => {
    if (!openId || loading || loadError || handledOpenRef.current === openId) return;
    handledOpenRef.current = openId;
    const rule = rules.find(r => r.id === openId);
    if (!rule) toast.error(t('deepLink.notFound'));
    else if (detailPanel.enabled) setSelectedId(rule.id);
    else if (canManage) setEditRule(rule);
    closeCard();
  }, [openId, loading, loadError, rules, detailPanel.enabled, canManage, closeCard, t]);

  useEffect(() => {
    let cancelled = false;
    // sto-optimize: seed brands from ref-cache (used by catalog/BrandsTab + goods).
    // Товари сюди НЕ вантажимо: список товарів правила форма тягне сама
    // (GET /pricing-rules/:id/goods), а нові обираються через GoodPickerModal.
    const cachedBrands = getCached<Brand[]>('cache:brands');
    if (cachedBrands?.length) setBrands(cachedBrands);

    apiFetch<{ items: Brand[]; total: number }>('/brands')
      .then(brandsRes => {
        if (!cancelled) {
          setBrands(brandsRes.items);
          setCache('cache:brands', brandsRes.items);
        }
      })
      .catch((e: unknown) => {
        // Не блокуємо UI: правила можна редагувати без списку брендів.
        console.warn(t('errors.refDataLoad'), e);
      });
    return () => {
      cancelled = true;
    };
  }, [t]);

  const createRule = async (form: RuleForm) => {
    await apiFetch<PricingRule>('/pricing-rules', {
      method: 'POST',
      body: JSON.stringify(buildCreatePayload(form)),
    });
    invalidateRules();
  };

  const updateRule = async (form: RuleForm) => {
    if (!editRule) return;
    await apiFetch<PricingRule>(`/pricing-rules/${editRule.id}`, {
      method: 'PATCH',
      // Область іде ЯВНО І ЦІЛКОМ (null / [] для знятого) — див. buildUpdatePayload.
      body: JSON.stringify(buildUpdatePayload(form)),
    });
    if (mountedRef.current) setEditRule(null);
    invalidateRules();
  };

  const deleteRule = async (id: string) => {
    if (!(await confirm({ title: t('confirm.deleteTitle'), variant: 'destructive' }))) return;
    setDeletingId(id);
    try {
      await apiFetch<void>(`/pricing-rules/${id}`, { method: 'DELETE' });
      if (mountedRef.current) setError('');
      invalidateRules();
    } catch (e: unknown) {
      if (mountedRef.current) setError(e instanceof Error ? e.message : t('errors.delete'));
    } finally {
      if (mountedRef.current) setDeletingId(null);
    }
  };

  // POST /pricing-rules/:id/apply-all — негайно перерахувати ціни всіх товарів,
  // що підпадають під це правило (без очікування наступного PO/nightly job).
  const applyRule = async (rule: PricingRule) => {
    if (
      !(await confirm({
        title: t('confirm.applyTitle', { name: rule.name }),
        message: t('confirm.applyMessage'),
      }))
    )
      return;
    setApplyingId(rule.id);
    try {
      const res = await apiFetch<{ updated: number; noRule: number }>(
        `/pricing-rules/${rule.id}/apply-all`,
        { method: 'POST' },
      );
      if (mountedRef.current) setError('');
      // №17: товари без жодного правила ціну не змінюють — тост називає, скільки їх.
      toast.success(
        res.noRule > 0
          ? t('applyResult.doneNoRule', { n: res.updated, noRule: res.noRule })
          : t('applyResult.done', { n: res.updated }),
      );
    } catch (e: unknown) {
      if (mountedRef.current) setError(e instanceof Error ? e.message : t('errors.apply'));
    } finally {
      if (mountedRef.current) setApplyingId(null);
    }
  };

  // useMemo — НЕ оптимізація: форма скидає свій стан щоразу, коли змінюється `initial`
  // (useEffect([open, initial])). Новий об'єкт на кожен рендер сторінки (наприклад, після
  // фонового refetch правил) стирав би незбережені правки форми разом зі списком товарів.
  const editFormInitial = useMemo<RuleForm>(
    () => (editRule ? ruleToForm(editRule) : EMPTY_FORM),
    [editRule],
  );

  // ─── Збережені подання й фільтри ────────────────────────────────────────────
  const applyFilter = useCallback(
    (preset: { id: string; filters: PricingRuleFilters }) => {
      changeFilter(() => setFilters({ ...EMPTY_FILTERS, ...preset.filters }));
      setActiveSavedFilterId(preset.id);
    },
    [changeFilter, setActiveSavedFilterId],
  );
  const handleSaveFilter = useCallback(
    (name: string) => {
      const preset = saveFilter(name, filters);
      setActiveSavedFilterId(preset.id);
    },
    [saveFilter, filters, setActiveSavedFilterId],
  );
  const handleSelectStatus = useCallback(
    (v: string) => setField('status')(v as StatusFilter),
    [setField],
  );
  const hasFilters = !!filters.search || !!filters.status;
  const resetFilters = () => changeFilter(() => setFilters(EMPTY_FILTERS));

  // ─── Панель ─────────────────────────────────────────────────────────────────
  const panelTabs = (rule: PricingRule) => [
    {
      key: 'info',
      label: t('panel.tabInfo'),
      content: (
        <div className="space-y-3">
          {buildPanelFields(rule, PRICING_RULE_PANEL_SCHEMA, panelConfig.config, {
            isActive: () => <StatusBadge active={rule.isActive} />,
            type: () => typeLabel(rule, t),
            // Грейди — у тому ж полі «Значення», що й відсоток / сума інших типів.
            percentValue: () =>
              rule.type === 'COST_TIER' && rule.tiers.length > 0 ? (
                <TiersList rule={rule} />
              ) : (
                valueLabel(rule, t)
              ),
            roundTo: () =>
              rule.roundTo != null ? t('row.roundTo', { value: rule.roundTo }) : undefined,
            supplierName: () => supplierLabel(rule, t),
            goodsCount: () => scopeLabel(rule, t),
            goodsPreview: () =>
              rule.goodsPreview.length > 0
                ? rule.goodsCount > rule.goodsPreview.length
                  ? t('panel.goodsMore', {
                      names: rule.goodsPreview.map(g => g.name).join(', '),
                      n: rule.goodsCount - rule.goodsPreview.length,
                    })
                  : rule.goodsPreview.map(g => g.name).join(', ')
                : undefined,
          }).map(f => (
            <PanelField
              key={f.key}
              fieldKey={f.key}
              label={f.label}
              value={f.value}
              hidden={f.hidden}
            />
          ))}
          {canManage && (
            <PanelSection title={t('panel.sectionActions')}>
              <div className="flex flex-col gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  className="w-full"
                  leftIcon={<Pencil className="h-3.5 w-3.5" />}
                  onClick={() => setEditRule(rule)}
                >
                  {t('rowActions.edit')}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  className="w-full"
                  leftIcon={<RefreshCw className="h-3.5 w-3.5" />}
                  loading={applyingId === rule.id}
                  disabled={applyingId === rule.id}
                  onClick={() => void applyRule(rule)}
                >
                  {t('panel.apply')}
                </Button>
                <Button
                  variant="destructive"
                  size="sm"
                  className="w-full"
                  leftIcon={<Trash2 className="h-3.5 w-3.5" />}
                  loading={deletingId === rule.id}
                  disabled={deletingId === rule.id}
                  onClick={() => void deleteRule(rule.id)}
                >
                  {t('rowActions.delete')}
                </Button>
              </div>
            </PanelSection>
          )}
        </div>
      ),
    },
  ];

  const renderCell = (key: string, rule: PricingRule) => {
    switch (key) {
      case 'date':
        return (
          <TableCell
            key="date"
            className="text-[13px] text-muted-foreground whitespace-nowrap tabular-nums"
          >
            {fmtDate(rule.createdAt)}
          </TableCell>
        );
      case 'name':
        return (
          <TableCell key="name">
            <p className="text-[13px] font-medium text-foreground">{rule.name}</p>
            {rule.roundTo != null && (
              <p className="text-[11px] text-muted-foreground mt-0.5">
                {t('row.roundTo', { value: rule.roundTo })}
              </p>
            )}
          </TableCell>
        );
      case 'type':
        return (
          <TableCell key="type" className="text-[13px] text-muted-foreground">
            {typeLabel(rule, t)}
          </TableCell>
        );
      case 'supplier':
        return (
          <TableCell key="supplier" className="text-[13px] text-muted-foreground">
            {supplierLabel(rule, t)}
          </TableCell>
        );
      case 'brand':
        return (
          <TableCell key="brand" className="text-[13px] text-muted-foreground">
            {rule.brandName ? (
              <Badge variant="secondary">{rule.brandName}</Badge>
            ) : (
              <span className="text-muted-foreground/40">—</span>
            )}
          </TableCell>
        );
      case 'scope':
        return (
          <TableCell
            key="scope"
            className="text-[13px] text-muted-foreground tabular-nums"
            title={scopeTitle(rule)}
          >
            {scopeLabel(rule, t)}
          </TableCell>
        );
      case 'value':
        return (
          <TableCell
            key="value"
            className="text-[13px] font-medium text-foreground text-right tabular-nums"
          >
            {rule.type === 'COST_TIER' && rule.tiers.length > 0 ? (
              <TiersList rule={rule} />
            ) : (
              valueLabel(rule, t)
            )}
          </TableCell>
        );
      case 'priority':
        return (
          <TableCell
            key="priority"
            className="text-[13px] text-muted-foreground text-right tabular-nums"
          >
            {rule.priority}
          </TableCell>
        );
      case 'status':
        return (
          <TableCell key="status">
            <StatusBadge active={rule.isActive} />
          </TableCell>
        );
      default:
        return null;
    }
  };

  return (
    <div className="page-fill p-4 md:p-6">
      <div className="page-header">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="page-title">{t('title')}</h1>
            {/* Ієрархія правил — good.md «Ціноутворення», BR-GOOD-009..011 */}
            <CatalogHelp ns="pricingRules" topic="help" align="start" width="lg" />
          </div>
          <p className="page-subtitle">{t('subtitle')}</p>
        </div>
      </div>

      {features.savedFiltersEnabled && (
        <SavedFiltersBar<PricingRuleFilters>
          saved={savedFilters}
          activeId={activeSavedFilterId}
          onApply={applyFilter}
          onSave={handleSaveFilter}
          onRemove={removeFilter}
          hideSaveButton
        />
      )}

      <ListStatusRow label={t('table.status')}>
        {STATUS_FILTERS.map(s => (
          <StatusPill
            key={s || 'all'}
            value={s}
            label={t(`statusFilter.${s || 'all'}`)}
            active={filters.status === s}
            onSelect={handleSelectStatus}
          />
        ))}
      </ListStatusRow>

      <ListFiltersRow
        actions={
          <>
            {features.savedFiltersEnabled && <SaveFilterButton onSave={handleSaveFilter} />}
            <TableColumnsDropdown
              table={listPage.tableColumns}
              defaultKeysJson={COLUMNS_DEFAULT_KEYS_JSON}
            />
            <DetailPanelToggle enabled={detailPanel.enabled} onToggle={detailPanel.toggle} />
            <Button
              type="button"
              variant="outline"
              leftIcon={<Upload className="h-4 w-4" />}
              onClick={() => setImportOpen(true)}
            >
              {t('actions.priceList')}
            </Button>
            {canManage && (
              <Button
                leftIcon={<Plus className="h-4 w-4" />}
                onClick={() => {
                  setError('');
                  setModal(true);
                }}
              >
                {t('actions.rule')}
              </Button>
            )}
          </>
        }
      >
        <ListSearchInput
          value={filters.search}
          onChange={setField('search')}
          label={t('searchPlaceholder')}
        />
      </ListFiltersRow>

      <ListLoadError error={loadError} onRetry={() => void refetch()} />

      {error && (
        <div
          role="alert"
          className="mb-2 text-[13px] text-destructive-text bg-destructive-subtle border border-destructive-border rounded-lg px-4 py-2.5"
        >
          {error}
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
            tabs={selected ? panelTabs(selected) : undefined}
            configFields={schemaToPanelConfigFields(PRICING_RULE_PANEL_SCHEMA, panelConfig.config)}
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
          {loading && <TableLoadingRow colSpan={colSpan} />}
          {!loading && !loadError && filteredRules.length === 0 && (
            <TableRow>
              <TableCell colSpan={colSpan} className="p-0">
                <ListEmptyState
                  icon={Tag}
                  title={t('empty.title')}
                  description={t('empty.description')}
                  filtered={hasFilters}
                  onResetFilters={resetFilters}
                />
              </TableCell>
            </TableRow>
          )}
          {!loading &&
            filteredRules.map(rule => {
              const isSelected = selectedId === rule.id;
              // Стандарт списку: панель увімкнена — клік показує/ховає панель; вимкнена — форма
              // правила (лише керівникам; комірнику з вимкненою панеллю рядок не клікабельний).
              const clickable = detailPanel.enabled || canManage;
              return (
                <TableRow
                  key={rule.id}
                  onClick={
                    clickable
                      ? () =>
                          activateRow({
                            panelEnabled: detailPanel.enabled,
                            isSelected,
                            select: () => setSelectedId(rule.id),
                            deselect: () => setSelectedId(null),
                            open: canManage ? () => setEditRule(rule) : undefined,
                          })
                      : undefined
                  }
                  className={cn(
                    'group transition-colors',
                    clickable && 'cursor-pointer',
                    !rule.isActive && 'opacity-60',
                    isSelected && detailPanel.enabled && 'bg-primary/5',
                  )}
                >
                  {visibleColumns.map(col => renderCell(col.key, rule))}
                  <TableCell className="text-right" onClick={e => e.stopPropagation()}>
                    {canManage && (
                      <div className="flex items-center justify-end gap-1">
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          onClick={() => void applyRule(rule)}
                          disabled={applyingId === rule.id}
                          title={t('rowActions.apply')}
                          aria-label={`${t('rowActions.apply')}: ${rule.name}`}
                          className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
                        >
                          <RefreshCw
                            className={cn('h-3.5 w-3.5', applyingId === rule.id && 'animate-spin')}
                          />
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          onClick={() => setEditRule(rule)}
                          title={t('rowActions.edit')}
                          aria-label={`${t('rowActions.edit')}: ${rule.name}`}
                          className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
                        >
                          <Pencil className="h-3.5 w-3.5" />
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          onClick={() => void deleteRule(rule.id)}
                          disabled={deletingId === rule.id}
                          title={t('rowActions.delete')}
                          aria-label={`${t('rowActions.delete')}: ${rule.name}`}
                          className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100 text-destructive/70 hover:text-destructive hover:bg-destructive/10"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                    )}
                  </TableCell>
                </TableRow>
              );
            })}
        </TableBody>
      </ListTableLayout>

      <PriceListImportModal
        open={importOpen}
        onClose={() => setImportOpen(false)}
        canManage={canManage}
      />

      {/* Create rule modal */}
      <RuleFormModal
        open={modal}
        onClose={() => setModal(false)}
        onSave={createRule}
        initial={EMPTY_FORM}
        brands={brands}
      />

      {/* Edit rule modal */}
      <RuleFormModal
        open={!!editRule}
        onClose={() => setEditRule(null)}
        onSave={updateRule}
        initial={editFormInitial}
        initialCreatedAt={editRule?.createdAt ?? null}
        ruleId={editRule?.id ?? null}
        brands={brands}
      />
      <ConfirmDialog {...dialogProps} />
    </div>
  );
}

// Suspense-обгортка для useSearchParams (`useUrlCard`, вимога Next.js static export).
export default function PricingRulesClient() {
  return (
    <Suspense fallback={null}>
      <PricingRulesInner />
    </Suspense>
  );
}
