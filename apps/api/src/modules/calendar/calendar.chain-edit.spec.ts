/**
 * Зміна багатоденного ручного запису як ланцюжка (BR-CAL-020; рішення власника 2026-11-13,
 * TECH-DEBT (б) №92). Запис без наряду, що є частиною ланцюжка, змінюється з будь-якої частини як
 * ціле: з `chainSpan` `startAt` / `endAt` — межі всього ланцюжка; без нього — межі частини
 * (крайня — нові межі ланцюжка, внутрішня — 400). Нові межі чи підйомник перебудовують ланцюжок
 * поділом створення (`manualSlotSegments`, години філії НОВОГО підйомника): якір — перша частина,
 * продовження — наступні по порядку, бракує — створюються, зайві — soft delete. Інші поля — для
 * всіх частин.
 *
 * Сховище в пам'яті (`calendar.spec-fixture.ts`) справді обчислює `where`: проба зайнятості без
 * власних частин, тенант і soft delete перевіряються поведінкою, а не формою запиту. Філія
 * підйомника фікстури — 08:00–20:00 щодня; `lift-b` — філія з 09:00–18:00 пн–пт. 22.05.2026 — пт,
 * +03:00.
 *
 * Одноденний ручний запис ділиться й при зміні (№96) — тим самим шляхом. Розпочатий запис (№97):
 * початок першої частини, що вже минув, не змінюється. «Зараз» спеків — 01.05.2026, раніше за всі
 * записи; сценарії розпочатого запису ставлять свій «зараз» (`vi.setSystemTime`).
 */
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { translateError } from '@sto/shared';
import { CalendarService } from './calendar.service';
import {
  buildSlotStorePrisma,
  fakeSlot,
  FAKE_BRANCH_ID,
  FAKE_ORG_ID as ORG,
  type FakeSlot,
} from './calendar.spec-fixture';

const kyiv = (ymd: string, hm: string) => new Date(`${ymd}T${hm}:00+03:00`);
const iso = (ymd: string, hm: string) => kyiv(ymd, hm).toISOString();
const msg = (key: string) => translateError(key, 'uk');

const FRI = '2026-05-22';
const SAT = '2026-05-23';
const SUN = '2026-05-24';
const MON = '2026-05-25';
const TUE = '2026-05-26';
const WED = '2026-05-27';

/** Ручний запис на три дні: пт 16–20, сб 08–20, нд 08–10 на `lift-1`. */
function chain(over: Partial<FakeSlot> = {}): FakeSlot[] {
  return [
    fakeSlot({
      id: 'a',
      liftId: 'lift-1',
      startAt: kyiv(FRI, '16:00'),
      endAt: kyiv(FRI, '20:00'),
      ...over,
    }),
    fakeSlot({
      id: 'a2',
      liftId: 'lift-1',
      parentSlotId: 'a',
      startAt: kyiv(SAT, '08:00'),
      endAt: kyiv(SAT, '20:00'),
      ...over,
    }),
    fakeSlot({
      id: 'a3',
      liftId: 'lift-1',
      parentSlotId: 'a',
      startAt: kyiv(SUN, '08:00'),
      endAt: kyiv(SUN, '10:00'),
      ...over,
    }),
  ];
}

/** Сервіс над сховищем; `lift-b` — у філії `branch-2` з 09–18 пн–пт. */
function service(rows: FakeSlot[]) {
  const prisma = buildSlotStorePrisma(rows);
  prisma.lift.findFirst = vi.fn(({ where }: { where: { id: string } }) =>
    Promise.resolve({
      id: where.id,
      zone: { branchId: where.id === 'lift-b' ? 'branch-2' : FAKE_BRANCH_ID },
    }),
  );
  prisma.branchSettings.findFirst = vi.fn(({ where }: { where: { branchId: string } }) =>
    Promise.resolve(
      where.branchId === 'branch-2'
        ? { workStartTime: '09:00', workEndTime: '18:00', workDays: [1, 2, 3, 4, 5] }
        : { workStartTime: '08:00', workEndTime: '20:00', workDays: [1, 2, 3, 4, 5, 6, 7] },
    ),
  );
  return { prisma, svc: new CalendarService(prisma as never) };
}

/** Живі частини ланцюжка `a` організації: [id, parentSlotId, початок, кінець] за часом. */
function liveChain(rows: FakeSlot[]) {
  return rows
    .filter(
      r => r.orgId === ORG && r.deletedAt === null && (r.id === 'a' || r.parentSlotId === 'a'),
    )
    .sort((x, y) => x.startAt.getTime() - y.startAt.getTime())
    .map(r => [r.id, r.parentSlotId, r.startAt.toISOString(), r.endAt.toISOString()]);
}

const span = (ymd: string, from: string, to: string) => [iso(ymd, from), iso(ymd, to)];

const BEFORE_ALL = new Date('2026-05-01T00:00:00.000Z');
beforeAll(() => vi.useFakeTimers({ now: BEFORE_ALL, toFake: ['Date'] }));
afterAll(() => vi.useRealTimers());

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => null,
    (e: unknown) => e,
  );
}

describe('CalendarService.updateSlot — ручний ланцюжок як ціле (BR-CAL-020)', () => {
  // guards: BR-CAL-020
  it('chainSpan із середньої частини: новий кінець пізніше — бракує частини, вона створюється', async () => {
    const rows = chain();
    const { svc } = service(rows);

    const res = await svc.updateSlot(ORG, 'a2', {
      startAt: iso(FRI, '16:00'),
      endAt: iso(MON, '12:00'),
      chainSpan: true,
    });

    const live = liveChain(rows);
    expect(
      live.map(([id, parent, ...t]) => [
        id === 'a' || id === 'a2' || id === 'a3' ? id : 'new',
        parent,
        ...t,
      ]),
    ).toEqual([
      ['a', null, ...span(FRI, '16:00', '20:00')],
      ['a2', 'a', ...span(SAT, '08:00', '20:00')],
      ['a3', 'a', ...span(SUN, '08:00', '20:00')],
      ['new', 'a', ...span(MON, '08:00', '12:00')],
    ]);
    expect(res).toMatchObject({
      id: 'a2',
      chainDays: 4,
      chainStartAt: iso(FRI, '16:00'),
      chainEndAt: iso(MON, '12:00'),
    });
  });

  // Рішення власника 2026-12-04: межі до хвилини ДО порівняння — секунди планшета межу не «змінюють».
  // guards: BR-CAL-021, BR-CAL-020
  it('ті самі межі з секундами (пт 16:00:30 → нд 10:00:45) і примітка → без перебудови, примітка всім частинам', async () => {
    const rows = chain();
    const before = liveChain(rows);
    const { prisma, svc } = service(rows);
    const sec = (ymd: string, hm: string, s: number) =>
      new Date(kyiv(ymd, hm).getTime() + s * 1000).toISOString();

    await svc.updateSlot(ORG, 'a2', {
      startAt: sec(FRI, '16:00', 30),
      endAt: sec(SUN, '10:00', 45),
      chainSpan: true,
      notes: 'Секунди планшета',
    });

    expect(liveChain(rows)).toEqual(before);
    expect(prisma.calendarSlot.create).not.toHaveBeenCalled();
    expect(rows.filter(r => r.deletedAt === null).map(r => r.notes)).toEqual([
      'Секунди планшета',
      'Секунди планшета',
      'Секунди планшета',
    ]);
  });

  // guards: BR-CAL-021, BR-CAL-020
  it('нові межі з секундами (пт 16:00:30 → сб 12:00:59) → частини з точністю до хвилини', async () => {
    const rows = chain();
    const { svc } = service(rows);

    await svc.updateSlot(ORG, 'a3', {
      startAt: new Date(kyiv(FRI, '16:00').getTime() + 30_000).toISOString(),
      endAt: new Date(kyiv(SAT, '12:00').getTime() + 59_000).toISOString(),
      chainSpan: true,
    });

    expect(liveChain(rows)).toEqual([
      ['a', null, ...span(FRI, '16:00', '20:00')],
      ['a2', 'a', ...span(SAT, '08:00', '12:00')],
    ]);
  });

  // guards: BR-CAL-020
  it('chainSpan: кінець раніше — зайва частина soft delete, відповідь — якір, якщо змінену прибрано', async () => {
    const rows = chain();
    const { svc } = service(rows);

    const res = await svc.updateSlot(ORG, 'a3', {
      startAt: iso(FRI, '16:00'),
      endAt: iso(SAT, '12:00'),
      chainSpan: true,
    });

    expect(liveChain(rows)).toEqual([
      ['a', null, ...span(FRI, '16:00', '20:00')],
      ['a2', 'a', ...span(SAT, '08:00', '12:00')],
    ]);
    expect(rows.find(r => r.id === 'a3')?.deletedAt).toBeInstanceOf(Date);
    expect(res).toMatchObject({ id: 'a', chainDays: 2, chainEndAt: iso(SAT, '12:00') });
  });

  // guards: BR-CAL-020
  it('без chainSpan: кінець останнього дня — нові межі ланцюжка; початок першого — теж', async () => {
    const rows = chain();
    const { svc } = service(rows);

    await svc.updateSlot(ORG, 'a3', { startAt: iso(SUN, '08:00'), endAt: iso(SUN, '14:00') });
    expect(liveChain(rows)).toEqual([
      ['a', null, ...span(FRI, '16:00', '20:00')],
      ['a2', 'a', ...span(SAT, '08:00', '20:00')],
      ['a3', 'a', ...span(SUN, '08:00', '14:00')],
    ]);

    await svc.updateSlot(ORG, 'a', { startAt: iso(FRI, '18:00'), endAt: iso(FRI, '20:00') });
    expect(liveChain(rows)[0]).toEqual(['a', null, ...span(FRI, '18:00', '20:00')]);
    expect(liveChain(rows)).toHaveLength(3);
  });

  // guards: BR-CAL-020
  it.each([
    ['кінець першого дня', 'a', span(FRI, '16:00', '19:00')],
    ['початок продовження', 'a2', span(SAT, '09:00', '20:00')],
    ['продовження цілком (перетягування без chainSpan)', 'a2', span(SAT, '09:00', '21:00')],
  ] as const)(
    'внутрішня межа (%s) → 400 chainInnerEdge, ланцюжок без змін',
    async (_l, id, [s, e]) => {
      const rows = chain();
      const before = structuredClone(rows);
      const { svc } = service(rows);

      const err = await rejection(svc.updateSlot(ORG, id, { startAt: s, endAt: e }));

      expect(err).toBeInstanceOf(BadRequestException);
      expect((err as Error).message).toBe(msg('err.calendar.chainInnerEdge'));
      expect(rows).toEqual(before);
    },
  );

  // guards: BR-CAL-020
  it('chainSpan із продовження зсуває весь ланцюжок — продовження не відривається від якоря', async () => {
    const rows = chain();
    const { svc } = service(rows);

    await svc.updateSlot(ORG, 'a2', {
      startAt: iso(FRI, '18:00'),
      endAt: iso(SUN, '12:00'),
      chainSpan: true,
    });

    expect(liveChain(rows)).toEqual([
      ['a', null, ...span(FRI, '18:00', '20:00')],
      ['a2', 'a', ...span(SAT, '08:00', '20:00')],
      ['a3', 'a', ...span(SUN, '08:00', '12:00')],
    ]);
  });

  // guards: BR-CAL-020, BR-CAL-016, BR-CAL-017
  it('підйомник іншої філії: частини — за її годинами й днями (вихідні пропущено)', async () => {
    const rows = chain();
    const { svc } = service(rows);

    await svc.updateSlot(ORG, 'a', {
      liftId: 'lift-b',
      startAt: iso(FRI, '16:00'),
      endAt: iso(TUE, '12:00'),
      chainSpan: true,
    });

    expect(liveChain(rows)).toEqual([
      ['a', null, ...span(FRI, '16:00', '18:00')],
      ['a2', 'a', ...span(MON, '09:00', '18:00')],
      ['a3', 'a', ...span(TUE, '09:00', '12:00')],
    ]);
    expect(rows.filter(r => r.deletedAt === null).every(r => r.liftId === 'lift-b')).toBe(true);
  });

  // guards: BR-CAL-020, BR-CAL-007
  it('початок у вихідний філії — один запис, продовження soft delete', async () => {
    const rows = chain();
    const { svc } = service(rows);

    await svc.updateSlot(ORG, 'a2', {
      liftId: 'lift-b',
      startAt: iso(SAT, '10:00'),
      endAt: iso(MON, '12:00'),
      chainSpan: true,
    });

    expect(liveChain(rows)).toEqual([['a', null, iso(SAT, '10:00'), iso(MON, '12:00')]]);
  });

  // Рішення власника 2026-12-04: перебудова з кінцем на іншому дні поза годинами нової філії —
  // 400 до транзакції, ланцюжок не змінено.
  // guards: BR-CAL-020, BR-CAL-007
  it('кінець на інший день поза годинами філії (пт 16:00 → сб 02:00 на 09–18) → 400, нічого не записано', async () => {
    const rows = chain();
    const before = liveChain(rows);
    const { prisma, svc } = service(rows);

    const e = await rejection(
      svc.updateSlot(ORG, 'a2', {
        liftId: 'lift-b',
        startAt: iso(FRI, '16:00'),
        endAt: iso(SAT, '02:00'),
        chainSpan: true,
      }),
    );

    expect(e).toBeInstanceOf(BadRequestException);
    expect((e as Error).message).toBe(
      translateError('err.calendar.endOutsideWorkHours', 'uk', { start: '09', end: '18' }),
    );
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(liveChain(rows)).toEqual(before);
  });

  // guards: BR-CAL-020, BR-CAL-005
  it('зайнятість — без власних частин; чужий запис у наступний день → «зайнятий в один із наступних днів»', async () => {
    const rows = chain();
    const { svc } = service(rows);

    // Зсув на добу: нові частини перетинають старі власні — це не конфлікт.
    await svc.updateSlot(ORG, 'a', {
      startAt: iso(SAT, '16:00'),
      endAt: iso(MON, '10:00'),
      chainSpan: true,
    });
    expect(liveChain(rows)).toHaveLength(3);

    rows.push(
      fakeSlot({
        id: 'other',
        liftId: 'lift-1',
        startAt: kyiv(TUE, '09:00'),
        endAt: kyiv(TUE, '10:00'),
      }),
    );
    const before = structuredClone(rows);
    const next = await rejection(
      svc.updateSlot(ORG, 'a', {
        startAt: iso(SAT, '16:00'),
        endAt: iso(TUE, '12:00'),
        chainSpan: true,
      }),
    );
    expect((next as Error).message).toBe(msg('err.calendar.liftBusyNextDay'));
    expect(rows).toEqual(before);

    const first = await rejection(
      svc.updateSlot(ORG, 'a', {
        startAt: iso(TUE, '09:30'),
        endAt: iso(WED, '12:00'),
        chainSpan: true,
      }),
    );
    expect((first as Error).message).toBe(msg('err.calendar.liftBusy'));
  });

  // guards: BR-CAL-020, BR-CAL-006
  it('механік, зайнятий в один із днів ланцюжка → 400, і без зміни меж', async () => {
    const rows = [
      ...chain(),
      fakeSlot({
        id: 'm',
        liftId: 'lift-9',
        employeeId: 'mech-1',
        startAt: kyiv(SUN, '09:00'),
        endAt: kyiv(SUN, '09:30'),
      }),
    ];
    const before = structuredClone(rows);
    const { svc } = service(rows);

    const e = await rejection(svc.updateSlot(ORG, 'a2', { employeeId: 'mech-1' }));

    expect((e as Error).message).toBe(msg('err.calendar.employeeBusyNextDay'));
    expect(rows).toEqual(before);
  });

  // guards: BR-CAL-020
  it('поле без зміни меж — для всіх частин, без перебудови', async () => {
    const rows = chain();
    const { prisma, svc } = service(rows);

    await svc.updateSlot(ORG, 'a3', {
      notes: 'Нова примітка',
      counterpartyId: 'cp-1',
      employeeId: 'mech-2',
      startAt: iso(SUN, '08:00'),
      endAt: iso(SUN, '10:00'),
    });

    expect(rows.map(r => [r.id, r.notes, r.counterpartyId, r.employeeId, r.deletedAt])).toEqual([
      ['a', 'Нова примітка', 'cp-1', 'mech-2', null],
      ['a2', 'Нова примітка', 'cp-1', 'mech-2', null],
      ['a3', 'Нова примітка', 'cp-1', 'mech-2', null],
    ]);
    expect(prisma._create).not.toHaveBeenCalled();
    expect(liveChain(rows)).toEqual([
      ['a', null, ...span(FRI, '16:00', '20:00')],
      ['a2', 'a', ...span(SAT, '08:00', '20:00')],
      ['a3', 'a', ...span(SUN, '08:00', '10:00')],
    ]);
  });

  // guards: BR-CAL-020
  it('тенант: частина іншої організації з тим самим якорем не читається й не змінюється', async () => {
    const foreign = fakeSlot({
      id: 'x',
      orgId: 'org-2',
      liftId: 'lift-1',
      parentSlotId: 'a',
      startAt: kyiv(MON, '08:00'),
      endAt: kyiv(MON, '20:00'),
    });
    const rows = [...chain(), foreign];
    const { svc } = service(rows);

    // Подовження на 5 днів: чужа частина, прочитана як своя, отримала б день понеділка.
    const res = await svc.updateSlot(ORG, 'a', {
      startAt: iso(FRI, '16:00'),
      endAt: iso(TUE, '12:00'),
      chainSpan: true,
      notes: 'н',
    });

    expect(res.chainDays).toBe(5);
    expect(liveChain(rows).map(([, , start]) => start)).toEqual(
      [FRI, SAT, SUN, MON, TUE].map(d => iso(d, d === FRI ? '16:00' : '08:00')),
    );
    expect(rows.find(r => r.id === 'x')).toEqual(
      expect.objectContaining({ deletedAt: null, notes: null, startAt: kyiv(MON, '08:00') }),
    );
    await expect(svc.updateSlot('org-2', 'a', { notes: 'н' })).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  // guards: BR-CAL-020, BR-CAL-006
  it('EXCLUDE-гонка при перебудові → 409 «підйомник зайнятий», а не 500', async () => {
    const { prisma, svc } = service(chain());
    const message =
      'conflicting key value violates exclusion constraint "calendar_slots_no_overlap"';
    prisma.$transaction = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error(message), { cause: { code: '23P01', message } }));

    const e = await rejection(
      svc.updateSlot(ORG, 'a', {
        startAt: iso(FRI, '16:00'),
        endAt: iso(MON, '12:00'),
        chainSpan: true,
      }),
    );

    expect(e).toBeInstanceOf(ConflictException);
    expect((e as Error).message).toBe(msg('err.calendar.liftBusy'));
  });

  // guards: BR-CAL-020
  it('відповідь календаря з будь-якого дня несе chainStartAt — початок першої частини', async () => {
    const { svc } = service(chain());

    const [sat] = await svc.findSlots(ORG, SAT, 'ADMIN');

    expect(sat).toMatchObject({
      id: 'a2',
      chainDays: 3,
      chainStartAt: iso(FRI, '16:00'),
      chainEndAt: iso(SUN, '10:00'),
    });
  });

  // guards: BR-CAL-020
  it('перевірка конфліктів із excludeSlotId частини — власні дні ланцюжка не конфлікт', async () => {
    const rows = [
      ...chain(),
      fakeSlot({
        id: 'other',
        liftId: 'lift-1',
        startAt: kyiv(MON, '09:00'),
        endAt: kyiv(MON, '10:00'),
      }),
    ];
    const { svc } = service(rows);

    const res = await svc.checkConflicts(ORG, {
      liftId: 'lift-1',
      startAt: iso(FRI, '16:00'),
      endAt: iso(MON, '12:00'),
      excludeSlotId: 'a3',
    });

    expect(res.conflictSlots.map(s => s.id)).toEqual(['other']);
  });

  // guards: BR-CAL-020, BR-WO-020
  it.each([
    [
      'перебудова: ланцюжок забрав наряд між читанням і транзакцією',
      { startAt: iso(FRI, '16:00'), endAt: iso(MON, '12:00'), chainSpan: true },
    ],
    ['примітка: ланцюжок забрав наряд між читанням і транзакцією', { notes: 'Нова' }],
  ])('%s → 400 «змінено паралельно», записи наряду не чіпаються (Bug #1064)', async (_l, dto) => {
    const rows = chain();
    const { prisma, svc } = service(rows);
    const run = prisma.$transaction.getMockImplementation()!;
    // Наряд, створений із цього запису (BR-WO-020), забрав ланцюжок у мить перед транзакцією.
    prisma.$transaction.mockImplementationOnce((cb: (tx: unknown) => unknown) => {
      for (const r of rows) r.workOrderId = 'wo-1';
      return run(cb);
    });
    const before = structuredClone(rows);

    const e = await rejection(svc.updateSlot(ORG, 'a2', dto));

    expect(e).toBeInstanceOf(BadRequestException);
    expect((e as Error).message).toBe(msg('err.calendar.slotConcurrentChange'));
    expect(rows).toEqual(before.map(r => ({ ...r, workOrderId: 'wo-1' })));
  });

  // guards: BR-CAL-020
  it('паралельна перебудова додала частину між читанням і транзакцією → 400 «змінено паралельно» (Bug #1064)', async () => {
    const rows = chain();
    const { prisma, svc } = service(rows);
    const run = prisma.$transaction.getMockImplementation()!;
    prisma.$transaction.mockImplementationOnce((cb: (tx: unknown) => unknown) => {
      rows.push(
        fakeSlot({
          id: 'a4',
          liftId: 'lift-1',
          parentSlotId: 'a',
          startAt: kyiv(MON, '08:00'),
          endAt: kyiv(MON, '10:00'),
        }),
      );
      return run(cb);
    });

    const e = await rejection(
      svc.updateSlot(ORG, 'a', {
        startAt: iso(FRI, '16:00'),
        endAt: iso(SAT, '12:00'),
        chainSpan: true,
      }),
    );

    // Без перевірки перебудова на два дні лишила б чужу частину пн — «третій день» ланцюжка.
    expect(e).toBeInstanceOf(BadRequestException);
    expect((e as Error).message).toBe(msg('err.calendar.slotConcurrentChange'));
  });
});

/** Одноденний ручний запис `a` на `lift-1`: пт 16:00–18:00. */
const oneDay = (over: Partial<FakeSlot> = {}) => [
  fakeSlot({
    id: 'a',
    liftId: 'lift-1',
    startAt: kyiv(FRI, '16:00'),
    endAt: kyiv(FRI, '18:00'),
    ...over,
  }),
];

describe('CalendarService.updateSlot — одноденний ручний запис ділиться й при зміні (BR-CAL-020, №96)', () => {
  // guards: BR-CAL-020, BR-CAL-007
  it('новий кінець наступного дня (ручка, без chainSpan) → якір і продовження за годинами філії', async () => {
    const rows = oneDay();
    const { svc } = service(rows);

    const res = await svc.updateSlot(ORG, 'a', {
      startAt: iso(FRI, '16:00'),
      endAt: iso(SAT, '12:00'),
    });

    expect(
      liveChain(rows).map(([id, parent, ...t]) => [id === 'a' ? 'a' : 'new', parent, ...t]),
    ).toEqual([
      ['a', null, ...span(FRI, '16:00', '20:00')],
      ['new', 'a', ...span(SAT, '08:00', '12:00')],
    ]);
    expect(res).toMatchObject({ id: 'a', chainDays: 2, chainEndAt: iso(SAT, '12:00') });
  });

  // guards: BR-CAL-020, BR-CAL-016, BR-CAL-017
  it('новий підйомник іншої філії — поділ за її годинами й днями (вихідні пропущено)', async () => {
    const rows = oneDay({ endAt: kyiv(FRI, '19:00') });
    const { svc } = service(rows);

    await svc.updateSlot(ORG, 'a', { liftId: 'lift-b' });

    expect(
      liveChain(rows).map(([id, parent, ...t]) => [id === 'a' ? 'a' : 'new', parent, ...t]),
    ).toEqual([
      ['a', null, ...span(FRI, '16:00', '18:00')],
      ['new', 'a', ...span(MON, '09:00', '10:00')],
    ]);
    expect(rows.filter(r => r.deletedAt === null).every(r => r.liftId === 'lift-b')).toBe(true);
  });

  // guards: BR-CAL-020, BR-CAL-007
  it('запис у вихідний філії — один запис із запитаним часом, продовжень немає', async () => {
    const rows = oneDay({
      liftId: 'lift-b',
      startAt: kyiv(SAT, '10:00'),
      endAt: kyiv(SAT, '11:00'),
    });
    const { prisma, svc } = service(rows);

    await svc.updateSlot(ORG, 'a', { startAt: iso(SAT, '10:00'), endAt: iso(SAT, '20:00') });

    expect(liveChain(rows)).toEqual([['a', null, ...span(SAT, '10:00', '20:00')]]);
    expect(prisma._create).not.toHaveBeenCalled();
  });

  // guards: BR-CAL-020, BR-CAL-005
  it('продовження на зайнятий день → 400 «зайнятий наступного дня», запис без змін', async () => {
    const rows = [
      ...oneDay(),
      fakeSlot({
        id: 'other',
        liftId: 'lift-1',
        startAt: kyiv(SAT, '09:00'),
        endAt: kyiv(SAT, '10:00'),
      }),
    ];
    const before = structuredClone(rows);
    const { svc } = service(rows);

    const e = await rejection(
      svc.updateSlot(ORG, 'a', { startAt: iso(FRI, '16:00'), endAt: iso(SAT, '12:00') }),
    );

    expect((e as Error).message).toBe(msg('err.calendar.liftBusyNextDay'));
    expect(rows).toEqual(before);
  });
});

describe('CalendarService.updateSlot — розпочатий ручний запис (BR-CAL-020, №97)', () => {
  // «Зараз» — субота 12:00: ланцюжок пт 16:00 – нд 10:00 уже почався.
  const startedNow = () => vi.setSystemTime(kyiv(SAT, '12:00'));
  afterEach(() => vi.setSystemTime(BEFORE_ALL));

  // guards: BR-CAL-020
  it.each([
    [
      'форма з будь-якого дня (chainSpan) зсуває початок',
      'a2',
      { startAt: iso(SAT, '16:00'), endAt: iso(MON, '10:00'), chainSpan: true },
    ],
    ['ручка початку першого дня', 'a', { startAt: iso(FRI, '18:00'), endAt: iso(FRI, '20:00') }],
    [
      'перетягування на інший підйомник зі зсувом',
      'a',
      { startAt: iso(SUN, '16:00'), endAt: iso(TUE, '10:00'), chainSpan: true, liftId: 'lift-2' },
    ],
  ])('%s → 400 chainStarted, ланцюжок без змін', async (_l, id, dto) => {
    startedNow();
    const rows = chain();
    const before = structuredClone(rows);
    const { svc } = service(rows);

    const e = await rejection(svc.updateSlot(ORG, id, dto));

    expect(e).toBeInstanceOf(BadRequestException);
    expect((e as Error).message).toBe(msg('err.calendar.chainStarted'));
    expect(rows).toEqual(before);
  });

  // guards: BR-CAL-020
  it('кінець останнього дня — змінюється (ручка й форма з тим самим початком)', async () => {
    startedNow();
    const rows = chain();
    const { svc } = service(rows);

    await svc.updateSlot(ORG, 'a3', { startAt: iso(SUN, '08:00'), endAt: iso(SUN, '14:00') });
    expect(liveChain(rows).at(-1)).toEqual(['a3', 'a', ...span(SUN, '08:00', '14:00')]);

    await svc.updateSlot(ORG, 'a2', {
      startAt: iso(FRI, '16:00'),
      endAt: iso(MON, '09:00'),
      chainSpan: true,
    });
    expect(liveChain(rows)).toHaveLength(4);
    expect(liveChain(rows)[0]).toEqual(['a', null, ...span(FRI, '16:00', '20:00')]);
  });

  // guards: BR-CAL-020
  it('одноденний запис, що почався: початок — 400, кінець — так', async () => {
    vi.setSystemTime(kyiv(FRI, '17:00'));
    const rows = oneDay();
    const { svc } = service(rows);

    const e = await rejection(
      svc.updateSlot(ORG, 'a', { startAt: iso(FRI, '17:00'), endAt: iso(FRI, '19:00') }),
    );
    expect((e as Error).message).toBe(msg('err.calendar.chainStarted'));

    await svc.updateSlot(ORG, 'a', { startAt: iso(FRI, '16:00'), endAt: iso(FRI, '19:00') });
    expect(liveChain(rows)).toEqual([['a', null, ...span(FRI, '16:00', '19:00')]]);
  });

  // guards: BR-CAL-020
  it('початок із секундами (запис через API) — форма шле ту саму хвилину без секунд: це не зсув', async () => {
    vi.setSystemTime(kyiv(FRI, '17:00'));
    const rows = oneDay({ startAt: new Date(kyiv(FRI, '16:00').getTime() + 30_000) });
    const { svc } = service(rows);

    await svc.updateSlot(ORG, 'a', { startAt: iso(FRI, '16:00'), endAt: iso(FRI, '19:00') });
    expect(liveChain(rows)).toEqual([['a', null, ...span(FRI, '16:00', '19:00')]]);

    const e = await rejection(
      svc.updateSlot(ORG, 'a', { startAt: iso(FRI, '16:01'), endAt: iso(FRI, '19:00') }),
    );
    expect((e as Error).message).toBe(msg('err.calendar.chainStarted'));
  });

  // guards: BR-CAL-020
  it('внутрішня межа ланцюжка із секундами — та сама хвилина без секунд не є зміною межі', async () => {
    const rows = chain();
    rows[0]!.endAt = new Date(kyiv(FRI, '20:00').getTime() + 45_000);
    const { svc } = service(rows);

    await svc.updateSlot(ORG, 'a', { startAt: iso(FRI, '15:00'), endAt: iso(FRI, '20:00') });

    expect(liveChain(rows)[0]).toEqual(['a', null, ...span(FRI, '15:00', '20:00')]);
  });

  // guards: BR-CAL-020
  it('запис, що ще не почався, — початок змінюється (межа «зараз» — початок першої частини)', async () => {
    vi.setSystemTime(kyiv(FRI, '15:59'));
    const rows = oneDay();
    const { svc } = service(rows);

    await svc.updateSlot(ORG, 'a', { startAt: iso(FRI, '17:00'), endAt: iso(FRI, '19:00') });

    expect(liveChain(rows)).toEqual([['a', null, ...span(FRI, '17:00', '19:00')]]);
  });
});

/**
 * №98 (рішення власника 2026-11-14): лише новий підйомник (межі ті самі, що збережені) філії з
 * іншими годинами — ланцюжок зберігає нормогодини: робочі години між збереженими межами за годинами
 * філії старого підйомника, від того ж початку за годинами нової (як форма й перетягування,
 * `shiftedChainEnd`). Ланцюжок `chain()` на `lift-1` (08–20 щодня): пт 16–20 + сб 12 год + нд 2 год
 * = 18 нормогодин. Межі пт 16:00 – нд 10:00 на `lift-b` (09–18 пн–пт) дали б лише 2 год у пт.
 */
describe('CalendarService.updateSlot — підйомник іншої філії зберігає нормогодини (BR-CAL-020, №98)', () => {
  const KEPT = [
    ['a', null, ...span(FRI, '16:00', '18:00')],
    ['a2', 'a', ...span(MON, '09:00', '18:00')],
    ['a3', 'a', ...span(TUE, '09:00', '16:00')],
  ];

  // guards: BR-CAL-020
  it.each([
    [
      'форма (chainSpan) із тими самими межами',
      'a2',
      { liftId: 'lift-b', startAt: iso(FRI, '16:00'), endAt: iso(SUN, '10:00'), chainSpan: true },
    ],
    ['лише підйомник (планшет)', 'a3', { liftId: 'lift-b' }],
    [
      'межі частини без змін (без chainSpan)',
      'a',
      { liftId: 'lift-b', startAt: iso(FRI, '16:00'), endAt: iso(FRI, '20:00') },
    ],
  ])('%s → 18 год за годинами нової філії: пт 16–18, пн, вт 09–16', async (_l, id, dto) => {
    const rows = chain();
    const { svc } = service(rows);

    const res = await svc.updateSlot(ORG, id, dto);

    expect(liveChain(rows)).toEqual(KEPT);
    expect(rows.filter(r => r.deletedAt === null).every(r => r.liftId === 'lift-b')).toBe(true);
    expect(res).toMatchObject({ chainDays: 3, chainEndAt: iso(TUE, '16:00') });
  });

  // guards: BR-CAL-020
  it('у філію з довшим днем — менше днів: пт 16–18 + пн 09–11 (4 год) → пт 16–20, продовження видалено', async () => {
    const rows = [
      fakeSlot({
        id: 'a',
        liftId: 'lift-b',
        startAt: kyiv(FRI, '16:00'),
        endAt: kyiv(FRI, '18:00'),
      }),
      fakeSlot({
        id: 'a2',
        liftId: 'lift-b',
        parentSlotId: 'a',
        startAt: kyiv(MON, '09:00'),
        endAt: kyiv(MON, '11:00'),
      }),
    ];
    const { svc } = service(rows);

    await svc.updateSlot(ORG, 'a2', { liftId: 'lift-1' });

    expect(liveChain(rows)).toEqual([['a', null, ...span(FRI, '16:00', '20:00')]]);
    expect(rows.find(r => r.id === 'a2')!.deletedAt).not.toBeNull();
  });

  // guards: BR-CAL-020
  it('підйомник тієї самої філії — межі й частини без змін', async () => {
    const rows = chain();
    const before = liveChain(rows);
    const { svc } = service(rows);

    await svc.updateSlot(ORG, 'a', { liftId: 'lift-2' });

    expect(liveChain(rows)).toEqual(before);
    expect(rows.filter(r => r.deletedAt === null).every(r => r.liftId === 'lift-2')).toBe(true);
  });

  // guards: BR-CAL-020
  it('розпочатий ланцюжок (№97): лише підйомник — початок той самий, кінець за нормогодинами', async () => {
    vi.setSystemTime(kyiv(SAT, '12:00'));
    try {
      const rows = chain();
      const { svc } = service(rows);

      await svc.updateSlot(ORG, 'a2', { liftId: 'lift-b' });

      expect(liveChain(rows)).toEqual(KEPT);
    } finally {
      vi.setSystemTime(BEFORE_ALL);
    }
  });

  // guards: BR-CAL-020
  it('розпочатий ланцюжок, кінець за нормогодинами вже минув — межі ті самі, запис і далі покриває «зараз» (Bug #1066)', async () => {
    // пт 16–18 + пн 09–11 на `lift-b` (4 год), «зараз» — пн 10:00 (авто на підйомнику). У філії
    // 08–20 щодня ті самі 4 год закінчились би пт 20:00 — увесь запис пішов би в минуле, а
    // понеділок (робота, що триває) лишився б порожнім на обох підйомниках.
    vi.setSystemTime(kyiv(MON, '10:00'));
    try {
      const rows = [
        fakeSlot({
          id: 'a',
          liftId: 'lift-b',
          startAt: kyiv(FRI, '16:00'),
          endAt: kyiv(FRI, '18:00'),
        }),
        fakeSlot({
          id: 'a2',
          liftId: 'lift-b',
          parentSlotId: 'a',
          startAt: kyiv(MON, '09:00'),
          endAt: kyiv(MON, '11:00'),
        }),
      ];
      const { svc } = service(rows);

      const res = await svc.updateSlot(ORG, 'a2', { liftId: 'lift-1' });

      expect(res).toMatchObject({ chainStartAt: iso(FRI, '16:00'), chainEndAt: iso(MON, '11:00') });
      expect(liveChain(rows).at(-1)?.slice(2)).toEqual(span(MON, '08:00', '11:00'));
    } finally {
      vi.setSystemTime(BEFORE_ALL);
    }
  });
});
