'use client';

import { Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Wallet } from 'lucide-react';
import { SUPPLIER_PAYMENT_STATUS_BADGE } from '@sto/shared';
import { apiFetch } from '@/lib/api-client';
import { useAuth } from '@/lib/auth';
import { invalidatePurchaseSideEffects } from '@/lib/cache-invalidation';
import {
  supplierPaymentsKeys,
  useSupplierPaymentsList,
  useConfirmSupplierPayment,
  useCancelSupplierPayment,
  type SupplierPayment,
} from '@/hooks/api/useSupplierPayments';
import { paymentMethodDisplayName, usePaymentMethodOptions } from '@/hooks/api/usePaymentMethods';
import { EMPTY_ITEMS } from '@/hooks/api/usePaginatedList';
import { useConfirm } from '@/hooks/useConfirm';
import { useDebounce } from '@/hooks/useDebounce';
import { useListPage } from '@/hooks/useListPage';
import { useSortState } from '@/hooks/useSortState';
import { ListFiltersRow, ListStatusRow } from '@/components/ui/list-toolbar';
import { ListSearchInput } from '@/components/ui/list-search-input';
import { DateRangeFilter } from '@/components/ui/date-range-filter';
import { SavedFiltersBar, SaveFilterButton } from '@/components/ui/saved-filters-bar';
import { TableColumnsDropdown } from '@/components/ui/columns-dropdown';
import { DetailPanelToggle } from '@/components/ui/detail-panel-toggle';
import { ListTableLayout } from '@/components/ui/list-table-layout';
import { ListEmptyState } from '@/components/ui/empty-state';
import { ListLoadError } from '@/components/ui/list-load-error';
import { RowActionsMenu, type RowMenuAction } from '@/components/ui/row-actions-menu';
import {
  TableBody,
  TableRow,
  TableCell,
  MoneyCell,
  TableLoadingRow,
  ListTableHeader,
} from '@/components/ui/table';
import { DetailPanel, PanelField, PanelSection } from '@/components/ui/detail-panel';
import { StatusPill } from '@/components/ui/status-pill';
import { Pagination } from '@/components/ui/pagination';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import type { PaymentReversalTarget } from '@/components/ui/PaymentReversalModal';
import { paymentSourceTypeLabel, supplierPaymentStatusLabel } from '@/i18n/enumLabel';
import { buildPanelFields, schemaToPanelConfigFields } from '@/lib/panel-schema';
import { SUPPLIER_PAYMENT_PANEL_SCHEMA } from '@/lib/panel-schemas/supplier-payment';
import { activateRow } from '@/lib/row-activation';
import { useUrlCard } from '@/lib/url-card';
import { cn } from '@/lib/utils';
import { fmtBankCurrencySuffix, fmtDate, fmtMoney } from '@/lib/format';
import { newIdempotencyKey } from '@/lib/idempotency-key';
import { toast } from '@/lib/toast';
import { SUPPLIER_PAYMENT_URL_PARAM } from '../supplier-payments/supplier-payment-href';
import { SupplierPaymentReversalModal } from './SupplierPaymentReversalModal';

/** Ролі маршрутів дій з оплатою постачальнику (`confirm` / `cancel` / `reverse`). */
const SUPPLIER_PAYMENT_ACTION_ROLES: readonly string[] = ['OWNER', 'ADMIN', 'ACCOUNTANT'];

/** Фільтр статусу: «Чернетки» першими — заради них вкладка й з'явилась (BR-SUPPAY-014). */
const STATUS_FILTERS = ['DRAFT', '', 'CONFIRMED', 'CANCELLED', 'REVERSED'] as const;

const COLUMN_DEFS: Array<{ key: string; labelKey: string; defaultVisible?: boolean }> = [
  { key: 'number', labelKey: 'list.columns.number', defaultVisible: true },
  { key: 'date', labelKey: 'list.columns.date', defaultVisible: true },
  { key: 'supplier', labelKey: 'list.columns.supplier', defaultVisible: true },
  { key: 'source', labelKey: 'list.columns.source', defaultVisible: true },
  { key: 'method', labelKey: 'list.columns.method', defaultVisible: false },
  { key: 'order', labelKey: 'list.columns.order', defaultVisible: true },
  { key: 'amount', labelKey: 'list.columns.amount', defaultVisible: true },
  { key: 'status', labelKey: 'list.columns.status', defaultVisible: true },
];
const COLUMNS_DEFAULT_KEYS_JSON = JSON.stringify(COLUMN_DEFS.map(c => c.key));

/** Колонка → поле сортування `GET /supplier-payments` (`sortBy`). */
const SORT_KEYS: Partial<Record<string, string>> = {
  number: 'number',
  date: 'documentDate',
  amount: 'amount',
};

/** Масових дій немає: проводять, скасовують і сторнують по одній оплаті. */
const NO_BULK = {
  count: 0,
  selected: new Set<string>() as ReadonlySet<string>,
  clear: () => undefined,
  allSelected: false,
  someSelected: false,
  toggleAll: () => undefined,
};

interface SupplierPaymentFilters extends Record<string, unknown> {
  status: string;
  search: string;
  dateFrom: string;
  dateTo: string;
}

const DEFAULT_FILTERS: SupplierPaymentFilters = {
  status: 'DRAFT',
  search: '',
  dateFrom: '',
  dateTo: '',
};

/** Сума у валюті оплати (валюта її джерела коштів), не завжди «₴». */
const amountText = (p: Pick<SupplierPayment, 'amount' | 'currencyCode'>) =>
  `${fmtMoney(p.amount)} ${fmtBankCurrencySuffix(p.currencyCode)}`;

/** Поля панелі, які має лише оплата в іноземній валюті. */
const FOREIGN_ONLY_FIELDS: ReadonlySet<string> = new Set(['totalAmountBase', 'rateUsed']);

/** Оплата в іноземній валюті — тоді в панелі є «Сума в гривні» й курс. */
const isForeign = (p: Pick<SupplierPayment, 'currencyCode'>) =>
  fmtBankCurrencySuffix(p.currencyCode) !== '₴';

const reversalTarget = (p: SupplierPayment): PaymentReversalTarget => ({
  id: p.id,
  amountText: amountText(p),
  dateText: p.documentDate ? fmtDate(p.documentDate) : '—',
  partyName: p.supplierName ?? null,
  methodCode: p.method,
});

/**
 * Оплата за посиланням (`?openPayment=<id>`) — `GET /supplier-payments/:id`: перелік фільтра за id
 * не має, а картка одна. Кеш — `supplierPaymentsKeys.detail(id)`, його скидає й сторно, й
 * проведення (`invalidateAfterPayment`).
 */
function useLinkedSupplierPayment(id: string | null) {
  const { employee } = useAuth();
  return useQuery({
    queryKey: supplierPaymentsKeys.detail(id ?? ''),
    queryFn: ({ signal }) => apiFetch<SupplierPayment>(`/supplier-payments/${id}`, { signal }),
    enabled: !!employee && !!id,
    staleTime: 30_000,
  });
}

const isNotFound = (e: unknown) =>
  !!e && typeof e === 'object' && (e as { status?: unknown }).status === 404;

interface Props {
  /** Відкрити картку замовлення-підстави (роль має доступ до картки, BR-PO-015). */
  onOpenOrder?: (id: string) => void;
}

/**
 * Оплати постачальникам у «Купівлі» (рішення власника 2026-10-30, TECH-DEBT (б) №36) — список за
 * стандартом бокової панелі (TECH-DEBT №25, `docs/PATTERNS.md`): клік по рядку показує оплату в
 * панелі (окремої картки оплати немає), дії рядка (меню «⋯») і панелі — ті самі. Чернетку можна
 * «Провести» (з ключем ідемпотентності; сервер перевіряє статус замовлення, зміну й залишок каси —
 * BR-SUPPAY-015) або «Скасувати». Проведену банківську оплату — «Сторнувати» з причиною
 * (BR-SUPPAY-017); касову сторнують у касі. Посилання `?openPayment=<id>` (журнал автоматизації,
 * дзвіночок, стара адреса `/supplier-payments/<id>`) показує цю оплату в панелі (TECH-DEBT №79).
 */
function SupplierPaymentsTabInner({ onOpenOrder }: Props) {
  const { t } = useTranslation('supplierPayments');
  const { t: tPayments } = useTranslation('payments');
  const role = useAuth().employee?.role ?? '';
  const canAct = SUPPLIER_PAYMENT_ACTION_ROLES.includes(role);

  const columns = useMemo(() => COLUMN_DEFS.map(c => ({ ...c, label: t(c.labelKey) })), [t]);
  const listPage = useListPage<SupplierPaymentFilters>('supplier-payments', columns, {
    defaultLimit: 20,
  });
  const {
    page,
    setPage,
    changeFilter,
    filterSetter,
    visibleColumns,
    detailPanel,
    panelConfig,
    savedFilters: { saved: savedFilters, save: saveFilter, remove: removeFilter },
    features,
    limit,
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

  const [filters, setFilters] = useState<SupplierPaymentFilters>(DEFAULT_FILTERS);
  const setField = useCallback(
    <K extends keyof SupplierPaymentFilters>(key: K) =>
      filterSetter((value: SupplierPaymentFilters[K]) => setFilters(f => ({ ...f, [key]: value }))),
    [filterSetter],
  );
  const debouncedSearch = useDebounce(filters.search);

  // Оплата за посиланням — список відібраний до неї (як реєстр «Оплати клієнтів», BR-PAY-036).
  const card = useUrlCard(SUPPLIER_PAYMENT_URL_PARAM);
  const openId = card.id;

  const listQuery = useSupplierPaymentsList({
    status: filters.status,
    page,
    limit,
    q: debouncedSearch.trim(),
    dateFrom: filters.dateFrom,
    dateTo: filters.dateTo,
    sortBy: sorting.sort.sortBy,
    sortDir: sorting.sort.sortDir,
  });
  const linkedQuery = useLinkedSupplierPayment(openId);
  const linkedNotFound = !!openId && isNotFound(linkedQuery.error);

  const listItems = listQuery.data?.items;
  const linked = linkedQuery.data;
  // Стабільний масив: від нього залежать ефекти вибору рядка.
  const items = useMemo<SupplierPayment[]>(
    () =>
      openId
        ? linked
          ? [linked]
          : (EMPTY_ITEMS as unknown as SupplierPayment[])
        : (listItems ?? (EMPTY_ITEMS as unknown as SupplierPayment[])),
    [openId, linked, listItems],
  );
  const loading = openId ? linkedQuery.isLoading : listQuery.isLoading;
  const error = openId ? (linkedNotFound ? null : linkedQuery.error) : listQuery.error;
  const refetch = openId ? linkedQuery.refetch : listQuery.refetch;
  const total = listQuery.data?.total ?? 0;
  const totalPages = Math.ceil(total / limit) || 1;

  const { data: methods } = usePaymentMethodOptions();
  const methodName = useCallback(
    (code: string) =>
      paymentMethodDisplayName(methods, code, c => tPayments(`methodSystem.${c}`)) ?? code,
    [methods, tPayments],
  );

  // Вибір — за id: панель завжди показує свіжий рядок (після сторно — «Сторновано»).
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = selectedId ? (items.find(p => p.id === selectedId) ?? null) : null;
  useEffect(() => {
    if (!detailPanel.enabled) setSelectedId(null);
  }, [detailPanel.enabled]);
  // Рядок пішов зі сторінки (фільтр, інша сторінка) — вибір забуваємо, щоб панель не відкрилась
  // сама, коли рядок повернеться.
  useEffect(() => {
    if (selectedId && !loading && !items.some(p => p.id === selectedId)) setSelectedId(null);
  }, [selectedId, items, loading]);
  // Оплата за посиланням — одразу в панелі (якщо панель увімкнена).
  useEffect(() => {
    if (openId && detailPanel.enabled && items[0]?.id === openId) setSelectedId(openId);
  }, [openId, items, detailPanel.enabled]);

  const [busyId, setBusyId] = useState<string | null>(null);
  const [formError, setFormError] = useState('');
  const { confirm, dialogProps } = useConfirm();
  // Оплата у вікні сторно лишається й після закриття — вміст не зникає під час анімації виходу.
  const [reversing, setReversing] = useState<PaymentReversalTarget | null>(null);
  const [reversalOpen, setReversalOpen] = useState(false);
  const closeReversal = useCallback(() => setReversalOpen(false), []);

  const confirmMut = useConfirmSupplierPayment();
  const cancelMut = useCancelSupplierPayment();
  const queryClient = useQueryClient();

  const runDraftAction = useCallback(
    async (p: SupplierPayment, kind: 'confirm' | 'cancel') => {
      const ok =
        kind === 'confirm'
          ? await confirm({
              title: t('list.confirmDialog.title', { number: p.number }),
              message: t('list.confirmDialog.message', {
                amount: amountText(p),
                supplier: p.supplierName ?? '—',
                source: p.sourceName ?? '—',
              }),
              confirmLabel: t('list.confirm'),
            })
          : await confirm({
              title: t('list.cancelDialog.title', { number: p.number }),
              message: t('list.cancelDialog.message'),
              confirmLabel: t('list.cancelDialog.confirmLabel'),
              cancelLabel: t('list.cancelDialog.keep'),
              variant: 'destructive',
            });
      if (!ok) return;
      setBusyId(p.id);
      setFormError('');
      try {
        if (kind === 'confirm') {
          await confirmMut.mutateAsync({ id: p.id, idempotencyKey: newIdempotencyKey() });
          // Проведення чернетки з каси видає готівку: залишок і рядки каси, баланси й звіти —
          // те саме, що після «Оплатити» у вікні оплати.
          invalidatePurchaseSideEffects(queryClient);
        } else {
          await cancelMut.mutateAsync(p.id);
        }
        if (features.toastEnabled) {
          toast.success(
            t(kind === 'confirm' ? 'list.toast.confirmed' : 'list.toast.cancelled', {
              number: p.number,
            }),
          );
        }
      } catch (e) {
        const msg = e instanceof Error ? e.message : t('list.loadError');
        setFormError(msg);
        if (features.toastEnabled) toast.error(msg);
      } finally {
        setBusyId(null);
      }
    },
    [confirm, confirmMut, cancelMut, queryClient, features.toastEnabled, t],
  );

  /** Дії з оплатою — однакові в меню рядка й у панелі (стандарт списку з боковою панеллю). */
  const actionsFor = (p: SupplierPayment): RowMenuAction[] => {
    const actions: RowMenuAction[] = [];
    const busy = busyId !== null;
    if (canAct && p.status === 'DRAFT') {
      actions.push(
        {
          key: 'confirm',
          label: t('list.actions.confirm'),
          ...(busy ? { disabledReason: t('list.actions.busy') } : {}),
          onSelect: () => void runDraftAction(p, 'confirm'),
        },
        {
          key: 'cancel',
          label: t('list.actions.cancel'),
          destructive: true,
          ...(busy ? { disabledReason: t('list.actions.busy') } : {}),
          onSelect: () => void runDraftAction(p, 'cancel'),
        },
      );
    }
    // BR-SUPPAY-017: «Сторнувати» — лише проведена БАНКІВСЬКА оплата. Касову сторнують у касі
    // (пункт видно вимкненим із поясненням); рознесену з рядка виписки — скасуванням рознесення
    // (пункт є, сервер відповідає 400 з поясненням, вікно сторно його показує).
    if (canAct && p.status === 'CONFIRMED') {
      actions.push(
        p.sourceType === 'BANK_ACCOUNT'
          ? {
              key: 'reverse',
              label: t('list.actions.reverse'),
              destructive: true,
              onSelect: () => {
                setFormError('');
                setReversing(reversalTarget(p));
                setReversalOpen(true);
              },
            }
          : {
              key: 'reverse',
              label: t('list.actions.reverse'),
              destructive: true,
              disabledReason: t('list.actions.cashReverseHint'),
              onSelect: () => undefined,
            },
      );
    }
    if (p.purchaseOrderId && onOpenOrder) {
      const poId = p.purchaseOrderId;
      actions.push({
        key: 'openOrder',
        label: t('list.actions.openOrder'),
        onSelect: () => onOpenOrder(poId),
      });
    }
    return actions;
  };

  const sourceText = (p: SupplierPayment): string => {
    const type = paymentSourceTypeLabel(p.sourceType);
    return p.sourceName ? t('list.sourceWithName', { type, name: p.sourceName }) : type;
  };

  const statusBadge = (p: SupplierPayment) => (
    <Badge variant={SUPPLIER_PAYMENT_STATUS_BADGE[p.status] ?? 'secondary'}>
      {supplierPaymentStatusLabel(p.status)}
    </Badge>
  );

  const orderRef = (p: SupplierPayment) =>
    p.purchaseOrderId && p.purchaseOrderNumber && onOpenOrder ? (
      <button
        type="button"
        className="text-primary hover:underline underline-offset-2"
        aria-label={t('list.openOrder', { number: p.purchaseOrderNumber })}
        onClick={e => {
          e.stopPropagation();
          onOpenOrder(p.purchaseOrderId!);
        }}
      >
        {p.purchaseOrderNumber}
      </button>
    ) : (
      (p.purchaseOrderNumber ?? '—')
    );

  const pickStatus = useCallback(
    (value: string) => {
      setFormError('');
      setField('status')(value);
    },
    [setField],
  );

  const applyFilter = useCallback(
    (preset: { id: string; filters: SupplierPaymentFilters }) => {
      changeFilter(() => setFilters({ ...DEFAULT_FILTERS, ...preset.filters }));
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
  const hasFilters = !!(filters.search || filters.dateFrom || filters.dateTo);
  const resetFilters = () =>
    changeFilter(() => setFilters(f => ({ ...DEFAULT_FILTERS, status: f.status })));

  const panelTabs = (p: SupplierPayment) => {
    const actions = actionsFor(p);
    return [
      {
        key: 'info',
        label: t('list.panel.tabInfo'),
        content: (
          <div className="space-y-3">
            {buildPanelFields(p, SUPPLIER_PAYMENT_PANEL_SCHEMA, panelConfig.config, {
              status: () => statusBadge(p),
              amount: () => amountText(p),
              totalAmountBase: () =>
                isForeign(p) && p.totalAmountBase != null
                  ? `${fmtMoney(p.totalAmountBase)} ₴`
                  : undefined,
              rateUsed: () => (isForeign(p) && p.rateUsed != null ? String(p.rateUsed) : undefined),
              sourceName: () => sourceText(p),
              method: () => methodName(p.method),
              purchaseOrderNumber: () => (p.purchaseOrderNumber ? orderRef(p) : undefined),
            })
              // Гривневий еквівалент і курс — лише в оплати в іноземній валюті (у гривневої вони
              // збігаються із сумою й порожні).
              .filter(f => isForeign(p) || !FOREIGN_ONLY_FIELDS.has(f.key))
              .map(f => (
                <PanelField
                  key={f.key}
                  fieldKey={f.key}
                  label={f.label}
                  value={f.value}
                  hidden={f.hidden}
                />
              ))}
            {actions.length > 0 && (
              <PanelSection title={t('list.panel.sectionActions')}>
                <div className="flex flex-col gap-2">
                  {actions.map(a => (
                    <div key={a.key} className="flex flex-col gap-1">
                      <Button
                        variant={a.destructive ? 'destructive' : 'outline'}
                        size="sm"
                        className="w-full"
                        disabled={!!a.disabledReason}
                        loading={busyId === p.id && (a.key === 'confirm' || a.key === 'cancel')}
                        onClick={a.onSelect}
                      >
                        {a.label}
                      </Button>
                      {a.disabledReason && (
                        <p className="text-[12px] text-muted-foreground">{a.disabledReason}</p>
                      )}
                    </div>
                  ))}
                </div>
              </PanelSection>
            )}
          </div>
        ),
      },
    ];
  };

  const emptyTitle = filters.status === 'DRAFT' ? t('list.emptyDrafts') : t('list.empty');

  return (
    <div className="flex flex-col flex-1 min-h-0 gap-3">
      {/* За посиланням список відібраний до однієї оплати — подань і фільтрів тут немає (Bug #1083). */}
      {features.savedFiltersEnabled && !openId && (
        <SavedFiltersBar<SupplierPaymentFilters>
          saved={savedFilters}
          activeId={activeSavedFilterId}
          onApply={applyFilter}
          onSave={handleSaveFilter}
          onRemove={removeFilter}
          hideSaveButton
        />
      )}

      {openId ? (
        <div
          role="status"
          className="flex flex-wrap items-center gap-3 shrink-0 text-[13px] rounded-lg border border-border bg-muted/40 px-4 py-2"
        >
          <span>
            {!loading && items.length === 0
              ? t('list.deepLink.notFound')
              : t('list.deepLink.shown')}
          </span>
          <Button variant="outline" size="sm" onClick={card.close}>
            {t('list.deepLink.showAll')}
          </Button>
          {/* Без тогла вимкнена панель лишала б оплату за посиланням без подробиць і без дій. */}
          <DetailPanelToggle enabled={detailPanel.enabled} onToggle={detailPanel.toggle} />
        </div>
      ) : (
        <>
          <ListStatusRow label={t('list.statusLabel')}>
            {STATUS_FILTERS.map(code => (
              <StatusPill
                key={code || 'all'}
                value={code}
                label={
                  code === ''
                    ? t('list.all')
                    : code === 'DRAFT'
                      ? t('list.drafts')
                      : supplierPaymentStatusLabel(code)
                }
                active={filters.status === code}
                onSelect={pickStatus}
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
              </>
            }
          >
            <ListSearchInput
              value={filters.search}
              onChange={setField('search')}
              label={t('list.searchPlaceholder')}
            />
            <DateRangeFilter
              from={filters.dateFrom}
              to={filters.dateTo}
              onFromChange={setField('dateFrom')}
              onToChange={setField('dateTo')}
            />
          </ListFiltersRow>
          {filters.status === 'DRAFT' && (
            <p className="text-[12px] text-muted-foreground">{t('list.help')}</p>
          )}
        </>
      )}

      {formError && (
        <div
          role="alert"
          className="text-[13px] text-destructive-text bg-destructive-subtle border border-destructive-border rounded-lg px-3 py-2"
        >
          {formError}
        </div>
      )}
      <ListLoadError error={error} onRetry={() => void refetch()} />

      <ListTableLayout
        list={list}
        bulk={NO_BULK}
        bulkActions={[]}
        panel={
          <DetailPanel
            open={!!selected && detailPanel.enabled}
            onClose={() => setSelectedId(null)}
            title={selected ? t('list.panel.title', { number: selected.number }) : ''}
            subtitle={selected?.supplierName ?? undefined}
            tabs={selected ? panelTabs(selected) : undefined}
            configFields={schemaToPanelConfigFields(
              SUPPLIER_PAYMENT_PANEL_SCHEMA,
              panelConfig.config,
            )}
            onToggleField={panelConfig.toggleField}
            onReorderFields={panelConfig.reorderFields}
            onReset={panelConfig.reset}
          />
        }
      >
        <ListTableHeader
          list={list}
          sorting={sorting}
          sortKeys={SORT_KEYS}
          rightAligned={['amount']}
          bulk={NO_BULK}
          selectAllLabel=""
        />
        <TableBody>
          {loading && <TableLoadingRow colSpan={colSpan} className="py-10" />}
          {!loading && !error && items.length === 0 && (
            <TableRow>
              <TableCell colSpan={colSpan} className="p-0">
                <ListEmptyState
                  icon={Wallet}
                  title={openId ? t('list.deepLink.notFound') : emptyTitle}
                  filtered={!openId && hasFilters}
                  onResetFilters={resetFilters}
                />
              </TableCell>
            </TableRow>
          )}
          {!loading &&
            items.map(p => {
              const isSelected = selectedId === p.id;
              const inactive = p.status === 'REVERSED' || p.status === 'CANCELLED';
              return (
                <TableRow
                  key={p.id}
                  // Стандарт списку: панель увімкнена — клік показує/ховає панель. Окремої картки
                  // оплати немає, тож з вимкненою панеллю рядок не клікабельний.
                  onClick={
                    detailPanel.enabled
                      ? () =>
                          activateRow({
                            panelEnabled: true,
                            isSelected,
                            select: () => setSelectedId(p.id),
                            deselect: () => setSelectedId(null),
                          })
                      : undefined
                  }
                  className={cn(
                    'group transition-colors',
                    detailPanel.enabled && 'cursor-pointer',
                    inactive && 'text-muted-foreground',
                    isSelected && detailPanel.enabled && 'bg-primary/5',
                  )}
                >
                  {visibleColumns.map(col => {
                    switch (col.key) {
                      case 'number':
                        return (
                          <TableCell
                            key="number"
                            className="text-[13px] font-medium whitespace-nowrap"
                          >
                            {p.number}
                          </TableCell>
                        );
                      case 'date':
                        return (
                          <TableCell
                            key="date"
                            className="text-[13px] whitespace-nowrap tabular-nums"
                          >
                            {p.documentDate ? fmtDate(p.documentDate) : '—'}
                          </TableCell>
                        );
                      case 'supplier':
                        return (
                          <TableCell key="supplier" className="text-[13px]">
                            {p.supplierName ?? '—'}
                          </TableCell>
                        );
                      case 'source':
                        return (
                          <TableCell key="source" className="text-[13px]">
                            {sourceText(p)}
                          </TableCell>
                        );
                      case 'method':
                        return (
                          <TableCell key="method" className="text-[13px]">
                            {methodName(p.method)}
                          </TableCell>
                        );
                      case 'order':
                        return (
                          <TableCell key="order" className="text-[13px] whitespace-nowrap">
                            {orderRef(p)}
                          </TableCell>
                        );
                      case 'amount':
                        return (
                          <MoneyCell
                            key="amount"
                            className={cn(
                              'font-semibold text-[13px]',
                              p.status === 'REVERSED' && 'line-through',
                            )}
                          >
                            {amountText(p)}
                          </MoneyCell>
                        );
                      case 'status':
                        return <TableCell key="status">{statusBadge(p)}</TableCell>;
                      default:
                        return null;
                    }
                  })}
                  <TableCell className="text-right" onClick={e => e.stopPropagation()}>
                    <RowActionsMenu actions={actionsFor(p)} />
                  </TableCell>
                </TableRow>
              );
            })}
        </TableBody>
      </ListTableLayout>

      {!openId && <Pagination page={page} totalPages={totalPages} onChange={setPage} />}
      <ConfirmDialog {...dialogProps} />
      <SupplierPaymentReversalModal
        open={reversalOpen}
        onClose={closeReversal}
        payment={reversing}
      />
    </div>
  );
}

// Suspense-обгортка для useSearchParams (`useUrlCard`, вимога static-export Next.js).
export function SupplierPaymentsTab(props: Props) {
  return (
    <Suspense fallback={null}>
      <SupplierPaymentsTabInner {...props} />
    </Suspense>
  );
}
