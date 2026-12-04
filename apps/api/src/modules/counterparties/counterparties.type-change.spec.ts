import { describe, it, expect, vi } from 'vitest';
import { BadRequestException } from '@nestjs/common';
import { translateError } from '@sto/shared';
import { CounterpartiesService } from './counterparties.service';
import type { PrismaService } from '../../prisma/prisma.service';

/**
 * Зміна типу контрагента (BR-CP-020, рішення власника 2026-10-30, TECH-DEBT (б) №1).
 *
 * Розширити роль (`CLIENT`/`SUPPLIER` → `BOTH`) можна завжди; забрати роль — лише коли в неї немає
 * невидалених документів. Фейкова Prisma ВИКОНУЄ `where` лічильників (orgId, контрагент, deletedAt):
 * видалений документ, документ іншої організації чи іншого контрагента зміну не блокують —
 * без цього тест не відрізнив би «рахує документи цього контрагента» від «рахує будь-що».
 */

const ORG = '0a000000-0000-4000-8000-000000000001';
const OTHER_ORG = '0b000000-0000-4000-8000-000000000002';
const CP = '0c000000-0000-4000-8000-00000000000c';
const OTHER_CP = '0d000000-0000-4000-8000-00000000000d';

type Row = Record<string, unknown>;
type Where = Record<string, unknown>;

/** Рівність за кожним ключем `where`; `deletedAt: null` — лише невидалені. */
function matches(row: Row, where: Where): boolean {
  return Object.entries(where).every(([k, v]) => (v === null ? row[k] == null : row[k] === v));
}

function table(rows: Row[] = []) {
  return {
    count: vi.fn((args: { where: Where }) =>
      Promise.resolve(rows.filter(r => matches(r, args.where)).length),
    ),
  };
}

const live = (extra: Row): Row => ({ orgId: ORG, deletedAt: null, ...extra });

function setup(
  type: 'CLIENT' | 'SUPPLIER' | 'BOTH',
  docs: Partial<
    Record<
      'workOrder' | 'invoice' | 'payment' | 'purchaseOrder' | 'supplierReturn' | 'supplierPayment',
      Row[]
    >
  > = {},
) {
  const existing = {
    type,
    companyName: 'ТОВ Тест',
    firstName: null,
    lastName: null,
    marketingConsent: false,
  };
  const update = vi.fn((args: { data: Row }) =>
    Promise.resolve({
      id: CP,
      orgId: ORG,
      ...existing,
      ...args.data,
      edrpou: null,
      vatPayer: false,
      phone: null,
      email: null,
      notes: null,
      legalForm: null,
      legalAddress: null,
      actualAddress: null,
      bankAccount: null,
      bankName: null,
      contactPerson: null,
      taxNumber: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
      settlementAccount: null,
    }),
  );
  const tables = {
    workOrder: table(docs.workOrder),
    invoice: table(docs.invoice),
    payment: table(docs.payment),
    purchaseOrder: table(docs.purchaseOrder),
    supplierReturn: table(docs.supplierReturn),
    supplierPayment: table(docs.supplierPayment),
  };
  const prisma = {
    counterparty: { findFirst: vi.fn().mockResolvedValue(existing), update },
    ...tables,
  } as unknown as PrismaService;
  const service = new CounterpartiesService(
    prisma,
    null as never, // documentNumberService
    null as never, // audit (userId не передаємо)
    null as never, // counterpartyStatuses
  );
  return { service, update, tables };
}

const clientMsg = (workOrders: number, invoices: number, payments: number) =>
  translateError('err.counterparty.clientRoleHasDocuments', 'uk', {
    workOrders,
    invoices,
    payments,
  });
const supplierMsg = (purchaseOrders: number, supplierReturns: number, supplierPayments: number) =>
  translateError('err.counterparty.supplierRoleHasDocuments', 'uk', {
    purchaseOrders,
    supplierReturns,
    supplierPayments,
  });

describe('CounterpartiesService.update — зміна типу (BR-CP-020)', () => {
  // guards: BR-CP-020
  it('CLIENT → SUPPLIER із нарядами, рахунком і оплатою → 400 з кількістю кожного виду, без запису', async () => {
    const { service, update } = setup('CLIENT', {
      workOrder: [live({ counterpartyId: CP }), live({ counterpartyId: CP, status: 'CANCELLED' })],
      invoice: [live({ counterpartyId: CP })],
      payment: [{ orgId: ORG, counterpartyId: CP }],
    });

    const call = service.update(ORG, CP, { type: 'SUPPLIER' });

    await expect(call).rejects.toBeInstanceOf(BadRequestException);
    await expect(call).rejects.toThrow(clientMsg(2, 1, 1));
    expect(update).not.toHaveBeenCalled();
  });

  // guards: BR-CP-020
  it('BOTH → SUPPLIER: оплата клієнта (без deletedAt, зокрема сторнована) теж тримає роль', async () => {
    const { service, update } = setup('BOTH', {
      payment: [{ orgId: ORG, counterpartyId: CP, reversedAt: new Date() }],
    });

    await expect(service.update(ORG, CP, { type: 'SUPPLIER' })).rejects.toThrow(clientMsg(0, 0, 1));
    expect(update).not.toHaveBeenCalled();
  });

  // guards: BR-CP-020
  it('BOTH → CLIENT із замовленням, поверненням і оплатою постачальнику → 400 supplierRoleHasDocuments', async () => {
    const { service, update } = setup('BOTH', {
      purchaseOrder: [live({ supplierId: CP })],
      supplierReturn: [live({ supplierId: CP }), live({ supplierId: CP })],
      supplierPayment: [live({ supplierId: CP })],
    });

    await expect(service.update(ORG, CP, { type: 'CLIENT' })).rejects.toThrow(supplierMsg(1, 2, 1));
    expect(update).not.toHaveBeenCalled();
  });

  // guards: BR-CP-020
  it('SUPPLIER → CLIENT із живою оплатою постачальнику → 400; клієнтські документи не рахуються', async () => {
    const { service, update, tables } = setup('SUPPLIER', {
      supplierPayment: [live({ supplierId: CP })],
    });

    await expect(service.update(ORG, CP, { type: 'CLIENT' })).rejects.toThrow(supplierMsg(0, 0, 1));
    expect(update).not.toHaveBeenCalled();
    // Роль клієнта не забирається (з'являється) — її документи не питаються.
    expect(tables.workOrder.count).not.toHaveBeenCalled();
  });

  // guards: BR-CP-020
  it('CLIENT → SUPPLIER: видалені документи, чужа організація й інший контрагент не блокують', async () => {
    const { service, update } = setup('CLIENT', {
      workOrder: [
        live({ counterpartyId: CP, deletedAt: new Date() }),
        { orgId: OTHER_ORG, counterpartyId: CP, deletedAt: null },
        live({ counterpartyId: OTHER_CP }),
      ],
      invoice: [live({ counterpartyId: CP, deletedAt: new Date() })],
      payment: [{ orgId: ORG, counterpartyId: OTHER_CP }],
    });

    const res = await service.update(ORG, CP, { type: 'SUPPLIER' });

    expect(res.type).toBe('SUPPLIER');
    expect(update.mock.calls[0]?.[0].data).toMatchObject({ type: 'SUPPLIER' });
  });

  // guards: BR-CP-020
  it('SUPPLIER → CLIENT: видалене замовлення не блокує', async () => {
    const { service, update } = setup('SUPPLIER', {
      purchaseOrder: [live({ supplierId: CP, deletedAt: new Date() })],
    });

    await service.update(ORG, CP, { type: 'CLIENT' });

    expect(update).toHaveBeenCalledTimes(1);
  });

  // guards: BR-CP-020
  it('CLIENT → BOTH з нарядами проходить завжди — документи не рахуються, договір не потрібен', async () => {
    const { service, update, tables } = setup('CLIENT', {
      workOrder: [live({ counterpartyId: CP })],
      payment: [{ orgId: ORG, counterpartyId: CP }],
    });

    const res = await service.update(ORG, CP, { type: 'BOTH' });

    expect(res.type).toBe('BOTH');
    expect(update).toHaveBeenCalledTimes(1);
    for (const t of Object.values(tables)) expect(t.count).not.toHaveBeenCalled();
  });

  // guards: BR-CP-020
  it('SUPPLIER → BOTH із замовленнями проходить завжди', async () => {
    const { service, update } = setup('SUPPLIER', {
      purchaseOrder: [live({ supplierId: CP })],
    });

    await service.update(ORG, CP, { type: 'BOTH' });

    expect(update.mock.calls[0]?.[0].data).toMatchObject({ type: 'BOTH' });
  });

  // guards: BR-CP-020
  it('PATCH без зміни типу (той самий тип або без type) документів не рахує', async () => {
    const { service, update, tables } = setup('CLIENT', {
      workOrder: [live({ counterpartyId: CP })],
    });

    await service.update(ORG, CP, { type: 'CLIENT', notes: 'x' });
    await service.update(ORG, CP, { notes: 'y' });

    expect(update).toHaveBeenCalledTimes(2);
    for (const t of Object.values(tables)) expect(t.count).not.toHaveBeenCalled();
  });
});
