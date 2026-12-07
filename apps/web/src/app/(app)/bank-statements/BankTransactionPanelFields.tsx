'use client';

import type { TFunction } from 'i18next';
import { BANK_TX_OUT_MATCH_TYPE_VALUES } from '@sto/shared';
import { fmtMoney, fmtDate, fmtBankCurrencySuffix } from '@/lib/format';
import { cn } from '@/lib/utils';
import { Badge, type BadgeVariant } from '@/components/ui/badge';
import { PanelField } from '@/components/ui/detail-panel';
import { LinkedDocRef } from '@/components/ui/LinkedDocRef';
import { bankTxStatusLabel, bankTxMatchTypeLabel, bankTxSourceLabel } from '@/i18n/enumLabel';
import { buildPanelFields, type PanelFieldConfig } from '@/lib/panel-schema';
import {
  BANK_TRANSACTION_PANEL_SCHEMA,
  type BankTransactionRow,
} from '@/lib/panel-schemas/bank-transaction';

export const BANK_TX_STATUS_BADGE: Record<string, BadgeVariant> = {
  UNMATCHED: 'warning',
  MATCHED: 'success',
  IGNORED: 'secondary',
};

/** Скорочений IBAN для колонки «Рахунок» коли немає назви рахунку (останні 4 символи). */
export function shortIban(iban: string): string {
  return iban.length > 8 ? `…${iban.slice(-4)}` : iban;
}

/**
 * Зняти рознесення можна з рядка, рознесеного через `reconcile` (BR-BANK-039): вид — із
 * «вихідних» і немає `paymentId`, — і з рядка, що підтвердив наявні оплати (`PAYMENT_LINK`,
 * BR-BANK-050: оплати лишаються, лише відв'язуються). Вхідний, рознесений через `match` на нову
 * оплату клієнта, знімає лише сторно оплати (BR-BANK-040, `canReversePayment`).
 */
export function canUnreconcile(tx: BankTransactionRow): boolean {
  return (
    tx.status === 'MATCHED' &&
    !tx.paymentId &&
    !!tx.matchedType &&
    (tx.matchedType === 'PAYMENT_LINK' ||
      (BANK_TX_OUT_MATCH_TYPE_VALUES as readonly string[]).includes(tx.matchedType))
  );
}

/** BR-PAY-024 / BR-BANK-040: вхідний рядок, рознесений на оплату клієнта, — «Сторнувати оплату». */
export function canReversePayment(tx: BankTransactionRow): boolean {
  return tx.direction === 'IN' && tx.status === 'MATCHED' && !!tx.paymentId;
}

/** Сума з валютою рахунку (без знака). */
export function amountWithCurrency(tx: BankTransactionRow): string {
  return `${fmtMoney(tx.amount)} ${fmtBankCurrencySuffix(tx.bankAccountCurrencyCode)}`.trim();
}

/** Сума зі знаком і валютою рахунку: «+» надходження, «−» списання (у базі сума завжди > 0). */
export function signedAmount(tx: BankTransactionRow): string {
  const sign = tx.direction === 'OUT' ? '−' : '+';
  return `${sign}${fmtMoney(tx.amount)} ${fmtBankCurrencySuffix(tx.bankAccountCurrencyCode)}`;
}

type BankT = TFunction<'bankStatements'>;

/** BR-BANK-050: скільки оплат підтвердив рядок і комісія еквайра (у валюті рахунку). */
function settledPaymentsText(tx: BankTransactionRow, t: BankT): string {
  return tx.feeAmount
    ? t('page.row.settledPaymentsFee', {
        count: tx.settledPaymentsCount,
        fee: `${fmtMoney(tx.feeAmount)} ${fmtBankCurrencySuffix(tx.bankAccountCurrencyCode)}`,
      })
    : t('page.row.settledPayments', { count: tx.settledPaymentsCount });
}

/** Деталь рознесення: з чим саме пов'язано рядок (поля приходять лише для свого виду). */
export function matchedDetail(tx: BankTransactionRow, t: BankT): string {
  return [
    tx.counterpartyName,
    tx.matchedType === 'PAYMENT_LINK' ? settledPaymentsText(tx, t) : null,
    tx.supplierPaymentNumber
      ? t('page.row.supplierPayment', { number: tx.supplierPaymentNumber })
      : null,
    tx.expenseCategoryName,
    tx.payrollPeriodStart && tx.payrollPeriodEnd
      ? `${fmtDate(tx.payrollPeriodStart)} – ${fmtDate(tx.payrollPeriodEnd)}`
      : null,
    tx.employeeName,
    tx.transferBankAccountName,
  ]
    .filter(Boolean)
    .join(' · ');
}

/**
 * Поля бокової панелі рядка виписки — зі схеми `BANK_TRANSACTION_PANEL_SCHEMA` (порядок і
 * видимість — з налаштувань панелі); перевизначення дають ті самі підписи, що й колонки таблиці.
 */
export function BankTransactionPanelFields({
  tx,
  config,
  t,
}: {
  tx: BankTransactionRow;
  config: PanelFieldConfig;
  t: BankT;
}) {
  const matched = tx.status === 'MATCHED';
  const fields = buildPanelFields(tx, BANK_TRANSACTION_PANEL_SCHEMA, config, {
    status: () => (
      <Badge variant={BANK_TX_STATUS_BADGE[tx.status] ?? 'secondary'}>
        {bankTxStatusLabel(tx.status)}
      </Badge>
    ),
    amount: () => (
      <span
        className={cn(
          'tabular-nums font-semibold',
          tx.direction === 'OUT' ? 'text-destructive' : 'text-success',
        )}
      >
        {signedAmount(tx)}
      </span>
    ),
    // У базовій валюті — лише для валютного рахунку (гривневий рядок дублював би суму).
    amountBase: () =>
      tx.amountBase != null &&
      fmtBankCurrencySuffix(tx.bankAccountCurrencyCode) !== fmtBankCurrencySuffix(null) ? (
        <span className="tabular-nums">
          {`${fmtMoney(tx.amountBase)} ${fmtBankCurrencySuffix(null)}`}
        </span>
      ) : undefined,
    bankAccountName: () => tx.bankAccountName ?? tx.bankAccountIban ?? undefined,
    source: () => bankTxSourceLabel(tx.source),
    // BR-BANK-051: є наявна оплата на ту саму суму — не створювати другу.
    hasPaymentCandidate: () =>
      tx.status === 'UNMATCHED' && tx.hasPaymentCandidate ? (
        <span className="text-warning" title={t('page.row.paymentHintTitle')}>
          {t('page.row.paymentHint')}
        </span>
      ) : undefined,
    matchedType: () =>
      matched && tx.matchedType ? (
        <>
          <div>{bankTxMatchTypeLabel(tx.matchedType)}</div>
          {tx.matchedType === 'PAYMENT_LINK' && (
            <div className="text-[12px] text-muted-foreground tabular-nums">
              {settledPaymentsText(tx, t)}
            </div>
          )}
        </>
      ) : undefined,
    counterpartyName: () =>
      matched && tx.counterpartyName ? (
        tx.counterpartyId ? (
          <LinkedDocRef kind="counterparty" id={tx.counterpartyId} label={tx.counterpartyName} />
        ) : (
          tx.counterpartyName
        )
      ) : undefined,
    paymentId: () =>
      matched && tx.paymentId ? (
        <LinkedDocRef kind="payment" id={tx.paymentId} label={t('page.panel.openPayment')} />
      ) : undefined,
    supplierPaymentNumber: () =>
      tx.supplierPaymentNumber
        ? t('page.row.supplierPayment', { number: tx.supplierPaymentNumber })
        : undefined,
    payrollPeriodStart: () =>
      tx.payrollPeriodStart && tx.payrollPeriodEnd
        ? `${fmtDate(tx.payrollPeriodStart)} – ${fmtDate(tx.payrollPeriodEnd)}`
        : undefined,
    ignoreReason: () => (tx.status === 'IGNORED' ? (tx.ignoreReason ?? undefined) : undefined),
    unmatchReason: () =>
      tx.status === 'UNMATCHED' && tx.unmatchReason ? (
        <>
          <div>{tx.unmatchReason}</div>
          {tx.unmatchedAt && (
            <div className="text-[12px] text-muted-foreground">
              {t('page.row.unmatchCancelledAt', { date: fmtDate(tx.unmatchedAt) })}
            </div>
          )}
        </>
      ) : undefined,
  });
  return (
    <>
      {fields.map(f => (
        <PanelField
          key={f.key}
          fieldKey={f.key}
          label={f.label}
          value={f.value}
          hidden={f.hidden}
        />
      ))}
    </>
  );
}
