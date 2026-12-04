# sto-review — журнал: perf-queue

> Архів реальних випадків (дата — назва — §N + Сигнал / Grep / Фікс / Severity).
> Не читати цілком — шукати за ключовим словом. Чекліст секції: `../sections/perf-queue.md`.

### 2026-05-29 — Promise.all(days.map(apiFetch)) fan-out без cap і abort — §7.2

**Сигнал:** `Promise.all(days.map(d => apiFetch(...)))` — масив з діапазону; немає cap, немає AbortController при зміні параметра.
**Фікс:** (1) `ref.current?.abort(); ref.current = ac = new AbortController();` → `{ signal }` у кожен fetch → `if (ac.signal.aborted) return`; (2) cap довжини.
**Severity:** IMPORTANT — stale-data race + перевантаження.

### 2026-06-03 — `new Date().toISOString().slice(0,10)` для local date в Kyiv — UTC vs local — §7.2/§8.3

**Сигнал:** `new Date().toISOString().slice(0, 10)` у render/useState як default дата → UTC, а не Kyiv.
**Grep:** `grep -rn "toISOString().slice(0, 10)" apps/web/src/app --include="*.tsx"`.
**Фікс:** `const KYIV_YMD = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Kyiv' }); const kyivToday = () => KYIV_YMD.format(new Date());`.
**Severity:** IMPORTANT — між midnight і 2-3 AM фільтр "сьогодні" показує вчора.

### 2026-10-02 — растеризація недовіреного PDF без стелі площі полотна → decompression-bomb/OOM — §7.1/§2

**Сигнал:** `createCanvas(viewport.width, viewport.height)` де viewport = `page.getViewport({scale})`, а scale = DPI/72 — розмір похідний від MediaBox PDF (user-controlled). PDF може оголосити крихітний потік вмісту + гігантський MediaBox (до 14400×14400 pt) → полотно ~40000² px ≈ 25 ГБ RGBA, alloc СИНХРОННИЙ у createCanvas ДО таймауту → OOM (mem_limit: 1g). Ліміт завантаження (25 МБ) безсилий — малий файл, величезний MediaBox. Таймаути теж — alloc синхронний, не дає event loop шансу.
**Grep:** `grep -rn "createCanvas\|getViewport\|new Image\|sharp(" apps/api/src --include="*.ts" | grep -v spec` → кожна растеризація/decode user-файлу без clamp площі.
**Фікс:** базовий viewport (scale=1) → `clampScaleToArea(baseW, baseH, scale) = area<=MAX ? scale : scale*√(MAX/area)` (площа ∝ scale²) під `MAX_CANVAS_PIXELS` (~40 млн px ≈ 160 МБ RGBA; A4@200=3.9 млн — норма не зачеплена). Регрес-тест: 10000×10000 pt @ 400 DPI → площа ≤ стелі.
**Severity:** CRITICAL — OOM/DoS від одного завантаженого файлу. Sample: pdf-rasterizer.rasterizePdfPages (ce52e337).

### 2026-10-16 — Серверний дефолт налаштування вирівняно, клієнтський запасний лишився старим — §11

**Сигнал:** `work-hours.ts` зробив `DEFAULT_WORK_HOURS` (09–18) єдиним джерелом для календаря,
`GET /settings/work-hours` і BR-WO-019, а `useCalendarState` тримав `useState(8)`: до відповіді
`/settings/work-hours` чи при її збої сітка й попередження «розіб'ється на 2 дні» у формі запису
рахували від 08:00, а сервер ділив запис о 09:00. Паралельно `calendar.md` і `BUSINESS-RULES.md`
описували крок `syncWorkOrderSlots` через прибрану константу `WORK_DAY_END_H (20:00)` (і ще й
неправдиво — продовження той ендпоінт не відтворює).
**Grep:** `grep -rn "work-hours" apps/web/src --include="*.ts*" | grep -v test` → початковий
`useState` і гілка збою кожного викликача; `grep -rn "WORK_DAY_END_H\|WORK_DAY_START_H" docs/`.
**Фікс:** `useState(9)` з коментарем про серверний дефолт; рядки дос'є переписано за кодом
(`0b811355`). **Severity:** SUGGESTION (видно лише при збої запиту годин, але дає розбіжність
попередження форми з тим, що збереже сервер).

### 2026-10-29 — Сума іновалютного документа в повідомленні як «грн», поріг правила — у валюті документа — §11

**Сигнал:** `AutomationContextService` форматував `{{totalAmount}}` наряду, рахунку, оплати,
замовлення й оплати постачальнику як `formatMoneyUah(amount)`, хоча в усіх цих моделях є `currencyId`
(сума — у валюті документа). Та сама сума йшла в умову правила «сума ≥ X», де X — у базовій валюті.
Старий зашитий `PAYMENT_RECEIVED` мав ту саму ваду («₴» у шаблоні seed).
**Grep:** `grep -rn "грн" apps/api/src/modules --include="*.ts" | grep -v spec`;
для кожного джерела — `grep -n "currencyId" packages/database/prisma/schema/*.prisma`.
**Фікс:** контекст читає `currency.code` і базову суму; текст — у валюті документа («100,00 USD»),
умова — за базовою сумою для іновалютного документа і за сумою документа для базового (базова
сума рахунку може лишатись зі старого курсу) (`cb6f44ccb`). **Severity:** IMPORTANT (гроші в
повідомленні клієнту).

### 2026-12-03 — useQueries з вбудованим combine, що повертає Map, — нова мапа щорендер — §7.2

**Сигнал:** `useBranchesWorkHours` (години філій підйомників у «Дні») віддавав `combine: results => new Map(...)`
inline; `loadByLift` у `CalendarDayLane` мав мапу в залежностях `useMemo` і перераховувався щорендер.
TanStack v5 перезапускає `combine`, коли змінилось його посилання (inline — щорендер), а результат
пропускає через `replaceEqualDeep`, який стабілізує лише масиви й прості об'єкти — `Map` щоразу нова.
**Grep:** `grep -rn "combine:" apps/web/src/ --include="*.ts" --include="*.tsx" | grep -v __tests__`
**Фікс:** `combine` через `useCallback` із залежністю від списку ключів (`5ce80e01f`); тест —
`rerender()` → `expect(result.current).toBe(first)` зі стабільним `QueryClient` (wrapper, що
створює клієнт у тілі, при `rerender` дає новий кеш). **Severity:** SUGGESTION (зайві перерахунки).

### 2026-12-04 — Корельований підзапит, що від рядка не залежить — §7

**Сигнал:** `payroll.service.ts` `notAccruedElsewhere` (BR-PAYR-018): «відомість без розшифровки» перевірялась
`EXISTS (SELECT … FROM payroll_lines ll WHERE ll."periodId" = lp.id AND NOT EXISTS (… lw."payrollLineId" = ll.id))`
усередині `NOT EXISTS` на кожен рядок робіт × кожну перетинну відомість; `lw` — без `"orgId"`, тож індекс
`(orgId, payrollLineId)` не годився. **Grep:** `grep -n "NOT EXISTS\|EXISTS (" apps/api/src/modules/*/*.service.ts` →
для кожного вкладеного підзапиту: чи посилається він на рядок ЗОВНІШНЬОГО запиту, чи лише на проміжну таблицю.
**Фікс:** `AND lp.id IN (SELECT ll."periodId" … AND NOT EXISTS (… lw."orgId" = $org AND lw."payrollLineId" = ll.id))`
(`64ed60466`); integration-спек правила лишився зеленим. **Severity:** SUGGESTION (продуктивність, росте з кількістю відомостей).
