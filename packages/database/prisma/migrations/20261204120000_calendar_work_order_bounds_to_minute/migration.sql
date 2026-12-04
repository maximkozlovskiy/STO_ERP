-- Межі запису календаря й планові дати наряду — з точністю до хвилини (BR-CAL-021, BR-WO-041;
-- рішення власника 2026-12-04). Сервер відтепер обрізає секунди при кожному записі; ця міграція
-- обрізає наявні значення, щоб порівняння «межі змінено» (changesTime / sameInstant) не бачило
-- різниці між збереженим 10:00:30 і формою з 10:00 (до 2026-12-04 — 400 на збереженні примітки).
--
-- Лише рядки, де значення справді змінюється, і лише де обрізаний початок лишається раніше за
-- обрізаний кінець (10:00:10–10:00:50 не стає порожнім проміжком). syncVersion + 1 — планшет
-- отримує нові межі delta-синхронізацією.
--
-- EXCLUDE calendar_slots_no_overlap / calendar_slots_mechanic_no_overlap не порушується: обрізання
-- до хвилини монотонне (a <= b => trunc(a) <= trunc(b)), а проміжки напіввідкриті. DO-блок усе одно
-- ловить порушення: невідома аномалія в базі клієнта пише WARNING, а не зупиняє інсталятор.

DO $$
BEGIN
  UPDATE "calendar_slots"
  SET "startAt" = date_trunc('minute', "startAt"),
      "endAt" = date_trunc('minute', "endAt"),
      "syncVersion" = "syncVersion" + 1,
      "updatedAt" = now()
  WHERE ("startAt" <> date_trunc('minute', "startAt") OR "endAt" <> date_trunc('minute', "endAt"))
    AND date_trunc('minute', "startAt") < date_trunc('minute', "endAt");
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'calendar_slots: межі до хвилини не застосовано: %', SQLERRM;
END $$;

DO $$
BEGIN
  UPDATE "work_orders"
  SET "plannedAt" = date_trunc('minute', "plannedAt"),
      "dueDate" = date_trunc('minute', "dueDate"),
      "syncVersion" = "syncVersion" + 1,
      "updatedAt" = now()
  WHERE ("plannedAt" <> date_trunc('minute', "plannedAt") OR "dueDate" <> date_trunc('minute', "dueDate"))
    AND ("plannedAt" IS NULL OR "dueDate" IS NULL
         OR date_trunc('minute', "plannedAt") < date_trunc('minute', "dueDate"));
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'work_orders: планові дати до хвилини не застосовано: %', SQLERRM;
END $$;
