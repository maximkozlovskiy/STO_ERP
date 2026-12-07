'use client';

import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { TrendingUp } from 'lucide-react';
import { apiFetch } from '@/lib/api-client';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { TableCell } from '@/components/ui/table';
import { fmtDate } from '@/lib/format';
import { toast } from '@/lib/toast';
import { useUiFeatures } from '@/hooks/useUiFeatures';
import {
  EXCHANGE_RATE_PANEL_SCHEMA,
  type ExchangeRateRow,
} from '@/lib/panel-schemas/exchange-rate';
import { NdiDirectoryList, useConfirmedDelete, useDirectoryRows } from './NdiDirectoryList';
import { ExchangeRateModal } from './ExchangeRateModal';

interface NbuSettings {
  nbuFetchHour?: number;
}

const COLUMNS = [
  { key: 'currency', labelKey: 'exchangeRates.colCurrency' },
  { key: 'date', labelKey: 'exchangeRates.colDate' },
  { key: 'coefficient', labelKey: 'exchangeRates.colCoefficient' },
  { key: 'rate', labelKey: 'exchangeRates.colRate' },
] as const;
const RIGHT_ALIGNED = ['coefficient', 'rate'] as const;

const searchText = (r: ExchangeRateRow) => [
  r.currencyCode,
  r.currencyName,
  r.date,
  fmtDate(r.date),
];
const rateUrl = (r: ExchangeRateRow) => `/exchange-rates/${r.id}`;
const loadRates = (signal?: AbortSignal) =>
  apiFetch<{ items: ExchangeRateRow[] }>('/exchange-rates', signal ? { signal } : {}).then(
    res => res.items,
  );

/**
 * НДІ → «Курси валют» за стандартом списку з боковою панеллю (TECH-DEBT №25). Над списком —
 * автозавантаження курсів НБУ (година й «Завантажити зараз»: дії довідника, не рядка). Меню «⋯» і
 * панель — «Редагувати» (картка) і «Видалити».
 */
export default function ExchangeRatesTab() {
  const { t } = useTranslation('ndi');
  const features = useUiFeatures();
  const dir = useDirectoryRows<ExchangeRateRow>(loadRates);
  const { setRows, setActionError } = dir;
  const del = useConfirmedDelete(t('exchangeRates.deleteConfirmTitle'), rateUrl, dir);

  const [nbuFetchHour, setNbuFetchHour] = useState<number>(12);
  const [savingNbu, setSavingNbu] = useState(false);
  const [fetchingNbu, setFetchingNbu] = useState(false);
  // Відкладене перечитування після «Завантажити зараз» — скасувати на розмонтуванні.
  const nbuReloadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reloadAbortRef = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      if (nbuReloadTimerRef.current !== null) clearTimeout(nbuReloadTimerRef.current);
      reloadAbortRef.current?.abort();
    },
    [],
  );

  useEffect(() => {
    const controller = new AbortController();
    apiFetch<NbuSettings>('/settings/organisation', { signal: controller.signal })
      .then(s => {
        if (!controller.signal.aborted) setNbuFetchHour(s.nbuFetchHour ?? 12);
      })
      .catch((e: unknown) => {
        if (!controller.signal.aborted)
          setActionError(e instanceof Error && e.message ? e.message : t('common.loadError'));
      });
    return () => controller.abort();
  }, [setActionError, t]);

  const failed = (e: unknown, fallbackKey: string) => {
    const msg = e instanceof Error && e.message ? e.message : t(fallbackKey);
    setActionError(msg);
    if (features.toastEnabled) toast.error(msg);
  };

  const saveNbuFetchHour = async () => {
    setSavingNbu(true);
    try {
      await apiFetch('/settings/organisation', {
        method: 'PATCH',
        body: JSON.stringify({ nbuFetchHour }),
      });
      if (features.toastEnabled) toast.success(t('exchangeRates.hourSaved'));
    } catch (e: unknown) {
      failed(e, 'exchangeRates.saveHourError');
    } finally {
      setSavingNbu(false);
    }
  };

  const triggerNbuFetch = async () => {
    setFetchingNbu(true);
    setActionError('');
    try {
      await apiFetch('/exchange-rates/nbu-fetch', { method: 'POST' });
      if (features.toastEnabled) toast.success(t('exchangeRates.queued'));
      // Курси НБУ вантажить черга — перечитати список за 3 с, щоб показати нові.
      if (nbuReloadTimerRef.current !== null) clearTimeout(nbuReloadTimerRef.current);
      nbuReloadTimerRef.current = setTimeout(() => {
        reloadAbortRef.current?.abort();
        const controller = new AbortController();
        reloadAbortRef.current = controller;
        loadRates(controller.signal)
          .then(items => {
            if (!controller.signal.aborted) setRows(items);
          })
          .catch((err: unknown) => {
            if (!controller.signal.aborted)
              console.error('[ExchangeRatesTab] reload after NBU fetch failed', err);
          });
      }, 3_000);
    } catch (e: unknown) {
      failed(e, 'exchangeRates.triggerError');
    } finally {
      setFetchingNbu(false);
    }
  };

  const renderCell = (r: ExchangeRateRow, key: string) => {
    switch (key) {
      case 'currency':
        return (
          <TableCell key={key} className="text-[13px]">
            <span className="font-medium text-foreground">{r.currencyCode}</span>
            <span className="ml-2 text-muted-foreground">{r.currencyName}</span>
          </TableCell>
        );
      case 'date':
        return (
          <TableCell key={key} className="text-[13px] tabular-nums text-muted-foreground">
            {fmtDate(r.date)}
          </TableCell>
        );
      case 'coefficient':
        return (
          <TableCell key={key} className="text-right tabular-nums text-[13px]">
            {Number(r.coefficient)}
          </TableCell>
        );
      case 'rate':
        return (
          <TableCell key={key} className="text-right tabular-nums text-[13px] font-medium">
            {Number(r.rate)}
          </TableCell>
        );
      default:
        return null;
    }
  };

  const nbuBlock = (
    <div className="bg-surface border border-border rounded-lg px-4 py-3 space-y-3 shrink-0">
      <p className="text-sm font-medium text-foreground">{t('exchangeRates.autoFetchTitle')}</p>
      <div className="flex items-end gap-3 flex-wrap">
        <div>
          <label htmlFor="nbu-fetch-hour" className="text-[13px] text-muted-foreground mb-1 block">
            {t('exchangeRates.fetchHourLabel')}
          </label>
          <input
            id="nbu-fetch-hour"
            type="number"
            min={0}
            max={23}
            step={1}
            value={nbuFetchHour}
            onChange={e =>
              setNbuFetchHour(Math.max(0, Math.min(23, Math.floor(Number(e.target.value)))))
            }
            className="w-20 h-8 px-2 text-[13px] border border-input rounded-lg bg-surface text-foreground focus:outline-none focus:ring-2 focus:ring-primary/20"
          />
          <p className="text-xs text-muted-foreground mt-1">
            {t('exchangeRates.fetchHourDaily', { hour: nbuFetchHour })}
          </p>
        </div>
        <div className="flex gap-2 pb-6">
          <Button size="sm" onClick={() => void saveNbuFetchHour()} loading={savingNbu}>
            {t('exchangeRates.saveHour')}
          </Button>
          <Button
            size="sm"
            variant="outline"
            loading={fetchingNbu}
            onClick={() => void triggerNbuFetch()}
          >
            {t('exchangeRates.fetchNow')}
          </Button>
        </div>
      </div>
    </div>
  );

  return (
    <>
      <NdiDirectoryList<ExchangeRateRow>
        pageKey="ndi-exchange-rates"
        columns={COLUMNS}
        rightAligned={RIGHT_ALIGNED}
        rows={dir.rows}
        loading={dir.loading}
        loadError={dir.loadError}
        onRetry={dir.reload}
        actionError={dir.actionError}
        onDismissError={() => setActionError('')}
        searchText={searchText}
        renderCell={renderCell}
        schema={EXCHANGE_RATE_PANEL_SCHEMA}
        panelOverrides={r => ({
          rate: () => (
            <span className="tabular-nums font-semibold">
              {t('exchangeRates.rateValue', {
                coefficient: Number(r.coefficient),
                code: r.currencyCode,
                rate: Number(r.rate),
              })}
            </span>
          ),
        })}
        panelTitle={r =>
          t('exchangeRates.panelTitle', { code: r.currencyCode, date: fmtDate(r.date) })
        }
        panelSubtitle={r => r.currencyName}
        onDelete={del.remove}
        addLabel={t('exchangeRates.addButton')}
        emptyIcon={TrendingUp}
        emptyTitle={t('exchangeRates.empty')}
        above={nbuBlock}
        renderCard={({ editOpen, editItem, creating, close }) => (
          <ExchangeRateModal
            open={creating || editOpen}
            item={creating ? null : editItem}
            onClose={close}
            onSaved={(row, created) =>
              created ? setRows(prev => [row, ...prev]) : dir.mergeRow(row)
            }
          />
        )}
      />
      <ConfirmDialog {...del.dialogProps} />
    </>
  );
}
