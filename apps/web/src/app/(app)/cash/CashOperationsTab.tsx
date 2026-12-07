'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  DoorOpen,
  DoorClosed,
  AlertTriangle,
  ArrowDownCircle,
  ArrowUpCircle,
  RotateCw,
  Undo2,
  Wallet,
} from 'lucide-react';
import {
  FISCAL_STATUS_BADGE,
  FISCAL_STATUS_DESCRIPTIONS,
  RECEPTIONIST_CASH_REASONS,
  type CashDirectionValue,
} from '@sto/shared';
import { Button } from '@/components/ui/button';
import { Select } from '@/components/ui/select';
import { Badge } from '@/components/ui/badge';
import { LinkedDocRef } from '@/components/ui/LinkedDocRef';
import { Spinner } from '@/components/ui/spinner';
import { TableColumnsDropdown } from '@/components/ui/columns-dropdown';
import { DetailPanelToggle } from '@/components/ui/detail-panel-toggle';
import { DetailPanel, PanelField } from '@/components/ui/detail-panel';
import { ListTableLayout } from '@/components/ui/list-table-layout';
import { EmptyState, ListEmptyState } from '@/components/ui/empty-state';
import { ListLoadError } from '@/components/ui/list-load-error';
import { toast } from '@/lib/toast';
import { fmtMoney, fmtDateTime, kyivToday } from '@/lib/format';
import { DateRangeFilter } from '@/components/ui/date-range-filter';
import { ListSearchInput } from '@/components/ui/list-search-input';
import { useDebounce } from '@/hooks/useDebounce';
import { RowActionsMenu, type RowMenuAction } from '@/components/ui/row-actions-menu';
import { useListPage } from '@/hooks/useListPage';
import { useSortState } from '@/hooks/useSortState';
import { buildPanelFields, schemaToPanelConfigFields } from '@/lib/panel-schema';
import { CASH_OPERATION_PANEL_SCHEMA } from '@/lib/panel-schemas/cash-operation';
import { activateRow } from '@/lib/row-activation';
import { cn } from '@/lib/utils';
import type { LinkedDocKind } from '@/lib/nav';
import { fiscalStatusLabel } from '@/i18n/enumLabel';
import {
  TableBody,
  TableRow,
  TableHead,
  TableCell,
  MoneyCell,
  TableLoadingRow,
  ListTableHeader,
} from '@/components/ui/table';
import { ListFiltersRow } from '@/components/ui/list-toolbar';
import { useCurrentShift, useOpenShift, useCloseShift } from '@/hooks/api/useCashShift';
import {
  useCashRegisters,
  useCashOperations,
  useRetryCashFiscal,
  useBaseCurrency,
  type CashOperation,
} from '@/hooks/api/useCash';
import { CashOperationModal } from './CashOperationModal';
import { CashReversalModal } from './CashReversalModal';
import { CashPanelActions } from './CashPanelActions';

/**
 * Стеля історії на сервері (BR-CASH-015): більше рядків за один запит він не віддає, зсуву немає.
 * Просимо саме стільки; якщо прийшло рівно стільки — старіші операції не вмістились, і про це
 * треба сказати (Bug #849: без `limit` сервер давав 100 рядків, і список мовчки обрізався).
 */
export const CASH_HISTORY_LIMIT = 500;

/**
 * Рядки, створені іншим документом, скасовують там, де створили (BR-CASH-023): зарплату — у
 * відомості, банк — у виписці. Кнопка тут обіцяла б відмову сервера.
 */
const NOT_REVERSIBLE_HERE: ReadonlySet<string> = new Set(['PayrollPeriod', 'BankTransaction']);

/** Чи можна сторнувати рядок: ще не сторнований, сам не сторно, не з зарплати чи банку. */
export function isReversible(op: CashOperation): boolean {
  return !op.reversedBy && !op.reversalOfId && !NOT_REVERSIBLE_HERE.has(op.documentType ?? '');
}

/** Підстава операції каси → вид документа для переходу (`canOpen` у `lib/nav`). */
const BASE_DOCUMENT_KIND: Record<NonNullable<CashOperation['baseDocumentType']>, LinkedDocKind> = {
  WorkOrder: 'workOrder',
  PurchaseOrder: 'purchaseOrder',
};

/** id рядка історії в DOM — за ним позначка сторно прокручує до пари. */
const rowDomId = (operationId: string) => `cash-op-${operationId}`;

/** Скільки підсвічувати рядок, до якого перейшли з позначки сторно. */
const JUMP_HIGHLIGHT_MS = 2000;
/** Перехід із реєстру «Оплати клієнтів»: людина ще шукає рядок очима — підсвітка довша. */
const ARRIVAL_HIGHLIGHT_MS = 6000;

/** Колонки історії каси; «У базовій» показується лише для каси не в базовій валюті. */
const COLUMN_DEFS: ReadonlyArray<{ key: string; labelKey: string }> = [
  { key: 'date', labelKey: 'operations.colDate' },
  { key: 'operation', labelKey: 'operations.colOperation' },
  { key: 'reason', labelKey: 'operations.colReason' },
  { key: 'party', labelKey: 'operations.colParty' },
  { key: 'base', labelKey: 'operations.colBase' },
  { key: 'amount', labelKey: 'operations.colAmount' },
  { key: 'amountBase', labelKey: 'operations.colInBase' },
];
const COLUMNS_DEFAULT_KEYS_JSON = JSON.stringify(COLUMN_DEFS.map(c => c.key));
const RIGHT_ALIGNED = ['amount', 'amountBase'] as const;

/** Історія — у порядку сервера (найновіші першими); сортованих колонок немає. */
const NO_SORT_KEYS: Partial<Record<string, string>> = {};

/** Масових дій в історії каси немає: операції сторнують по одній. */
const NO_BULK = {
  count: 0,
  selected: new Set<string>() as ReadonlySet<string>,
  clear: () => undefined,
  allSelected: false,
  someSelected: false,
  toggleAll: () => undefined,
};

/** Поля панелі, яких для більшості операцій немає: порожні не показуються зовсім, а не «—». */
const PANEL_FIELDS_ONLY_WHEN_SET: ReadonlySet<string> = new Set([
  'amountBase',
  'expenseCategoryName',
  'counterpartyName',
  'employeeName',
  'documentNumber',
  'fiscalStatus',
  'reversedBy',
  'reversalOfId',
]);

/**
 * Рядок каси, до якого перейшли з іншої сторінки (`/cash?register=&op=&date=`, «Відкрити в касі» в
 * реєстрі оплат, BR-PAY-036): каса, київський день рядка (історія фільтрується за днем) і рядок.
 */
export interface CashJumpTarget {
  registerId: string;
  operationId: string;
  day: string;
}

interface Props {
  /**
   * Усі ручні операції й сторно — власник, адміністратор, бухгалтер (ролі POST …/operations і
   * POST …/operations/:operationId/reverse збігаються).
   */
  canOperate?: boolean;
  /** Приймальня: лише внесення з приводами `RECEPTIONIST_CASH_REASONS`, без видачі й статей. */
  receptionist?: boolean;
  /**
   * Перейти до рядка: вибрати касу, день, підсвітити рядок і показати його в боковій панелі,
   * щойно історія завантажиться (`?register=&op=&date=`, синонім `?register=&open=&date=`).
   */
  jump?: CashJumpTarget | null;
  /**
   * `?open=<id>` без каси й дня: операція показується в панелі, якщо вона є в історії, що вже на
   * екрані (обрана каса, обраний період). Окремої картки операції немає.
   */
  openId?: string | null;
}

export default function CashOperationsTab({
  canOperate = false,
  receptionist = false,
  jump = null,
  openId = null,
}: Props) {
  const { t } = useTranslation('cash');
  const {
    data: registers,
    isLoading: regLoading,
    error: regError,
    refetch: refetchRegisters,
  } = useCashRegisters();
  const [selectedId, setSelectedId] = useState(() => jump?.registerId ?? '');
  const selected = useMemo(
    () => registers?.find(r => r.id === selectedId) ?? null,
    [registers, selectedId],
  );

  // Автовибір першої каси; каса з переходу, якої вже немає в списку, — теж перша.
  useEffect(() => {
    if (!registers?.length) return;
    if (!selectedId || !registers.some(r => r.id === selectedId)) setSelectedId(registers[0].id);
  }, [registers, selectedId]);

  // Мультивалюта: символ валюти каси + чи показувати колонку «У базовій» (лише для НЕ-базової каси).
  // База конфігурована (OrganisationSettings.currency) — НЕ хардкодимо 'UAH'/'₴', інакше для org
  // з іншою базою колонка/символ були б хибними. Поки база не завантажилась — трактуємо касу як
  // базову (не мигаємо порожньою колонкою).
  const { data: baseCurrency } = useBaseCurrency();
  const baseCode = baseCurrency?.code ?? 'UAH';
  const baseSymbol = baseCurrency?.symbol ?? '₴';
  const curSymbol = selected?.currencySymbol ?? selected?.currencyCode ?? '';
  const isBaseCurrency = !baseCurrency || (selected?.currencyCode ?? baseCode) === baseCode;

  // ── Стандарт списку з боковою панеллю (TECH-DEBT №25): колонки, тогл панелі й її поля ──
  const columns = useMemo(
    () =>
      COLUMN_DEFS.map(c => ({
        key: c.key,
        label: t(c.labelKey, { symbol: baseSymbol }),
        defaultVisible: true,
      })),
    [t, baseSymbol],
  );
  const listPage = useListPage('cash-operations', columns);
  const { visibleColumns, detailPanel, panelConfig, features } = listPage;
  const sorting = useSortState('createdAt', 'desc');
  // Масових дій немає — прапорців вибору теж; «У базовій» лише для каси не в базовій валюті.
  const shownColumns = useMemo(
    () => visibleColumns.filter(c => c.key !== 'amountBase' || !isBaseCurrency),
    [visibleColumns, isBaseCurrency],
  );
  const list = useMemo(
    () => ({
      ...listPage,
      visibleColumns: shownColumns,
      features: { ...features, bulkActionsEnabled: false },
    }),
    [listPage, shownColumns, features],
  );

  // Зміна є лише у фіскальної каси (BR-CASH-027): для нефіскальної віджета немає — не питаємо.
  const fiscalSelected = selected?.isFiscal ? selected : null;
  const {
    data: shift,
    isLoading: shiftLoading,
    isError: shiftError,
    refetch: refetchShift,
  } = useCurrentShift(fiscalSelected?.branchId ?? null, fiscalSelected?.id ?? null);
  const openShift = useOpenShift();
  const closeShift = useCloseShift();
  // Період за замовчуванням — сьогодні (київський день): касир дивиться поточну зміну, а не
  // всю історію каси.
  const [search, setSearch] = useState('');
  const debouncedSearch = useDebounce(search);
  const [dateFrom, setDateFrom] = useState(() => jump?.day ?? kyivToday());
  const [dateTo, setDateTo] = useState(() => jump?.day ?? kyivToday());
  const opsFilter = {
    q: debouncedSearch.trim() || undefined,
    dateFrom: dateFrom || undefined,
    dateTo: dateTo || undefined,
  };
  const hasOpsFilter = !!(opsFilter.q || opsFilter.dateFrom || opsFilter.dateTo);
  const {
    data: operations,
    isLoading: opsLoading,
    error: opsError,
    refetch: refetchOps,
  } = useCashOperations(selectedId || null, opsFilter, CASH_HISTORY_LIMIT);
  const historyTruncated = (operations?.length ?? 0) >= CASH_HISTORY_LIMIT;
  const [opOpen, setOpOpen] = useState(false);
  // Напрям лишається в стані й після закриття — щоб заголовок не мигав під час анімації виходу.
  const [opDirection, setOpDirection] = useState<CashDirectionValue>('IN');
  const openOpModal = (dir: CashDirectionValue) => {
    setOpDirection(dir);
    setOpOpen(true);
  };

  // Повтор фіскального чека — ролі POST /payments/:id/retry-fiscal (без приймальні).
  const retryFiscal = useRetryCashFiscal();
  // Стан на рядок: спільний isPending крутив би спінер на всіх рядках одразу.
  const [retryingId, setRetryingId] = useState<string | null>(null);
  // `void` в onClick: відмова вже на екрані (toast.error), проміс нікому не потрібен.
  const onRetryFiscal = async (op: CashOperation) => {
    if (!op.documentId || retryingId) return;
    setRetryingId(op.id);
    try {
      await retryFiscal.mutateAsync(op.documentId);
      toast.success(t('operations.fiscalRetryQueued'));
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t('operations.fiscalRetryError'));
    } finally {
      setRetryingId(null);
    }
  };

  // Сторно: рядок тримаємо й після закриття — інакше картка порожніла б під час анімації виходу.
  const [reverseTarget, setReverseTarget] = useState<CashOperation | null>(null);
  const [reverseOpen, setReverseOpen] = useState(false);
  const openReverse = (op: CashOperation) => {
    setReverseTarget(op);
    setReverseOpen(true);
  };
  // Стабільний onClose: картка не має перезапускати ефекти через нову стрілку на кожен рендер.
  const closeReverse = useCallback(() => setReverseOpen(false), []);

  // Перехід між оригіналом і його сторно: прокрутити до рядка й коротко підсвітити.
  const [highlight, setHighlight] = useState<{ id: string; ms: number } | null>(null);
  const highlightId = highlight?.id ?? null;
  useEffect(() => {
    if (!highlight) return;
    const timer = setTimeout(() => setHighlight(null), highlight.ms);
    return () => clearTimeout(timer);
  }, [highlight]);
  const jumpTo = useCallback((id: string, ms: number = JUMP_HIGHLIGHT_MS) => {
    document
      .getElementById(rowDomId(id))
      ?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
    setHighlight({ id, ms });
  }, []);
  const opsById = useMemo(
    () => new Map((operations ?? []).map(o => [o.id, o] as const)),
    [operations],
  );

  // ── Бокова панель: вибір за id, тож панель завжди показує свіжий рядок (після сторно —
  // «Сторновано», після повтору чека — новий стан) ──
  const [panelOpId, setPanelOpId] = useState<string | null>(null);
  const panelOp = panelOpId ? (opsById.get(panelOpId) ?? null) : null;
  useEffect(() => {
    if (!detailPanel.enabled) setPanelOpId(null);
  }, [detailPanel.enabled]);
  // Рядок пішов з історії (інша каса, період, пошук) — вибір забуваємо, щоб панель не відкрилась
  // сама, коли рядок повернеться.
  useEffect(() => {
    if (panelOpId && !opsLoading && operations && !opsById.has(panelOpId)) setPanelOpId(null);
  }, [panelOpId, opsLoading, operations, opsById]);
  /** Перейти до іншого рядка історії (пара сторно): показати його в панелі й підсвітити. */
  const showRow = useCallback(
    (id: string) => {
      if (detailPanel.enabled) setPanelOpId(id);
      jumpTo(id);
    },
    [detailPanel.enabled, jumpTo],
  );

  // Перехід з іншої сторінки (`?register=&op=&date=`) чи посилання `?open=<id>`: рядок
  // підсвічується й показується в панелі один раз, коли він уже в завантаженій історії.
  const arrivalTarget = jump?.operationId ?? openId ?? null;
  const pendingJumpRef = useRef(arrivalTarget);
  useEffect(() => {
    pendingJumpRef.current = arrivalTarget;
  }, [arrivalTarget]);
  useEffect(() => {
    const target = pendingJumpRef.current;
    if (!target || !operations) return;
    if (!operations.some(o => o.id === target)) {
      // `?open=` без каси й дня шукає лише в історії, що вже на екрані: не знайшлось у першій
      // завантаженій — очікування знімається, інакше рядок сам вискочив би в панель пізніше, коли
      // користувач змінить касу чи період. Перехід `jump` чекає далі: він сам обирає касу й день.
      if (!jump && !opsLoading) pendingJumpRef.current = null;
      return;
    }
    pendingJumpRef.current = null;
    if (detailPanel.enabled) setPanelOpId(target);
    jumpTo(target, ARRIVAL_HIGHLIGHT_MS);
  }, [operations, opsLoading, jump, jumpTo, detailPanel.enabled]);

  const onOpenShift = async () => {
    if (!selected) return;
    try {
      await openShift.mutateAsync({ branchId: selected.branchId, cashRegisterId: selected.id });
      toast.success(t('operations.shiftOpened'));
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t('operations.openShiftError'));
    }
  };
  const onCloseShift = async () => {
    if (!shift) return;
    try {
      await closeShift.mutateAsync(shift.id);
      toast.success(t('operations.shiftClosedToast'));
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t('operations.closeShiftError'));
    }
  };

  // Фіскальна каса без відкритої зміни → операції заблоковані.
  const fiscalBlocked = !!selected?.isFiscal && !shift;

  /** Повтор чека: лише впалий чек несторнованої оплати й лише ролям з операціями. */
  const canRetryFiscal = (op: CashOperation) =>
    canOperate &&
    op.fiscalStatus === 'FAILED' &&
    !!op.documentId &&
    !op.reversedBy &&
    !op.reversalOfId;

  /** Сторно рядка — у меню «⋯» рядка й у панелі однаково. */
  const reverseActionFor = (op: CashOperation): RowMenuAction[] =>
    canOperate && isReversible(op)
      ? [
          {
            key: 'reverse',
            label: t('reversal.action'),
            icon: <Undo2 className="h-3.5 w-3.5" aria-hidden="true" />,
            destructive: true,
            // BR-PAY-029: чек у черзі ПРРО може бути вже в дорозі — сервер сторно відмовить,
            // тож дія вимкнена з поясненням.
            disabledReason: op.fiscalStatus === 'QUEUED' ? t('reversal.fiscalQueued') : undefined,
            onSelect: () => openReverse(op),
          },
        ]
      : [];

  /**
   * Дії панелі — ті самі, що в рядку (повтор чека біля бейджа, сторно в меню), плюс перехід до пари
   * сторно, як позначка в рядку.
   */
  const panelActionsFor = (op: CashOperation): RowMenuAction[] => {
    const actions: RowMenuAction[] = [];
    if (op.reversedBy && opsById.has(op.reversedBy.id)) {
      const reversalId = op.reversedBy.id;
      actions.push({
        key: 'showReversal',
        label: t('panel.showReversal'),
        onSelect: () => showRow(reversalId),
      });
    }
    if (op.reversalOfId && opsById.has(op.reversalOfId)) {
      const originalId = op.reversalOfId;
      actions.push({
        key: 'showOriginal',
        label: t('panel.showOriginal'),
        onSelect: () => showRow(originalId),
      });
    }
    if (canRetryFiscal(op)) {
      actions.push({
        key: 'retryFiscal',
        label: t('operations.fiscalRetry'),
        onSelect: () => void onRetryFiscal(op),
      });
    }
    return [...actions, ...reverseActionFor(op)];
  };

  const panelTabs = (op: CashOperation) => {
    const reasonLabel = t(`reasons.${op.reason}`, { defaultValue: op.reason });
    const original = op.reversalOfId ? opsById.get(op.reversalOfId) : undefined;
    const fields = buildPanelFields(op, CASH_OPERATION_PANEL_SCHEMA, panelConfig.config, {
      direction: () => (
        <span
          className={cn(
            'inline-flex items-center gap-1 font-medium',
            op.direction === 'IN' ? 'text-success' : 'text-destructive',
          )}
        >
          {op.direction === 'IN' ? t('operations.directionIn') : t('operations.directionOut')}
        </span>
      ),
      amount: () => (
        <span className={cn('tabular-nums font-semibold', op.reversedBy && 'line-through')}>
          {op.direction === 'IN' ? '+' : '−'}
          {fmtMoney(op.amount)} {curSymbol}
        </span>
      ),
      amountBase: () =>
        !isBaseCurrency && op.amountBase != null ? (
          <span className="tabular-nums">
            {fmtMoney(op.amountBase)} {baseSymbol}
          </span>
        ) : undefined,
      reason: () =>
        op.reversalOfId ? t('reversal.marks.reversal', { reason: reasonLabel }) : reasonLabel,
      baseDocumentNumber: () =>
        op.baseDocumentId && op.baseDocumentNumber && op.baseDocumentType ? (
          <LinkedDocRef
            kind={BASE_DOCUMENT_KIND[op.baseDocumentType]}
            id={op.baseDocumentId}
            label={op.baseDocumentNumber}
            title={t('operations.openBaseAria', { number: op.baseDocumentNumber })}
            aria-label={t('operations.openBaseAria', { number: op.baseDocumentNumber })}
            className="text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 rounded-sm"
          />
        ) : undefined,
      fiscalStatus: () =>
        op.fiscalStatus ? (
          <Badge
            variant={FISCAL_STATUS_BADGE[op.fiscalStatus] ?? 'secondary'}
            tooltip={FISCAL_STATUS_DESCRIPTIONS[op.fiscalStatus]}
          >
            {fiscalStatusLabel(op.fiscalStatus)}
          </Badge>
        ) : undefined,
      reversedBy: () =>
        op.reversedBy ? (
          <span className="text-destructive-text">
            {t('panel.reversedValue', {
              reason: op.reversedBy.reason || '—',
              date: fmtDateTime(op.reversedBy.createdAt),
            })}
          </span>
        ) : undefined,
      reversalOfId: () =>
        op.reversalOfId
          ? original
            ? t('panel.reversalOfValue', {
                date: fmtDateTime(original.createdAt),
                amount: `${fmtMoney(original.amount)} ${curSymbol}`.trim(),
              })
            : t('panel.reversalOfOutside')
          : undefined,
    });
    return [
      {
        key: 'info',
        label: t('panel.tabInfo'),
        content: (
          <div className="space-y-3">
            {fields.map(f => {
              const empty = f.value === null || f.value === undefined || f.value === '';
              return (
                <PanelField
                  key={f.key}
                  // Порожнє «рідкісне» поле (стаття, чек, сторно…) не показується зовсім.
                  fieldKey={empty && PANEL_FIELDS_ONLY_WHEN_SET.has(f.key) ? undefined : f.key}
                  label={f.label}
                  value={f.value}
                  hidden={f.hidden}
                />
              );
            })}
            <CashPanelActions
              actions={panelActionsFor(op)}
              busyKey={retryingId === op.id ? 'retryFiscal' : null}
            />
          </div>
        ),
      },
    ];
  };

  const panelTitle = (op: CashOperation) =>
    t('panel.operationTitle', {
      operation: op.direction === 'IN' ? t('operations.directionIn') : t('operations.directionOut'),
      date: fmtDateTime(op.createdAt),
    });

  if (regLoading) {
    return (
      <div className="flex justify-center py-12">
        <Spinner size="md" />
      </div>
    );
  }
  // Список кас не завантажився — це не «кас немає»: порада створити касу тут була б неправдою
  // (Bug #850). Якщо список уже є в кеші, а впало лише фонове оновлення, працюємо з ним далі.
  if (regError && !registers) {
    return <ListLoadError error={regError} onRetry={() => void refetchRegisters()} />;
  }
  if ((registers?.length ?? 0) === 0) {
    return (
      <EmptyState
        icon={Wallet}
        title={t('operations.noRegisters')}
        description={t('operations.noRegistersDescription')}
      />
    );
  }

  const canDeposit = canOperate || receptionist;
  // Колонки даних + колонка дій рядка (у ролей без сторно вона порожня).
  const colCount = shownColumns.length + 1;

  return (
    <div className="flex flex-col flex-1 min-h-0 gap-3">
      {/* Каса + баланс | Пошук · З · По; дії каси «Внести / Видати» — праворуч, як основна кнопка списку */}
      <ListFiltersRow
        actions={
          <>
            <TableColumnsDropdown
              table={listPage.tableColumns}
              defaultKeysJson={COLUMNS_DEFAULT_KEYS_JSON}
            />
            <DetailPanelToggle enabled={detailPanel.enabled} onToggle={detailPanel.toggle} />
            {canDeposit && (
              <>
                <Button
                  leftIcon={<ArrowDownCircle className="h-4 w-4" />}
                  onClick={() => openOpModal('IN')}
                  disabled={fiscalBlocked}
                >
                  {t('operations.deposit')}
                </Button>
                {canOperate && (
                  <Button
                    variant="outline"
                    leftIcon={<ArrowUpCircle className="h-4 w-4" />}
                    onClick={() => openOpModal('OUT')}
                    disabled={fiscalBlocked}
                  >
                    {t('operations.withdraw')}
                  </Button>
                )}
              </>
            )}
          </>
        }
      >
        <Select value={selectedId} onChange={e => setSelectedId(e.target.value)} className="w-48">
          {registers?.map(r => (
            <option key={r.id} value={r.id}>
              {r.name} {r.isFiscal ? t('operations.fiscalSuffix') : ''}
            </option>
          ))}
        </Select>
        {selected && (
          <div className="bg-surface border border-border rounded-lg px-4 py-2">
            <span className="text-[12px] text-muted-foreground">
              {t('operations.balanceLabel')}
            </span>
            <span className="text-lg font-bold tabular-nums">
              {fmtMoney(selected.balance)} {selected.currencySymbol ?? selected.currencyCode}
            </span>
          </div>
        )}
        {/* Роздільник: каса й залишок — ліворуч, фільтри списку — праворуч від нього */}
        <span aria-hidden="true" className="mx-3 hidden h-8 w-px bg-border md:block" />
        {/* Вужчий пошук — каса, залишок, пошук, період і «Внести / Видати» в одному рядку на
            1440 px (рішення власника 2026-10-29); повна підказка — у title */}
        <ListSearchInput
          value={search}
          onChange={setSearch}
          label={t('operations.searchPlaceholder')}
          widthClassName="w-36"
        />
        <DateRangeFilter
          from={dateFrom}
          to={dateTo}
          onFromChange={setDateFrom}
          onToChange={setDateTo}
          fromLabel={t('operations.dateFrom')}
          toLabel={t('operations.dateTo')}
        />
      </ListFiltersRow>

      {/* Зміна (для фіскальної каси) */}
      {selected?.isFiscal && (
        <div className="bg-surface border border-border rounded-lg px-4 py-2.5 flex items-center gap-3 shrink-0">
          {shiftLoading ? (
            <Spinner size="sm" />
          ) : shiftError ? (
            // Збій запиту ≠ «зміну закрито»: інакше касир бачить «Відкрити зміну» при відкритій
            // зміні (з BR-CASH-027 — ще й 404, коли касу вже перевели в іншу філію). Bug #962.
            <>
              <AlertTriangle className="h-3.5 w-3.5 text-warning-text" aria-hidden="true" />
              <span role="alert" className="text-[13px] text-warning-text">
                {t('operations.shiftLoadError')}
              </span>
              <Button
                variant="outline"
                size="sm"
                className="ml-auto"
                onClick={() => void refetchShift()}
              >
                {t('common:retry')}
              </Button>
            </>
          ) : shift ? (
            <>
              <span className="inline-block w-2.5 h-2.5 rounded-full bg-success" />
              <span className="text-[13px] font-medium">{t('operations.shiftOpen')}</span>
              {!!shift.pendingReceipts && shift.pendingReceipts > 0 && (
                <span className="flex items-center gap-1 text-[12px] text-warning-text">
                  <AlertTriangle className="h-3.5 w-3.5" />
                  {t('operations.pendingReceipts', { n: shift.pendingReceipts })}
                </span>
              )}
              <Button
                variant="outline"
                size="sm"
                className="ml-auto"
                onClick={() => void onCloseShift()}
                loading={closeShift.isPending}
              >
                <DoorClosed className="h-3.5 w-3.5 mr-1" />
                {t('operations.closeShift')}
              </Button>
            </>
          ) : (
            <>
              <span className="inline-block w-2.5 h-2.5 rounded-full bg-muted-foreground" />
              <span className="text-[13px] text-muted-foreground">
                {t('operations.shiftClosed')}
              </span>
              <Button
                size="sm"
                className="ml-auto"
                onClick={() => void onOpenShift()}
                loading={openShift.isPending}
              >
                <DoorOpen className="h-3.5 w-3.5 mr-1" />
                {t('operations.openShift')}
              </Button>
            </>
          )}
        </div>
      )}

      <ListLoadError error={opsError} onRetry={() => void refetchOps()} className="shrink-0" />

      {historyTruncated && (
        <p role="status" className="shrink-0 text-[12px] text-warning-text">
          {t('operations.historyTruncated', { n: CASH_HISTORY_LIMIT })}
        </p>
      )}

      {/* Історія операцій + бокова панель рядка */}
      <ListTableLayout
        list={list}
        bulk={NO_BULK}
        bulkActions={[]}
        panel={
          <DetailPanel
            open={!!panelOp && detailPanel.enabled}
            onClose={() => setPanelOpId(null)}
            title={panelOp ? panelTitle(panelOp) : ''}
            subtitle={
              panelOp ? (panelOp.counterpartyName ?? panelOp.employeeName ?? undefined) : undefined
            }
            tabs={panelOp ? panelTabs(panelOp) : undefined}
            configFields={schemaToPanelConfigFields(
              CASH_OPERATION_PANEL_SCHEMA,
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
          sortKeys={NO_SORT_KEYS}
          rightAligned={RIGHT_ALIGNED}
          bulk={NO_BULK}
          selectAllLabel=""
          // Sticky: на вузькому екрані таблиця ширша за контейнер, і дія «Сторнувати» ховалась
          // би за горизонтальною прокруткою (як у банківській виписці).
          actionsHead={
            <TableHead className={cn(canOperate && 'sticky right-0 bg-secondary')}>
              {/* Ролі без сторно: колонка порожня й без назви — дій у рядку для них немає. */}
              {canOperate && <span className="sr-only">{t('reversal.colActions')}</span>}
            </TableHead>
          }
        />
        <TableBody>
          {opsLoading && <TableLoadingRow colSpan={colCount} className="py-10" />}
          {!opsLoading && !opsError && (operations?.length ?? 0) === 0 && (
            <TableRow>
              <TableCell colSpan={colCount} className="p-0">
                <ListEmptyState
                  icon={Wallet}
                  title={t('operations.empty')}
                  description={t('operations.emptyDescription')}
                  filtered={hasOpsFilter}
                  onResetFilters={() => {
                    setSearch('');
                    setDateFrom('');
                    setDateTo('');
                  }}
                />
              </TableCell>
            </TableRow>
          )}
          {operations?.map(op => {
            const reversed = !!op.reversedBy;
            const original = op.reversalOfId ? opsById.get(op.reversalOfId) : undefined;
            const reversalRowLoaded = !!op.reversedBy && opsById.has(op.reversedBy.id);
            const reasonLabel = t(`reasons.${op.reason}`, { defaultValue: op.reason });
            const isPanelRow = panelOpId === op.id && detailPanel.enabled;
            const highlighted = highlightId === op.id;
            return (
              <TableRow
                key={op.id}
                id={rowDomId(op.id)}
                data-reversed={reversed || undefined}
                data-reversal={op.reversalOfId ? true : undefined}
                // Стандарт списку: панель увімкнена — клік / Enter показує й ховає панель рядка.
                // Окремої картки операції немає, тож з вимкненою панеллю рядок не клікабельний.
                onClick={
                  detailPanel.enabled
                    ? () =>
                        activateRow({
                          panelEnabled: true,
                          isSelected: panelOpId === op.id,
                          select: () => setPanelOpId(op.id),
                          deselect: () => setPanelOpId(null),
                        })
                    : undefined
                }
                className={cn(
                  'group transition-colors',
                  isPanelRow && 'bg-primary/5',
                  // Підсвітка переходу — остання: перекриває тло вибраного рядка.
                  highlighted && 'bg-warning-subtle',
                )}
              >
                {shownColumns.map(col => {
                  switch (col.key) {
                    case 'date':
                      return (
                        <TableCell
                          key="date"
                          className={cn(
                            'text-[13px] text-muted-foreground whitespace-nowrap',
                            reversed && 'opacity-60',
                          )}
                        >
                          {fmtDateTime(op.createdAt)}
                        </TableCell>
                      );
                    case 'operation':
                      return (
                        <TableCell key="operation" className={cn(reversed && 'opacity-60')}>
                          <span
                            className={cn(
                              'inline-flex items-center gap-1 text-[13px] font-medium',
                              op.direction === 'IN' ? 'text-success' : 'text-destructive',
                            )}
                          >
                            {op.direction === 'IN' ? (
                              <ArrowDownCircle className="h-3.5 w-3.5" />
                            ) : (
                              <ArrowUpCircle className="h-3.5 w-3.5" />
                            )}
                            {op.direction === 'IN'
                              ? t('operations.directionIn')
                              : t('operations.directionOut')}
                          </span>
                        </TableCell>
                      );
                    case 'reason':
                      return (
                        // wrap-anywhere: примітка й причина сторно — до 500 символів; «слово» без
                        // пробілів (посилання, номер) інакше розтягує таблицю, і суми всіх рядків
                        // ідуть за прокрутку (Bug #855).
                        <TableCell
                          key="reason"
                          className="text-[13px] text-muted-foreground wrap-anywhere"
                        >
                          <span className={cn(reversed && 'opacity-60')}>
                            {op.reversalOfId
                              ? t('reversal.marks.reversal', { reason: reasonLabel })
                              : reasonLabel}
                            {op.expenseCategoryName ? ` · ${op.expenseCategoryName}` : ''}
                            {op.notes ? ` · ${op.notes}` : ''}
                            {op.documentNumber ? ` · ${op.documentNumber}` : ''}
                          </span>
                          {op.fiscalStatus && (
                            <span className="ml-2 inline-flex items-center gap-1.5 align-middle">
                              <Badge
                                variant={FISCAL_STATUS_BADGE[op.fiscalStatus] ?? 'secondary'}
                                tooltip={FISCAL_STATUS_DESCRIPTIONS[op.fiscalStatus]}
                              >
                                {t('operations.fiscalBadge', {
                                  status: fiscalStatusLabel(op.fiscalStatus),
                                })}
                              </Badge>
                              {/* Чек сторнованої оплати сервер скасовує — повторювати нічого. */}
                              {canRetryFiscal(op) && (
                                <Button
                                  variant="outline"
                                  size="sm"
                                  onClick={e => {
                                    e.stopPropagation();
                                    void onRetryFiscal(op);
                                  }}
                                  loading={retryingId === op.id}
                                  disabled={retryingId !== null}
                                >
                                  <RotateCw className="h-3.5 w-3.5 mr-1" />
                                  {t('operations.fiscalRetry')}
                                </Button>
                              )}
                            </span>
                          )}
                          {op.reversedBy && (
                            <div className="mt-0.5 text-[12px] font-medium text-destructive-text">
                              {reversalRowLoaded ? (
                                <button
                                  type="button"
                                  onClick={e => {
                                    e.stopPropagation();
                                    if (op.reversedBy) showRow(op.reversedBy.id);
                                  }}
                                  title={t('reversal.marks.reversedAria')}
                                  className="text-left hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 rounded-sm"
                                >
                                  {t('reversal.marks.reversed', {
                                    reason: op.reversedBy.reason || '—',
                                    date: fmtDateTime(op.reversedBy.createdAt),
                                  })}
                                </button>
                              ) : (
                                t('reversal.marks.reversed', {
                                  reason: op.reversedBy.reason || '—',
                                  date: fmtDateTime(op.reversedBy.createdAt),
                                })
                              )}
                            </div>
                          )}
                          {op.reversalOfId && (
                            <div className="mt-0.5 text-[12px]">
                              {original ? (
                                <button
                                  type="button"
                                  onClick={e => {
                                    e.stopPropagation();
                                    showRow(original.id);
                                  }}
                                  aria-label={t('reversal.marks.originalAria', {
                                    date: fmtDateTime(original.createdAt),
                                  })}
                                  className="text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 rounded-sm"
                                >
                                  {t('reversal.marks.original', {
                                    date: fmtDateTime(original.createdAt),
                                    amount: `${fmtMoney(original.amount)} ${curSymbol}`.trim(),
                                  })}
                                </button>
                              ) : (
                                <span>{t('reversal.marks.originalOutside')}</span>
                              )}
                            </div>
                          )}
                        </TableCell>
                      );
                    case 'party':
                      return (
                        <TableCell
                          key="party"
                          className={cn('text-[13px]', reversed && 'opacity-60')}
                        >
                          {op.counterpartyName || op.employeeName || (
                            <span className="text-muted-foreground">—</span>
                          )}
                        </TableCell>
                      );
                    case 'base':
                      return (
                        <TableCell
                          key="base"
                          className={cn('text-[13px] whitespace-nowrap', reversed && 'opacity-60')}
                        >
                          {/* Картку замовлення-підстави відкривають ролі документа й бухгалтер
                              (BR-PO-015); приймальні номер замовлення — текст. */}
                          {op.baseDocumentId && op.baseDocumentNumber && op.baseDocumentType ? (
                            <LinkedDocRef
                              kind={BASE_DOCUMENT_KIND[op.baseDocumentType]}
                              id={op.baseDocumentId}
                              label={op.baseDocumentNumber}
                              stopPropagation
                              title={t('operations.openBaseAria', {
                                number: op.baseDocumentNumber,
                              })}
                              aria-label={t('operations.openBaseAria', {
                                number: op.baseDocumentNumber,
                              })}
                              className="text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 rounded-sm"
                            />
                          ) : (
                            <span className="text-muted-foreground">—</span>
                          )}
                        </TableCell>
                      );
                    case 'amount':
                      return (
                        <MoneyCell
                          key="amount"
                          className={cn(
                            'font-semibold',
                            op.direction === 'IN' ? 'text-success' : 'text-destructive',
                            reversed && 'line-through opacity-60',
                          )}
                        >
                          {op.direction === 'IN' ? '+' : '−'}
                          {fmtMoney(op.amount)} {curSymbol}
                        </MoneyCell>
                      );
                    case 'amountBase':
                      return (
                        <MoneyCell
                          key="amountBase"
                          className={cn(
                            'text-muted-foreground',
                            reversed && 'line-through opacity-60',
                          )}
                        >
                          {op.amountBase != null ? `${fmtMoney(op.amountBase)} ${baseSymbol}` : '—'}
                        </MoneyCell>
                      );
                    default:
                      return null;
                  }
                })}
                <TableCell
                  onClick={e => e.stopPropagation()}
                  className={cn(
                    'text-right whitespace-nowrap',
                    canOperate && 'sticky right-0',
                    // Липка комірка має власне тло — підсвітка рядка мусить лягти й на неї.
                    canOperate &&
                      (highlighted ? 'bg-warning-subtle' : 'bg-surface group-hover:bg-secondary'),
                  )}
                >
                  {/* Сторно — рідкісна незворотна дія: у меню «⋯», підтвердження — картка сторно
                      з причиною (UX-огляд 2026-10-29). */}
                  {reverseActionFor(op).length > 0 && (
                    <RowActionsMenu actions={reverseActionFor(op)} />
                  )}
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </ListTableLayout>

      <CashOperationModal
        open={opOpen}
        onClose={() => setOpOpen(false)}
        direction={opDirection}
        register={selected}
        allowedReasons={canOperate ? undefined : RECEPTIONIST_CASH_REASONS}
        categoriesEnabled={canOperate}
      />

      <CashReversalModal
        open={reverseOpen}
        onClose={closeReverse}
        operation={reverseTarget}
        currencySymbol={curSymbol}
      />
    </div>
  );
}
