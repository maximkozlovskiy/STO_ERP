import { ValidationPipe } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { FastifyAdapter } from '@nestjs/platform-fastify';
import { validationExceptionFactory } from '../../common/pipes/validation-error.factory';
import { Test } from '@nestjs/testing';
import { vi, describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { SettingsController } from './settings.controller';
import { SettingsService } from './settings.service';
import { PrismaService } from '../../prisma/prisma.service';
import { REDIS_CLIENT } from '../../redis/redis.module';
import { NbuFetchScheduler } from '../exchange-rates/nbu-fetch.scheduler';
import { BankStatementPullScheduler } from '../bank-statements/bank-statement-pull.scheduler';
import { AuditService } from '../audit/audit.service';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../../auth/guards/roles.guard';
import { ROLES_KEY } from '../../auth/decorators/roles.decorator';
import { HOST_LOOKUP } from '../../common/utils/host-lookup.token';
import { publicHostLookup } from '../../common/testing/host-lookup';
import { UI_FEATURES_DEFAULTS } from './settings.dto';

// Mutable Postgres row state across calls — lets us simulate the upsert + read pattern.
let orgRow: {
  orgId: string;
  currency: string;
  vatMode: 'NONE' | 'EXCLUSIVE' | 'INCLUSIVE';
  defaultVatRateId: string | null;
  invoiceDueDays: number;
  autoArchiveDays: number;
  defaultWarrantyDays: number;
  requireClientApproval: boolean;
  allowPartialPayment: boolean;
  brandTheme: string;
  costMethod: 'FIFO' | 'FEFO' | 'LIFO' | 'AVG_COST';
  // Bug #0a / #84: ці поля додані у схему і DTO, але мапінг service.mapOrgSettings
  // тимчасово їх не повертав. Зберігати їх у мок-рядку — і верифікувати у тестах нижче.
  followUpActive: boolean;
  followUpDays: number;
  uiFeatures: Record<string, unknown>;
  // Bug #446: нові boolean-поля додані у DTO + service mapping (commit 307d1e39).
  // Мають бути у моку — інакше mapOrgSettings повертає undefined → contract test fail.
  recalcPlannedHoursFromLines: boolean;
  // commit 5d526ba9: recalcActualHoursFromLines додано у DTO + service mapping.
  // Той самий патерн що й Bug #446 — без нього contract test silently повертає
  // undefined у GET /settings/organisation для нового поля.
  recalcActualHoursFromLines: boolean;
  supplierOrderSendMode: string;
  supplierAnalogPolicy: string;
  supplierDefaultStrategy: string;
  supplierOptimalPriceWeight: number;
  supplierAllowSplit: boolean;
  supplierAllowAnalogsInAuto: boolean;
  supplierOfferTtlMinutes: number;
  supplierOfferRetentionDays: number;
  supplierOrderPollIntervalMinutes: number;
  supplierCatalogSyncIntervalMinutes: number;
  supplierUnknownDeliveryDays: number;
  updatedAt: Date;
};

function freshOrgRow() {
  orgRow = {
    orgId: 'org-1',
    currency: 'UAH',
    vatMode: 'NONE',
    defaultVatRateId: null,
    invoiceDueDays: 14,
    autoArchiveDays: 90,
    defaultWarrantyDays: 30,
    requireClientApproval: false,
    allowPartialPayment: true,
    brandTheme: 'blue',
    costMethod: 'FIFO',
    followUpActive: false,
    followUpDays: 90,
    uiFeatures: { ...UI_FEATURES_DEFAULTS },
    recalcPlannedHoursFromLines: true,
    recalcActualHoursFromLines: true,
    supplierOrderSendMode: 'MANUAL',
    supplierAnalogPolicy: 'CATALOG_ONLY',
    supplierDefaultStrategy: 'OPTIMAL',
    supplierOptimalPriceWeight: 0.7,
    supplierAllowSplit: true,
    supplierAllowAnalogsInAuto: false,
    supplierOfferTtlMinutes: 60,
    supplierOfferRetentionDays: 7,
    supplierOrderPollIntervalMinutes: 30,
    supplierCatalogSyncIntervalMinutes: 360,
    supplierUnknownDeliveryDays: 7,
    updatedAt: new Date('2026-01-01T00:00:00Z'),
  };
}

// Ставки ПДВ для перевірки defaultVatRateId: своя організація і чужа (FK + tenant, 2026-12-03).
const ORG_ID = 'org-1';
const OWN_TAX_RATE_ID = '5b0c3f1e-6a2d-4c8e-9f10-2a3b4c5d6e7f';
const FOREIGN_TAX_RATE_ID = '9d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a';

const prismaMock = {
  organisationSettings: {
    findUnique: vi.fn().mockImplementation(() => Promise.resolve(orgRow)),
    upsert: vi.fn().mockImplementation(({ update }: { update: Record<string, unknown> }) => {
      // merge incoming update into row, mimic Prisma behaviour
      const next = { ...orgRow, ...update };
      // Json column: replace, do not deep-merge
      if ('uiFeatures' in update) next.uiFeatures = update.uiFeatures as Record<string, unknown>;
      next.updatedAt = new Date();
      orgRow = next as typeof orgRow;
      return Promise.resolve(orgRow);
    }),
  },
  garageBranch: { findFirst: vi.fn() },
  // Назва організації для шапки меню (GET /settings/branding).
  organisation: { findFirst: vi.fn().mockResolvedValue({ name: 'СТО «Мотор»' }) },
  branchSettings: { findUnique: vi.fn(), upsert: vi.fn(), findFirst: vi.fn() },
  // Bug #359/#361: SettingsService.updateOrganisationSettings перевіряє існування
  // currency code у Currency таблиці перед збереженням. Mock повертає row для
  // valid codes (UAH/USD/EUR) і null для unknown.
  currency: {
    findFirst: vi.fn().mockImplementation(({ where }: { where: { code?: string } }) => {
      const validCodes = new Set(['UAH', 'USD', 'EUR']);
      return Promise.resolve(
        where.code && validCodes.has(where.code) ? { id: `cur-${where.code}` } : null,
      );
    }),
  },
  // Ставка ПДВ за замовчуванням: лише ставка своєї організації (FK + tenant, 2026-12-03).
  taxRate: {
    findFirst: vi
      .fn()
      .mockImplementation(({ where }: { where: { id?: string; orgId?: string } }) =>
        Promise.resolve(
          where.id === OWN_TAX_RATE_ID && where.orgId === ORG_ID ? { id: OWN_TAX_RATE_ID } : null,
        ),
      ),
  },
};

const redisMock = {
  get: vi.fn().mockResolvedValue(null),
  set: vi.fn().mockResolvedValue('OK'),
  del: vi.fn().mockResolvedValue(1),
};

let jwtAllow = true;
let userRole: 'OWNER' | 'ADMIN' | 'RECEPTIONIST' = 'OWNER';
const mockJwtGuard = {
  canActivate: vi.fn().mockImplementation(ctx => {
    if (!jwtAllow) return false;
    const req = ctx.switchToHttp().getRequest();
    req.user = { sub: 'emp-1', orgId: 'org-1', role: userRole };
    return true;
  }),
};
// RolesGuard is overridden to accept all roles in this test — we only test HTTP contract here,
// authorization is verified separately in unit tests.
const mockRolesGuard = { canActivate: vi.fn().mockReturnValue(true) };

describe('Settings — HTTP Contract', () => {
  let app: NestFastifyApplication;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [SettingsController],
      providers: [
        SettingsService,
        { provide: PrismaService, useValue: prismaMock },
        { provide: REDIS_CLIENT, useValue: redisMock },
        {
          provide: NbuFetchScheduler,
          useValue: { triggerManualFetch: vi.fn(), fetchDaily: vi.fn() },
        },
        { provide: BankStatementPullScheduler, useValue: { rescheduleForOrg: vi.fn() } },
        { provide: AuditService, useValue: { record: vi.fn().mockResolvedValue(undefined) } },
        // Фейковий DNS: SSRF-перевірка адрес провайдера при збереженні філії інакше резолвила б
        // справжні імена в мережі (flaky). Публічний фейк → перевірка проходить.
        { provide: HOST_LOOKUP, useValue: publicHostLookup },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue(mockJwtGuard)
      .overrideGuard(RolesGuard)
      .useValue(mockRolesGuard)
      .compile();

    app = module.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    app.useGlobalPipes(
      new ValidationPipe({
        transform: true,
        whitelist: true,
        forbidNonWhitelisted: true,
        exceptionFactory: validationExceptionFactory,
      }),
    );
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    jwtAllow = true;
    userRole = 'OWNER';
    freshOrgRow();
    vi.clearAllMocks();
    prismaMock.organisationSettings.findUnique.mockImplementation(() => Promise.resolve(orgRow));
    prismaMock.organisationSettings.upsert.mockImplementation(
      ({ update }: { update: Record<string, unknown> }) => {
        const next = { ...orgRow, ...update };
        if ('uiFeatures' in update) next.uiFeatures = update.uiFeatures as Record<string, unknown>;
        next.updatedAt = new Date();
        orgRow = next as typeof orgRow;
        return Promise.resolve(orgRow);
      },
    );
    redisMock.get.mockResolvedValue(null);
  });

  describe('GET /settings/ui-features', () => {
    it('повертає 200 з усіма 10 boolean ключами UiFeatures', async () => {
      const res = await app.inject({ method: 'GET', url: '/settings/ui-features' });
      expect(res.statusCode).toBe(200);
      const body = res.json() as Record<string, unknown>;
      for (const key of Object.keys(UI_FEATURES_DEFAULTS)) {
        expect(body).toHaveProperty(key);
        expect(typeof body[key]).toBe('boolean');
      }
    });

    it('повертає 403 коли JWT guard відмовив', async () => {
      jwtAllow = false;
      const res = await app.inject({ method: 'GET', url: '/settings/ui-features' });
      expect(res.statusCode).toBe(403);
    });
  });

  describe('PATCH /settings/organisation з uiFeatures', () => {
    it('partial update: вимикає лише один прапор, інші залишаються true', async () => {
      const res = await app.inject({
        method: 'PATCH',
        url: '/settings/organisation',
        payload: { uiFeatures: { toastEnabled: false } },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as { uiFeatures: Record<string, boolean> };
      expect(body.uiFeatures.toastEnabled).toBe(false);
      // Others must remain at defaults (true)
      expect(body.uiFeatures.unsavedGuardEnabled).toBe(true);
      expect(body.uiFeatures.stockIndicatorEnabled).toBe(true);
      expect(body.uiFeatures.commandPaletteEnabled).toBe(true);
    });

    it('whitelist: невідомі ключі та non-boolean значення відкидаються', async () => {
      const res = await app.inject({
        method: 'PATCH',
        url: '/settings/organisation',
        payload: {
          uiFeatures: {
            toastEnabled: false,
            // junk that must NOT be persisted
            evilKey: 'malicious-string',
            anotherKey: { nested: 'object' },
            stockIndicatorEnabled: 'not-a-boolean',
          },
        },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as { uiFeatures: Record<string, unknown> };
      // toggled key applied
      expect(body.uiFeatures.toastEnabled).toBe(false);
      // junk filtered out
      expect(body.uiFeatures).not.toHaveProperty('evilKey');
      expect(body.uiFeatures).not.toHaveProperty('anotherKey');
      // non-boolean ignored — must keep default true
      expect(body.uiFeatures.stockIndicatorEnabled).toBe(true);
    });

    it('наступний GET /settings/ui-features віддає merged стан', async () => {
      // Bust the cache so we actually re-fetch from Prisma stub.
      redisMock.get.mockResolvedValue(null);
      await app.inject({
        method: 'PATCH',
        url: '/settings/organisation',
        payload: { uiFeatures: { commandPaletteEnabled: false } },
      });
      const res = await app.inject({ method: 'GET', url: '/settings/ui-features' });
      expect(res.statusCode).toBe(200);
      const body = res.json() as Record<string, boolean>;
      expect(body.commandPaletteEnabled).toBe(false);
      expect(body.toastEnabled).toBe(true);
    });
  });

  // Bug #847: базова валюта потрібна касі, рахункам і нарядам у КОЖНОЇ ролі, а повні
  // налаштування організації читають лише власник і адміністратор.
  describe('GET /settings/base-currency', () => {
    it('повертає 200 і лише код базової валюти — без решти налаштувань організації', async () => {
      const res = await app.inject({ method: 'GET', url: '/settings/base-currency' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ currency: 'UAH' });
    });

    it('маршрут відкритий бухгалтеру й приймальні; налаштування — власнику, адміну, приймальні й механіку (дві останні — лише поля картки)', () => {
      const rolesOf = (method: keyof SettingsController) =>
        Reflect.getMetadata(ROLES_KEY, SettingsController.prototype[method]) as string[];
      expect(rolesOf('getBaseCurrency')).toEqual(
        expect.arrayContaining(['OWNER', 'ADMIN', 'ACCOUNTANT', 'RECEPTIONIST', 'STOREKEEPER']),
      );
      expect(rolesOf('getOrganisation')).toEqual([
        'OWNER',
        'ADMIN',
        'RECEPTIONIST',
        'MECHANIC',
        'STOREKEEPER',
        'ACCOUNTANT',
      ]);
    });
  });

  // Палітра скидалась до синьої після жорсткого оновлення: її застосовували лише сторінки
  // налаштувань. Тепер її читає оболонка застосунку в кожної ролі.
  describe('GET /settings/branding', () => {
    it('повертає 200 і лише палітру й назву організації — без решти налаштувань', async () => {
      const res = await app.inject({ method: 'GET', url: '/settings/branding' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ brandTheme: 'blue', orgName: 'СТО «Мотор»' });
      expect(prismaMock.organisation.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { orgId: 'org-1', deletedAt: null } }),
      );
    });

    it('картку організації не заповнено (назва порожня) → orgName null', async () => {
      prismaMock.organisation.findFirst.mockResolvedValueOnce({ name: '  ' });
      const res = await app.inject({ method: 'GET', url: '/settings/branding' });
      expect(res.json()).toEqual({ brandTheme: 'blue', orgName: null });
    });

    it('маршрут відкритий усім ролям персоналу, зокрема бухгалтеру', () => {
      const roles = Reflect.getMetadata(
        ROLES_KEY,
        SettingsController.prototype.getBranding,
      ) as string[];
      expect(roles).toEqual(
        expect.arrayContaining([
          'OWNER',
          'ADMIN',
          'ACCOUNTANT',
          'RECEPTIONIST',
          'MECHANIC',
          'STOREKEEPER',
        ]),
      );
    });
  });

  describe('GET /settings/organisation', () => {
    it('повертає 200 з uiFeatures всередині shape', async () => {
      const res = await app.inject({ method: 'GET', url: '/settings/organisation' });
      expect(res.statusCode).toBe(200);
      const body = res.json() as Record<string, unknown>;
      expect(body).toMatchObject({
        orgId: expect.any(String),
        currency: expect.any(String),
        invoiceDueDays: expect.any(Number),
        uiFeatures: expect.any(Object),
      });
    });

    it('повертає costMethod зі значення Prisma enum', async () => {
      const res = await app.inject({ method: 'GET', url: '/settings/organisation' });
      expect(res.statusCode).toBe(200);
      const body = res.json() as Record<string, unknown>;
      expect(body.costMethod).toBeDefined();
      expect(['FIFO', 'FEFO', 'LIFO', 'AVG_COST']).toContain(body.costMethod);
    });
  });

  describe('PATCH /settings/organisation з costMethod', () => {
    it('приймає AVG_COST і повертає його в response', async () => {
      redisMock.get.mockResolvedValue(null);
      const res = await app.inject({
        method: 'PATCH',
        url: '/settings/organisation',
        payload: { costMethod: 'AVG_COST' },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as { costMethod: string };
      expect(body.costMethod).toBe('AVG_COST');
    });

    it('приймає кожне з валідних значень Prisma enum', async () => {
      for (const method of ['FIFO', 'FEFO', 'LIFO', 'AVG_COST'] as const) {
        const res = await app.inject({
          method: 'PATCH',
          url: '/settings/organisation',
          payload: { costMethod: method },
        });
        expect(res.statusCode).toBe(200);
        const body = res.json() as { costMethod: string };
        expect(body.costMethod).toBe(method);
      }
    });

    it('відхиляє невалідне значення (regression: UI колись слала "AVERAGE")', async () => {
      const res = await app.inject({
        method: 'PATCH',
        url: '/settings/organisation',
        payload: { costMethod: 'AVERAGE' },
      });
      expect(res.statusCode).toBe(400);
    });

    // Bug #265 (regression-guard): UI селект з default `''` для costMethod/vatMode
    // → 200 (не 400). @Transform(emptyToUndefined) → undefined → service залишає поле без змін.
    it('Bug #263: PATCH з costMethod="" → 200 (emptyToUndefined → undefined)', async () => {
      redisMock.get.mockResolvedValue(null);
      const res = await app.inject({
        method: 'PATCH',
        url: '/settings/organisation',
        payload: { costMethod: '' },
      });
      expect(res.statusCode).toBe(200);
    });

    it('Bug #263: PATCH з vatMode="" → 200 (emptyToUndefined → undefined)', async () => {
      redisMock.get.mockResolvedValue(null);
      const res = await app.inject({
        method: 'PATCH',
        url: '/settings/organisation',
        payload: { vatMode: '' },
      });
      expect(res.statusCode).toBe(200);
    });
  });

  // Bug #0a / #84 regression: schema/DTO/service must agree on followUp fields end-to-end.
  // Previously the DTO had the fields, but mapOrgSettings shape did not — TS build broke
  // AND GET returned `undefined` even though DB had real values.
  describe('Bug #84 regression: followUp fields end-to-end', () => {
    it('GET /settings/organisation повертає followUpActive і followUpDays', async () => {
      const res = await app.inject({ method: 'GET', url: '/settings/organisation' });
      expect(res.statusCode).toBe(200);
      const body = res.json() as Record<string, unknown>;
      expect(body).toHaveProperty('followUpActive');
      expect(body).toHaveProperty('followUpDays');
      expect(typeof body.followUpActive).toBe('boolean');
      expect(typeof body.followUpDays).toBe('number');
    });

    it('PATCH /settings/organisation приймає followUpActive=true, followUpDays=120', async () => {
      redisMock.get.mockResolvedValue(null);
      const res = await app.inject({
        method: 'PATCH',
        url: '/settings/organisation',
        payload: { followUpActive: true, followUpDays: 120 },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as { followUpActive: boolean; followUpDays: number };
      expect(body.followUpActive).toBe(true);
      expect(body.followUpDays).toBe(120);
    });

    it('PATCH відхиляє followUpDays < 30 (поза межами @Min/@Max)', async () => {
      const res = await app.inject({
        method: 'PATCH',
        url: '/settings/organisation',
        payload: { followUpDays: 5 },
      });
      expect(res.statusCode).toBe(400);
    });

    it('PATCH відхиляє followUpDays > 365', async () => {
      const res = await app.inject({
        method: 'PATCH',
        url: '/settings/organisation',
        payload: { followUpDays: 999 },
      });
      expect(res.statusCode).toBe(400);
    });
  });

  // Bug #364 (regression-guard): currency field у DTO + service guard на існування коду.
  // Cover three scenarios: valid code (200), empty string (200 via emptyToUndefined),
  // unknown code (400). Без цих кейсів refactor що видалить `currency?` з DTO
  // (regression Bug #6f106ac) пройде CI зеленою.
  describe('Bug #359/#364: currency field end-to-end', () => {
    it('PATCH /settings/organisation з currency=USD → 200 + body.currency=USD', async () => {
      redisMock.get.mockResolvedValue(null);
      const res = await app.inject({
        method: 'PATCH',
        url: '/settings/organisation',
        payload: { currency: 'USD' },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as { currency: string };
      expect(body.currency).toBe('USD');
    });

    it('PATCH /settings/organisation з currency="" → 200 (emptyToUndefined)', async () => {
      redisMock.get.mockResolvedValue(null);
      const res = await app.inject({
        method: 'PATCH',
        url: '/settings/organisation',
        payload: { currency: '' },
      });
      // toUpperCurrencyCode мапить '' → undefined → @IsOptional пропускає → 200
      expect(res.statusCode).toBe(200);
    });

    it('PATCH /settings/organisation з currency="uah" нормалізує у UAH → 200', async () => {
      // Bug #359: toUpperCurrencyCode у DTO нормалізує до UPPERCASE ПЕРЕД lookup.
      // Currency mock повертає row тільки для UPPERCASE кодів — без normalization
      // буде 400. Перевіряємо що '*uah*' проходить.
      redisMock.get.mockResolvedValue(null);
      const res = await app.inject({
        method: 'PATCH',
        url: '/settings/organisation',
        payload: { currency: 'uah' },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as { currency: string };
      expect(body.currency).toBe('UAH');
    });

    it('PATCH /settings/organisation з currency=XYZ (no row) → 400', async () => {
      redisMock.get.mockResolvedValue(null);
      const res = await app.inject({
        method: 'PATCH',
        url: '/settings/organisation',
        payload: { currency: 'XYZ' },
      });
      expect(res.statusCode).toBe(400);
    });

    it('PATCH /settings/organisation з currency у 11+ символів → 400 (@MaxLength)', async () => {
      const res = await app.inject({
        method: 'PATCH',
        url: '/settings/organisation',
        payload: { currency: 'TOOLONGCODE' }, // 11 chars
      });
      // toUpperCurrencyCode виконує slice(0,10) → 'TOOLONGCOD' (10 chars) → пройде
      // @MaxLength але currency mock поверне null → 400. Допустимо обидва шляхи.
      expect([400]).toContain(res.statusCode);
    });
  });

  // FK organisation_settings.defaultVatRateId → tax_rates (2026-12-03): неіснуючий id база
  // відкинула б загальним «порушенням зв'язку», а ставку ЧУЖОЇ організації пропустила б зовсім.
  // Мутація: прибрати перевірку в updateOrganisationSettings → чужа ставка дає 200.
  describe('defaultVatRateId — лише ставка своєї організації', () => {
    it('PATCH зі ставкою своєї організації → 200 і ставка у відповіді', async () => {
      redisMock.get.mockResolvedValue(null);
      const res = await app.inject({
        method: 'PATCH',
        url: '/settings/organisation',
        payload: { defaultVatRateId: OWN_TAX_RATE_ID },
      });
      expect(res.statusCode).toBe(200);
      expect((res.json() as { defaultVatRateId: string }).defaultVatRateId).toBe(OWN_TAX_RATE_ID);
    });

    it('PATCH зі ставкою чужої організації → 400 з назвою помилки, нічого не записано', async () => {
      prismaMock.organisationSettings.upsert.mockClear();
      const res = await app.inject({
        method: 'PATCH',
        url: '/settings/organisation',
        payload: { defaultVatRateId: FOREIGN_TAX_RATE_ID },
      });
      expect(res.statusCode).toBe(400);
      expect(res.body).toContain('Ставку ПДВ не знайдено');
      expect(prismaMock.organisationSettings.upsert).not.toHaveBeenCalled();
    });
  });

  // Рішення власника 2026-10-26 (TECH-DEBT №63): прапорець «синхронізувати запис календаря з
  // плановими годинами» ні на що не впливав і прибраний (колонка — міграція 20261026140000).
  // Мутація: повернути поле в DTO → PATCH дає 200, GET — поле.
  describe('прибране налаштування syncCalendarSlotWithPlannedHours', () => {
    it('PATCH /settings/organisation з полем → 400 (білий список), GET його не віддає', async () => {
      const patch = await app.inject({
        method: 'PATCH',
        url: '/settings/organisation',
        payload: { syncCalendarSlotWithPlannedHours: false },
      });
      expect(patch.statusCode).toBe(400);
      redisMock.get.mockResolvedValue(null);
      const res = await app.inject({ method: 'GET', url: '/settings/organisation' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).not.toHaveProperty('syncCalendarSlotWithPlannedHours');
    });
  });

  // Закупівля через API постачальників: поля налаштувань із межами CHECK міграції 20261018120001.
  describe('Постачальники API: налаштування організації (BR-SCON-009, BR-SOFR-005, 007)', () => {
    // guards: BR-SCON-009
    it('PATCH режиму відправки, політики аналогів, стратегії й ваги → 200 і ці значення у відповіді', async () => {
      redisMock.get.mockResolvedValue(null);
      const res = await app.inject({
        method: 'PATCH',
        url: '/settings/organisation',
        payload: {
          supplierOrderSendMode: 'ON_ORDERED',
          supplierAnalogPolicy: 'CREATE_AND_REPLACE',
          supplierDefaultStrategy: 'CHEAP',
          supplierOptimalPriceWeight: 0.25,
          supplierAllowSplit: false,
          supplierOfferTtlMinutes: 30,
        },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        supplierOrderSendMode: 'ON_ORDERED',
        supplierAnalogPolicy: 'CREATE_AND_REPLACE',
        supplierDefaultStrategy: 'CHEAP',
        supplierOptimalPriceWeight: 0.25,
        supplierAllowSplit: false,
        supplierOfferTtlMinutes: 30,
      });
    });

    it.each([
      ['supplierOrderSendMode', 'SOMETIMES'],
      ['supplierAnalogPolicy', 'ALWAYS'],
      ['supplierOptimalPriceWeight', 1.5],
      ['supplierOfferTtlMinutes', 4],
      ['supplierOfferRetentionDays', 91],
      ['supplierOrderPollIntervalMinutes', 1441],
      ['supplierCatalogSyncIntervalMinutes', 59],
      ['supplierUnknownDeliveryDays', 0],
    ])('%s = %j → 400 (межі як у CHECK міграції)', async (field, value) => {
      const res = await app.inject({
        method: 'PATCH',
        url: '/settings/organisation',
        payload: { [field]: value },
      });
      expect(res.statusCode).toBe(400);
    });
  });

  describe('Bug #515-#516: GET /settings/work-hours regression guards', () => {
    it('повертає 200 + default {9, 18} коли BranchSettings відсутній', async () => {
      prismaMock.branchSettings.findFirst = vi.fn().mockResolvedValue(null);
      const res = await app.inject({ method: 'GET', url: '/settings/work-hours' });
      expect(res.statusCode).toBe(200);
      const body = res.json() as { workStartHour: number; workEndHour: number };
      // Рядка налаштувань немає → запасні пн–пт явно (BR-CAL-016), не «кожен день».
      // guards: BR-CAL-016
      expect(body).toEqual({ workStartHour: 9, workEndHour: 18, workDays: [1, 2, 3, 4, 5] });
    });

    it('повертає {8, 20} коли settings має workStartTime="08:00", workEndTime="20:00"', async () => {
      prismaMock.branchSettings.findFirst = vi
        .fn()
        .mockResolvedValue({ workStartTime: '08:00', workEndTime: '20:00' });
      const res = await app.inject({ method: 'GET', url: '/settings/work-hours' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ workStartHour: 8, workEndHour: 20, workDays: [1, 2, 3, 4, 5] });
    });

    it('повертає workStartHour=0 коли workStartTime="00:00" (parseInt edge case)', async () => {
      prismaMock.branchSettings.findFirst = vi
        .fn()
        .mockResolvedValue({ workStartTime: '00:00', workEndTime: '12:00' });
      const res = await app.inject({ method: 'GET', url: '/settings/work-hours' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ workStartHour: 0, workEndHour: 12, workDays: [1, 2, 3, 4, 5] });
    });

    it('Bug #515 defense-in-depth: повертає fallback {9, 18} коли БД має інвертовані часи', async () => {
      // Legacy/corrupt data — до додавання @Matches regex міг бути workStart=20, workEnd=9.
      prismaMock.branchSettings.findFirst = vi
        .fn()
        .mockResolvedValue({ workStartTime: '20:00', workEndTime: '09:00' });
      const res = await app.inject({ method: 'GET', url: '/settings/work-hours' });
      expect(res.statusCode).toBe(200);
      // workEndHour <= workStartHour → service повертає fallback щоб уникнути NaN на frontend.
      expect(res.json()).toEqual({ workStartHour: 9, workEndHour: 18, workDays: [1, 2, 3, 4, 5] });
    });

    it('повертає fallback коли workStartTime — невалідний рядок (legacy data до Bug #515 regex)', async () => {
      prismaMock.branchSettings.findFirst = vi
        .fn()
        .mockResolvedValue({ workStartTime: 'foo', workEndTime: 'bar' });
      const res = await app.inject({ method: 'GET', url: '/settings/work-hours' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ workStartHour: 9, workEndHour: 18, workDays: [1, 2, 3, 4, 5] });
    });

    // Одне джерело годин із календарем (`workHoursOf`, рішення 2026-10-16): години конкретної
    // філії — для пікера планових дат наряду (BR-WO-019).
    // guards: BR-WO-019
    it('?branchId= → години САМЕ цієї філії своєї організації, окремий ключ кешу', async () => {
      const branchId = '11111111-1111-4111-8111-111111111111';
      prismaMock.branchSettings.findFirst = vi
        .fn()
        .mockResolvedValue({ workStartTime: '08:00', workEndTime: '17:00' });
      const res = await app.inject({
        method: 'GET',
        url: `/settings/work-hours?branchId=${branchId}`,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ workStartHour: 8, workEndHour: 17, workDays: [1, 2, 3, 4, 5] });
      const where = (prismaMock.branchSettings.findFirst as ReturnType<typeof vi.fn>).mock
        .calls[0]![0].where as Record<string, unknown>;
      expect(where).toMatchObject({ orgId: 'org-1', branchId, branch: { deletedAt: null } });
      expect(redisMock.set).toHaveBeenCalledWith(
        `settings:work-hours:v2:org-1:${branchId}`,
        expect.any(String),
        'EX',
        60,
      );
    });

    // guards: BR-WO-019
    it('?branchId= філії без налаштувань (чи чужої) → типові 09–18, як у календарі', async () => {
      prismaMock.branchSettings.findFirst = vi.fn().mockResolvedValue(null);
      const res = await app.inject({
        method: 'GET',
        url: '/settings/work-hours?branchId=11111111-1111-4111-8111-222222222222',
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        workStartHour: 9,
        workEndHour: 18,
        workDays: [1, 2, 3, 4, 5],
      });
    });

    // Вихідні філії (рішення власника 2026-10-30): пікер і автокінець беруть робочі дні звідси.
    // guards: BR-WO-019
    // guards: BR-CAL-016
    it('workDays — з рядка філії (пн–сб); порожній перелік → пн–пт; select читає колонку', async () => {
      prismaMock.branchSettings.findFirst = vi.fn().mockResolvedValue({
        workStartTime: '09:00',
        workEndTime: '18:00',
        workDays: [6, 1, 2, 3, 4, 5],
      });
      const res = await app.inject({ method: 'GET', url: '/settings/work-hours' });
      expect(res.json()).toEqual({
        workStartHour: 9,
        workEndHour: 18,
        workDays: [1, 2, 3, 4, 5, 6],
      });
      const select = (prismaMock.branchSettings.findFirst as ReturnType<typeof vi.fn>).mock
        .calls[0]![0].select as Record<string, unknown>;
      expect(select).toMatchObject({ workDays: true });

      prismaMock.branchSettings.findFirst = vi
        .fn()
        .mockResolvedValue({ workStartTime: '09:00', workEndTime: '18:00', workDays: [] });
      const empty = await app.inject({
        method: 'GET',
        url: '/settings/work-hours?branchId=11111111-1111-4111-8111-333333333333',
      });
      expect(empty.json()).toEqual({
        workStartHour: 9,
        workEndHour: 18,
        workDays: [1, 2, 3, 4, 5],
      });
    });

    // guards: BR-WO-019
    it('кеш старої збірки (без workDays) не читається: ключ має версію v2', async () => {
      prismaMock.branchSettings.findFirst = vi.fn().mockResolvedValue(null);
      await app.inject({ method: 'GET', url: '/settings/work-hours' });
      expect(redisMock.get).toHaveBeenCalledWith('settings:work-hours:v2:org-1');
      expect(redisMock.get).not.toHaveBeenCalledWith('settings:work-hours:org-1');
    });

    it('?branchId=не-uuid → 400, без читання БД', async () => {
      prismaMock.branchSettings.findFirst = vi.fn();
      const res = await app.inject({ method: 'GET', url: '/settings/work-hours?branchId=abc' });
      expect(res.statusCode).toBe(400);
      expect(prismaMock.branchSettings.findFirst).not.toHaveBeenCalled();
    });

    it('доступний для RECEPTIONIST/MECHANIC ролей (не лише OWNER/ADMIN)', async () => {
      // mockRolesGuard повертає true для усіх — перевіряємо що handler не падає бо
      // ролі MECHANIC/RECEPTIONIST явно у @Roles() списку нового endpoint.
      userRole = 'RECEPTIONIST';
      prismaMock.branchSettings.findFirst = vi
        .fn()
        .mockResolvedValue({ workStartTime: '09:00', workEndTime: '18:00' });
      const res = await app.inject({ method: 'GET', url: '/settings/work-hours' });
      expect(res.statusCode).toBe(200);
    });
  });

  describe('Bug #515: PATCH /settings/branch/:id workStartTime/workEndTime validation', () => {
    const branchId = '11111111-1111-4111-8111-111111111111';

    it('PATCH з workStartTime="25:99" → 400 (Matches HH:MM regex)', async () => {
      prismaMock.garageBranch.findFirst.mockResolvedValue({ id: branchId });
      const res = await app.inject({
        method: 'PATCH',
        url: `/settings/branch/${branchId}`,
        payload: { workStartTime: '25:99' },
      });
      expect(res.statusCode).toBe(400);
      const body = res.json() as { message: string | string[] };
      const msg = Array.isArray(body.message) ? body.message.join('; ') : body.message;
      // Через глобальний exceptionFactory constraint `matches` рендериться як err.cv.matches (uk).
      expect(msg).toMatch(/некоректний формат/);
    });

    it('PATCH з workStartTime="foo" → 400', async () => {
      prismaMock.garageBranch.findFirst.mockResolvedValue({ id: branchId });
      const res = await app.inject({
        method: 'PATCH',
        url: `/settings/branch/${branchId}`,
        payload: { workStartTime: 'foo' },
      });
      expect(res.statusCode).toBe(400);
    });

    it('PATCH з валідним "09:00"/"18:00" → 200 cross-field check passes', async () => {
      prismaMock.garageBranch.findFirst.mockResolvedValue({ id: branchId });
      prismaMock.branchSettings.findUnique = vi
        .fn()
        .mockResolvedValue({ workStartTime: '08:00', workEndTime: '20:00' });
      prismaMock.branchSettings.upsert = vi.fn().mockResolvedValue({
        branchId,
        orgId: 'org-1',
        workStartTime: '09:00',
        workEndTime: '18:00',
        workDays: [1, 2, 3, 4, 5],
        slotDurationMinutes: 60,
        fiscalEnabled: false,
        checkboxApiUrl: null,
        checkboxCashRegisterId: null,
        smsEnabled: false,
        smsProvider: null,
        smsSenderName: null,
        updatedAt: new Date(),
      });
      const res = await app.inject({
        method: 'PATCH',
        url: `/settings/branch/${branchId}`,
        payload: { workStartTime: '09:00', workEndTime: '18:00' },
      });
      expect(res.statusCode).toBe(200);
      // Кеш годин скидається і для основної філії, і для цієї (`?branchId=`).
      expect(redisMock.del).toHaveBeenCalledWith(
        'settings:work-hours:v2:org-1',
        `settings:work-hours:v2:org-1:${branchId}`,
      );
    });

    // GET /settings/work-hours віддає й робочі дні — їх зміна теж скидає кеш годин.
    // guards: BR-WO-019
    it('PATCH лише workDays → кеш годин скинуто (основна філія й ця)', async () => {
      prismaMock.garageBranch.findFirst.mockResolvedValue({ id: branchId });
      prismaMock.branchSettings.upsert = vi.fn().mockResolvedValue({
        branchId,
        orgId: 'org-1',
        workStartTime: '09:00',
        workEndTime: '18:00',
        workDays: [1, 2, 3, 4, 5, 6],
        slotDurationMinutes: 60,
        updatedAt: new Date(),
      });
      const res = await app.inject({
        method: 'PATCH',
        url: `/settings/branch/${branchId}`,
        payload: { workDays: [1, 2, 3, 4, 5, 6] },
      });
      expect(res.statusCode).toBe(200);
      expect(redisMock.del).toHaveBeenCalledWith(
        'settings:work-hours:v2:org-1',
        `settings:work-hours:v2:org-1:${branchId}`,
      );
    });

    // Філія без рядка — кожен день робочий; GET вкладки створює рядок із днями `@default` колонки,
    // і `work-hours` з кешу інакше ще хвилину розходився б із перевіркою сервера (Bug #1050).
    // guards: BR-WO-019
    it('GET філії без налаштувань створює рядок → кеш годин скинуто', async () => {
      prismaMock.garageBranch.findFirst.mockResolvedValue({ id: branchId });
      prismaMock.branchSettings.findUnique = vi.fn().mockResolvedValue(null);
      prismaMock.branchSettings.upsert = vi.fn().mockResolvedValue({
        branchId,
        orgId: 'org-1',
        workStartTime: '09:00',
        workEndTime: '18:00',
        workDays: [1, 2, 3, 4, 5],
        slotDurationMinutes: 60,
        updatedAt: new Date(),
      });
      const res = await app.inject({ method: 'GET', url: `/settings/branch/${branchId}` });
      expect(res.statusCode).toBe(200);
      expect(prismaMock.branchSettings.upsert).toHaveBeenCalled();
      expect(redisMock.del).toHaveBeenCalledWith(
        'settings:work-hours:v2:org-1',
        `settings:work-hours:v2:org-1:${branchId}`,
      );
    });

    it('PATCH з workStartTime="20:00", workEndTime="09:00" → 400 (cross-field: end <= start)', async () => {
      prismaMock.garageBranch.findFirst.mockResolvedValue({ id: branchId });
      prismaMock.branchSettings.findUnique = vi
        .fn()
        .mockResolvedValue({ workStartTime: '08:00', workEndTime: '20:00' });
      const res = await app.inject({
        method: 'PATCH',
        url: `/settings/branch/${branchId}`,
        payload: { workStartTime: '20:00', workEndTime: '09:00' },
      });
      expect(res.statusCode).toBe(400);
      const body = res.json() as { message: string };
      expect(body.message).toMatch(/після часу початку/);
    });

    it('PATCH тільки workEndTime="08:00" коли current workStartTime="09:00" → 400 (merged compare)', async () => {
      prismaMock.garageBranch.findFirst.mockResolvedValue({ id: branchId });
      prismaMock.branchSettings.findUnique = vi
        .fn()
        .mockResolvedValue({ workStartTime: '09:00', workEndTime: '18:00' });
      const res = await app.inject({
        method: 'PATCH',
        url: `/settings/branch/${branchId}`,
        payload: { workEndTime: '08:00' },
      });
      expect(res.statusCode).toBe(400);
    });
  });
});
