import { Test } from '@nestjs/testing';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { BookingService } from './booking.service';
import { PrismaService } from '../../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { CalendarService } from '../calendar/calendar.service';
import { fakeSlot, matchesWhere, type FakeSlot } from '../calendar/calendar.spec-fixture';
import { domainEventMock } from '../../common/testing/prisma-mock';
import { DEFAULT_BRANCH_HOURS } from '../../common/utils/work-hours';

/**
 * Bug #254: unit-покриття `BookingService.create` + `confirm` + `cancel`.
 * Підтвердження клієнту — типове правило автоматизації `BOOKING_CREATED_CLIENT` (BR-AUT-007):
 * сервіс сам повідомлень не шле, лише пише подію «створено» в outbox.
 *
 * Фокус:
 *   • Cross-tenant FK validation для `serviceIds` (Bug #252 — public endpoint
 *     приймає UUID-и; перевірка кількості через `prisma.work.count` має ловити
 *     foreign IDs).
 *   • Defense-in-depth `updateMany({ id, orgId, deletedAt: null })` у confirm/cancel.
 *   • Branch tenant guard.
 *
 * Без spec regression у tenant-FK (e.g. видалення count-check під рефактор)
 * пройде CI зеленим — публічний endpoint буде приймати UUID-и з чужих org.
 */
describe('BookingService', () => {
  let service: BookingService;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let prisma: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let notifications: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let calendar: any;
  const orgId = 'org-1';
  const branchId = 'branch-1';
  const bookingId = 'booking-1';

  beforeEach(async () => {
    prisma = {
      garageBranch: { findFirst: vi.fn() },
      bookingRequest: {
        create: vi.fn(),
        updateMany: vi.fn(),
        update: vi.fn(),
        findFirst: vi.fn(),
        findFirstOrThrow: vi.fn(),
        findMany: vi.fn(),
      },
      work: { count: vi.fn(), findMany: vi.fn() },
      branchSettings: { findUnique: vi.fn() },
      lift: { findMany: vi.fn(), findFirst: vi.fn() },
      calendarSlot: { findMany: vi.fn(), findFirst: vi.fn(), updateMany: vi.fn() },
      // $transaction(cb) → викликає cb з тим самим prisma-моком як tx (in-memory).
      domainEvent: domainEventMock(),
      $transaction: vi.fn((cb: (tx: unknown) => unknown) => cb(prisma)),
    };
    notifications = { send: vi.fn().mockResolvedValue(undefined) };
    calendar = {
      createSlot: vi.fn().mockResolvedValue({ slots: [{ id: 'slot-1' }] }),
      liftWorkHours: vi.fn().mockResolvedValue(DEFAULT_BRANCH_HOURS),
    };
    const module = await Test.createTestingModule({
      providers: [
        BookingService,
        { provide: PrismaService, useValue: prisma },
        { provide: NotificationsService, useValue: notifications },
        { provide: CalendarService, useValue: calendar },
      ],
    }).compile();
    service = module.get(BookingService);
  });

  describe('create', () => {
    // CAL-H2: create() тепер відхиляє минулі дати, тому тестові дати мусять бути у
    // МАЙБУТНЬОМУ (інакше happy-path падав би з часом). Обчислюємо наступний робочий/вихідний
    // день динамічно (>=30 днів наперед), зберігаючи Kyiv-локальний час.
    // Bug #514: requestedDate має потрапляти у робоче вікно (09:00..18:00 Kyiv, workDays [1..5]).
    // `12:00` local Kyiv (через `+02:00` зимовий або `+03:00` літній offset нижче) — усередині вікна.
    const kyivOffsetLiteral = (d: Date): string => {
      // "+02:00" або "+03:00" залежно від DST на дату — щоб `12:00` було Kyiv-локальним.
      const str = d.toLocaleString('en-US', { timeZone: 'Europe/Kyiv', hour12: false });
      const offMin = (new Date(str + ' UTC').getTime() - d.getTime()) / 60_000;
      const sign = offMin >= 0 ? '+' : '-';
      const h = String(Math.floor(Math.abs(offMin) / 60)).padStart(2, '0');
      return `${sign}${h}:00`;
    };
    // Наступна дата з ISO-weekday `iso` (1=Mon..7=Sun), щонайменше 30 днів наперед.
    const futureDateForWeekday = (iso: number, hhmm = '12:00'): string => {
      const d = new Date();
      d.setUTCDate(d.getUTCDate() + 30);
      // рухаємось уперед доки ISO-weekday у Kyiv не збігається
      for (let i = 0; i < 7; i++) {
        const wd = new Date(d.toLocaleString('en-US', { timeZone: 'Europe/Kyiv' })).getDay();
        const isoWd = wd === 0 ? 7 : wd;
        if (isoWd === iso) break;
        d.setUTCDate(d.getUTCDate() + 1);
      }
      const ymd = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Kyiv' }).format(d);
      const probe = new Date(`${ymd}T${hhmm}:00Z`);
      return `${ymd}T${hhmm}:00.000${kyivOffsetLiteral(probe)}`;
    };
    const futureMonday = futureDateForWeekday(1); // робочий день, 12:00 Kyiv
    const futureSunday = futureDateForWeekday(7); // вихідний (workDays [1..5])

    const validDto = {
      branchId,
      clientName: 'Іван Тестовий',
      clientPhone: '+380501234567',
      requestedDate: futureMonday,
    };

    // Helper — mock branchSettings.findUnique з дефолтними робочими годинами.
    const mockDefaultWorkingHours = () =>
      prisma.branchSettings.findUnique.mockResolvedValueOnce({
        workStartTime: '09:00',
        workEndTime: '18:00',
        workDays: [1, 2, 3, 4, 5],
      });

    // guards: BR-AUT-007
    it('happy path — запис створюється з подією «створено»; повідомлення клієнту напряму не шлеться (типове правило)', async () => {
      prisma.garageBranch.findFirst.mockResolvedValueOnce({ id: branchId, name: 'Філія 1' });
      prisma.work.count.mockResolvedValueOnce(0);
      mockDefaultWorkingHours();
      prisma.bookingRequest.create.mockResolvedValueOnce({
        id: bookingId,
        status: 'PENDING',
        clientName: validDto.clientName,
        clientPhone: validDto.clientPhone,
        requestedDate: new Date(validDto.requestedDate),
        branchId,
        notes: null,
        createdAt: new Date(),
      });

      const result = await service.create(orgId, validDto);

      expect(prisma.bookingRequest.create).toHaveBeenCalledTimes(1);
      expect(prisma.domainEvent.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          documentType: 'BOOKING',
          kind: 'CREATED',
          documentId: bookingId,
        }),
      });
      expect(notifications.send).not.toHaveBeenCalled();
      expect(result.id).toBe(bookingId);
      expect(result.status).toBe('PENDING');
    });

    it('Bug #252: cross-tenant serviceIds → BadRequestException; bookingRequest НЕ створюється', async () => {
      prisma.garageBranch.findFirst.mockResolvedValueOnce({ id: branchId, name: 'Філія 1' });
      // Запитали 2 UUID, в org існує лише 1 — означає що один з чужої org.
      prisma.work.count.mockResolvedValueOnce(1);
      mockDefaultWorkingHours();

      await expect(
        service.create(orgId, {
          ...validDto,
          serviceIds: [
            '11111111-1111-4111-8111-111111111111',
            '22222222-2222-4222-8222-222222222222',
          ],
        }),
      ).rejects.toBeInstanceOf(BadRequestException);

      // Critical: count було викликане з правильним where (orgId + deletedAt: null).
      expect(prisma.work.count).toHaveBeenCalledTimes(1);
      const countArgs = prisma.work.count.mock.calls[0][0];
      expect(countArgs.where.orgId).toBe(orgId);
      expect(countArgs.where.deletedAt).toBe(null);

      // Booking НЕ створюється.
      expect(prisma.bookingRequest.create).not.toHaveBeenCalled();
      expect(notifications.send).not.toHaveBeenCalled();
    });

    it('branch не знайдено (cross-tenant or soft-deleted) → NotFoundException', async () => {
      prisma.garageBranch.findFirst.mockResolvedValueOnce(null);
      prisma.work.count.mockResolvedValueOnce(0);
      mockDefaultWorkingHours();

      await expect(service.create(orgId, validDto)).rejects.toBeInstanceOf(NotFoundException);

      expect(prisma.bookingRequest.create).not.toHaveBeenCalled();
      expect(notifications.send).not.toHaveBeenCalled();
    });

    // Bug #514: server-side guard для working hours.
    it('Bug #514: requestedDate у неробочий день (неділя) → BadRequestException; booking НЕ створюється', async () => {
      prisma.garageBranch.findFirst.mockResolvedValueOnce({ id: branchId, name: 'Філія 1' });
      prisma.work.count.mockResolvedValueOnce(0);
      mockDefaultWorkingHours();

      // Майбутня неділя; workDays default [1..5] не включає 7. (CAL-H2: має бути у майбутньому.)
      await expect(
        service.create(orgId, { ...validDto, requestedDate: futureSunday }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(prisma.bookingRequest.create).not.toHaveBeenCalled();
      expect(notifications.send).not.toHaveBeenCalled();
    });

    it('Bug #514: requestedDate до workStartTime → BadRequestException', async () => {
      prisma.garageBranch.findFirst.mockResolvedValueOnce({ id: branchId, name: 'Філія 1' });
      prisma.work.count.mockResolvedValueOnce(0);
      mockDefaultWorkingHours();

      // Майбутній робочий день, 06:00 Kyiv — поза [09:00, 18:00). (CAL-H2: у майбутньому.)
      await expect(
        service.create(orgId, {
          ...validDto,
          requestedDate: futureDateForWeekday(1, '06:00'),
        }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(prisma.bookingRequest.create).not.toHaveBeenCalled();
    });

    it('Bug #514: requestedDate після workEndTime → BadRequestException', async () => {
      prisma.garageBranch.findFirst.mockResolvedValueOnce({ id: branchId, name: 'Філія 1' });
      prisma.work.count.mockResolvedValueOnce(0);
      mockDefaultWorkingHours();

      // Майбутній робочий день, 19:00 Kyiv — поза [09:00, 18:00). (CAL-H2: у майбутньому.)
      await expect(
        service.create(orgId, {
          ...validDto,
          requestedDate: futureDateForWeekday(1, '19:00'),
        }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(prisma.bookingRequest.create).not.toHaveBeenCalled();
    });

    // CAL-H2: public widget (or curl bypass) must not create a booking in the past.
    it('CAL-H2: requestedDate у минулому → BadRequestException; booking НЕ створюється', async () => {
      prisma.garageBranch.findFirst.mockResolvedValueOnce({ id: branchId, name: 'Філія 1' });
      prisma.work.count.mockResolvedValueOnce(0);
      mockDefaultWorkingHours();

      // Явно минула дата (2020) — Monday 12:00, робочі години ОК, але у минулому.
      await expect(
        service.create(orgId, { ...validDto, requestedDate: '2020-06-01T12:00:00+03:00' }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(prisma.bookingRequest.create).not.toHaveBeenCalled();
      expect(notifications.send).not.toHaveBeenCalled();
    });

    it('Bug #514: fallback workDays [1..5] коли BranchSettings.workDays=null', async () => {
      prisma.garageBranch.findFirst.mockResolvedValueOnce({ id: branchId, name: 'Філія 1' });
      prisma.work.count.mockResolvedValueOnce(0);
      // No BranchSettings row — Mon-Fri default treated as working.
      prisma.branchSettings.findUnique.mockResolvedValueOnce(null);

      prisma.bookingRequest.create.mockResolvedValueOnce({
        id: bookingId,
        status: 'PENDING',
        clientName: validDto.clientName,
        clientPhone: validDto.clientPhone,
        requestedDate: new Date(validDto.requestedDate),
        branchId,
        notes: null,
        createdAt: new Date(),
      });

      // Monday 12:00 Kyiv — within default 09:00-18:00 + Mon-Fri.
      await expect(service.create(orgId, validDto)).resolves.toBeDefined();
    });
  });

  // Bug #511: DST-safe bookedTimes — слот блокується по Kyiv-локальному ключу, не UTC.
  describe('getAvailability — Bug #511', () => {
    // guards: BR-CAL-004
    it('блокує підтверджене бронювання на 09:00 Kyiv (= 06:00Z у літо) — ключ Kyiv-local', async () => {
      prisma.lift.findMany.mockResolvedValueOnce([{ id: 'lift-1', name: 'Підйомник 1' }]);
      prisma.calendarSlot.findMany.mockResolvedValueOnce([]);
      prisma.branchSettings.findUnique.mockResolvedValueOnce({
        workStartTime: '09:00',
        workEndTime: '18:00',
        slotDurationMinutes: 30,
        workDays: [1, 2, 3, 4, 5],
      });
      // CONFIRMED booking на 2026-06-01 09:00 Kyiv (= 06:00Z в літній DST)
      prisma.bookingRequest.findMany.mockResolvedValueOnce([
        { requestedDate: new Date('2026-06-01T06:00:00.000Z') },
      ]);
      prisma.work.findMany.mockResolvedValueOnce([]);

      const slots = await service.getAvailability(orgId, branchId, '2026-06-01');

      // Слоти не мають включати 09:00 (08:00Z після фіксу не існує бо це поза workStartTime;
      // 09:00 Kyiv = 06:00Z і саме він заблокований).
      const blockedSlot = slots.find(s => s.startAt.startsWith('2026-06-01T06:00'));
      expect(blockedSlot).toBeUndefined();
    });

    // guards: BR-CAL-004
    it('повертає [] для вихідного дня (workDays не включає неділю)', async () => {
      prisma.lift.findMany.mockResolvedValueOnce([{ id: 'lift-1', name: 'Підйомник 1' }]);
      prisma.calendarSlot.findMany.mockResolvedValueOnce([]);
      prisma.branchSettings.findUnique.mockResolvedValueOnce({
        workStartTime: '09:00',
        workEndTime: '18:00',
        slotDurationMinutes: 30,
        workDays: [1, 2, 3, 4, 5],
      });
      prisma.bookingRequest.findMany.mockResolvedValueOnce([]);
      prisma.work.findMany.mockResolvedValueOnce([]);

      // 2026-06-07 — неділя
      const slots = await service.getAvailability(orgId, branchId, '2026-06-07');
      expect(slots).toEqual([]);
    });

    // Рішення власника 2026-11-06: порожній перелік робочих днів — запасні пн–пт скрізь, і в
    // онлайн-записі теж (до того — «жодного дня», а наряди й календар — «кожен день»).
    // guards: BR-CAL-016
    it.each([
      ['2026-06-07', 'неділя', 0],
      ['2026-06-01', 'понеділок', 1],
    ])(
      'workDays [] (зіпсований рядок) → пн–пт: %s (%s) — вільних слотів %s+',
      async (day, _l, min) => {
        prisma.lift.findMany.mockResolvedValueOnce([{ id: 'lift-1', name: 'Підйомник 1' }]);
        prisma.calendarSlot.findMany.mockResolvedValueOnce([]);
        prisma.branchSettings.findUnique.mockResolvedValueOnce({
          workStartTime: '09:00',
          workEndTime: '18:00',
          slotDurationMinutes: 30,
          workDays: [],
        });
        prisma.bookingRequest.findMany.mockResolvedValueOnce([]);
        prisma.work.findMany.mockResolvedValueOnce([]);

        const slots = await service.getAvailability(orgId, branchId, day);
        if (min === 0) expect(slots).toEqual([]);
        else expect(slots.length).toBeGreaterThanOrEqual(min);
      },
    );

    it('повертає [] якщо немає ліфтів (порожня філія)', async () => {
      prisma.lift.findMany.mockResolvedValueOnce([]);
      prisma.calendarSlot.findMany.mockResolvedValueOnce([]);
      prisma.branchSettings.findUnique.mockResolvedValueOnce({
        workStartTime: '09:00',
        workEndTime: '18:00',
        slotDurationMinutes: 30,
        workDays: [1, 2, 3, 4, 5],
      });
      prisma.bookingRequest.findMany.mockResolvedValueOnce([]);
      prisma.work.findMany.mockResolvedValueOnce([]);

      const slots = await service.getAvailability(orgId, branchId, '2026-06-01');
      expect(slots).toEqual([]);
    });

    it('використовує дефолти 09:00-18:00 + Mon-Fri коли BranchSettings відсутній', async () => {
      prisma.lift.findMany.mockResolvedValueOnce([{ id: 'lift-1', name: 'Підйомник 1' }]);
      prisma.calendarSlot.findMany.mockResolvedValueOnce([]);
      prisma.branchSettings.findUnique.mockResolvedValueOnce(null);
      prisma.bookingRequest.findMany.mockResolvedValueOnce([]);
      prisma.work.findMany.mockResolvedValueOnce([]);

      // 2026-06-01 — понеділок
      const slots = await service.getAvailability(orgId, branchId, '2026-06-01');
      expect(slots.length).toBeGreaterThan(0);
      // Перший слот має бути 09:00 Kyiv (= 06:00Z літо)
      expect(slots[0]!.startAt).toBe('2026-06-01T06:00:00.000Z');
    });
  });

  // BR-CAL-004 (docs/objects/calendar.md): «відкритих» слотів для онлайн-запису немає.
  // Вільний час = сітка з BranchSettings мінус БУДЬ-ЯКИЙ невидалений CalendarSlot (статус
  // значення не має) мінус заявки зі статусом CONFIRMED. Запити до calendarSlot і
  // bookingRequest тут ВИКОНУЮТЬСЯ над рядками (matchesWhere), а не повертають заготовку:
  // інакше доданий у where фільтр за статусом лишився б непоміченим.
  describe('getAvailability — вільний час онлайн-запису (BR-CAL-004)', () => {
    const DATE = '2026-06-01'; // понеділок, літо (+03:00): 09:00 Kyiv = 06:00Z
    const kyiv = (hhmm: string) => new Date(`${DATE}T${hhmm}:00.000+03:00`);
    const DEFAULT_SETTINGS = {
      workStartTime: '09:00',
      workEndTime: '18:00',
      slotDurationMinutes: 30,
      workDays: [1, 2, 3, 4, 5],
    };

    type Where = Record<string, unknown>;
    type RequestRow = Record<string, unknown>;

    const request = (status: string, hhmm: string): RequestRow => ({
      orgId,
      branchId,
      status,
      requestedDate: kyiv(hhmm),
      liftId: null,
      confirmedSlotId: null,
      deletedAt: null,
    });

    function arrange(opts: {
      slots?: FakeSlot[];
      requests?: RequestRow[];
      settings?: Record<string, unknown>;
    }) {
      prisma.lift.findMany.mockResolvedValue([{ id: 'lift-1', name: 'Підйомник 1' }]);
      prisma.branchSettings.findUnique.mockResolvedValue(opts.settings ?? DEFAULT_SETTINGS);
      prisma.calendarSlot.findMany.mockImplementation(({ where }: { where: Where }) =>
        Promise.resolve((opts.slots ?? []).filter(r => matchesWhere(r, where))),
      );
      prisma.bookingRequest.findMany.mockImplementation(({ where }: { where: Where }) =>
        Promise.resolve((opts.requests ?? []).filter(r => matchesWhere(r, where))),
      );
    }

    /** Початки вільних вікон у Kyiv-часі: ['09:00', '09:30', …]. */
    async function freeTimes(): Promise<string[]> {
      const slots = await service.getAvailability(orgId, branchId, DATE);
      const fmt = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Europe/Kyiv',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      });
      return slots.map(s => fmt.format(new Date(s.startAt)));
    }

    // Суть правила: AVAILABLE не означає «вільно» — такий слот займає час так само, як BOOKED.
    // guards: BR-CAL-004
    it.each(['BOOKED', 'AVAILABLE', 'BLOCKED'])(
      'слот зі статусом %s на єдиному підйомнику 10:00–11:00 → 10:00 і 10:30 недоступні, 09:30 і 11:00 доступні',
      async status => {
        arrange({
          slots: [
            fakeSlot({ liftId: 'lift-1', status, startAt: kyiv('10:00'), endAt: kyiv('11:00') }),
          ],
        });

        const times = await freeTimes();

        expect(times).not.toContain('10:00');
        expect(times).not.toContain('10:30');
        expect(times).toContain('09:30');
        expect(times).toContain('11:00');
      },
    );

    // guards: BR-CAL-004
    it('видалений слот (deletedAt) час не займає', async () => {
      arrange({
        slots: [
          fakeSlot({
            liftId: 'lift-1',
            startAt: kyiv('10:00'),
            endAt: kyiv('11:00'),
            deletedAt: kyiv('08:00'),
          }),
        ],
      });

      const times = await freeTimes();

      expect(times).toContain('10:00');
      expect(times).toContain('10:30');
    });

    // guards: BR-CAL-004
    it('сітка будується з BranchSettings: 10:00–12:00 кроком 60 хв → рівно 10:00 і 11:00', async () => {
      arrange({
        settings: {
          workStartTime: '10:00',
          workEndTime: '12:00',
          slotDurationMinutes: 60,
          workDays: [1, 2, 3, 4, 5],
        },
      });

      expect(await freeTimes()).toEqual(['10:00', '11:00']);
    });

    // guards: BR-CAL-004
    it('час займає лише заявка CONFIRMED: PENDING і CANCELLED вікно не закривають', async () => {
      arrange({
        requests: [
          request('PENDING', '09:00'),
          request('CONFIRMED', '10:00'),
          request('CANCELLED', '11:00'),
        ],
      });

      const times = await freeTimes();

      expect(times).toContain('09:00');
      expect(times).not.toContain('10:00');
      expect(times).toContain('11:00');
    });

    // Нічний запис почався НАПЕРЕДОДНІ й триває в запитаний день. Відбір за входженням `startAt`
    // у добу його губив, і ранкові вікна показувались вільними на зайнятому підйомнику.
    // Мутація: повернути `startAt: { gte: dayStart, lte: dayEnd }` → 00:00 і 01:00 «вільні».
    // guards: BR-CAL-004, BR-CAL-006
    it('слот 22:00 напередодні → 02:00 займає підйомник у ранкових вікнах запитаного дня', async () => {
      arrange({
        settings: {
          workStartTime: '00:00',
          workEndTime: '04:00',
          slotDurationMinutes: 60,
          workDays: [1, 2, 3, 4, 5],
        },
        slots: [
          fakeSlot({
            liftId: 'lift-1',
            startAt: new Date('2026-05-31T22:00:00.000+03:00'),
            endAt: kyiv('02:00'),
          }),
        ],
      });

      expect(await freeTimes()).toEqual(['02:00', '03:00']);
    });
  });

  // BR-CAL-015: межі дня у запитах онлайн-запису — справжня київська північ, кожна межа у своєму
  // зсуві (`kyivDayStart` / `kyivDayEnd`, `kyiv-date.ts`), як у календарі (`findSlots`,
  // `calendar.day-bounds.spec.ts`). До 2026-10-30 бралась ОДИН зсув на полудень дати для обох меж:
  // 29.03.2026 день починався о 21:00Z (23:00 28.03 за Києвом), 25.10.2026 — о 22:00Z (01:00).
  //
  // Mutation-verify: повернути один зсув полудня для обох меж — падають обидва дні переведення;
  // сталий `+03:00` — падає зимова дата; сталий `+02:00` — падає літня дата.
  describe('межі дня у запитах онлайн-запису (київська північ, DST)', () => {
    /** [назва, дата, початок дня у запиті, кінець дня у запиті] */
    const DAYS = [
      ['зима (+02:00)', '2026-01-15', '2026-01-14T22:00:00.000Z', '2026-01-15T21:59:59.999Z'],
      ['літо (+03:00)', '2026-06-15', '2026-06-14T21:00:00.000Z', '2026-06-15T20:59:59.999Z'],
      [
        '29.03.2026, перехід на літній час (північ +02:00, кінець +03:00)',
        '2026-03-29',
        '2026-03-28T22:00:00.000Z',
        '2026-03-29T20:59:59.999Z',
      ],
      [
        '25.10.2026, перехід на зимовий час (північ +03:00, кінець +02:00)',
        '2026-10-25',
        '2026-10-24T21:00:00.000Z',
        '2026-10-25T21:59:59.999Z',
      ],
    ] as const;

    const iso = (range: { gte: Date; lte: Date }) => [
      range.gte.toISOString(),
      range.lte.toISOString(),
    ];

    // guards: BR-CAL-015
    it.each(DAYS)(
      'getAvailability, %s: слоти календаря й заявки шукаються в одних межах дня',
      async (_name, date, start, end) => {
        prisma.lift.findMany.mockResolvedValue([{ id: 'lift-1', name: 'Підйомник 1' }]);
        prisma.calendarSlot.findMany.mockResolvedValue([]);
        prisma.branchSettings.findUnique.mockResolvedValue(null);
        prisma.bookingRequest.findMany.mockResolvedValue([]);
        prisma.work.findMany.mockResolvedValue([]);

        await service.getAvailability(orgId, branchId, date);

        const slotWhere = prisma.calendarSlot.findMany.mock.calls[0][0].where;
        const requestWhere = prisma.bookingRequest.findMany.mock.calls[0][0].where;
        // BR-CAL-006: слоти — за перетином з добою (endAt > початку, startAt ≤ кінця), не за startAt.
        expect([slotWhere.endAt.gt.toISOString(), slotWhere.startAt.lte.toISOString()]).toEqual([
          start,
          end,
        ]);
        expect(slotWhere.startAt.gte).toBeUndefined();
        expect(iso(requestWhere.requestedDate)).toEqual([start, end]);
        expect(slotWhere.orgId).toBe(orgId);
        expect(requestWhere.orgId).toBe(orgId);
      },
    );

    // guards: BR-CAL-015
    it.each([
      ['зима', '2026-01-15', '2026-01-15T07:00:00.000Z'],
      ['літо', '2026-06-15', '2026-06-15T06:00:00.000Z'],
      ['29.03 (після переведення)', '2026-03-29', '2026-03-29T06:00:00.000Z'],
      ['25.10 (після переведення)', '2026-10-25', '2026-10-25T07:00:00.000Z'],
    ] as const)(
      'getAvailability, %s: перший вільний час — 09:00 за Києвом у тому ж зсуві',
      async (_name, date, firstStart) => {
        prisma.lift.findMany.mockResolvedValue([{ id: 'lift-1', name: 'Підйомник 1' }]);
        prisma.calendarSlot.findMany.mockResolvedValue([]);
        // Дні переведення 2026 року — неділі: філія працює всі сім днів.
        prisma.branchSettings.findUnique.mockResolvedValue({ workDays: [1, 2, 3, 4, 5, 6, 7] });
        prisma.bookingRequest.findMany.mockResolvedValue([]);
        prisma.work.findMany.mockResolvedValue([]);

        const slots = await service.getAvailability(orgId, branchId, date);

        expect(slots[0]!.startAt).toBe(firstStart);
      },
    );

    // guards: BR-CAL-015
    it.each(DAYS)(
      'список заявок за датою, %s: requestedDate у межах дня',
      async (_name, date, start, end) => {
        prisma.bookingRequest.findMany.mockResolvedValue([]);
        prisma.bookingRequest.count = vi.fn().mockResolvedValue(0);

        await service.findAll(orgId, { date });

        const where = prisma.bookingRequest.findMany.mock.calls[0][0].where;
        expect(iso(where.requestedDate)).toEqual([start, end]);
        expect(where.orgId).toBe(orgId);
        // Лічильник отримує той самий відбір, що й сторінка.
        expect(prisma.bookingRequest.count.mock.calls[0][0].where).toEqual(where);
      },
    );

    // Bug #821: початок київської доби 0001-01-01 — це 31.12 року 0 за UTC, а року 0 в Postgres
    // немає: запит падав із 500. Нижня межа притискається до 0001-01-01T00:00:00Z.
    it('getAvailability і список заявок на 0001-01-01: нижня межа не раніше 0001-01-01T00:00:00Z', async () => {
      prisma.lift.findMany.mockResolvedValue([]);
      prisma.calendarSlot.findMany.mockResolvedValue([]);
      prisma.branchSettings.findUnique.mockResolvedValue(null);
      prisma.bookingRequest.findMany.mockResolvedValue([]);
      prisma.bookingRequest.count = vi.fn().mockResolvedValue(0);
      prisma.work.findMany.mockResolvedValue([]);

      await service.getAvailability(orgId, branchId, '0001-01-01');
      await service.findAll(orgId, { date: '0001-01-01' });

      const slotWhere = prisma.calendarSlot.findMany.mock.calls[0][0].where;
      expect(slotWhere.endAt.gt.toISOString()).toBe('0001-01-01T00:00:00.000Z');
      for (const call of prisma.bookingRequest.findMany.mock.calls) {
        expect(call[0].where.requestedDate.gte.toISOString()).toBe('0001-01-01T00:00:00.000Z');
        expect(call[0].where.requestedDate.lte.getTime()).toBeGreaterThan(
          call[0].where.requestedDate.gte.getTime(),
        );
      }
    });

    it('список заявок без дати — умови на requestedDate немає', async () => {
      prisma.bookingRequest.findMany.mockResolvedValue([]);
      prisma.bookingRequest.count = vi.fn().mockResolvedValue(0);

      await service.findAll(orgId, { status: 'PENDING' });

      const where = prisma.bookingRequest.findMany.mock.calls[0][0].where;
      expect(where).not.toHaveProperty('requestedDate');
      expect(where).toMatchObject({ orgId, status: 'PENDING', deletedAt: null });
    });
  });

  describe('confirm', () => {
    it('Bug #249 pattern: updateMany з { id, orgId, deletedAt: null }, не голий update', async () => {
      prisma.bookingRequest.findFirst.mockResolvedValueOnce({
        status: 'PENDING',
        liftId: null, // без ліфта → слот не матеріалізується (стара поведінка)
        requestedDate: new Date(),
        branchId,
        confirmedSlotId: null,
        serviceIds: [],
      });
      prisma.bookingRequest.updateMany.mockResolvedValueOnce({ count: 1 });
      prisma.bookingRequest.findFirstOrThrow.mockResolvedValueOnce({
        id: bookingId,
        status: 'CONFIRMED',
        clientName: 'Тест',
        clientPhone: '+380501234567',
        requestedDate: new Date(),
        branchId,
        notes: null,
        createdAt: new Date(),
      });

      const result = await service.confirm(orgId, bookingId);

      expect(prisma.bookingRequest.updateMany).toHaveBeenCalledTimes(1);
      const args = prisma.bookingRequest.updateMany.mock.calls[0][0];
      expect(args.where.id).toBe(bookingId);
      expect(args.where.orgId).toBe(orgId);
      expect(args.where.deletedAt).toBe(null);
      expect(args.data.status).toBe('CONFIRMED');

      // Defense-in-depth: НЕ використовувати голий update without orgId.
      expect(prisma.bookingRequest.update).not.toHaveBeenCalled();

      expect(result.status).toBe('CONFIRMED');
    });

    it('cross-tenant booking → NotFoundException (count === 0)', async () => {
      prisma.bookingRequest.updateMany.mockResolvedValueOnce({ count: 0 });

      await expect(service.confirm(orgId, bookingId)).rejects.toBeInstanceOf(NotFoundException);
      expect(prisma.bookingRequest.findFirstOrThrow).not.toHaveBeenCalled();
    });

    // CAL-H3/H4 (conservative slice): коли передано slotId — він валідується проти org
    // ДО підтвердження. Без slotId — стара поведінка (жодного запиту calendarSlot).
    it('CAL-H3/H4: slotId відсутній + заявка без ліфта → calendarSlot НЕ запитується/не створюється', async () => {
      prisma.calendarSlot = { findFirst: vi.fn() };
      prisma.bookingRequest.findFirst.mockResolvedValueOnce({
        status: 'PENDING',
        liftId: null,
        requestedDate: new Date(),
        branchId,
        confirmedSlotId: null,
        serviceIds: [],
      });
      prisma.bookingRequest.updateMany.mockResolvedValueOnce({ count: 1 });
      prisma.bookingRequest.findFirstOrThrow.mockResolvedValueOnce({
        id: bookingId,
        status: 'CONFIRMED',
        clientName: 'Тест',
        clientPhone: '+380501234567',
        requestedDate: new Date(),
        branchId,
        notes: null,
        createdAt: new Date(),
      });

      await service.confirm(orgId, bookingId);
      expect(prisma.calendarSlot.findFirst).not.toHaveBeenCalled();
      expect(calendar.createSlot).not.toHaveBeenCalled(); // без ліфта — слот не матеріалізується
    });

    it('CAL-H3/H4: slotId з чужої org / неіснуючий → NotFoundException; booking НЕ підтверджується', async () => {
      const slotId = '44444444-4444-4444-8444-444444444444';
      prisma.calendarSlot = { findFirst: vi.fn().mockResolvedValueOnce(null) };
      prisma.bookingRequest.findFirst.mockResolvedValueOnce({
        status: 'PENDING',
        liftId: null,
        requestedDate: new Date(),
        branchId,
        confirmedSlotId: null,
        serviceIds: [],
      });
      prisma.bookingRequest.updateMany = vi.fn();

      await expect(service.confirm(orgId, bookingId, slotId)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      // Валідація слота передує updateMany — заявка не підтверджується.
      expect(prisma.bookingRequest.updateMany).not.toHaveBeenCalled();
      expect(prisma.calendarSlot.findFirst).toHaveBeenCalledWith({
        where: { id: slotId, orgId, deletedAt: null },
        select: { id: true },
      });
    });

    it('CAL-H3/H4: валідний slotId у org → підтвердження проходить', async () => {
      const slotId = '55555555-5555-4555-8555-555555555555';
      prisma.calendarSlot = { findFirst: vi.fn().mockResolvedValueOnce({ id: slotId }) };
      prisma.bookingRequest.findFirst.mockResolvedValueOnce({
        status: 'PENDING',
        liftId: null,
        requestedDate: new Date(),
        branchId,
        confirmedSlotId: null,
        serviceIds: [],
      });
      prisma.bookingRequest.updateMany.mockResolvedValueOnce({ count: 1 });
      prisma.bookingRequest.findFirstOrThrow.mockResolvedValueOnce({
        id: bookingId,
        status: 'CONFIRMED',
        clientName: 'Тест',
        clientPhone: '+380501234567',
        requestedDate: new Date(),
        branchId,
        notes: null,
        createdAt: new Date(),
      });

      const result = await service.confirm(orgId, bookingId, slotId);
      expect(result.status).toBe('CONFIRMED');
      expect(prisma.bookingRequest.updateMany).toHaveBeenCalledTimes(1);
    });

    // guards: BR-CAL-004
    it('CAL-H3/H4: заявка З ліфтом → матеріалізує CalendarSlot + записує confirmedSlotId', async () => {
      const reqDate = new Date('2026-10-01T10:00:00.000+03:00');
      prisma.bookingRequest.findFirst.mockResolvedValueOnce({
        status: 'PENDING',
        liftId: 'lift-1',
        requestedDate: reqDate,
        branchId,
        confirmedSlotId: null,
        serviceIds: [],
      });
      prisma.branchSettings.findUnique.mockResolvedValueOnce({ slotDurationMinutes: 60 });
      calendar.createSlot.mockResolvedValueOnce({ slots: [{ id: 'new-slot-1' }] });
      prisma.bookingRequest.updateMany.mockResolvedValueOnce({ count: 1 });
      prisma.bookingRequest.findFirstOrThrow.mockResolvedValueOnce({
        id: bookingId,
        status: 'CONFIRMED',
        clientName: 'Тест',
        clientPhone: '+380501234567',
        requestedDate: reqDate,
        branchId,
        notes: null,
        createdAt: new Date(),
      });

      await service.confirm(orgId, bookingId);

      // Слот створено на обраному ліфті з тривалістю з налаштувань (60хв).
      expect(calendar.createSlot).toHaveBeenCalledTimes(1);
      const slotArg = calendar.createSlot.mock.calls[0][1];
      expect(slotArg.liftId).toBe('lift-1');
      expect(slotArg.status).toBe('BOOKED');
      expect(new Date(slotArg.endAt).getTime() - new Date(slotArg.startAt).getTime()).toBe(
        60 * 60_000,
      );
      // confirmedSlotId залінковано у updateMany.data.
      expect(prisma.bookingRequest.updateMany.mock.calls[0][0].data.confirmedSlotId).toBe(
        'new-slot-1',
      );
    });

    // Рішення власника 2026-12-04: кінець онлайн-запису — за робочими годинами філії підйомника
    // (`slotEndFromWorkHours`, як форма), а не «початок + тривалість»: інакше довга послуга ввечері
    // кінчалась би наступної доби поза годинами й підтвердження впиралось у 400 endOutsideWorkHours.
    // guards: BR-CAL-007
    it('пн 17:00 + 3 год при 09–18 пн–пт → кінець вт 11:00 за годинами філії підйомника', async () => {
      const reqDate = new Date('2026-11-23T17:00:00.000+02:00');
      prisma.bookingRequest.findFirst.mockResolvedValueOnce({
        status: 'PENDING',
        liftId: 'lift-1',
        requestedDate: reqDate,
        branchId,
        confirmedSlotId: null,
        serviceIds: [],
      });
      prisma.branchSettings.findUnique.mockResolvedValueOnce({ slotDurationMinutes: 180 });
      calendar.liftWorkHours.mockResolvedValueOnce({
        startHour: 9,
        endHour: 18,
        workDays: [1, 2, 3, 4, 5],
      });
      prisma.bookingRequest.updateMany.mockResolvedValueOnce({ count: 1 });
      prisma.bookingRequest.findFirstOrThrow.mockResolvedValueOnce({
        id: bookingId,
        status: 'CONFIRMED',
        clientName: 'Тест',
        clientPhone: '+380501234567',
        requestedDate: reqDate,
        branchId,
        notes: null,
        createdAt: new Date(),
      });

      await service.confirm(orgId, bookingId);

      expect(calendar.liftWorkHours).toHaveBeenCalledWith(orgId, 'lift-1');
      const slotArg = calendar.createSlot.mock.calls[0][1];
      expect(slotArg.startAt).toBe('2026-11-23T15:00:00.000Z');
      expect(slotArg.endAt).toBe(new Date('2026-11-24T11:00:00.000+02:00').toISOString());
    });

    // Pre-prod audit H3: гонка confirm — CAS на 'PENDING' програв (інший confirm забрав заявку)
    // ПІСЛЯ того як цей виклик уже створив слот → orphan-слот має бути звільнений (soft-delete),
    // інакше він тримав би ліфт зайнятим без прив'язаної CONFIRMED-заявки.
    it('H3: CAS програв (updateMany count=0) після createSlot → orphan-слот soft-deleted + throw', async () => {
      const reqDate = new Date('2026-10-01T10:00:00.000+03:00');
      prisma.bookingRequest.findFirst.mockResolvedValueOnce({
        status: 'PENDING',
        liftId: 'lift-1',
        requestedDate: reqDate,
        branchId,
        confirmedSlotId: null,
        serviceIds: [],
      });
      prisma.branchSettings.findUnique.mockResolvedValueOnce({ slotDurationMinutes: 60 });
      calendar.createSlot.mockResolvedValueOnce({ slots: [{ id: 'orphan-slot' }] });
      prisma.bookingRequest.updateMany.mockResolvedValueOnce({ count: 0 }); // програли гонку
      prisma.calendarSlot.updateMany.mockResolvedValueOnce({ count: 1 });

      await expect(service.confirm(orgId, bookingId)).rejects.toThrow(NotFoundException);

      // MUTATION-VERIFY: без cleanup-гілки цей assert впаде (orphan-слот лишився б активним).
      expect(prisma.calendarSlot.updateMany).toHaveBeenCalledTimes(1);
      const cleanup = prisma.calendarSlot.updateMany.mock.calls[0][0];
      expect(cleanup.where.OR).toEqual([{ id: 'orphan-slot' }, { parentSlotId: 'orphan-slot' }]);
      expect(cleanup.where.orgId).toBe(orgId);
      expect(cleanup.data.deletedAt).toBeInstanceOf(Date);
    });

    it('H3: підтвердити CANCELLED-заявку → BadRequest (не re-confirm)', async () => {
      prisma.bookingRequest.findFirst.mockResolvedValueOnce({
        status: 'CANCELLED',
        liftId: null,
        requestedDate: new Date('2026-10-01T10:00:00.000+03:00'),
        branchId,
        confirmedSlotId: null,
        serviceIds: [],
      });
      await expect(service.confirm(orgId, bookingId)).rejects.toThrow(/Скасовану/);
      expect(calendar.createSlot).not.toHaveBeenCalled();
      expect(prisma.bookingRequest.updateMany).not.toHaveBeenCalled();
    });

    it('CAL-H3/H4: ліфт зайнято на confirm (createSlot кидає) → confirm НЕ проходить (заявка PENDING)', async () => {
      prisma.bookingRequest.findFirst.mockResolvedValueOnce({
        status: 'PENDING',
        liftId: 'lift-1',
        requestedDate: new Date('2026-10-01T10:00:00.000+03:00'),
        branchId,
        confirmedSlotId: null,
        serviceIds: [],
      });
      prisma.branchSettings.findUnique.mockResolvedValueOnce({ slotDurationMinutes: 30 });
      calendar.createSlot.mockRejectedValueOnce(new BadRequestException('Слот перетинається'));

      await expect(service.confirm(orgId, bookingId)).rejects.toThrow(/перетина/);
      // updateMany НЕ викликано — заявка лишається PENDING (можна переобрати час).
      expect(prisma.bookingRequest.updateMany).not.toHaveBeenCalled();
    });

    // Bug #700 (regression guard): ідемпотентність — повторний confirm заявки, у якої слот вже
    // матеріалізовано (confirmedSlotId set), НЕ пересоздає CalendarSlot (інакше дубль-слот/409 на
    // ретраї чи double-click). Guard `!confirmedSlotId` у confirm() — mutation-verify: без нього
    // createSlot викликався б удруге.
    it('Bug #700: повторний confirm (confirmedSlotId вже є) → createSlot НЕ викликається (ідемпотентно)', async () => {
      const reqDate = new Date('2026-10-01T10:00:00.000+03:00');
      prisma.bookingRequest.findFirst.mockResolvedValueOnce({
        status: 'CONFIRMED',
        liftId: 'lift-1',
        requestedDate: reqDate,
        branchId,
        confirmedSlotId: 'existing-slot', // слот уже матеріалізовано попереднім confirm
        serviceIds: [],
      });
      prisma.bookingRequest.findFirstOrThrow.mockResolvedValueOnce({
        id: bookingId,
        status: 'CONFIRMED',
        clientName: 'Тест',
        clientPhone: '+380501234567',
        requestedDate: reqDate,
        branchId,
        notes: null,
        createdAt: new Date(),
      });

      const res = await service.confirm(orgId, bookingId);

      // Уже CONFIRMED → ідемпотентний no-op: без createSlot і без повторного CAS-updateMany.
      expect(calendar.createSlot).not.toHaveBeenCalled();
      expect(prisma.bookingRequest.updateMany).not.toHaveBeenCalled();
      expect(res.status).toBe('CONFIRMED');
    });
  });

  describe('cancel', () => {
    it('soft-delete + status=CANCELLED у одному updateMany (без ліфта — слот не чіпаємо)', async () => {
      prisma.bookingRequest.findFirst.mockResolvedValueOnce({ confirmedSlotId: null });
      prisma.bookingRequest.updateMany.mockResolvedValueOnce({ count: 1 });

      await service.cancel(orgId, bookingId);

      const args = prisma.bookingRequest.updateMany.mock.calls[0][0];
      expect(args.where.id).toBe(bookingId);
      expect(args.where.orgId).toBe(orgId);
      expect(args.where.deletedAt).toBe(null);
      expect(args.data.status).toBe('CANCELLED');
      expect(args.data.deletedAt).toBeInstanceOf(Date);
      // Немає confirmedSlotId → CalendarSlot не звільняємо.
      expect(prisma.calendarSlot.updateMany).not.toHaveBeenCalled();
    });

    it('повторний cancel (вже soft-deleted) → NotFoundException', async () => {
      prisma.bookingRequest.findFirst.mockResolvedValueOnce(null);
      prisma.bookingRequest.updateMany.mockResolvedValueOnce({ count: 0 });

      await expect(service.cancel(orgId, bookingId)).rejects.toBeInstanceOf(NotFoundException);
    });

    // Bug #699: cancel підтвердженої заявки з матеріалізованим слотом МУСИТЬ звільнити
    // CalendarSlot — інакше ліфт лишається зайнятим назавжди (втрата пропускної здатності).
    it('Bug #699: cancel підтвердженої заявки → звільняє матеріалізований CalendarSlot (по id + parentSlotId)', async () => {
      prisma.bookingRequest.findFirst.mockResolvedValueOnce({ confirmedSlotId: 'slot-9' });
      prisma.calendarSlot.updateMany.mockResolvedValueOnce({ count: 1 });
      prisma.bookingRequest.updateMany.mockResolvedValueOnce({ count: 1 });

      await service.cancel(orgId, bookingId);

      // MUTATION-VERIFY: якби cancel не звільняв слот, calendarSlot.updateMany не викликався б.
      expect(prisma.calendarSlot.updateMany).toHaveBeenCalledTimes(1);
      const slotArgs = prisma.calendarSlot.updateMany.mock.calls[0][0];
      expect(slotArgs.where.orgId).toBe(orgId);
      expect(slotArgs.where.deletedAt).toBe(null);
      // Покриває split-слот: id самого слота АБО parentSlotId=slotId (child розбиття через межу дня).
      expect(slotArgs.where.OR).toEqual([{ id: 'slot-9' }, { parentSlotId: 'slot-9' }]);
      expect(slotArgs.data.deletedAt).toBeInstanceOf(Date);
    });

    it('Bug #699: слот і заявка звільняються атомарно ($transaction)', async () => {
      prisma.bookingRequest.findFirst.mockResolvedValueOnce({ confirmedSlotId: 'slot-9' });
      prisma.calendarSlot.updateMany.mockResolvedValueOnce({ count: 1 });
      prisma.bookingRequest.updateMany.mockResolvedValueOnce({ count: 1 });

      await service.cancel(orgId, bookingId);

      // Обидва write у межах однієї $transaction (не лишити слот-сироту при частковому збою).
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    });

    // guards: BR-AUT-060
    it('CAS за прочитаними статусом і слотом; подія з правдивим fromStatus і автором', async () => {
      prisma.bookingRequest.findFirst.mockResolvedValueOnce({
        confirmedSlotId: 'slot-9',
        status: 'CONFIRMED',
      });
      prisma.calendarSlot.updateMany.mockResolvedValueOnce({ count: 1 });
      prisma.bookingRequest.updateMany.mockResolvedValueOnce({ count: 1 });

      await service.cancel(orgId, bookingId, 'user-1');

      const args = prisma.bookingRequest.updateMany.mock.calls[0][0];
      expect(args.where).toMatchObject({ status: 'CONFIRMED', confirmedSlotId: 'slot-9' });
      expect(prisma.domainEvent.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          documentType: 'BOOKING',
          kind: 'STATUS_CHANGED',
          fromStatus: 'CONFIRMED',
          toStatus: 'CANCELLED',
          actorId: 'user-1',
        }),
      });
    });

    // guards: BR-AUT-060
    it('гонка «підтвердити ↔ скасувати»: CAS програв, заявка жива → 400 у транзакції, події немає', async () => {
      // Прочитали PENDING без слота; паралельний confirm встиг матеріалізувати слот і CONFIRMED.
      prisma.bookingRequest.findFirst
        .mockResolvedValueOnce({ confirmedSlotId: null, status: 'PENDING' })
        .mockResolvedValueOnce({ id: bookingId });
      prisma.bookingRequest.updateMany.mockResolvedValueOnce({ count: 0 });

      await expect(service.cancel(orgId, bookingId, 'user-1')).rejects.toThrow(
        new BadRequestException('Статус заявки змінився — оновіть сторінку й повторіть дію'),
      );
      expect(prisma.domainEvent.create).not.toHaveBeenCalled();
    });
  });
});
