'use client';

import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Coins } from 'lucide-react';
import { apiFetch } from '@/lib/api-client';
import { getCached, setCache } from '@/lib/ref-cache';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { TableCell } from '@/components/ui/table';
import { TemplatePickerModal, type SystemTemplate } from '@/components/ui/template-picker-modal';
import { CURRENCY_PANEL_SCHEMA, type CurrencyRow } from '@/lib/panel-schemas/currency';
import {
  NdiDirectoryList,
  useConfirmedDelete,
  useDirectoryRows,
  useYesNo,
} from './NdiDirectoryList';
import { CurrencyModal } from './CurrencyModal';

const COLUMNS = [
  { key: 'name', labelKey: 'currencies.colName' },
  { key: 'code', labelKey: 'currencies.colCode' },
  { key: 'symbol', labelKey: 'currencies.colSymbol' },
  { key: 'nbu', labelKey: 'currencies.colNbu' },
  { key: 'markup', labelKey: 'currencies.colMarkup' },
] as const;
const RIGHT_ALIGNED = ['markup'] as const;

const CACHE_KEY = 'cache:currencies';
const searchText = (c: CurrencyRow) => [c.name, c.code, c.symbol, c.fullName, c.internationalName];
const currencyUrl = (c: CurrencyRow) => `/currencies/${c.id}`;
const markupText = (c: CurrencyRow) =>
  c.nbuMarkupPercent != null ? `+${c.nbuMarkupPercent}%` : '—';

/** Валюти з кешу (вибір валюти в інших формах); зіпсований кеш (Bug #592) — ігнор. */
const cachedCurrencies = () => {
  const cached = getCached<{ items?: unknown }>(CACHE_KEY);
  return cached && Array.isArray(cached.items) ? (cached.items as CurrencyRow[]) : null;
};

/**
 * НДІ → «Валюти» за стандартом списку з боковою панеллю (TECH-DEBT №25). Меню «⋯» і панель —
 * «Редагувати» (картка) і «Видалити» (лише не системна валюта). Кеш `cache:currencies` (вибір
 * валюти в інших формах) — завжди з поточним списком.
 */
export default function CurrenciesTab() {
  const { t } = useTranslation('ndi');
  const yesNo = useYesNo();
  const dir = useDirectoryRows<CurrencyRow>(
    signal => apiFetch<{ items: CurrencyRow[] }>('/currencies', { signal }).then(res => res.items),
    cachedCurrencies,
  );
  const { rows, loading, loadError } = dir;
  const del = useConfirmedDelete(t('currencies.deleteConfirmTitle'), currencyUrl, dir);
  const [templatePicker, setTemplatePicker] = useState(false);

  // Кеш — з кожною зміною списку, але не порожнім списком невдалого завантаження.
  useEffect(() => {
    if (!loading && !loadError) setCache(CACHE_KEY, { items: rows });
  }, [rows, loading, loadError]);

  const importFromTemplates = async (templates: SystemTemplate[]) => {
    // Кожен POST незалежний (унікальні коди в шаблонах) — паралельно; дублі падають 409, решта
    // лишається.
    const results = await Promise.allSettled(
      templates.map(tpl =>
        apiFetch<CurrencyRow>('/currencies', { method: 'POST', body: JSON.stringify(tpl.data) }),
      ),
    );
    dir.appendRows(results.flatMap(r => (r.status === 'fulfilled' ? [r.value] : [])));
  };

  const renderCell = (c: CurrencyRow, key: string) => {
    switch (key) {
      case 'name':
        return (
          <TableCell key={key} className="text-[13px] font-medium text-foreground">
            <span>{c.name}</span>
            {c.isSystem && (
              <Badge variant="secondary" className="ml-2 text-[10px] uppercase tracking-wide">
                {t('currencies.system')}
              </Badge>
            )}
            {c.fullName && (
              <span className="block text-xs font-normal text-muted-foreground">{c.fullName}</span>
            )}
          </TableCell>
        );
      case 'code':
        return (
          <TableCell key={key} className="text-[13px] font-mono">
            {c.code}
          </TableCell>
        );
      case 'symbol':
        return (
          <TableCell key={key} className="text-[13px] text-muted-foreground">
            {c.symbol ?? '—'}
          </TableCell>
        );
      case 'nbu':
        return (
          <TableCell key={key} className="text-[13px] text-muted-foreground">
            {yesNo(c.nbuFetchEnabled)}
          </TableCell>
        );
      case 'markup':
        return (
          <TableCell
            key={key}
            className="text-right tabular-nums text-[13px] text-muted-foreground"
          >
            {markupText(c)}
          </TableCell>
        );
      default:
        return null;
    }
  };

  return (
    <>
      <NdiDirectoryList<CurrencyRow>
        pageKey="ndi-currencies"
        columns={COLUMNS}
        rightAligned={RIGHT_ALIGNED}
        rows={rows}
        loading={loading}
        loadError={loadError}
        onRetry={dir.reload}
        actionError={dir.actionError}
        onDismissError={() => dir.setActionError('')}
        searchText={searchText}
        renderCell={renderCell}
        schema={CURRENCY_PANEL_SCHEMA}
        panelOverrides={c => ({
          isSystem: () => (c.isSystem ? t('currencies.system') : t('currencies.custom')),
          nbuFetchEnabled: yesNo,
          nbuMarkupPercent: () => <span className="tabular-nums">{markupText(c)}</span>,
        })}
        panelTitle={c => c.name}
        panelSubtitle={c => c.code}
        panelNote={c =>
          c.isSystem && (
            <p className="text-xs text-muted-foreground">{t('currencies.systemHint')}</p>
          )
        }
        onDelete={del.remove}
        canDelete={c => !c.isSystem}
        toolbar={
          <Button variant="outline" onClick={() => setTemplatePicker(true)}>
            {t('common.fromTemplate')}
          </Button>
        }
        addLabel={t('currencies.addButton')}
        emptyIcon={Coins}
        emptyTitle={t('currencies.empty')}
        renderCard={({ editOpen, editItem, creating, close }) => (
          <CurrencyModal
            open={creating || editOpen}
            item={creating ? null : editItem}
            onClose={close}
            onSaved={(row, created) => (created ? dir.appendRows([row]) : dir.mergeRow(row))}
          />
        )}
      />
      <TemplatePickerModal
        open={templatePicker}
        onClose={() => setTemplatePicker(false)}
        entityType="currency"
        title={t('currencies.templateTitle')}
        existingKeys={rows.map(c => c.code)}
        onImport={importFromTemplates}
      />
      <ConfirmDialog {...del.dialogProps} />
    </>
  );
}
