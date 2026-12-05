import { BadRequestException } from '@nestjs/common';
import { InvoiceStatus, type Prisma } from '@prisma/client';
import { translateError } from '@sto/shared';
import { getLocale } from '../../common/tenant/tenant-context';
import { money } from '../../common/utils/money';
import { workOrderPayerSharesInTx } from '../work-orders/work-order-payer-shares';
import { recordDocumentEvent } from '../automation/record-document-event';
import { invoiceStatusForPaid } from './invoice-paid-status';

// Статуси, які дзеркало перераховує за сплаченим. DRAFT показує сплачене й лишається DRAFT, доки
// його не сплачено повністю (тоді — «Оплачено», BR-INV-032); CANCELLED — не активний рахунок, його
// дзеркало не чіпає (BR-INV-018).
const MIRRORED_STATUSES: ReadonlySet<InvoiceStatus> = new Set([
  InvoiceStatus.SENT,
  InvoiceStatus.PARTIALLY_PAID,
  InvoiceStatus.OVERDUE,
  InvoiceStatus.PAID,
]);

// Скільки разів перечитати рахунок, якщо його змінили між читанням і записом (паралельний
// перерахунок / відправка). Кожна спроба — CAS; після останньої — 400 «повторіть».
const MAX_ATTEMPTS = 3;

/**
 * Статус рахунку наряду за сплаченим (BR-INV-018). Чиста функція — її ж перевіряють спеки.
 * SENT / PARTIALLY_PAID / OVERDUE / PAID → за `invoiceStatusForPaid` (BR-INV-025: прострочений
 * несплачений чи частково сплачений — одразу «Прострочено»). DRAFT, сплачений повністю, →
 * «Оплачено» (BR-INV-032: до сплати по ньому нічого, «Чернетка» вводила в оману); частково — лишається
 * DRAFT. CANCELLED не змінюється.
 */
export function mirroredInvoiceStatus(
  status: InvoiceStatus,
  amount: number,
  paid: number,
  dueDate?: Date | null,
  today?: Date,
): InvoiceStatus {
  if (status === InvoiceStatus.DRAFT) {
    return amount > 0 && paid >= amount - 1e-9 ? InvoiceStatus.PAID : InvoiceStatus.DRAFT;
  }
  if (!MIRRORED_STATUSES.has(status)) return status;
  return invoiceStatusForPaid(status, amount, paid, dueDate, today);
}

/**
 * BR-INV-018 / BR-PAY-034: рахунки наряду — дзеркало оплат наряду. Кожен активний (не скасований, не
 * видалений) рахунок наряду отримує своє сплачене і статус за `mirroredInvoiceStatus`:
 *   рахунок іншому платнику (BR-INV-031) — `min(Σ несторнованих оплат з його invoiceId, сума)`;
 *   рахунок замовнику — `min(сплачено замовником, сума)` (`workOrderPayerSharesInTx`); без сторонніх
 *   рахунків це `min(сплачено наряду, сума)`, як і раніше.
 * Викликати в ТІЙ САМІЙ транзакції після кожної зміни `paidAmount` наряду (оплата, сторно) і після
 * зміни суми чи статусу рахунку наряду (створення, оновлення з наряду, перерахунок, відправка).
 *
 * Запис — CAS за прочитаними статусом, сумою і сплаченим (він же блокує рядок рахунку): паралельна
 * зміна рахунку → перечитати й порахувати заново. Рядок наряду викликач блокує раніше (оплата,
 * сторно, створення рахунку) — порядок блокувань «наряд → рахунок» той самий, що в оплаті.
 * Нічого не пише, якщо рахунків немає або вони вже збігаються з оплатами. Зміна статусу рахунку —
 * подія outbox у тій самій транзакції (BR-AUT-060); зміна лише «сплачено» подією не є.
 *
 * `promotePaidDraft` (BR-INV-032): повністю сплачена чернетка → «Оплачено» — лише коли змінились
 * ГРОШІ чи рахунок створено / оновлено з наряду цілком (оплата, сторно, створення, оновлення з
 * наряду). Правка рядків і суми чернетки статус не міняє: картка зберігає рядки кількома запитами,
 * і проміжна сума ≤ сплаченого зробила б рахунок «Оплаченим» посеред збереження — решта запитів
 * отримала б «лише чернетка». Таку чернетку «Оплаченою» зробить виставлення (статус за сплаченим).
 */
export async function syncWorkOrderInvoicePaid(
  tx: Prisma.TransactionClient,
  orgId: string,
  workOrderId: string,
  actorId?: string | null,
  opts: { promotePaidDraft?: boolean } = {},
): Promise<void> {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const shares = await workOrderPayerSharesInTx(tx, orgId, workOrderId);
    if (!shares) return;

    let conflict = false;
    for (const inv of shares.invoices) {
      const target = inv.thirdParty ? inv.paidByPayer : shares.customerPaid;
      const paid = money(Math.min(target, inv.amount));
      const status =
        inv.status === InvoiceStatus.DRAFT && !opts.promotePaidDraft
          ? InvoiceStatus.DRAFT
          : mirroredInvoiceStatus(inv.status, inv.amount, paid, inv.dueDate);
      if (paid === inv.paidAmount && status === inv.status) continue;

      const moved = await tx.invoice.updateMany({
        where: {
          id: inv.id,
          orgId,
          deletedAt: null,
          status: inv.status,
          amount: inv.rawAmount,
          paidAmount: inv.rawPaidAmount,
        },
        data: { paidAmount: paid, status },
      });
      if (moved.count !== 1) {
        conflict = true;
        break;
      }
      await recordDocumentEvent(tx, {
        orgId,
        documentType: 'INVOICE',
        documentId: inv.id,
        kind: 'STATUS_CHANGED',
        fromStatus: inv.status,
        toStatus: status,
        actorId,
      });
    }
    if (!conflict) return;
  }
  throw new BadRequestException(translateError('err.payment.invoiceConcurrentChange', getLocale()));
}
