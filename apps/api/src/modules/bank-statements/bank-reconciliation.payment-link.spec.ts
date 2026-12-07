import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { translateError } from '@sto/shared';
import { describe, it, expect } from 'vitest';
import {
  FREE_ROW,
  ID,
  NO_EFFECTS,
  ORG,
  OTHER_ORG,
  ROW_AMOUNT,
  USER,
  clientPaymentRow,
  dec,
  effectCalls,
  makeWorld,
  type World,
} from './bank-reconciliation.world.spec-fixture';

// Аспект: рядок виписки підтверджує НАЯВНІ оплати клієнтів (PAYMENT_LINK) — прив'язка, кандидати,
// розрознесення, ознака «Схоже, оплату вже внесено»; походження оплати з рядка (BR-PAY-037).
// Правила BR-BANK-050, 051, BR-PAY-037 — docs/objects/bank-statements.md, payments.md.
//
// «Світ» (`world.spec-fixture`) виконує `where`, CAS в `updateMany`, сире блокування оплат
// (`lockPayments` — кожна умова SQL застосовується, лише якщо вона в запиті) і відкат tx-клієнта.
//
// Mutation-verify (кожна мутація мусить валити названі кейси):
//  · `feeCents < 0` → `<= 0` у перевірці «менше» → «1:1 без комісії»;
//  · не вимагати статті при комісії → «комісія без статті → 400»;
//  · прибрати `"settledBankTransactionId" IS NULL` з блокування → «оплату підтвердили іншим рядком
//    між перевіркою і блокуванням → 400, усе відкочено»;
//  · блокування оплат ДО CAS рядка → «порядок: CAS рядка, потім блокування оплат»;
//  · не очищати `settledBankTransactionId` при розрознесенні → «розрознесення відв'язує…»;
//  · `originBankTransactionId` не передається в `createInTx` → «рознесення, що створює оплату, пише
//    походження»; прибрати `withoutCashDesk` з кандидатів → «стара оплата з рядком каси — не кандидат».

const PAY = (n: number) => `00000000-0000-4000-8000-0000000009${String(n).padStart(2, '0')}`;
const ROW = ID.tx;
/** Рахунок клієнта — власний id: `ID.po` у світі вже зайнятий замовленням постачальнику. */
const INVOICE = '00000000-0000-4000-8000-000000000960';

/** Вхідний нерознесений рядок на `ROW_AMOUNT` (1500,50) на рахунок `ID.account`. */
function inRow(w: World, over: Record<string, unknown> = {}) {
  return w.addRow({ direction: 'IN', payerName: 'Клієнт', ...over });
}

function seedPayment(w: World, over: Record<string, unknown> = {}) {
  return w.db.seed('payment', clientPaymentRow(over));
}

const link = (w: World, paymentIds: string[], extra: Record<string, unknown> = {}) =>
  w.service.matchTransaction(ORG, ROW, { type: 'PAYMENT_LINK', paymentIds, ...extra }, USER);

const settledOf = (w: World, id: string) => w.db.get('payment', id).settledBankTransactionId;

describe('BankReconciliationService — PAYMENT_LINK: прив’язка наявних оплат (BR-BANK-050)', () => {
  // guards: BR-BANK-050
  it('1:1 без комісії: рядок MATCHED / PAYMENT_LINK, оплата підтверджена, нічого не проводиться', async () => {
    const w = await makeWorld();
    inRow(w);
    seedPayment(w, { id: PAY(1) });

    const res = await link(w, [PAY(1)]);

    expect(w.row()).toMatchObject({
      status: 'MATCHED',
      matchedType: 'PAYMENT_LINK',
      counterpartyId: ID.client,
      paymentId: null,
      feeAmount: null,
      expenseCategoryId: null,
      matchedBy: USER,
    });
    expect(settledOf(w, PAY(1))).toBe(ROW);
    expect(res).toMatchObject({ matchedType: 'PAYMENT_LINK', settledPaymentsCount: 1 });
    expect(effectCalls(w)).toEqual(NO_EFFECTS);
  });

  // guards: BR-BANK-050
  it('пакет еквайра: Σ оплат − рядок = комісія, стаття витрат обов’язкова й пишеться в рядок', async () => {
    const w = await makeWorld();
    inRow(w);
    seedPayment(w, { id: PAY(1), amount: dec(1000) });
    seedPayment(w, { id: PAY(2), amount: dec(600.2), counterpartyId: ID.both });

    const res = await link(w, [PAY(2), PAY(1)], { expenseCategoryId: ID.expense });

    expect(w.row()).toMatchObject({
      status: 'MATCHED',
      matchedType: 'PAYMENT_LINK',
      feeAmount: 99.7,
      expenseCategoryId: ID.expense,
      // Оплати двох різних контрагентів — контрагента в рядку немає.
      counterpartyId: null,
    });
    expect([settledOf(w, PAY(1)), settledOf(w, PAY(2))]).toEqual([ROW, ROW]);
    expect(res).toMatchObject({ feeAmount: 99.7, settledPaymentsCount: 2 });
    expect(effectCalls(w)).toEqual(NO_EFFECTS);
  });

  // guards: BR-BANK-050
  it('комісія без статті → 400 з сумою комісії; рядок і оплати не змінені', async () => {
    const w = await makeWorld();
    inRow(w);
    seedPayment(w, { id: PAY(1), amount: dec(1550.5) });

    // Сума — як у решті помилок: кома й дві копійки («50,00», не «50.00» — Bug #1086).
    await expect(link(w, [PAY(1)])).rejects.toThrow(
      translateError('err.bankStatement.paymentLinkFeeCategory', 'uk', { fee: '50,00' }),
    );
    expect(w.row()).toMatchObject(FREE_ROW);
    expect(settledOf(w, PAY(1))).toBeNull();
  });

  // guards: BR-BANK-050
  it.each([
    ['не витрат (дохід)', ID.expenseIncome],
    ['неактивна', ID.expenseInactive],
    ['чужої організації', ID.expenseForeign],
    ['видалена', ID.expenseDeleted],
  ])('стаття комісії %s → 400, нічого не записано', async (_label, expenseCategoryId) => {
    const w = await makeWorld();
    inRow(w);
    seedPayment(w, { id: PAY(1), amount: dec(1550.5) });

    await expect(link(w, [PAY(1)], { expenseCategoryId })).rejects.toThrow(BadRequestException);
    expect(w.row()).toMatchObject(FREE_ROW);
    expect(settledOf(w, PAY(1))).toBeNull();
  });

  // guards: BR-BANK-050
  it('сума оплат менша за рядок → 400 «доберіть оплати»; рівно сума рядка — без комісії, стаття ігнорується', async () => {
    const w = await makeWorld();
    inRow(w);
    seedPayment(w, { id: PAY(1), amount: dec(1500.49) });
    seedPayment(w, { id: PAY(2), amount: dec(0.01) });

    // Розряди й кома за мовою запиту (Bug #1086): «1 500,49», а не «1500.49».
    await expect(link(w, [PAY(1)])).rejects.toThrow(
      /Сума вибраних оплат \(1\s500,49\) менша за суму рядка \(1\s500,50\)/,
    );
    expect(w.row()).toMatchObject(FREE_ROW);

    // 1500,49 + 0,01 = 1500,50 — у Number це 1500.5000000000002; рахунок у копійках.
    await link(w, [PAY(1), PAY(2)], { expenseCategoryId: ID.expense });
    expect(w.row()).toMatchObject({ feeAmount: null, expenseCategoryId: null });
  });

  // guards: BR-BANK-050
  it.each([
    ['сторнована', { reversedAt: new Date('2026-09-27T12:00:00Z') }],
    ['у касі (каса призначення)', { cashRegisterId: ID.cashUah, sourceType: 'CASH_REGISTER' }],
    ['у касі (тип без каси)', { sourceType: 'CASH_REGISTER', bankAccountId: null }],
    ['створена з іншого рядка виписки', { originBankTransactionId: ID.tx2 }],
    ['уже підтверджена іншим рядком', { settledBankTransactionId: ID.tx2 }],
    ['в іншій валюті', { currencyId: ID.usd }],
    ['на іншому рахунку', { bankAccountId: ID.account2 }],
  ])('оплата %s → 400 з назвою оплати, нічого не записано', async (_label, over) => {
    const w = await makeWorld();
    inRow(w);
    w.addRow({ id: ID.tx2, externalId: 'ext-2', direction: 'IN' });
    seedPayment(w, { id: PAY(1), ...over });

    await expect(link(w, [PAY(1)])).rejects.toThrow(
      translateError('err.bankStatement.paymentLinkMismatch', 'uk', { payment: '27.09.2026' }),
    );
    expect(w.row()).toMatchObject(FREE_ROW);
    expect(w.db.get('payment', PAY(1)).settledBankTransactionId).toBe(
      (over as Record<string, unknown>).settledBankTransactionId ?? null,
    );
  });

  // guards: BR-BANK-050
  it('стара оплата без призначення з рядком каси — у касі → 400; без рядка каси — прив’язується', async () => {
    const w = await makeWorld();
    inRow(w);
    seedPayment(w, {
      id: PAY(1),
      sourceType: null,
      bankAccountId: null,
      invoiceId: INVOICE,
    });
    w.db.seed('cashOperation', {
      id: ID.cashOp,
      orgId: ORG,
      documentType: 'Payment',
      documentId: PAY(1),
    });
    w.db.seed('invoice', { id: INVOICE, orgId: ORG, number: 'INV-0042' });

    await expect(link(w, [PAY(1)])).rejects.toThrow(
      translateError('err.bankStatement.paymentLinkMismatch', 'uk', { payment: 'INV-0042' }),
    );

    seedPayment(w, { id: PAY(2), sourceType: null, bankAccountId: null });
    await link(w, [PAY(2)]);
    expect(settledOf(w, PAY(2))).toBe(ROW);
  });

  // guards: BR-BANK-050
  it('оплата іншої організації чи неіснуюча → 400; повтор id → 400 «вибрано двічі»', async () => {
    const w = await makeWorld();
    inRow(w);
    seedPayment(w, { id: PAY(1), orgId: OTHER_ORG });
    seedPayment(w, { id: PAY(2) });

    await expect(link(w, [PAY(1)])).rejects.toThrow(BadRequestException);
    await expect(link(w, [PAY(9)])).rejects.toThrow(BadRequestException);
    await expect(link(w, [PAY(2), PAY(2)])).rejects.toThrow(
      translateError('err.bankStatement.paymentLinkDuplicate', 'uk'),
    );
    expect(w.row()).toMatchObject(FREE_ROW);
    expect(w.db.get('payment', PAY(1)).settledBankTransactionId).toBeNull();
  });

  // guards: BR-BANK-050
  it('рядок вихідний → 400; уже рознесений → 409; немає → 404 — оплати не чіпаються', async () => {
    const w = await makeWorld();
    w.addRow({ direction: 'OUT' });
    seedPayment(w, { id: PAY(1) });
    await expect(link(w, [PAY(1)])).rejects.toThrow(BadRequestException);

    w.row().direction = 'IN';
    w.row().status = 'IGNORED';
    await expect(link(w, [PAY(1)])).rejects.toThrow(ConflictException);

    await expect(
      w.service.matchTransaction(ORG, ID.tx2, { type: 'PAYMENT_LINK', paymentIds: [PAY(1)] }, USER),
    ).rejects.toThrow(NotFoundException);
    expect(settledOf(w, PAY(1))).toBeNull();
  });

  // guards: BR-BANK-050
  it('оплату підтвердили іншим рядком між перевіркою і блокуванням → 400 з її номером, усе відкочено', async () => {
    const w = await makeWorld();
    inRow(w);
    seedPayment(w, { id: PAY(1), amount: dec(1000) });
    seedPayment(w, { id: PAY(2), amount: dec(500.5), invoiceId: INVOICE });
    w.db.seed('invoice', { id: INVOICE, orgId: ORG, number: 'INV-0042' });
    // Паралельна прив'язка встигла раніше: до блокування оплата вже має інший рядок.
    const original = w.tx.$queryRaw.getMockImplementation() as (...a: unknown[]) => unknown;
    w.tx.$queryRaw.mockImplementationOnce((...args: unknown[]) => {
      w.db.get('payment', PAY(2)).settledBankTransactionId = ID.tx2;
      return original(...args);
    });

    // Блокування (умова `settledBankTransactionId IS NULL`) називає саме програну оплату.
    await expect(link(w, [PAY(1), PAY(2)])).rejects.toThrow(
      translateError('err.bankStatement.paymentLinkMismatch', 'uk', { payment: 'INV-0042' }),
    );
    expect(w.row()).toMatchObject(FREE_ROW);
    expect(settledOf(w, PAY(1))).toBeNull();
    expect(settledOf(w, PAY(2))).toBe(ID.tx2);
  });

  // guards: BR-BANK-050
  it('порядок: CAS рядка, потім блокування оплат FOR UPDATE за зростанням id', async () => {
    const w = await makeWorld();
    inRow(w);
    seedPayment(w, { id: PAY(2), amount: dec(1000) });
    seedPayment(w, { id: PAY(1), amount: dec(500.5) });

    await link(w, [PAY(2), PAY(1)]);

    const cas = w.tx.bankTransaction.updateMany.mock.invocationCallOrder[0]!;
    const lock = w.tx.$queryRaw.mock.invocationCallOrder[0]!;
    expect(cas).toBeLessThan(lock);
    const [strings, , ids] = w.tx.$queryRaw.mock.calls[0] as [
      TemplateStringsArray,
      string,
      string[],
    ];
    expect(strings.join('?')).toMatch(/ORDER BY id\s+FOR UPDATE/);
    expect(ids).toEqual([PAY(1), PAY(2)]);
  });

  // guards: BR-BANK-050
  it('оплата без банківського рахунку (термінал / QR без призначення) — прив’язується', async () => {
    const w = await makeWorld();
    inRow(w);
    seedPayment(w, { id: PAY(1), bankAccountId: null, sourceType: null });

    await link(w, [PAY(1)]);
    expect(settledOf(w, PAY(1))).toBe(ROW);
  });
});

describe('BankReconciliationService — розрознесення PAYMENT_LINK (BR-BANK-050, BR-BANK-039)', () => {
  async function linked() {
    const w = await makeWorld();
    inRow(w);
    w.addRow({ id: ID.tx2, externalId: 'ext-2', direction: 'IN' });
    seedPayment(w, { id: PAY(1), amount: dec(1000) });
    seedPayment(w, { id: PAY(2), amount: dec(600) });
    // Оплата, підтверджена ІНШИМ рядком, розрознесення цього рядка не чіпає.
    seedPayment(w, { id: PAY(3), settledBankTransactionId: ID.tx2 });
    await link(w, [PAY(1), PAY(2)], { expenseCategoryId: ID.expense });
    return w;
  }

  // guards: BR-BANK-050, BR-BANK-039
  it('відв’язує оплати цього рядка, знімає комісію, статтю й контрагента; відповідь — кількість', async () => {
    const w = await linked();

    const res = await w.service.unreconcile(ORG, ROW, { reason: 'не той пакет' }, USER);

    expect(w.row()).toMatchObject({ ...FREE_ROW, unmatchReason: 'не той пакет' });
    expect(res).toMatchObject({ status: 'UNMATCHED', releasedPayments: 2, feeAmount: null });
    expect([settledOf(w, PAY(1)), settledOf(w, PAY(2))]).toEqual([null, null]);
    expect(settledOf(w, PAY(3))).toBe(ID.tx2);
    // Самі оплати не змінюються: ні сторно, ні проведень.
    expect(w.db.get('payment', PAY(1)).reversedAt).toBeNull();
    expect(effectCalls(w)).toEqual(NO_EFFECTS);
  });

  // guards: BR-BANK-050
  it('CAS рядка програв (рядок уже розрознесли) → 409, оплати лишаються підтвердженими', async () => {
    const w = await linked();
    w.loseNextCas();

    await expect(w.service.unreconcile(ORG, ROW, { reason: 'x' }, USER)).rejects.toThrow(
      ConflictException,
    );
    expect(settledOf(w, PAY(1))).toBe(ROW);
  });
});

describe('BankReconciliationService — кандидати й «оплату вже внесено» (BR-BANK-050, 051)', () => {
  // guards: BR-BANK-050
  it('кандидати: ті самі умови, що й прив’язка; новіші першими; exactAmount; рядок не вхідний → []', async () => {
    const w = await makeWorld();
    inRow(w);
    seedPayment(w, { id: PAY(1), createdAt: new Date('2026-09-20T10:00:00Z') });
    seedPayment(w, {
      id: PAY(2),
      amount: dec(700),
      bankAccountId: null,
      sourceType: null,
      createdAt: new Date('2026-09-27T10:00:00Z'),
    });
    seedPayment(w, { id: PAY(3), reversedAt: new Date('2026-09-21T10:00:00Z') });
    seedPayment(w, { id: PAY(4), bankAccountId: ID.account2 });
    seedPayment(w, { id: PAY(5), settledBankTransactionId: ID.tx2 });
    seedPayment(w, { id: PAY(6), cashRegisterId: ID.cashUah, sourceType: 'CASH_REGISTER' });
    seedPayment(w, { id: PAY(7), orgId: OTHER_ORG });

    const list = await w.service.listPaymentCandidates(ORG, ROW, {});

    expect(list.map(c => c.id)).toEqual([PAY(2), PAY(1)]);
    expect(list.find(c => c.id === PAY(1))).toMatchObject({
      exactAmount: true,
      amount: ROW_AMOUNT,
      counterpartyId: ID.client,
      method: 'card',
      isOnline: false,
    });
    expect(list.find(c => c.id === PAY(2))?.exactAmount).toBe(false);

    w.row().status = 'MATCHED';
    expect(await w.service.listPaymentCandidates(ORG, ROW, {})).toEqual([]);
  });

  // guards: BR-BANK-050
  it('типовий період: з дати операції − 14 днів до кінця київської доби операції', async () => {
    const w = await makeWorld();
    inRow(w); // операція 28.09.2026
    // 13.09 23:59 за Києвом (20:59 UTC) — поза періодом; 14.09 00:00 за Києвом — у ньому.
    seedPayment(w, { id: PAY(1), createdAt: new Date('2026-09-13T20:59:00Z') });
    seedPayment(w, { id: PAY(2), createdAt: new Date('2026-09-13T21:00:00Z') });
    // 28.09 23:30 за Києвом — ще доба операції; 29.09 00:30 — уже ні.
    seedPayment(w, { id: PAY(3), createdAt: new Date('2026-09-28T20:30:00Z') });
    seedPayment(w, { id: PAY(4), createdAt: new Date('2026-09-28T21:30:00Z') });

    const ids = (await w.service.listPaymentCandidates(ORG, ROW, {})).map(c => c.id).sort();
    expect(ids).toEqual([PAY(2), PAY(3)]);

    const wide = await w.service.listPaymentCandidates(ORG, ROW, {
      from: '2026-09-01',
      to: '2026-09-30',
    });
    expect(wide.map(c => c.id).sort()).toEqual([PAY(1), PAY(2), PAY(3), PAY(4)]);
  });

  // guards: BR-BANK-050
  it('період довший за 92 дні або перевернутий → 400; рівно 92 — можна', async () => {
    const w = await makeWorld();
    inRow(w);
    const range = (from: string, to: string) =>
      w.service.listPaymentCandidates(ORG, ROW, { from, to });

    await expect(range('2026-06-01', '2026-09-02')).rejects.toThrow(
      translateError('err.bankStatement.paymentCandidatesRange', 'uk'),
    );
    await expect(range('2026-09-28', '2026-09-01')).rejects.toThrow(BadRequestException);
    await expect(range('2026-06-02', '2026-09-02')).resolves.toEqual([]);
  });

  // guards: BR-BANK-050
  it('пошук: контрагент або номер рахунку', async () => {
    const w = await makeWorld();
    inRow(w);
    w.db.seed('invoice', { id: INVOICE, orgId: ORG, number: 'INV-0042' });
    seedPayment(w, { id: PAY(1), invoiceId: INVOICE });
    seedPayment(w, { id: PAY(2), counterpartyId: ID.both });

    const byInvoice = await w.service.listPaymentCandidates(ORG, ROW, { q: '0042' });
    expect(byInvoice.map(c => c.id)).toEqual([PAY(1)]);
    expect(byInvoice[0]).toMatchObject({ invoiceNumber: 'INV-0042' });
    const byName = await w.service.listPaymentCandidates(ORG, ROW, { q: 'агент 32' });
    expect(byName.map(c => c.id)).toEqual([PAY(2)]);
  });

  // guards: BR-BANK-051
  it('список: вхідний нерознесений рядок несе hasPaymentCandidate (лише та сама сума); інші — без поля', async () => {
    const w = await makeWorld();
    inRow(w);
    w.addRow({ id: ID.tx2, externalId: 'ext-2', direction: 'IN', amount: dec(42) });
    w.addRow({
      id: '00000000-0000-4000-8000-000000000003',
      externalId: 'ext-3',
      direction: 'IN',
      status: 'MATCHED',
    });
    seedPayment(w, { id: PAY(1) }); // на суму ROW і рядка №3
    seedPayment(w, { id: PAY(2), amount: dec(41.99) });

    const { items } = await w.service.list(ORG, {});
    const byId = new Map(items.map(i => [i.id, i]));
    expect(byId.get(ROW)?.hasPaymentCandidate).toBe(true);
    expect(byId.get(ID.tx2)?.hasPaymentCandidate).toBe(false);
    expect(byId.get('00000000-0000-4000-8000-000000000003')).not.toHaveProperty(
      'hasPaymentCandidate',
    );
  });

  // guards: BR-BANK-051
  it('hasExactCandidateOf: лише оплата того самого контрагента на ту саму суму', async () => {
    const w = await makeWorld();
    inRow(w);
    seedPayment(w, { id: PAY(1), counterpartyId: ID.both });

    expect(await w.service.hasExactCandidateOf(ORG, ROW, ID.client)).toBe(false);
    expect(await w.service.hasExactCandidateOf(ORG, ROW, ID.both)).toBe(true);
    w.db.get('payment', PAY(1)).reversedAt = new Date();
    expect(await w.service.hasExactCandidateOf(ORG, ROW, ID.both)).toBe(false);
  });
});

describe('BankReconciliationService — походження оплати з рядка (BR-PAY-037)', () => {
  // guards: BR-PAY-037
  it('рознесення, що створює оплату, пише походження в тій самій транзакції', async () => {
    const w = await makeWorld();
    inRow(w);

    await w.service.matchTransaction(
      ORG,
      ROW,
      { type: 'SERVICE', counterpartyId: ID.client },
      USER,
    );
    expect(w.db.get('payment', ID.payment)).toMatchObject({ originBankTransactionId: ROW });
    expect(w.row().paymentId).toBe(ID.payment);
  });

  // guards: BR-PAY-037
  it('збій після створення оплати — відкочено й оплату з походженням', async () => {
    const w = await makeWorld();
    inRow(w);
    // Посилання `paymentId` у рядку не записалось (рядок перехопили).
    w.tx.bankTransaction.updateMany
      .mockImplementationOnce(w.tx.bankTransaction.updateMany.getMockImplementation()!)
      .mockResolvedValueOnce({ count: 0 });

    await expect(
      w.service.matchTransaction(ORG, ROW, { type: 'SERVICE', counterpartyId: ID.client }, USER),
    ).rejects.toThrow(ConflictException);
    expect(w.db.rows('payment')).toHaveLength(0);
    expect(w.row()).toMatchObject(FREE_ROW);
  });

  // guards: BR-PAY-037
  it('внесення з рознесенням (BR-BANK-041) теж пише походження — id щойно внесеного рядка', async () => {
    const w = await makeWorld();

    const res = await w.service.createManual(
      ORG,
      {
        bankAccountId: ID.account,
        direction: 'IN',
        amount: 250,
        operationDate: '2026-09-28',
        allocation: { type: 'PREPAYMENT', counterpartyId: ID.client },
      },
      USER,
    );
    expect(w.db.get('payment', ID.payment).originBankTransactionId).toBe(res.id);
  });
});
