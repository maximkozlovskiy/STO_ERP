import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { CashRegistersService } from './cash-registers.service';

/**
 * BR-CASH-035 — касу, на якій є гроші, позначити на видалення не можна (рішення власника 2026-12-07,
 * TECH-DEBT №99). Видалена каса зникає з вкладки «Операції», тож готівка «зникла б» разом із нею,
 * а готівкову оплату такої каси не було б де сторнувати.
 *
 * Залишок читається під `FOR UPDATE` рядка каси, а кожна касова операція тримає той самий рядок
 * `FOR SHARE` (`CashService.createOperation`): позначка чекає операцій у дорозі, а операція, що
 * прийшла після, бачить касу видаленою (кейс у `cash.service.spec.ts`). Черга видач
 * (`pg_advisory_xact_lock`) тут не береться — інакше зустрічний порядок блокувань (review 2026-12-07).
 *
 * Mutation-verify (2026-12-07): прибрати перевірку залишку → три кейси 400 червоні; поріг `> 0`
 * замість `≠ 0` → кейс «від'ємний залишок» червоний.
 */
describe('CashRegistersService.remove — каса з грошима (BR-CASH-035)', () => {
  const ORG = 'org-1';
  const REG = 'reg-1';
  let prisma: {
    cashRegister: { findFirst: ReturnType<typeof vi.fn>; updateMany: ReturnType<typeof vi.fn> };
    cashShift: { findFirst: ReturnType<typeof vi.fn> };
    $queryRaw: ReturnType<typeof vi.fn>;
    $transaction: ReturnType<typeof vi.fn>;
  };
  const cache = { get: vi.fn(), set: vi.fn(), del: vi.fn().mockResolvedValue(undefined) };
  let cash: { getBalance: ReturnType<typeof vi.fn> };
  let svc: CashRegistersService;

  beforeEach(() => {
    prisma = {
      cashRegister: {
        findFirst: vi.fn().mockResolvedValue({ branchId: 'b1', currency: { code: 'UAH' } }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      cashShift: { findFirst: vi.fn().mockResolvedValue(null) },
      $queryRaw: vi.fn().mockResolvedValue([{ id: 'reg' }]),
      $transaction: vi.fn(),
    };
    prisma.$transaction.mockImplementation((fn: (tx: unknown) => Promise<unknown>) => fn(prisma));
    cash = { getBalance: vi.fn().mockResolvedValue(0) };
    svc = new CashRegistersService(prisma as never, cache as never, cash as never);
  });

  // guards: BR-CASH-035
  it.each([
    ['гроші є', 0.01],
    ['від\u2019ємний залишок (недостача)', -50],
    ['велика сума', 12500.5],
  ])('%s → 400 з сумою й валютою, позначки немає', async (_label, balance) => {
    cash.getBalance.mockResolvedValue(balance);
    const err = await svc.remove(ORG, REG).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as Error).message).toMatch(/^На касі є гроші: .+ UAH\./);
    expect(prisma.cashRegister.updateMany).not.toHaveBeenCalled();
  });

  // guards: BR-CASH-035
  it('нульовий залишок → касу позначено на видалення (м\u2019яко, не фізично)', async () => {
    await svc.remove(ORG, REG);
    expect(prisma.cashRegister.updateMany).toHaveBeenCalledWith({
      where: { id: REG, orgId: ORG, deletedAt: null },
      data: { deletedAt: expect.any(Date) },
    });
  });

  // guards: BR-CASH-035
  it('порядок: FOR UPDATE рядка каси → залишок у тій самій транзакції → позначка', async () => {
    await svc.remove(ORG, REG);
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    const [strings, ...values] = prisma.$queryRaw.mock.calls[0] as [
      readonly string[],
      ...unknown[],
    ];
    const sql = strings.join('?');
    expect(sql).toContain('FROM cash_registers');
    expect(sql).toMatch(/FOR UPDATE\s*$/);
    expect(values).toEqual([REG, ORG]);
    expect(cash.getBalance).toHaveBeenCalledWith(ORG, REG, prisma);
    expect(prisma.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      cash.getBalance.mock.invocationCallOrder[0],
    );
    expect(cash.getBalance.mock.invocationCallOrder[0]).toBeLessThan(
      prisma.cashRegister.updateMany.mock.invocationCallOrder[0],
    );
  });

  // guards: BR-CASH-035
  it('чужа чи вже видалена каса → 404 до будь-якого блокування', async () => {
    prisma.cashRegister.findFirst.mockResolvedValue(null);
    await expect(svc.remove(ORG, REG)).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
    expect(prisma.cashRegister.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: REG, orgId: ORG, deletedAt: null } }),
    );
  });
});
