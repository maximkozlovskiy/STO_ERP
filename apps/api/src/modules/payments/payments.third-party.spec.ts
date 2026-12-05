/**
 * Оплата наряду, частину якого виставлено іншому платнику (страховій) — BR-PAY-034 (ревізія
 * BR-PAY-016/021): сторонній рахунок оплачується лише виставленим і в межах його залишку; замовник —
 * у межах несплаченої частки (`customerShare − customerPaid`); `workOrderId` лишається в усіх
 * оплатах, тож наряд стає «Оплачено», коли сплатили всі платники.
 *
 * Окремим файлом: `payments.work-order.spec.ts` уже біля межі гейта розміру (900 рядків).
 * Наряд, рахунки й оплати — таблиці в пам'яті (`memoryTable`): частки платників, CAS і дзеркало
 * рахунків (BR-INV-018) рахуються з тих самих рядків, що пише сервіс.
 */
import { describe, it, expect, vi } from 'vitest';
import { translateError } from '@sto/shared';
import { PaymentsService } from './payments.service';
import { memoryTable, type MemRow } from '../cash/cash.spec-fixture';
import { baseCurrencyRatesMock } from '../exchange-rates/exchange-rates.testing';

const ORG = 'org-1';
const WO = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CUST = '22222222-2222-4222-8222-222222222222';
const INS = '33333333-3333-4333-8333-333333333333';
const INS_INV = '99999999-9999-4999-8999-999999999991';
const CUST_INV = '99999999-9999-4999-8999-999999999992';
const CASH = '66666666-6666-4666-8666-666666666666';

const err = (key: string, params?: Record<string, string>) =>
  translateError(key as never, 'uk', params);

function harness(
  opts: {
    insStatus?: string;
    custInvoice?: boolean;
    custStatus?: string;
    payments?: MemRow[];
  } = {},
) {
  const invoiceRow = (id: string, counterpartyId: string, amount: number, status: string) => ({
    id,
    orgId: ORG,
    workOrderId: WO,
    counterpartyId,
    status,
    amount,
    paidAmount: 0,
    currencyId: null,
    dueDate: null,
    deletedAt: null,
  });
  const paid = (opts.payments ?? []).reduce((s, p) => s + Number(p.amount), 0);
  const tables = {
    domainEvent: memoryTable([]),
    counterparty: memoryTable([
      { id: CUST, orgId: ORG, deletedAt: null, phone: null, email: null, lastName: 'Клієнт' },
      { id: INS, orgId: ORG, deletedAt: null, phone: null, email: null, companyName: 'Страхова' },
    ]),
    workOrder: memoryTable([
      {
        id: WO,
        orgId: ORG,
        branchId: 'br-1',
        counterpartyId: CUST,
        status: 'INVOICED',
        totalAmount: 1000,
        paidAmount: paid,
        currencyId: null,
        deletedAt: null,
      },
    ]),
    invoice: memoryTable([
      invoiceRow(INS_INV, INS, 700, opts.insStatus ?? 'SENT'),
      ...(opts.custInvoice === false
        ? []
        : [invoiceRow(CUST_INV, CUST, 300, opts.custStatus ?? 'SENT')]),
    ]),
    payment: memoryTable(
      (opts.payments ?? []).map(p => ({ orgId: ORG, workOrderId: WO, reversedAt: null, ...p })),
      () => ({
        orgId: ORG,
        reversedAt: null,
        fiscalReceiptId: null,
        createdAt: new Date('2026-12-05T09:00:00.000Z'),
        counterparty: { firstName: null, lastName: null, companyName: 'ТОВ' },
      }),
    ),
    paymentMethodConfig: memoryTable([{ orgId: ORG, code: 'cash', requiresFiscal: false }]),
    bankAccount: memoryTable([]),
    cashRegister: memoryTable([
      { id: CASH, orgId: ORG, deletedAt: null, isFiscal: false, currencyId: null },
    ]),
    garageBranch: memoryTable([{ id: 'br-1', orgId: ORG, deletedAt: null }]),
    settlementTransaction: memoryTable([
      { id: 'st-charge', orgId: ORG, type: 'CHARGE', documentType: 'WorkOrder', documentId: WO },
    ]),
  };
  const prisma: Record<string, unknown> = { ...tables };
  prisma.$transaction = vi.fn((cb: (tx: unknown) => Promise<unknown>) => cb(prisma));
  prisma.$queryRaw = vi.fn().mockResolvedValue([]);
  const settlements = { createTransaction: vi.fn().mockResolvedValue(undefined) };
  const loyalty = { queueEarn: vi.fn().mockResolvedValue(undefined) };
  const service = new PaymentsService(
    prisma as never,
    settlements as never,
    { emitStatusSteps: vi.fn() } as never,
    loyalty as never,
    { record: vi.fn().mockResolvedValue(undefined) } as never,
    { createOperation: vi.fn().mockResolvedValue(undefined) } as never,
    baseCurrencyRatesMock() as never,
    { add: vi.fn().mockResolvedValue(undefined) } as never,
  );
  const inv = (id: string) => tables.invoice.rows.find(r => r.id === id)!;
  return { service, tables, settlements, loyalty, inv, wo: () => tables.workOrder.rows[0]! };
}

const pay = (counterpartyId: string, amount: number, extra: Record<string, unknown> = {}) => ({
  counterpartyId,
  amount,
  method: 'cash',
  sourceType: 'CASH_REGISTER' as const,
  cashRegisterId: CASH,
  ...extra,
});

describe('PaymentsService — оплата наряду двома платниками (BR-PAY-034)', () => {
  // guards: BR-PAY-034
  it('страхова платить за своїм виставленим рахунком: оплата з invoiceId і workOrderId, борг — на її балансі', async () => {
    const h = harness();

    await h.service.create(ORG, pay(INS, 700, { invoiceId: INS_INV }) as never, 'u');

    expect(h.tables.payment.rows).toEqual([
      expect.objectContaining({ counterpartyId: INS, invoiceId: INS_INV, workOrderId: WO }),
    ]);
    expect(h.wo()).toMatchObject({ paidAmount: 700, status: 'INVOICED' });
    // Дзеркало за платником: сторонній — оплати за ним; рахунок замовнику — оплати замовника (0).
    expect(h.inv(INS_INV)).toMatchObject({ paidAmount: 700, status: 'PAID' });
    expect(h.inv(CUST_INV)).toMatchObject({ paidAmount: 0, status: 'SENT' });
    expect(h.settlements.createTransaction).toHaveBeenCalledWith(
      ORG,
      expect.objectContaining({ counterpartyId: INS, type: 'PAYMENT', amount: 700 }),
      expect.anything(),
    );
  });

  // guards: BR-PAY-034
  it('страхова 700 + замовник 300 (франшиза) → наряд «Оплачено», обидва рахунки «Оплачено»', async () => {
    const h = harness();

    await h.service.create(ORG, pay(INS, 700, { invoiceId: INS_INV }) as never, 'u');
    await h.service.create(ORG, pay(CUST, 300, { workOrderId: WO }) as never, 'u');

    expect(h.wo()).toMatchObject({ paidAmount: 1000, status: 'PAID' });
    expect(h.inv(INS_INV)).toMatchObject({ paidAmount: 700, status: 'PAID' });
    expect(h.inv(CUST_INV)).toMatchObject({ paidAmount: 300, status: 'PAID' });
    // Оплата замовника без invoiceId у запиті — за його активним рахунком.
    expect(h.tables.payment.rows[1]).toMatchObject({ counterpartyId: CUST, invoiceId: CUST_INV });
  });

  // guards: BR-PAY-034
  it('замовник понад несплачену частку (300) → 400 exceedsCustomerShare, оплати немає', async () => {
    const h = harness();

    await expect(
      h.service.create(ORG, pay(CUST, 301, { workOrderId: WO }) as never, 'u'),
    ).rejects.toThrow(err('err.payment.exceedsCustomerShare', { remaining: '300.00' }));
    expect(h.tables.payment.rows).toHaveLength(0);
    expect(h.wo()).toMatchObject({ paidAmount: 0 });
  });

  // guards: BR-PAY-034
  it('частку замовника зменшує лише виставлений сторонній: чернетка — замовник може сплатити все', async () => {
    const h = harness({ insStatus: 'DRAFT', custInvoice: false });

    await h.service.create(ORG, pay(CUST, 1000, { workOrderId: WO }) as never, 'u');

    expect(h.wo()).toMatchObject({ paidAmount: 1000, status: 'PAID' });
  });

  // guards: BR-PAY-034
  it('чернетка рахунку страховій → 400 thirdPartyInvoiceNotIssued (борг на ній ще не висить)', async () => {
    const h = harness({ insStatus: 'DRAFT' });

    await expect(
      h.service.create(ORG, pay(INS, 100, { invoiceId: INS_INV }) as never, 'u'),
    ).rejects.toThrow(err('err.payment.thirdPartyInvoiceNotIssued'));
    expect(h.tables.payment.rows).toHaveLength(0);
  });

  // guards: BR-PAY-034
  it('страхова понад залишок свого рахунку (уже сплачено 500 з 700) → 400 з залишком 200', async () => {
    const h = harness({
      payments: [{ id: 'p0', amount: 500, counterpartyId: INS, invoiceId: INS_INV }],
    });

    await expect(
      h.service.create(ORG, pay(INS, 250, { invoiceId: INS_INV }) as never, 'u'),
    ).rejects.toThrow(err('err.payment.amountExceedsInvoiceRemaining', { remaining: '200.00' }));
  });

  // guards: BR-PAY-034, BR-PAY-016
  it('страхова напряму за нарядом, без свого рахунку → 400 workOrderNotForCounterparty', async () => {
    const h = harness();

    await expect(
      h.service.create(ORG, pay(INS, 100, { workOrderId: WO }) as never, 'u'),
    ).rejects.toThrow(err('err.payment.workOrderNotForCounterparty'));
  });

  // guards: BR-PAY-034, BR-PAY-021
  it('оплата чужого рахунку: замовник за рахунком страхової → 400 invoiceNotForCounterparty', async () => {
    const h = harness();

    await expect(
      h.service.create(ORG, pay(CUST, 100, { invoiceId: INS_INV }) as never, 'u'),
    ).rejects.toThrow(err('err.payment.invoiceNotForCounterparty'));
  });
});

describe('PaymentsService — сплачена чернетка рахунку замовнику (BR-INV-032)', () => {
  // guards: BR-INV-032
  it('замовник сплатив свою частку — чернетка рахунку замовнику стає «Оплачено»', async () => {
    const h = harness({ custStatus: 'DRAFT' });

    await h.service.create(ORG, pay(CUST, 300, { workOrderId: WO }) as never, 'u');

    expect(h.inv(CUST_INV)).toMatchObject({ paidAmount: 300, status: 'PAID' });
  });
});

describe('PaymentsService — бали лояльності при оплаті наряду кількома платниками (BR-PAY-035)', () => {
  // guards: BR-PAY-035
  it('оплата страхової за її рахунком балів не нараховує нікому', async () => {
    const h = harness();

    await h.service.create(ORG, pay(INS, 700, { invoiceId: INS_INV }) as never, 'u');

    expect(h.loyalty.queueEarn).not.toHaveBeenCalled();
  });

  // guards: BR-PAY-035
  it('власна оплата замовника — бали замовнику', async () => {
    const h = harness();

    await h.service.create(ORG, pay(CUST, 300, { workOrderId: WO }) as never, 'u');

    expect(h.loyalty.queueEarn).toHaveBeenCalledTimes(1);
    expect(h.loyalty.queueEarn).toHaveBeenCalledWith(ORG, CUST, 300, expect.any(String));
  });
});
