/**
 * Запис наряду в календарі: видалення і статус наряду (рішення власника 2026-10-18, 2026-10-19).
 * Перев'язка, відв'язка й новий запис для наряду — `work-orders.calendar-slot-relink.spec.ts`.
 *
 * - BR-WO-026: видалення запису наряду (`DELETE /calendar/slots/:id`) позначає видаленим увесь
 *   ланцюжок записів наряду і стирає планові дати наряду (нормогодини, виведені з дат, — теж);
 *   журнал змін наряду фіксує стерті дати. Запис скасованого наряду видаляється, дати
 *   закритого наряду не змінюються (рішення власника 2026-10-19).
 * - BR-WO-027: час і підйомник запису наряду змінюються лише в статусах, де картка змінює дати
 *   (`WO_EDITABLE_STATUSES`); інакше 400 з причиною. Примітка й механік — як раніше. Видалення
 *   запису наряду — лише в тих самих статусах (рішення власника 2026-10-19).
 *
 * Справжні WorkOrdersService + CalendarService над таблицями в пам'яті
 * (`work-orders.planning.spec-fixture.ts`; `$transaction` відкочує таблиці при винятку).
 * «Зараз» — 20.05.2026 09:00 Києва; філія 08:00–18:00.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import {
  CLIENT,
  LIFT_1,
  LIFT_2,
  MECH_1,
  NOW,
  ORG,
  OTHER_ORG,
  WO_ID,
  kyiv,
  slotRow,
} from './work-orders.planning.spec-fixture';
import {
  D,
  D2,
  USER,
  t,
  iso,
  planned,
  twoDays,
  woOf,
  slotOf,
  rejected,
  msg,
} from './work-orders.calendar-slot-records.spec-fixture';

describe('Видалення запису наряду стирає дати наряду (BR-WO-026)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // guards: BR-WO-026
  it('якір дводенного запису → увесь ланцюжок видалено, дати й виведені нормогодини стерто, журнал наряду', async () => {
    const h = twoDays();

    await h.service.removeCalendarSlot(ORG, 'anchor', USER);

    // Наряд заблоковано (до записів календаря), його дати читаються під блокуванням.
    expect(h.prisma.$queryRaw).toHaveBeenCalledWith(expect.anything(), ORG, [WO_ID]);
    expect(h.liveSlots()).toEqual([]);
    expect(woOf(h)).toMatchObject({ plannedAt: null, dueDate: null, plannedHours: null });
    expect(h.audit.record).toHaveBeenCalledWith(
      ORG,
      'WorkOrder',
      WO_ID,
      'UPDATE',
      USER,
      { plannedAt: kyiv(D, '16:00'), dueDate: kyiv(D2, '10:00'), plannedHours: 4 },
      { plannedAt: null, dueDate: null, plannedHours: null },
    );
  });

  // guards: BR-WO-026
  it('продовження дводенного запису → так само весь ланцюжок і дати наряду', async () => {
    const h = twoDays();

    await h.service.removeCalendarSlot(ORG, 'cont', USER);

    expect(h.liveSlots()).toEqual([]);
    expect(woOf(h)).toMatchObject({ plannedAt: null, dueDate: null });
  });

  // guards: BR-WO-026
  it('другий запис того ж наряду теж видалено — наряд лишається без запису', async () => {
    const h = planned({
      extra: [slotRow('second', { startAt: kyiv(D2, '13:00'), endAt: kyiv(D2, '14:00') })],
    });

    await h.service.removeCalendarSlot(ORG, 'anchor', USER);

    expect(h.liveSlots()).toEqual([]);
  });

  // guards: BR-WO-026
  it('нормогодини, не виведені з дат (5 при 2 год між датами), лишаються', async () => {
    const h = planned({ wo: { plannedHours: 5 } });

    await h.service.removeCalendarSlot(ORG, 'anchor', USER);

    expect(woOf(h)).toMatchObject({ plannedAt: null, dueDate: null, plannedHours: 5 });
    expect(h.audit.record).toHaveBeenCalledWith(
      ORG,
      'WorkOrder',
      WO_ID,
      'UPDATE',
      USER,
      { plannedAt: kyiv(D, '10:00'), dueDate: kyiv(D, '12:00') },
      { plannedAt: null, dueDate: null },
    );
  });

  // guards: BR-WO-026
  it('запис без наряду → видалено лише його, наряд не чіпається', async () => {
    const h = planned({
      extra: [slotRow('plain', { workOrderId: null, counterpartyId: CLIENT, liftId: LIFT_2 })],
    });
    const before = structuredClone(woOf(h));

    await h.service.removeCalendarSlot(ORG, 'plain', USER);

    expect(slotOf(h, 'plain').deletedAt).toBeInstanceOf(Date);
    expect(h.liveSlots().map(s => s.id)).toEqual(['anchor']);
    expect(woOf(h)).toEqual(before);
    expect(h.audit.record).not.toHaveBeenCalled();
  });

  // Рішення власника 2026-10-30 / 2026-11-06 (TECH-DEBT (б) №60): частина багатоденного запису
  // без наряду — будь-якого дня — видаляє весь ланцюжок; сусідній ручний запис не зачіпається.
  // guards: BR-CAL-019
  it.each(['plain-1', 'plain-2', 'plain-3'])(
    'ручний запис на три дні: видалення частини %s → видалено всі три, інші записи цілі',
    async id => {
      const manual = { workOrderId: null, counterpartyId: CLIENT, liftId: LIFT_2 };
      const h = planned({
        extra: [
          slotRow('plain-1', { ...manual, startAt: kyiv(D, '16:00'), endAt: kyiv(D, '18:00') }),
          slotRow('plain-2', {
            ...manual,
            parentSlotId: 'plain-1',
            startAt: kyiv(D2, '08:00'),
            endAt: kyiv(D2, '18:00'),
          }),
          slotRow('plain-3', {
            ...manual,
            parentSlotId: 'plain-1',
            startAt: kyiv('2026-05-24', '08:00'),
            endAt: kyiv('2026-05-24', '10:00'),
          }),
          slotRow('neighbour', { ...manual, startAt: kyiv(D, '13:00'), endAt: kyiv(D, '14:00') }),
        ],
      });

      await h.service.removeCalendarSlot(ORG, id, USER);

      expect(['plain-1', 'plain-2', 'plain-3'].map(x => slotOf(h, x).deletedAt)).toEqual([
        expect.any(Date),
        expect.any(Date),
        expect.any(Date),
      ]);
      expect(slotOf(h, 'neighbour').deletedAt).toBeNull();
      expect(slotOf(h, 'anchor').deletedAt).toBeNull();
      expect(h.audit.record).not.toHaveBeenCalled();
      // Повторне видалення того самого ланцюжка — 404, а не друга позначка.
      await expect(h.service.removeCalendarSlot(ORG, 'plain-2', USER)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    },
  );

  // guards: BR-WO-026
  it('наряд без дат (запис привʼязано формою) → запис видалено, журнал не пишеться', async () => {
    const h = planned({ wo: { plannedAt: null, dueDate: null, plannedHours: 3 } });

    await h.service.removeCalendarSlot(ORG, 'anchor', USER);

    expect(h.liveSlots()).toEqual([]);
    expect(woOf(h).plannedHours).toBe(3);
    expect(h.audit.record).not.toHaveBeenCalled();
  });

  // guards: BR-WO-026
  it('запис чужої організації → 404, нічого не змінено', async () => {
    const h = planned({ extra: [slotRow('foreign', { orgId: OTHER_ORG, liftId: LIFT_2 })] });

    await rejected(h, h.service.removeCalendarSlot(ORG, 'foreign', USER), NotFoundException);
  });

  // Рішення власника 2026-10-19: видалення — лише там, де картка змінює дати (WO_EDITABLE_STATUSES).
  // guards: BR-WO-026
  it.each(['IN_PROGRESS', 'ON_HOLD', 'COMPLETED', 'INVOICED', 'PAID'])(
    'наряд %s → 400 з причиною, ланцюжок і дати наряду цілі, журнал не пишеться',
    async status => {
      const h = twoDays({ status });

      const err = await rejected(h, h.service.removeCalendarSlot(ORG, 'cont', USER));

      expect(err.message).toBe(msg('err.calendar.workOrderSlotDeleteLocked'));
      expect(h.liveSlots().map(s => s.id)).toEqual(['anchor', 'cont']);
      expect(h.audit.record).not.toHaveBeenCalled();
    },
  );

  // guards: BR-WO-026
  it.each(['ESTIMATE', 'APPROVED'])(
    'контроль: наряд %s → запис видалено, дати стерто',
    async status => {
      const h = planned({ wo: { status } });

      await h.service.removeCalendarSlot(ORG, 'anchor', USER);

      expect(h.liveSlots()).toEqual([]);
      expect(woOf(h)).toMatchObject({ plannedAt: null, dueDate: null });
    },
  );

  // Рішення власника 2026-10-19: запис скасованого наряду (залишок старих даних) видаляється,
  // дати закритого документа не змінюються.
  // guards: BR-WO-026
  it('скасований наряд → увесь ланцюжок видалено, дати й нормогодини наряду ті самі, журнал не пишеться', async () => {
    const h = twoDays({ status: 'CANCELLED' });

    await h.service.removeCalendarSlot(ORG, 'cont', USER);

    expect(h.liveSlots()).toEqual([]);
    expect(slotOf(h, 'anchor').deletedAt).toBeInstanceOf(Date);
    expect(t(woOf(h).plannedAt)).toBe(t(kyiv(D, '16:00')));
    expect(t(woOf(h).dueDate)).toBe(t(kyiv(D2, '10:00')));
    expect(woOf(h)).toMatchObject({ status: 'CANCELLED', plannedHours: 4 });
    expect(h.audit.record).not.toHaveBeenCalled();
    // Статус перечитано під блокуванням наряду.
    expect(h.prisma.$queryRaw).toHaveBeenCalledWith(expect.anything(), ORG, [WO_ID]);
  });

  // guards: BR-WO-026
  it('наряд скасовано між перевіркою і транзакцією видалення → записи видалено, дати наряду ті самі', async () => {
    const h = planned();
    h.prisma.$queryRaw.mockImplementationOnce(async () => {
      woOf(h).status = 'CANCELLED';
      return [];
    });

    await h.service.removeCalendarSlot(ORG, 'anchor', USER);

    expect(h.liveSlots()).toEqual([]);
    expect(t(woOf(h).plannedAt)).toBe(t(kyiv(D, '10:00')));
    expect(t(woOf(h).dueDate)).toBe(t(kyiv(D, '12:00')));
    expect(h.audit.record).not.toHaveBeenCalled();
  });

  // guards: BR-WO-026
  it('наряд став «В роботі» між перевіркою і транзакцією видалення → 400 під блокуванням, нічого не змінено', async () => {
    const h = planned();
    // Перехід наряду в мить блокування — після перевірки статусу до транзакції.
    h.prisma.$queryRaw.mockImplementationOnce(async () => {
      woOf(h).status = 'IN_PROGRESS';
      return [];
    });
    const before = structuredClone(h.calendarSlot.rows);

    const err = await h.service.removeCalendarSlot(ORG, 'anchor', USER).then(
      () => null,
      (e: unknown) => e as Error,
    );

    expect(err).toBeInstanceOf(BadRequestException);
    expect(err!.message).toBe(msg('err.calendar.workOrderSlotDeleteLocked'));
    expect(h.calendarSlot.rows).toEqual(before);
    expect(t(woOf(h).plannedAt)).toBe(t(kyiv(D, '10:00')));
    expect(h.prisma.$queryRaw).toHaveBeenCalledWith(expect.anything(), ORG, [WO_ID]);
  });
});

describe('Час і підйомник запису наряду — лише в редагованих статусах (BR-WO-027)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // CANCELLED: запис скасованого наряду видаляється (виняток BR-WO-026), але час і підйомник
  // лишаються заблокованими — виняток не має поширитися на зміну меж.
  // guards: BR-WO-027
  it.each(['IN_PROGRESS', 'ON_HOLD', 'COMPLETED', 'CANCELLED'])(
    'наряд «%s»: зміна меж запису → 400 з причиною, без змін',
    async status => {
      const h = planned({ wo: { status } });

      const err = await rejected(
        h,
        h.service.updateCalendarSlot(ORG, 'anchor', { endAt: iso(D, '13:00') }),
      );
      expect(err.message).toBe(msg('err.calendar.workOrderSlotLocked'));
    },
  );

  // guards: BR-WO-027
  it('наряд «В роботі»: інший підйомник у формі → 400, без змін', async () => {
    const h = planned({ wo: { status: 'IN_PROGRESS' } });

    const err = await rejected(
      h,
      h.service.updateCalendarSlot(ORG, 'anchor', {
        liftId: LIFT_2,
        startAt: iso(D, '10:00'),
        endAt: iso(D, '12:00'),
        workOrderId: WO_ID,
      }),
    );
    expect(err.message).toBe(msg('err.calendar.workOrderSlotLocked'));
  });

  // guards: BR-WO-027
  it('наряд «В роботі»: перетягування (reschedule) → 400, без змін', async () => {
    const h = planned({ wo: { status: 'IN_PROGRESS' } });

    const err = await rejected(
      h,
      h.service.reschedule(ORG, WO_ID, { slotId: 'anchor', startAt: iso(D, '13:00') }),
    );
    expect(err.message).toBe(msg('err.calendar.workOrderSlotLocked'));
  });

  // guards: BR-WO-027
  it('наряд «В роботі»: примітка й механік (час і підйомник ті самі) → записано, наряд не чіпається', async () => {
    const h = planned({ wo: { status: 'IN_PROGRESS' } });
    const before = structuredClone(woOf(h));

    await h.service.updateCalendarSlot(ORG, 'anchor', {
      liftId: LIFT_1,
      employeeId: MECH_1,
      startAt: iso(D, '10:00'),
      endAt: iso(D, '12:00'),
      notes: 'Клієнт чекає',
      workOrderId: WO_ID,
    });

    expect(woOf(h)).toEqual(before);
    expect(slotOf(h, 'anchor')).toMatchObject({ employeeId: MECH_1, notes: 'Клієнт чекає' });
  });

  // Рішення власника 2026-12-04: межі — до хвилини ДО порівняння, тож секунди планшета (10:00:30)
  // не «змінюють» час запису 10:00 і примітка «В роботі» зберігається без 400.
  // guards: BR-CAL-021, BR-WO-027
  it('наряд «В роботі»: примітка з межами 10:00:30–12:00:45 (секунди) → записано, без 400', async () => {
    const h = planned({ wo: { status: 'IN_PROGRESS' } });
    const before = structuredClone(woOf(h));
    const withSeconds = (hm: string, s: number) =>
      new Date(kyiv(D, hm).getTime() + s * 1000).toISOString();

    await h.service.updateCalendarSlot(ORG, 'anchor', {
      liftId: LIFT_1,
      startAt: withSeconds('10:00', 30),
      endAt: withSeconds('12:00', 45),
      notes: 'Клієнт чекає',
      workOrderId: WO_ID,
    });

    expect(woOf(h)).toEqual(before);
    expect(slotOf(h, 'anchor')).toMatchObject({ notes: 'Клієнт чекає' });
  });

  // Сценарій review 2026-12-04: запис наряду змінено через API з секундами, далі наряд «В роботі»,
  // форма шле ті самі межі без секунд і нову примітку — раніше 400 workOrderSlotLocked.
  // guards: BR-CAL-021, BR-WO-041
  it('межі з секундами зберігаються як :00 (запис і наряд), примітка «В роботі» потім — без 400', async () => {
    const h = planned();
    await h.service.updateCalendarSlot(ORG, 'anchor', {
      endAt: new Date(kyiv(D, '13:00').getTime() + 30_000).toISOString(),
    });
    expect(slotOf(h, 'anchor')?.endAt).toEqual(kyiv(D, '13:00'));
    expect(woOf(h)).toMatchObject({ dueDate: kyiv(D, '13:00') });

    woOf(h).status = 'IN_PROGRESS';
    await h.service.updateCalendarSlot(ORG, 'anchor', {
      liftId: LIFT_1,
      startAt: iso(D, '10:00'),
      endAt: iso(D, '13:00'),
      notes: 'Після API',
      workOrderId: WO_ID,
    });
    expect(slotOf(h, 'anchor')).toMatchObject({ notes: 'Після API' });
  });

  /** Форма дводенного запису (`twoDays`): час і підйомник якоря ті самі, примітка й механік нові. */
  const chainNoteForm = {
    liftId: LIFT_1,
    employeeId: MECH_1,
    startAt: iso(D, '16:00'),
    endAt: iso(D, '18:00'),
    notes: 'Клієнт чекає',
    workOrderId: WO_ID,
  };

  // guards: BR-WO-027
  it.each(['COMPLETED', 'PAID', 'IN_PROGRESS'])(
    'наряд «%s»: примітка й механік дводенного запису → увесь ланцюжок без перебудови, наряд не чіпається',
    async status => {
      const h = twoDays({ status });
      const before = structuredClone(woOf(h));

      await h.service.updateCalendarSlot(ORG, 'anchor', chainNoteForm, USER);

      expect(woOf(h)).toEqual(before);
      // Ті самі записи (продовження не перебудовано) на тих самих місцях.
      expect(h.liveSlots()).toEqual([
        expect.objectContaining({
          id: 'anchor',
          employeeId: MECH_1,
          notes: 'Клієнт чекає',
          startAt: kyiv(D, '16:00'),
        }),
        expect.objectContaining({
          id: 'cont',
          employeeId: MECH_1,
          notes: 'Клієнт чекає',
          startAt: kyiv(D2, '08:00'),
        }),
      ]);
    },
  );

  // guards: BR-WO-027
  it('наряд «В роботі» без дат: примітка дводенного запису не дає наряду дат', async () => {
    const h = twoDays({
      status: 'IN_PROGRESS',
      plannedAt: null,
      dueDate: null,
      plannedHours: null,
    });

    await h.service.updateCalendarSlot(ORG, 'cont', { notes: 'Клієнт чекає' }, USER);

    expect(woOf(h)).toMatchObject({ plannedAt: null, dueDate: null, plannedHours: null });
    expect(slotOf(h, 'anchor').notes).toBe('Клієнт чекає');
  });

  // guards: BR-WO-027, BR-CAL-005
  it('наряд «Виконано»: механік зайнятий на другому дні ланцюжка → 400, нічого не змінено', async () => {
    const h = twoDays({ status: 'COMPLETED' });
    h.calendarSlot.rows.push(
      slotRow('busy', {
        workOrderId: null,
        liftId: LIFT_2,
        employeeId: MECH_1,
        startAt: kyiv(D2, '09:00'),
        endAt: kyiv(D2, '11:00'),
      }),
    );

    const err = await rejected(h, h.service.updateCalendarSlot(ORG, 'anchor', chainNoteForm, USER));
    expect(err.message).toBe(msg('err.calendar.employeeBusyNextDay'));
  });

  // guards: BR-WO-027
  it.each(['DRAFT', 'ESTIMATE', 'APPROVED'])(
    'наряд «%s»: зміна меж запису → дати наряду змінено',
    async status => {
      const h = planned({ wo: { status } });

      await h.service.updateCalendarSlot(ORG, 'anchor', { endAt: iso(D, '13:00') });

      expect(t(woOf(h).dueDate)).toBe(t(kyiv(D, '13:00')));
    },
  );
});
