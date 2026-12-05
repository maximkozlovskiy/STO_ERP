import { BadRequestException } from '@nestjs/common';
import { translateError } from '@sto/shared';
import { getLocale } from '../../common/tenant/tenant-context';
import { money } from '../../common/utils/money';
import {
  isIssuedInvoiceStatus,
  type WorkOrderPayerShares,
} from '../work-orders/work-order-payer-shares';

const EPS = 1e-9;

/** Несплачена частка замовника: частка − сплачено замовником, не менше нуля. */
export function customerUnpaidShare(shares: WorkOrderPayerShares): number {
  return money(Math.max(0, shares.customerShare - shares.customerPaid));
}

/**
 * BR-INV-030 (I3): сума рахунку іншому платнику — при створенні й виставленні. Чернетки сторонніх
 * рахунків частку не зменшують (`shares` рахує лише виставлені). Сума поза `(0, частка]` —
 * `thirdPartyAmountInvalid`; у межах частки, але замовник уже сплатив більше, ніж лишиться на
 * нього, — `customerAlreadyPaid` (рішення власника 2026-12-05: заборонити).
 */
export function assertThirdPartyAmount(shares: WorkOrderPayerShares, amount: number): void {
  const remaining = customerUnpaidShare(shares);
  if (!(amount > 0) || amount > shares.customerShare + EPS) {
    throw new BadRequestException(
      translateError('err.invoice.thirdPartyAmountInvalid', getLocale(), {
        remaining: remaining.toFixed(2),
      }),
    );
  }
  if (amount > remaining + EPS) {
    throw new BadRequestException(
      translateError('err.invoice.customerAlreadyPaid', getLocale(), {
        customerPaid: shares.customerPaid.toFixed(2),
      }),
    );
  }
}

/**
 * BR-INV-030 (I1): при виставленні рахунку наряду Σ активних не-чернеток рахунків наряду разом із
 * ним не перевищує суми наряду.
 */
export function assertIssueWithinWorkOrderTotal(
  shares: WorkOrderPayerShares,
  invoiceId: string,
  amount: number,
): void {
  const issuedOthers = shares.invoices
    .filter(i => i.id !== invoiceId && isIssuedInvoiceStatus(i.status))
    .reduce((sum, i) => sum + i.amount, 0);
  if (money(issuedOthers + amount) > shares.total + EPS) {
    throw new BadRequestException(
      translateError('err.invoice.exceedsWorkOrderTotal', getLocale(), {
        total: shares.total.toFixed(2),
      }),
    );
  }
}
