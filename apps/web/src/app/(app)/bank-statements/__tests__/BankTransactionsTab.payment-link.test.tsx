// «Банківські платежі»: рядок, що підтвердив наявні оплати клієнтів (PAYMENT_LINK, BR-BANK-050), і
// підказка «Схоже, оплату вже внесено» на нерознесеному вхідному (BR-BANK-051).
//
// Що стереже:
//   - PAYMENT_LINK: вид «Підтвердження оплат», «Оплат: N · комісія X» і стаття комісії; дія
//     «Зняти рознесення» є (оплати лишаються, лише відв'язуються), «Сторнувати оплату» — немає;
//   - нерознесений вхідний з `hasPaymentCandidate` — підказка; без ознаки чи рознесений — немає;
//   - картка сторно з рядка називає дату САМЕ цього рядка (BR-PAY-037).

import { render, screen, fireEvent } from '@testing-library/react';
import { vi, it, expect, describe, beforeEach } from 'vitest';
import { rowMenuItem } from '@/__tests__/row-menu';

// Панель рядка читає `?open=<id>` (`useUrlCard`) — адреса для тестів.
vi.mock('next/navigation', async () =>
  (await import('@/__tests__/url-store')).navigationMock('/bank-statements'),
);
vi.mock('@/lib/format', () => ({
  fmtMoney: (v: number) => String(v),
  fmtDate: (v: string) => `d:${v}`,
  fmtBankCurrencySuffix: (c: string | null | undefined) => (!c || c === 'UAH' ? '₴' : c),
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

interface ReversalStubProps {
  open: boolean;
  payment: {
    id: string;
    amountText: string;
    dateText: string;
    partyName?: string | null;
    fromBankStatement?: boolean;
    bankRowDate?: string | null;
  } | null;
}
vi.mock('@/components/ui/PaymentReversalModal', () => ({
  PaymentReversalModal: (p: ReversalStubProps) =>
    p.open && p.payment ? (
      <div
        data-testid="payment-reversal"
        data-id={p.payment.id}
        data-amount={p.payment.amountText}
        data-date={p.payment.dateText}
        data-party={p.payment.partyName ?? ''}
        data-from-bank={String(!!p.payment.fromBankStatement)}
        data-bank-row-date={p.payment.bankRowDate ?? ''}
      />
    ) : null,
}));
vi.mock('@/components/ui/MatchBankTransactionModal', () => ({
  MatchBankTransactionModal: () => null,
}));
vi.mock('@/components/ui/MatchOutgoingBankTransactionModal', () => ({
  MatchOutgoingBankTransactionModal: () => null,
}));
vi.mock('@/components/ui/UnreconcileBankTransactionModal', () => ({
  UnreconcileBankTransactionModal: () => null,
}));
vi.mock('@/components/ui/BankTransactionCreateModal', () => ({
  BankTransactionCreateModal: () => null,
}));
vi.mock('@/components/ui/BankStatementImportModal', () => ({
  BankStatementImportModal: () => null,
}));

const useBankTransactionsMock = vi.fn();
vi.mock('@/hooks/api/useBankStatements', () => ({
  useBankTransactions: (...a: unknown[]) => useBankTransactionsMock(...a),
  useIgnoreBankTransaction: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useDeleteBankTransaction: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));

import BankTransactionsTab from '../BankTransactionsTab';

const tx = (over: Record<string, unknown> = {}) => ({
  id: 't1',
  orgId: 'o1',
  bankAccountId: 'ba1',
  direction: 'IN',
  amount: 1500,
  currencyId: 'c1',
  operationDate: '2026-10-20',
  payerName: 'ПриватБанк еквайринг',
  counterpartyName: null,
  purpose: 'Відшкодування за операціями з картками',
  externalId: 'ext1',
  source: 'FILE_IMPORT',
  status: 'MATCHED',
  matchedType: 'PAYMENT_LINK',
  paymentId: null,
  feeAmount: 100,
  settledPaymentsCount: 2,
  expenseCategoryName: 'Банківські комісії',
  createdAt: '2026-10-20T00:00:00.000Z',
  bankAccountName: 'Основний',
  bankAccountCurrencyCode: 'UAH',
  ...over,
});

const show = (...items: ReturnType<typeof tx>[]) =>
  useBankTransactionsMock.mockReturnValue({
    data: { items, total: items.length },
    isLoading: false,
  });

const dataRow = (index = 0) => screen.getAllByRole('row')[index + 1]!;
const HINT = 'Схоже, оплату вже внесено';

describe('BankTransactionsTab — рядок PAYMENT_LINK (BR-BANK-050)', () => {
  beforeEach(() => {
    useBankTransactionsMock.mockReset();
  });

  // guards: BR-BANK-050
  it('вид, кількість оплат, комісія з валютою рахунку і стаття комісії', () => {
    show(tx());
    render(<BankTransactionsTab />);
    const row = dataRow(0);
    expect(row).toHaveTextContent('Підтвердження оплат');
    expect(row).toHaveTextContent('Оплат: 2 · комісія 100 ₴ · Банківські комісії');
  });

  // guards: BR-BANK-050
  it('без комісії — лише кількість оплат', () => {
    show(tx({ feeAmount: null, settledPaymentsCount: 1, expenseCategoryName: null }));
    render(<BankTransactionsTab />);
    expect(dataRow(0)).toHaveTextContent('Оплат: 1');
    expect(dataRow(0)).not.toHaveTextContent('комісія');
  });

  // guards: BR-BANK-050, BR-BANK-039
  it('дія «Зняти рознесення» є, «Сторнувати оплату» — немає (нової оплати рядок не створював)', () => {
    show(tx());
    render(<BankTransactionsTab />);
    expect(rowMenuItem(dataRow(0), 'Зняти рознесення')).toBeVisible();
    expect(rowMenuItem(dataRow(0), 'Сторнувати оплату')).toBeNull();
  });
});

describe('BankTransactionsTab — «Схоже, оплату вже внесено» (BR-BANK-051)', () => {
  beforeEach(() => {
    useBankTransactionsMock.mockReset();
  });

  // guards: BR-BANK-051
  it('нерознесений вхідний з оплатою на ту саму суму — підказка', () => {
    show(tx({ status: 'UNMATCHED', matchedType: null, hasPaymentCandidate: true }));
    render(<BankTransactionsTab />);
    expect(dataRow(0)).toHaveTextContent(HINT);
  });

  // guards: BR-BANK-051
  it.each([
    ['без ознаки', { status: 'UNMATCHED', matchedType: null, hasPaymentCandidate: false }],
    ['рознесений', { hasPaymentCandidate: true }],
  ])('%s — підказки немає', (_n, over) => {
    show(tx(over));
    render(<BankTransactionsTab />);
    expect(dataRow(0)).not.toHaveTextContent(HINT);
  });
});

describe('BankTransactionsTab — картка сторно називає рядок (BR-PAY-037)', () => {
  // guards: BR-PAY-037, BR-PAY-024
  it('сторно оплати з рядка: дата рядка виписки в картці', () => {
    useBankTransactionsMock.mockReset();
    show(tx({ matchedType: 'SERVICE', paymentId: 'pay-1', feeAmount: null }));
    render(<BankTransactionsTab />);
    fireEvent.click(rowMenuItem(dataRow(0), 'Сторнувати оплату')!);
    expect(screen.getByTestId('payment-reversal')).toHaveAttribute(
      'data-bank-row-date',
      'd:2026-10-20',
    );
  });
});
