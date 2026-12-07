'use client';

import { useTranslation } from 'react-i18next';
import { Percent } from 'lucide-react';
import { apiFetch } from '@/lib/api-client';
import { Badge } from '@/components/ui/badge';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { TableCell } from '@/components/ui/table';
import { TAX_RATE_PANEL_SCHEMA, type TaxRateRow } from '@/lib/panel-schemas/tax-rate';
import {
  ActiveBadge,
  ActiveSwitchCell,
  NdiDirectoryList,
  useActiveToggle,
  useConfirmedDelete,
  useDirectoryRows,
  useYesNo,
} from './NdiDirectoryList';
import { TaxRateModal } from './TaxRateModal';

const COLUMNS = [
  { key: 'name', labelKey: 'taxRates.colName' },
  { key: 'rate', labelKey: 'taxRates.colRate' },
  { key: 'active', labelKey: 'taxRates.colActive' },
] as const;
const RIGHT_ALIGNED = ['rate'] as const;

const searchText = (r: TaxRateRow) => [r.name, String(r.rate)];
const rateUrl = (r: TaxRateRow) => `/settings/tax-rates/${r.id}`;

/**
 * НДІ → «Ставки ПДВ» за стандартом списку з боковою панеллю (TECH-DEBT №25). Створення й правка —
 * у картці (`TaxRateModal`; до цього — форма під списком і правка в рядку). Меню «⋯» і панель —
 * «Редагувати», «Увімкнути / Вимкнути», «Видалити»; перемикач у колонці «Стан» лишився.
 */
export default function TaxRatesTab() {
  const { t } = useTranslation('ndi');
  const yesNo = useYesNo();
  const dir = useDirectoryRows<TaxRateRow>(signal =>
    apiFetch<TaxRateRow[]>('/settings/tax-rates', { signal }),
  );
  const active = useActiveToggle(rateUrl, dir);
  const del = useConfirmedDelete(t('taxRates.deleteConfirmTitle'), rateUrl, dir);

  const renderCell = (r: TaxRateRow, key: string) => {
    switch (key) {
      case 'name':
        return (
          <TableCell key={key} className="text-[13px] font-medium text-foreground">
            <span>{r.name}</span>
            {r.isDefault && (
              <Badge variant="info" className="ml-2">
                {t('taxRates.defaultBadge')}
              </Badge>
            )}
          </TableCell>
        );
      case 'rate':
        return (
          <TableCell key={key} className="text-right tabular-nums text-[13px]">
            {r.rate}
          </TableCell>
        );
      case 'active':
        return (
          <ActiveSwitchCell
            key={key}
            active={r.isActive}
            busy={active.togglingId === r.id}
            label={t('list.activeAria', { name: r.name })}
            onToggle={() => void active.toggle(r)}
          />
        );
      default:
        return null;
    }
  };

  return (
    <>
      <NdiDirectoryList<TaxRateRow>
        pageKey="ndi-tax-rates"
        columns={COLUMNS}
        rightAligned={RIGHT_ALIGNED}
        rows={dir.rows}
        loading={dir.loading}
        loadError={dir.loadError}
        onRetry={dir.reload}
        actionError={dir.actionError}
        onDismissError={() => dir.setActionError('')}
        searchText={searchText}
        renderCell={renderCell}
        schema={TAX_RATE_PANEL_SCHEMA}
        panelOverrides={r => ({
          rate: () => <span className="tabular-nums">{r.rate}%</span>,
          isActive: () => <ActiveBadge active={r.isActive} />,
          isDefault: yesNo,
          inUse: yesNo,
        })}
        panelTitle={r => r.name}
        panelNote={r =>
          r.inUse && <p className="text-xs text-muted-foreground">{t('taxRates.rateInUseHint')}</p>
        }
        extraActions={r => [active.action(r)]}
        isBusy={active.isBusy}
        onDelete={del.remove}
        addLabel={t('taxRates.addButton')}
        emptyIcon={Percent}
        emptyTitle={t('taxRates.empty')}
        renderCard={({ editOpen, editItem, creating, close }) => (
          <TaxRateModal
            open={creating || editOpen}
            item={creating ? null : editItem}
            onClose={close}
            onSaved={(row, created) => (created ? dir.appendRows([row]) : dir.mergeRow(row))}
          />
        )}
      />
      <ConfirmDialog {...del.dialogProps} />
    </>
  );
}
