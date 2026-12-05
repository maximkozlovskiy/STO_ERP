import { Processor, OnWorkerEvent } from '@nestjs/bullmq';
import { Job } from 'bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { runWithTenant } from '../../common/tenant/tenant-context';
import { BALANCE_SIGN } from '../settlements/settlements.service';
import { ISSUED_INVOICE_STATUSES } from '../work-orders/work-order-payer-shares';
import { DeadLetterWorkerHost } from '../../modules/dead-letter/dead-letter-worker-host';
import { DeadLetterService } from '../../modules/dead-letter/dead-letter.service';

export interface ReconcileJob {
  orgId: string;
}

// Допуск для порівняння float-залишків (IEEE-754 дрейф) і копійок.
const QTY_EPSILON = 1e-6;
const MONEY_EPSILON = 0.01;

// Розмір keyset-батчу для base-entity сканів. Reconciliation має покрити ВСІ рядки орг
// (silent truncation = хибна впевненість «дрейфу немає»), тому замість `take: N` (що
// обрізав би скан) — keyset-пагінація по id (еталон forEachActiveOrg, Bug #107): пам'ять
// обмежена батчем, а покриття лишається повним навіть для великих орг.
const RECON_BATCH_SIZE = 1000;

/**
 * A3 — per-org звірка інваріантів на ЖИВІЙ БД (read-only, drift-detection). Інваріанти тримаються
 * за конструкцією у транзакціях (inventory/settlements/payments), але баг/ручний SQL/незакрита tx
 * можуть їх розсинхронити тихо. Цей джоб рахує агрегати й ЛОГУЄ розбіжність (logger.error) —
 * НЕ авто-виправляє (щоб самому не стати джерелом дрейфу). Оператор/розробник бачить у логах.
 *
 * 5 звірок:
 *   1. StockItem.quantity  vs  Σ StockBatch.remainingQty (той самий (good,warehouse)).
 *   2. SettlementAccount.balance  vs  Σ SettlementTransaction.(amountBase ?? amount) × BALANCE_SIGN[type].
 *   3. Invoice.paidAmount: рахунок без наряду — Σ Payment.amount(invoiceId) + Σ дзеркальний
 *      settlement-PAYMENT; активний рахунок наряду іншому платнику — min(Σ його оплат, amount);
 *      рахунку замовнику — min(сплачено замовником, amount) (BR-INV-018, BR-SETL-017).
 *   4. WorkOrder.paidAmount  vs  Σ Payment.amount(workOrderId) (BR-INV-018).
 *   5. Рахунки наряду (BR-SETL-017): виставлений рахунок іншому платнику має рівно один `CHARGE`
 *      платника (документ `Invoice`); Σ виставлених рахунків наряду ≤ суми наряду (I1, BR-INV-030).
 */
@Injectable()
@Processor('reconciliation', { concurrency: 1 })
export class ReconciliationProcessor extends DeadLetterWorkerHost {
  private readonly logger = new Logger(ReconciliationProcessor.name);

  async process(job: Job<ReconcileJob>): Promise<void> {
    return runWithTenant({ orgId: job.data.orgId }, async () => {
      const { orgId } = job.data;
      const paidByWorkOrder = await this.sumPaymentsByWorkOrder(orgId);
      const [stockDrift, balanceDrift, paidDrift, woPaidDrift, woInvoiceDrift] = await Promise.all([
        this.checkStock(orgId),
        this.checkBalances(orgId),
        this.checkInvoicePaid(orgId),
        this.checkWorkOrderPaid(orgId, paidByWorkOrder),
        this.checkWorkOrderInvoices(orgId),
      ]);
      const total = stockDrift + balanceDrift + paidDrift + woPaidDrift + woInvoiceDrift;
      if (total === 0) {
        this.logger.log(`Reconciliation org=${orgId}: інваріанти консистентні (0 розбіжностей)`);
      } else {
        this.logger.warn(
          `Reconciliation org=${orgId}: знайдено ${total} розбіжностей (stock=${stockDrift}, balance=${balanceDrift}, paid=${paidDrift}, woPaid=${woPaidDrift}, woInvoices=${woInvoiceDrift}) — див. error-логи вище`,
        );
      }
    });
  }

  constructor(
    private readonly prisma: PrismaService,
    deadLetter: DeadLetterService,
  ) {
    super(deadLetter);
  }

  /** StockItem.quantity vs Σ активних StockBatch.remainingQty по (good, warehouse). */
  private async checkStock(orgId: string): Promise<number> {
    // groupBy — SQL-side агрегат (обмежений к-стю distinct (good,warehouse)), не raw-scan → без пагінації.
    const batches = await this.prisma.stockBatch.groupBy({
      by: ['goodId', 'warehouseId'],
      where: { orgId, isActive: true },
      _sum: { remainingQty: true },
    });
    const batchSum = new Map<string, number>();
    for (const b of batches) {
      batchSum.set(`${b.goodId}:${b.warehouseId}`, b._sum.remainingQty ?? 0);
    }
    let drift = 0;
    // Keyset-пагінований скан StockItem — повне покриття без завантаження всіх рядків у пам'ять.
    let cursor: string | undefined;
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const items = await this.prisma.stockItem.findMany({
        where: { orgId, deletedAt: null },
        select: { id: true, goodId: true, warehouseId: true, quantity: true },
        orderBy: { id: 'asc' },
        take: RECON_BATCH_SIZE,
        ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
      });
      if (items.length === 0) break;
      for (const it of items) {
        const expected = batchSum.get(`${it.goodId}:${it.warehouseId}`) ?? 0;
        if (Math.abs(it.quantity - expected) > QTY_EPSILON) {
          drift++;
          this.logger.error(
            `DRIFT stock org=${orgId} good=${it.goodId} wh=${it.warehouseId}: StockItem.quantity=${it.quantity} ≠ Σbatch=${expected} (Δ=${it.quantity - expected})`,
          );
        }
      }
      cursor = items[items.length - 1].id;
      if (items.length < RECON_BATCH_SIZE) break;
    }
    return drift;
  }

  /**
   * SettlementAccount.balance vs Σ SettlementTransaction × BALANCE_SIGN у БАЗОВІЙ валюті.
   * Баланс зводиться від `amountBase` (мультивалюта, Фаза 2), а історичні рядки без нього — від
   * `amount` (до мультивалюти amount = base). Сума `amount` валютних транзакцій давала хибний
   * DRIFT на кожен прогін — так само рахує `SettlementsAccountService.signedDeltaAfter`.
   */
  private async checkBalances(orgId: string): Promise<number> {
    // groupBy — SQL-side агрегат (обмежений к-стю (account,type) пар), не raw-scan → без пагінації.
    const [withBase, legacy] = await Promise.all([
      this.prisma.settlementTransaction.groupBy({
        by: ['settlementAccountId', 'type'],
        where: { orgId, amountBase: { not: null } },
        _sum: { amountBase: true },
      }),
      this.prisma.settlementTransaction.groupBy({
        by: ['settlementAccountId', 'type'],
        where: { orgId, amountBase: null },
        _sum: { amount: true },
      }),
    ]);
    // Σ по акаунту з урахуванням знака типу.
    const expectedByAccount = new Map<string, number>();
    const add = (accountId: string, signed: number) =>
      expectedByAccount.set(accountId, (expectedByAccount.get(accountId) ?? 0) + signed);
    for (const t of withBase)
      add(t.settlementAccountId, BALANCE_SIGN[t.type] * Number(t._sum.amountBase ?? 0));
    for (const t of legacy)
      add(t.settlementAccountId, BALANCE_SIGN[t.type] * Number(t._sum.amount ?? 0));
    let drift = 0;
    // Keyset-пагінований скан SettlementAccount (append-only, без soft-delete) — повне покриття.
    let cursor: string | undefined;
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const accounts = await this.prisma.settlementAccount.findMany({
        where: { orgId },
        select: { id: true, balance: true },
        orderBy: { id: 'asc' },
        take: RECON_BATCH_SIZE,
        ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
      });
      if (accounts.length === 0) break;
      for (const acc of accounts) {
        const expected = expectedByAccount.get(acc.id) ?? 0;
        const actual = Number(acc.balance);
        if (Math.abs(actual - expected) > MONEY_EPSILON) {
          drift++;
          this.logger.error(
            `DRIFT balance org=${orgId} account=${acc.id}: balance=${actual} ≠ Σtx×sign=${expected} (Δ=${actual - expected})`,
          );
        }
      }
      cursor = accounts[accounts.length - 1].id;
      if (accounts.length < RECON_BATCH_SIZE) break;
    }
    return drift;
  }

  /**
   * Invoice.paidAmount vs Σ Payment.amount(invoiceId) + Σ дзеркальний settlement-PAYMENT.
   * Сторнована оплата (`reversedAt`, BR-CASH-024) не входить: сторно вже зменшило paidAmount.
   *
   * Bug #781: paidAmount зростає ДВОМА шляхами, не одним:
   *   (1) реальна оплата (payments-модуль) → Payment-рядок (invoiceId) + інкремент paidAmount;
   *   (2) ручне →PAID standalone-рахунку (Bug #675) → paidAmount=amount + settlement
   *       PAYMENT(documentType='Invoice', documentId=inv) БЕЗ Payment-рядка.
   * Інваріант `paidAmount == Σ Payment.amount` ловив би (2) як фальшивий дрейф на КОЖЕН прогін
   * (operator чує «вовки!» і перестає довіряти детектору). Коректний інваріант додає дзеркальний
   * PAYMENT з леджера. Решта settlement-проводок (CHARGE/FX/реальні оплати з documentType='Payment')
   * сюди не входять — беремо лише PAYMENT проти самого рахунку.
   */
  private async checkInvoicePaid(orgId: string): Promise<number> {
    // Payment — append-only (без deletedAt): усі рядки враховуються. groupBy — SQL-side
    // агрегат (обмежений к-стю invoiceId з платежами), не raw-scan → без пагінації.
    const [payments, mirrorPayments, paidByWorkOrderPayer] = await Promise.all([
      this.prisma.payment.groupBy({
        by: ['invoiceId'],
        where: { orgId, invoiceId: { not: null }, reversedAt: null },
        _sum: { amount: true },
      }),
      // Дзеркальні PAYMENT ручного закриття: settlement-проводка проти самого рахунку
      // (documentType='Invoice'), якій НЕ відповідає Payment-рядок. documentId = invoice.id.
      this.prisma.settlementTransaction.groupBy({
        by: ['documentId'],
        where: { orgId, type: 'PAYMENT', documentType: 'Invoice', documentId: { not: null } },
        _sum: { amount: true },
      }),
      // BR-PAY-034: сплачене наряду за платником — «сплачено замовником» для рахунку замовнику.
      // Не замовник платить за нарядом лише через свій рахунок (BR-PAY-016), тож оплати замовника —
      // це сплачене наряду без оплат рахунків іншим платникам (`workOrderPayerSharesInTx`).
      this.prisma.payment.groupBy({
        by: ['workOrderId', 'counterpartyId'],
        where: { orgId, workOrderId: { not: null }, reversedAt: null },
        _sum: { amount: true },
      }),
    ]);
    const paidByPayer = new Map<string, number>();
    for (const p of paidByWorkOrderPayer) {
      if (p.workOrderId)
        paidByPayer.set(`${p.workOrderId}|${p.counterpartyId}`, Number(p._sum.amount ?? 0));
    }
    const paidByInvoice = new Map<string, number>();
    for (const p of payments) {
      if (p.invoiceId) paidByInvoice.set(p.invoiceId, Number(p._sum.amount ?? 0));
    }
    for (const m of mirrorPayments) {
      if (m.documentId) {
        paidByInvoice.set(
          m.documentId,
          (paidByInvoice.get(m.documentId) ?? 0) + Number(m._sum.amount ?? 0),
        );
      }
    }
    let drift = 0;
    // Keyset-пагінований скан Invoice — повне покриття без завантаження всіх рядків у пам'ять.
    let cursor: string | undefined;
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const invoices = await this.prisma.invoice.findMany({
        where: { orgId, deletedAt: null },
        select: {
          id: true,
          paidAmount: true,
          workOrderId: true,
          status: true,
          amount: true,
          counterpartyId: true,
          workOrder: { select: { counterpartyId: true } },
        },
        orderBy: { id: 'asc' },
        take: RECON_BATCH_SIZE,
        ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
      });
      if (invoices.length === 0) break;
      for (const inv of invoices) {
        // BR-INV-018: скасований рахунок наряду дзеркало не чіпає — інваріанту для нього немає.
        if (inv.workOrderId && inv.status === 'CANCELLED') continue;
        // Рахунок наряду іншому платнику — його власні оплати; рахунку замовнику — оплати замовника.
        const thirdParty = !!inv.workOrder && inv.counterpartyId !== inv.workOrder.counterpartyId;
        const expected = !inv.workOrderId
          ? (paidByInvoice.get(inv.id) ?? 0)
          : Math.min(
              thirdParty
                ? (paidByInvoice.get(inv.id) ?? 0)
                : (paidByPayer.get(`${inv.workOrderId}|${inv.counterpartyId}`) ?? 0),
              Number(inv.amount),
            );
        const actual = Number(inv.paidAmount);
        if (Math.abs(actual - expected) > MONEY_EPSILON) {
          drift++;
          this.logger.error(
            inv.workOrderId
              ? `DRIFT paidAmount org=${orgId} invoice=${inv.id} (наряд ${inv.workOrderId}${thirdParty ? ', інший платник' : ''}): paidAmount=${actual} ≠ min(Σ оплат платника, сума)=${expected} (Δ=${actual - expected})`
              : `DRIFT paidAmount org=${orgId} invoice=${inv.id}: paidAmount=${actual} ≠ Σ(Payment+дзеркальний)=${expected} (Δ=${actual - expected})`,
          );
        }
      }
      cursor = invoices[invoices.length - 1].id;
      if (invoices.length < RECON_BATCH_SIZE) break;
    }
    return drift;
  }

  /**
   * BR-SETL-017 / BR-INV-030: виставлений рахунок наряду іншому платнику має рівно один `CHARGE`
   * платника (документ `Invoice`), а Σ виставлених рахунків наряду не перевищує суми наряду (I1).
   * Рахунок іншому платнику, виставлений до 2026-12-05 без `CHARGE`, тут теж розбіжність — у лог.
   */
  private async checkWorkOrderInvoices(orgId: string): Promise<number> {
    let drift = 0;
    const issuedByWorkOrder = new Map<string, { issued: number; total: number }>();
    let cursor: string | undefined;
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const invoices = await this.prisma.invoice.findMany({
        where: {
          orgId,
          deletedAt: null,
          workOrderId: { not: null },
          status: { in: [...ISSUED_INVOICE_STATUSES] },
        },
        select: {
          id: true,
          amount: true,
          counterpartyId: true,
          workOrderId: true,
          workOrder: { select: { counterpartyId: true, totalAmount: true } },
        },
        orderBy: { id: 'asc' },
        take: RECON_BATCH_SIZE,
        ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
      });
      if (invoices.length === 0) break;
      const thirdParty: Array<{ id: string; payerId: string }> = [];
      for (const inv of invoices) {
        if (!inv.workOrderId || !inv.workOrder) continue;
        const acc = issuedByWorkOrder.get(inv.workOrderId) ?? {
          issued: 0,
          total: Number(inv.workOrder.totalAmount),
        };
        acc.issued += Number(inv.amount);
        issuedByWorkOrder.set(inv.workOrderId, acc);
        if (inv.counterpartyId !== inv.workOrder.counterpartyId)
          thirdParty.push({ id: inv.id, payerId: inv.counterpartyId });
      }
      drift += await this.checkThirdPartyCharges(orgId, thirdParty);
      cursor = invoices[invoices.length - 1].id;
      if (invoices.length < RECON_BATCH_SIZE) break;
    }
    for (const [workOrderId, { issued, total }] of issuedByWorkOrder) {
      if (issued > total + MONEY_EPSILON) {
        drift++;
        this.logger.error(
          `DRIFT workOrder invoices org=${orgId} workOrder=${workOrderId}: Σ виставлених рахунків=${issued} > сума наряду=${total}`,
        );
      }
    }
    return drift;
  }

  /** Рівно один `CHARGE` платника на кожен виставлений рахунок іншому платнику (одна пачка). */
  private async checkThirdPartyCharges(
    orgId: string,
    invoices: ReadonlyArray<{ id: string; payerId: string }>,
  ): Promise<number> {
    if (invoices.length === 0) return 0;
    const payerIds = [...new Set(invoices.map(i => i.payerId))];
    const [charges, accounts] = await Promise.all([
      this.prisma.settlementTransaction.groupBy({
        by: ['documentId', 'settlementAccountId'],
        where: {
          orgId,
          type: 'CHARGE',
          documentType: 'Invoice',
          documentId: { in: invoices.map(i => i.id) },
        },
        _count: { id: true },
      }),
      this.prisma.settlementAccount.findMany({
        where: { orgId, counterpartyId: { in: payerIds } },
        select: { id: true, counterpartyId: true },
        // Рахунок на контрагента — один (`counterpartyId @unique`), тож не більше платників пачки.
        take: payerIds.length,
      }),
    ]);
    const accountOf = new Map(accounts.map(a => [a.counterpartyId, a.id]));
    // Пачка — до RECON_BATCH_SIZE рахунків: індекс замість перебору всіх груп на кожен рахунок.
    const chargeCount = new Map<string, number>();
    for (const c of charges) {
      const key = `${c.documentId}|${c.settlementAccountId}`;
      chargeCount.set(key, (chargeCount.get(key) ?? 0) + (c._count?.id ?? 0));
    }
    let drift = 0;
    for (const inv of invoices) {
      const accountId = accountOf.get(inv.payerId);
      const count = accountId ? (chargeCount.get(`${inv.id}|${accountId}`) ?? 0) : 0;
      if (count !== 1) {
        drift++;
        this.logger.error(
          `DRIFT third-party invoice org=${orgId} invoice=${inv.id}: CHARGE платника=${count} ≠ 1`,
        );
      }
    }
    return drift;
  }

  /** Σ оплат за нарядом без сторно (BR-CASH-024) — звірка 4. */
  private async sumPaymentsByWorkOrder(orgId: string): Promise<Map<string, number>> {
    // groupBy — SQL-side агрегат (обмежений к-стю нарядів з оплатами), не raw-scan → без пагінації.
    const rows = await this.prisma.payment.groupBy({
      by: ['workOrderId'],
      where: { orgId, workOrderId: { not: null }, reversedAt: null },
      _sum: { amount: true },
    });
    const byWorkOrder = new Map<string, number>();
    for (const r of rows) {
      if (r.workOrderId) byWorkOrder.set(r.workOrderId, Number(r._sum.amount ?? 0));
    }
    return byWorkOrder;
  }

  /**
   * WorkOrder.paidAmount vs Σ Payment.amount(workOrderId) без сторно (BR-INV-018). Наряд, у якого
   * оплат немає, очікує 0. Старі оплати рахунків наряду без `workOrderId` (до бекфілу) дають тут
   * розбіжність — це запис у лог, як і будь-який дрейф, а не виняток.
   */
  private async checkWorkOrderPaid(
    orgId: string,
    paidByWorkOrder: ReadonlyMap<string, number>,
  ): Promise<number> {
    let drift = 0;
    let cursor: string | undefined;
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const orders = await this.prisma.workOrder.findMany({
        where: { orgId, deletedAt: null },
        select: { id: true, paidAmount: true },
        orderBy: { id: 'asc' },
        take: RECON_BATCH_SIZE,
        ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
      });
      if (orders.length === 0) break;
      for (const wo of orders) {
        const expected = paidByWorkOrder.get(wo.id) ?? 0;
        const actual = Number(wo.paidAmount);
        if (Math.abs(actual - expected) > MONEY_EPSILON) {
          drift++;
          this.logger.error(
            `DRIFT workOrder.paidAmount org=${orgId} workOrder=${wo.id}: paidAmount=${actual} ≠ Σ оплат наряду=${expected} (Δ=${actual - expected})`,
          );
        }
      }
      cursor = orders[orders.length - 1].id;
      if (orders.length < RECON_BATCH_SIZE) break;
    }
    return drift;
  }

  // Централізований DLQ: терминальний провал → DeadLetterJob (аудит стеку, backend #2).
  @OnWorkerEvent('failed')
  onFailed(job: Job, err: Error): Promise<void> {
    return this.deadLetterOnFailed(job, err);
  }
}
