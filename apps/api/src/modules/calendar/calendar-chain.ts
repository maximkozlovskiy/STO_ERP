import { BadRequestException } from '@nestjs/common';
import { err } from '../../common/utils/err';
import { minuteIso } from '../../common/utils/kyiv-date';
import type { TimeSegment } from '../../common/utils/work-hours';

/**
 * Межі ланцюжка запису календаря (якір і продовження) — спільні для запису наряду (BR-WO-024,
 * `WorkOrdersService`) і ручного запису (BR-CAL-020, `CalendarService.updateSlot`), без звернень
 * до БД.
 */

/**
 * Межі запису — з точністю до хвилини: форма й онлайн-запис секунд не пишуть, а запис, створений
 * через API з секундами (10:00:30), форма повертає як 10:00 — це не зсув межі.
 */
const sameMinute = (a: Date, b: Date): boolean =>
  Math.floor(a.getTime() / 60_000) === Math.floor(b.getTime() / 60_000);

/**
 * Зміна з межами, обрізаними до хвилини (BR-CAL-021) — на вході, ДО порівнянь зі збереженими
 * (`changesTime`, `chainBounds`): збережені межі теж до хвилини, тож планшет із 10:00:30 межу
 * 10:00 не «змінює».
 */
export function withMinuteBounds<
  T extends { startAt?: string | undefined; endAt?: string | undefined },
>(change: T): T {
  return {
    ...change,
    ...(change.startAt !== undefined && { startAt: minuteIso(change.startAt) }),
    ...(change.endAt !== undefined && { endAt: minuteIso(change.endAt) }),
  };
}

/**
 * Межі ланцюжка (якір і продовження), коли запис `editedId` отримав проміжок `edited`:
 * найраніший початок і найпізніше завершення. Тому зміна меж крайнього запису змінює тривалість
 * ланцюжка (для наряду — його планові дати). Внутрішню межу багатоденного ланцюжка (кінець не
 * останнього дня, початок продовження) ставлять робочі години (BR-WO-020, BR-CAL-007) — її зміна
 * 400 `err.calendar.chainInnerEdge` (BR-WO-024, BR-CAL-020; TECH-DEBT (б) №66, №92).
 */
export function chainBounds(
  chain: readonly ({ id: string } & TimeSegment)[],
  editedId: string,
  edited: TimeSegment,
): { start: Date; end: Date } {
  const stored = chain.find(s => s.id === editedId);
  if (stored && chain.length > 1) {
    const outer = bounds(chain);
    const startMoved = !sameMinute(edited.startAt, stored.startAt);
    const endMoved = !sameMinute(edited.endAt, stored.endAt);
    if (
      (startMoved && !sameMinute(stored.startAt, outer.start)) ||
      (endMoved && !sameMinute(stored.endAt, outer.end))
    )
      throw new BadRequestException(err('err.calendar.chainInnerEdge'));
  }
  return bounds([...chain.filter(s => s.id !== editedId), edited]);
}

/**
 * Розпочатий запис (BR-CAL-020, BR-WO-024; рішення власника 2026-11-14, TECH-DEBT (б) №97): початок
 * ланцюжка (`storedStart` — початок першої частини), що вже минув, не змінюється — ні перенесенням,
 * ні ручкою, ні формою; 400 `err.calendar.chainStarted`. Кінець останнього дня змінюється.
 * `now` — мить перевірки (спеки підміняють час `vi.useFakeTimers`).
 */
export function assertChainStartKept(storedStart: Date, nextStart: Date, now = new Date()): void {
  if (!sameMinute(nextStart, storedStart) && storedStart.getTime() < now.getTime())
    throw new BadRequestException(err('err.calendar.chainStarted'));
}

/** Час чи підйомник запису у зміні: межі запису й підйомник. */
export interface SlotTimeChange {
  startAt?: string | Date | undefined;
  endAt?: string | Date | undefined;
  liftId?: string | null | undefined;
}

const instant = (v: string | Date): number => new Date(v).getTime();

/**
 * Зміна змінює час чи підйомник запису. Порівнюється зі збереженим, а не «поле є в запиті»: форма
 * шле час і підйомник щоразу, і зміна лише примітки чи механіка лишається на записі.
 */
export function changesTimeOrLift(
  slot: { startAt: Date; endAt: Date; liftId: string | null },
  change: SlotTimeChange,
): boolean {
  return (
    changesTime(slot, change) ||
    (change.liftId !== undefined && (change.liftId ?? null) !== slot.liftId)
  );
}

/** Зміна змінює межі запису (порівняно зі збереженими): підйомник не враховується. */
export function changesTime(
  slot: { startAt: Date; endAt: Date },
  change: Pick<SlotTimeChange, 'startAt' | 'endAt'>,
): boolean {
  return (
    (change.startAt != null && instant(change.startAt) !== slot.startAt.getTime()) ||
    (change.endAt != null && instant(change.endAt) !== slot.endAt.getTime())
  );
}

/** Найраніший початок і найпізніше завершення записів (межі ланцюжка). */
export function bounds(parts: readonly TimeSegment[]): { start: Date; end: Date } {
  return {
    start: new Date(Math.min(...parts.map(s => s.startAt.getTime()))),
    end: new Date(Math.max(...parts.map(s => s.endAt.getTime()))),
  };
}
