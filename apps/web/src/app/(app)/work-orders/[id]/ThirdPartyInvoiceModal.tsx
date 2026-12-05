'use client';

// Вікно «Рахунок іншому платнику» картки наряду (BR-INV-029, модель «два рахунки»): платник (не
// замовник наряду; лише клієнт, BR-CP-001) і сума. Порожня сума — несплачена частка замовника
// (так само рахує сервер). Межі суми (BR-INV-030) перевіряє сервер — його відмова у вікні.

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { normalizeDecimalInput } from '@sto/shared';
import { apiFetch } from '@/lib/api-client';
import { displayCounterpartyName } from '@/lib/utils';
import { fmtMoney } from '@/lib/format';
import { useUiFeatures } from '@/hooks/useUiFeatures';
import { useDirtyForm } from '@/hooks/useDirtyForm';
import { Modal } from '@/components/ui/modal';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { EntityPickerField } from '@/components/ui/entity-picker-field';
import { DirtyConfirmDialog } from '@/components/ui/dirty-confirm-dialog';

interface CounterpartyRow {
  id: string;
  firstName?: string | null;
  lastName?: string | null;
  companyName?: string | null;
  phone?: string | null;
}

interface PayerItem {
  id: string;
  primary: string;
  secondary?: string;
}

/** Відповідь `POST /invoices/from-work-order/:id` — лише поля, які читає вікно. */
export interface CreatedThirdPartyInvoice {
  id: string;
  number: string;
}

export interface ThirdPartyInvoiceModalProps {
  open: boolean;
  workOrderId: string;
  /** Замовник наряду — у переліку платників його немає (рахунок замовнику — окрема кнопка). */
  customerId: string;
  /** Несплачена частка замовника — сума за замовчуванням і верхня межа. */
  maxAmount: number;
  /** Символ валюти наряду (рахунок іншому платнику — лише базова валюта). */
  currencySymbol: string;
  onClose: () => void;
  onCreated: (invoice: CreatedThirdPartyInvoice) => void;
}

export function ThirdPartyInvoiceModal({
  open,
  workOrderId,
  customerId,
  maxAmount,
  currencySymbol,
  onClose,
  onCreated,
}: ThirdPartyInvoiceModalProps) {
  const { t } = useTranslation('workOrders');
  const features = useUiFeatures();
  const dirty = useDirtyForm({ enabled: features.unsavedGuardEnabled });
  const [payer, setPayer] = useState<PayerItem | null>(null);
  const [amount, setAmount] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  // Другий клік / Enter під час запиту не створює другий рахунок (Bug #1033).
  const savingRef = useRef(false);

  // Кожне відкриття — чиста форма.
  useEffect(() => {
    if (!open) return;
    setPayer(null);
    setAmount('');
    setError('');
    dirty.resetDirty();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // BR-CP-001: рахунок виставляється клієнту — постачальника перелік не пропонує; замовника теж.
  const searchPayers = useCallback(
    async (q: string): Promise<PayerItem[]> => {
      const query = q.trim() ? `q=${encodeURIComponent(q.trim())}&` : '';
      const data = await apiFetch<{ items: CounterpartyRow[] }>(
        `/counterparties?${query}types=CLIENT&types=BOTH&limit=30`,
      );
      return data.items
        .filter(c => c.id !== customerId)
        .map(c => ({
          id: c.id,
          primary: displayCounterpartyName(c),
          secondary: c.phone ?? undefined,
        }));
    },
    [customerId],
  );

  const fmt = (v: number) => `${fmtMoney(v)} ${currencySymbol}`;

  const submit = async () => {
    if (savingRef.current) return;
    if (!payer) {
      setError(t('invoice.thirdParty.payerRequired'));
      return;
    }
    const raw = normalizeDecimalInput(amount);
    const value = raw ? Number(raw) : maxAmount;
    if (!(value > 0) || value > maxAmount + 1e-9) {
      setError(t('invoice.thirdParty.amountOutOfRange', { max: fmt(maxAmount) }));
      return;
    }
    savingRef.current = true;
    setSaving(true);
    setError('');
    try {
      const inv = await apiFetch<CreatedThirdPartyInvoice>(
        `/invoices/from-work-order/${workOrderId}`,
        { method: 'POST', body: JSON.stringify({ payerCounterpartyId: payer.id, amount: value }) },
      );
      dirty.resetDirty();
      onCreated(inv);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : t('invoice.createError'));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  // Закриття з уведеним питає підтвердження; під час запиту вікно не закривається (результат
  // створення не загубиться).
  const close = async () => {
    if (savingRef.current || dirty.dialogProps.open) return;
    if (payer || amount.trim()) dirty.markDirty();
    else dirty.resetDirty();
    if (!(await dirty.confirmClose())) return;
    onClose();
  };

  return (
    <>
      <Modal
        open={open}
        onClose={() => void close()}
        onSubmit={() => void submit()}
        title={t('invoice.thirdParty.title')}
        footer={
          <Button
            onClick={() => void submit()}
            loading={saving}
            disabled={saving || maxAmount <= 0}
            className="w-full"
          >
            {t('invoice.thirdParty.submit')}
          </Button>
        }
      >
        <div className="space-y-4">
          {error && (
            <div
              role="alert"
              className="text-sm text-destructive-text bg-destructive-subtle border border-destructive-border rounded-lg p-3"
            >
              {error}
            </div>
          )}
          <p className="text-sm text-muted-foreground">
            {t('invoice.thirdParty.hint', { max: fmt(maxAmount) })}
          </p>
          <EntityPickerField<PayerItem>
            label={t('invoice.thirdParty.payer')}
            required
            display={payer?.primary ?? ''}
            placeholder={t('invoice.thirdParty.payerPlaceholder')}
            ariaLabel={t('invoice.thirdParty.payer')}
            className="h-8 text-[13px]"
            hidePick
            hideDetail
            onSearch={searchPayers}
            onSearchSelect={item => {
              setPayer(item);
              setError('');
            }}
            onClear={() => setPayer(null)}
          />
          <Input
            label={t('invoice.thirdParty.amount')}
            inputMode="decimal"
            value={amount}
            placeholder={fmtMoney(maxAmount)}
            onChange={e => setAmount(e.target.value)}
            className="h-8 text-[13px]"
          />
        </div>
      </Modal>
      <DirtyConfirmDialog {...dirty.dialogProps} />
    </>
  );
}
