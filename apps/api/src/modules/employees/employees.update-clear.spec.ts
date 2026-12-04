import { BadRequestException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { employeeUpdateSchema, type EmployeeUpdateValues } from '@sto/shared';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { EmployeesService } from './employees.service';
import { PrismaService } from '../../prisma/prisma.service';

/**
 * PATCH /employees/:id — очищення телефону, e-mail і дат прийому / звільнення.
 *
 * TECH-DEBT (а) 2026-11-01: картка працівника слала `phone || undefined` (ключ зникав), а
 * `employeeUpdateSchema` (`optionalString`) робила з '' і null `undefined` — PATCH 200, у БД старе.
 * Тіло проходить ту саму `ZodValidationPipe`, що й контролер, далі — `EmployeesService.update`.
 */
const ORG = 'org-1';
const EMP_ID = '11111111-1111-4111-8111-111111111111';

describe('EmployeesService.update — очищення полів', () => {
  let service: EmployeesService;
  const txUpdate = vi.fn();
  const findFirst = vi.fn();
  const transaction = vi.fn();

  const pipe = (body: Record<string, unknown>) =>
    new ZodValidationPipe<EmployeeUpdateValues>(employeeUpdateSchema).transform(body);

  beforeEach(async () => {
    txUpdate.mockReset().mockImplementation(({ data }: { data: Record<string, unknown> }) =>
      Promise.resolve({
        id: EMP_ID,
        orgId: ORG,
        userId: null,
        firstName: 'Іван',
        lastName: 'Коваль',
        role: 'MECHANIC',
        status: 'ACTIVE',
        rateScheme: null,
        allBranches: false,
        createdAt: new Date('2026-10-01T08:00:00Z'),
        updatedAt: new Date('2026-10-13T08:00:00Z'),
        deletedAt: null,
        employeeZones: [],
        employeeLifts: [],
        employeeWorkCategories: [],
        employeeBranches: [],
        ...data,
      }),
    );
    const tx = { employee: { update: txUpdate }, authAccount: { updateMany: vi.fn() } };
    const prisma = {
      employee: {
        findFirst: findFirst.mockReset().mockResolvedValue({
          id: EMP_ID,
          status: 'ACTIVE',
          dateOfHire: null,
          dateOfFire: null,
        }),
        update: vi.fn(),
      },
      authAccount: { updateMany: vi.fn() },
      $transaction: transaction
        .mockReset()
        .mockImplementation((cb: (t: typeof tx) => unknown) => Promise.resolve(cb(tx))),
    };
    const module = await Test.createTestingModule({
      providers: [EmployeesService, { provide: PrismaService, useValue: prisma }],
    }).compile();
    service = module.get(EmployeesService);
  });

  const writtenData = (): Record<string, unknown> =>
    (txUpdate.mock.calls[0]![0] as { data: Record<string, unknown> }).data;

  it.each([['phone'], ['email'], ['dateOfHire'], ['dateOfFire']])(
    "%s: '' з картки → null у employee.update",
    async field => {
      await service.update(ORG, EMP_ID, pipe({ [field]: '' }));
      expect(writtenData()).toHaveProperty(field, null);
    },
  );

  // Review 2026-11-04: дати на clearableString пропускали 'not-a-date' → `new Date(...)` → Prisma 500.
  // Мутація: повернути `clearableString()` датам у employeeUpdateSchema → кейс червоніє.
  it.each([['dateOfHire'], ['dateOfFire']])(
    '%s: не дата → 400 від pipe, у базу нічого не йде',
    field => {
      expect(() => pipe({ [field]: 'not-a-date' })).toThrow(BadRequestException);
      expect(txUpdate).not.toHaveBeenCalled();
    },
  );

  // guards: BR-EMP-004
  // Bug #1039: `Date.parse` пропускав 31.02 (у БД — 03.03), 'hello 5' (2001 рік), а рік 0000 і
  // п'ятизначний доходили до Postgres → 500. Мутація: повернути `Date.parse` у calendarDate
  // (`@sto/shared` validators) → ці кейси червоніють.
  it.each([
    ['dateOfHire', '2026-02-31'],
    ['dateOfHire', 'hello 5'],
    ['dateOfFire', '0000-01-01'],
    ['dateOfFire', '99999-01-01'],
  ])('%s = %s → 400 від pipe, у базу нічого не йде', (field, value) => {
    expect(() => pipe({ [field]: value })).toThrow(BadRequestException);
    expect(txUpdate).not.toHaveBeenCalled();
  });

  it('телефон очищено (null) — e-mail і дати, яких не чіпали, не потрапляють у data', async () => {
    await service.update(ORG, EMP_ID, pipe({ phone: null }));
    const data = writtenData();
    expect(data).toHaveProperty('phone', null);
    expect('email' in data).toBe(false);
    expect('dateOfHire' in data).toBe(false);
    expect('dateOfFire' in data).toBe(false);
  });

  // guards: BR-EMP-005
  // Bug #1071: дати визначають дні окладу (BR-PAYR-006). «Звільнений раніше, ніж прийнятий» мовчки
  // давав 0 днів окладу — типово після повторного прийому зі старою датою звільнення. PATCH міняє одне
  // поле — порівнюється з ЗБЕРЕЖЕНИМ другим. Мутація: прибрати assertFireNotBeforeHire з update →
  // перші два кейси червоніють.
  describe('звільнення не раніше прийому (BR-EMP-005)', () => {
    const stored = (dateOfHire: string | null, dateOfFire: string | null) =>
      findFirst.mockResolvedValue({
        id: EMP_ID,
        status: 'ACTIVE',
        dateOfHire: dateOfHire ? new Date(dateOfHire) : null,
        dateOfFire: dateOfFire ? new Date(dateOfFire) : null,
      });

    it('нова дата прийому пізніше збереженого звільнення → 400, у базу нічого не йде', async () => {
      stored(null, '2026-11-30');
      await expect(service.update(ORG, EMP_ID, pipe({ dateOfHire: '2026-12-01' }))).rejects.toThrow(
        'Дата звільнення не може бути раніше дати прийому',
      );
      expect(txUpdate).not.toHaveBeenCalled();
    });

    it('дата звільнення раніше збереженого прийому → 400', async () => {
      stored('2026-12-10', null);
      await expect(service.update(ORG, EMP_ID, pipe({ dateOfFire: '2026-12-09' }))).rejects.toThrow(
        BadRequestException,
      );
      expect(txUpdate).not.toHaveBeenCalled();
    });

    it('повторний прийом: нова дата прийому + очищене звільнення → 200; той самий день — теж', async () => {
      stored('2025-01-10', '2026-06-30');
      await service.update(ORG, EMP_ID, pipe({ dateOfHire: '2026-12-01', dateOfFire: '' }));
      expect(writtenData()).toMatchObject({ dateOfFire: null });

      txUpdate.mockClear();
      stored('2026-12-01', null);
      await service.update(ORG, EMP_ID, pipe({ dateOfFire: '2026-12-01' }));
      expect(txUpdate).toHaveBeenCalledTimes(1);
    });

    it('створення з датою звільнення раніше прийому → 400 до транзакції', async () => {
      await expect(
        service.create(ORG, {
          firstName: 'Іван',
          lastName: 'Коваль',
          role: 'MECHANIC',
          rateScheme: { type: 'percent_normo', params: { percent: 10 } },
          dateOfHire: '2026-12-10',
          dateOfFire: '2026-12-01',
        } as Parameters<EmployeesService['create']>[1]),
      ).rejects.toThrow('Дата звільнення не може бути раніше дати прийому');
      expect(transaction).not.toHaveBeenCalled();
    });
  });
});
