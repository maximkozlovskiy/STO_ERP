import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { BadRequestException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { createPgAdapter } from '../../prisma/pg-adapter';
import { handleDbUnavailable, testDatabaseUrl } from '../../common/testing/require-db';
import { DocumentNumberService } from '../document-number/document-number.service';
import { WorkOrdersService } from './work-orders.service';
import type { PrismaService } from '../../prisma/prisma.service';
import type { CalendarService } from '../calendar/calendar.service';
import type { WorkOrderTotalsService } from './work-order-totals.service';
import type { CreateWorkOrderDto } from './work-orders.dto';

/**
 * ІНТЕГРАЦІЙНИЙ спек проти ЖИВОЇ dev-БД: номер наряду без пропусків (BR-WO-042, рішення власника
 * 2026-10-30, TECH-DEBT (б) №62).
 *
 * Unit-спек (`work-orders.numbering.spec.ts`) бачить лише, що `next` отримав tx колбека; тут —
 * справжній `create` на справжній базі: наряд і подія «створено» записані в транзакції, далі запис
 * календаря відмовляє 400 (зайнятий підйомник — заглушка `upsertWorkOrderSlot`, бо зайнятість
 * тримає exclusion-обмеження, яке тут не відтворюється без чужих записів), і відкат повертає
 * лічильник: `currentSeq` після 400 той самий, наряду з міткою немає. Нічого не лишає в базі.
 *
 * Мутація: `next(orgId, 'WORK_ORDER')` без `tx` (власна транзакція) → лічильник +1 → червоний.
 *
 * Умови запуску: жива dev-Postgres на DATABASE_URL. Без БД — SKIP (у CI з REQUIRE_DB=1 — падіння).
 */

const DATABASE_URL = testDatabaseUrl();
const MARKER = `000 TST wo-number ${Date.now()}`;
const HOUR_MS = 3_600_000;
const ALL_DAY = { startHour: 0, endHour: 24, workDays: [1, 2, 3, 4, 5, 6, 7] };

let dbAvailable = false;
let raw: PrismaClient;
let orgId: string;
let branchId: string;
let vehicleId: string;
let counterpartyId: string;
let currencyId: string;

const currentSeq = async (): Promise<bigint> => {
  const rows = await raw.$queryRaw<Array<{ currentSeq: bigint }>>`
    SELECT "currentSeq" FROM document_number_configs
    WHERE "orgId" = ${orgId}::uuid AND "documentType" = 'WORK_ORDER'::"DocumentType"
  `;
  return rows[0].currentSeq;
};

beforeAll(async () => {
  raw = new PrismaClient({ adapter: createPgAdapter(DATABASE_URL) });
  try {
    await raw.$connect();
    await raw.$queryRawUnsafe(`SELECT 1 FROM "document_number_configs" LIMIT 0`);
  } catch {
    handleDbUnavailable('підключення недоступне або міграції не застосовані');
    return;
  }
  const config = await raw.documentNumberConfig.findFirst({
    where: { documentType: 'WORK_ORDER' },
    select: { orgId: true },
  });
  if (!config) throw new Error('seed: немає нумерації нарядів');
  orgId = config.orgId;
  const [branch, vehicle, client, currency] = await Promise.all([
    raw.garageBranch.findFirst({ where: { orgId, deletedAt: null }, select: { id: true } }),
    raw.vehicle.findFirst({ where: { orgId, deletedAt: null }, select: { id: true } }),
    raw.counterparty.findFirst({
      where: { orgId, deletedAt: null, type: { in: ['CLIENT', 'BOTH'] } },
      select: { id: true },
    }),
    raw.currency.findFirst({ where: { orgId, deletedAt: null }, select: { id: true } }),
  ]);
  if (!branch || !vehicle || !client || !currency)
    throw new Error('seed: немає філії, авто, клієнта чи валюти');
  currencyId = currency.id;
  branchId = branch.id;
  vehicleId = vehicle.id;
  counterpartyId = client.id;
  dbAvailable = true;
}, 30_000);

afterAll(async () => {
  if (raw) await raw.$disconnect().catch(() => undefined);
});

describe('Номер наряду відкочується з транзакцією (BR-WO-042)', () => {
  // guards: BR-WO-042
  it('create: запис календаря відмовив 400 після запису наряду → ні наряду, ні витраченого номера', async ctx => {
    if (!dbAvailable) return ctx.skip();
    const busy = new BadRequestException('Підйомник зайнятий у цей час');
    const service = new WorkOrdersService(
      raw as unknown as PrismaService,
      null as never, // stockEffects
      new DocumentNumberService(raw as unknown as PrismaService),
      null as never, // pdf
      null as never, // audit (userId не передаємо)
      null as never, // settingsService
      null as never, // exchangeRates: валюта — у DTO
      new EventEmitter2(),
      {} as WorkOrderTotalsService,
      null as never, // orgPrintInfo
      {
        resolveWorkHours: () => Promise.resolve(ALL_DAY),
        upsertWorkOrderSlot: () => Promise.reject(busy),
      } as unknown as CalendarService,
    );
    const start = Math.ceil((Date.now() + 30 * 24 * HOUR_MS) / HOUR_MS) * HOUR_MS;
    const dto = {
      branchId,
      vehicleId,
      counterpartyId,
      currencyId,
      description: MARKER,
      plannedAt: new Date(start).toISOString(),
      dueDate: new Date(start + 2 * HOUR_MS).toISOString(),
    } as CreateWorkOrderDto;
    const before = await currentSeq();

    await expect(service.create(orgId, dto)).rejects.toBe(busy);

    expect(await currentSeq()).toBe(before);
    expect(await raw.workOrder.count({ where: { orgId, description: MARKER } })).toBe(0);
  });
});
