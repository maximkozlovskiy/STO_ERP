import { describe, it, expect } from 'vitest';
import { bankTxKey, type RawTx } from './bank-reconciliation.service';
import { ID, OP_DATE, ORG, ROW_AMOUNT, makeWorld } from './bank-reconciliation.world.spec-fixture';

// Аспект: дублі імпорту виписки — ключ транзакції банку externalId + напрям (BR-BANK-002) і
// пропущені дублі поіменно (BR-BANK-049, рішення власника 2026-10-30, TECH-DEBT (б) №8).
// Фейкова база (world) виконує `where` і вставляє як INSERT … ON CONFLICT DO NOTHING на ключі
// orgId + bankAccountId + externalId + direction — разом із видаленими рядками.
//
// Mutation-verify:
//  · ключ без напряму в `bankTxKey` (лише externalId) → «той самий externalId з іншим напрямом…»;
//  · прев'ю дедупить лише за externalId → «прев'ю: duplicate лише для того самого напряму»;
//  · applyImport не відкидає повтор у файлі → «повтор у файлі…»;
//  · skippedRows без рядків, що вже є в базі → «повторний імпорт того самого файла…».

const applyRow = (over: Record<string, unknown> = {}) => ({
  externalId: 'stmt-1',
  operationDate: '2026-09-28',
  amount: ROW_AMOUNT,
  direction: 'IN' as const,
  payerName: 'ТОВ Клієнт',
  purpose: 'Оплата за ремонт',
  ...over,
});

const raw = (over: Partial<RawTx> = {}): RawTx => ({
  externalId: 'stmt-1',
  operationDate: OP_DATE,
  amount: ROW_AMOUNT,
  direction: 'IN',
  payerName: 'ТОВ Клієнт',
  ...over,
});

describe('BankReconciliationService.applyImport — пропущені дублі (BR-BANK-049)', () => {
  // guards: BR-BANK-002, BR-BANK-049
  it('повторний імпорт того самого файла: нічого не заведено, кожен рядок — у skippedRows', async () => {
    const w = await makeWorld();
    const rows = [
      applyRow({ externalId: 'a', amount: 100 }),
      applyRow({ externalId: 'b', direction: 'OUT', amount: 250.5, payerName: 'ТОВ Пост' }),
    ];
    const first = await w.service.applyImport(ORG, { bankAccountId: ID.account, rows });

    const second = await w.service.applyImport(ORG, { bankAccountId: ID.account, rows });

    expect(first).toEqual({ created: 2, skipped: 0, skippedRows: [] });
    expect(second).toEqual({
      created: 0,
      skipped: 2,
      skippedRows: [
        {
          externalId: 'a',
          operationDate: '2026-09-28',
          amount: 100,
          direction: 'IN',
          payerName: 'ТОВ Клієнт',
          purpose: 'Оплата за ремонт',
        },
        {
          externalId: 'b',
          operationDate: '2026-09-28',
          amount: 250.5,
          direction: 'OUT',
          payerName: 'ТОВ Пост',
          purpose: 'Оплата за ремонт',
        },
      ],
    });
    expect(w.db.rows('bankTransaction')).toHaveLength(2);
  });

  // guards: BR-BANK-049
  it('ключ є серед ВИДАЛЕНИХ рядків рахунку → рядок пропущено й названо', async () => {
    const w = await makeWorld();
    w.addRow({ externalId: 'gone', direction: 'IN', deletedAt: new Date('2026-10-01') });

    const res = await w.service.applyImport(ORG, {
      bankAccountId: ID.account,
      rows: [applyRow({ externalId: 'gone' }), applyRow({ externalId: 'new' })],
    });

    expect(res.created).toBe(1);
    expect(res.skippedRows.map(r => r.externalId)).toEqual(['gone']);
    expect(res.skipped).toBe(1);
  });

  // guards: BR-BANK-049
  it('повтор ключа в самому файлі: перше входження заведено, повтор — у skippedRows', async () => {
    const w = await makeWorld();

    const res = await w.service.applyImport(ORG, {
      bankAccountId: ID.account,
      rows: [
        applyRow({ externalId: 'x', amount: 10 }),
        applyRow({ externalId: 'y', amount: 20 }),
        applyRow({ externalId: 'x', amount: 10 }),
      ],
    });

    expect(res.created).toBe(2);
    expect(res.skipped).toBe(1);
    expect(res.skippedRows).toEqual([expect.objectContaining({ externalId: 'x', amount: 10 })]);
    expect(w.db.rows('bankTransaction').map(r => r.externalId)).toEqual(['x', 'y']);
  });

  // guards: BR-BANK-002
  it('той самий externalId з іншим напрямом — інша транзакція: заводиться і з бази, і в одному файлі', async () => {
    const w = await makeWorld();
    w.addRow({ externalId: 'same', direction: 'IN' });

    const res = await w.service.applyImport(ORG, {
      bankAccountId: ID.account,
      rows: [
        applyRow({ externalId: 'same', direction: 'OUT' }),
        applyRow({ externalId: 'pair', direction: 'IN' }),
        applyRow({ externalId: 'pair', direction: 'OUT' }),
      ],
    });

    expect(res).toEqual({ created: 3, skipped: 0, skippedRows: [] });
    const keys = w.db
      .rows('bankTransaction')
      .map(r => bankTxKey(r.externalId as string, r.direction as 'IN' | 'OUT'));
    expect(keys.sort()).toEqual(
      [
        bankTxKey('same', 'IN'),
        bankTxKey('same', 'OUT'),
        bankTxKey('pair', 'IN'),
        bankTxKey('pair', 'OUT'),
      ].sort(),
    );
  });

  // guards: BR-BANK-002
  it('той самий ключ в ІНШОМУ рахунку дублем не є', async () => {
    const w = await makeWorld();
    w.addRow({ externalId: 'shared', direction: 'IN', bankAccountId: ID.account2 });

    const res = await w.service.applyImport(ORG, {
      bankAccountId: ID.account,
      rows: [applyRow({ externalId: 'shared' })],
    });

    expect(res).toMatchObject({ created: 1, skipped: 0 });
  });
});

describe('BankReconciliationService.previewImport — дубль за externalId + напрям (BR-BANK-002)', () => {
  // guards: BR-BANK-002
  it('прев’ю: duplicate лише для того самого напряму; інший напрям — звичайний рядок', async () => {
    const w = await makeWorld();
    w.addRow({ externalId: 'e1', direction: 'IN' });

    const rows = await w.service.previewImport(ORG, ID.account, [
      raw({ externalId: 'e1', direction: 'IN' }),
      raw({ externalId: 'e1', direction: 'OUT' }),
    ]);

    expect(rows.map(r => [r.direction, r.matchStatus])).toEqual([
      ['IN', 'duplicate'],
      ['OUT', 'notFound'],
    ]);
  });

  // guards: BR-BANK-002
  it('прев’ю: видалений рядок рахунку з тим самим ключем — теж duplicate (імпорт його пропустить)', async () => {
    const w = await makeWorld();
    w.addRow({ externalId: 'e1', direction: 'OUT', deletedAt: new Date('2026-10-01') });

    const [row] = await w.service.previewImport(ORG, ID.account, [
      raw({ externalId: 'e1', direction: 'OUT' }),
    ]);

    expect(row!.matchStatus).toBe('duplicate');
  });
});

describe('BankReconciliationService.resolveBatch — ключ із напрямом (BR-BANK-002)', () => {
  // guards: BR-BANK-002
  it('два рядки з однаковим externalId і різним напрямом — два окремі матчі', async () => {
    const w = await makeWorld();

    const res = await w.service.resolveBatch(ORG, [
      raw({ externalId: 'dup', direction: 'IN' }),
      raw({ externalId: 'dup', direction: 'OUT' }),
    ]);

    expect(res.size).toBe(2);
    expect(res.has(bankTxKey('dup', 'IN'))).toBe(true);
    expect(res.has(bankTxKey('dup', 'OUT'))).toBe(true);
  });
});
