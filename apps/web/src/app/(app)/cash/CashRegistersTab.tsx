'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Plus, Pencil, Trash2, Landmark } from 'lucide-react';
import { apiFetch } from '@/lib/api-client';
import { getCached, setCache } from '@/lib/ref-cache';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { Badge } from '@/components/ui/badge';
import { ListEmptyState } from '@/components/ui/empty-state';
import { ListLoadError } from '@/components/ui/list-load-error';
import { ListFiltersRow } from '@/components/ui/list-toolbar';
import { ListSearchInput } from '@/components/ui/list-search-input';
import { TableColumnsDropdown } from '@/components/ui/columns-dropdown';
import { DetailPanelToggle } from '@/components/ui/detail-panel-toggle';
import { DetailPanel, PanelField } from '@/components/ui/detail-panel';
import { ListTableLayout } from '@/components/ui/list-table-layout';
import type { RowMenuAction } from '@/components/ui/row-actions-menu';
import { useListPage } from '@/hooks/useListPage';
import { useSortState } from '@/hooks/useSortState';
import { buildPanelFields, schemaToPanelConfigFields } from '@/lib/panel-schema';
import { CASH_REGISTER_PANEL_SCHEMA } from '@/lib/panel-schemas/cash-register';
import { activateRow } from '@/lib/row-activation';
import { useUrlCard } from '@/lib/url-card';
import { cn } from '@/lib/utils';
import { useConfirm } from '@/hooks/useConfirm';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { toast } from '@/lib/toast';
import { fmtMoney } from '@/lib/format';
import {
  TableBody,
  TableRow,
  TableCell,
  MoneyCell,
  TableLoadingRow,
  ListTableHeader,
} from '@/components/ui/table';
import {
  useCashRegisters,
  useCreateCashRegister,
  useUpdateCashRegister,
  useDeleteCashRegister,
  type CashRegister,
} from '@/hooks/api/useCash';
import { type BranchInfo } from '../settings/shared';
import { CashPanelActions } from './CashPanelActions';

interface CurrencyOpt {
  id: string;
  code: string;
}

interface FiscalProviderCfg {
  provider: string;
  enabled: boolean;
  hasCredentials: boolean;
}

// Людські назви ПРРО-провайдерів (дзеркалить FiscalTab FISCAL_PROVIDERS).
const FISCAL_PROVIDER_LABELS: Record<string, string> = {
  checkbox: 'Checkbox',
  vchasno: 'Вчасно.Каса',
};
const fiscalProviderLabel = (code?: string | null) =>
  code ? (FISCAL_PROVIDER_LABELS[code] ?? code) : '';

const COLUMN_DEFS: ReadonlyArray<{ key: string; labelKey: string }> = [
  { key: 'name', labelKey: 'registers.colName' },
  { key: 'branch', labelKey: 'registers.colBranch' },
  { key: 'type', labelKey: 'registers.colType' },
  { key: 'currency', labelKey: 'registers.colCurrency' },
  { key: 'balance', labelKey: 'registers.colBalance' },
];
const COLUMNS_DEFAULT_KEYS_JSON = JSON.stringify(COLUMN_DEFS.map(c => c.key));
const RIGHT_ALIGNED = ['balance'] as const;
/** Порядок сервера (за назвою); сортованих колонок немає. */
const NO_SORT_KEYS: Partial<Record<string, string>> = {};
/** Масових дій у довіднику кас немає. */
const NO_BULK = {
  count: 0,
  selected: new Set<string>() as ReadonlySet<string>,
  clear: () => undefined,
  allSelected: false,
  someSelected: false,
  toggleAll: () => undefined,
};

/** BR-CASH-035: залишок ≠ 0 (з урахуванням недостачі) — позначати на видалення не можна. */
const hasMoney = (r: CashRegister) => Math.abs(Number(r.balance) || 0) >= 0.005;

const EMPTY_FORM = {
  name: '',
  branchId: '',
  currencyId: '',
  isFiscal: false,
  fiscalProvider: '',
  providerCashRegisterId: '',
  initialBalance: '0',
};

/**
 * Довідник кас за стандартом списку з боковою панеллю (TECH-DEBT №25):
 *   · клік / Enter по рядку — `activateRow`: панель увімкнена → показати / сховати панель каси,
 *     вимкнена → картка (вікно редагування; лише ролям, що керують касами);
 *   · картка — в адресі (`?tab=registers&open=<id>`, `useUrlCard`); створення адреси не має;
 *   · олівець рядка й «Відкрити картку» в панелі — картка; кошик рядка й панелі — позначити на
 *     видалення, недоступний із підказкою, поки на касі є гроші (BR-CASH-035).
 * Каси, позначені на видалення, сервер у список не віддає — перегляду видалених тут немає.
 */
export default function CashRegistersTab({ canManage = false }: { canManage?: boolean }) {
  const { t } = useTranslation('cash');
  const { t: tc } = useTranslation('common');
  const { confirm, dialogProps } = useConfirm();
  const { data: registers, isLoading, error: listError, refetch } = useCashRegisters();
  const createMut = useCreateCashRegister();
  const updateMut = useUpdateCashRegister();
  const deleteMut = useDeleteCashRegister();

  const columns = useMemo(
    () => COLUMN_DEFS.map(c => ({ key: c.key, label: t(c.labelKey), defaultVisible: true })),
    [t],
  );
  const listPage = useListPage('cash-registers', columns);
  const { visibleColumns, detailPanel, panelConfig, features } = listPage;
  const list = useMemo(
    () => ({ ...listPage, features: { ...features, bulkActionsEnabled: false } }),
    [listPage, features],
  );
  const colSpan = visibleColumns.length + 1;
  const sorting = useSortState('name', 'asc');

  const [search, setSearch] = useState('');
  const q = search.trim().toLowerCase();
  const rows = useMemo(() => {
    const all = registers ?? [];
    if (!q) return all;
    return all.filter(r =>
      [r.name, r.branchName, r.currencyCode].some(v => (v ?? '').toLowerCase().includes(q)),
    );
  }, [registers, q]);

  // ── Бокова панель: вибір за id — панель завжди показує свіжий рядок (новий залишок) ──
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = selectedId ? (rows.find(r => r.id === selectedId) ?? null) : null;
  useEffect(() => {
    if (!detailPanel.enabled) setSelectedId(null);
  }, [detailPanel.enabled]);
  // Каса пішла зі списку (пошук, позначили на видалення) — вибір забуваємо.
  useEffect(() => {
    if (selectedId && !isLoading && !rows.some(r => r.id === selectedId)) setSelectedId(null);
  }, [selectedId, rows, isLoading]);

  // ── Картка (вікно редагування): `?open=<id>` в адресі; створення — локальний стан ──
  const card = useUrlCard();
  const { open: openCard, close: closeCard } = card;
  const [creating, setCreating] = useState(false);
  // Картку каси відкривають лише ролі, що керують касами (ролі PATCH /cash-registers/:id).
  const cardItem =
    canManage && card.id ? ((registers ?? []).find(r => r.id === card.id) ?? null) : null;
  // Під час анімації закриття вікно показує ту саму касу, а не «нову».
  const [lastCardItem, setLastCardItem] = useState<CashRegister | null>(null);
  useEffect(() => {
    if (cardItem) setLastCardItem(cardItem);
  }, [cardItem]);
  useEffect(() => {
    if (card.id) setCreating(false);
  }, [card.id]);
  const editing = creating ? null : (cardItem ?? lastCardItem);
  const modal = creating || !!cardItem;

  const [branches, setBranches] = useState<BranchInfo[]>([]);
  const [currencies, setCurrencies] = useState<CurrencyOpt[]>([]);
  const [form, setForm] = useState(EMPTY_FORM);
  const [error, setError] = useState('');
  // Налаштовані FISCAL-провайдери філії форми (для Select ПРРО у фіскальній касі).
  const [fiscalProviders, setFiscalProviders] = useState<FiscalProviderCfg[]>([]);

  useEffect(() => {
    const cb = getCached<BranchInfo[]>('cache:branches');
    if (cb?.length) setBranches(cb);
    apiFetch<{ items: BranchInfo[] } | BranchInfo[]>('/branches')
      .then(d => {
        const arr = Array.isArray(d) ? d : d.items;
        setBranches(arr);
        setCache('cache:branches', arr);
      })
      .catch(() => undefined);
    apiFetch<{ items: CurrencyOpt[] } | CurrencyOpt[]>('/currencies')
      .then(d => setCurrencies(Array.isArray(d) ? d : d.items))
      .catch(() => undefined);
  }, []);

  // Завантажити налаштовані FISCAL-провайдери філії форми (для прив'язки фіскальної каси до ПРРО).
  // Показуємо лише провайдерів з уведеними кредами (hasCredentials) — інакше касу не фіскалізувати.
  useEffect(() => {
    if (!modal || !form.branchId) {
      setFiscalProviders([]);
      return;
    }
    apiFetch<FiscalProviderCfg[]>(`/fiscal-providers/branch/${form.branchId}`)
      .then(rows => setFiscalProviders(rows.filter(r => r.hasCredentials)))
      .catch(() => setFiscalProviders([]));
  }, [modal, form.branchId]);

  // Картка відкрилась (рядок, олівець, панель, посилання) — форма з цієї каси. Лише за зміною id:
  // фонове оновлення списку не має затирати введене.
  const cardId = cardItem?.id ?? null;
  useEffect(() => {
    if (!cardId || !cardItem) return;
    setForm({
      name: cardItem.name,
      branchId: cardItem.branchId,
      currencyId: cardItem.currencyId,
      isFiscal: cardItem.isFiscal,
      fiscalProvider: cardItem.fiscalProvider ?? '',
      providerCashRegisterId: cardItem.providerCashRegisterId ?? '',
      initialBalance: String(cardItem.initialBalance),
    });
    setError('');
    // eslint-disable-next-line react-hooks/exhaustive-deps -- лише за зміною відкритої каси
  }, [cardId]);

  const openCreate = () => {
    if (card.id) closeCard();
    setForm({
      ...EMPTY_FORM,
      branchId: branches[0]?.id ?? '',
      currencyId: currencies[0]?.id ?? '',
    });
    setError('');
    setCreating(true);
  };
  const closeModal = useCallback(() => {
    if (creating) setCreating(false);
    else closeCard();
  }, [creating, closeCard]);

  // `void` в onClick: обробник сам ловить помилку у catch і показує її користувачу
  // (банер setError / toast.error) — проміс більше нікому не потрібен.
  const save = async () => {
    if (!form.name.trim()) {
      setError(t('registers.nameRequired'));
      return;
    }
    if (!form.currencyId) {
      setError(t('registers.currencyRequired'));
      return;
    }
    // Прив'язку до ПРРО шлемо лише для фіскальної каси; для звичайної — очищаємо (порожній рядок).
    const provider = form.isFiscal ? form.fiscalProvider : '';
    const providerReg = form.isFiscal ? form.providerCashRegisterId.trim() : '';
    try {
      if (editing) {
        await updateMut.mutateAsync({
          id: editing.id,
          name: form.name.trim(),
          currencyId: form.currencyId,
          isFiscal: form.isFiscal,
          fiscalProvider: provider,
          providerCashRegisterId: providerReg,
          initialBalance: Number(form.initialBalance) || 0,
        });
      } else {
        await createMut.mutateAsync({
          name: form.name.trim(),
          branchId: form.branchId,
          currencyId: form.currencyId,
          isFiscal: form.isFiscal,
          fiscalProvider: provider,
          providerCashRegisterId: providerReg,
          initialBalance: Number(form.initialBalance) || 0,
        });
      }
      closeModal();
      toast.success(t('common.saved'));
    } catch (e) {
      setError(e instanceof Error ? e.message : t('registers.saveError'));
    }
  };

  const remove = async (r: CashRegister) => {
    if (
      !(await confirm({
        title: t('registers.deleteConfirmTitle'),
        message: t('registers.deleteConfirmMessage', { name: r.name }),
        variant: 'destructive',
      }))
    )
      return;
    try {
      await deleteMut.mutateAsync(r.id);
      toast.success(t('registers.deleted'));
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t('registers.deleteError'));
    }
  };

  /** Дії каси — однакові в рядку (олівець, кошик) і в панелі. */
  const actionsFor = (r: CashRegister): RowMenuAction[] =>
    canManage
      ? [
          { key: 'open', label: tc('openCard'), onSelect: () => openCard(r.id) },
          {
            key: 'delete',
            label: t('panel.markForDeletion'),
            destructive: true,
            // BR-CASH-035: касу з грошима позначити на видалення не можна (сервер відмовить 400).
            disabledReason: hasMoney(r) ? t('registers.deleteBlockedBalance') : undefined,
            onSelect: () => void remove(r),
          },
        ]
      : [];

  const typeBadges = (r: CashRegister) => (
    <div className="flex flex-wrap items-center gap-1">
      {r.isFiscal ? (
        <Badge variant="warning">{t('registers.typeFiscal')}</Badge>
      ) : (
        <Badge variant="secondary">{t('registers.typeRegular')}</Badge>
      )}
      {r.isFiscal && r.fiscalProvider && (
        <Badge variant="secondary" title={t('registers.prroBadgeTitle')}>
          {t('registers.prroBadge', { provider: fiscalProviderLabel(r.fiscalProvider) })}
        </Badge>
      )}
    </div>
  );
  const money = (r: CashRegister, v: number) =>
    `${fmtMoney(v)} ${r.currencySymbol ?? r.currencyCode}`;

  const panelTabs = (r: CashRegister) => [
    {
      key: 'info',
      label: t('panel.tabInfo'),
      content: (
        <div className="space-y-3">
          {buildPanelFields(r, CASH_REGISTER_PANEL_SCHEMA, panelConfig.config, {
            balance: () => (
              <span className="tabular-nums font-semibold">{money(r, r.balance)}</span>
            ),
            isFiscal: () => typeBadges(r),
            currencyCode: () =>
              r.currencySymbol && r.currencySymbol !== r.currencyCode
                ? `${r.currencyCode} · ${r.currencySymbol}`
                : r.currencyCode,
            fiscalProvider: () =>
              r.isFiscal && r.fiscalProvider ? fiscalProviderLabel(r.fiscalProvider) : undefined,
            providerCashRegisterId: () =>
              r.isFiscal ? (r.providerCashRegisterId ?? undefined) : undefined,
            initialBalance: () => (
              <span className="tabular-nums">{money(r, r.initialBalance)}</span>
            ),
          }).map(f => (
            <PanelField
              key={f.key}
              fieldKey={f.key}
              label={f.label}
              value={f.value}
              hidden={f.hidden}
            />
          ))}
          <CashPanelActions actions={actionsFor(r)} />
        </div>
      ),
    },
  ];

  return (
    <div className="flex flex-col flex-1 min-h-0 gap-2">
      <p className="shrink-0 text-[13px] text-muted-foreground">{t('registers.description')}</p>

      <ListFiltersRow
        actions={
          <>
            <TableColumnsDropdown
              table={listPage.tableColumns}
              defaultKeysJson={COLUMNS_DEFAULT_KEYS_JSON}
            />
            <DetailPanelToggle enabled={detailPanel.enabled} onToggle={detailPanel.toggle} />
            {canManage && (
              <Button leftIcon={<Plus className="h-4 w-4" />} onClick={openCreate}>
                {t('registers.addButton')}
              </Button>
            )}
          </>
        }
      >
        <ListSearchInput
          value={search}
          onChange={setSearch}
          label={t('registers.searchPlaceholder')}
        />
      </ListFiltersRow>

      <ListLoadError error={listError} onRetry={() => void refetch?.()} className="shrink-0" />

      <ListTableLayout
        list={list}
        bulk={NO_BULK}
        bulkActions={[]}
        panel={
          <DetailPanel
            open={!!selected && detailPanel.enabled}
            onClose={() => setSelectedId(null)}
            title={selected?.name ?? ''}
            subtitle={selected?.branchName}
            tabs={selected ? panelTabs(selected) : undefined}
            configFields={schemaToPanelConfigFields(CASH_REGISTER_PANEL_SCHEMA, panelConfig.config)}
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
          {isLoading && <TableLoadingRow colSpan={colSpan} className="py-10" />}
          {!isLoading && !listError && rows.length === 0 && (
            <TableRow>
              <TableCell colSpan={colSpan} className="p-0">
                <ListEmptyState
                  icon={Landmark}
                  title={q ? t('registers.notFound') : t('registers.empty')}
                  description={q ? undefined : t('registers.emptyDescription')}
                  filtered={!!q}
                  onResetFilters={() => setSearch('')}
                />
              </TableCell>
            </TableRow>
          )}
          {!isLoading &&
            rows.map(r => {
              const isSelected = selectedId === r.id;
              return (
                <TableRow
                  key={r.id}
                  // Стандарт списку: панель увімкнена — показати / сховати панель каси; вимкнена —
                  // картка. Ролі без картки з вимкненою панеллю рядок не клікабельний.
                  onClick={
                    detailPanel.enabled || canManage
                      ? () =>
                          activateRow({
                            panelEnabled: detailPanel.enabled,
                            isSelected,
                            select: () => setSelectedId(r.id),
                            deselect: () => setSelectedId(null),
                            open: canManage ? () => openCard(r.id) : undefined,
                          })
                      : undefined
                  }
                  className={cn('group', isSelected && detailPanel.enabled && 'bg-primary/5')}
                >
                  {visibleColumns.map(col => {
                    switch (col.key) {
                      case 'name':
                        return (
                          <TableCell key="name" className="font-medium">
                            {r.name}
                          </TableCell>
                        );
                      case 'branch':
                        return (
                          <TableCell key="branch" className="text-[13px] text-muted-foreground">
                            {r.branchName}
                          </TableCell>
                        );
                      case 'type':
                        return <TableCell key="type">{typeBadges(r)}</TableCell>;
                      case 'currency':
                        return (
                          <TableCell key="currency" className="text-[13px]">
                            <span className="font-medium">{r.currencyCode}</span>
                            {r.currencySymbol && r.currencySymbol !== r.currencyCode && (
                              <span className="text-muted-foreground"> · {r.currencySymbol}</span>
                            )}
                          </TableCell>
                        );
                      case 'balance':
                        return (
                          <MoneyCell key="balance" className="font-semibold">
                            {money(r, r.balance)}
                          </MoneyCell>
                        );
                      default:
                        return null;
                    }
                  })}
                  <TableCell className="text-right" onClick={e => e.stopPropagation()}>
                    {canManage && (
                      <div className="flex items-center justify-end gap-1">
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          onClick={() => openCard(r.id)}
                          title={tc('edit')}
                          aria-label={tc('edit')}
                          className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
                        >
                          <Pencil className="h-3.5 w-3.5" />
                        </Button>
                        {/* BR-CASH-035: касу з грошима позначити на видалення не можна — кнопка
                            недоступна з підказкою (сервер однаково відмовить 400). Обгортка тримає
                            підказку: вимкнена кнопка подій миші не отримує. */}
                        <span
                          title={
                            hasMoney(r)
                              ? t('registers.deleteBlockedBalance')
                              : t('registers.deleteAria')
                          }
                        >
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            onClick={() => void remove(r)}
                            disabled={hasMoney(r)}
                            aria-label={t('registers.deleteAria')}
                            className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100 text-destructive/70 hover:text-destructive hover:bg-destructive/10"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        </span>
                      </div>
                    )}
                  </TableCell>
                </TableRow>
              );
            })}
        </TableBody>
      </ListTableLayout>

      <Modal
        open={modal}
        onClose={closeModal}
        title={editing ? t('registers.modalTitleEdit') : t('registers.modalTitleCreate')}
        footer={
          <Button
            onClick={() => void save()}
            loading={createMut.isPending || updateMut.isPending}
            disabled={!form.name.trim()}
            className="w-full"
          >
            {t('common.save')}
          </Button>
        }
      >
        {error && (
          <div className="mb-4 text-[13px] text-destructive-text bg-destructive-subtle border border-destructive-border rounded-lg px-3 py-2">
            {error}
          </div>
        )}
        <div className="space-y-4">
          <Input
            label={t('registers.fieldName')}
            required
            value={form.name}
            onChange={e => setForm(f => ({ ...f, name: e.target.value }))}
            placeholder={t('registers.fieldNamePlaceholder')}
            autoFocus
            className="h-8 text-[13px]"
          />
          {!editing && (
            <Select
              label={t('registers.fieldBranch')}
              value={form.branchId}
              onChange={e => setForm(f => ({ ...f, branchId: e.target.value }))}
            >
              {branches.map(b => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </Select>
          )}
          {/* Валюта — і при створенні, і при редагуванні: каса без валюти не може вести
              операції з готівкою (currencyId NOT NULL на бекенді). Дозволяємо виправити
              валюту наявної каси, у якої вона не задана/некоректна. */}
          <Select
            label={t('registers.fieldCurrency')}
            required
            value={form.currencyId}
            onChange={e => setForm(f => ({ ...f, currencyId: e.target.value }))}
          >
            <option value="">{t('registers.currencyPlaceholder')}</option>
            {currencies.map(c => (
              <option key={c.id} value={c.id}>
                {c.code}
              </option>
            ))}
          </Select>
          <Input
            label={t('registers.fieldInitialBalance')}
            type="number"
            value={form.initialBalance}
            onChange={e => setForm(f => ({ ...f, initialBalance: e.target.value }))}
            className="h-8 text-[13px]"
          />
          <label className="flex items-center gap-2 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={form.isFiscal}
              onChange={e => setForm(f => ({ ...f, isFiscal: e.target.checked }))}
              className="h-4 w-4 rounded border-border accent-primary"
            />
            <span className="text-sm text-foreground">{t('registers.fiscalCheckbox')}</span>
          </label>
          {form.isFiscal && (
            <div className="space-y-4 border-l-2 border-border pl-3">
              <div>
                <Select
                  label={t('registers.fieldProvider')}
                  value={form.fiscalProvider}
                  onChange={e => setForm(f => ({ ...f, fiscalProvider: e.target.value }))}
                >
                  <option value="">{t('registers.providerDefault')}</option>
                  {fiscalProviders.map(p => (
                    <option key={p.provider} value={p.provider}>
                      {fiscalProviderLabel(p.provider)}
                    </option>
                  ))}
                </Select>
                {fiscalProviders.length === 0 && (
                  <p className="mt-1 text-[12px] text-muted-foreground">
                    {t('registers.noProviders')}
                  </p>
                )}
              </div>
              <Input
                label={t('registers.fieldProviderRegId')}
                value={form.providerCashRegisterId}
                onChange={e => setForm(f => ({ ...f, providerCashRegisterId: e.target.value }))}
                placeholder={t('registers.providerRegIdPlaceholder')}
                className="h-8 text-[13px]"
              />
            </div>
          )}
        </div>
      </Modal>
      <ConfirmDialog {...dialogProps} />
    </div>
  );
}
