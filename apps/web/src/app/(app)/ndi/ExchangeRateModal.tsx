'use client';

import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { apiFetch } from '@/lib/api-client';
import { Input } from '@/components/ui/input';
import { SearchCombobox } from '@/components/ui/search-combobox';
import { kyivToday } from '@/lib/format';
import { toast } from '@/lib/toast';
import { useUiFeatures } from '@/hooks/useUiFeatures';
import type { ExchangeRateRow } from '@/lib/panel-schemas/exchange-rate';
import type { Currency } from './types';
import { DirectoryCardModal, useCardSave } from './DirectoryCardModal';

interface RateErrors {
  currencyId?: string;
  date?: string;
  rate?: string;
  coefficient?: string;
}

const formOf = (r: ExchangeRateRow | null) =>
  r
    ? {
        currencyId: r.currencyId,
        currencyDisplay: `${r.currencyCode} — ${r.currencyName}`,
        date: r.date,
        rate: String(r.rate),
        coefficient: String(r.coefficient),
      }
    : { currencyId: '', currencyDisplay: '', date: kyivToday(), rate: '', coefficient: '1' };

/** Картка курсу валюти: створення (з вибором валюти) і правка дати, курсу й кількості одиниць. */
export function ExchangeRateModal({
  open,
  item,
  onClose,
  onSaved,
}: {
  open: boolean;
  /** Відкритий курс; `null` — новий. */
  item: ExchangeRateRow | null;
  onClose: () => void;
  onSaved: (row: ExchangeRateRow, created: boolean) => void;
}) {
  const { t } = useTranslation('ndi');
  const { toastEnabled } = useUiFeatures();
  const [form, setForm] = useState(() => formOf(null));
  const [fieldErrors, setFieldErrors] = useState<RateErrors>({});
  const { saving, error, setError, run } = useCardSave();

  const rateId = item?.id ?? null;
  useEffect(() => {
    if (!open) return;
    setForm(formOf(item));
    setFieldErrors({});
    setError('');
    // eslint-disable-next-line react-hooks/exhaustive-deps -- лише відкриття / інший курс
  }, [open, rateId]);

  const save = () => {
    const rateNum = Number(form.rate);
    const coefNum = Number(form.coefficient);
    const errs: RateErrors = {
      ...(!item && !form.currencyId ? { currencyId: t('exchangeRates.currencyRequired') } : {}),
      ...(form.date ? {} : { date: t('exchangeRates.dateRequired') }),
      ...(form.rate && Number.isFinite(rateNum) && rateNum > 0
        ? {}
        : { rate: t('exchangeRates.ratePositive') }),
      ...(Number.isFinite(coefNum) && coefNum > 0
        ? {}
        : { coefficient: t('exchangeRates.coefficientPositive') }),
    };
    setFieldErrors(errs);
    if (Object.keys(errs).length > 0) return;
    void run(async () => {
      const values = { date: form.date, rate: rateNum, coefficient: coefNum };
      const saved = await apiFetch<ExchangeRateRow>(
        item ? `/exchange-rates/${item.id}` : '/exchange-rates',
        {
          method: item ? 'PATCH' : 'POST',
          body: JSON.stringify(item ? values : { currencyId: form.currencyId, ...values }),
        },
      );
      onSaved(saved, !item);
      onClose();
      if (toastEnabled) toast.success(t('common.saved'));
    });
  };

  const setField = (key: keyof RateErrors & keyof typeof form) => (value: string) => {
    setForm(f => ({ ...f, [key]: value }));
    setFieldErrors(p => ({ ...p, [key]: undefined }));
  };

  return (
    <DirectoryCardModal
      open={open}
      onClose={onClose}
      title={item ? t('exchangeRates.editTitle') : t('exchangeRates.createTitle')}
      onSave={save}
      saving={saving}
      error={error}
    >
      {!item && (
        <div>
          <label className="block text-[13px] font-medium text-foreground mb-1">
            {t('exchangeRates.fieldCurrency')}
          </label>
          <SearchCombobox<Currency>
            value={form.currencyId}
            displayValue={form.currencyDisplay}
            onSelect={c => {
              setForm(f => ({
                ...f,
                currencyId: c.id,
                currencyDisplay: `${c.code} — ${c.name}`,
              }));
              setFieldErrors(p => ({ ...p, currencyId: undefined }));
            }}
            onClear={() => setForm(f => ({ ...f, currencyId: '', currencyDisplay: '' }))}
            fetchItems={async q => {
              const r = await apiFetch<{ items: Currency[] }>(
                `/currencies?q=${encodeURIComponent(q)}&limit=10`,
              );
              return r.items.map(c => ({
                ...c,
                primary: `${c.code} — ${c.name}`,
                secondary: c.symbol ?? undefined,
              }));
            }}
            placeholder={t('exchangeRates.currencyPlaceholder')}
          />
          {fieldErrors.currencyId && (
            <p className="text-xs text-destructive-text mt-1">{fieldErrors.currencyId}</p>
          )}
        </div>
      )}
      <Input
        label={t('exchangeRates.fieldDate')}
        required
        type="date"
        value={form.date}
        errorMessage={fieldErrors.date}
        onChange={e => setField('date')(e.target.value)}
        className="h-8 text-[13px]"
      />
      <Input
        label={t('exchangeRates.fieldRate')}
        required
        type="number"
        step="0.000001"
        value={form.rate}
        errorMessage={fieldErrors.rate}
        onChange={e => setField('rate')(e.target.value)}
        className="h-8 text-[13px]"
      />
      <Input
        label={t('exchangeRates.fieldCoefficient')}
        type="number"
        step="1"
        value={form.coefficient}
        errorMessage={fieldErrors.coefficient}
        onChange={e => setField('coefficient')(e.target.value)}
        hint={t('exchangeRates.coefficientHint')}
        className="h-8 text-[13px]"
      />
    </DirectoryCardModal>
  );
}
