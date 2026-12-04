import { describe, it, expect, vi } from 'vitest';
import { BadRequestException } from '@nestjs/common';
import { translateError } from '@sto/shared';
import { CalendarService } from './calendar.service';
import { matchesWhere } from './calendar.spec-fixture';

describe('CalendarService', () => {
  const orgId = 'org-1';

  // CAL-C2 regression-guard: findSlots must use half-open OVERLAP, not CONTAINMENT.
  // Containment (`startAt>=dayStart AND endAt<=dayEnd`) silently drops slots that cross the
  // day boundary (split-day continuation from the previous evening, or a slot straddling
  // midnight) → the calendar shows a lift as free while it is actually occupied.
  describe('findSlots — CAL-C2 overlap (not containment)', () => {
    it('запитує слоти через half-open OVERLAP (startAt<end AND endAt>start), не CONTAINMENT', async () => {
      const findMany = vi.fn().mockResolvedValue([]);
      const prisma = { calendarSlot: { findMany } };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const service = new CalendarService(prisma as any);

      await service.findSlots('org-1', '2026-06-15', 'ADMIN');

      expect(findMany).toHaveBeenCalledTimes(1);
      const where = findMany.mock.calls[0][0].where;
      // OVERLAP: startAt is bounded from ABOVE (lt), endAt from BELOW (gt).
      expect(where.startAt).toHaveProperty('lt');
      expect(where.endAt).toHaveProperty('gt');
      // Regression: NOT the old containment shape.
      expect(where.startAt).not.toHaveProperty('gte');
      expect(where.endAt).not.toHaveProperty('lte');
    });

    it('MECHANIC гілка теж використовує OVERLAP where', async () => {
      const findMany = vi.fn().mockResolvedValue([]);
      const prisma = { calendarSlot: { findMany } };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const service = new CalendarService(prisma as any);

      await service.findSlots('org-1', '2026-06-15', 'MECHANIC');

      const where = findMany.mock.calls[0][0].where;
      expect(where.startAt).toHaveProperty('lt');
      expect(where.endAt).toHaveProperty('gt');
    });
  });

  // §13 config-over-hardcode: createSlot розбиває слот на межі робочого дня філії
  // (BranchSettings.workEndTime), а не хардкод 20:00.
  describe('createSlot — межі робочого дня per-branch (§13)', () => {
    const liftId = '22222222-2222-4222-8222-222222222222';
    const branchId = '33333333-3333-4333-8333-333333333333';

    // Мінімальний slot-row що toDto() коректно змапить (усі include-relations = null).
    const slotRow = (over: Record<string, unknown>) => ({
      id: 'slot-x',
      orgId,
      liftId,
      employeeId: null,
      workOrderId: null,
      counterpartyId: null,
      vehicleId: null,
      notes: null,
      status: 'BOOKED',
      type: 'WORK',
      parentSlotId: null,
      counterparty: null,
      vehicle: null,
      workOrder: null,
      ...over,
    });

    function buildCreateMock(workEndTime: string) {
      const create = vi
        .fn()
        .mockImplementation(async ({ data }: { data: { endAt: Date } }) =>
          slotRow({ startAt: new Date(), endAt: data.endAt }),
        );
      return {
        lift: {
          findFirst: vi.fn().mockResolvedValue({ id: liftId, zone: { branchId } }),
        },
        employee: { findFirst: vi.fn() },
        workOrder: { findFirst: vi.fn() },
        counterparty: { findFirst: vi.fn() },
        vehicle: { findFirst: vi.fn() },
        branchSettings: {
          findFirst: vi.fn().mockResolvedValue({ workStartTime: '09:00', workEndTime }),
        },
        $transaction: vi
          .fn()
          .mockImplementation(async (cb: (tx: unknown) => unknown) =>
            cb({ calendarSlot: { findFirst: vi.fn().mockResolvedValue(null), create } }),
          ),
        _create: create,
      };
    }

    it('workEndTime="18:00" → слот 16:00–19:00 Kyiv РОЗБИВАЄТЬСЯ на межі 18:00 (не 20:00)', async () => {
      const prisma = buildCreateMock('18:00');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const service = new CalendarService(prisma as any);
      // Травень → DST +03:00: 16:00 Kyiv = 13:00Z, 19:00 Kyiv = 16:00Z.
      const result = await service.createSlot(orgId, {
        liftId,
        startAt: '2026-05-22T13:00:00.000Z',
        endAt: '2026-05-22T16:00:00.000Z',
      } as never);
      // 2 створення (split), бо 19:00 > 18:00 workEnd.
      expect(prisma._create).toHaveBeenCalledTimes(2);
      // slot1.endAt = 18:00 Kyiv = 15:00Z.
      const firstEnd = prisma._create.mock.calls[0][0].data.endAt as Date;
      expect(firstEnd.toISOString()).toBe('2026-05-22T15:00:00.000Z');
      expect(result.slots).toHaveLength(2);
      expect(prisma.branchSettings.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { branchId, orgId } }),
      );
    });

    // Bug #819: слот, що ПОЧИНАЄТЬСЯ після кінця робочого дня, ділити нічим — «сьогоднішня»
    // частина закінчилась раніше, ніж почалась. Раніше батьківський слот зберігався з
    // endAt < startAt (23:30 → 20:00), а продовження отримувало 3 год 50 хв замість 20 хв.
    // guards: BR-CAL-007
    it('слот 23:30–23:50 Kyiv (після кінця робочого дня) НЕ розбивається і зберігається як є', async () => {
      const prisma = buildCreateMock('20:00');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const service = new CalendarService(prisma as any);
      // Травень → +03:00: 23:30 Kyiv = 20:30Z, 23:50 Kyiv = 20:50Z.
      const result = await service.createSlot(orgId, {
        liftId,
        startAt: '2026-05-22T20:30:00.000Z',
        endAt: '2026-05-22T20:50:00.000Z',
      } as never);
      expect(prisma._create).toHaveBeenCalledTimes(1);
      const data = prisma._create.mock.calls[0][0].data as { startAt: Date; endAt: Date };
      expect(data.startAt.toISOString()).toBe('2026-05-22T20:30:00.000Z');
      expect(data.endAt.toISOString()).toBe('2026-05-22T20:50:00.000Z');
      expect(result.slots).toHaveLength(1);
    });

    // guards: BR-CAL-007
    it('слот, що починається рівно о кінці робочого дня (20:00–21:00 Kyiv), теж не розбивається', async () => {
      const prisma = buildCreateMock('20:00');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const service = new CalendarService(prisma as any);
      await service.createSlot(orgId, {
        liftId,
        startAt: '2026-05-22T17:00:00.000Z',
        endAt: '2026-05-22T18:00:00.000Z',
      } as never);
      expect(prisma._create).toHaveBeenCalledTimes(1);
      const data = prisma._create.mock.calls[0][0].data as { startAt: Date; endAt: Date };
      expect(data.endAt.getTime()).toBeGreaterThan(data.startAt.getTime());
    });

    it('workEndTime="20:00" (налаштування філії) → той самий слот НЕ розбивається', async () => {
      const prisma = buildCreateMock('20:00');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const service = new CalendarService(prisma as any);
      const result = await service.createSlot(orgId, {
        liftId,
        startAt: '2026-05-22T13:00:00.000Z',
        endAt: '2026-05-22T16:00:00.000Z',
      } as never);
      expect(prisma._create).toHaveBeenCalledTimes(1);
      expect(result.slots).toHaveLength(1);
    });

    // resolveWorkHours fallback: невалідний "HH:mm" / workEnd≤workStart / нема BranchSettings /
    // слот без підйомника → типові години 09..18 (`DEFAULT_WORK_HOURS`, ті самі, що в
    // `GET /settings/work-hours` і `@default` BranchSettings). Слот 16:00–19:00 Kyiv розбивається
    // на 18:00 → 2 create. Попередній дефолт 8..20 його б не розбив (1 create) — тест розрізняє.
    it('невалідний workEndTime ("bad") → типові 09..18 → слот 16:00–19:00 розбивається на 18:00', async () => {
      const prisma = buildCreateMock('bad');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const service = new CalendarService(prisma as any);
      const result = await service.createSlot(orgId, {
        liftId,
        startAt: '2026-05-22T13:00:00.000Z',
        endAt: '2026-05-22T16:00:00.000Z',
      } as never);
      expect(prisma._create).toHaveBeenCalledTimes(2);
      const firstEnd = prisma._create.mock.calls[0][0].data.endAt as Date;
      expect(firstEnd.toISOString()).toBe('2026-05-22T15:00:00.000Z');
      expect(result.slots).toHaveLength(2);
    });

    it('workEndTime ≤ workStartTime (некоректна конфігурація) → типові 09..18', async () => {
      // workStart 09:00, workEnd 08:00 → endHour(8) ≤ startHour(9) → типові 09..18.
      const create = vi.fn().mockImplementation(async ({ data }: { data: { endAt: Date } }) => ({
        id: 'slot-x',
        orgId,
        liftId,
        employeeId: null,
        workOrderId: null,
        counterpartyId: null,
        vehicleId: null,
        notes: null,
        status: 'BOOKED',
        type: 'WORK',
        parentSlotId: null,
        counterparty: null,
        vehicle: null,
        workOrder: null,
        startAt: new Date(),
        endAt: data.endAt,
      }));
      const prisma = {
        lift: { findFirst: vi.fn().mockResolvedValue({ id: liftId, zone: { branchId } }) },
        employee: { findFirst: vi.fn() },
        workOrder: { findFirst: vi.fn() },
        counterparty: { findFirst: vi.fn() },
        vehicle: { findFirst: vi.fn() },
        branchSettings: {
          findFirst: vi.fn().mockResolvedValue({ workStartTime: '09:00', workEndTime: '08:00' }),
        },
        $transaction: vi
          .fn()
          .mockImplementation(async (cb: (tx: unknown) => unknown) =>
            cb({ calendarSlot: { findFirst: vi.fn().mockResolvedValue(null), create } }),
          ),
      };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const service = new CalendarService(prisma as any);
      const result = await service.createSlot(orgId, {
        liftId,
        startAt: '2026-05-22T13:00:00.000Z', // 16:00 Kyiv
        endAt: '2026-05-22T16:00:00.000Z', // 19:00 Kyiv > 18:00 → split
      } as never);
      expect(create).toHaveBeenCalledTimes(2);
      expect((create.mock.calls[0][0].data.endAt as Date).toISOString()).toBe(
        '2026-05-22T15:00:00.000Z',
      );
      expect(result.slots).toHaveLength(2);
    });

    it('слот без підйомника (branchId=null) → типові 09..18, branchSettings не читається', async () => {
      const create = vi.fn().mockImplementation(async ({ data }: { data: { endAt: Date } }) => ({
        id: 'slot-x',
        orgId,
        liftId: null,
        employeeId: null,
        workOrderId: null,
        counterpartyId: null,
        vehicleId: null,
        notes: null,
        status: 'BOOKED',
        type: 'WORK',
        parentSlotId: null,
        counterparty: null,
        vehicle: null,
        workOrder: null,
        startAt: new Date(),
        endAt: data.endAt,
      }));
      const branchSettingsFindFirst = vi.fn();
      const prisma = {
        lift: { findFirst: vi.fn() },
        employee: { findFirst: vi.fn() },
        workOrder: { findFirst: vi.fn() },
        counterparty: { findFirst: vi.fn() },
        vehicle: { findFirst: vi.fn() },
        branchSettings: { findFirst: branchSettingsFindFirst },
        $transaction: vi
          .fn()
          .mockImplementation(async (cb: (tx: unknown) => unknown) =>
            cb({ calendarSlot: { findFirst: vi.fn().mockResolvedValue(null), create } }),
          ),
      };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const service = new CalendarService(prisma as any);
      // Слот без liftId → resolveWorkHours(orgId, null) → fallback без DB read.
      const result = await service.createSlot(orgId, {
        startAt: '2026-05-22T13:00:00.000Z', // 16:00 Kyiv
        endAt: '2026-05-22T16:00:00.000Z', // 19:00 Kyiv > 18:00 → split
      } as never);
      expect(create).toHaveBeenCalledTimes(2);
      expect(result.slots).toHaveLength(2);
      // Немає branchId → resolveWorkHours коротить на fallback ДО будь-якого branchSettings read.
      expect(branchSettingsFindFirst).not.toHaveBeenCalled();
    });

    // Рішення власника 2026-10-30: залишок ручного запису — на наступний РОБОЧИЙ день філії.
    // 20.11.2026 — пт, 21.11 — сб, 23.11 — пн; листопад → +02:00.
    // guards: BR-CAL-016
    it('пн–сб: сб 17:00–19:00 → продовження в пн 09:00–10:00, неділі немає', async () => {
      const prisma = buildCreateMock('18:00');
      prisma.branchSettings.findFirst = vi.fn().mockResolvedValue({
        workStartTime: '09:00',
        workEndTime: '18:00',
        workDays: [1, 2, 3, 4, 5, 6],
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const service = new CalendarService(prisma as any);
      await service.createSlot(orgId, {
        liftId,
        startAt: '2026-11-21T15:00:00.000Z', // сб 17:00 Kyiv
        endAt: '2026-11-21T17:00:00.000Z', // сб 19:00 Kyiv > 18:00 → split
      } as never);
      expect(prisma._create).toHaveBeenCalledTimes(2);
      const day1 = prisma._create.mock.calls[0][0].data as { startAt: Date; endAt: Date };
      const day2 = prisma._create.mock.calls[1][0].data as { startAt: Date; endAt: Date };
      expect(day1.endAt.toISOString()).toBe('2026-11-21T16:00:00.000Z');
      expect([day2.startAt.toISOString(), day2.endAt.toISOString()]).toEqual([
        '2026-11-23T07:00:00.000Z',
        '2026-11-23T08:00:00.000Z',
      ]);
      expect(prisma.branchSettings.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ select: expect.objectContaining({ workDays: true }) }),
      );
    });

    // Рішення власника 2026-11-06 (TECH-DEBT (б) №86): запис, що починається у вихідний філії, —
    // один запис із запитаним часом, як запис поза робочими годинами. Порожній перелік — запасні
    // пн–пт (BR-CAL-016), а не «кожен день».
    // guards: BR-CAL-007, BR-CAL-016
    it.each([
      ['пн–пт явно', [1, 2, 3, 4, 5]],
      ['порожній перелік → пн–пт', []],
    ])('%s: сб 17:00–19:00 → один запис 17:00–19:00 без продовження', async (_l, workDays) => {
      const prisma = buildCreateMock('18:00');
      prisma.branchSettings.findFirst = vi
        .fn()
        .mockResolvedValue({ workStartTime: '09:00', workEndTime: '18:00', workDays });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const service = new CalendarService(prisma as any);
      const res = await service.createSlot(orgId, {
        liftId,
        startAt: '2026-11-21T15:00:00.000Z',
        endAt: '2026-11-21T17:00:00.000Z',
      } as never);
      expect(prisma._create).toHaveBeenCalledTimes(1);
      const only = prisma._create.mock.calls[0][0].data as { startAt: Date; endAt: Date };
      expect([only.startAt.toISOString(), only.endAt.toISOString()]).toEqual([
        '2026-11-21T15:00:00.000Z',
        '2026-11-21T17:00:00.000Z',
      ]);
      expect(res.slots[0]).toMatchObject({ chainDays: 1 });
    });

    // Рішення власника 2026-11-06 (TECH-DEBT (б) №72): ручний запис ділиться на стільки робочих
    // днів, скільки потрібно (`splitByWorkHours`), — раніше максимум дві частини, решта годин
    // мовчки зрізалась.
    // guards: BR-CAL-007
    it('20 год із пт 16:00 до справжнього кінця вт 18:00 (пн–пт, 9–18) → пт, пн, вт; вихідних немає', async () => {
      const prisma = buildCreateMock('18:00');
      prisma.branchSettings.findFirst = vi.fn().mockResolvedValue({
        workStartTime: '09:00',
        workEndTime: '18:00',
        workDays: [1, 2, 3, 4, 5],
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const service = new CalendarService(prisma as any);
      const res = await service.createSlot(orgId, {
        liftId,
        startAt: '2026-11-20T14:00:00.000Z', // пт 16:00 Kyiv
        endAt: '2026-11-24T16:00:00.000Z', // вт 18:00 Kyiv — кінець, як його рахує форма
      } as never);
      const parts = prisma._create.mock.calls.map(c => {
        const d = c[0].data as { startAt: Date; endAt: Date; parentSlotId?: string };
        return [d.startAt.toISOString(), d.endAt.toISOString(), d.parentSlotId ?? null];
      });
      expect(parts).toEqual([
        ['2026-11-20T14:00:00.000Z', '2026-11-20T16:00:00.000Z', null],
        ['2026-11-23T07:00:00.000Z', '2026-11-23T16:00:00.000Z', 'slot-x'],
        ['2026-11-24T07:00:00.000Z', '2026-11-24T16:00:00.000Z', 'slot-x'],
      ]);
      // Відповідь знає весь ланцюжок (BR-CAL-019).
      expect(res.slots.map(x => [x.chainDays, x.chainEndAt])).toEqual([
        [3, '2026-11-24T16:00:00.000Z'],
        [3, '2026-11-24T16:00:00.000Z'],
        [3, '2026-11-24T16:00:00.000Z'],
      ]);
    });

    // guards: BR-CAL-007
    it('кінець «на тому ж дні» понад закриття (пн 17:00–23:00) → залишок 5 год на вт, не обрізано', async () => {
      const prisma = buildCreateMock('18:00');
      prisma.branchSettings.findFirst = vi.fn().mockResolvedValue({
        workStartTime: '09:00',
        workEndTime: '18:00',
        workDays: [1, 2, 3, 4, 5],
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const service = new CalendarService(prisma as any);
      await service.createSlot(orgId, {
        liftId,
        startAt: '2026-11-23T15:00:00.000Z', // пн 17:00
        endAt: '2026-11-23T21:00:00.000Z', // пн 23:00
      } as never);
      const parts = prisma._create.mock.calls.map(c => {
        const d = c[0].data as { startAt: Date; endAt: Date };
        return [d.startAt.toISOString(), d.endAt.toISOString()];
      });
      expect(parts).toEqual([
        ['2026-11-23T15:00:00.000Z', '2026-11-23T16:00:00.000Z'],
        ['2026-11-24T07:00:00.000Z', '2026-11-24T12:00:00.000Z'],
      ]);
    });

    // Рішення власника 2026-12-04: межі запису — до хвилини при кожному записі.
    // guards: BR-CAL-021
    it('запис через API з 10:00:30–11:15:59.999 зберігається як 10:00–11:15', async () => {
      const prisma = buildCreateMock('18:00');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const service = new CalendarService(prisma as any);
      await service.createSlot(orgId, {
        liftId,
        startAt: '2026-05-22T07:00:30.000Z',
        endAt: '2026-05-22T08:15:59.999Z',
      } as never);
      const data = prisma._create.mock.calls[0][0].data as { startAt: Date; endAt: Date };
      expect([data.startAt.toISOString(), data.endAt.toISOString()]).toEqual([
        '2026-05-22T07:00:00.000Z',
        '2026-05-22T08:15:00.000Z',
      ]);
    });

    // Рішення власника 2026-12-04: кінець на ІНШОМУ дні поза робочими годинами — 400, а не
    // мовчки відкинутий хвіст. Філія 08–16 пн–пт; 20.11.2026 — пт, листопад → +02:00.
    describe('кінець на інший день поза робочими годинами (08–16)', () => {
      function svc08to16() {
        const prisma = buildCreateMock('16:00');
        prisma.branchSettings.findFirst = vi.fn().mockResolvedValue({
          workStartTime: '08:00',
          workEndTime: '16:00',
          workDays: [1, 2, 3, 4, 5],
        });
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return { prisma, service: new CalendarService(prisma as any) };
      }

      // guards: BR-CAL-007
      it.each([
        ['пт 14:00 → сб 02:00 (вихідний)', '2026-11-20T12:00:00.000Z', '2026-11-21T00:00:00.000Z'],
        [
          'пн 14:00 → вт 20:00 (після закриття)',
          '2026-11-23T12:00:00.000Z',
          '2026-11-24T18:00:00.000Z',
        ],
        [
          'пн 14:00 → вт 07:00 (до відкриття)',
          '2026-11-23T12:00:00.000Z',
          '2026-11-24T05:00:00.000Z',
        ],
      ])('%s → 400 endOutsideWorkHours з годинами філії, нічого не записано', async (_l, s, e) => {
        const { prisma, service } = svc08to16();
        const error = await service
          .createSlot(orgId, { liftId, startAt: s, endAt: e } as never)
          .then(
            () => null,
            (x: unknown) => x,
          );
        expect(error).toBeInstanceOf(BadRequestException);
        expect((error as Error).message).toBe(
          translateError('err.calendar.endOutsideWorkHours', 'uk', { start: '08', end: '16' }),
        );
        expect(prisma.$transaction).not.toHaveBeenCalled();
        expect(prisma._create).not.toHaveBeenCalled();
      });

      // guards: BR-CAL-007
      it.each([
        ['у робочих годинах (пн 10:00)', '2026-11-23T08:00:00.000Z', 2],
        ['рівно на відкритті (пн 08:00)', '2026-11-23T06:00:00.000Z', 1],
        ['рівно на закритті (пн 16:00)', '2026-11-23T14:00:00.000Z', 2],
      ])('пт 14:00 → кінець %s — ланцюжок без 400', async (_l, e, n) => {
        const { prisma, service } = svc08to16();
        await service.createSlot(orgId, {
          liftId,
          startAt: '2026-11-20T12:00:00.000Z',
          endAt: e,
        } as never);
        expect(prisma._create).toHaveBeenCalledTimes(n);
      });
    });
  });
});

// guards: BR-CAL-011
// Механік запису на блоці виду «День»: `employeeName` у відповіді `GET /calendar/slots` — і для
// ролі MECHANIC (ім'я механіка не PII клієнта). Зв'язку слот → працівник у схемі немає, тож імена
// читаються ОДНИМ запитом на всю відповідь, а не на кожен запис.
describe('findSlots — механік запису (BR-CAL-011)', () => {
  const E1 = 'e1111111-1111-4111-8111-111111111111';
  const E2 = 'e2222222-2222-4222-8222-222222222222';
  const GONE = 'e3333333-3333-4333-8333-333333333333';

  function slotRow(id: string, employeeId: string | null) {
    return {
      id,
      liftId: null,
      employeeId,
      workOrderId: null,
      vehicleId: null,
      counterpartyId: null,
      parentSlotId: null,
      startAt: new Date('2026-06-15T07:00:00.000Z'),
      endAt: new Date('2026-06-15T08:00:00.000Z'),
      notes: null,
      status: 'BOOKED',
      type: 'WORK',
      vehicle: null,
      counterparty: null,
      workOrder: {
        number: 'WO-1',
        status: 'APPROVED',
        counterpartyId: 'cp',
        counterparty: null,
        vehicle: null,
      },
    };
  }

  function setup(rows: ReturnType<typeof slotRow>[]) {
    const employeeFindMany = vi.fn().mockResolvedValue([
      { id: E1, firstName: 'Петро', lastName: 'Коваль' },
      { id: E2, firstName: 'Олена', lastName: 'Шевчук' },
    ]);
    const prisma = {
      calendarSlot: { findMany: vi.fn().mockResolvedValue(rows) },
      employee: { findMany: employeeFindMany },
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { service: new CalendarService(prisma as any), employeeFindMany };
  }

  const rows = () => [
    slotRow('s1', E1),
    slotRow('s2', E2),
    slotRow('s3', E1),
    slotRow('s4', null),
    slotRow('s5', GONE),
  ];

  it.each(['ADMIN', 'MECHANIC'])(
    "%s: «Прізвище Ім'я» механіка; без механіка чи не знайдений в організації — null",
    async role => {
      const { service } = setup(rows());
      const result = await service.findSlots('org-1', '2026-06-15', role);
      expect(result.map(s => s.employeeName)).toEqual([
        'Коваль Петро',
        'Шевчук Олена',
        'Коваль Петро',
        null,
        null,
      ]);
    },
  );

  it('імена — одним запитом на всю відповідь, лише своєї організації, без повторів id', async () => {
    const { service, employeeFindMany } = setup(rows());
    await service.findSlots('org-1', '2026-06-15', 'ADMIN');
    expect(employeeFindMany).toHaveBeenCalledTimes(1);
    const { where } = employeeFindMany.mock.calls[0][0];
    expect(where.orgId).toBe('org-1');
    expect([...where.id.in].sort()).toEqual([E1, E2, GONE].sort());
  });

  it("механік не отримує клієнта, хоча ім'я механіка отримує", async () => {
    const { service } = setup([slotRow('s1', E1)]);
    const [slot] = await service.findSlots('org-1', '2026-06-15', 'MECHANIC');
    expect(slot.employeeName).toBe('Коваль Петро');
    expect(slot.counterpartyName).toBeUndefined();
    expect(slot.cpPhone).toBeNull();
  });

  it('жоден запис без механіка — працівників не читає, employeeName = null', async () => {
    const { service, employeeFindMany } = setup([slotRow('s1', null)]);
    const [slot] = await service.findSlots('org-1', '2026-06-15', 'ADMIN');
    expect(employeeFindMany).not.toHaveBeenCalled();
    expect(slot.employeeName).toBeNull();
  });

  // guards: BR-CAL-011
  it('звільнений (FIRED) чи видалений механік і працівник іншої організації — null', async () => {
    // Таблиця працівників, що ВИКОНУЄ where (`matchesWhere` фікстури): мок із фіксованою
    // відповіддю не відрізнив би запит із `deletedAt: null` і `status: { not: FIRED }` від
    // запиту без них.
    const FOREIGN = 'e4444444-4444-4444-8444-444444444444';
    const FIRED = 'e5555555-5555-4555-8555-555555555555';
    const ON_LEAVE = 'e6666666-6666-4666-8666-666666666666';
    const person = (id: string, orgId: string, lastName: string, over: object = {}) => ({
      id,
      orgId,
      firstName: 'Іван',
      lastName,
      status: 'ACTIVE',
      deletedAt: null,
      ...over,
    });
    const table = [
      person(E1, 'org-1', 'Коваль'),
      person(GONE, 'org-1', 'Видалений', { deletedAt: new Date('2026-06-01T00:00:00Z') }),
      person(FIRED, 'org-1', 'Звільнений', { status: 'FIRED' }),
      person(ON_LEAVE, 'org-1', 'Відпустка', { status: 'ON_LEAVE' }),
      person(FOREIGN, 'org-2', 'Чужий'),
    ];
    const employeeFindMany = vi.fn(async ({ where }: { where: Record<string, unknown> }) =>
      table
        .filter(e => matchesWhere(e, where))
        .map(e => ({ id: e.id, firstName: e.firstName, lastName: e.lastName })),
    );
    const prisma = {
      calendarSlot: {
        findMany: vi
          .fn()
          .mockResolvedValue([
            slotRow('s1', E1),
            slotRow('s2', GONE),
            slotRow('s3', FIRED),
            slotRow('s4', ON_LEAVE),
            slotRow('s5', FOREIGN),
          ]),
      },
      employee: { findMany: employeeFindMany },
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const service = new CalendarService(prisma as any);
    for (const role of ['ADMIN', 'MECHANIC']) {
      const result = await service.findSlots('org-1', '2026-06-15', role);
      expect(result.map(s => s.employeeName)).toEqual([
        'Коваль Іван',
        null,
        null,
        'Відпустка Іван',
        null,
      ]);
    }
  });
});

// guards: BR-CAL-011
// Завантаження поста не рахує записи видалених нарядів — відповідь позначає такий запис.
describe('findSlots — запис видаленого наряду (BR-CAL-011)', () => {
  function row(id: string, workOrder: { deletedAt: Date | null } | null) {
    return {
      id,
      liftId: 'lift-1',
      employeeId: null,
      workOrderId: workOrder ? `wo-${id}` : null,
      vehicleId: null,
      counterpartyId: null,
      parentSlotId: null,
      startAt: new Date('2026-06-15T07:00:00.000Z'),
      endAt: new Date('2026-06-15T08:00:00.000Z'),
      notes: null,
      status: 'BOOKED',
      type: 'WORK',
      vehicle: null,
      counterparty: null,
      workOrder: workOrder && {
        number: `WO-${id}`,
        status: 'APPROVED',
        counterpartyId: 'cp',
        counterparty: null,
        vehicle: null,
        ...workOrder,
      },
    };
  }

  it.each(['ADMIN', 'MECHANIC'])(
    '%s: workOrderDeleted — true лише для видаленого наряду; наряд читається з deletedAt',
    async role => {
      const findMany = vi
        .fn()
        .mockResolvedValue([
          row('s1', { deletedAt: new Date('2026-06-10T00:00:00Z') }),
          row('s2', { deletedAt: null }),
          row('s3', null),
        ]);
      const prisma = { calendarSlot: { findMany }, employee: { findMany: vi.fn() } };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const service = new CalendarService(prisma as any);
      const result = await service.findSlots('org-1', '2026-06-15', role);
      expect(result.map(s => s.workOrderDeleted)).toEqual([true, false, false]);
      const args = findMany.mock.calls[0][0];
      const woSelect = (args.select ?? args.include).workOrder.select;
      expect(woSelect.deletedAt).toBe(true);
    },
  );
});
