'use client';

import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { apiFetch } from '@/lib/api-client';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { toast } from '@/lib/toast';
import { useUiFeatures } from '@/hooks/useUiFeatures';
import type { BankAccountRow } from '@/lib/panel-schemas/bank-account';
import { DirectoryCardModal, useCardSave } from '../ndi/DirectoryCardModal';
import type { BranchInfo, Currency } from '../ndi/types';

const EMPTY_FORM = {
  name: '',
  ibanUA: '',
  currencyId: '',
  branchId: '',
  bankName: '',
  mfo: '',
  edrpou: '',
  bankAddress: '',
  provider: '',
  autoPullEnabled: false,
};
type BankAccountForm = typeof EMPTY_FORM;
type FormErrors = { name?: string; ibanUA?: string; currencyId?: string };

/** Текстові поля банку (без перевірки) — однакові рядки форми. */
const BANK_TEXT_FIELDS = [
  { key: 'bankName', labelKey: 'bankAccounts.fieldBankName' },
  { key: 'mfo', labelKey: 'bankAccounts.fieldMfo' },
  { key: 'edrpou', labelKey: 'bankAccounts.fieldEdrpou' },
  { key: 'bankAddress', labelKey: 'bankAccounts.fieldBankAddress' },
] as const;

/**
 * Картка банківського рахунку: створення й правка (реквізити, філія, банк для авто-підтягування
 * виписки). Нова картка підставляє єдину валюту й єдину філію, якщо вибору немає.
 */
export function BankAccountModal({
  open,
  item,
  currencies,
  branches,
  providers,
  onClose,
  onSaved,
}: {
  open: boolean;
  /** Відкритий рахунок; `null` — новий. */
  item: BankAccountRow | null;
  currencies: Currency[];
  branches: BranchInfo[];
  providers: { code: string; name: string }[];
  onClose: () => void;
  onSaved: (row: BankAccountRow, created: boolean) => void;
}) {
  const { t } = useTranslation('ndi');
  const { toastEnabled } = useUiFeatures();
  const [form, setForm] = useState<BankAccountForm>(EMPTY_FORM);
  const [errors, setErrors] = useState<FormErrors>({});
  const card = useCardSave();

  const itemId = item?.id ?? null;
  useEffect(() => {
    if (!open) return;
    setErrors({});
    card.setError('');
    setForm(
      item
        ? {
            name: item.name,
            ibanUA: item.ibanUA,
            currencyId: item.currencyId,
            branchId: item.branchId ?? '',
            bankName: item.bankName ?? '',
            mfo: item.mfo ?? '',
            edrpou: item.edrpou ?? '',
            bankAddress: item.bankAddress ?? '',
            provider: item.provider ?? '',
            autoPullEnabled: item.autoPullEnabled ?? false,
          }
        : {
            ...EMPTY_FORM,
            currencyId: currencies.length === 1 ? currencies[0].id : '',
            branchId: branches.length === 1 ? branches[0].id : '',
          },
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps -- лише відкриття / інший рахунок
  }, [open, itemId]);

  const set = <K extends keyof BankAccountForm>(key: K, value: BankAccountForm[K]) => {
    setForm(f => ({ ...f, [key]: value }));
    if (key in errors && errors[key as keyof FormErrors]) {
      setErrors(p => ({ ...p, [key]: undefined }));
    }
  };

  const save = () => {
    const iban = form.ibanUA.trim();
    const errs: FormErrors = {
      ...(form.name.trim() ? {} : { name: t('bankAccounts.nameRequired') }),
      ...(!iban
        ? { ibanUA: t('bankAccounts.ibanRequired') }
        : /^UA\d{27}$/.test(form.ibanUA)
          ? {}
          : { ibanUA: t('bankAccounts.ibanInvalid') }),
      ...(form.currencyId ? {} : { currencyId: t('bankAccounts.currencyRequired') }),
    };
    setErrors(errs);
    if (Object.keys(errs).length > 0) return;
    void card.run(async () => {
      // Порожні необов'язкові поля не шлемо (`undefined` випадає з JSON).
      const optional = (v: string) => v || undefined;
      const body = {
        name: form.name,
        ibanUA: form.ibanUA,
        currencyId: form.currencyId,
        bankName: optional(form.bankName),
        branchId: optional(form.branchId),
        mfo: optional(form.mfo),
        edrpou: optional(form.edrpou),
        bankAddress: optional(form.bankAddress),
        provider: optional(form.provider),
        autoPullEnabled: form.autoPullEnabled,
      };
      const saved = await apiFetch<BankAccountRow>(
        item ? `/bank-accounts/${item.id}` : '/bank-accounts',
        { method: item ? 'PATCH' : 'POST', body: JSON.stringify(body) },
      );
      onSaved(saved, !item);
      onClose();
      if (toastEnabled) toast.success(t('common.saved'));
    });
  };

  return (
    <DirectoryCardModal
      open={open}
      onClose={onClose}
      title={item ? t('bankAccounts.editTitle') : t('bankAccounts.createTitle')}
      onSave={save}
      saving={card.saving}
      error={card.error}
    >
      <Input
        label={t('bankAccounts.fieldName')}
        required
        value={form.name}
        onChange={e => set('name', e.target.value)}
        errorMessage={errors.name}
        className="h-8 text-[13px]"
      />
      <Input
        label={t('bankAccounts.fieldIban')}
        required
        value={form.ibanUA}
        onChange={e => set('ibanUA', e.target.value)}
        placeholder="UA213223130000026007233566001"
        errorMessage={errors.ibanUA}
        className="h-8 text-[13px]"
      />
      <Select
        label={t('bankAccounts.fieldCurrency')}
        required
        value={form.currencyId}
        onChange={e => set('currencyId', e.target.value)}
        errorMessage={errors.currencyId}
        placeholder={t('bankAccounts.currencyPlaceholder')}
        className="h-8 text-[13px] py-0.5 px-2 pr-7"
      >
        {currencies.map(c => (
          <option key={c.id} value={c.id}>
            {c.code} — {c.name}
          </option>
        ))}
      </Select>
      <Select
        label={t('bankAccounts.fieldBranch')}
        value={form.branchId}
        onChange={e => set('branchId', e.target.value)}
        placeholder={t('bankAccounts.branchPlaceholder')}
        className="h-8 text-[13px] py-0.5 px-2 pr-7"
      >
        {branches.map(b => (
          <option key={b.id} value={b.id}>
            {b.name}
          </option>
        ))}
      </Select>
      {BANK_TEXT_FIELDS.map(f => (
        <Input
          key={f.key}
          label={t(f.labelKey)}
          value={form[f.key]}
          onChange={e => set(f.key, e.target.value)}
          className="h-8 text-[13px]"
        />
      ))}
      <Select
        label={t('bankAccounts.fieldProvider')}
        value={form.provider}
        onChange={e => set('provider', e.target.value)}
        placeholder={t('bankAccounts.providerNone')}
        className="h-8 text-[13px] py-0.5 px-2 pr-7"
      >
        {providers.map(p => (
          <option key={p.code} value={p.code}>
            {p.name}
          </option>
        ))}
      </Select>
      <label className="flex items-center gap-2 text-[13px] text-foreground">
        <input
          type="checkbox"
          checked={form.autoPullEnabled}
          onChange={e => set('autoPullEnabled', e.target.checked)}
          className="h-4 w-4 rounded border-border"
        />
        {t('bankAccounts.fieldAutoPull')}
      </label>
    </DirectoryCardModal>
  );
}
