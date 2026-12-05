import { InvoiceStatus, type Prisma } from '@prisma/client';
import { money, moneyFromDecimal } from '../../common/utils/money';

/**
 * BR-INV-029: частки платників наряду — одне місце правди для рахунку, оплати, дзеркала й звірки.
 *
 *   сторонній рахунок — рахунок наряду, чий платник (`counterpartyId`) не замовник наряду;
 *   TPI — Σ сум сторонніх рахунків у «Виставлено» / «Частково оплачено» / «Прострочено» / «Оплачено»;
 *   частка замовника = сума наряду − TPI;
 *   сплачено стороннім — Σ несторнованих оплат з `invoiceId` стороннього рахунку;
 *   сплачено замовником = `wo.paidAmount` − сплачено стороннім.
 *
 * Чернетки сторонніх рахунків частку замовника не зменшують — лише виставлені (BR-INV-030).
 */
export const ISSUED_INVOICE_STATUSES: readonly InvoiceStatus[] = [
  InvoiceStatus.SENT,
  InvoiceStatus.PARTIALLY_PAID,
  InvoiceStatus.OVERDUE,
  InvoiceStatus.PAID,
];

export function isIssuedInvoiceStatus(status: InvoiceStatus): boolean {
  return ISSUED_INVOICE_STATUSES.includes(status);
}

/** Активний (не скасований, не видалений) рахунок наряду, як його бачать частки. */
export interface PayerShareInvoice {
  id: string;
  counterpartyId: string;
  status: InvoiceStatus;
  amount: number;
  paidAmount: number;
  dueDate: Date | null;
  /** Прочитані значення — для CAS запису дзеркала (той самий тип, що в рядку). */
  rawAmount: Prisma.Decimal | number;
  rawPaidAmount: Prisma.Decimal | number;
  /** Платник не замовник наряду. */
  thirdParty: boolean;
  /** Сторонньому — Σ несторнованих оплат з його `invoiceId`; рахунку замовнику — 0. */
  paidByPayer: number;
}

export interface WorkOrderPayerShares {
  customerId: string;
  currencyId: string | null;
  total: number;
  paid: number;
  invoices: PayerShareInvoice[];
  /** TPI — Σ виставлених сторонніх рахунків. */
  thirdPartyIssued: number;
  customerShare: number;
  thirdPartyPaid: number;
  customerPaid: number;
}

interface InvoiceRow {
  id: string;
  counterpartyId: string;
  status: InvoiceStatus;
  amount: Prisma.Decimal | number;
  paidAmount: Prisma.Decimal | number;
  dueDate: Date | null;
}

/**
 * Чиста частина: частки за нарядом, його рахунками (будь-якого статусу, невидаленими) і оплатами
 * сторонніх рахунків. `paidByInvoice` — Σ несторнованих оплат за id стороннього рахунку (зокрема
 * скасованого: оплату, що лишилась за ним, рахуємо стороннім, а не замовником).
 */
export function computePayerShares(
  wo: {
    counterpartyId: string;
    currencyId: string | null;
    totalAmount: Prisma.Decimal | number;
    paidAmount: Prisma.Decimal | number;
  },
  invoices: readonly InvoiceRow[],
  paidByInvoice: ReadonlyMap<string, number>,
): WorkOrderPayerShares {
  const total = moneyFromDecimal(wo.totalAmount);
  const paid = moneyFromDecimal(wo.paidAmount);
  let thirdPartyIssued = 0;
  let thirdPartyPaid = 0;
  const active: PayerShareInvoice[] = [];
  for (const inv of invoices) {
    const thirdParty = inv.counterpartyId !== wo.counterpartyId;
    const paidByPayer = thirdParty ? money(paidByInvoice.get(inv.id) ?? 0) : 0;
    thirdPartyPaid += paidByPayer;
    if (inv.status === InvoiceStatus.CANCELLED) continue;
    const amount = moneyFromDecimal(inv.amount);
    if (thirdParty && isIssuedInvoiceStatus(inv.status)) thirdPartyIssued += amount;
    active.push({
      id: inv.id,
      counterpartyId: inv.counterpartyId,
      status: inv.status,
      amount,
      paidAmount: moneyFromDecimal(inv.paidAmount),
      dueDate: inv.dueDate,
      rawAmount: inv.amount,
      rawPaidAmount: inv.paidAmount,
      thirdParty,
      paidByPayer,
    });
  }
  thirdPartyIssued = money(thirdPartyIssued);
  thirdPartyPaid = money(thirdPartyPaid);
  return {
    customerId: wo.counterpartyId,
    currencyId: wo.currencyId,
    total,
    paid,
    invoices: active,
    thirdPartyIssued,
    customerShare: money(total - thirdPartyIssued),
    thirdPartyPaid,
    customerPaid: money(Math.max(0, paid - thirdPartyPaid)),
  };
}

/**
 * Частки наряду, прочитані в транзакції викликача (`null` — наряду немає). Рядок наряду викликач
 * блокує раніше (оплата, створення й переходи рахунку наряду) — порядок «наряд → рахунок».
 */
export async function workOrderPayerSharesInTx(
  tx: Prisma.TransactionClient,
  orgId: string,
  workOrderId: string,
): Promise<WorkOrderPayerShares | null> {
  const [wo, invoices] = await Promise.all([
    tx.workOrder.findFirst({
      where: { id: workOrderId, orgId, deletedAt: null },
      select: { counterpartyId: true, currencyId: true, totalAmount: true, paidAmount: true },
    }),
    tx.invoice.findMany({
      where: { orgId, workOrderId, deletedAt: null },
      select: {
        id: true,
        counterpartyId: true,
        status: true,
        amount: true,
        paidAmount: true,
        dueDate: true,
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: 200,
    }),
  ]);
  if (!wo) return null;
  const thirdPartyIds = invoices.filter(i => i.counterpartyId !== wo.counterpartyId).map(i => i.id);
  const paidByInvoice = new Map<string, number>();
  if (thirdPartyIds.length > 0) {
    const rows = await tx.payment.groupBy({
      by: ['invoiceId'],
      where: { orgId, invoiceId: { in: thirdPartyIds }, reversedAt: null },
      _sum: { amount: true },
    });
    for (const r of rows) {
      if (r.invoiceId) paidByInvoice.set(r.invoiceId, moneyFromDecimal(r._sum.amount ?? 0));
    }
  }
  return computePayerShares(wo, invoices, paidByInvoice);
}
