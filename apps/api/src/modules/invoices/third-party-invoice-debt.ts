import type { Prisma } from '@prisma/client';
import { moneyFromDecimal } from '../../common/utils/money';
import type { SettlementsService } from '../settlements/settlements.service';

/**
 * BR-SETL-017 / BR-INV-031: перенесення боргу наряду на іншого платника (страхову). Обидва хелпери —
 * у транзакції викликача, проводки лише через `SettlementsService.createTransaction`; документ обох
 * проводок — рахунок (`Invoice`). Рахунок іншому платнику буває лише для наряду в базовій валюті
 * (BR-INV-029), тож курс — 1, а сума в базовій валюті дорівнює сумі рахунку.
 */
export interface ThirdPartyDebtInput {
  invoiceId: string;
  payerId: string;
  customerId: string;
  currencyId: string | null;
  userId?: string;
}

/**
 * Виставлення (`DRAFT → SENT`, після CAS-переходу): платнику `CHARGE`, замовнику `CREDIT_NOTE` на
 * суму рахунку — борг наряду (`CHARGE` наряду при «Виконано») зменшується на частку платника.
 */
export async function transferDebtToPayerInTx(
  tx: Prisma.TransactionClient,
  settlements: Pick<SettlementsService, 'createTransaction'>,
  orgId: string,
  input: ThirdPartyDebtInput & { amount: number },
): Promise<void> {
  if (!(input.amount > 0)) return;
  const common = {
    amount: input.amount,
    currencyId: input.currencyId ?? undefined,
    conversion: { rateUsed: 1, amountBase: input.amount },
    documentType: 'Invoice',
    documentId: input.invoiceId,
    createdBy: input.userId,
  };
  await settlements.createTransaction(
    orgId,
    { ...common, counterpartyId: input.payerId, type: 'CHARGE' },
    tx,
  );
  await settlements.createTransaction(
    orgId,
    { ...common, counterpartyId: input.customerId, type: 'CREDIT_NOTE' },
    tx,
  );
}

/**
 * Скасування виставленого рахунку іншому платнику (вручну чи разом із нарядом, BR-WO-043): платнику
 * `CREDIT_NOTE`, замовнику `CREDIT_NOTE_CANCEL` — дзеркало `CHARGE` платника за цим рахунком (та
 * сама сума й курс). Старий рахунок, виставлений до 2026-12-05 без `CHARGE` платника, — без проводок.
 * Повтор (уже є `CREDIT_NOTE` платника за цим рахунком) — теж без проводок: скасований рахунок
 * термінальний, тож повернення боргу за ним буває одне (BR-SETL-010). Повертає, чи були проводки.
 */
export async function returnDebtToCustomerInTx(
  tx: Prisma.TransactionClient,
  settlements: Pick<SettlementsService, 'createTransaction'>,
  orgId: string,
  input: ThirdPartyDebtInput,
): Promise<boolean> {
  const payerEntry = (type: 'CHARGE' | 'CREDIT_NOTE') => ({
    orgId,
    type,
    documentType: 'Invoice',
    documentId: input.invoiceId,
    account: { counterpartyId: input.payerId },
  });
  const [charge, returned] = await Promise.all([
    tx.settlementTransaction.findFirst({
      where: payerEntry('CHARGE'),
      orderBy: { createdAt: 'asc' },
      select: { amount: true, currencyId: true, amountBase: true, rateUsed: true },
    }),
    tx.settlementTransaction.findFirst({ where: payerEntry('CREDIT_NOTE'), select: { id: true } }),
  ]);
  const alreadyReturned = returned !== null;
  if (!charge || alreadyReturned) return false;
  const amount = moneyFromDecimal(charge.amount);
  if (!(amount > 0)) return false;
  const common = {
    amount,
    currencyId: charge.currencyId ?? undefined,
    conversion: {
      rateUsed: charge.rateUsed != null ? Number(charge.rateUsed) : 1,
      amountBase: charge.amountBase != null ? moneyFromDecimal(charge.amountBase) : amount,
    },
    documentType: 'Invoice',
    documentId: input.invoiceId,
    createdBy: input.userId,
  };
  await settlements.createTransaction(
    orgId,
    { ...common, counterpartyId: input.payerId, type: 'CREDIT_NOTE' },
    tx,
  );
  await settlements.createTransaction(
    orgId,
    { ...common, counterpartyId: input.customerId, type: 'CREDIT_NOTE_CANCEL' },
    tx,
  );
  return true;
}
