import { Test } from '@nestjs/testing';
import { BadRequestException } from '@nestjs/common';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { SettingsService } from './settings.service';
import { PrismaService } from '../../prisma/prisma.service';
import { REDIS_CLIENT } from '../../redis/redis.module';
import { NbuFetchScheduler } from '../exchange-rates/nbu-fetch.scheduler';
import { BankStatementPullScheduler } from '../bank-statements/bank-statement-pull.scheduler';
import { AuditService } from '../audit/audit.service';
import { HOST_LOOKUP } from '../../common/utils/host-lookup.token';
import { publicHostLookup } from '../../common/testing/host-lookup';

/**
 * Ставка ПДВ за замовчуванням не видаляється і не вимикається (2026-12-03). «За замовчуванням» —
 * два місця: прапорець `isDefault` у довіднику і `organisation_settings.defaultVatRateId`, який
 * getDefaultVatRate і картки документів беруть ПЕРШИМ. Видалення ставки — це isActive=false, тож
 * без перевірки налаштувань вимкнена ставка лишалась вибраною й ішла в нові документи; так само
 * PATCH налаштувань приймав уже вимкнену ставку.
 */
const ORG = 'org-1';
const SETTINGS_DEFAULT = 'tax-7'; // вибрана в налаштуваннях організації, isDefault=false

describe('SettingsService — ставка ПДВ за замовчуванням не видаляється і не вимикається', () => {
  let service: SettingsService;
  let prisma: {
    taxRate: {
      findFirst: ReturnType<typeof vi.fn>;
      findFirstOrThrow: ReturnType<typeof vi.fn>;
      updateMany: ReturnType<typeof vi.fn>;
      create: ReturnType<typeof vi.fn>;
    };
    organisationSettings: { findFirst: ReturnType<typeof vi.fn> };
    $transaction: ReturnType<typeof vi.fn>;
  };

  beforeEach(async () => {
    prisma = {
      taxRate: {
        findFirst: vi.fn(({ where }: { where: { id: string } }) =>
          Promise.resolve({
            id: where.id,
            name: `ПДВ ${where.id}`,
            rate: 7,
            isDefault: where.id === 'tax-20',
          }),
        ),
        findFirstOrThrow: vi.fn().mockResolvedValue({
          id: 'tax-0',
          name: 'ПДВ 0%',
          rate: 0,
          isDefault: false,
          isActive: false,
        }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        create: vi.fn(),
      },
      organisationSettings: {
        findFirst: vi.fn().mockResolvedValue({ defaultVatRateId: SETTINGS_DEFAULT }),
      },
      $transaction: vi.fn((fn: (tx: unknown) => unknown) => fn(prisma)),
    };
    const module = await Test.createTestingModule({
      providers: [
        SettingsService,
        { provide: PrismaService, useValue: prisma },
        { provide: AuditService, useValue: { record: vi.fn().mockResolvedValue(undefined) } },
        {
          provide: REDIS_CLIENT,
          useValue: { get: vi.fn(), set: vi.fn(), del: vi.fn().mockResolvedValue(1) },
        },
        { provide: NbuFetchScheduler, useValue: {} },
        { provide: BankStatementPullScheduler, useValue: {} },
        { provide: HOST_LOOKUP, useValue: publicHostLookup },
      ],
    }).compile();
    service = module.get(SettingsService);
  });

  // Мутація: прибрати перевірку defaultVatRateId в assertNotDefaultTaxRate → обидва кейси зелені
  // не будуть: запис іде (updateMany викликано).
  it('видалити ставку, вибрану в налаштуваннях організації, → 400, запису немає', async () => {
    const err = await service.deleteTaxRate(ORG, SETTINGS_DEFAULT).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as Error).message).toBe('Ставку за замовчуванням не можна видалити чи вимкнути');
    expect(prisma.taxRate.updateMany).not.toHaveBeenCalled();
  });

  it('вимкнути її через PATCH (isActive=false) → 400, запису немає', async () => {
    const err = await service
      .updateTaxRate(ORG, SETTINGS_DEFAULT, { isActive: false })
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(BadRequestException);
    expect(prisma.taxRate.updateMany).not.toHaveBeenCalled();
  });

  it('вимкнути ставку з прапорцем isDefault через PATCH → 400 (раніше блокувалось лише видалення)', async () => {
    const err = await service
      .updateTaxRate(ORG, 'tax-20', { isActive: false })
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(BadRequestException);
    expect(prisma.taxRate.updateMany).not.toHaveBeenCalled();
  });

  it('звичайну ставку видалити й вимкнути можна', async () => {
    await service.deleteTaxRate(ORG, 'tax-0');
    await service.updateTaxRate(ORG, 'tax-0', { isActive: false });

    expect(prisma.taxRate.updateMany).toHaveBeenCalledTimes(2);
  });

  // Мутація: прибрати перевірку в createTaxRate → create викликано з isDefault=true, isActive=false.
  it('створити ставку за замовчуванням одразу вимкненою → 400, запису немає', async () => {
    const err = await service
      .createTaxRate(ORG, { name: 'ПДВ 14%', rate: 14, isDefault: true, isActive: false })
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(BadRequestException);
    expect(prisma.taxRate.create).not.toHaveBeenCalled();
  });

  // Мутація: `isActive: dto.isActive ?? undefined` у гілці isDefault → вимкнена ставка стає типовою.
  it('зробити вимкнену ставку типовою (isDefault=true) → її вмикає той самий запис', async () => {
    await service.updateTaxRate(ORG, 'tax-0', { isDefault: true });

    expect(prisma.taxRate.updateMany).toHaveBeenLastCalledWith({
      where: { id: 'tax-0', orgId: ORG },
      data: expect.objectContaining({ isDefault: true, isActive: true }),
    });
  });

  it('PATCH налаштувань шукає ставку лише серед активних своєї організації', async () => {
    // Сам 400 на HTTP-рівні — settings.contract.spec («defaultVatRateId — лише ставка своєї
    // організації»); тут — що запит до довідника відсіює вимкнені.
    prisma.taxRate.findFirst.mockResolvedValueOnce(null);
    const err = await service
      .updateOrganisationSettings(ORG, { defaultVatRateId: 'tax-off' })
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(BadRequestException);
    expect(prisma.taxRate.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'tax-off', orgId: ORG, isActive: true } }),
    );
  });
});
