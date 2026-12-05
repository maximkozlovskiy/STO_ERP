// Спільні дані й рендер для тестів реєстру «Оплати клієнтів» (BR-PAY-036). `vi.mock` лишається в
// кожному файлі (піднімається вгору), а тут — рядки реєстру, відповіді `apiFetch` і рендер.
import { render } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Payment } from '@/hooks/api/usePayments';
import PaymentsPage from '../page';

export const CP = '22222222-2222-4222-8222-222222222222';

const base: Payment = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  orgId: 'org-1',
  counterpartyId: CP,
  counterpartyName: 'Клієнт Банківський',
  workOrderId: null,
  invoiceId: 'iiiiiiii-iiii-4iii-8iii-iiiiiiiiiiii',
  invoiceNumber: 'РАХ-0042',
  workOrderNumber: null,
  amount: 1250,
  currencyCode: null,
  method: 'card',
  notes: null,
  fiscalReceiptId: null,
  fiscalStatus: null,
  fiscalError: null,
  sourceType: 'BANK_ACCOUNT',
  bankAccountId: 'ba-1',
  cashRegisterId: null,
  sourceName: 'ПриватБанк',
  source: 'BANK_ACCOUNT',
  isOnline: false,
  gateway: null,
  inCashDesk: false,
  cashOperationId: null,
  cashOperationRegisterId: null,
  fromBankTransactionId: null,
  bankOperationDate: null,
  settlementKind: 'PAYMENT',
  reversedAt: null,
  reversalCashOperationId: null,
  reversalReason: null,
  reversedByName: null,
  createdAt: '2026-12-01T10:00:00.000Z',
};

/** Безготівкова оплата карткою з рахунку — сторнується з реєстру. */
export const BANK = base;

/** Готівкова оплата в касі з первинним рядком каси — «Відкрити в касі». */
export const CASH: Payment = {
  ...base,
  id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  counterpartyName: 'Клієнт Касовий',
  invoiceId: null,
  invoiceNumber: null,
  workOrderId: 'wwwwwwww-wwww-4www-8www-wwwwwwwwwwww',
  workOrderNumber: 'НРД-0007',
  method: 'cash',
  sourceType: 'CASH_REGISTER',
  bankAccountId: null,
  cashRegisterId: 'reg-1',
  sourceName: 'Каса 1',
  source: 'CASH_REGISTER',
  inCashDesk: true,
  cashOperationId: 'op-1',
  cashOperationRegisterId: 'reg-1',
  settlementKind: 'PREPAYMENT',
  // 23:30 UTC 01.12 — у Києві вже 02.12: день рядка каси — київський.
  createdAt: '2026-12-01T23:30:00.000Z',
};

/** Онлайн-оплата QR від шлюзу — без дії. */
export const ONLINE: Payment = {
  ...base,
  id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  counterpartyName: 'Клієнт Онлайн',
  method: 'monobank_qr',
  source: 'ONLINE',
  isOnline: true,
  gateway: 'monobank',
};

/** Сторнована безготівкова — позначка «Сторновано», без дії. */
export const REVERSED: Payment = {
  ...base,
  id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  counterpartyName: 'Клієнт Сторнований',
  reversedAt: '2026-12-02T09:00:00.000Z',
  reversalReason: 'Помилкова оплата',
  reversedByName: 'Коваль Олена',
};

/** Безготівкова з чеком у черзі ПРРО — дія вимкнена з підказкою. */
export const QUEUED: Payment = {
  ...base,
  id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
  counterpartyName: 'Клієнт Черга',
  fiscalStatus: 'QUEUED',
};

/** Касова «сміттєва» оплата dev-бази: каса зникла, рядка каси немає — без переходу. */
export const CASH_ORPHAN: Payment = {
  ...base,
  id: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
  counterpartyName: 'Клієнт Без Каси',
  sourceType: 'CASH_REGISTER',
  bankAccountId: null,
  sourceName: null,
  source: 'CASH_REGISTER',
  inCashDesk: true,
};

/** Відповіді `apiFetch` за шляхом: список — `rows`, довідники — коротко. */
export function apiResponder(rows: () => Payment[]) {
  return (path: string) => {
    if (path.startsWith('/payments')) {
      const items = rows();
      return Promise.resolve({ items, total: items.length, page: 1, limit: 20 });
    }
    if (path === '/payment-methods')
      return Promise.resolve([
        { code: 'card', name: 'Картка' },
        { code: 'cash', name: 'Готівка' },
      ]);
    if (path === '/cash-registers')
      return Promise.resolve({ items: [{ id: 'reg-1', name: 'Каса 1' }], total: 1 });
    if (path === '/bank-accounts')
      return Promise.resolve({ items: [{ id: 'ba-1', name: 'ПриватБанк' }] });
    return Promise.resolve({});
  };
}

/** Параметри останнього запиту списку `GET /payments`. */
export function lastListQuery(calls: unknown[][]): URLSearchParams {
  const paths = calls.map(c => String(c[0])).filter(p => p.startsWith('/payments'));
  const last = paths.at(-1) ?? '';
  return new URLSearchParams(last.includes('?') ? last.slice(last.indexOf('?') + 1) : '');
}

export function renderPaymentsPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <PaymentsPage />
    </QueryClientProvider>,
  );
}
