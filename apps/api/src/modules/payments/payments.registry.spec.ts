/**
 * Реєстр «Оплати клієнтів» (`GET /payments`, BR-PAY-036): джерело оплати, фільтри реєстру й поля
 * рядка. Фейкова Prisma ВИКОНУЄ `where` (`matchesWhere` — той самий, що в спеках календаря) над
 * таблицею оплат, рядків каси й проводок: тест каже, ЯКІ оплати повертає фільтр, а не який об'єкт
 * `where` зібрав сервіс.
 */
import { Test } from '@nestjs/testing';
import { getQueueToken } from '@nestjs/bullmq';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { PaymentsService } from './payments.service';
import { PrismaService } from '../../prisma/prisma.service';
import { SettlementsService } from '../settlements/settlements.service';
import { CashService } from '../cash/cash.service';
import { WorkOrdersService } from '../work-orders/work-orders.service';
import { LoyaltyService } from '../loyalty/loyalty.service';
import { AuditService } from '../audit/audit.service';
import { ExchangeRatesService } from '../exchange-rates/exchange-rates.service';
import { exchangeRatesMock } from './payments.spec-fixture';
import { matchesWhere } from '../calendar/calendar.spec-fixture';
import { paymentRegistrySource } from './payment-registry';
import type { PaymentResponseDto } from './payments.dto';

const ORG = 'org-1';
const OTHER_ORG = 'org-2';
const REG = 'reg-1';
const BA = 'ba-1';

type Row = Record<string, unknown>;

let seq = 0;
/** Оплата, як її повертає Prisma з include списку (зв'язки — уже вкладені об'єкти). */
function payment(over: Row = {}): Row {
  seq += 1;
  return {
    id: `pay-${seq}`,
    orgId: ORG,
    counterpartyId: 'cp-1',
    workOrderId: null,
    invoiceId: null,
    amount: 100,
    currencyId: null,
    amountBase: null,
    rateUsed: null,
    method: 'card',
    notes: null,
    fiscalReceiptId: null,
    fiscalStatus: null,
    fiscalError: null,
    sourceType: null,
    bankAccountId: null,
    cashRegisterId: null,
    onlinePaymentIntentId: null,
    reversedAt: null,
    reversalCashOperationId: null,
    reversalReason: null,
    reversedBy: null,
    createdAt: new Date(Date.UTC(2026, 11, 1, 10, seq)),
    counterparty: { firstName: 'Іван', lastName: 'Петренко', companyName: null },
    bankAccount: null,
    cashRegister: null,
    currency: null,
    invoice: null,
    workOrder: null,
    onlinePaymentIntent: null,
    originBankTransactionId: null,
    settledBankTransactionId: null,
    originBankTransaction: null,
    settledBankTransaction: null,
    reversedByEmployee: null,
    ...over,
  };
}

describe('PaymentsService.findAll — реєстр «Оплати клієнтів» (BR-PAY-036)', () => {
  let service: PaymentsService;
  let payments: Row[];
  let cashOps: Row[];
  let settlements: Row[];

  const byWhere = (table: Row[], args: { where: Row; take?: number; skip?: number }) => {
    const rows = table.filter(r => matchesWhere(r, args.where));
    const from = args.skip ?? 0;
    return Promise.resolve(rows.slice(from, args.take != null ? from + args.take : undefined));
  };

  beforeEach(async () => {
    seq = 0;
    payments = [];
    cashOps = [];
    settlements = [];
    const prisma = {
      counterparty: { findFirst: vi.fn() },
      payment: {
        findMany: vi.fn((args: { where: Row; take?: number; skip?: number }) =>
          byWhere(
            [...payments].sort(
              (a, b) => (b.createdAt as Date).getTime() - (a.createdAt as Date).getTime(),
            ),
            args,
          ),
        ),
        count: vi.fn((args: { where: Row }) =>
          Promise.resolve(payments.filter(r => matchesWhere(r, args.where)).length),
        ),
      },
      cashOperation: { findMany: vi.fn((args: { where: Row }) => byWhere(cashOps, args)) },
      settlementTransaction: {
        findMany: vi.fn((args: { where: Row }) => byWhere(settlements, args)),
      },
    };
    const module = await Test.createTestingModule({
      providers: [
        PaymentsService,
        { provide: PrismaService, useValue: prisma },
        { provide: SettlementsService, useValue: { createTransaction: vi.fn() } },
        { provide: WorkOrdersService, useValue: { transition: vi.fn() } },
        { provide: LoyaltyService, useValue: { queueEarn: vi.fn() } },
        { provide: AuditService, useValue: { record: vi.fn() } },
        { provide: CashService, useValue: { createOperation: vi.fn() } },
        { provide: ExchangeRatesService, useValue: exchangeRatesMock() },
        { provide: getQueueToken('checkbox'), useValue: { add: vi.fn() } },
      ],
    }).compile();
    service = module.get(PaymentsService);
  });

  /** Чотири джерела + «сміття» dev-бази: каса й рахунок зникли (FK SET NULL), тип лишився. */
  function seedSources() {
    const cash = payment({ sourceType: 'CASH_REGISTER', cashRegisterId: REG });
    const cashOrphan = payment({ sourceType: 'CASH_REGISTER', cashRegisterId: null });
    const bank = payment({ sourceType: 'BANK_ACCOUNT', bankAccountId: BA });
    const bankOrphan = payment({ sourceType: 'BANK_ACCOUNT', bankAccountId: null });
    // Шлюзова оплата має й банківське призначення — «Онлайн» переважає.
    const online = payment({
      sourceType: 'BANK_ACCOUNT',
      bankAccountId: BA,
      onlinePaymentIntentId: 'intent-1',
      onlinePaymentIntent: { gateway: 'monobank' },
    });
    const none = payment();
    const foreign = payment({ orgId: OTHER_ORG, sourceType: 'CASH_REGISTER', cashRegisterId: REG });
    payments.push(cash, cashOrphan, bank, bankOrphan, online, none, foreign);
    return { cash, cashOrphan, bank, bankOrphan, online, none, foreign };
  }

  const ids = (items: PaymentResponseDto[]) => items.map(i => i.id).sort();
  const idsOf = (...rows: Row[]) => rows.map(r => r.id as string).sort();

  // guards: BR-PAY-036
  it('source=… дає рівно оплати з цим джерелом; чотири відбори не перетинаються й покривають усі', async () => {
    const s = seedSources();
    const pick = async (source: 'CASH_REGISTER' | 'BANK_ACCOUNT' | 'ONLINE' | 'NONE') =>
      ids((await service.findAll(ORG, { source, limit: 200 })).items);
    expect(await pick('CASH_REGISTER')).toEqual(idsOf(s.cash, s.cashOrphan));
    expect(await pick('BANK_ACCOUNT')).toEqual(idsOf(s.bank, s.bankOrphan));
    expect(await pick('ONLINE')).toEqual(idsOf(s.online));
    expect(await pick('NONE')).toEqual(idsOf(s.none));
    const all = ids((await service.findAll(ORG, { limit: 200 })).items);
    expect(all).toHaveLength(6);
    expect(all).not.toContain(s.foreign.id);
  });

  // guards: BR-PAY-036
  it('колонка «джерело» рядка збігається з відбором, у який рядок потрапляє', async () => {
    seedSources();
    for (const source of ['CASH_REGISTER', 'BANK_ACCOUNT', 'ONLINE', 'NONE'] as const) {
      const { items } = await service.findAll(ORG, { source, limit: 200 });
      expect(items.length).toBeGreaterThan(0);
      for (const item of items) expect(item.source).toBe(source);
    }
  });

  // guards: BR-PAY-036
  it('оплата з касою без типу (cashRegisterId без sourceType) — «Каса», не «без призначення»', async () => {
    const legacy = payment({ cashRegisterId: REG });
    payments.push(legacy);
    expect(ids((await service.findAll(ORG, { source: 'CASH_REGISTER' })).items)).toEqual(
      idsOf(legacy),
    );
    expect((await service.findAll(ORG, { source: 'NONE' })).items).toEqual([]);
    expect(
      paymentRegistrySource({
        onlinePaymentIntentId: null,
        sourceType: null,
        cashRegisterId: REG,
      }),
    ).toBe('CASH_REGISTER');
  });

  // guards: BR-PAY-036
  it('cashRegisterId / bankAccountId — лише оплати цієї каси чи рахунку', async () => {
    const s = seedSources();
    const other = payment({ sourceType: 'CASH_REGISTER', cashRegisterId: 'reg-2' });
    payments.push(other);
    expect(ids((await service.findAll(ORG, { cashRegisterId: REG })).items)).toEqual(idsOf(s.cash));
    expect(ids((await service.findAll(ORG, { bankAccountId: BA })).items)).toEqual(
      idsOf(s.bank, s.online),
    );
    expect(
      ids((await service.findAll(ORG, { source: 'BANK_ACCOUNT', bankAccountId: BA })).items),
    ).toEqual(idsOf(s.bank));
  });

  // guards: BR-PAY-036
  it('id — лише ця оплата (адреса `?open=<id>`), і лише своєї організації', async () => {
    const s = seedSources();
    expect(ids((await service.findAll(ORG, { id: s.bank.id as string })).items)).toEqual(
      idsOf(s.bank),
    );
    const foreign = await service.findAll(ORG, { id: s.foreign.id as string });
    expect(foreign.items).toEqual([]);
    expect(foreign.total).toBe(0);
  });

  // guards: BR-PAY-036
  it('reversed=true — лише сторновані, false — лише чинні', async () => {
    const live = payment();
    const reversed = payment({ reversedAt: new Date('2026-12-02T10:00:00Z') });
    payments.push(live, reversed);
    expect(ids((await service.findAll(ORG, { reversed: true })).items)).toEqual(idsOf(reversed));
    expect(ids((await service.findAll(ORG, { reversed: false })).items)).toEqual(idsOf(live));
  });

  // guards: BR-PAY-036
  it('fromBank=true — оплата з живого рядка виписки; видалений рядок виписки — «не з виписки»', async () => {
    const fromBank = payment({
      sourceType: 'BANK_ACCOUNT',
      bankAccountId: BA,
      originBankTransactionId: 'bt-1',
      originBankTransaction: {
        id: 'bt-1',
        operationDate: new Date('2026-11-30'),
        deletedAt: null,
        paymentId: null,
        status: 'MATCHED',
      },
    });
    fromBank.originBankTransaction = {
      ...(fromBank.originBankTransaction as Row),
      paymentId: fromBank.id,
    };
    const deletedRow = payment({
      sourceType: 'BANK_ACCOUNT',
      bankAccountId: BA,
      originBankTransactionId: 'bt-2',
      originBankTransaction: {
        id: 'bt-2',
        operationDate: new Date('2026-11-29'),
        deletedAt: new Date(),
        paymentId: null,
        status: 'UNMATCHED',
      },
    });
    const manual = payment({ sourceType: 'BANK_ACCOUNT', bankAccountId: BA });
    payments.push(fromBank, deletedRow, manual);
    expect(ids((await service.findAll(ORG, { fromBank: true })).items)).toEqual(idsOf(fromBank));
    expect(ids((await service.findAll(ORG, { fromBank: false })).items)).toEqual(
      idsOf(deletedRow, manual),
    );
    const { items } = await service.findAll(ORG, {});
    const byId = new Map(items.map(i => [i.id, i]));
    expect(byId.get(fromBank.id as string)).toMatchObject({
      fromBankTransactionId: 'bt-1',
      bankOperationDate: '2026-11-30',
    });
    expect(byId.get(deletedRow.id as string)).toMatchObject({
      fromBankTransactionId: null,
      bankOperationDate: null,
    });
  });

  /** Рядок виписки, як його вкладає include реєстру (`originBankTransaction`). */
  const originRow = (id: string, over: Row = {}): Row => ({
    id,
    operationDate: new Date('2026-11-30'),
    deletedAt: null,
    paymentId: null,
    status: 'UNMATCHED',
    ...over,
  });

  // Сторно звільняє рядок виписки (`paymentId` знімається), але походження лишається: оплата
  // далі «з виписки», і панель каже, що рядок повернувся в нерознесені або рознесений заново.
  // guards: BR-PAY-036, BR-PAY-037
  it('сторнована оплата зі звільненим рядком — далі «з виписки»; originBankRowReleased і статус рядка', async () => {
    const reversed = payment({
      sourceType: 'BANK_ACCOUNT',
      bankAccountId: BA,
      reversedAt: new Date('2026-12-02T10:00:00Z'),
      originBankTransactionId: 'bt-1',
      originBankTransaction: originRow('bt-1'),
    });
    const rematched = payment({
      sourceType: 'BANK_ACCOUNT',
      bankAccountId: BA,
      reversedAt: new Date('2026-12-02T11:00:00Z'),
      originBankTransactionId: 'bt-2',
      originBankTransaction: originRow('bt-2', { status: 'MATCHED', paymentId: 'pay-other' }),
    });
    const live = payment({ sourceType: 'BANK_ACCOUNT', bankAccountId: BA });
    live.originBankTransactionId = 'bt-3';
    live.originBankTransaction = originRow('bt-3', { status: 'MATCHED', paymentId: live.id });
    payments.push(reversed, rematched, live);

    expect(ids((await service.findAll(ORG, { fromBank: true })).items)).toEqual(
      idsOf(reversed, rematched, live),
    );
    const byId = new Map((await service.findAll(ORG, {})).items.map(i => [i.id, i]));
    expect(byId.get(reversed.id as string)).toMatchObject({
      fromBankTransactionId: 'bt-1',
      bankOperationDate: '2026-11-30',
      originBankRowReleased: true,
      originBankRowStatus: 'UNMATCHED',
    });
    expect(byId.get(rematched.id as string)).toMatchObject({
      originBankRowReleased: true,
      originBankRowStatus: 'MATCHED',
    });
    expect(byId.get(live.id as string)).toMatchObject({
      originBankRowReleased: false,
      originBankRowStatus: 'MATCHED',
    });
  });

  // guards: BR-PAY-036, BR-BANK-050
  it('оплата, підтверджена рядком виписки: settledBankTransactionId і дата операції рядка', async () => {
    const settled = payment({
      sourceType: 'BANK_ACCOUNT',
      bankAccountId: BA,
      settledBankTransactionId: 'bt-9',
      settledBankTransaction: { id: 'bt-9', operationDate: new Date('2026-12-04') },
    });
    const plain = payment({ sourceType: 'BANK_ACCOUNT', bankAccountId: BA });
    payments.push(settled, plain);
    const byId = new Map((await service.findAll(ORG, {})).items.map(i => [i.id, i]));
    expect(byId.get(settled.id as string)).toMatchObject({
      settledBankTransactionId: 'bt-9',
      settledBankOperationDate: '2026-12-04',
      fromBankTransactionId: null,
      originBankRowReleased: false,
      originBankRowStatus: null,
    });
    expect(byId.get(plain.id as string)).toMatchObject({
      settledBankTransactionId: null,
      settledBankOperationDate: null,
    });
  });

  // «Звірено з випискою»: так — є рядок походження чи підтвердження; ні — безготівкова оплата на
  // рахунок, що ще чекає виписки (не в касі, не сторнована, без призначення — не входить).
  // guards: BR-PAY-036, BR-BANK-050
  it('reconciled=true / false — звірені з випискою і ті, що чекають виписки', async () => {
    const fromRow = payment({
      sourceType: 'BANK_ACCOUNT',
      bankAccountId: BA,
      originBankTransactionId: 'bt-1',
      originBankTransaction: originRow('bt-1', { status: 'MATCHED' }),
    });
    const settled = payment({
      sourceType: 'BANK_ACCOUNT',
      bankAccountId: BA,
      settledBankTransactionId: 'bt-2',
      settledBankTransaction: { id: 'bt-2', operationDate: new Date('2026-12-04') },
    });
    const waiting = payment({ sourceType: 'BANK_ACCOUNT', bankAccountId: BA });
    const waitingOnline = payment({
      sourceType: 'BANK_ACCOUNT',
      bankAccountId: BA,
      onlinePaymentIntentId: 'intent-1',
      onlinePaymentIntent: { gateway: 'monobank' },
    });
    const deletedOrigin = payment({
      sourceType: 'BANK_ACCOUNT',
      bankAccountId: BA,
      originBankTransactionId: 'bt-3',
      originBankTransaction: originRow('bt-3', { deletedAt: new Date() }),
    });
    const reversed = payment({
      sourceType: 'BANK_ACCOUNT',
      bankAccountId: BA,
      reversedAt: new Date('2026-12-02T10:00:00Z'),
    });
    const cash = payment({ sourceType: 'CASH_REGISTER', cashRegisterId: REG });
    const none = payment();
    const foreign = payment({ orgId: OTHER_ORG, sourceType: 'BANK_ACCOUNT', bankAccountId: BA });
    payments.push(fromRow, settled, waiting, waitingOnline, deletedOrigin, reversed, cash, none);
    payments.push(foreign);

    expect(ids((await service.findAll(ORG, { reconciled: true })).items)).toEqual(
      idsOf(fromRow, settled),
    );
    expect(ids((await service.findAll(ORG, { reconciled: false })).items)).toEqual(
      idsOf(waiting, waitingOnline, deletedOrigin),
    );
  });

  // guards: BR-PAY-036
  it('фільтри реєстру не послаблюють tenant: каса й рядок іншої організації не потрапляють', async () => {
    seedSources();
    const { items, total } = await service.findAll(ORG, {
      source: 'CASH_REGISTER',
      cashRegisterId: REG,
      reversed: false,
      fromBank: false,
    });
    expect(items.every(i => i.orgId === ORG)).toBe(true);
    expect(total).toBe(items.length);
  });

  // guards: BR-PAY-036
  it('рядок: inCashDesk і первинний рядок каси (не сторно); «сміття» з касою без рядка — без переходу', async () => {
    const s = seedSources();
    // Рядок сторно (першим у таблиці) теж посилається на оплату — береться первинний.
    cashOps.push(
      {
        id: 'op-reversal',
        cashRegisterId: REG,
        orgId: ORG,
        documentType: 'Payment',
        documentId: s.cash.id,
        reversalOfId: 'op-primary',
        cashRegister: { deletedAt: null },
      },
      {
        id: 'op-primary',
        cashRegisterId: REG,
        orgId: ORG,
        documentType: 'Payment',
        documentId: s.cash.id,
        reversalOfId: null,
        cashRegister: { deletedAt: null },
      },
    );
    const { items } = await service.findAll(ORG, { limit: 200 });
    const byId = new Map(items.map(i => [i.id, i]));
    expect(byId.get(s.cash.id as string)).toMatchObject({
      inCashDesk: true,
      cashOperationId: 'op-primary',
      cashOperationRegisterId: REG,
    });
    expect(byId.get(s.cashOrphan.id as string)).toMatchObject({
      source: 'CASH_REGISTER',
      inCashDesk: true,
      cashOperationId: null,
      sourceName: null,
    });
    expect(byId.get(s.bank.id as string)).toMatchObject({
      inCashDesk: false,
      cashOperationId: null,
    });
  });

  // guards: BR-PAY-036
  it('рядок каси у видаленій касі — без переходу (сторінка «Каса» видаленої каси не показує)', async () => {
    const s = seedSources();
    cashOps.push({
      id: 'op-in-deleted',
      cashRegisterId: REG,
      orgId: ORG,
      documentType: 'Payment',
      documentId: s.cash.id,
      reversalOfId: null,
      cashRegister: { deletedAt: new Date('2026-12-05T10:00:00.000Z') },
    });
    const { items } = await service.findAll(ORG, { limit: 200 });
    expect(items.find(i => i.id === s.cash.id)).toMatchObject({
      inCashDesk: true,
      cashOperationId: null,
      cashOperationRegisterId: null,
    });
  });

  // guards: BR-PAY-036
  it('стара оплата без призначення, але з рядком каси — inCashDesk і її рядок каси', async () => {
    const legacy = payment();
    payments.push(legacy);
    cashOps.push({
      id: 'op-legacy',
      cashRegisterId: 'reg-legacy',
      orgId: ORG,
      documentType: 'Payment',
      documentId: legacy.id,
      reversalOfId: null,
      cashRegister: { deletedAt: null },
    });
    const [row] = (await service.findAll(ORG, {})).items;
    expect(row).toMatchObject({
      source: 'NONE',
      inCashDesk: true,
      cashOperationId: 'op-legacy',
      cashOperationRegisterId: 'reg-legacy',
    });
  });

  // guards: BR-PAY-036
  it('рядок: номери документів, онлайн і шлюз, вид проводки, хто сторнував', async () => {
    const prepaid = payment({
      workOrderId: 'wo-1',
      workOrder: { number: 'WO-0007' },
      reversedAt: new Date('2026-12-02T10:00:00Z'),
      reversedByEmployee: { firstName: 'Олена', lastName: 'Коваль' },
    });
    const invoicePaid = payment({ invoiceId: 'inv-1', invoice: { number: 'INV-0003' } });
    const online = payment({
      onlinePaymentIntentId: 'intent-1',
      onlinePaymentIntent: { gateway: 'monobank' },
    });
    payments.push(prepaid, invoicePaid, online);
    settlements.push(
      { orgId: ORG, documentType: 'Payment', documentId: prepaid.id, type: 'PREPAYMENT' },
      // Сторно авансу — інший тип, на вид оплати не впливає.
      { orgId: ORG, documentType: 'Payment', documentId: prepaid.id, type: 'PREPAYMENT_CANCEL' },
      { orgId: ORG, documentType: 'Payment', documentId: invoicePaid.id, type: 'PAYMENT' },
      // Проводка іншої організації з тим самим id документа не підмішується.
      { orgId: OTHER_ORG, documentType: 'Payment', documentId: online.id, type: 'REFUND' },
    );
    const { items } = await service.findAll(ORG, {});
    const byId = new Map(items.map(i => [i.id, i]));
    expect(byId.get(prepaid.id as string)).toMatchObject({
      workOrderNumber: 'WO-0007',
      invoiceNumber: null,
      settlementKind: 'PREPAYMENT',
      reversedByName: 'Коваль Олена',
      isOnline: false,
      gateway: null,
    });
    expect(byId.get(invoicePaid.id as string)).toMatchObject({
      invoiceNumber: 'INV-0003',
      settlementKind: 'PAYMENT',
      reversedByName: null,
    });
    expect(byId.get(online.id as string)).toMatchObject({
      source: 'ONLINE',
      isOnline: true,
      gateway: 'monobank',
      settlementKind: null,
    });
  });
});
