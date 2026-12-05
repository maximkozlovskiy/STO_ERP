/**
 * BR-WO-043 — скасування наряду повертає замовнику борг, перенесений на інших платників (страхову):
 * для кожного виставленого рахунку іншому платнику — платнику `CREDIT_NOTE`, замовнику
 * `CREDIT_NOTE_CANCEL` (BR-SETL-017), до скасування рахунків наряду і `returnPartsAndCredit`.
 * Після скасування баланс і замовника, і страхової — нуль.
 *
 * Частина 1 — справжній `WorkOrdersService` над таблицями в пам'яті (`planningHarness`): порядок
 * кроків транзакції скасування. Частина 2 — справжній `WorkOrderStockEffectsService` над таблицями
 * рахунків і журналу: які рахунки повертають борг і з якими проводками.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  NOW,
  ORG,
  OTHER_ORG,
  WO_ID,
  planningHarness,
  woRow,
} from './work-orders.planning.spec-fixture';
import { WorkOrderStockEffectsService } from './work-order-stock-effects.service';
import { memoryTable, type MemRow } from '../cash/cash.spec-fixture';

describe('WorkOrdersService.transition → «Скасовано»: борг інших платників (BR-WO-043)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // guards: BR-WO-043
  it.each(['COMPLETED', 'INVOICED'])(
    '%s → «Скасовано»: борг повертається в транзакції скасування — до рахунків і сторно боргу наряду',
    async status => {
      const h = planningHarness({
        workOrders: [woRow({ status, paidAmount: 0 })],
        invoices: [
          { id: 'ins-inv', orgId: ORG, workOrderId: WO_ID, status: 'SENT', deletedAt: null },
        ],
      });
      // Як Prisma: прочитаний рядок — копія, а не живий рядок таблиці.
      const read = h.workOrder.findFirst.getMockImplementation()!;
      h.workOrder.findFirst.mockImplementation(async (args?: unknown) => {
        const row = await read(args as never);
        return row && { ...row };
      });

      await h.service.transition(ORG, WO_ID, 'CANCELLED' as never, 'u');

      const back = h.stockEffects.returnThirdPartyInvoiceDebt;
      expect(back).toHaveBeenCalledTimes(1);
      const [orgId, wo, userId, tx] = back.mock.calls[0]! as unknown[];
      expect([orgId, userId, tx]).toEqual([ORG, 'u', expect.anything()]);
      expect(wo).toMatchObject({ id: WO_ID, counterpartyId: woRow().counterpartyId });
      // Спершу борг платникам, потім скасування рахунків (інакше «виставлених» уже не знайти) і
      // сторно боргу наряду замовнику.
      const cancelInvoices = h.invoice.updateMany.mock.invocationCallOrder[0]!;
      expect(back.mock.invocationCallOrder[0]!).toBeLessThan(cancelInvoices);
      expect(back.mock.invocationCallOrder[0]!).toBeLessThan(
        h.stockEffects.returnPartsAndCredit.mock.invocationCallOrder[0]!,
      );
    },
  );

  // guards: BR-WO-043, BR-WO-014
  it('сплачений наряд не скасовується — борг платникам не повертається', async () => {
    const h = planningHarness({ workOrders: [woRow({ status: 'INVOICED', paidAmount: 700 })] });

    await expect(h.service.transition(ORG, WO_ID, 'CANCELLED' as never, 'u')).rejects.toThrow();

    expect(h.stockEffects.returnThirdPartyInvoiceDebt).not.toHaveBeenCalled();
  });
});

describe('WorkOrderStockEffectsService.returnThirdPartyInvoiceDebt (BR-WO-043, BR-SETL-017)', () => {
  const WO = 'wo-1';
  const CUST = 'cust-1';
  const INS = 'ins-1';
  const INS2 = 'ins-2';
  const SIGN: Record<string, number> = { CHARGE: 1, CREDIT_NOTE: -1, CREDIT_NOTE_CANCEL: 1 };

  function harness(invoices: MemRow[]) {
    const invoice = memoryTable(
      invoices.map(i => ({ orgId: ORG, workOrderId: WO, deletedAt: null, currencyId: null, ...i })),
    );
    const settlementAccount = memoryTable([]);
    const settlementTransaction = memoryTable([], () => ({}), {
      account: row => settlementAccount.rows.find(a => a.id === row.settlementAccountId) ?? null,
    });
    const createTransaction = vi.fn(
      (orgId: string, dto: { counterpartyId: string; type: string; amount: number } & MemRow) => {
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
        acc.balance = Number(acc.balance) + (SIGN[dto.type] ?? 0) * dto.amount;
        settlementTransaction.rows.push({
          id: `st-${settlementTransaction.rows.length + 1}`,
          orgId,
          settlementAccountId: acc.id,
          type: dto.type,
          amount: dto.amount,
          amountBase: dto.amount,
          rateUsed: 1,
          currencyId: null,
          documentType: dto.documentType ?? null,
          documentId: dto.documentId ?? null,
          createdAt: new Date(2026, 11, 5, 0, 0, settlementTransaction.rows.length),
        });
        return Promise.resolve({});
      },
    );
    const tx = { invoice, settlementAccount, settlementTransaction };
    const service = new WorkOrderStockEffectsService(
      tx as never,
      null as never,
      { createTransaction } as never,
      null as never,
      null as never,
    );
    const balance = (cp: string) =>
      Number(settlementAccount.rows.find(a => a.counterpartyId === cp)?.balance ?? 0);
    /** Стан після «Виконано» (CHARGE наряду 1000) і виставлення рахунку платнику на `amount`. */
    const issueTo = async (invoiceId: string, payerId: string, amount: number) => {
      const doc = { documentType: 'Invoice', documentId: invoiceId };
      await createTransaction(ORG, { counterpartyId: payerId, type: 'CHARGE', amount, ...doc });
      await createTransaction(ORG, { counterpartyId: CUST, type: 'CREDIT_NOTE', amount, ...doc });
    };
    return { service, tx, createTransaction, balance, issueTo, settlementTransaction };
  }

  // guards: BR-WO-043, BR-SETL-017
  it('два виставлені рахунки страховим → обом CREDIT_NOTE, замовнику CREDIT_NOTE_CANCEL; разом зі сторно наряду — нулі', async () => {
    const h = harness([
      { id: 'a', counterpartyId: INS, status: 'SENT' },
      { id: 'b', counterpartyId: INS2, status: 'OVERDUE' },
    ]);
    await h.createTransaction(ORG, { counterpartyId: CUST, type: 'CHARGE', amount: 1000 });
    await h.issueTo('a', INS, 600);
    await h.issueTo('b', INS2, 300);
    expect([h.balance(CUST), h.balance(INS), h.balance(INS2)]).toEqual([100, 600, 300]);

    await h.service.returnThirdPartyInvoiceDebt(
      ORG,
      { id: WO, counterpartyId: CUST },
      'u',
      h.tx as never,
    );
    // Далі returnPartsAndCredit — CREDIT_NOTE замовнику на всю суму наряду.
    await h.createTransaction(ORG, { counterpartyId: CUST, type: 'CREDIT_NOTE', amount: 1000 });

    expect([h.balance(CUST), h.balance(INS), h.balance(INS2)]).toEqual([0, 0, 0]);
  });

  // guards: BR-WO-043
  it('не чіпає: чернетку, скасований, рахунок замовнику, рахунок іншого наряду й іншої організації', async () => {
    const h = harness([
      { id: 'draft', counterpartyId: INS, status: 'DRAFT' },
      { id: 'cancelled', counterpartyId: INS, status: 'CANCELLED' },
      { id: 'cust-inv', counterpartyId: CUST, status: 'SENT' },
      { id: 'other-wo', counterpartyId: INS, status: 'SENT', workOrderId: 'wo-2' },
      { id: 'foreign', counterpartyId: INS, status: 'SENT', orgId: OTHER_ORG },
      { id: 'deleted', counterpartyId: INS, status: 'SENT', deletedAt: new Date() },
    ]);
    for (const id of ['draft', 'cancelled', 'other-wo', 'foreign', 'deleted']) {
      await h.issueTo(id, INS, 100);
    }
    // Рахунок замовнику з CHARGE за ним (старі дані) — це не борг іншого платника.
    await h.createTransaction(ORG, {
      counterpartyId: CUST,
      type: 'CHARGE',
      amount: 100,
      documentType: 'Invoice',
      documentId: 'cust-inv',
    });
    h.createTransaction.mockClear();

    await h.service.returnThirdPartyInvoiceDebt(
      ORG,
      { id: WO, counterpartyId: CUST },
      'u',
      h.tx as never,
    );

    expect(h.createTransaction).not.toHaveBeenCalled();
  });
});
