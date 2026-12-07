// «Відкрити в касі» з реєстру «Оплати клієнтів» (BR-PAY-036): `/cash?register=&op=&date=` вибирає
// касу й день рядка й підсвічує сам рядок, щойно історія завантажилась.
//
// Mutation-verify: ігнорувати `jump.day` у початковому періоді → падає «каса й день»; прибрати
// ефект `pendingJumpRef` → падає «рядок підсвічено»; не повертатись до першої каси, коли каси з
// переходу немає → падає «каси немає».
import { render, screen, waitFor } from '@testing-library/react';
import { vi, it, expect, describe, beforeEach } from 'vitest';
import type { CashOperation } from '@/hooks/api/useCash';

vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/format', () => ({
  fmtMoney: (v: number) => String(v),
  fmtDateTime: (v: string) => v,
  kyivToday: () => '2026-12-06',
}));
vi.mock('@/components/ui/date-picker-input', () => ({ DatePickerInput: () => null }));
vi.mock('@/lib/linked-nav', () => ({
  useLinkedNav: () => ({ canOpen: () => true, toWorkOrder: vi.fn(), toPurchaseOrder: vi.fn() }),
}));

const register = (id: string, name: string) => ({
  id,
  name,
  branchId: 'br-1',
  currencyCode: 'UAH',
  currencySymbol: '₴',
  isFiscal: false,
  initialBalance: 0,
  balance: 0,
});
const opsCalls: Array<{ registerId: string | null; filter: Record<string, unknown> }> = [];
let operations: CashOperation[] = [];
vi.mock('@/hooks/api/useCash', () => ({
  useCashRegisters: () => ({
    data: [register('reg-1', 'Каса №1'), register('reg-2', 'Каса №2')],
    isLoading: false,
  }),
  useCashOperations: (registerId: string | null, filter: Record<string, unknown>) => {
    opsCalls.push({ registerId, filter });
    return { data: registerId ? operations : undefined, isLoading: false };
  },
  useCreateCashOperation: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useRetryCashFiscal: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useReverseCashOperation: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useBaseCurrency: () => ({ data: { code: 'UAH', symbol: '₴' } }),
}));
vi.mock('@/hooks/api/useExpenseCategories', () => ({
  useExpenseCategories: () => ({ data: [] }),
  flattenActiveByType: () => [],
}));
vi.mock('@/hooks/api/useCashShift', () => ({
  useCurrentShift: () => ({ data: null, isLoading: false }),
  useOpenShift: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useCloseShift: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));

import CashOperationsTab from '../CashOperationsTab';

const op = (id: string, name: string): CashOperation => ({
  id,
  cashRegisterId: 'reg-2',
  direction: 'IN',
  amount: 100,
  reason: 'SALE_PAYMENT',
  counterpartyName: name,
  documentType: 'Payment',
  documentId: `pay-${id}`,
  createdAt: '2026-12-01T23:30:00.000Z',
});

// Ім'я контрагента стоїть і в рядку, і в підзаголовку бокової панелі — рядок беремо за його id.
const rowOf = (text: string) =>
  screen
    .getAllByText(text)
    .map(el => el.closest('tr'))
    .find((tr): tr is HTMLTableRowElement => tr !== null)!;
const JUMP = { registerId: 'reg-2', operationId: 'op-target', day: '2026-12-02' };

describe('CashOperationsTab — перехід до рядка з реєстру оплат', () => {
  beforeEach(() => {
    opsCalls.length = 0;
    operations = [op('op-other', 'Інший клієнт'), op('op-target', 'Клієнт Касовий')];
  });

  // guards: BR-PAY-036
  it('каса й день з переходу: історія цієї каси за день рядка, а не за сьогодні', () => {
    render(<CashOperationsTab canOperate jump={JUMP} />);
    const last = opsCalls.at(-1)!;
    expect(last.registerId).toBe('reg-2');
    expect(last.filter).toMatchObject({ dateFrom: '2026-12-02', dateTo: '2026-12-02' });
  });

  // guards: BR-PAY-036
  it('рядок оплати підсвічено, сусідній — ні', async () => {
    render(<CashOperationsTab canOperate jump={JUMP} />);
    await waitFor(() => expect(rowOf('Клієнт Касовий')).toHaveClass('bg-warning-subtle'));
    expect(rowOf('Інший клієнт')).not.toHaveClass('bg-warning-subtle');
  });

  // guards: BR-PAY-036
  it('каси з переходу немає в списку — перша каса, без падіння', async () => {
    render(<CashOperationsTab canOperate jump={{ ...JUMP, registerId: 'reg-gone' }} />);
    await waitFor(() => expect(opsCalls.at(-1)!.registerId).toBe('reg-1'));
  });

  it('без переходу — перша каса й сьогоднішній день, нічого не підсвічено', () => {
    render(<CashOperationsTab canOperate />);
    const last = opsCalls.at(-1)!;
    expect(last.registerId).toBe('reg-1');
    expect(last.filter).toMatchObject({ dateFrom: '2026-12-06', dateTo: '2026-12-06' });
    expect(rowOf('Клієнт Касовий')).not.toHaveClass('bg-warning-subtle');
  });
});
