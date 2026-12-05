/**
 * Рахунок наряду іншому платнику (страховій) — модель «два рахунки» (рішення власника 2026-10-30,
 * 2026-12-05; TECH-DEBT (б) №52).
 *
 *   BR-INV-029 — сторонній рахунок: платник ≠ замовник наряду; один активний рахунок на пару (наряд,
 *                платник); лише наряд у базовій валюті; рахунок наряду — лише з наряду;
 *   BR-INV-030 — межі сум: (I3) сторонній ∈ (0, частка замовника] і не більше несплаченої частки;
 *                (I1) при виставленні Σ виставлених рахунків наряду ≤ суми наряду;
 *   BR-INV-031 — виставлення стороннього переносить борг на платника, скасування — повертає; сплачений
 *                платником сторонній рахунок не скасувати;
 *   BR-SETL-017 — проводки перенесення: CHARGE платнику + CREDIT_NOTE замовнику; повернення —
 *                CREDIT_NOTE платнику + CREDIT_NOTE_CANCEL замовнику.
 *
 * Наряд, рахунки, рядки, оплати, рахунки розрахунків і журнал — таблиці в пам'яті (`memoryTable`):
 * `where` (зокрема фільтр через зв'язок `account`) і CAS виконуються по-справжньому; фейковий
 * `createTransaction` веде баланси зі знаками BALANCE_SIGN.
 */
import { describe, it, expect, vi } from 'vitest';
import { translateError } from '@sto/shared';
import { InvoicesService } from './invoices.service';
import { exchangeRatesMock } from './invoices.spec-fixture';
import { returnDebtToCustomerInTx } from './third-party-invoice-debt';
import { memoryTable, type MemRow } from '../cash/cash.spec-fixture';

const ORG = 'org-1';
const WO = 'wo-1';
const CUST = 'cust-1';
const INS = 'ins-1';
const INS2 = 'ins-2';
const SUP = 'sup-1';

const SIGN: Record<string, number> = {
  CHARGE: 1,
  CREDIT_NOTE: -1,
  CREDIT_NOTE_CANCEL: 1,
  PAYMENT: -1,
};
const cents = (v: number) => Math.round(v * 100) / 100;
const err = (key: string, params?: Record<string, string>) =>
  translateError(key as never, 'uk', params);

interface HarnessOpts {
  wo?: MemRow;
  invoices?: MemRow[];
  lines?: MemRow[];
  payments?: MemRow[];
  /** Борг наряду замовнику (CHARGE при «Виконано») — за замовчуванням уся сума наряду. */
  woCharge?: number;
}

function makeHarness(opts: HarnessOpts = {}) {
  const woRow: MemRow = {
    id: WO,
    orgId: ORG,
    deletedAt: null,
    number: 'НРД-1',
    status: 'COMPLETED',
    counterpartyId: CUST,
    currencyId: null,
    totalNet: 1000,
    totalAmount: 1000,
    paidAmount: 0,
    syncVersion: 1,
    lines: [{ workId: 'w-1', price: 1000, normoHours: 1, actualHours: null, work: { name: 'Р' } }],
    parts: [],
    ...opts.wo,
  };
  const workOrder = memoryTable([woRow]);
  const counterparty = memoryTable([
    {
      id: CUST,
      orgId: ORG,
      deletedAt: null,
      type: 'CLIENT',
      firstName: 'Іван',
      lastName: 'Клієнт',
    },
    { id: INS, orgId: ORG, deletedAt: null, type: 'CLIENT', companyName: 'Страхова' },
    { id: INS2, orgId: ORG, deletedAt: null, type: 'CLIENT', companyName: 'Друга страхова' },
    { id: SUP, orgId: ORG, deletedAt: null, type: 'SUPPLIER', companyName: 'Постачальник' },
  ]);
  const lineRows: MemRow[] = opts.lines ?? [];
  const invoiceLine = {
    ...memoryTable(lineRows),
    // Рядки рахунку видаляються фізично (без deletedAt) — «Оновити з наряду».
    deleteMany: vi.fn((args: { where: { invoiceId: string } }) => {
      const kept = lineRows.filter(l => l.invoiceId !== args.where.invoiceId);
      const count = lineRows.length - kept.length;
      lineRows.splice(0, lineRows.length, ...kept);
      return Promise.resolve({ count });
    }),
  };
  const invoiceDefaults = () => ({
    orgId: ORG,
    workOrderId: WO,
    invoiceType: 'STANDARD',
    notes: null,
    amount: 0,
    paidAmount: 0,
    currencyId: null,
    deletedAt: null,
    dueDate: null,
    documentDate: new Date('2026-12-05'),
    totalWithoutVat: 0,
    totalVat: 0,
    totalWithVat: 0,
    totalAmountBase: null,
    rateUsed: null,
    createdAt: new Date('2026-12-05'),
    updatedAt: new Date('2026-12-05'),
  });
  const invoice = memoryTable(
    (opts.invoices ?? []).map((r, i) => ({
      ...invoiceDefaults(),
      number: `INV-${i}`,
      createdAt: new Date(`2026-12-0${i + 1}`),
      ...r,
    })),
    invoiceDefaults,
    {
      _count: row => ({ lines: lineRows.filter(l => l.invoiceId === row.id).length }),
      lines: row => lineRows.filter(l => l.invoiceId === row.id),
      workOrder: row =>
        row.workOrderId === WO
          ? {
              number: woRow.number,
              counterpartyId: woRow.counterpartyId,
              currencyId: woRow.currencyId,
            }
          : null,
      counterparty: row => counterparty.rows.find(c => c.id === row.counterpartyId) ?? null,
      currency: () => null,
    },
  );
  const payment = memoryTable(
    (opts.payments ?? []).map(p => ({ orgId: ORG, workOrderId: WO, reversedAt: null, ...p })),
  );
  const settlementAccount = memoryTable([]);
  const settlementTransaction = memoryTable([], () => ({}), {
    account: row => settlementAccount.rows.find(a => a.id === row.settlementAccountId) ?? null,
  });

  let txSeq = 0;
  const createTransaction = vi.fn(
    (
      orgId: string,
      dto: {
        counterpartyId: string;
        type: string;
        amount: number;
        currencyId?: string;
        conversion?: { rateUsed: number; amountBase: number };
        documentType?: string;
        documentId?: string;
      },
    ) => {
      let acc = settlementAccount.rows.find(a => a.counterpartyId === dto.counterpartyId);
      if (!acc) {
        acc = {
          id: `acc-${dto.counterpartyId}`,
          orgId,
          counterpartyId: dto.counterpartyId,
          balance: 0,
        };
        settlementAccount.rows.push(acc);
      }
      acc.balance = cents(Number(acc.balance) + (SIGN[dto.type] ?? 0) * dto.amount);
      txSeq += 1;
      settlementTransaction.rows.push({
        id: `st-${txSeq}`,
        orgId,
        settlementAccountId: acc.id,
        type: dto.type,
        amount: dto.amount,
        currencyId: dto.currencyId ?? null,
        amountBase: dto.conversion?.amountBase ?? dto.amount,
        rateUsed: dto.conversion?.rateUsed ?? 1,
        documentType: dto.documentType ?? null,
        documentId: dto.documentId ?? null,
        createdAt: new Date(2026, 11, 5, 0, 0, txSeq),
      });
      return Promise.resolve({});
    },
  );
  const settlements = { createTransaction };
  // Борг наряду замовнику (CHARGE при «Виконано», BR-WO-…): точка відліку балансів.
  void createTransaction(ORG, {
    counterpartyId: CUST,
    type: 'CHARGE',
    amount: opts.woCharge ?? Number(woRow.totalAmount),
    documentType: 'WorkOrder',
    documentId: WO,
  });
  createTransaction.mockClear();

  const prisma: Record<string, unknown> = {
    workOrder,
    counterparty,
    invoice,
    invoiceLine,
    payment,
    settlementAccount,
    settlementTransaction,
    domainEvent: memoryTable([]),
    good: memoryTable([]),
    work: memoryTable([]),
    goodUoM: memoryTable([]),
  };
  prisma.$transaction = vi.fn((cb: (tx: unknown) => Promise<unknown>) => cb(prisma));
  prisma.$queryRaw = vi.fn().mockResolvedValue([]);
  let numberSeq = 0;
  const exchangeRates = exchangeRatesMock().useValue;
  const service = new InvoicesService(
    prisma as never,
    { next: vi.fn(() => Promise.resolve(`INV-N${++numberSeq}`)) } as never,
    null as never, // pdf
    settlements as never,
    {
      getDefaultVatRate: vi.fn().mockResolvedValue({ vatMode: 'NONE', vatRate: 0 }),
      getTaxRates: vi.fn().mockResolvedValue([]),
      getOrganisationSettings: vi.fn().mockResolvedValue({ invoiceDueDays: 7 }),
    } as never,
    { record: vi.fn().mockResolvedValue(undefined) } as never,
    exchangeRates as never,
    null as never, // orgPrintInfo
  );
  const balance = (cp: string) =>
    Number(settlementAccount.rows.find(a => a.counterpartyId === cp)?.balance ?? 0);
  return {
    service,
    prisma,
    woRow,
    invoice,
    invoiceLine,
    payment,
    settlementTransaction,
    createTransaction,
    exchangeRates,
    balance,
  };
}

/** Рядок рахунку (BR-INV-023: без рядків рахунок не виставляється). */
const line = (invoiceId: string) => ({ id: `line-${invoiceId}`, orgId: ORG, invoiceId });

// ── BR-INV-029: рахунок наряду іншому платнику ───────────────────────────────────────────────

describe('InvoicesService — рахунок наряду іншому платнику (BR-INV-029)', () => {
  // guards: BR-INV-029
  it('часткова сума страховій → чернетка на платника з одним рядком «Частка за нарядом»', async () => {
    const h = makeHarness();

    const dto = await h.service.createFromWorkOrder(ORG, WO, 'u', {
      payerCounterpartyId: INS,
      amount: 700,
    });

    expect(dto).toMatchObject({ status: 'DRAFT', amount: 700, counterpartyId: INS });
    expect(h.invoice.rows).toHaveLength(1);
    expect(h.invoice.rows[0]).toMatchObject({ counterpartyId: INS, workOrderId: WO, amount: 700 });
    expect(h.invoiceLine.rows).toEqual([
      expect.objectContaining({
        description: 'Частка за нарядом № НРД-1',
        quantity: 1,
        priceWithVat: 700,
      }),
    ]);
    // Чернетка борг не переносить (BR-INV-031) і частку замовника не займає (BR-INV-030).
    expect(h.createTransaction).not.toHaveBeenCalled();
  });

  // guards: BR-INV-029
  it('сума не задана → залишок частки замовника (наряд 1000, замовник сплатив 200 → 800)', async () => {
    const h = makeHarness({
      wo: { paidAmount: 200 },
      payments: [{ id: 'p1', amount: 200, counterpartyId: CUST }],
    });

    const dto = await h.service.createFromWorkOrder(ORG, WO, 'u', { payerCounterpartyId: INS });

    expect(dto.amount).toBe(800);
  });

  // guards: BR-INV-029
  it('другий активний рахунок тому самому платнику → 400 activeExistsForPayer; іншому платнику — можна', async () => {
    const h = makeHarness({
      invoices: [{ id: 'ins-inv', counterpartyId: INS, status: 'DRAFT', amount: 300 }],
    });

    await expect(
      h.service.createFromWorkOrder(ORG, WO, 'u', { payerCounterpartyId: INS, amount: 100 }),
    ).rejects.toThrow(err('err.invoice.activeExistsForPayer'));
    const other = await h.service.createFromWorkOrder(ORG, WO, 'u', {
      payerCounterpartyId: INS2,
      amount: 200,
    });
    expect(other.counterpartyId).toBe(INS2);
    // Скасований рахунок платника не заважає новому.
    h.invoice.rows[0]!.status = 'CANCELLED';
    await expect(
      h.service.createFromWorkOrder(ORG, WO, 'u', { payerCounterpartyId: INS, amount: 100 }),
    ).resolves.toMatchObject({ counterpartyId: INS });
  });

  // guards: BR-INV-029
  it('валютний наряд → 400 thirdPartyBaseCurrencyOnly, рахунку немає', async () => {
    const h = makeHarness({ wo: { currencyId: 'usd' } });

    await expect(
      h.service.createFromWorkOrder(ORG, WO, 'u', { payerCounterpartyId: INS, amount: 100 }),
    ).rejects.toThrow(err('err.invoice.thirdPartyBaseCurrencyOnly'));
    expect(h.invoice.rows).toHaveLength(0);
  });

  // guards: BR-INV-029
  it('платник — постачальник (BR-CP-001) → 400, рахунку немає', async () => {
    const h = makeHarness();

    await expect(
      h.service.createFromWorkOrder(ORG, WO, 'u', { payerCounterpartyId: SUP, amount: 100 }),
    ).rejects.toThrow();
    expect(h.invoice.rows).toHaveLength(0);
  });

  // guards: BR-INV-029
  it('рахунок замовнику після виставленого стороннього — на франшизу (1000 − 700 = 300)', async () => {
    const h = makeHarness({
      invoices: [{ id: 'ins-inv', counterpartyId: INS, status: 'SENT', amount: 700 }],
    });

    const dto = await h.service.createFromWorkOrder(ORG, WO, 'u');

    expect(dto).toMatchObject({ counterpartyId: CUST, amount: 300 });
    expect(h.invoiceLine.rows).toEqual([
      expect.objectContaining({ description: 'Частка за нарядом № НРД-1', priceWithVat: 300 }),
    ]);
  });

  // guards: BR-INV-029
  it('чернетка стороннього частку замовника не зменшує — рахунок замовнику на всю суму рядками наряду', async () => {
    const h = makeHarness({
      invoices: [{ id: 'ins-inv', counterpartyId: INS, status: 'DRAFT', amount: 700 }],
    });

    const dto = await h.service.createFromWorkOrder(ORG, WO, 'u');

    expect(dto.amount).toBe(1000);
    expect(h.invoiceLine.rows).toEqual([expect.objectContaining({ description: 'Р' })]);
  });

  // guards: BR-INV-029
  it('«Оновити з наряду» — лише рахунок замовника і на франшизу; рахунок страхової не чіпається', async () => {
    const h = makeHarness({
      invoices: [
        { id: 'ins-inv', counterpartyId: INS, status: 'SENT', amount: 700 },
        { id: 'cust-inv', counterpartyId: CUST, status: 'DRAFT', amount: 1000 },
      ],
      lines: [
        { ...line('ins-inv'), priceWithVat: 700 },
        { ...line('cust-inv'), priceWithVat: 1000 },
      ],
    });

    const dto = await h.service.refreshFromWorkOrder(ORG, WO);

    expect(dto).toMatchObject({ id: 'cust-inv', amount: 300 });
    expect(h.invoiceLine.rows.map(l => [l.invoiceId, l.priceWithVat])).toEqual([
      ['ins-inv', 700],
      ['cust-inv', 300],
    ]);
    expect(h.invoice.rows.find(r => r.id === 'ins-inv')).toMatchObject({ amount: 700 });
  });

  // guards: BR-INV-029
  it('сторонні виставлено на всю суму наряду → рахунок замовнику 400 nothingToInvoice', async () => {
    const h = makeHarness({
      invoices: [{ id: 'ins-inv', counterpartyId: INS, status: 'SENT', amount: 1000 }],
    });

    await expect(h.service.createFromWorkOrder(ORG, WO, 'u')).rejects.toThrow(
      err('err.invoice.nothingToInvoice'),
    );
  });

  // guards: BR-INV-029
  it('ручний рахунок із workOrderId → 400 workOrderInvoiceFromWorkOrder (лише «з наряду»)', async () => {
    const h = makeHarness();

    await expect(
      h.service.create(ORG, { counterpartyId: INS, workOrderId: WO, amount: 100 } as never, 'u'),
    ).rejects.toThrow(err('err.invoice.workOrderInvoiceFromWorkOrder'));
    expect(h.invoice.rows).toHaveLength(0);
  });

  // guards: BR-INV-029
  it('/all: рахунок замовника першим, сторонні з позначкою; частки наряду; скасовані не показуються', async () => {
    const h = makeHarness({
      wo: { paidAmount: 900 },
      invoices: [
        { id: 'ins-inv', counterpartyId: INS, status: 'PAID', amount: 700, paidAmount: 700 },
        { id: 'old', counterpartyId: INS2, status: 'CANCELLED', amount: 100 },
        {
          id: 'cust-inv',
          counterpartyId: CUST,
          status: 'PARTIALLY_PAID',
          amount: 300,
          paidAmount: 200,
        },
      ],
      payments: [
        { id: 'p1', amount: 700, counterpartyId: INS, invoiceId: 'ins-inv' },
        { id: 'p2', amount: 200, counterpartyId: CUST, invoiceId: 'cust-inv' },
      ],
    });

    const res = await h.service.findAllByWorkOrder(ORG, WO);

    expect(res.items.map(i => [i.id, i.isThirdParty, i.counterpartyName])).toEqual([
      ['cust-inv', false, 'Клієнт Іван'],
      ['ins-inv', true, 'Страхова'],
    ]);
    expect(res).toMatchObject({ customerShare: 300, customerPaid: 200, thirdPartyIssued: 700 });
  });

  // guards: BR-INV-029
  it('/all для чужого чи видаленого наряду → 404', async () => {
    const h = makeHarness({ wo: { deletedAt: new Date() } });

    await expect(h.service.findAllByWorkOrder(ORG, WO)).rejects.toThrow(
      err('err.invoice.workOrderNotFound'),
    );
  });
});

// ── BR-INV-030: межі сум (I3, I1) ───────────────────────────────────────────────────────────

describe('InvoicesService — межі сум рахунків наряду (BR-INV-030)', () => {
  // guards: BR-INV-030
  it.each([[0], [-5], [1000.01]])(
    'сторонній на %d при частці замовника 1000 → 400 thirdPartyAmountInvalid',
    async amount => {
      const h = makeHarness();

      await expect(
        h.service.createFromWorkOrder(ORG, WO, 'u', { payerCounterpartyId: INS, amount }),
      ).rejects.toThrow(err('err.invoice.thirdPartyAmountInvalid', { remaining: '1000.00' }));
      expect(h.invoice.rows).toHaveLength(0);
    },
  );

  // guards: BR-INV-030
  it('замовник уже сплатив 500 з 1000 → страховій 700 не можна (customerAlreadyPaid), 500 — можна', async () => {
    const h = makeHarness({
      wo: { paidAmount: 500 },
      payments: [{ id: 'p1', amount: 500, counterpartyId: CUST }],
    });

    await expect(
      h.service.createFromWorkOrder(ORG, WO, 'u', { payerCounterpartyId: INS, amount: 700 }),
    ).rejects.toThrow(err('err.invoice.customerAlreadyPaid', { customerPaid: '500.00' }));
    await expect(
      h.service.createFromWorkOrder(ORG, WO, 'u', { payerCounterpartyId: INS, amount: 500 }),
    ).resolves.toMatchObject({ amount: 500 });
  });

  // guards: BR-INV-030
  it('дві чернетки страховим по 700 — можна; виставити другу після першої → 400 thirdPartyAmountInvalid', async () => {
    const h = makeHarness({
      invoices: [
        { id: 'a', counterpartyId: INS, status: 'DRAFT', amount: 700 },
        { id: 'b', counterpartyId: INS2, status: 'DRAFT', amount: 700 },
      ],
      lines: [line('a'), line('b')],
    });

    await h.service.transition(ORG, 'a', 'SENT' as never, 'u');
    await expect(h.service.transition(ORG, 'b', 'SENT' as never, 'u')).rejects.toThrow(
      err('err.invoice.thirdPartyAmountInvalid', { remaining: '300.00' }),
    );
    expect(h.invoice.rows.find(r => r.id === 'b')).toMatchObject({ status: 'DRAFT' });
  });

  // guards: BR-INV-030
  it('I1: виставлений рахунок замовнику на 1000 + сторонній 300 → виставлення 400 exceedsWorkOrderTotal', async () => {
    const h = makeHarness({
      invoices: [
        { id: 'cust-inv', counterpartyId: CUST, status: 'SENT', amount: 1000 },
        { id: 'ins-inv', counterpartyId: INS, status: 'DRAFT', amount: 300 },
      ],
      lines: [line('ins-inv')],
    });

    await expect(h.service.transition(ORG, 'ins-inv', 'SENT' as never, 'u')).rejects.toThrow(
      err('err.invoice.exceedsWorkOrderTotal', { total: '1000.00' }),
    );
    expect(h.createTransaction).not.toHaveBeenCalled();
  });

  // guards: BR-INV-030
  it('I1 і для рахунку замовнику: чернетка 1000 при виставленому сторонньому 700 → 400', async () => {
    const h = makeHarness({
      invoices: [
        { id: 'ins-inv', counterpartyId: INS, status: 'SENT', amount: 700 },
        { id: 'cust-inv', counterpartyId: CUST, status: 'DRAFT', amount: 1000 },
      ],
      lines: [line('cust-inv')],
    });

    await expect(h.service.transition(ORG, 'cust-inv', 'SENT' as never, 'u')).rejects.toThrow(
      err('err.invoice.exceedsWorkOrderTotal', { total: '1000.00' }),
    );
  });

  // guards: BR-INV-030
  it('зміна платника чернетки: є оплата → 400 payerChangeHasPayments; на зайнятого платника → activeExistsForPayer', async () => {
    const h = makeHarness({
      invoices: [
        { id: 'cust-inv', counterpartyId: CUST, status: 'DRAFT', amount: 300 },
        { id: 'ins-inv', counterpartyId: INS, status: 'DRAFT', amount: 700 },
      ],
      payments: [{ id: 'p1', amount: 100, counterpartyId: CUST, invoiceId: 'cust-inv' }],
      wo: { paidAmount: 100 },
    });

    await expect(h.service.update(ORG, 'cust-inv', { counterpartyId: INS2 })).rejects.toThrow(
      err('err.invoice.payerChangeHasPayments'),
    );
    await expect(h.service.update(ORG, 'ins-inv', { counterpartyId: CUST })).rejects.toThrow(
      err('err.invoice.activeExists'),
    );
    await expect(h.service.update(ORG, 'ins-inv', { counterpartyId: INS2 })).resolves.toMatchObject(
      { counterpartyId: INS2 },
    );
  });
});

// ── BR-INV-031 · BR-SETL-017: перенесення й повернення боргу ─────────────────────────────────

describe('InvoicesService — борг на платнику рахунку (BR-INV-031, BR-SETL-017)', () => {
  const issuedPair = () =>
    makeHarness({
      invoices: [{ id: 'ins-inv', counterpartyId: INS, status: 'DRAFT', amount: 700 }],
      lines: [line('ins-inv')],
    });

  // guards: BR-INV-031, BR-SETL-017
  it('виставлення стороннього: CHARGE страховій 700 + CREDIT_NOTE замовнику 700 (документ — рахунок)', async () => {
    const h = issuedPair();

    await h.service.transition(ORG, 'ins-inv', 'SENT' as never, 'u');

    expect(
      h.settlementTransaction.rows.slice(1).map(r => [r.settlementAccountId, r.type, r.amount]),
    ).toEqual([
      [`acc-${INS}`, 'CHARGE', 700],
      [`acc-${CUST}`, 'CREDIT_NOTE', 700],
    ]);
    expect(
      h.settlementTransaction.rows
        .slice(1)
        .every(
          r => r.documentType === 'Invoice' && r.documentId === 'ins-inv' && r.amountBase === 700,
        ),
    ).toBe(true);
    expect(h.balance(CUST)).toBe(300);
    expect(h.balance(INS)).toBe(700);
  });

  // guards: BR-INV-031, BR-SETL-017
  it('скасування виставленого без оплат: CREDIT_NOTE страховій + CREDIT_NOTE_CANCEL замовнику — борг повертається', async () => {
    const h = issuedPair();
    await h.service.transition(ORG, 'ins-inv', 'SENT' as never, 'u');

    await h.service.transition(ORG, 'ins-inv', 'CANCELLED' as never, 'u');

    expect(h.settlementTransaction.rows.slice(3).map(r => [r.settlementAccountId, r.type])).toEqual(
      [
        [`acc-${INS}`, 'CREDIT_NOTE'],
        [`acc-${CUST}`, 'CREDIT_NOTE_CANCEL'],
      ],
    );
    expect(h.balance(CUST)).toBe(1000);
    expect(h.balance(INS)).toBe(0);
  });

  // guards: BR-INV-031
  it('скасування стороннього, за яким платник уже платив → 400 thirdPartyPaidCannotCancel, проводок немає', async () => {
    const h = makeHarness({
      wo: { paidAmount: 100 },
      invoices: [
        {
          id: 'ins-inv',
          counterpartyId: INS,
          status: 'PARTIALLY_PAID',
          amount: 700,
          paidAmount: 100,
        },
      ],
      payments: [{ id: 'p1', amount: 100, counterpartyId: INS, invoiceId: 'ins-inv' }],
    });

    await expect(h.service.transition(ORG, 'ins-inv', 'CANCELLED' as never, 'u')).rejects.toThrow(
      err('err.invoice.thirdPartyPaidCannotCancel'),
    );
    expect(h.createTransaction).not.toHaveBeenCalled();
    expect(h.invoice.rows[0]).toMatchObject({ status: 'PARTIALLY_PAID' });
  });

  // guards: BR-INV-031 (Bug #1078)
  it('скасування виставленого стороннього, коли рахунок замовнику на франшизу виставлено → 400, проводок немає', async () => {
    const h = makeHarness({
      invoices: [
        { id: 'ins-inv', counterpartyId: INS, status: 'DRAFT', amount: 700 },
        { id: 'cust-inv', counterpartyId: CUST, status: 'SENT', amount: 300 },
      ],
      lines: [line('ins-inv')],
    });
    await h.service.transition(ORG, 'ins-inv', 'SENT' as never, 'u');
    h.createTransaction.mockClear();

    await expect(h.service.transition(ORG, 'ins-inv', 'CANCELLED' as never, 'u')).rejects.toThrow(
      err('err.invoice.customerInvoiceIssuedCannotCancelThirdParty'),
    );
    expect(h.createTransaction).not.toHaveBeenCalled();
    expect(h.invoice.rows.find(r => r.id === 'ins-inv')).toMatchObject({ status: 'SENT' });
  });

  // guards: BR-INV-031 (Bug #1081)
  it('рахунок замовнику вже оплачено → 400 з вказівкою спершу сторнувати його оплату', async () => {
    const h = makeHarness({
      wo: { paidAmount: 300 },
      invoices: [
        { id: 'ins-inv', counterpartyId: INS, status: 'DRAFT', amount: 700 },
        { id: 'cust-inv', counterpartyId: CUST, status: 'PAID', amount: 300, paidAmount: 300 },
      ],
      payments: [{ id: 'p1', amount: 300, counterpartyId: CUST, invoiceId: 'cust-inv' }],
      lines: [line('ins-inv')],
    });
    await h.service.transition(ORG, 'ins-inv', 'SENT' as never, 'u');
    h.createTransaction.mockClear();

    await expect(h.service.transition(ORG, 'ins-inv', 'CANCELLED' as never, 'u')).rejects.toThrow(
      err('err.invoice.customerInvoicePaidCannotCancelThirdParty'),
    );
    expect(h.createTransaction).not.toHaveBeenCalled();
  });

  // guards: BR-INV-031 (Bug #1078)
  it('рахунок замовнику — чернетка: виставлений сторонній скасовується, борг повертається', async () => {
    const h = makeHarness({
      invoices: [
        { id: 'ins-inv', counterpartyId: INS, status: 'DRAFT', amount: 700 },
        { id: 'cust-inv', counterpartyId: CUST, status: 'DRAFT', amount: 300 },
      ],
      lines: [line('ins-inv')],
    });
    await h.service.transition(ORG, 'ins-inv', 'SENT' as never, 'u');

    await h.service.transition(ORG, 'ins-inv', 'CANCELLED' as never, 'u');

    expect(h.invoice.rows.find(r => r.id === 'ins-inv')).toMatchObject({ status: 'CANCELLED' });
    expect(h.balance(CUST)).toBe(1000);
    expect(h.balance(INS)).toBe(0);
  });

  // guards: BR-INV-031
  it('скасування чернетки стороннього — без проводок (борг ще не переносили)', async () => {
    const h = issuedPair();

    await h.service.transition(ORG, 'ins-inv', 'CANCELLED' as never, 'u');

    expect(h.createTransaction).not.toHaveBeenCalled();
    expect(h.balance(CUST)).toBe(1000);
  });

  // guards: BR-SETL-017
  it('виставлений до 2026-12-05 без CHARGE платника → скасування без проводок', async () => {
    const h = makeHarness({
      invoices: [{ id: 'ins-inv', counterpartyId: INS, status: 'SENT', amount: 700 }],
    });

    await h.service.transition(ORG, 'ins-inv', 'CANCELLED' as never, 'u');

    expect(h.createTransaction).not.toHaveBeenCalled();
  });

  // guards: BR-SETL-010, BR-INV-031
  it('CAS виставлення програв → 400, боргу на платника не переносить', async () => {
    const h = issuedPair();
    h.invoice.updateMany.mockResolvedValueOnce({ count: 0 });

    await expect(h.service.transition(ORG, 'ins-inv', 'SENT' as never, 'u')).rejects.toThrow(
      err('err.invoice.statusChanged'),
    );
    expect(h.createTransaction).not.toHaveBeenCalled();
  });

  // guards: BR-INV-031, BR-SETL-017
  it('суму чернетки змінили між читанням і виставленням → 400 statusChanged, борг на стару суму не переноситься', async () => {
    const h = issuedPair();
    const row = h.invoice.rows.find(r => r.id === 'ins-inv')!;
    // Паралельний PATCH суми встиг між перевіркою до транзакції і CAS-переходом.
    vi.mocked(
      h.prisma.$transaction as (cb: (tx: unknown) => Promise<unknown>) => Promise<unknown>,
    ).mockImplementationOnce(cb => {
      row.amount = 900;
      return cb(h.prisma);
    });

    await expect(h.service.transition(ORG, 'ins-inv', 'SENT' as never, 'u')).rejects.toThrow(
      err('err.invoice.statusChanged'),
    );
    expect(row.status).toBe('DRAFT');
    expect(h.createTransaction).not.toHaveBeenCalled();
  });

  // guards: BR-INV-029, BR-INV-031
  it('зміна платника чернетки, яку тим часом виставили → 400, платник і проводки лишаються за старим', async () => {
    const h = issuedPair();
    const row = h.invoice.rows.find(r => r.id === 'ins-inv')!;
    // Перевірка до транзакції бачила «Чернетку»; виставлення закомітилось до блокування наряду.
    vi.mocked(
      h.prisma.$transaction as (cb: (tx: unknown) => Promise<unknown>) => Promise<unknown>,
    ).mockImplementationOnce(cb => {
      row.status = 'SENT';
      return cb(h.prisma);
    });

    await expect(h.service.update(ORG, 'ins-inv', { counterpartyId: INS2 })).rejects.toThrow(
      err('err.invoice.onlyDraftEditable'),
    );
    expect(row.counterpartyId).toBe(INS);
  });

  // guards: BR-SETL-010, BR-SETL-017
  it('повернення боргу вдруге (CREDIT_NOTE платника вже є) → нових проводок немає', async () => {
    const h = issuedPair();
    await h.service.transition(ORG, 'ins-inv', 'SENT' as never, 'u');
    const input = { invoiceId: 'ins-inv', payerId: INS, customerId: CUST, currencyId: null };
    const settlements = { createTransaction: h.createTransaction };

    await expect(
      returnDebtToCustomerInTx(h.prisma as never, settlements as never, ORG, input),
    ).resolves.toBe(true);
    const after = h.settlementTransaction.rows.length;
    await expect(
      returnDebtToCustomerInTx(h.prisma as never, settlements as never, ORG, input),
    ).resolves.toBe(false);

    expect(h.settlementTransaction.rows).toHaveLength(after);
    expect(h.balance(CUST)).toBe(1000);
    expect(h.balance(INS)).toBe(0);
  });

  // guards: BR-SETL-017
  it('повернення дзеркалить CHARGE платника за цим рахунком, а не інший його борг', async () => {
    const h = issuedPair();
    await h.service.transition(ORG, 'ins-inv', 'SENT' as never, 'u');
    // Інший борг страхової (свій наряд) — не цей документ.
    await h.createTransaction(ORG, {
      counterpartyId: INS,
      type: 'CHARGE',
      amount: 5000,
      documentType: 'WorkOrder',
      documentId: 'wo-insurer-own',
    });

    await h.service.transition(ORG, 'ins-inv', 'CANCELLED' as never, 'u');

    const back = h.settlementTransaction.rows.filter(r => r.type === 'CREDIT_NOTE_CANCEL');
    expect(back).toEqual([expect.objectContaining({ amount: 700, documentId: 'ins-inv' })]);
    expect(h.balance(INS)).toBe(5000);
  });
});
