'use client';

import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Landmark, Plus } from 'lucide-react';
import { type BankTxOutMatchTypeValue } from '@sto/shared';
import { fmtDate } from '@/lib/format';
import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { useUrlCard } from '@/lib/url-card';
import { Button } from '@/components/ui/button';
import { RowActionsMenu, type RowMenuAction } from '@/components/ui/row-actions-menu';
import { Badge } from '@/components/ui/badge';
import { Pagination } from '@/components/ui/pagination';
import { ListEmptyState } from '@/components/ui/empty-state';
import { ListLoadError } from '@/components/ui/list-load-error';
import { StatusPill } from '@/components/ui/status-pill';
import { ListFiltersRow, ListStatusRow } from '@/components/ui/list-toolbar';
import { TableRow, TableHead, TableCell, MoneyCell } from '@/components/ui/table';
import { TableColumnsDropdown } from '@/components/ui/columns-dropdown';
import { DetailPanelToggle } from '@/components/ui/detail-panel-toggle';
import { PanelListTable } from '@/components/ui/panel-list-table';
import { PanelActionsSection, SchemaDetailPanel } from '@/components/ui/schema-detail-panel';
import { bankTxStatusLabel, bankTxMatchTypeLabel, bankTxSourceLabel } from '@/i18n/enumLabel';
import { EMPTY_ITEMS } from '@/hooks/api/usePaginatedList';
import {
  useBankTransactions,
  useIgnoreBankTransaction,
  useDeleteBankTransaction,
  type BankTransaction,
  type BankTxDirection,
  type BankTxStatus,
} from '@/hooks/api/useBankStatements';
import { useDebounce } from '@/hooks/useDebounce';
import { useListFilters } from '@/hooks/useListFilters';
import { useListPageNoBulk } from '@/hooks/useListPageNoBulk';
import { useSelectedRowId } from '@/hooks/useSelectedRowId';
import { useSortState } from '@/hooks/useSortState';
import { useTranslatedColumns, type TranslatableColumnDef } from '@/hooks/useTranslatedColumns';
import { BANK_TRANSACTION_PANEL_SCHEMA } from '@/lib/panel-schemas/bank-transaction';
import { MatchBankTransactionModal } from '@/components/ui/MatchBankTransactionModal';
import { BankStatementImportModal } from '@/components/ui/BankStatementImportModal';
import { MatchOutgoingBankTransactionModal } from '@/components/ui/MatchOutgoingBankTransactionModal';
import { UnreconcileBankTransactionModal } from '@/components/ui/UnreconcileBankTransactionModal';
import { BankTransactionCreateModal } from '@/components/ui/BankTransactionCreateModal';
import {
  PaymentReversalModal,
  type PaymentReversalTarget,
} from '@/components/ui/PaymentReversalModal';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Modal } from '@/components/ui/modal';
import { Input } from '@/components/ui/input';
import { DateRangeFilter } from '@/components/ui/date-range-filter';
import { ListSearchInput } from '@/components/ui/list-search-input';
import {
  BANK_TX_STATUS_BADGE,
  BankTransactionPanelFields,
  amountWithCurrency,
  canReversePayment,
  canUnreconcile,
  matchedDetail,
  shortIban,
  signedAmount,
} from './BankTransactionPanelFields';

const STATUS_OPTIONS: BankTxStatus[] = ['UNMATCHED', 'MATCHED', 'IGNORED'];

const TRANSFER_ONLY: readonly BankTxOutMatchTypeValue[] = ['TRANSFER'];

const COLUMN_DEFS: readonly TranslatableColumnDef[] = [
  { key: 'date', labelKey: 'page.columns.date' },
  { key: 'counterparty', labelKey: 'page.columns.counterparty' },
  { key: 'account', labelKey: 'page.columns.account' },
  { key: 'purpose', labelKey: 'page.columns.purpose' },
  { key: 'amount', labelKey: 'page.columns.amount' },
  { key: 'status', labelKey: 'page.columns.status' },
  { key: 'matchedAs', labelKey: 'page.columns.matchedAs' },
];
const COLUMNS_DEFAULT_KEYS_JSON = JSON.stringify(COLUMN_DEFS.map(c => c.key));
const RIGHT_ALIGNED = ['amount'] as const;

interface BankTxFilters extends Record<string, unknown> {
  status: string;
  search: string;
  dateFrom: string;
  dateTo: string;
}

const EMPTY_FILTERS: BankTxFilters = { status: '', search: '', dateFrom: '', dateTo: '' };

/**
 * Банківські платежі за стандартом списку з боковою панеллю (TECH-DEBT №25):
 *   · клік / Enter по рядку — панель рядка виписки (повторний клік ховає); окремої картки рядка
 *     немає, тож із вимкненою панеллю рядок не клікабельний;
 *   · `?open=<id>` показує рядок у панелі, якщо він є на поточній сторінці списку (фільтра за id
 *     у `GET /bank-statements/transactions` немає);
 *   · дії рядка — однакові в меню «⋯» і в секції «Дії» панелі; «Рознести» нерознесеного рядка
 *     лишається ще й кнопкою в рядку (найчастіша дія).
 */
export default function BankTransactionsTab({ direction }: { direction?: BankTxDirection }) {
  const { t } = useTranslation('bankStatements');

  const columns = useTranslatedColumns(COLUMN_DEFS, t);
  // Масових дій немає; порядок задає сервер (за датою операції), сортованих колонок немає.
  const listPage = useListPageNoBulk<BankTxFilters>('bank-transactions', columns, {
    defaultLimit: 20,
  });
  const { list, page, setPage, limit, visibleColumns, detailPanel, panelConfig } = listPage;
  const sorting = useSortState('operationDate', 'desc');
  const { filters, setField, resetFilters } = useListFilters(listPage, EMPTY_FILTERS);
  const debouncedSearch = useDebounce(filters.search);

  const [importOpen, setImportOpen] = useState(false);
  const [matchTx, setMatchTx] = useState<BankTransaction | null>(null);
  // Ігнорування з причиною — власна модалка (не window.prompt: стилізована, тестована, offline-safe).
  const [ignoreTx, setIgnoreTx] = useState<BankTransaction | null>(null);
  const [ignoreReason, setIgnoreReason] = useState('');
  // Рознесення через `reconcile`: вихідний рядок — усі види, вхідний — лише переказ.
  const [reconcile, setReconcile] = useState<{
    tx: BankTransaction;
    allowedTypes?: readonly BankTxOutMatchTypeValue[];
  } | null>(null);
  const [unreconcileTx, setUnreconcileTx] = useState<BankTransaction | null>(null);
  // Сторно оплати рядка: ціль тримається й після закриття (`open` окремо) — для анімації виходу.
  const [reversal, setReversal] = useState<{ target: PaymentReversalTarget; open: boolean } | null>(
    null,
  );
  const [deleteTx, setDeleteTx] = useState<BankTransaction | null>(null);
  const [createOpen, setCreateOpen] = useState(false);

  const { data, isLoading, error, refetch } = useBankTransactions({
    status: filters.status || undefined,
    direction,
    q: debouncedSearch.trim() || undefined,
    dateFrom: filters.dateFrom || undefined,
    dateTo: filters.dateTo || undefined,
    page,
    limit,
  });
  const ignoreMut = useIgnoreBankTransaction();
  const deleteMut = useDeleteBankTransaction();
  const isFiltered = !!(
    debouncedSearch.trim() ||
    filters.dateFrom ||
    filters.dateTo ||
    filters.status
  );
  // Діє пошук, період чи статус → «За фільтрами нічого не знайдено» (ListEmptyState): заклик
  // імпортувати виписку тут брехав би, коли рядки є, але поза відбором.
  const emptyKind = direction === 'OUT' ? 'emptyOutgoing' : 'empty';

  const items = data?.items ?? (EMPTY_ITEMS as unknown as BankTransaction[]);
  const total = data?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / limit));

  // ── Бокова панель: вибір за id — панель показує свіжий рядок (після рознесення — «Рознесено») ──
  const { selectedId, setSelectedId, selected, deselect, activate } = useSelectedRowId(items, {
    panelEnabled: detailPanel.enabled,
    loading: isLoading,
  });

  // `?open=<id>`: рядок за посиланням — у панелі, щойно він є серед завантажених. Один раз на id:
  // фонове оновлення списку не повертає закритий користувачем рядок у панель.
  const card = useUrlCard();
  const { id: openId, close: closeUrlCard } = card;
  const appliedOpenRef = useRef<string | null>(null);
  useEffect(() => {
    if (!openId || !detailPanel.enabled || isLoading || appliedOpenRef.current === openId) return;
    if (items.some(r => r.id === openId)) {
      appliedOpenRef.current = openId;
      setSelectedId(openId);
    }
  }, [openId, items, detailPanel.enabled, isLoading, setSelectedId]);
  // Вибір змінили чи зняли вручну — посилання вже не описує екран, прибираємо його з адреси.
  const dropDeepLink = () => {
    if (openId) closeUrlCard();
  };
  const toggleRow = (id: string) => {
    dropDeepLink();
    activate(id);
  };
  const closePanel = () => {
    dropDeepLink();
    deselect();
  };

  const openIgnore = (tx: BankTransaction) => {
    setIgnoreReason('');
    setIgnoreTx(tx);
  };

  const submitIgnore = async () => {
    if (!ignoreTx) return;
    const reason = ignoreReason.trim();
    if (!reason) {
      toast.error(t('ignore.reasonRequired'));
      return;
    }
    try {
      await ignoreMut.mutateAsync({ id: ignoreTx.id, reason });
      toast.success(t('ignore.success'));
      setIgnoreTx(null);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t('ignore.error'));
    }
  };

  const submitDelete = async () => {
    if (!deleteTx || deleteMut.isPending) return;
    const id = deleteTx.id;
    setDeleteTx(null);
    try {
      await deleteMut.mutateAsync(id);
      toast.success(t('page.delete.success'));
    } catch (e) {
      toast.error(e instanceof Error && e.message ? e.message : t('page.delete.error'));
    }
  };

  const openReversal = (tx: BankTransaction) => {
    if (!tx.paymentId) return;
    setReversal({
      open: true,
      target: {
        id: tx.paymentId,
        amountText: amountWithCurrency(tx),
        dateText: fmtDate(tx.operationDate),
        partyName: tx.counterpartyName ?? tx.payerName,
        fromBankStatement: true,
        bankRowDate: fmtDate(tx.operationDate),
      },
    });
  };

  const openMatch = (tx: BankTransaction) =>
    tx.direction === 'OUT' ? setReconcile({ tx }) : setMatchTx(tx);

  /**
   * Дії рядка — однакові в меню «⋯» і в панелі. Нерознесений: рознести, переказ (лише вхідний),
   * ігнорувати, видалити (лише внесений вручну, BR-BANK-024). Рознесений: зняти рознесення
   * (BR-BANK-039/050) або сторнувати оплату (BR-PAY-024 / BR-BANK-040). Проігнорований — без дій.
   */
  const actionsFor = (tx: BankTransaction): RowMenuAction[] => {
    if (tx.status === 'UNMATCHED')
      return [
        { key: 'match', label: t('page.row.match'), onSelect: () => openMatch(tx) },
        ...(tx.direction === 'IN'
          ? [
              {
                key: 'transfer',
                label: t('page.row.transfer'),
                onSelect: () => setReconcile({ tx, allowedTypes: TRANSFER_ONLY }),
              },
            ]
          : []),
        { key: 'ignore', label: t('page.row.ignore'), onSelect: () => openIgnore(tx) },
        ...(tx.source === 'MANUAL'
          ? [
              {
                key: 'delete',
                label: t('page.row.delete'),
                destructive: true,
                onSelect: () => setDeleteTx(tx),
              },
            ]
          : []),
      ];
    return [
      ...(canUnreconcile(tx)
        ? [
            {
              key: 'unreconcile',
              label: t('page.row.unreconcile'),
              onSelect: () => setUnreconcileTx(tx),
            },
          ]
        : []),
      ...(canReversePayment(tx)
        ? [
            {
              key: 'reversePayment',
              label: t('page.row.reversePayment'),
              destructive: true,
              onSelect: () => openReversal(tx),
            },
          ]
        : []),
    ];
  };

  const panelTabs = (tx: BankTransaction) => [
    {
      key: 'info',
      label: t('page.panel.tabInfo'),
      content: (
        <div className="space-y-3">
          <BankTransactionPanelFields tx={tx} config={panelConfig.config} t={t} />
          <PanelActionsSection title={t('page.panel.sectionActions')} actions={actionsFor(tx)} />
        </div>
      ),
    },
  ];

  const renderCell = (tx: BankTransaction, key: string) => {
    switch (key) {
      case 'date':
        return (
          <TableCell
            key="date"
            className="tabular-nums text-[13px] text-muted-foreground whitespace-nowrap"
          >
            {fmtDate(tx.operationDate)}
          </TableCell>
        );
      // payerName — контрагент операції: платник для вхідного, отримувач для вихідного (BR-BANK-020).
      case 'counterparty':
        return (
          <TableCell key="counterparty" className="text-[13px] max-w-44">
            <div className="truncate">{tx.payerName ?? '—'}</div>
            {tx.source === 'MANUAL' && (
              <div className="text-[11px] text-muted-foreground">
                {bankTxSourceLabel(tx.source)}
              </div>
            )}
          </TableCell>
        );
      case 'account':
        return (
          <TableCell key="account" className="text-[13px] text-muted-foreground whitespace-nowrap">
            {tx.bankAccountName ?? (tx.bankAccountIban ? shortIban(tx.bankAccountIban) : '—')}
          </TableCell>
        );
      case 'purpose':
        return (
          <TableCell key="purpose" className="text-[13px] text-muted-foreground max-w-56 truncate">
            {tx.purpose ?? '—'}
          </TableCell>
        );
      case 'amount':
        return (
          <MoneyCell
            key="amount"
            className={cn(
              'font-semibold text-[13px]',
              tx.direction === 'OUT' ? 'text-destructive' : 'text-success',
            )}
          >
            {signedAmount(tx)}
          </MoneyCell>
        );
      case 'status':
        return (
          <TableCell key="status">
            <Badge variant={BANK_TX_STATUS_BADGE[tx.status] ?? 'secondary'}>
              {bankTxStatusLabel(tx.status)}
            </Badge>
          </TableCell>
        );
      case 'matchedAs': {
        const detail = tx.status === 'MATCHED' && tx.matchedType ? matchedDetail(tx, t) : '';
        return (
          <TableCell key="matchedAs" className="text-[13px] max-w-52">
            {tx.status === 'MATCHED' && tx.matchedType && (
              <>
                <div className="truncate">{bankTxMatchTypeLabel(tx.matchedType)}</div>
                {detail && (
                  <div className="text-[12px] text-muted-foreground truncate" title={detail}>
                    {detail}
                  </div>
                )}
              </>
            )}
            {/* BR-BANK-051: є наявна оплата на ту саму суму — не створювати другу. */}
            {tx.status === 'UNMATCHED' && tx.hasPaymentCandidate && (
              <div
                className="text-[12px] text-warning truncate"
                title={t('page.row.paymentHintTitle')}
              >
                {t('page.row.paymentHint')}
              </div>
            )}
            {tx.status === 'UNMATCHED' && tx.unmatchReason && (
              <div
                className="text-[12px] text-muted-foreground truncate"
                title={
                  tx.unmatchedAt
                    ? t('page.row.unmatchCancelledAt', { date: fmtDate(tx.unmatchedAt) })
                    : undefined
                }
              >
                {t('page.row.unmatchCancelled', { reason: tx.unmatchReason })}
              </div>
            )}
          </TableCell>
        );
      }
      default:
        return null;
    }
  };

  // Фрагмент, а не власний контейнер: рядки стають прямими дітьми `.page-fill` сторінки й
  // отримують її рівний відступ 8px — як на «Купівлі».
  return (
    <>
      <ListLoadError error={error} onRetry={() => void refetch()} />

      {/* Status filter pills */}
      <ListStatusRow label={t('page.columns.status')}>
        <StatusPill
          value=""
          label={t('page.pills.all')}
          active={filters.status === ''}
          onSelect={() => setField('status')('')}
        />
        {STATUS_OPTIONS.map(s => (
          <StatusPill
            key={s}
            value={s}
            label={bankTxStatusLabel(s)}
            active={filters.status === s}
            onSelect={v => setField('status')(v)}
          />
        ))}
      </ListStatusRow>

      {/* Пошук · З · По + дії сторінки праворуч. Дати за замовчуванням порожні: виписку
          імпортують за минулі дні, і нерознесені рядки мають бути на виду без вибору періоду. */}
      <ListFiltersRow
        actions={
          <>
            <TableColumnsDropdown
              table={listPage.tableColumns}
              defaultKeysJson={COLUMNS_DEFAULT_KEYS_JSON}
            />
            <DetailPanelToggle enabled={detailPanel.enabled} onToggle={detailPanel.toggle} />
            <Button
              variant="outline"
              onClick={() => setCreateOpen(true)}
              leftIcon={<Plus className="h-4 w-4" />}
            >
              {t('page.newPayment')}
            </Button>
            <Button onClick={() => setImportOpen(true)} leftIcon={<Plus className="h-4 w-4" />}>
              {t('page.import')}
            </Button>
          </>
        }
      >
        <ListSearchInput
          value={filters.search}
          onChange={setField('search')}
          label={t('page.filters.searchPlaceholder')}
        />
        <DateRangeFilter
          from={filters.dateFrom}
          to={filters.dateTo}
          onFromChange={setField('dateFrom')}
          onToChange={setField('dateTo')}
          fromLabel={t('page.filters.dateFrom')}
          toLabel={t('page.filters.dateTo')}
        />
      </ListFiltersRow>

      <PanelListTable
        list={list}
        sorting={sorting}
        rightAligned={RIGHT_ALIGNED}
        // Sticky: на 1280 таблиця ширша за контейнер, і дії рядка («Рознести», «⋯») опинилися б
        // за горизонтальною прокруткою.
        actionsHead={
          <TableHead className="sticky right-0 bg-secondary">
            <span className="sr-only">{t('page.columns.actions')}</span>
          </TableHead>
        }
        loading={isLoading}
        empty={
          !error &&
          items.length === 0 && (
            <ListEmptyState
              icon={Landmark}
              title={t(`page.${emptyKind}.title`)}
              description={t(`page.${emptyKind}.description`)}
              filtered={isFiltered}
              onResetFilters={resetFilters}
            />
          )
        }
        panel={
          <SchemaDetailPanel
            open={!!selected && detailPanel.enabled}
            onClose={closePanel}
            title={selected ? t('page.panel.title', { date: fmtDate(selected.operationDate) }) : ''}
            subtitle={
              selected ? (selected.payerName ?? selected.counterpartyName ?? undefined) : undefined
            }
            tabs={selected ? panelTabs(selected) : undefined}
            schema={BANK_TRANSACTION_PANEL_SCHEMA}
            panelConfig={panelConfig}
          />
        }
      >
        {items.map(tx => {
          const isSelected = selectedId === tx.id;
          return (
            <TableRow
              key={tx.id}
              // Стандарт списку: панель увімкнена — показати / сховати панель рядка. Окремої
              // картки рядка виписки немає, тож із вимкненою панеллю рядок не клікабельний.
              onClick={detailPanel.enabled ? () => toggleRow(tx.id) : undefined}
              className={cn(
                'group transition-colors',
                detailPanel.enabled && 'cursor-pointer',
                isSelected && detailPanel.enabled && 'bg-primary/5',
              )}
            >
              {visibleColumns.map(col => renderCell(tx, col.key))}
              <TableCell
                className="sticky right-0 bg-surface group-hover:bg-secondary text-right whitespace-nowrap"
                onClick={e => e.stopPropagation()}
              >
                <div className="flex items-center justify-end gap-1">
                  {tx.status === 'UNMATCHED' && (
                    <Button type="button" variant="outline" size="sm" onClick={() => openMatch(tx)}>
                      {t('page.row.match')}
                    </Button>
                  )}
                  <RowActionsMenu actions={actionsFor(tx)} />
                </div>
              </TableCell>
            </TableRow>
          );
        })}
      </PanelListTable>

      <Pagination page={page} totalPages={totalPages} onChange={setPage} />

      <MatchBankTransactionModal
        open={!!matchTx}
        onClose={() => setMatchTx(null)}
        transaction={matchTx}
        suggestedCounterpartyId={matchTx?.counterpartyId}
        onMatched={() => setMatchTx(null)}
      />

      <Modal
        open={!!ignoreTx}
        onClose={() => (ignoreMut.isPending ? undefined : setIgnoreTx(null))}
        title={t('ignore.title')}
        size="sm"
      >
        <div className="flex flex-col gap-3">
          <Input
            label={t('ignore.reason')}
            placeholder={t('ignore.reasonPlaceholder')}
            value={ignoreReason}
            onChange={e => setIgnoreReason(e.target.value)}
            autoFocus
            onKeyDown={e => {
              if (e.key === 'Enter') void submitIgnore();
            }}
          />
          <div className="flex justify-end gap-2">
            <Button
              variant="outline"
              onClick={() => setIgnoreTx(null)}
              disabled={ignoreMut.isPending}
            >
              {t('ignore.cancel')}
            </Button>
            <Button
              variant="destructive"
              onClick={() => void submitIgnore()}
              loading={ignoreMut.isPending}
              disabled={!ignoreReason.trim()}
            >
              {t('ignore.submit')}
            </Button>
          </div>
        </div>
      </Modal>

      <BankStatementImportModal open={importOpen} onClose={() => setImportOpen(false)} />

      <MatchOutgoingBankTransactionModal
        open={!!reconcile}
        onClose={() => setReconcile(null)}
        transaction={reconcile?.tx ?? null}
        allowedTypes={reconcile?.allowedTypes}
      />

      <UnreconcileBankTransactionModal
        open={!!unreconcileTx}
        onClose={() => setUnreconcileTx(null)}
        transaction={unreconcileTx}
      />

      {/* Монтується з першим відкриттям і лишається (open: false) — для анімації виходу. */}
      {reversal && (
        <PaymentReversalModal
          open={reversal.open}
          onClose={() => setReversal(r => (r ? { ...r, open: false } : r))}
          payment={reversal.target}
        />
      )}

      {/* Напрям за замовчуванням — напрям вкладки; на «Всі» — вхідний. */}
      <BankTransactionCreateModal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        defaultDirection={direction ?? 'IN'}
      />

      <ConfirmDialog
        open={!!deleteTx}
        title={t('page.delete.title')}
        message={
          deleteTx
            ? t('page.delete.message', {
                date: fmtDate(deleteTx.operationDate),
                amount: signedAmount(deleteTx),
              })
            : undefined
        }
        confirmLabel={t('page.delete.confirm')}
        cancelLabel={t('ignore.cancel')}
        variant="destructive"
        onConfirm={() => void submitDelete()}
        onCancel={() => setDeleteTx(null)}
      />
    </>
  );
}
