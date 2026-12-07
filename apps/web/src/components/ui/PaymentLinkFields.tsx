'use client';

import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fmtBankCurrencySuffix, fmtDateTime, fmtMoney, fmtPercent } from '@/lib/format';
import { cn } from '@/lib/utils';
import { useDebounce } from '@/hooks/useDebounce';
import { Select } from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import { DateRangeFilter } from '@/components/ui/date-range-filter';
import { ListSearchInput } from '@/components/ui/list-search-input';
import { usePaymentCandidates, type PaymentCandidate } from '@/hooks/api/useBankStatements';
import { useExpenseCategories, flattenActiveByType } from '@/hooks/api/useExpenseCategories';

/**
 * «Наявні оплати» вікна рознесення вхідного рядка (BR-BANK-050): рядок виписки підтверджує оплати
 * клієнтів, уже внесені вручну (термінал, переказ на рахунок, QR), — нова оплата не створюється.
 * Кандидати — з сервера (`GET …/payment-candidates`, період і пошук); вибір — прапорцями, можна
 * кілька (пакет еквайра). Комісія = Σ вибраних − сума рядка; від'ємна — помилка до відправки,
 * додатна — потрібна стаття витрат (у P&L іде лише комісія, BR-BANK-052). Перевіряє й відправляє
 * вікно-власник (`MatchBankTransactionModal`) за `paymentLinkTotals`.
 */
export interface PaymentLinkValue {
  /** Вибрані оплати — самі рядки, щоб сума не губилась, коли пошук їх ховає. */
  selected: PaymentCandidate[];
  expenseCategoryId: string;
}

export const emptyPaymentLink = (): PaymentLinkValue => ({ selected: [], expenseCategoryId: '' });

/**
 * Стеля вибору — як `PAYMENT_LINK_MAX_PAYMENTS` сервера (`@ArrayMaxSize` у `MatchTransactionDto`):
 * вибір накопичується між пошуками й періодами, а понад стелю сервер відповів би технічним
 * «Масив "paymentIds" містить забагато елементів» (Bug #1085).
 */
export const PAYMENT_LINK_MAX_SELECTED = 200;

/** Копійки — цілими: 0,1 + 0,2 не дає хвоста (як рахує сервер). */
const cents = (n: number): number => Math.round(n * 100);

export interface PaymentLinkTotals {
  selected: number;
  fee: number;
  /** Комісія від суми вибраних, %; `null` — нічого не вибрано. */
  feePercent: number | null;
  /** Вибрані оплати менші за рядок — так не буває (банк утримує комісію, а не додає). */
  short: boolean;
}

/** Підсумок вибору проти суми рядка — та сама арифметика, що в `linkPayments` сервера. */
export function paymentLinkTotals(
  selected: readonly Pick<PaymentCandidate, 'amount'>[],
  rowAmount: number,
): PaymentLinkTotals {
  const selectedCents = selected.reduce((acc, p) => acc + cents(p.amount), 0);
  const feeCents = selectedCents - cents(rowAmount);
  return {
    selected: selectedCents / 100,
    fee: Math.max(0, feeCents) / 100,
    feePercent: selectedCents > 0 && feeCents >= 0 ? (feeCents / selectedCents) * 100 : null,
    short: selected.length > 0 && feeCents < 0,
  };
}

/** Типовий період кандидатів — як на сервері: дата операції − 14 днів … дата операції. */
const LOOKBACK_DAYS = 14;
const DAY_MS = 86_400_000;
const shiftYmd = (ymd: string, days: number): string =>
  new Date(Date.parse(`${ymd}T00:00:00.000Z`) + days * DAY_MS).toISOString().slice(0, 10);

const ERROR_BOX =
  'text-[13px] text-destructive bg-destructive-subtle border border-destructive/30 rounded-lg px-3 py-2';

interface Props {
  transactionId: string;
  /** Дата операції рядка (ISO або `YYYY-MM-DD`). */
  operationDate: string;
  rowAmount: number;
  currencyCode: string | null | undefined;
  value: PaymentLinkValue;
  onChange: (next: PaymentLinkValue) => void;
  /** Вікно відкрите — кандидатів і статті можна вантажити. */
  enabled: boolean;
  /** Помилка «нічого не вибрано» / «оберіть статтю» — показує вікно після спроби відправити. */
  selectionError?: string | undefined;
  categoryError?: string | undefined;
}

export function PaymentLinkFields({
  transactionId,
  operationDate,
  rowAmount,
  currencyCode,
  value,
  onChange,
  enabled,
  selectionError,
  categoryError,
}: Props) {
  const { t } = useTranslation('bankStatements');
  const opYmd = operationDate.slice(0, 10);
  const [from, setFrom] = useState(() => shiftYmd(opYmd, -LOOKBACK_DAYS));
  const [to, setTo] = useState(opYmd);
  const [search, setSearch] = useState('');
  const q = useDebounce(search).trim();

  const candidatesQuery = usePaymentCandidates(
    transactionId,
    { from: from || undefined, to: to || undefined, q: q || undefined },
    enabled,
  );
  const candidates = candidatesQuery.data;

  const totals = paymentLinkTotals(value.selected, rowAmount);
  const needsCategory = totals.fee > 0;
  const expenseQuery = useExpenseCategories(false, enabled && needsCategory);
  const expenseOptions = useMemo(
    () => flattenActiveByType(expenseQuery.data, 'EXPENSE'),
    [expenseQuery.data],
  );

  const money = (n: number, code: string | null | undefined = currencyCode) =>
    `${fmtMoney(n)} ${fmtBankCurrencySuffix(code)}`;
  const selectedIds = new Set(value.selected.map(p => p.id));
  const atLimit = value.selected.length >= PAYMENT_LINK_MAX_SELECTED;
  // Вибрані, яких поточна відповідь не містить (пошук, період, а то й оплату вже підтвердив інший
  // рядок — сервер відмовив, кандидатів перечитано), — зверху списку: їх видно й можна зняти, а не
  // лише рахувати в сумі (Bug #1084).
  const listed = useMemo(() => {
    const fromServer = candidates ?? [];
    const onServer = new Set(fromServer.map(c => c.id));
    return [...value.selected.filter(p => !onServer.has(p.id)), ...fromServer];
  }, [candidates, value.selected]);

  const toggle = (c: PaymentCandidate) =>
    onChange({
      ...value,
      selected: selectedIds.has(c.id)
        ? value.selected.filter(p => p.id !== c.id)
        : [...value.selected, c],
    });

  const docLabel = (c: PaymentCandidate): string | null =>
    c.invoiceNumber
      ? t('match.link.invoice', { number: c.invoiceNumber })
      : c.workOrderNumber
        ? t('match.link.workOrder', { number: c.workOrderNumber })
        : null;

  return (
    <>
      <div className="flex flex-wrap items-end gap-2">
        <DateRangeFilter
          from={from}
          to={to}
          onFromChange={setFrom}
          onToChange={setTo}
          fromLabel={t('match.link.from')}
          toLabel={t('match.link.to')}
        />
        <ListSearchInput
          value={search}
          onChange={setSearch}
          label={t('match.link.search')}
          widthClassName="w-56"
        />
      </div>

      {candidatesQuery.isError && (
        <div role="alert" className={ERROR_BOX}>
          {candidatesQuery.error instanceof Error && candidatesQuery.error.message
            ? candidatesQuery.error.message
            : t('match.link.error')}
        </div>
      )}
      {listed.length === 0 ? (
        candidatesQuery.isLoading ? (
          <div className="flex justify-center py-4">
            <Spinner size="md" />
          </div>
        ) : candidatesQuery.isError ? null : (
          <p className="text-[13px] text-muted-foreground">{t('match.link.empty')}</p>
        )
      ) : (
        <fieldset className="flex flex-col gap-1 min-w-0">
          <legend className="text-[13px] font-medium text-foreground mb-1">
            {t('match.link.legend')}
            <span className="ml-0.5 text-destructive">*</span>
          </legend>
          <div className="max-h-56 overflow-y-auto overflow-x-hidden border border-border rounded-lg divide-y divide-border">
            {listed.map(c => {
              const doc = docLabel(c);
              return (
                <label
                  key={c.id}
                  className="flex items-center gap-2 px-3 py-2 text-[13px] cursor-pointer hover:bg-secondary/60"
                >
                  <input
                    className="shrink-0"
                    type="checkbox"
                    checked={selectedIds.has(c.id)}
                    disabled={atLimit && !selectedIds.has(c.id)}
                    onChange={() => toggle(c)}
                  />
                  {/* Рядок не ширший за вікно: назва й документ скорочуються, дата й сума — ні. */}
                  <span className="shrink-0 text-muted-foreground tabular-nums whitespace-nowrap">
                    {fmtDateTime(c.createdAt)}
                  </span>
                  <span className="min-w-0 truncate" title={c.counterpartyName}>
                    {c.counterpartyName}
                  </span>
                  {doc && (
                    <span className="min-w-0 truncate text-muted-foreground" title={doc}>
                      {doc}
                    </span>
                  )}
                  {c.isOnline && (
                    <span className="shrink-0 text-[12px] text-muted-foreground whitespace-nowrap">
                      {t('match.link.online')}
                    </span>
                  )}
                  <span
                    className={cn(
                      'ml-auto shrink-0 font-medium tabular-nums whitespace-nowrap',
                      c.exactAmount && 'text-success',
                    )}
                    title={c.exactAmount ? t('match.link.exact') : undefined}
                  >
                    {money(c.amount, c.currencyCode ?? currencyCode)}
                  </span>
                </label>
              );
            })}
          </div>
          {atLimit && (
            <p className="text-[12px] text-muted-foreground leading-tight">
              {t('match.link.limit', { max: PAYMENT_LINK_MAX_SELECTED })}
            </p>
          )}
        </fieldset>
      )}

      {selectionError && (
        <p role="alert" className="text-[12px] text-destructive leading-tight">
          {selectionError}
        </p>
      )}

      {value.selected.length > 0 && (
        <div
          role="status"
          className="rounded-lg border border-border bg-secondary/40 px-3 py-2 text-[13px] tabular-nums"
        >
          <div>
            {t('match.link.summary', {
              count: value.selected.length,
              selected: money(totals.selected),
              row: money(rowAmount),
            })}
          </div>
          {!totals.short && (
            <div className="text-muted-foreground">
              {totals.fee > 0
                ? t('match.link.fee', {
                    fee: money(totals.fee),
                    percent: fmtPercent(totals.feePercent),
                  })
                : t('match.link.noFee')}
            </div>
          )}
        </div>
      )}

      {totals.short && (
        <div role="alert" className={ERROR_BOX}>
          {t('match.link.short', { selected: money(totals.selected), row: money(rowAmount) })}
        </div>
      )}

      {needsCategory && !totals.short && (
        <>
          {expenseQuery.isError && (
            <div role="alert" className={ERROR_BOX}>
              {t('match.link.refDataError')}
            </div>
          )}
          <Select
            label={t('match.link.feeCategory')}
            required
            value={value.expenseCategoryId}
            onChange={e => onChange({ ...value, expenseCategoryId: e.target.value })}
            disabled={expenseQuery.isLoading}
            errorMessage={categoryError}
            className="h-8 text-[13px]"
          >
            <option value="">{t('match.link.feeCategoryPlaceholder')}</option>
            {expenseOptions.map(c => (
              <option key={c.id} value={c.id}>
                {`${'  '.repeat(c.depth)}${c.name}`}
              </option>
            ))}
          </Select>
        </>
      )}
    </>
  );
}
