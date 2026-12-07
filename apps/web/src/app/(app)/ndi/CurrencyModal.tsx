'use client';

import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { apiFetch } from '@/lib/api-client';
import { Input } from '@/components/ui/input';
import { toast } from '@/lib/toast';
import { useUiFeatures } from '@/hooks/useUiFeatures';
import type { CurrencyRow } from '@/lib/panel-schemas/currency';
import { DirectoryCardModal, useCardSave } from './DirectoryCardModal';

const EMPTY_FORM = {
  name: '',
  code: '',
  symbol: '',
  fullName: '',
  internationalName: '',
  nbuFetchEnabled: false,
  nbuMarkupPercent: '',
};

const formOf = (c: CurrencyRow | null) =>
  c
    ? {
        name: c.name,
        code: c.code,
        symbol: c.symbol ?? '',
        fullName: c.fullName ?? '',
        internationalName: c.internationalName ?? '',
        nbuFetchEnabled: c.nbuFetchEnabled ?? false,
        nbuMarkupPercent: c.nbuMarkupPercent != null ? String(c.nbuMarkupPercent) : '',
      }
    : EMPTY_FORM;

/** Картка валюти: створення й правка (системна валюта — лише символ, назви й НБУ). */
export function CurrencyModal({
  open,
  item,
  onClose,
  onSaved,
}: {
  open: boolean;
  /** Відкрита валюта; `null` — нова. */
  item: CurrencyRow | null;
  onClose: () => void;
  onSaved: (row: CurrencyRow, created: boolean) => void;
}) {
  const { t } = useTranslation('ndi');
  const { toastEnabled } = useUiFeatures();
  const [form, setForm] = useState(EMPTY_FORM);
  const [fieldErrors, setFieldErrors] = useState<{ name?: string; code?: string }>({});
  const { saving, error, setError, run } = useCardSave();

  const currencyId = item?.id ?? null;
  useEffect(() => {
    if (!open) return;
    setForm(formOf(item));
    setFieldErrors({});
    setError('');
    // eslint-disable-next-line react-hooks/exhaustive-deps -- лише відкриття / інша валюта
  }, [open, currencyId]);

  const save = () => {
    const errs = {
      ...(form.name.trim() ? {} : { name: t('currencies.nameRequired') }),
      ...(form.code.trim() ? {} : { code: t('currencies.codeRequired') }),
    };
    setFieldErrors(errs);
    if (errs.name || errs.code) return;
    void run(async () => {
      // Для системної валюти сервер блокує зміну name/code (currencies.service isSystem-guard).
      // Не надсилаємо ці поля при редагуванні системної — інакше PATCH з незміненими name/code
      // все одно спрацьовує guard (перевіряє !== undefined) → 400. Доступні лише NBU-поля.
      const body = {
        ...(item?.isSystem ? {} : { name: form.name.trim(), code: form.code.trim() }),
        symbol: form.symbol.trim() || undefined,
        fullName: form.fullName.trim() || undefined,
        internationalName: form.internationalName.trim() || undefined,
        nbuFetchEnabled: form.nbuFetchEnabled,
        nbuMarkupPercent:
          form.nbuFetchEnabled && form.nbuMarkupPercent !== ''
            ? parseFloat(form.nbuMarkupPercent)
            : null,
      };
      const saved = await apiFetch<CurrencyRow>(item ? `/currencies/${item.id}` : '/currencies', {
        method: item ? 'PATCH' : 'POST',
        body: JSON.stringify(body),
      });
      onSaved(saved, !item);
      onClose();
      if (toastEnabled) toast.success(item ? t('common.saved') : t('currencies.created'));
    });
  };

  return (
    <DirectoryCardModal
      open={open}
      onClose={onClose}
      title={item ? t('currencies.editTitle') : t('currencies.createTitle')}
      onSave={save}
      saving={saving}
      error={error}
    >
      {item?.isSystem && (
        <p className="text-xs text-muted-foreground">{t('currencies.systemHint')}</p>
      )}
      <Input
        label={t('currencies.fieldName')}
        required
        value={form.name}
        errorMessage={fieldErrors.name}
        disabled={item?.isSystem}
        onChange={e => {
          setForm(f => ({ ...f, name: e.target.value }));
          setFieldErrors(p => ({ ...p, name: undefined }));
        }}
        className="h-8 text-[13px]"
      />
      <Input
        label={t('currencies.fieldCode')}
        required
        value={form.code}
        errorMessage={fieldErrors.code}
        disabled={item?.isSystem}
        onChange={e => {
          setForm(f => ({ ...f, code: e.target.value.toUpperCase() }));
          setFieldErrors(p => ({ ...p, code: undefined }));
        }}
        placeholder="UAH"
        className="h-8 text-[13px]"
      />
      <Input
        label={t('currencies.fieldSymbol')}
        value={form.symbol}
        onChange={e => setForm(f => ({ ...f, symbol: e.target.value }))}
        placeholder="₴"
        className="h-8 text-[13px]"
      />
      <Input
        label={t('currencies.fieldFullName')}
        value={form.fullName}
        onChange={e => setForm(f => ({ ...f, fullName: e.target.value }))}
        className="h-8 text-[13px]"
      />
      <Input
        label={t('currencies.fieldInternationalName')}
        value={form.internationalName}
        onChange={e => setForm(f => ({ ...f, internationalName: e.target.value }))}
        placeholder={t('currencies.internationalNamePlaceholder')}
        className="h-8 text-[13px]"
      />
      <label className="flex items-center justify-between gap-3 pt-2 border-t border-border cursor-pointer">
        <span>
          <span className="block text-sm font-medium text-foreground">
            {t('currencies.nbuFetchLabel')}
          </span>
          <span className="block text-xs text-muted-foreground mt-0.5">
            {t('currencies.nbuFetchHint')}
          </span>
        </span>
        <input
          type="checkbox"
          checked={form.nbuFetchEnabled}
          onChange={e => setForm(f => ({ ...f, nbuFetchEnabled: e.target.checked }))}
          className="h-4 w-4 rounded border-border accent-primary cursor-pointer"
        />
      </label>
      <Input
        label={t('currencies.markupLabel')}
        type="number"
        min={0}
        max={100}
        step={0.01}
        value={form.nbuMarkupPercent}
        onChange={e => setForm(f => ({ ...f, nbuMarkupPercent: e.target.value }))}
        placeholder="0.00"
        disabled={!form.nbuFetchEnabled}
        className="h-8 text-[13px]"
      />
    </DirectoryCardModal>
  );
}
