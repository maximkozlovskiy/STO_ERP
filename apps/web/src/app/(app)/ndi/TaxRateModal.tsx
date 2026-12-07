'use client';

import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { apiFetch } from '@/lib/api-client';
import { Input } from '@/components/ui/input';
import type { TaxRateRow } from '@/lib/panel-schemas/tax-rate';
import { DirectoryCardModal, useCardSave } from './DirectoryCardModal';

const EMPTY_FORM = { name: '', rate: '' };

/**
 * Картка ставки ПДВ: створення й правка (до TECH-DEBT №25 — форма під списком і правка просто в
 * рядку). Число ставки, вже застосованої в документах, не змінюється (BR-INV-027): поле вимкнене з
 * поясненням, а PATCH несе лише назву.
 */
export function TaxRateModal({
  open,
  item,
  onClose,
  onSaved,
}: {
  open: boolean;
  /** Відкрита ставка; `null` — нова. */
  item: TaxRateRow | null;
  onClose: () => void;
  onSaved: (row: TaxRateRow, created: boolean) => void;
}) {
  const { t } = useTranslation('ndi');
  const [form, setForm] = useState(EMPTY_FORM);
  const { saving, error, setError, run } = useCardSave();
  const rateLocked = !!item?.inUse;

  const itemId = item?.id ?? null;
  useEffect(() => {
    if (!open) return;
    setForm(item ? { name: item.name, rate: String(item.rate) } : EMPTY_FORM);
    setError('');
    // eslint-disable-next-line react-hooks/exhaustive-deps -- лише відкриття / інша ставка
  }, [open, itemId]);

  const save = () => {
    const rate = Number(form.rate);
    const name = form.name.trim();
    if (!name || !form.rate || !Number.isFinite(rate) || rate < 0 || rate > 100) {
      setError(t('taxRates.invalidData'));
      return;
    }
    void run(async () => {
      const saved = await apiFetch<TaxRateRow>(
        item ? `/settings/tax-rates/${item.id}` : '/settings/tax-rates',
        {
          method: item ? 'PATCH' : 'POST',
          // BR-INV-027: число застосованої ставки не змінюється — шлемо лише назву.
          body: JSON.stringify(rateLocked ? { name } : { name, rate }),
        },
      );
      onSaved(saved, !item);
      onClose();
    });
  };

  return (
    <DirectoryCardModal
      open={open}
      onClose={onClose}
      title={item ? t('taxRates.editTitle') : t('taxRates.newRateTitle')}
      onSave={save}
      saving={saving}
      error={error}
      saveDisabled={!form.name.trim() || !form.rate}
    >
      <Input
        label={t('taxRates.fieldName')}
        required
        value={form.name}
        onChange={e => setForm(f => ({ ...f, name: e.target.value }))}
        placeholder={t('taxRates.namePlaceholder')}
        autoFocus
        className="h-8 text-[13px]"
      />
      <Input
        label={t('taxRates.fieldRate')}
        required
        type="number"
        min="0"
        max="100"
        step="any"
        value={form.rate}
        onChange={e => setForm(f => ({ ...f, rate: e.target.value }))}
        disabled={rateLocked}
        {...(rateLocked ? { hint: t('taxRates.rateInUseHint') } : {})}
        className="h-8 text-[13px]"
      />
    </DirectoryCardModal>
  );
}
