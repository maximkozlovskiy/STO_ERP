import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { TRANSACTION_TIMEOUT_MS, translateError } from '@sto/shared';
import { PrismaService } from '../../prisma/prisma.service';
import { getLocale } from '../../common/tenant/tenant-context';
import { assertMoneyFits, formatMoneyForMessage, money } from '../../common/utils/money';
import { ExchangeRatesService } from '../exchange-rates/exchange-rates.service';
import { Prisma, SettlementTransactionType } from '@prisma/client';

export interface CreateTransactionDto {
  counterpartyId: string;
  type: SettlementTransactionType;
  amount: number; // always positive — sign determined by type (у валюті currencyId)
  // Мультивалюта (Фаза 2): валюта транзакції. Якщо не задано → базова org (rate=1, amountBase=amount) —
  // BC для викликачів, що передають UAH-суми (invoice/WO/PO/supplier). Payment передає валюту рахунку.
  currencyId?: string;
  // Мультивалюта (Фаза 3): дата події для курсу (дата документа для CHARGE / дата оплати для PAYMENT).
  // Default new Date() (BC). fallbackToLatest — документні потоки беруть останній курс якщо немає на дату.
  date?: Date;
  fallbackToLatest?: boolean;
  // Storno of an earlier posting: the exact conversion of the ORIGINAL transaction. When set, the
  // rate is NOT looked up again (date / fallbackToLatest are ignored) - a rate added or corrected
  // after the original posting must not leave a difference in the balance (BR-BANK-039).
  conversion?: { rateUsed: number; amountBase: number };
  documentType?: string;
  documentId?: string;
  notes?: string;
  createdBy?: string;
}

// ЄДИНЕ ДЖЕРЕЛО ПРАВДИ про знак балансу (balance>0 = нам винні / дебіторська;
// balance<0 = ми винні / кредиторська). Експортується — reconciliation act
// (settlements-account.service) використовує ЦЮ мапу замість власної копії.
//
// Знак — чиста функція від type. Клієнтські vs постачальницькі типи РОЗДІЛЕНІ, бо
// семантика протилежна: клієнт CHARGE → клієнт нам винен (+); постачальник отримання
// товару → МИ винні постачальнику (SUPPLIER_CHARGE −). Той самий тип не можна переюзати.
// Record (not Partial): TS-exhaustive — новий enum-value → compile-error, не runtime-сюрприз.
// Called from every FSM transition (invoice→PAID, SP→CONFIRMED, PO/SD receipt) — every request paid alloc.
// jscpd:ignore-start — дзеркало SETTLEMENT_BALANCE_SIGN (@sto/shared) свідоме: тут вичерпність за
// Prisma-enum на етапі компіляції, збіг двох таблиць тримає settlements.invariants.spec (BR-SETL-003).
export const BALANCE_SIGN: Record<SettlementTransactionType, 1 | -1> = {
  CHARGE: 1, // клієнт винен нам (наряд/рахунок)
  PAYMENT: -1, // клієнт заплатив нам
  PREPAYMENT: -1,
  REFUND: -1,
  CREDIT_NOTE: -1,
  SUPPLIER_CHARGE: -1, // отримали товар → ми винні постачальнику
  SUPPLIER_PAYMENT: 1, // заплатили постачальнику → наш борг меншає
  SUPPLIER_REFUND: 1, // повернули товар постачальнику → наш борг меншає
  // Курсові різниці (Фаза 4): гасять base-залишок повністю сплаченого іновалютного документа.
  FX_GAIN: 1, // отримали більше base ніж нараховано → від'ємний залишок ↑ до 0
  FX_LOSS: -1, // отримали менше base ніж нараховано → додатний залишок ↓ до 0
  // Вихідний банківський платіж «повернення коштів клієнту» (BR-BANK-030): клієнт знову винен /
  // його аванс зменшився. REFUND_OUT_CANCEL — сторно при скасуванні рознесення (BR-BANK-039).
  REFUND_OUT: 1,
  REFUND_OUT_CANCEL: -1,
  // Постачальник повернув нам гроші готівкою (каса, BR-CASH-019): його борг перед нами /
  // наша передоплата меншає. SUPPLIER_REFUND (+1) — повернення ТОВАРУ, знак протилежний.
  SUPPLIER_PAYMENT_RETURN: -1,
  // Сторно касової операції (BR-CASH-023…025): знак протилежний до знаку оригіналу.
  PAYMENT_CANCEL: 1,
  PREPAYMENT_CANCEL: 1,
  SUPPLIER_PAYMENT_CANCEL: -1,
  SUPPLIER_PAYMENT_RETURN_CANCEL: 1,
  // BR-SETL-017: скасування рахунку наряду іншому платнику повертає борг замовнику.
  CREDIT_NOTE_CANCEL: 1,
};
// jscpd:ignore-end

@Injectable()
export class SettlementsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly exchangeRates: ExchangeRatesService,
  ) {}

  async createTransaction(
    orgId: string,
    dto: CreateTransactionDto,
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    if (!Number.isFinite(dto.amount) || dto.amount <= 0) {
      throw new BadRequestException(
        translateError('err.settlement.amountMustBePositive', getLocale()),
      );
    }
    // Мультивалюта (Фаза 2): баланс боргу зводиться у БАЗОВІЙ валюті → balanceDelta від amountBase.
    // Без currencyId → базова (rate=1, amountBase=amount) → 7 UAH-викликачів працюють без змін.
    if (
      dto.conversion &&
      !(
        Number.isFinite(dto.conversion.amountBase) &&
        dto.conversion.amountBase > 0 &&
        Number.isFinite(dto.conversion.rateUsed) &&
        dto.conversion.rateUsed > 0
      )
    ) {
      throw new BadRequestException(
        translateError('err.settlement.amountMustBePositive', getLocale()),
      );
    }
    const conv = dto.conversion
      ? { rateUsed: dto.conversion.rateUsed, amountBase: dto.conversion.amountBase }
      : dto.currencyId
        ? await this.exchangeRates.resolveBaseConversion(
            orgId,
            dto.currencyId,
            dto.date ?? new Date(),
            dto.amount,
            dto.fallbackToLatest ?? false,
          )
        : { rateUsed: 1, amountBase: dto.amount };
    // BR-FIN-MONEYCAP: `amount`, `amountBase` і `balance` — Decimal(12,2). Іновалютна сума × курс
    // може перерости колонку, хоч сама сума в межах — тоді 400 з назвою поля, а не 500 overflow.
    assertMoneyFits(dto.amount, 'сума проводки');
    assertMoneyFits(conv.amountBase, 'сума проводки');
    const balanceDelta = BALANCE_SIGN[dto.type] * conv.amountBase;

    const run = async (db: Prisma.TransactionClient | PrismaService) => {
      // SettlementAccount has no deletedAt — it's a singleton per counterparty, never soft-deleted
      const account = await db.settlementAccount.findFirst({
        where: { orgId, counterpartyId: dto.counterpartyId },
        select: { id: true, balance: true },
      });
      if (!account)
        throw new NotFoundException(
          translateError('err.settlement.counterpartyAccountNotFound', getLocale()),
        );
      // Переповнюється не вхідна сума, а НАКОПИЧЕНИЙ баланс після інкременту. Перевірка за
      // прочитаним значенням: паралельна проводка між читанням і записом може його зсунути —
      // тоді лишається DB-overflow, але звичайне накопичення дає 400.
      assertMoneyFits(Number(account.balance) + balanceDelta, 'баланс рахунку');

      // sto-optimize: create + balance update пишуть у різні таблиці (SettlementTransaction
      // та SettlementAccount), не залежать один від одного, обидва читають account.id зі scope.
      // Promise.all всередині $transaction зменшує JS-event-loop overhead і паралелить
      // мікротаски Prisma client; Postgres serializes на pinned connection — race-safe.
      await Promise.all([
        db.settlementTransaction.create({
          data: {
            orgId,
            settlementAccountId: account.id,
            type: dto.type,
            amount: dto.amount,
            currencyId: dto.currencyId ?? null,
            amountBase: conv.amountBase,
            rateUsed: conv.rateUsed,
            documentType: dto.documentType ?? null,
            documentId: dto.documentId ?? null,
            notes: dto.notes ?? null,
            createdBy: dto.createdBy ?? null,
          },
        }),
        db.settlementAccount.update({
          where: { id: account.id, orgId },
          data: { balance: { increment: balanceDelta } },
        }),
      ]);
    };

    if (tx) {
      await run(tx);
    } else {
      // explicit timeout — called from work-orders COMPLETED flow where additional writes may be in flight
      await this.prisma.$transaction(run, { timeout: TRANSACTION_TIMEOUT_MS });
    }
  }

  /**
   * BR-CASH-029, BR-BANK-044, BR-BANK-046: скільки можна повернути, у БАЗОВІЙ валюті. Клієнту
   * (`client`) — його переплата `max(0, −баланс)`; від постачальника (`supplier`) — наш аванс
   * йому `max(0, баланс)`. Баланс один на контрагента, тож для «обидва» це чисте сальдо.
   *
   * Блокує рядок рахунку розрахунків до кінця транзакції викликача (`FOR UPDATE`): дві паралельні
   * видачі на ту саму переплату не пройдуть обидві. Викликати в транзакції ДО запису грошей —
   * блокування «рахунок розрахунків → каса» той самий, що в оплаті.
   */
  async lockRefundAvailable(
    orgId: string,
    counterpartyId: string,
    side: 'client' | 'supplier',
    tx: Prisma.TransactionClient,
  ): Promise<number> {
    const rows = await tx.$queryRaw<Array<{ balance: Prisma.Decimal | number | string }>>`
      SELECT balance FROM settlement_accounts
      WHERE "orgId" = ${orgId}::uuid AND "counterpartyId" = ${counterpartyId}::uuid
      FOR UPDATE
    `;
    const balance = rows.length > 0 ? Number(rows[0].balance) : 0;
    return money(Math.max(0, side === 'client' ? -balance : balance));
  }

  /**
   * Сума повернення в базовій валюті не більша за доступну (`lockRefundAvailable`); рівно доступна
   * проходить. Більше → 400 з доступною сумою в базовій валюті організації.
   */
  async assertRefundWithin(
    orgId: string,
    side: 'client' | 'supplier',
    available: number,
    amountBase: number,
  ): Promise<void> {
    if (money(amountBase) <= money(available)) return;
    const locale = getLocale();
    const base = await this.exchangeRates.getBaseCurrency(orgId);
    throw new BadRequestException(
      translateError(
        side === 'client'
          ? 'err.settlement.refundExceedsOverpayment'
          : 'err.settlement.refundExceedsAdvance',
        locale,
        { available: formatMoneyForMessage(available, locale), currency: base.code },
      ),
    );
  }

  async getBalance(orgId: string, counterpartyId: string): Promise<number> {
    const account = await this.prisma.settlementAccount.findFirst({
      where: { orgId, counterpartyId },
    });
    return account ? Number(account.balance) : 0;
  }
}
