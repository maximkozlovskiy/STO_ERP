'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { isBankTxInAllocationType } from '@sto/shared';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { fmtMoney, fmtDate, fmtBankCurrencySuffix } from '@/lib/format';
import { Modal } from '@/components/ui/modal';
import { Button } from '@/components/ui/button';
import {
  IncomingAllocationFields,
  emptyIncomingAllocation,
  type IncomingAllocationValue,
} from '@/components/ui/IncomingAllocationFields';
import {
  PaymentLinkFields,
  emptyPaymentLink,
  paymentLinkTotals,
  type PaymentLinkValue,
} from '@/components/ui/PaymentLinkFields';
import {
  useMatchBankTransaction,
  useReconcileBankTransaction,
  type BankTransaction,
  type BankTxMatchType,
} from '@/hooks/api/useBankStatements';

interface Props {
  open: boolean;
  onClose: () => void;
  transaction: BankTransaction | null;
  /** Підказка авто-матчу — контрагент + тип для prefill (з рядка прев'ю). */
  suggestedCounterpartyId?: string | null;
  suggestedCounterpartyName?: string | null;
  suggestedMatchType?: BankTxMatchType | null;
  onMatched?: () => void;
}

/** Що підтверджує вхідний рядок: нову оплату клієнта чи наявні (BR-BANK-050). */
type MatchMode = 'new' | 'existing';
const MATCH_MODES: readonly MatchMode[] = ['new', 'existing'];

export function MatchBankTransactionModal({
  open,
  onClose,
  transaction,
  suggestedCounterpartyId,
  suggestedCounterpartyName,
  suggestedMatchType,
  onMatched,
}: Props) {
  const { t } = useTranslation('bankStatements');
  const matchMut = useMatchBankTransaction();
  // «Повернення від постачальника» — не оплата клієнта: проводка через `reconcile` (BR-BANK-046).
  const reconcileMut = useReconcileBankTransaction();
  const pending = matchMut.isPending || reconcileMut.isPending;

  const [value, setValue] = useState<IncomingAllocationValue>(emptyIncomingAllocation);
  const [error, setError] = useState('');
  const [mode, setMode] = useState<MatchMode>('new');
  const [link, setLink] = useState<PaymentLinkValue>(emptyPaymentLink);
  // Помилки «Наявних оплат» — після першої спроби відправити, не до неї.
  const [linkTried, setLinkTried] = useState(false);

  // Prefill з підказки авто-матчу — раз на кожне відкриття. Є оплата на ту саму суму
  // (BR-BANK-051) — одразу «Наявні оплати»: друга оплата на ті самі гроші — подвійний облік.
  useEffect(() => {
    if (!open) return;
    setError('');
    setMode(transaction?.hasPaymentCandidate ? 'existing' : 'new');
    setLink(emptyPaymentLink());
    setLinkTried(false);
    setValue(
      emptyIncomingAllocation(
        suggestedMatchType && isBankTxInAllocationType(suggestedMatchType)
          ? suggestedMatchType
          : 'PREPAYMENT',
        suggestedCounterpartyId ?? '',
        suggestedCounterpartyName ?? '',
      ),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, transaction?.id]);

  const { counterpartyId, type, invoiceId } = value;
  const totals = paymentLinkTotals(link.selected, transaction?.amount ?? 0);
  const linkSelectionError =
    linkTried && link.selected.length === 0 ? t('match.link.pickPayments') : undefined;
  const linkCategoryError =
    linkTried && totals.fee > 0 && !link.expenseCategoryId
      ? t('match.link.feeCategoryRequired', {
          fee: `${fmtMoney(totals.fee)} ${fmtBankCurrencySuffix(transaction?.bankAccountCurrencyCode)}`,
        })
      : undefined;

  const submitLink = useCallback(async () => {
    if (!transaction) return;
    setLinkTried(true);
    // Сума вибраних менша за рядок — помилку вже видно під підсумком; запит не шлемо.
    if (link.selected.length === 0 || totals.short) return;
    if (totals.fee > 0 && !link.expenseCategoryId) return;
    setError('');
    try {
      await matchMut.mutateAsync({
        id: transaction.id,
        data: {
          type: 'PAYMENT_LINK',
          paymentIds: link.selected.map(p => p.id),
          ...(totals.fee > 0 ? { expenseCategoryId: link.expenseCategoryId } : {}),
        },
      });
      toast.success(t('match.link.success'));
      onMatched?.();
      onClose();
    } catch (e) {
      const msg = e instanceof Error ? e.message : t('match.error');
      setError(msg);
      toast.error(msg);
    }
  }, [transaction, link, totals.short, totals.fee, matchMut, t, onMatched, onClose]);

  const handleSubmit = useCallback(async () => {
    if (!transaction) return;
    if (mode === 'existing') {
      await submitLink();
      return;
    }
    if (!counterpartyId) {
      setError(t('match.pickCounterparty'));
      return;
    }
    if (type === 'INVOICE' && !invoiceId) {
      setError(t('match.invoiceRequired'));
      return;
    }
    setError('');
    try {
      if (type === 'SUPPLIER_REFUND_IN') {
        await reconcileMut.mutateAsync({ id: transaction.id, data: { type, counterpartyId } });
      } else {
        await matchMut.mutateAsync({
          id: transaction.id,
          data: {
            counterpartyId,
            type,
            invoiceId: type === 'INVOICE' ? invoiceId : undefined,
          },
        });
      }
      toast.success(t('match.success'));
      onMatched?.();
      onClose();
    } catch (e) {
      const msg = e instanceof Error ? e.message : t('match.error');
      setError(msg);
      toast.error(msg);
    }
  }, [
    transaction,
    mode,
    submitLink,
    counterpartyId,
    type,
    invoiceId,
    matchMut,
    reconcileMut,
    t,
    onMatched,
    onClose,
  ]);

  // Стабільний onClose: картка не перестворює обробник на кожен рендер.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const close = useCallback(() => onCloseRef.current(), []);

  return (
    <Modal
      open={open}
      onClose={close}
      onSubmit={() => void handleSubmit()}
      title={t('match.title')}
      size="md"
      footer={
        <div className="flex gap-2 items-center justify-end w-full">
          <Button variant="outline" size="sm" onClick={onClose} disabled={pending}>
            {t('match.cancel')}
          </Button>
          <Button
            onClick={() => void handleSubmit()}
            loading={pending}
            disabled={pending || (mode === 'new' ? !counterpartyId : totals.short)}
            size="sm"
          >
            {t('match.submit')}
          </Button>
        </div>
      }
    >
      <div className="space-y-4">
        {transaction && (
          <div className="rounded-lg border border-border bg-secondary/40 px-3 py-2 text-[13px]">
            <div className="flex items-center justify-between gap-3">
              <span className="text-muted-foreground">
                {fmtDate(transaction.operationDate)}
                {transaction.payerName ? ` · ${transaction.payerName}` : ''}
              </span>
              <span className="font-semibold tabular-nums">
                {fmtMoney(transaction.amount)}{' '}
                {fmtBankCurrencySuffix(transaction.bankAccountCurrencyCode)}
              </span>
            </div>
            {transaction.purpose && (
              <div className="mt-1 text-muted-foreground truncate">{transaction.purpose}</div>
            )}
          </div>
        )}

        {error && (
          <div className="text-[13px] text-destructive bg-destructive-subtle border border-destructive/30 rounded-lg px-3 py-2">
            {error}
          </div>
        )}

        <div
          role="group"
          aria-label={t('match.mode.label')}
          className="inline-flex h-8 rounded border border-border overflow-hidden"
        >
          {MATCH_MODES.map(m => (
            <button
              key={m}
              type="button"
              aria-pressed={mode === m}
              onClick={() => {
                setMode(m);
                setError('');
              }}
              className={cn(
                'px-3 text-[13px] transition-colors',
                mode === m
                  ? 'bg-primary text-primary-foreground font-medium'
                  : 'bg-surface text-muted-foreground hover:bg-secondary',
              )}
            >
              {t(`match.mode.${m}`)}
            </button>
          ))}
        </div>

        {mode === 'new' || !transaction ? (
          <IncomingAllocationFields value={value} onChange={setValue} />
        ) : (
          <PaymentLinkFields
            key={transaction.id}
            transactionId={transaction.id}
            operationDate={transaction.operationDate}
            rowAmount={transaction.amount}
            currencyCode={transaction.bankAccountCurrencyCode}
            value={link}
            onChange={setLink}
            enabled={open}
            selectionError={linkSelectionError}
            categoryError={linkCategoryError}
          />
        )}
      </div>
    </Modal>
  );
}
