'use client';

import { Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import dynamic from 'next/dynamic';
import { useRouter } from 'next/navigation';
import { useTranslation } from 'react-i18next';
import { HandCoins } from 'lucide-react';
import { FISCAL_STATUS_BADGE, FISCAL_STATUS_DESCRIPTIONS, FISCAL_STATUS_LABELS } from '@sto/shared';
import { useAuth, useRequireAuth } from '@/lib/auth';
import { usePayments, type Payment, type PaymentsFilter } from '@/hooks/api/usePayments';
import { paymentMethodDisplayName, usePaymentMethodOptions } from '@/hooks/api/usePaymentMethods';
import { useCashRegisters } from '@/hooks/api/useCash';
import { useBankAccountOptions } from '@/hooks/api/useBankStatements';
import { EMPTY_ITEMS } from '@/hooks/api/usePaginatedList';
import { useDebounce } from '@/hooks/useDebounce';
import { useListPage } from '@/hooks/useListPage';
import { useSortState } from '@/hooks/useSortState';
import { fiscalStatusLabel } from '@/i18n/enumLabel';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Select } from '@/components/ui/select';
import { Pagination } from '@/components/ui/pagination';
import { ListEmptyState } from '@/components/ui/empty-state';
import { ListLoadError } from '@/components/ui/list-load-error';
import { ListFiltersRow } from '@/components/ui/list-toolbar';
import { ListSearchInput } from '@/components/ui/list-search-input';
import { DateRangeFilter } from '@/components/ui/date-range-filter';
import { SavedFiltersBar, SaveFilterButton } from '@/components/ui/saved-filters-bar';
import { TableColumnsDropdown } from '@/components/ui/columns-dropdown';
import { DetailPanelToggle } from '@/components/ui/detail-panel-toggle';
import { ListTableLayout } from '@/components/ui/list-table-layout';
import { LinkedDocRef } from '@/components/ui/LinkedDocRef';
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
import {
  PAYMENT_PANEL_SCHEMA,
  buildPanelFields,
  schemaToPanelConfigFields,
} from '@/lib/panel-schema';
import { activateRow } from '@/lib/row-activation';
import { useUrlCard } from '@/lib/url-card';
import { cn } from '@/lib/utils';
import {
  fmtBankCurrencySuffix,
  fmtDate,
  fmtDateTime,
  fmtMoney,
  isoToKyivLocalDateTime,
} from '@/lib/format';
import {
  PAYMENT_REVERSAL_ROLES,
  cashOperationHref,
  paymentReversalAction,
} from '@/lib/payment-reversal-action';

// Вікно сторно відкривається лише дією — окремим чанком, не в first load сторінки.
const PaymentReversalModal = dynamic(
  () => import('@/components/ui/PaymentReversalModal').then(m => m.PaymentReversalModal),
  { ssr: false },
);

/** Ролі `GET /bank-accounts`: приймальні фільтра за рахунком немає (список рахунків їй закритий). */
const BANK_ACCOUNT_ROLES: readonly string[] = ['OWNER', 'ADMIN', 'ACCOUNTANT'];

const SOURCES = ['CASH_REGISTER', 'BANK_ACCOUNT', 'ONLINE', 'NONE'] as const;

const COLUMN_DEFS: Array<{ key: string; labelKey: string; defaultVisible?: boolean }> = [
  { key: 'date', labelKey: 'columns.date', defaultVisible: true },
  { key: 'counterparty', labelKey: 'columns.counterparty', defaultVisible: true },
  { key: 'document', labelKey: 'columns.document', defaultVisible: true },
  { key: 'method', labelKey: 'columns.method', defaultVisible: true },
  { key: 'source', labelKey: 'columns.source', defaultVisible: true },
  { key: 'kind', labelKey: 'columns.kind', defaultVisible: true },
  { key: 'amount', labelKey: 'columns.amount', defaultVisible: true },
  { key: 'receipt', labelKey: 'columns.receipt', defaultVisible: false },
  { key: 'state', labelKey: 'columns.state', defaultVisible: true },
  { key: 'bankRow', labelKey: 'columns.bankRow', defaultVisible: false },
];
const COLUMNS_DEFAULT_KEYS_JSON = JSON.stringify(COLUMN_DEFS.map(c => c.key));

/** Сортування лише за датою (сервер віддає найновіші першими) — сортованих колонок немає. */
const NO_SORT_KEYS: Partial<Record<string, string>> = {};

/** Масових дій у реєстрі немає: реєстр лише переглядає й сторнує по одній оплаті. */
const NO_BULK = {
  count: 0,
  selected: new Set<string>() as ReadonlySet<string>,
  clear: () => undefined,
  allSelected: false,
  someSelected: false,
  toggleAll: () => undefined,
};

interface PaymentFilters extends Record<string, unknown> {
  search: string;
  dateFrom: string;
  dateTo: string;
  source: string;
  cashRegisterId: string;
  bankAccountId: string;
  method: string;
  state: string;
  fiscalStatus: string;
  bank: string;
  reconciled: string;
}

const EMPTY_FILTERS: PaymentFilters = {
  search: '',
  dateFrom: '',
  dateTo: '',
  source: '',
  cashRegisterId: '',
  bankAccountId: '',
  method: '',
  state: '',
  fiscalStatus: '',
  bank: '',
  reconciled: '',
};

/** Сума оплати — у її валюті (без коду — базова, «₴»). */
function amountText(p: Pick<Payment, 'amount' | 'currencyCode'>): string {
  return `${fmtMoney(p.amount)} ${fmtBankCurrencySuffix(p.currencyCode)}`;
}

function FiscalBadge({ status }: { status: string | null | undefined }) {
  if (!status) return <span className="text-muted-foreground">—</span>;
  return (
    <Badge
      variant={FISCAL_STATUS_BADGE[status] ?? 'secondary'}
      tooltip={FISCAL_STATUS_DESCRIPTIONS[status]}
    >
      {fiscalStatusLabel(status)}
    </Badge>
  );
}

function PaymentsPageInner() {
  // Запити — лише ролям сторінки: редирект на /403 іде ефектом після першого рендеру.
  const { isAuthorized } = useRequireAuth(['OWNER', 'ADMIN', 'ACCOUNTANT', 'RECEPTIONIST']);
  const { t } = useTranslation('payments');
  const { t: tCash } = useTranslation('cash');
  const router = useRouter();
  const role = useAuth().employee?.role ?? '';
  const canReverse = (PAYMENT_REVERSAL_ROLES as readonly string[]).includes(role);
  const canPickBankAccount = BANK_ACCOUNT_ROLES.includes(role);

  const columns = useMemo(() => COLUMN_DEFS.map(c => ({ ...c, label: t(c.labelKey) })), [t]);
  const listPage = useListPage<PaymentFilters>('payments', columns, { defaultLimit: 20 });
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

  const [filters, setFilters] = useState<PaymentFilters>(EMPTY_FILTERS);
  const setField = useCallback(
    <K extends keyof PaymentFilters>(key: K) =>
      filterSetter((value: PaymentFilters[K]) => setFilters(f => ({ ...f, [key]: value }))),
    [filterSetter],
  );
  const debouncedSearch = useDebounce(filters.search);

  // `?open=<id>` (журнал автоматизації, дзвіночок, «Пов'язані документи»): реєстр, відібраний до
  // цієї оплати, — окремої картки оплати немає (BR-PAY-036).
  const card = useUrlCard();
  const openId = card.id;

  const query: PaymentsFilter = openId
    ? { id: openId, page: 1, limit }
    : {
        page,
        limit,
        q: debouncedSearch.trim() || undefined,
        dateFrom: filters.dateFrom || undefined,
        dateTo: filters.dateTo || undefined,
        source: (filters.source || undefined) as PaymentsFilter['source'],
        cashRegisterId:
          filters.source === 'CASH_REGISTER' ? filters.cashRegisterId || undefined : undefined,
        bankAccountId:
          filters.source === 'BANK_ACCOUNT' && canPickBankAccount
            ? filters.bankAccountId || undefined
            : undefined,
        method: filters.method || undefined,
        reversed:
          filters.state === 'reversed' ? 'true' : filters.state === 'active' ? 'false' : undefined,
        fiscalStatus: filters.fiscalStatus || undefined,
        fromBank: filters.bank === 'yes' ? 'true' : filters.bank === 'no' ? 'false' : undefined,
        reconciled:
          filters.reconciled === 'yes' ? 'true' : filters.reconciled === 'no' ? 'false' : undefined,
      };
  const { data, isLoading: loading, error, refetch } = usePayments(query, isAuthorized);
  const items = data?.items ?? (EMPTY_ITEMS as unknown as Payment[]);
  const total = data?.total ?? 0;
  const totalPages = Math.ceil(total / limit) || 1;

  const { data: methods } = usePaymentMethodOptions(isAuthorized);
  // Оплата з виписки має службовий код `bank` (у довіднику його немає) — підпис, а не код.
  const methodName = useCallback(
    (code: string) => paymentMethodDisplayName(methods, code, c => t(`methodSystem.${c}`)) ?? code,
    [methods, t],
  );
  const { data: registers } = useCashRegisters(isAuthorized && filters.source === 'CASH_REGISTER');
  const { data: bankAccounts } = useBankAccountOptions(
    isAuthorized && filters.source === 'BANK_ACCOUNT' && canPickBankAccount,
  );

  // Вибір — за id: панель завжди показує свіжий рядок списку (після сторно — «Сторновано»).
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

  // Сторно: оплату тримаємо й після закриття — вміст картки не зникає під час анімації виходу.
  const [reverseTarget, setReverseTarget] = useState<Payment | null>(null);
  const [reverseOpen, setReverseOpen] = useState(false);
  // Кеш оплат, кас, рахунків, нарядів і балансів скидає сам useReversePayment; повідомлення
  // про успіх показує картка сторно.
  const closeReverse = useCallback(() => setReverseOpen(false), []);

  /** Дії з оплатою — однакові в меню рядка й у панелі (BR-PAY-024, BR-PAY-036). */
  const actionsFor = (p: Payment): RowMenuAction[] => {
    const reverseLabel = tCash('paymentReversal.action');
    switch (paymentReversalAction(p)) {
      case 'none':
        return [];
      // BR-BANK-050: підтверджену рядком виписки оплату сторнують лише після розрознесення рядка.
      case 'settled':
        return canReverse
          ? [
              {
                key: 'reverse',
                label: reverseLabel,
                destructive: true,
                disabledReason: t('actions.settledHint', {
                  date: fmtDate(p.settledBankOperationDate ?? ''),
                }),
                onSelect: () => undefined,
              },
            ]
          : [];
      case 'fiscalQueued':
        return canReverse
          ? [
              {
                key: 'reverse',
                label: reverseLabel,
                destructive: true,
                disabledReason: tCash('paymentReversal.fiscalQueuedHint'),
                onSelect: () => undefined,
              },
            ]
          : [];
      case 'cashDesk': {
        const registerId = p.cashOperationRegisterId ?? p.cashRegisterId ?? null;
        // Касу відкривають усі ролі реєстру (пункти меню «Каса» й «Оплати клієнтів» мають ті самі
        // ролі — звіряє `nav-layout.test.ts`), тож перехід окремої перевірки ролі не потребує.
        if (p.cashOperationId && registerId) {
          const href = cashOperationHref({
            cashRegisterId: registerId,
            cashOperationId: p.cashOperationId,
            day: isoToKyivLocalDateTime(p.createdAt).slice(0, 10),
          });
          return [
            {
              key: 'openInCash',
              label: t('actions.openInCash'),
              onSelect: () => router.push(href),
            },
          ];
        }
        return canReverse
          ? [
              {
                key: 'reverse',
                label: reverseLabel,
                destructive: true,
                disabledReason: t('actions.cashNoRow'),
                onSelect: () => undefined,
              },
            ]
          : [];
      }
      case 'reverse':
        return canReverse
          ? [
              {
                key: 'reverse',
                label: reverseLabel,
                destructive: true,
                onSelect: () => {
                  setReverseTarget(p);
                  setReverseOpen(true);
                },
              },
            ]
          : [];
      default:
        return [];
    }
  };

  const sourceText = (p: Payment): string => {
    const source = p.source ?? 'NONE';
    if (source === 'NONE') return '—';
    const type = t(`source.${source}`);
    const name = source === 'ONLINE' ? p.gateway : p.sourceName;
    return name ? t('source.withName', { type, name }) : type;
  };

  const documentRef = (p: Payment) => {
    if (p.invoiceId && p.invoiceNumber)
      return (
        <LinkedDocRef
          kind="invoice"
          id={p.invoiceId}
          label={t('document.invoice', { number: p.invoiceNumber })}
          stopPropagation
        />
      );
    if (p.workOrderId && p.workOrderNumber)
      return (
        <LinkedDocRef
          kind="workOrder"
          id={p.workOrderId}
          label={t('document.workOrder', { number: p.workOrderNumber })}
          stopPropagation
        />
      );
    return <span className="text-muted-foreground">—</span>;
  };

  /**
   * Рядок виписки, з якого створено оплату (BR-PAY-037): після сторно рядок звільнено — він або
   * знову «Не рознесено», або вже рознесений на інше (BR-PAY-036, доповнення 2026-12-07).
   */
  const bankRowText = (p: Payment): string | undefined => {
    if (!p.bankOperationDate) return undefined;
    const date = fmtDate(p.bankOperationDate);
    if (!p.originBankRowReleased) return date;
    return t(
      p.originBankRowStatus === 'UNMATCHED' ? 'panel.bankRowReleased' : 'panel.bankRowRematched',
      { date },
    );
  };

  const reversedTitle = (p: Payment) =>
    p.reversedAt
      ? t('state.reversedTitle', {
          date: fmtDateTime(p.reversedAt),
          reason: p.reversalReason ?? '',
        })
      : undefined;

  const applyFilter = useCallback(
    (preset: { id: string; filters: PaymentFilters }) => {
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

  const hasFilters = Object.values(filters).some(Boolean);
  const resetFilters = () => changeFilter(() => setFilters(EMPTY_FILTERS));

  const panelTabs = (p: Payment) => {
    const actions = actionsFor(p);
    return [
      {
        key: 'info',
        label: t('panel.tabInfo'),
        content: (
          <div className="space-y-3">
            {buildPanelFields(p, PAYMENT_PANEL_SCHEMA, panelConfig.config, {
              amount: () => amountText(p),
              settlementKind: () => (p.settlementKind ? t(`kind.${p.settlementKind}`) : undefined),
              method: () => methodName(p.method),
              source: () => sourceText(p),
              invoiceNumber: () =>
                p.invoiceNumber && p.invoiceId ? (
                  <LinkedDocRef kind="invoice" id={p.invoiceId} label={p.invoiceNumber} />
                ) : undefined,
              workOrderNumber: () =>
                p.workOrderNumber && p.workOrderId ? (
                  <LinkedDocRef kind="workOrder" id={p.workOrderId} label={p.workOrderNumber} />
                ) : undefined,
              fiscalStatus: () =>
                p.fiscalStatus ? <FiscalBadge status={p.fiscalStatus} /> : undefined,
              bankOperationDate: () => bankRowText(p),
            }).map(f => (
              <PanelField
                key={f.key}
                fieldKey={f.key}
                label={f.label}
                value={f.value}
                hidden={f.hidden}
              />
            ))}
            {actions.length > 0 && (
              <PanelSection title={t('panel.sectionActions')}>
                <div className="flex flex-col gap-2">
                  {actions.map(a => (
                    <div key={a.key} className="flex flex-col gap-1">
                      <Button
                        variant={a.destructive ? 'destructive' : 'outline'}
                        size="sm"
                        className="w-full"
                        disabled={!!a.disabledReason}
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

  const selectStyle = 'h-8 text-[13px]';
  if (!isAuthorized) return null;

  return (
    <div className="page-fill p-4 md:p-6">
      <div className="page-header">
        <div>
          <h1 className="page-title">{t('title')}</h1>
          <p className="text-[13px] text-muted-foreground mt-0.5">{t('subtitle')}</p>
        </div>
      </div>

      {/* За посиланням (`?open=`) список відібраний до однієї оплати — збережене подання тут нічого
          не відбере, а позначилося б активним (Bug #1083); як і рядок фільтрів, ховається. */}
      {features.savedFiltersEnabled && !openId && (
        <SavedFiltersBar<PaymentFilters>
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
            {!loading && items.length === 0 ? t('deepLink.notFound') : t('deepLink.shown')}
          </span>
          <Button variant="outline" size="sm" onClick={card.close}>
            {t('deepLink.showAll')}
          </Button>
          {/* Рядок фільтрів із тоглом панелі за посиланням схований: без тогла тут вимкнена
              панель лишала б оплату за посиланням без подробиць і без дій. */}
          <DetailPanelToggle enabled={detailPanel.enabled} onToggle={detailPanel.toggle} />
        </div>
      ) : (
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
            label={t('filters.searchPlaceholder')}
          />
          <DateRangeFilter
            from={filters.dateFrom}
            to={filters.dateTo}
            onFromChange={setField('dateFrom')}
            onToChange={setField('dateTo')}
          />
          <Select
            aria-label={t('filters.source')}
            value={filters.source}
            onChange={e => {
              const value = e.target.value;
              // Каса й рахунок — лише свого джерела: інше джерело їх скидає.
              changeFilter(() =>
                setFilters(f => ({ ...f, source: value, cashRegisterId: '', bankAccountId: '' })),
              );
            }}
            className={cn('w-44', selectStyle)}
          >
            <option value="">{t('filters.allSources')}</option>
            {SOURCES.map(s => (
              <option key={s} value={s}>
                {t(`source.${s}`)}
              </option>
            ))}
          </Select>
          {filters.source === 'CASH_REGISTER' && (
            <Select
              aria-label={t('filters.cashRegister')}
              value={filters.cashRegisterId}
              onChange={e => setField('cashRegisterId')(e.target.value)}
              className={cn('w-44', selectStyle)}
            >
              <option value="">{t('filters.allCashRegisters')}</option>
              {(registers ?? []).map(r => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
            </Select>
          )}
          {filters.source === 'BANK_ACCOUNT' && canPickBankAccount && (
            <Select
              aria-label={t('filters.bankAccount')}
              value={filters.bankAccountId}
              onChange={e => setField('bankAccountId')(e.target.value)}
              className={cn('w-48', selectStyle)}
            >
              <option value="">{t('filters.allBankAccounts')}</option>
              {(bankAccounts ?? []).map(a => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </Select>
          )}
          <Select
            aria-label={t('filters.method')}
            value={filters.method}
            onChange={e => setField('method')(e.target.value)}
            className={cn('w-40', selectStyle)}
          >
            <option value="">{t('filters.allMethods')}</option>
            {(Array.isArray(methods) ? methods : []).map(m => (
              <option key={m.code} value={m.code}>
                {m.name}
              </option>
            ))}
          </Select>
          <Select
            aria-label={t('filters.state')}
            value={filters.state}
            onChange={e => setField('state')(e.target.value)}
            className={cn('w-36', selectStyle)}
          >
            <option value="">{t('filters.allStates')}</option>
            <option value="active">{t('filters.active')}</option>
            <option value="reversed">{t('filters.reversed')}</option>
          </Select>
          <Select
            aria-label={t('filters.receipt')}
            value={filters.fiscalStatus}
            onChange={e => setField('fiscalStatus')(e.target.value)}
            className={cn('w-40', selectStyle)}
          >
            <option value="">{t('filters.allReceipts')}</option>
            {Object.keys(FISCAL_STATUS_LABELS).map(code => (
              <option key={code} value={code}>
                {fiscalStatusLabel(code)}
              </option>
            ))}
            <option value="none">{t('filters.noReceipt')}</option>
          </Select>
          <Select
            aria-label={t('filters.bank')}
            value={filters.bank}
            onChange={e => setField('bank')(e.target.value)}
            className={cn('w-40', selectStyle)}
          >
            <option value="">{t('filters.allBank')}</option>
            <option value="yes">{t('filters.fromBank')}</option>
            <option value="no">{t('filters.notFromBank')}</option>
          </Select>
          <Select
            aria-label={t('filters.reconciled')}
            value={filters.reconciled}
            onChange={e => setField('reconciled')(e.target.value)}
            className={cn('w-44', selectStyle)}
          >
            <option value="">{t('filters.allReconciled')}</option>
            <option value="yes">{t('filters.reconciledYes')}</option>
            <option value="no">{t('filters.reconciledNo')}</option>
          </Select>
        </ListFiltersRow>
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
            title={selected ? t('panel.title', { date: fmtDateTime(selected.createdAt) }) : ''}
            subtitle={selected?.counterpartyName ?? undefined}
            tabs={selected ? panelTabs(selected) : undefined}
            configFields={schemaToPanelConfigFields(PAYMENT_PANEL_SCHEMA, panelConfig.config)}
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
                  icon={HandCoins}
                  title={t('empty.notFound')}
                  filtered={!openId && hasFilters}
                  onResetFilters={resetFilters}
                />
              </TableCell>
            </TableRow>
          )}
          {!loading &&
            items.map(p => {
              const isSelected = selectedId === p.id;
              const amount = amountText(p);
              const date = fmtDateTime(p.createdAt);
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
                    p.reversedAt && 'text-muted-foreground',
                    isSelected && detailPanel.enabled && 'bg-primary/5',
                  )}
                >
                  {visibleColumns.map(col => {
                    switch (col.key) {
                      case 'date':
                        return (
                          <TableCell
                            key="date"
                            className="text-[13px] whitespace-nowrap tabular-nums"
                          >
                            {date}
                          </TableCell>
                        );
                      case 'counterparty':
                        return (
                          <TableCell key="counterparty" className="text-[13px]">
                            {p.counterpartyName || '—'}
                          </TableCell>
                        );
                      case 'document':
                        return (
                          <TableCell key="document" className="text-[13px] whitespace-nowrap">
                            {documentRef(p)}
                          </TableCell>
                        );
                      case 'method':
                        return (
                          <TableCell key="method" className="text-[13px]">
                            {methodName(p.method)}
                          </TableCell>
                        );
                      case 'source':
                        return (
                          <TableCell key="source" className="text-[13px]">
                            {sourceText(p)}
                          </TableCell>
                        );
                      case 'kind':
                        return (
                          <TableCell key="kind" className="text-[13px]">
                            {p.settlementKind ? t(`kind.${p.settlementKind}`) : '—'}
                          </TableCell>
                        );
                      case 'amount':
                        return (
                          <MoneyCell
                            key="amount"
                            className={cn(
                              'font-semibold text-[13px]',
                              p.reversedAt && 'line-through',
                            )}
                          >
                            {amount}
                          </MoneyCell>
                        );
                      case 'receipt':
                        return (
                          <TableCell key="receipt">
                            <FiscalBadge status={p.fiscalStatus} />
                          </TableCell>
                        );
                      case 'state':
                        return (
                          <TableCell key="state">
                            {p.reversedAt ? (
                              <Badge variant="destructive" tooltip={reversedTitle(p)}>
                                {t('state.reversed')}
                              </Badge>
                            ) : (
                              <span className="text-[13px] text-muted-foreground">
                                {t('state.active')}
                              </span>
                            )}
                          </TableCell>
                        );
                      case 'bankRow':
                        return (
                          <TableCell key="bankRow" className="text-[13px] tabular-nums">
                            {/* BR-PAY-036: дата будь-якого з двох рядків — походження (BR-PAY-037)
                                чи підтвердження (BR-BANK-050); обидва в однієї оплати не бувають. */}
                            {fmtDate(p.bankOperationDate ?? p.settledBankOperationDate)}
                          </TableCell>
                        );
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

      <PaymentReversalModal
        open={reverseOpen}
        onClose={closeReverse}
        payment={
          reverseTarget
            ? {
                id: reverseTarget.id,
                amountText: amountText(reverseTarget),
                dateText: fmtDateTime(reverseTarget.createdAt),
                partyName: reverseTarget.counterpartyName ?? null,
                methodLabel: methodName(reverseTarget.method),
                methodCode: reverseTarget.method,
                fromBankStatement: !!reverseTarget.fromBankTransactionId,
                // Рядок походження ще на цій оплаті — картка називає його дату (BR-PAY-037).
                bankRowDate:
                  reverseTarget.bankOperationDate && !reverseTarget.originBankRowReleased
                    ? fmtDate(reverseTarget.bankOperationDate)
                    : null,
              }
            : null
        }
      />
    </div>
  );
}

// Suspense-обгортка для useSearchParams (Next.js static-export вимога).
export default function PaymentsPage() {
  return (
    <Suspense fallback={null}>
      <PaymentsPageInner />
    </Suspense>
  );
}
