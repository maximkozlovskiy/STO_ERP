import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Job } from 'bullmq';
import type { ReconcileJob } from './reconciliation.processor';
import { ReconciliationProcessor } from './reconciliation.processor';

/**
 * A3 — drift-detection. Доводимо: (1) консистентні дані → 0 drift; (2) розбіжність stock/balance/
 * paidAmount → виявлено + logger.error; (3) processor READ-ONLY (жодного write-методу prisma).
 */
describe('ReconciliationProcessor', () => {
  let prisma: {
    stockItem: { findMany: ReturnType<typeof vi.fn> };
    stockBatch: { groupBy: ReturnType<typeof vi.fn> };
    settlementAccount: { findMany: ReturnType<typeof vi.fn> };
    settlementTransaction: { groupBy: ReturnType<typeof vi.fn> };
    invoice: { findMany: ReturnType<typeof vi.fn> };
    payment: { groupBy: ReturnType<typeof vi.fn> };
    workOrder: { findMany: ReturnType<typeof vi.fn> };
  };
  let processor: ReconciliationProcessor;
  const job = { data: { orgId: 'org-1' } } as Job<ReconcileJob>;

  beforeEach(() => {
    prisma = {
      stockItem: { findMany: vi.fn().mockResolvedValue([]) },
      stockBatch: { groupBy: vi.fn().mockResolvedValue([]) },
      settlementAccount: { findMany: vi.fn().mockResolvedValue([]) },
      settlementTransaction: { groupBy: vi.fn().mockResolvedValue([]) },
      invoice: { findMany: vi.fn().mockResolvedValue([]) },
      payment: { groupBy: vi.fn().mockResolvedValue([]) },
      workOrder: { findMany: vi.fn().mockResolvedValue([]) },
    };
    processor = new ReconciliationProcessor(prisma as never, { capture: vi.fn() } as never);
  });

  it('консистентні дані (Σbatch=quantity, Σtx×sign=balance, Σpayment=paidAmount) → 0 drift', async () => {
    prisma.stockItem.findMany.mockResolvedValue([{ goodId: 'g1', warehouseId: 'w1', quantity: 5 }]);
    prisma.stockBatch.groupBy.mockResolvedValue([
      { goodId: 'g1', warehouseId: 'w1', _sum: { remainingQty: 5 } },
    ]);
    prisma.settlementAccount.findMany.mockResolvedValue([{ id: 'acc1', balance: 100 }]);
    prisma.settlementTransaction.groupBy.mockResolvedValue([
      { settlementAccountId: 'acc1', type: 'CHARGE', _sum: { amount: 100 } }, // CHARGE = +1
    ]);
    prisma.invoice.findMany.mockResolvedValue([{ id: 'inv1', paidAmount: 50 }]);
    prisma.payment.groupBy.mockResolvedValue([{ invoiceId: 'inv1', _sum: { amount: 50 } }]);

    const errSpy = vi.spyOn(processor['logger'], 'error');
    await processor.process(job);
    expect(errSpy).not.toHaveBeenCalled();
  });

  it('stock drift (quantity≠Σbatch) → logger.error', async () => {
    prisma.stockItem.findMany.mockResolvedValue([{ goodId: 'g1', warehouseId: 'w1', quantity: 5 }]);
    prisma.stockBatch.groupBy.mockResolvedValue([
      { goodId: 'g1', warehouseId: 'w1', _sum: { remainingQty: 3 } }, // розійшлось на 2
    ]);
    const errSpy = vi.spyOn(processor['logger'], 'error');
    await processor.process(job);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('DRIFT stock'));
  });

  it('balance drift враховує BALANCE_SIGN (PAYMENT=−1)', async () => {
    prisma.settlementAccount.findMany.mockResolvedValue([{ id: 'acc1', balance: 0 }]);
    prisma.settlementTransaction.groupBy.mockResolvedValue([
      { settlementAccountId: 'acc1', type: 'CHARGE', _sum: { amount: 100 } }, // +100
      { settlementAccountId: 'acc1', type: 'PAYMENT', _sum: { amount: 100 } }, // −100 → Σ=0
    ]);
    const errSpy = vi.spyOn(processor['logger'], 'error');
    await processor.process(job);
    // balance=0 == Σ(100−100)=0 → без drift. MUTATION-VERIFY: ігнорувати BALANCE_SIGN (Σ=200) → drift.
    expect(errSpy).not.toHaveBeenCalledWith(expect.stringContaining('DRIFT balance'));
  });

  it('валютна транзакція: баланс у базовій валюті звіряється з amountBase, не з amount', async () => {
    // Нарахування 100 USD по курсу 41,5 → amountBase 4150; історичне нарахування без amountBase 50.
    // Баланс 4200 у базовій валюті. Сума `amount` (150) давала хибний DRIFT на кожен прогін.
    prisma.settlementAccount.findMany.mockResolvedValue([{ id: 'acc1', balance: 4200 }]);
    prisma.settlementTransaction.groupBy.mockImplementation(
      async (args: { by: string[]; where: { amountBase?: unknown } }) => {
        if (!args.by.includes('settlementAccountId')) return [];
        return args.where.amountBase === null
          ? [{ settlementAccountId: 'acc1', type: 'CHARGE', _sum: { amount: 50 } }]
          : [{ settlementAccountId: 'acc1', type: 'CHARGE', _sum: { amountBase: 4150 } }];
      },
    );
    const errSpy = vi.spyOn(processor['logger'], 'error');
    await processor.process(job);
    expect(errSpy).not.toHaveBeenCalledWith(expect.stringContaining('DRIFT balance'));

    // Справжній дрейф (баланс 4000) ловиться і в базовій валюті.
    errSpy.mockClear();
    prisma.settlementAccount.findMany.mockResolvedValue([{ id: 'acc1', balance: 4000 }]);
    await processor.process(job);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('DRIFT balance'));
  });

  it('paidAmount drift (paidAmount≠Σpayment) → logger.error', async () => {
    prisma.invoice.findMany.mockResolvedValue([{ id: 'inv1', paidAmount: 50 }]);
    prisma.payment.groupBy.mockResolvedValue([{ invoiceId: 'inv1', _sum: { amount: 30 } }]);
    const errSpy = vi.spyOn(processor['logger'], 'error');
    await processor.process(job);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('DRIFT paidAmount'));
  });

  it('Bug #781: ручне закриття standalone-рахунку (paidAmount=amount, 0 Payment-рядків, дзеркальний settlement-PAYMENT) → 0 drift', async () => {
    // Bug #675-дизайн: manual →PAID standalone-рахунку виставляє paidAmount=amount і створює
    // settlement PAYMENT(documentType='Invoice', documentId=inv) — АЛЕ НЕ створює Payment-рядок.
    // Інваріант paidAmount == Σ Payment.amount тут хибний ЗА ПОБУДОВОЮ. Коректний інваріант
    // враховує дзеркальний PAYMENT. Без фіксу → фальшивий DRIFT paidAmount на КОЖЕН прогін.
    prisma.invoice.findMany.mockResolvedValue([{ id: 'inv1', paidAmount: 100 }]);
    prisma.payment.groupBy.mockResolvedValue([]); // жодного реального платежу
    prisma.settlementTransaction.groupBy.mockResolvedValue([
      // Дзеркальний PAYMENT ручного закриття — у леджері проти цього рахунку.
      { documentId: 'inv1', type: 'PAYMENT', _sum: { amount: 100 } },
    ]);
    const errSpy = vi.spyOn(processor['logger'], 'error');
    await processor.process(job);
    // MUTATION-VERIFY: прибрати врахування дзеркального PAYMENT → paidAmount=100 ≠ Σpayment=0 → DRIFT.
    expect(errSpy).not.toHaveBeenCalledWith(expect.stringContaining('DRIFT paidAmount'));
  });

  it('Bug #781: часткова реальна оплата + ручне дозакриття → 0 drift (Σ Payment + дзеркальний PAYMENT)', async () => {
    // Реальна часткова оплата 30 (Payment-рядок) + ручне →PAID дозакриває 70 дзеркальним PAYMENT.
    // paidAmount=100 == 30 (Payment) + 70 (mirror). Жоден компонент окремо не дорівнює paidAmount.
    prisma.invoice.findMany.mockResolvedValue([{ id: 'inv1', paidAmount: 100 }]);
    prisma.payment.groupBy.mockResolvedValue([{ invoiceId: 'inv1', _sum: { amount: 30 } }]);
    prisma.settlementTransaction.groupBy.mockResolvedValue([
      { documentId: 'inv1', type: 'PAYMENT', _sum: { amount: 70 } },
    ]);
    const errSpy = vi.spyOn(processor['logger'], 'error');
    await processor.process(job);
    expect(errSpy).not.toHaveBeenCalledWith(expect.stringContaining('DRIFT paidAmount'));
  });

  it('Bug #781: РЕАЛЬНИЙ paidAmount-дрейф усе ще ловиться (paidAmount > Σ Payment + mirror)', async () => {
    // Регресія-страховка: фікс НЕ має замаскувати справжній дрейф. paidAmount=100, але сума
    // реальних+дзеркальних = 60 → Δ=40 → DRIFT мусить лишитись.
    prisma.invoice.findMany.mockResolvedValue([{ id: 'inv1', paidAmount: 100 }]);
    prisma.payment.groupBy.mockResolvedValue([{ invoiceId: 'inv1', _sum: { amount: 30 } }]);
    prisma.settlementTransaction.groupBy.mockResolvedValue([
      { documentId: 'inv1', type: 'PAYMENT', _sum: { amount: 30 } },
    ]);
    const errSpy = vi.spyOn(processor['logger'], 'error');
    await processor.process(job);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('DRIFT paidAmount'));
  });

  it('keyset-пагінація: повний батч (=RECON_BATCH_SIZE) → другий findMany-виклик з cursor (немає silent truncation)', async () => {
    // Перший батч рівно RECON_BATCH_SIZE (1000) рядків → скан МУСИТЬ дозапросити наступну сторінку.
    // Якщо хтось відкотить пагінацію на одиничний findMany — 1001-й рядок з дрейфом лишиться непоміченим.
    const fullBatch = Array.from({ length: 1000 }, (_, i) => ({
      id: `inv-${i}`,
      paidAmount: 0,
    }));
    // Скан звірки 3 (усі рахунки) — окремо від скану виставлених рахунків наряду (звірка 5).
    const pages = [fullBatch, [{ id: 'inv-last', paidAmount: 0 }]]; // повна → дозапит; неповна → стоп
    prisma.invoice.findMany.mockImplementation((args: { where: Record<string, unknown> }) =>
      Promise.resolve(args.where.status ? [] : (pages.shift() ?? [])),
    );
    prisma.payment.groupBy.mockResolvedValue([]);
    await processor.process(job);
    const paidScan = prisma.invoice.findMany.mock.calls.filter(
      c => !(c[0] as { where: Record<string, unknown> }).where.status,
    );
    expect(paidScan).toHaveLength(2);
    // 2-й виклик має cursor+skip (keyset), а не повторний скан з початку.
    const secondCall = paidScan[1]![0] as { cursor?: unknown; skip?: number };
    expect(secondCall.cursor).toEqual({ id: 'inv-999' });
    expect(secondCall.skip).toBe(1);
  });

  // ── BR-INV-018: рахунок наряду — дзеркало наряду ──────────────────────────────────────────

  /** groupBy оплат: за рахунком і за нарядом — окремі набори. */
  const paymentsGrouped = (
    byInvoice: Array<{ invoiceId: string; amount: number }>,
    byWorkOrder: Array<{ workOrderId: string; amount: number }>,
  ) =>
    prisma.payment.groupBy.mockImplementation((args: { by: string[] }) =>
      Promise.resolve(
        args.by[0] === 'workOrderId'
          ? byWorkOrder.map(r => ({ workOrderId: r.workOrderId, _sum: { amount: r.amount } }))
          : byInvoice.map(r => ({ invoiceId: r.invoiceId, _sum: { amount: r.amount } })),
      ),
    );

  // guards: BR-INV-018
  it('рахунок наряду: очікуване = min(Σ оплат наряду, сума рахунку) — аванс до рахунку не дрейф', async () => {
    // Наряд сплачено 1000 (аванс 600 без рахунку + 400 з рахунком), рахунок на 1000 → сплачено 1000.
    prisma.invoice.findMany.mockResolvedValue([
      { id: 'inv1', paidAmount: 1000, workOrderId: 'wo1', status: 'PAID', amount: 1000 },
    ]);
    prisma.workOrder.findMany.mockResolvedValue([{ id: 'wo1', paidAmount: 1000 }]);
    paymentsGrouped([{ invoiceId: 'inv1', amount: 400 }], [{ workOrderId: 'wo1', amount: 1000 }]);
    const errSpy = vi.spyOn(processor['logger'], 'error');
    await processor.process(job);
    // MUTATION-VERIFY: рахувати рахунок наряду за Σ оплат з invoiceId (400) → DRIFT paidAmount.
    expect(errSpy).not.toHaveBeenCalled();
  });

  // guards: BR-INV-018
  it('рахунок наряду, сплачене наряду більше за суму рахунку → очікуване = сума рахунку', async () => {
    prisma.invoice.findMany.mockResolvedValue([
      { id: 'inv1', paidAmount: 800, workOrderId: 'wo1', status: 'PAID', amount: 800 },
    ]);
    prisma.workOrder.findMany.mockResolvedValue([{ id: 'wo1', paidAmount: 1000 }]);
    paymentsGrouped([], [{ workOrderId: 'wo1', amount: 1000 }]);
    const errSpy = vi.spyOn(processor['logger'], 'error');
    await processor.process(job);
    expect(errSpy).not.toHaveBeenCalled();
  });

  // guards: BR-INV-018
  it('рахунок наряду розійшовся з нарядом → DRIFT paidAmount (лог, не виняток)', async () => {
    prisma.invoice.findMany.mockResolvedValue([
      // Старий рахунок, закритий вручну без оплат: сплачено 1000, а оплат наряду немає.
      { id: 'inv1', paidAmount: 1000, workOrderId: 'wo1', status: 'PAID', amount: 1000 },
    ]);
    prisma.workOrder.findMany.mockResolvedValue([{ id: 'wo1', paidAmount: 0 }]);
    paymentsGrouped([], []);
    const errSpy = vi.spyOn(processor['logger'], 'error');
    await expect(processor.process(job)).resolves.toBeUndefined();
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('DRIFT paidAmount'));
  });

  // guards: BR-INV-018
  it('скасований рахунок наряду не звіряється — дзеркало його не чіпає', async () => {
    prisma.invoice.findMany.mockResolvedValue([
      { id: 'inv1', paidAmount: 300, workOrderId: 'wo1', status: 'CANCELLED', amount: 1000 },
    ]);
    prisma.workOrder.findMany.mockResolvedValue([{ id: 'wo1', paidAmount: 0 }]);
    paymentsGrouped([], []);
    const errSpy = vi.spyOn(processor['logger'], 'error');
    await processor.process(job);
    expect(errSpy).not.toHaveBeenCalled();
  });

  // guards: BR-INV-018
  it('наряд: paidAmount ≠ Σ оплат наряду → DRIFT workOrder.paidAmount; збіг → тиша', async () => {
    prisma.workOrder.findMany.mockResolvedValue([
      { id: 'wo1', paidAmount: 500 },
      { id: 'wo2', paidAmount: 300 },
    ]);
    paymentsGrouped([], [{ workOrderId: 'wo1', amount: 500 }]);
    const errSpy = vi.spyOn(processor['logger'], 'error');
    await processor.process(job);
    expect(errSpy).toHaveBeenCalledTimes(1);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('workOrder=wo2'));
    // Сторновані оплати не входять у Σ — фільтр у самому groupBy.
    const woGroup = prisma.payment.groupBy.mock.calls.find(
      c => (c[0] as { by: string[] }).by[0] === 'workOrderId',
    )![0] as { where: Record<string, unknown> };
    expect(woGroup.where).toEqual({ orgId: 'org-1', workOrderId: { not: null }, reversedAt: null });
  });

  // ── BR-INV-029/030 · BR-SETL-017: рахунки наряду іншим платникам ─────────────────────────

  /** Рахунок наряду wo1 (замовник cust, сума наряду 1000). */
  const woInvoice = (o: {
    id: string;
    counterpartyId: string;
    amount: number;
    paidAmount: number;
    status?: string;
  }) => ({
    status: 'SENT',
    ...o,
    workOrderId: 'wo1',
    workOrder: { counterpartyId: 'cust', totalAmount: 1000 },
  });

  // guards: BR-PAY-034, BR-INV-029
  it('сторонній рахунок звіряється з оплатами за ним, рахунок замовнику — з оплатами замовника', async () => {
    prisma.invoice.findMany.mockResolvedValue([
      woInvoice({
        id: 'ins',
        counterpartyId: 'insurer',
        amount: 700,
        paidAmount: 700,
        status: 'PAID',
      }),
      // Замовник сплатив 100 з франшизи 300: оплати страхової на його рахунок не лягають.
      woInvoice({
        id: 'cus',
        counterpartyId: 'cust',
        amount: 300,
        paidAmount: 100,
        status: 'PARTIALLY_PAID',
      }),
    ]);
    prisma.workOrder.findMany.mockResolvedValue([{ id: 'wo1', paidAmount: 800 }]);
    prisma.payment.groupBy.mockImplementation((args: { by: string[] }) =>
      Promise.resolve(
        args.by.length === 2
          ? [
              { workOrderId: 'wo1', counterpartyId: 'insurer', _sum: { amount: 700 } },
              { workOrderId: 'wo1', counterpartyId: 'cust', _sum: { amount: 100 } },
            ]
          : args.by[0] === 'workOrderId'
            ? [{ workOrderId: 'wo1', _sum: { amount: 800 } }]
            : [{ invoiceId: 'ins', _sum: { amount: 700 } }],
      ),
    );
    prisma.settlementAccount.findMany.mockResolvedValue([
      { id: 'acc-ins', counterpartyId: 'insurer' },
    ]);
    prisma.settlementTransaction.groupBy.mockImplementation((args: { by: string[] }) =>
      Promise.resolve(
        args.by[0] === 'documentId' && args.by[1] === 'settlementAccountId'
          ? [{ documentId: 'ins', settlementAccountId: 'acc-ins', _count: { id: 1 } }]
          : [],
      ),
    );
    const errSpy = vi.spyOn(processor['logger'], 'error');
    await processor.process(job);
    // MUTATION-VERIFY: рахунок замовнику за Σ оплат наряду (800 → min 300) чи за оплатами з
    // invoiceId (0) → DRIFT paidAmount invoice=cus.
    expect(errSpy).not.toHaveBeenCalled();
  });

  // guards: BR-SETL-017
  it('виставлений сторонній рахунок без CHARGE платника (або з двома) → DRIFT third-party invoice', async () => {
    prisma.invoice.findMany.mockImplementation((args: { where: Record<string, unknown> }) =>
      Promise.resolve(
        args.where.status
          ? [
              woInvoice({ id: 'ins1', counterpartyId: 'insurer', amount: 300, paidAmount: 0 }),
              woInvoice({ id: 'ins2', counterpartyId: 'insurer', amount: 200, paidAmount: 0 }),
              woInvoice({ id: 'ins3', counterpartyId: 'insurer', amount: 100, paidAmount: 0 }),
            ]
          : [],
      ),
    );
    prisma.settlementAccount.findMany.mockResolvedValue([
      { id: 'acc-ins', counterpartyId: 'insurer' },
    ]);
    prisma.settlementTransaction.groupBy.mockImplementation((args: { by: string[] }) =>
      Promise.resolve(
        args.by[1] === 'settlementAccountId'
          ? [
              { documentId: 'ins2', settlementAccountId: 'acc-ins', _count: { id: 2 } },
              { documentId: 'ins3', settlementAccountId: 'acc-ins', _count: { id: 1 } },
              // CHARGE за рахунком, але на рахунку ІНШОГО контрагента — не рахується.
              { documentId: 'ins1', settlementAccountId: 'acc-cust', _count: { id: 1 } },
            ]
          : [],
      ),
    );
    const errSpy = vi.spyOn(processor['logger'], 'error');
    await expect(processor.process(job)).resolves.toBeUndefined();
    const thirdPartyDrift = errSpy.mock.calls
      .map(c => String(c[0]))
      .filter(m => m.includes('DRIFT third-party invoice'));
    expect(thirdPartyDrift).toHaveLength(2);
    expect(thirdPartyDrift.join(' ')).toContain('invoice=ins1');
    expect(thirdPartyDrift.join(' ')).toContain('invoice=ins2');
  });

  // guards: BR-INV-030
  it('Σ виставлених рахунків наряду > суми наряду → DRIFT workOrder invoices (I1); рівно сума — тиша', async () => {
    const issued = (extra: number) => [
      woInvoice({ id: 'cus', counterpartyId: 'cust', amount: 300 + extra, paidAmount: 0 }),
      woInvoice({ id: 'ins', counterpartyId: 'insurer', amount: 700, paidAmount: 0 }),
    ];
    prisma.settlementAccount.findMany.mockResolvedValue([
      { id: 'acc-ins', counterpartyId: 'insurer' },
    ]);
    prisma.settlementTransaction.groupBy.mockImplementation((args: { by: string[] }) =>
      Promise.resolve(
        args.by[1] === 'settlementAccountId'
          ? [{ documentId: 'ins', settlementAccountId: 'acc-ins', _count: { id: 1 } }]
          : [],
      ),
    );
    const errSpy = vi.spyOn(processor['logger'], 'error');
    prisma.invoice.findMany.mockImplementation((args: { where: Record<string, unknown> }) =>
      Promise.resolve(args.where.status ? issued(0) : []),
    );
    await processor.process(job);
    expect(errSpy).not.toHaveBeenCalled();

    prisma.invoice.findMany.mockImplementation((args: { where: Record<string, unknown> }) =>
      Promise.resolve(args.where.status ? issued(0.5) : []),
    );
    await processor.process(job);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('DRIFT workOrder invoices'));
    // Скан бере лише виставлені рахунки наряду — чернетки й скасовані частку не займають.
    const issuedScan = prisma.invoice.findMany.mock.calls
      .map(c => (c[0] as { where: Record<string, unknown> }).where)
      .find(w => w.status)!;
    expect(issuedScan).toMatchObject({
      workOrderId: { not: null },
      status: { in: ['SENT', 'PARTIALLY_PAID', 'OVERDUE', 'PAID'] },
    });
  });

  it('READ-ONLY: жоден prisma-метод не є write (create/update/delete/upsert)', () => {
    // Структурна гарантія: processor тримає лише read-методи. Якщо хтось додасть write —
    // цей список треба свідомо оновити (сигнал у рев'ю).
    const writeMethods = ['create', 'update', 'updateMany', 'delete', 'deleteMany', 'upsert'];
    for (const model of Object.values(prisma)) {
      for (const w of writeMethods) {
        expect(model).not.toHaveProperty(w);
      }
    }
  });
});
