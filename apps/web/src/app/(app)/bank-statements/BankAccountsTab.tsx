'use client';

import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';
import { Landmark, RefreshCw } from 'lucide-react';
import { apiFetch } from '@/lib/api-client';
import { useAuth } from '@/lib/auth';
import { getCached, setCache, type RefCacheKey } from '@/lib/ref-cache';
import { Badge } from '@/components/ui/badge';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { TableCell } from '@/components/ui/table';
import { bankTransactionsKeys } from '@/hooks/api/useBankStatements';
import { BANK_ACCOUNT_PANEL_SCHEMA, type BankAccountRow } from '@/lib/panel-schemas/bank-account';
import {
  NdiDirectoryList,
  useConfirmedDelete,
  useDirectoryRows,
  useYesNo,
} from '../ndi/NdiDirectoryList';
import type { BranchInfo, Currency } from '../ndi/types';
import { BankAccountModal } from './BankAccountModal';

const COLUMNS = [
  { key: 'name', labelKey: 'bankAccounts.colName' },
  { key: 'iban', labelKey: 'bankAccounts.colIban' },
  { key: 'currency', labelKey: 'bankAccounts.colCurrency' },
  { key: 'bank', labelKey: 'bankAccounts.colBank' },
  { key: 'branch', labelKey: 'bankAccounts.colBranch' },
  { key: 'autoPull', labelKey: 'bankAccounts.colAutoPull' },
] as const;

type Provider = { code: string; name: string };

const searchText = (b: BankAccountRow) => [
  b.name,
  b.ibanUA,
  b.bankName,
  b.branchName,
  b.currencyCode,
];
const accountUrl = (b: BankAccountRow) => `/bank-accounts/${b.id}`;

/**
 * Масив `items` із кешу `{ items }` (`ref-cache` віддає JSON без перевірки форми). Зіпсований
 * запис (Bug #592: `{ items: undefined }`, голий масив старого білду) — `null`, а не падіння.
 */
function cachedItems<T>(key: RefCacheKey): T[] | null {
  const cached = getCached<{ items?: unknown }>(key);
  return cached && Array.isArray(cached.items) ? (cached.items as T[]) : null;
}

/** Ролі, яким сервер дозволяє створювати, змінювати й видаляти рахунок. */
const MANAGE_ROLES: readonly string[] = ['OWNER', 'ADMIN'];

/**
 * «Банківські платежі → Банк. рахунки» за стандартом списку з боковою панеллю (TECH-DEBT №25).
 * Меню «⋯» і панель — «Редагувати» (картка) і «Видалити»; бейдж «Авто-pull» видно в рядку.
 * Кеш `cache:bank-accounts` — завжди з поточним списком. Змінювати рахунки — лише OWNER / ADMIN
 * (`@Roles` POST / PATCH / DELETE `/bank-accounts`); бухгалтер бачить список і панель без дій.
 */
export default function BankAccountsTab() {
  const { t } = useTranslation('ndi');
  const { employee } = useAuth();
  const canManage = MANAGE_ROLES.includes(employee?.role ?? '');
  const yesNo = useYesNo();
  const dir = useDirectoryRows<BankAccountRow>(
    signal =>
      apiFetch<{ items: BankAccountRow[] }>('/bank-accounts', { signal }).then(res => res.items),
    () => cachedItems<BankAccountRow>('cache:bank-accounts'),
  );
  const { rows, loading, loadError } = dir;
  const del = useConfirmedDelete(t('bankAccounts.deleteConfirmTitle'), accountUrl, dir);

  // Довідники картки (валюти, філії) і банки авто-підтягування — best-effort, не блокують список.
  const [currencies, setCurrencies] = useState<Currency[]>(
    () => cachedItems<Currency>('cache:currencies') ?? [],
  );
  const [branches, setBranches] = useState<BranchInfo[]>(() => {
    const cached = getCached<unknown>('cache:branches');
    return Array.isArray(cached) ? (cached as BranchInfo[]) : [];
  });
  const [providers, setProviders] = useState<Provider[]>([]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    apiFetch<{ items: Currency[] }>('/currencies', { signal })
      .then(res => {
        if (signal.aborted || !Array.isArray(res.items)) return;
        setCurrencies(res.items);
        setCache('cache:currencies', res);
      })
      .catch(() => undefined);
    apiFetch<{ items: BranchInfo[] } | BranchInfo[]>('/branches', { signal })
      .then(res => {
        if (signal.aborted) return;
        const arr = Array.isArray(res) ? res : res.items;
        if (!Array.isArray(arr)) return;
        setBranches(arr);
        setCache('cache:branches', arr);
      })
      .catch(() => undefined);
    // Guard Array.isArray (Bug #592-стиль): несподіваний респонс не має крашити .map.
    apiFetch<Provider[]>('/bank-statement-providers', { signal })
      .then(res => {
        if (!signal.aborted) setProviders(Array.isArray(res) ? res : []);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, []);

  // Кеш — з кожною зміною списку, але не порожнім списком невдалого завантаження. Вибір рахунку в
  // модалках платежу (React Query) — теж зі свіжого довідника, а не з копії до правки (T1.3-012).
  const queryClient = useQueryClient();
  useEffect(() => {
    if (loading || loadError) return;
    setCache('cache:bank-accounts', { items: rows });
    void queryClient.invalidateQueries({ queryKey: bankTransactionsKeys.bankAccountOptions });
  }, [rows, loading, loadError, queryClient]);

  // Код провайдера → людська назва (privat24 → Приват24) з метаданих; fallback — сам код.
  const providerLabel = (code: string): string =>
    providers.find(p => p.code === code)?.name ?? code;
  const autoPullText = (b: BankAccountRow) =>
    t('bankAccounts.autoPullBadge', {
      provider: b.provider ? providerLabel(b.provider) : t('bankAccounts.providerAny'),
    });

  const renderCell = (b: BankAccountRow, key: string) => {
    switch (key) {
      case 'name':
        return (
          <TableCell key={key} className="text-[13px] font-medium text-foreground">
            {b.name}
          </TableCell>
        );
      case 'iban':
        return (
          <TableCell key={key} className="text-xs font-mono text-muted-foreground">
            {b.ibanUA}
          </TableCell>
        );
      case 'currency':
        return (
          <TableCell key={key} className="text-[13px]">
            {b.currencyCode}
          </TableCell>
        );
      case 'bank':
        return (
          <TableCell key={key} className="text-[13px] text-muted-foreground">
            {b.bankName ?? '—'}
          </TableCell>
        );
      case 'branch':
        return (
          <TableCell key={key} className="text-[13px] text-muted-foreground">
            {b.branchName ?? '—'}
          </TableCell>
        );
      case 'autoPull':
        return (
          <TableCell key={key}>
            {/* Оператор бачить, по яких рахунках увімкнено завантаження виписки. */}
            {b.autoPullEnabled && (
              <Badge variant="info" className="gap-1">
                <RefreshCw className="w-3 h-3" />
                {autoPullText(b)}
              </Badge>
            )}
          </TableCell>
        );
      default:
        return null;
    }
  };

  return (
    <>
      <NdiDirectoryList<BankAccountRow>
        pageKey="bank-accounts"
        columns={COLUMNS}
        rows={rows}
        loading={loading}
        loadError={loadError}
        onRetry={dir.reload}
        actionError={dir.actionError}
        onDismissError={() => dir.setActionError('')}
        searchText={searchText}
        renderCell={renderCell}
        schema={BANK_ACCOUNT_PANEL_SCHEMA}
        panelOverrides={b => ({
          autoPullEnabled: yesNo,
          // Без провайдера авто-pull іде всіма банками; вимкнений авто-pull без банку — «—».
          provider: () =>
            b.provider
              ? providerLabel(b.provider)
              : b.autoPullEnabled
                ? t('bankAccounts.providerAny')
                : undefined,
        })}
        panelTitle={b => b.name}
        panelSubtitle={b => b.ibanUA}
        onDelete={del.remove}
        readOnly={!canManage}
        addLabel={t('bankAccounts.addButton')}
        emptyIcon={Landmark}
        emptyTitle={t('bankAccounts.empty')}
        renderCard={({ editOpen, editItem, creating, close }) => (
          <BankAccountModal
            open={creating || editOpen}
            item={creating ? null : editItem}
            currencies={currencies}
            branches={branches}
            providers={providers}
            onClose={close}
            onSaved={(row, created) => (created ? dir.appendRows([row]) : dir.mergeRow(row))}
          />
        )}
      />
      <ConfirmDialog {...del.dialogProps} />
    </>
  );
}
