# BUG_REPORT.md — STO ERP

> Активні сесії: **2026-10-01 — сьогодні**.
>
> Архіви (перенесені ДОСЛІВНО, нічого не стиснуто):
>
> - [2026-09-01 — 2026-09-30](docs/BUG_REPORT_ARCHIVE_2026-09-01_2026-09-30.md) — 99 секцій
> - [2026-06-19 — 2026-08-30](docs/BUG_REPORT_ARCHIVE_2026-06-19_2026-08-30.md) — 39 секцій
> - [2026-05-25 — 2026-06-17](docs/BUG_REPORT_ARCHIVE_2026-05-25_2026-06-17.md)
>
> **Правило архівування:** коли файл переходить ~2500 рядків, винести все, старше за
> поточний місяць мінус один, у новий `docs/BUG_REPORT_ARCHIVE_<від>_<до>.md`. Переносити
> ЦІЛІ секції `## Session …`; окремі `## Bug #N` без дати в заголовку належать сесії, у
> хвіст якої дописані. Після переносу звірити, що жоден непорожній рядок не зник
> (порівняння множин рядків), — саме так зроблено 2026-10-05.

## Session 2026-10-04 (b) — полювання на бізнес-логіку (ЦИКЛ 1/3, sto-tester): FSM-резерв запчастин

### Bug #780 — [CRITICAL, ✅ ВИПРАВЛЕНО 2026-10-04] COMPLETED/CANCELLED наряду, що пройшов через ON_HOLD без резервування, падав з "cannotReleaseMoreThanReserved" — наряд неможливо завершити/скасувати

**Де:** `apps/api/src/modules/work-orders/work-order-stock-effects.service.ts`
— `writeOffPartsAndCharge` (release перед WRITEOFF) і `releasePartReservations`.

**Симптом/причина:** резерв запчастин ставиться ЛИШЕ на переході `APPROVED→IN_PROGRESS`
(`reserveParts`, guard `wo.status==='APPROVED'`). Але FSM дозволяє шляхи БЕЗ цього переходу:

- `APPROVED→ON_HOLD→IN_PROGRESS→COMPLETED` — на COMPLETED `writeOffPartsAndCharge` безумовно
  робив `RESERVATION_RELEASE(-baseQty)`;
- `APPROVED→ON_HOLD→CANCELLED` — `releasePartReservations` теж безумовно звільняв `-baseQty`.

На цих шляхах резерву наряду немає. `reserved` на `StockItem` — АГРЕГАТ (не per-document), тож:
(а) якщо `reserved===0` → `InventoryService.createMovement` кидає
`err.inventory.cannotReleaseMoreThanReserved` (400) → весь перехід у транзакції падає → **наряд
неможливо завершити чи скасувати**; (б) якщо резерв тримає ІНШИЙ наряд того ж товару → ми
звільняли ЧУЖИЙ резерв → псування лічильника `reserved` (фантомна доступність для третіх нарядів).

**Фікс:** новий `netReservedByWorkOrder()` рахує нетто-резерв САМЕ цього наряду по
`(goodId|warehouseId)` з його власних `StockMovement` (RESERVATION додатні + RESERVATION_RELEASE
від'ємні, `documentType='WorkOrder', documentId=wo.id`). Обидва методи тепер звільняють
`min(baseQty, свій_нетто_резерв)` і пропускають RELEASE коли резерву немає (0). WRITEOFF усе одно
проходить: `available = quantity − reserved` не включає фантомного резерву цього наряду. Нормальний
шлях (`APPROVED→IN_PROGRESS→COMPLETED`) незмінний — нетто-резерв = baseQty → звільняється повністю.

**Регресійний тест:** `work-order-stock-effects.service.spec.ts` →
`describe('…writeOffPartsAndCharge — Bug #780…')` (3 кейси) +
`describe('…releasePartReservations — Bug #780…')` (2 кейси). Inventory-мок відтворює реальний
guard (кидає коли `|qty| > reserved`). Доведено ЧЕРВОНИМ без фіксу: ON_HOLD-шлях і частковий резерв
падали з `cannotReleaseMoreThanReserved` (точно те, що кидає жива `InventoryService`). Нормальний шлях
лишається зеленим. Юніт-рівень обрано бо live-БД недоступна (docker не піднятий у сесії); мок
семантично тотожний рядку 185 `inventory.service.ts`.

### Перевірено ЧИСТО (багів немає) — report-builder tenant, FSM-грошова симетрія, інвентар-інваріант

- **report-builder (tenant-ізоляція ad-hoc):** `buildQuery` ЗАВЖДИ інжектить `where.orgId` у корінь
  - `deletedAt:null`; усі ключі where/orderBy/include — з реєстру (літерали, не з вводу); A1 tenant-guard
    підстраховує. SavedReport CRUD несе `orgId+deletedAt:null` у кожному where (update/remove — через
    `getSaved` guard + CAS-where). Крос-tenant leak неможливий.
- **FSM-симетрія грошей (C2):** `returnPartsAndCredit` (COMPLETED→CANCELLED) бере `creditAmount` з
  того ж IN-TX re-read `totalAmount`, що й CHARGE → `CREDIT_NOTE === CHARGE` за побудовою (та сама
  валюта/дата). Double-guard: CAS-flip + термінальний CANCELLED → рівно 1 CREDIT_NOTE.
- **Інвентар Σ-інваріант:** `createMovement` тримає `reserved ≥ 0` і `reserved ≤ quantity` пост-чеками
  (row-locked), WRITEOFF консумить партії у тій же tx (`Σ remainingQty == quantity`). Bug #780 був
  НЕ у цих інваріантах, а у НАД-release з боку виклику — тепер усунено на рівні виклику.

### Bug #779 — [HIGH, ✅ ВИПРАВЛЕНО 2026-10-04] preflight віддавав `allow-methods: GET,HEAD,POST` → будь-який cross-origin DELETE/PATCH/PUT блокувався браузером

**Спостереження:** перший повний прогін E2E — 15 падінь, усі з `page.evaluate: TypeError:
Failed to fetch`. Падав не предмет тесту, а здебільшого cleanup (`DELETE` фікстури) або
FSM-перехід (`PATCH`/`POST`).

**Хибні гіпотези, які довелось відкинути** (кожна виглядала переконливо):

1. _rate-limit_ (200 req/min глобально, 4 воркери) — спек упав і з `--workers=1`;
2. _CORS не пускає origin_ — preflight віддавав `204` і правильний
   `access-control-allow-origin`;
3. _сторінка деталей ламає fetch_ — проба з існуючим наряду на тій самій сторінці: `200 ok`.

**Справжня причина** (знайдена прямим `curl -X OPTIONS`):

```
access-control-allow-methods: GET, HEAD, POST      ← DELETE/PATCH/PUT ВІДСУТНІ
```

`app.enableCors({ origin, credentials, maxAge })` без явного `methods`. На **Fastify**
`enableCors` делегує у `@fastify/cors`, чий дефолт — ЛИШЕ `GET,HEAD,POST`, на відміну від
Express-дефолту з повним набором. Конфіг виглядав правильним, але поводився інакше під
адаптером, який проєкт використовує.

**Чому не ловилось раніше:**

- API-тести ходять через `supertest`/прямий виклик — CORS там взагалі не застосовується
  (`curl -X DELETE` давав 401, тобто доходив до guard-а);
- у проді web — той самий origin за Caddy, тож preflight не потрібен;
- E2E-smoke (14 тестів) не створює і не видаляє фікстур.
  Тобто баг був видимий **лише** у cross-origin браузерному сценарії — рівно те, що дає
  повний E2E (сторінка :3001 → API :3000).

**Вплив:** будь-який браузерний клієнт на іншому origin не міг нічого видалити чи
відредагувати. Для поточного прод-розгортання (same-origin) — ні, але це пряма пастка для
окремого домену API, мобільного web-клієнта чи dev-середовища розробника.

**Виправлення:** явний `methods: ['GET','HEAD','POST','PUT','PATCH','DELETE','OPTIONS']`

- коментар про розбіжність Fastify/Express дефолтів.

**Регресія:** `cors.integration.spec.ts` — перевіряє, що preflight для `DELETE`/`PATCH`/`PUT`
повертає ці методи у `access-control-allow-methods`. Падає без фіксу.

## Session 2026-10-03 — QA міграції Money: 1 баг (контракт спільної утиліти)

### Bug #776 — [MEDIUM, ✅ ВИПРАВЛЕНО 2026-10-03] moneyFromDecimal падала TypeError на обгортці з бракованим `toNumber`

**Спостереження:** `moneyFromDecimal({ toNumber: () => { throw ... }, toString: () => '350.126' })`
кидала `TypeError` замість повернути `350.13`.

**Діагноз:** це ДРУГИЙ рівень тієї самої помилки, що й у коміті `f28369ab`. Там контракт
розширили з `{toNumber}|number` до рядків і `toString`-обгорток, бо функція стоїть рівно
там, де був `Number(x)`. Але виклик `value.toNumber()` лишився НЕзахищеним — а `Number()`,
яку ця функція заміняє, **ніколи не звертається до `toNumber`** (лише `valueOf`/`toString`).
Тож обгортка з бракованим `toNumber`, але валідним `toString`, працювала під `Number()`
і мусить працювати тут: інакше контракт знову ВУЖЧИЙ за те, що заміняє — на спільному
шляху 44 викликів у 14 модулях, включно з рухом грошей.

**Виправлення:** `toNumber()` у try/catch із fallback на `Number(value)`-шлях. Якщо й він
не дасть числа — `roundMoney` ловить `!isFinite` → 0, тож гроші не стають NaN.

**Чому це не теоретично:** Prisma `Decimal` із пошкодженим внутрішнім станом, Decimal-подібні
обгортки з зовнішніх бібліотек, mock-об'єкти в тестах — усі дають саме цю форму. Падіння
летіло б з утиліти, а не з місця виклику, тож діагностика на проді була б дорогою.

**Регресія:** 2 нові тести (`money.invariants.spec.ts`) — перевірено, що без фіксу падають,
з фіксом проходять. Плюс тест на крайові входи: `''`, `'  12.3  '`, `-0`, `Infinity`,
`'NaN'`, `valueOf`-fallback.

## Session 2026-10-02 — Bug hunt фічі імпорту накладних (PDF/CSV, автодетект, replace/append)

**Скоуп:** коміти 44085da0..dece8e6a + c22307dc (docs) + 357e3d04 (review-фікс) + **a78dc80d**
(тотали append → SQL-агрегація замість findMany+take). Модуль `apps/api/src/modules/xlsx/`,
`ExcelImportWizard.tsx`, `packages/shared/src/import/header-detect.ts`.

**Фокус (за завданням):** E2E та інтеграція — unit-рівень уже добре покритий (102 xlsx + 35 header-detect + 22 wizard).

### БАГІВ НЕ ЗНАЙДЕНО. Покриття посилено 2 новими тест-файлами.

Статичний аналіз + реальні прогони підтвердили коректність усіх ризикових місць:

1. **Фінансова логіка append/replace/merge (R-max) — ПЕРЕВІРЕНО НА ЖИВІЙ БД.**
   Новий `document-line-import.adapter.integration.spec.ts` (6 тестів, жива Postgres):
   - append 2+2 → 4 рядки, `totalAmount` = Σ(quantity×price) ВСІХ, `totalVat`/`totalAmountBase` узгоджені ✓ (пункт 3)
   - append з дублікатом goodId → ЗЛИТТЯ (кількість додалась, ціна нова), не другий рядок ✓ (пункт 4)
   - replace → старі soft-deleted, нові на місці, тотали лише по нових ✓ (пункт 5)
   - assertDraft: не-DRAFT → ForbiddenException ✓ (пункт 6)
   - **scale 1201 рядків (> MAX_QUERY_LIMIT=1000):** SQL-агрегація a78dc80d рахує суму по ВСІХ
     рядках без зрізу (Σ=1300, не занижено). Це ЄДИНЕ реальне покриття нового raw-SQL
     (unit-spec мокає `$queryRaw`). Ідентифікатори колонок, COALESCE, orgId+deletedAt фільтри —
     всі коректні, розбіжностей у копійках і tenant-витоку немає ✓ (пункт 7, вимога координатора)

2. **R2 — пріоритет мапінгу (saved > detected > default):** state-machine у ExcelImportWizard
   коректна. `CounterpartyImportMappingsService.get` при відсутності запису віддає дефолт-пустушку
   (всі cols null), а `isMeaningfulMapping` її відкидає → автодетект не затирається порожнім
   savedMapping. one-shot `mappingAppliedRef` захищає від refetch-перезапису. ✓

3. **Канали у ЖИВОМУ браузері** — новий `apps/web/e2e/import-wizard.spec.ts` (2 тести):
   - CSV (UTF-8 BOM + роздільник кома + значення в лапках через десяткову кому) → автодетект
     колонок за укр. шапкою, ролі підсвічені, передперегляд, значення прочитані коректно ✓ (пункт 1)
   - PDF без текстового шару (image-only сурогат) → зрозуміле повідомлення в модалці (НЕ toast),
     кнопка «Ідентифікувати» disabled, модалка НЕ порожня ✓ (пункт 1 pdf-скан)

4. **Регресія E2E — чисто:** crud-purchase-order 7/7, payroll 7/7, crud-stock-document 5/5. ✓ (пункт 8)

### Спостереження (НЕ баг, поза скоупом)

- **appendLines merge-детекція обмежена першими MAX_QUERY_LIMIT=1000 наявними рядками**
  (`existing` findMany має `take`). Якщо PO має >1000 активних рядків і новий рядок дублює
  товар із «хвоста» (>1000), він створиться окремим рядком, а не доллється. Тотали при цьому
  ЛИШАЮТЬСЯ коректними (SQL-SUM по ВСІХ рядках). best-effort merge; документ із >1000 рядків —
  екзотика. LOW/латентний, фінансово безпечно.

### Тести/регресія — CLEAN

- **API:** 2822/2822 (було 2816 + 6 нових integration). tsc api **0**.
- **Shared:** header-detect 35/35. tsc shared **0**.
- **Web component:** ExcelImportWizard 22/22. tsc web **0**.
- **E2E Playwright:** import-wizard 2/2 (новий), + регресія PO/payroll/stock 19/19.
- **VERDICT:** фіча стабільна. Багів немає — покриття закрито на двох раніше-непокритих рівнях
  (жива-БД фінансова логіка append + реальний браузерний прохід CSV/PDF-скан каналів).

---

## Session 2026-10-02 — Bug hunt локального OCR (коміти f39b97fd..58fce607)

**Фокус:** реальні сценарії фото/сканів накладних через tesseract.js (офлайн). Юніт-рівень уже
покритий 125 тестами; шукав баги в межових/рантайм-сценаріях. Dev-сервер (API+web+Playwright)
у цьому середовищі підняти НЕ вдалося: docker CLI відсутній у PATH, Redis (6379) не слухає, тож
живі браузерні канали (сценарії 1 і 7 з ТЗ) прогнати неможливо. Натомість сценарії 2–6 покрив
інтеграційними тестами проти СПРАВЖНЬОГО стеку (реальний tesseract + @napi-rs/canvas + pdfjs +
реальні traineddata) — це той самий код, лише без HTTP/auth-обгортки.

### Bug #774 — HIGH — завантаження файлу >25 МБ дає 500 замість дружнього 413

- **Статус:** [x] виправлено
- **Файл:** `apps/api/src/common/filters/http-exception.filter.ts` (+ i18n keys/messages)
- **Канал:** backend (глобальний exception filter), зачіпає ВСІ multipart-ендпоінти, не лише OCR.
- **Суть:** `@fastify/multipart` при перевищенні `limits.fileSize` (25 МБ, `main.ts:54`) кидає
  `RequestFileTooLargeError` (code `FST_REQ_FILE_TOO_LARGE`, statusCode **413**). Ця помилка
  спливає з `await file.toBuffer()` у контролері — тобто ПОЗА try/catch хелпера `getUploadedFile`
  (той ловить лише `req.file()`). У `HttpExceptionFilter` гілка `isFastifyClientError` матчить
  ТІЛЬКИ `FST_ERR_CTP_*`, тож `FST_REQ_FILE_TOO_LARGE` провалювався у фінальний `else` →
  **generic 500 «Внутрішня помилка сервера» + error-log + шум у Sentry** замість чистого 413.
- **Чому важливо:** веб-майстер (`ExcelImportWizard.tsx:232`) блокує розмір ДО відправки, тож
  звичайний користувач не бачить бага. Але mobile / cloud-sync / прямий API такого guard НЕ мають
  — для них 25 МБ+ файл = 500. Це точно той клас, проти якого вже будувався цей filter (Bug #627,
  Bug #751): технічну помилку парсера треба мапити у локалізований 4xx, а не 500.
- **Відтворення:** `POST /api/xlsx/import/raw-preview` з файлом >25 МБ → раніше 500, тепер 413
  «Файл завеликий — перевищено максимальний розмір завантаження…».
- **Фікс:** нова гілка `isFastifyFileTooLarge(exception)` у filter → `413 PAYLOAD_TOO_LARGE` +
  новий i18n-ключ `err.requestFileTooLarge` (uk/en, БЕЗ хардкоду розміру — ліміти різні на різних
  ендпоінтах), лог `warn` (не `error`) → без Sentry-алерту. Регресія-тест у
  `http-exception.filter.spec.ts` (19/19 green).

### Характеристики (НЕ баги) — реальні межі якості OCR

Заміряно на згенерованих накладних (4 колонки: Артикул/Назва/Кількість/Ціна), реальний tesseract:

- **Високий кегль (≈12pt+, 32px растр):** ідеальна сітка 4×5, артикули впізнаються. Робоча зона.
- **Дрібний кегль (≈8pt, 16px растр):** сітка структурно валідна (4 колонки), але шапка
  РОЗПАДАЄТЬСЯ на два рядки й колонки МІСТЯТЬСЯ (`["","Назва","","Ціна"]` + `["Артикул","","Кількість",""]`).
  Межа, за якою автодетект колонок стає ненадійним — користувач має поправити мапінг вручну.
- **Шум сканера 2% «солі»:** сітка колапсує до 3 колонок. Межа стійкості до брудного скану.
- **Латинь в артикулах:** `06H-...` читається як кирилична `06Н-...` (ukr+eng плутанина H↔Н).
  Очікувано для змішаної моделі; саме тому UI показує попередження «звірте артикули».
- **Поворот 90/180/270°:** растеризатор коректно застосовує `page.rotate` → валідна сітка 4×5 у
  всіх трьох випадках (на відміну від текстової гілки, яка свідомо відмовляє на повернутих).

### Перевірено — працює коректно (без багів)

- **Паралельні OCR-імпорти:** `Promise.all` двох `extract` → результати НЕ змішуються (маркери
  документа A не протікають у B і навпаки). Серіалізація через модульний `busyChain` + enqueue
  коректна; per-page таймер стартує лише ПІСЛЯ dequeue (черга не з'їдає бюджет).
- **Багатосторінковий скан (6 стор.):** обрізається до `OCR_MAX_PAGES=5`, оброблено за ~2.4 с,
  не вішається; при перевищенні бюджету — `OcrTimeoutError` → 400 (мапінг перевірено).
- **Відновлення після таймауту:** `disposeOcrWorker()` → наступний `extract` пересоздає воркер і
  успішно розпізнає (каскад зависань не виникає).
- **Порожнє/білий аркуш:** `extract` повертає `null` (не throw) → парсер дає 400 `ocrNoText`.
- **Моделі відсутні:** `OcrModelsMissingError` → `toHttpError` мапить у 400 «Модулі розпізнавання
  не встановлені… зверніться до підтримки» (не 500). `resolveTessdataDir` знаходить `ukr.traineddata`.
- **HEIC:** `detectKind('.heic')→null` → 400 `unsupportedFormat` з інструкцією «у Налаштуваннях →
  Камера → Формати виберіть «Найбільш сумісний»». Повідомлення коректне (uk+en).
- **OCR-прапорець:** `parseGrid` ставить `ocr=true` для image та PDF-OCR, `false` для текстового
  PDF/xlsx/csv → попередження в UI показується рівно де треба (фікс 875c3825 на місці).

### Тести/регресія

- **API:** нові інтеграційні сценарії `ocr-integration.spec.ts` (12 тестів, реальний стек) +
  регресія-тест Bug #774 у `http-exception.filter.spec.ts`. xlsx+filters: 156/156 green. tsc api **0**.
- **Shared:** tsc **0** (нові i18n-ключи), build ok.
- **НЕ прогнано в цьому середовищі:** живі Playwright E2E (import-wizard, crud-*, payroll) та
  браузерні канали .jpg/PDF-скан/>25МБ UI — через відсутність docker/redis. Рекомендація: прогнати
  сценарії 1 і 7 з ТЗ на машині з піднятими dev-серверами.

## Session 2026-10-02 — Bug hunt фінального QA дуги імпорту з OCR (коміти 44085da0..5fa13dae)

Фінальний етап QA: sync/review/optimize/simplify уже пройшли. Прицільно перевірено
найсвіжіше й найменш обкатане: `parseGridCached` (кеш сітки за sha256), винесена
`groupFragmentsIntoLines`, межі даних, replace/append, багатотенантність.

### Bug #775 — [HIGH] `handleApply` у майстрі імпорту тихо надсилає СТАРИЙ режим запису (replace замість append) → мовчазна втрата позицій документа

**Файл:** `apps/web/src/components/ui/ExcelImportWizard.tsx:471` (useCallback `handleApply`)

**Суть:** `handleApply` використовує стан `applyMode` (`mode: applyMode` у виклику
`applyMut.mutateAsync`), але `applyMode` був ВІДСУТНІЙ у масиві залежностей useCallback.
Перемикання радіо «Замінити»↔«Додати» не змінює жодної іншої залежності колбека
(`rows`, `resolutions`, `docType`, `docId`, `applyMut`, `onImportComplete`, `onClose`),
тож при референтно стабільній мутації (як у справжньому `useMutation` TanStack) колбек
НЕ перестворюється — і apply відправляє режим, захоплений на момент створення колбека
(дефолтний `replace`).

**Наслідок (severity HIGH):** користувач обирає «Додати до наявних», тисне «Заповнити
товарами» — сервер отримує `mode: 'replace'` → `replaceLines` робить soft-delete УСІХ
наявних позицій документа перед вставкою нових. Тиха втрата даних: інтенція append,
фактично replace.

**Чому пройшло повз review/tester:** мок `useApplyImport` у тесті повертав НОВИЙ об'єкт
на кожному рендері → `applyMut` щоразу змінював ідентичність → колбек «випадково»
перестворювався щорендеру й бачив свіжий `applyMode`. Тобто мок маскував реальну
поведінку проду. Лінт `react-hooks/exhaustive-deps` стоїть на рівні `warning`, тож
відсутня залежність не блокувала.

**Відтворення (regression-тест, падає без фіксу):** у
`apps/web/src/components/ui/__tests__/ExcelImportWizard.test.tsx` мок `useApplyImport`
зроблено референтно стабільним (`stableApplyMutation`). Тоді наявний тест
«"Додати" надсилає mode=append» та новий тест «Bug #775: перемикання режиму ПІСЛЯ входу
в крок 2» падають з `expected 'replace' to be 'append'`. Перевірено явно: з фіксом —
зелені, без фіксу — червоні (2 failed / 29).

**Фікс:** додано `applyMode` у масив залежностей `handleApply`.

**Статус:** [x] виправлено

### Перевірено й виявилось КОРЕКТНИМ (не баги)

- **`parseGridCached` (кеш сітки, b5325e7f):** ключ `xlsx:ocr-grid:${kind}:${hash}`
  (sha256 вмісту + канал). `parseGrid` — чиста функція байтів+kind (orgId/БД не читає,
  нічого не пише). Два орендарі з однаковими байтами дістають ідентичну сітку → колізії
  даних немає; резолв товарів (`parseMappedRows`) відбувається ПІСЛЯ і org-scoped. Без
  Redis `CacheService` мовчки деградує (get→null/set→no-op) → поведінка = OCR двічі,
  нульова регресія. JSON-серіалізація `string[][]` безвтратна. Кешуються лише pdf/image.
  `OCR_DPI` поза хешем — але це діагностичний env (не per-request), TTL 300с обмежує.
- **Винесена `groupFragmentsIntoLines` (f7aa435b):** побайтово-еквівалентна старому
  inline-коду в обох викликачах. Edge h=0: старе `heights.length? …:10` vs нове
  `median([])||10` = обидва 10. Сортування/групування/внутрішній sort за x — ідентичні.
  140 api-тестів зелені.
- **replace/append тотали (інтеграційні тести live-DB, 6 зелених):** replace робить
  soft-delete (не hard, перевірено `deletedAt: { not: null }`), append рахує тотали
  SQL-агрегацією по ВСІХ активних рядках (не findMany+reduce з take). Колізія goodId
  при append → злиття кількості, не другий рядок.
- **Дедуп вхідних рядків (Bug #748 клас):** `applyImport` дедупить по `goodId` через
  `seenGoodIds` ПЕРЕД викликом адаптера → adapter.appendLines/replaceLines завжди
  отримують унікальні goodId. Внутрішня дедуп-вразливість `appendLines` для нових
  дублікатів не тригериться штатним шляхом.
- **Багатотенантність:** усі lookup у `previewImport`/`applyImport`/адаптерах фільтрують
  `orgId` + `deletedAt: null`. `rawPreview` без orgId свідомо (stateless, нічого не пише).
- **Від'ємні/нульові кількість/ціна:** `ApplyImportRowDto` має `@Min(0)` на quantity/price,
  `@ArrayMaxSize(1000)` на rows; глобальний ValidationPipe (whitelist+transform) активний.
- **Кома/крапка в десяткових:** `parseNumber` коректно: «1,5»→1.5; mixed-separator
  («1.234,56») свідомо відкидається у undefined (безпечніше за хибний парс).
- **Розмір файлу >25МБ:** fastify-multipart `limits.fileSize: 25MB` (Bug #774).

### Відомі обмеження (НЕ виправлялось — свідомо)

- **append + документ із >1000 рядків:** `appendLines` читає наявні рядки з
  `take: MAX_QUERY_LIMIT` (1000). Якщо вхідний goodId збігається з наявним рядком за
  позицією >1000, злиття не спрацює → створиться дубль-рядок. Для PO гроші лишаються
  коректними (тотали через SQL-SUM по всіх рядках); для StockDocument дубль-рядок міг би
  задвоїти склад при проводці. Edge надзвичайно рідкісний (один чернетковий документ із
  > 1000 позицій, зібраний кількома імпортами). Інтеграційний тест це явно документує як
  > прийняту поведінку. Фікс потребував би зняти take або перейти на SQL-UPSERT — не
  > виправдано для даного ризику.
- **E2E не запускалось:** БД з Windows недосяжна (порт 5432 тримає svchost) — відоме
  обмеження середовища, не баг коду. (Примітка: API-інтеграційні тести xlsx тут БД все ж
  дістали й пройшли — 6 зелених.)

---

## Session 2026-10-03 — Money-міграція, сервісний шлях (пункти 2–5; продовження після Bug #776)

> Контекст: пункт 1 (крайові входи `moneyFromDecimal`) закрито окремо як Bug #776 (008f9e40)
> — `money*.ts` НЕ чіпалось. Ця сесія — пункти 2–5: інваріант Σ(рядки)===total на РЕАЛЬНОМУ
> сервісному шляху документів, баланс каси, бонусні бали, звіт рентабельності.
> Baseline: api 2900/2900, tsc 0, eslint 0 errors, HEAD 008f9e40.

### Bug #777 — [MEDIUM] purchase-orders.service: Σ(рядки) ≠ totalAmount на дробовій кількості [x] виправлено

**Де:** `apps/api/src/modules/purchase-orders/purchase-orders.service.ts` — `create` (рядок ~314)
та `update` (рядок ~497).

**Симптом (що бачить бухгалтер):** `toDto` показує per-line `amount = money(quantity × price)`
(округлення НА КОЖЕН рядок), а `totalAmount` рахувався як `money(Σ quantity×price)` (round-once).
`quantity` — `Float` (літри/кг), тож при дробовій кількості покрокове округлення рядків
розходиться з round-once сумою. Приклад: 3 рядки по `0.5 л × 3.33 грн` → per-line `1.67` ×3 = **5.01**,
а збережений `totalAmount` = `money(4.995)` = **5.00**. Документ не б'ється: рядки дають 5.01, підсумок 5.00.

**Причина:** round-once математично точніший для СИРИХ значень (докблок money.ts), але документ,
який друкується/експортується, мусить мати Σ(відображених рядків) === total. PO не зберігає per-line
`amount` у БД — він обчислюється у `toDto`, тож round-once total з ним не узгоджений.

**Фікс:** `totalAmount = sumMoney(computedLines.map(l => money(l.quantity * l.price)))` — Σ вже-округлених
per-line сум. Тепер total дорівнює сумі рядків, які бачить бухгалтер.

**Регресійний тест:** `purchase-orders.service.spec.ts` → `describe('PurchaseOrdersService.create —
Bug #777…')`. Драйвить реальний `create`, асертить `Σ(res.lines[].amount) === res.totalAmount`.
Доведено червоним БЕЗ фіксу: `AssertionError: expected 5.01 to be 5`.

### Bug #778 — [MEDIUM] supplier-returns.service: той самий Σ(рядки) ≠ totalAmount [x] виправлено

**Де:** `apps/api/src/modules/supplier-returns/supplier-returns.service.ts` — `create` (рядок ~180)
та recompute у status-change/update (рядок ~298).

**Симптом/причина:** ідентичний клас до #777. `toDto` показує per-line `amount = money(q × price)`,
total рахувався round-once. На дробовій кількості рядки не б'ються з total.

**Фікс:** обидва місця → `sumMoney(lines.map(l => money(l.quantity * price)))`.

**Регресійний тест:** `supplier-returns.service.spec.ts` → `describe('SupplierReturnsService.create —
Bug #778…')`. Увага: SR дедуплікує рядки за `goodId` (`deduplicateBy`) — тест використовує 3 РІЗНІ
goodId, інакше рядки збились би в один і дивергенція б не проявилась. Доведено червоним БЕЗ фіксу:
`expected 5.01 to be 5`.

### Перевірено ЧИСТО (багів немає) — пункти 2 (WO/invoice), 3, 4, 5

- **work-orders.service (recalcTotals, ~1263–1301):** total рахується з ВЖЕ-ЗБЕРЕЖЕНИХ рядкових
  `amount`/`price` (Decimal(12,2), round-once від вже-округлених = Σ(округлених) — ідентично).
  `totalParts` — SQL-aggregate збереженого `amount`. Інваріант тримається. НЕ дублюю — дивергенція
  неможлива бо per-line amount зберігається у БД, не перераховується.
- **invoices.service:** per-line `priceWithoutVat/vatAmount/priceWithVat` ЗБЕРІГАЮТЬСЯ у БД;
  тотали = `sumLineTotals(Σ збережених)`. Σ(line.priceWithVat) === totalWithVat за побудовою. Чисто.
- **cash.service (пункт 3):** баланс = `initial + Σ(IN) − Σ(OUT)`. `getBalances` (batch) і `getBalance`
  дають однаковий результат — формула ідентична, перевірено на net-negative реєстрі (OUT>IN → обидва −350,
  знак `sum * -1` НЕ перевернутий). Overdraft-guard: толеранс −0.001, копійкова нестача (100.01 vs 100.00)
  → 400, float-дрейф (0.30) → проходить — усе вже покрито `cash.service.spec.ts` (рядки 369–573).
  Коментар-гап: немає тесту що ГАНЯЄ один фікстур через ОБИДВА методи й порівнює — але семантика
  коректна, це не баг.
- **loyalty.service (пункт 4):** earn і redeem рахують `points = roundPoints(...)` РАЗ і використовують
  те саме значення у balance-мутації (increment/decrement/gte) І у рядку леджера → Σ(ledger)===balance.
  Redeem fractional-identity (10.007 → 10.01 у gte/decrement І ledger) уже покрито (spec рядки 86–98).
  Earn fractional не має окремого тесту, але код структурно той самий single-value патерн — не баг.
- **reports.service (пункт 5):** Bug #629 (float-дрейф `totalLabor × 0.4 → 1408.1200000000001`) НЕ
  повернувся — `totalCostLabor/totalCost/grossProfit` квантовані `money()` (рядки 309–311), покрито
  spec-ами. `margin` — ВІДСОТОК (`(grossProfit/totalRevenue)*100`), округлений до 2dp через `Math.round`,
  НЕ `money()` — коректно. Додав guard-асерт у наявний profitability-тест (ловить пропуск ×100
  і помилковий money() на відсотку).

**Підсумок:** 2 реальні баги (#777, #778, той самий клас round-once-vs-per-line у PO/SR), обидва
виправлені з регресійними тестами (червоні без фіксу). Пункти 3/4/5 — чисто, інваріанти тримаються,
наявне покриття адекватне. api 2902/2902, tsc 0, eslint 0 errors.

---

## Session 2026-10-04 — Аудит класу Bug #780 (асиметричний inc↔reverse) у 5 модулях

**Контекст:** ЦИКЛ 2/3 sto-tester. Bug #780 (ЦИКЛ 1) показав КЛАС помилки — «реверс
side-effect, що припускає стан, якого альтернативний ВАЛІДНИЙ шлях не створив» / ширше:
асиметричний inc↔reverse на АГРЕГОВАНОМУ лічильнику. Завдання — застосувати цей клас до
інших кандидатів методом Bug #780: для КОЖНОГО реверс-переходу перелічити ВСІ вхідні шляхи
й перевірити, чи кожен створив прямий ефект.

**Метод:** побудова мапи переходів кожного модуля → для кожного реверс/decrement-переходу
множина вхідних станів → перевірка, чи кожен гарантовано мав forward-ефект.

### Результат: усі 5 кандидатів ЧИСТІ. Bug #780 був поодиноким, НЕ системним.

- **1. loyalty.service (earn/redeem):** РЕВЕРСУ немає. `redeem` — атомарний `updateMany`
  з guard `balance: { gte: points }` (не можна списати більше наявного; баланс не йде <0).
  `earn` — ідемпотентний (per-document partial-unique + read-then-write). Немає un-earn/
  un-redeem, тож асиметрія неможлива. Чисто.
- **2. stock-documents.transition (CONFIRMED→CANCELLED):** такого ребра НЕМА. `CONFIRMED: []`
  термінальний; рухи складу створюються ЛИШЕ на DRAFT→CONFIRMED. У CANCELLED веде лише DRAFT
  (рухів не було) → CANCELLED-гілка статус-only, реверсити нема чого. Чисто.
- **3. purchase-orders.receive (часткові прийоми):** `receivedQty` інкремент-only, over-receipt
  guard (`line.receivedQty + recv > line.quantity → 400`, epsilon 1e-6). `transition`→CANCELLED
  статус-only, НЕ реверсить отримане (фізичний товар не «розотримати») — навмисна forward-
  асиметрія, НЕ клас #780 (там реверс припускав forward-ефект; тут реверсу взагалі нема). Чисто.
- **4. invoices.paidAmount:** `paidAmount` монотонно зростає, capped (`dto.amount > remaining
→ 400`), CAS-guard (`where paidAmount=prevPaid`). Платежі append-only, un-pay/decrement немає.
  CANCELLED-перехід НЕ авто-реверсить CHARGE (ledger append-only; задокументовано у
  docs/objects/invoice.md). PAID/CANCELLED термінальні. Чисто.
- **5. settlements.createTransaction (balance агрегат):** balance завжди `increment` на
  ЗНАКОВИЙ `balanceDelta = BALANCE_SIGN[type] * amountBase`. Реверси моделюються ЗУСТРІЧНОЮ
  forward-проводкою (PAYMENT гасить CHARGE), кожна з власним guard `amount > 0`. Симетрія за
  побудовою — агрегат не можна зменшити нижче внеску документа. Чисто (вже є property-based
  `settlements.invariants.spec.ts`).

**Регресійний guard (мутаційно доведений):**
`apps/api/src/modules/stock-documents/asymmetric-reverse.invariants.spec.ts` — 7 структурних
FSM-тестів, що фіксують ПРИЧИНУ чистоти (термінальність CONFIRMED/RECEIVED/PAID; єдине вхідне
ребро у CANCELLED для DOC). Читають експортовані `DOC_TRANSITIONS`/`PO_TRANSITIONS`/
`INV_TRANSITIONS` (єдине джерело правди). Мутація доведена: відкриття `CONFIRMED→CANCELLED`
у stock-documents → 2 тести падають (`expected [] to equal ['CANCELLED']`). Поведінковий тест
тут нічого б не довів — реального реверсу у цих FSM немає, захист тримається на ФОРМІ мапи.

**Стан:** api 3114/3114 (3107+7), tsc 0 (вкл. tsconfig.spec.json), eslint 0 errors.

---

## Session 2026-10-04 — ЦИКЛ 3/3: крос-модульні інваріанти наскрізь

Напрямок циклу 3 (не повторює цикли 1-2, що дивились УСЕРЕДИНІ модулів): інваріанти,
що перетинають модулі; межові значення; конкурентність; часткові збої.

### [x] Bug #781 (HIGH) — ReconciliationProcessor.checkInvoicePaid: неповний крос-модульний інваріант → фальшивий DRIFT на КОЖЕН прогін

**Модуль:** `apps/api/src/modules/reconciliation/reconciliation.processor.ts`

**Клас:** агрегат (`Invoice.paidAmount`) оновлюється ДВОМА шляхами, а drift-детектор звіряв
його лише з ОДНИМ джерелом → легітимний стан читається як пошкодження даних.

**Суть.** `paidAmount` зростає двома незалежними шляхами:

1. Реальна оплата (payments-модуль) → `Payment`-рядок (invoiceId) + інкремент `paidAmount`;
2. Ручне `→PAID` standalone-рахунку (Bug #675) → `paidAmount=amount` + settlement
   `PAYMENT(documentType='Invoice', documentId=inv)` АЛЕ **БЕЗ `Payment`-рядка**.

Reconciliation порівнював `Invoice.paidAmount` лише з `Σ Payment.amount(invoiceId)`. Для
будь-якого рахунку, закритого вручну (досяжно через FSM `SENT/PARTIALLY_PAID/OVERDUE → PAID`),
`paidAmount > Σ Payment` → `DRIFT paidAmount` логувався на КОЖНОМУ прогоні звірки.

**Наслідок (чому HIGH, не косметика).** A3-reconciliation — це сторож цілісності даних
(ADR-001/data-integrity). Фальшиві спрацювання на штатному потоці ручного закриття = «вовки!»:
оператор/розробник тоне у фальшивих DRIFT-логах і перестає довіряти детектору → РЕАЛЬНИЙ
дрейф (пошкодження балансу/залишку) губиться у шумі. Детектор знецінюється повністю.

**Мутаційний доказ (тест падав ДО фіксу):**
`reconciliation.processor.spec.ts` → 2 нові тести (manual-close з 0 Payment-рядків; часткова
реальна + ручне дозакриття) падали з
`DRIFT paidAmount invoice=inv1: paidAmount=100 ≠ Σpayment=30 (Δ=70)` до фіксу.

**Фікс.** Коректний інваріант:
`paidAmount == Σ Payment.amount(invoiceId) + Σ settlement-PAYMENT(documentType='Invoice', documentId=inv)`.
Додано паралельний `settlementTransaction.groupBy(by:['documentId'], where:{type:'PAYMENT',
documentType:'Invoice'})`; дзеркальні суми додаються у `paidByInvoice`. Решта проводок
(CHARGE/FX/реальні оплати з documentType='Payment') не входять — беремо лише PAYMENT проти
самого рахунку. Мітку DRIFT оновлено (`Σ(Payment+дзеркальний)`).

**Регресійний guard:** 3-й новий тест доводить, що СПРАВЖНІЙ дрейф (`paidAmount > Σ+mirror`)
усе ще ловиться — фікс не замаскував реальне пошкодження.

### Інші напрямки циклу 3 — перевірено, ЧИСТО

- **Σ грошей наскрізь (WO COMPLETED → CHARGE; invoice SEND → CHARGE; PAID → mirror PAYMENT):**
  рівно ОДИН CHARGE на борг. WO-рахунок не нараховує CHARGE при `createFromWorkOrder`
  (DRAFT, без проводки) — борг уже є з COMPLETED наряду; standalone-рахунок нараховує CHARGE
  лише на SEND (`isStandaloneSend = workOrderId===null`). Double-CHARGE/no-CHARGE шляху немає.
- **Межові значення:** порожній/нульовий наряд → COMPLETED заблоковано (`chargeAmount<=0 →
totalZeroCannotComplete`). `createMovement`: quantity===0 / !isFinite(quantity|price) /
  від'ємний RESERVATION_RELEASE / RETURN<0 / over-release / over-reserve — усі з guard-ами.
- **Конкурентність на реальних шляхах:** WO.transition — CAS-flip перший у `where:{status}`
  (count===0→throw), один CHARGE/один reverse; invoice payment — CAS `where:{paidAmount=prevPaid}`;
  createMovement — row-locked post-check проти concurrent WRITEOFF/RESERVATION. Усі тримають.
- **Σ StockItem.quantity == Σ StockBatch.remainingQty:** інваріант за побудовою у createMovement
  (consume в тій самій tx після upsert) + DB CHECK nonneg + reconciliation checkStock. Чисто.

**Стан ЦИКЛ 3:** api 3118/3118 (3115+3, 2 повні прогони), tsc 0 (вкл. tsconfig.spec.json),
eslint 0 errors. Висновок: після трьох циклів клас #780 та крос-модульні інваріанти наскрізь
вичерпані; #781 — окремий клас (неповнота drift-звірки, не асиметрія реверсу), знайдено+виправлено.

---

## Session 2026-10-07 — Bug hunt `206df580..HEAD` (календарі DatePicker/DateTimePicker, field-encryption.integration, verdict.sh)

Обсяг — лише зачеплені діапазоном файли. Три підозри від review перевірено запуском; дві
з трьох виявились не багами (Enter у `<form>`, зайві дії Escape поза модалкою), одна — багом
(#782). Ще два (#783, #784) знайдено пробою в браузері всередині `InvoiceCreateModal`.

## Bug #782 — [HIGH] Інтеграційний тест hard-delete-ить СПРАВЖНІ конфіги каналів розробника

**Файл:** `apps/api/src/prisma/field-encryption.integration.spec.ts:139` (`cleanup()`, стан до фіксу)
**Severity:** HIGH
**Категорія:** test-coverage (ізоляція тестових даних, втрата даних у dev-БД)

**Опис:** `TEST_CHANNEL = 'SMS'`, `LEGACY_CHANNEL = 'EMAIL'` — це значення справжнього enum
`NotificationChannel`, а не тестові маркери. `cleanup()` виконував
`DELETE FROM notification_channel_configs WHERE "branchId" = <garageBranch.findFirst()> AND channel IN ('SMS','EMAIL')`
— без жодної ознаки «рядок створив тест». `@@unique([branchId, channel])` означає, що на філії
може бути рівно один SMS-рядок, і якщо розробник налаштував SMS/EMAIL-канал, це саме його рядок.
Дефект передіснуючий (cleanup був у `beforeAll`/`afterAll`); коміт `a2a16110` додав виклик ще й у
`beforeEach`, тобто перед кожним із 6 тестів.

**Доказ (запуск):** у dev-БД вставлено пробний рядок `channel='SMS', provider='tester-probe-real-cfg'`
на першу філію → `npx vitest run src/prisma/field-encryption.integration.spec.ts` → 6 passed →
рядка в таблиці немає. Набір зелений, конфіг стерто, ключ провайдера втрачено безповоротно
(hard delete, у моделі є `deletedAt`, але його оминули raw SQL-ем).

**Очікувана поведінка:** тест не змінює і не видаляє рядки, яких сам не створив.
**Фактична поведінка:** кожен зелений прогін стирав SMS- і EMAIL-конфіги першої філії.

**Фікс:** кожен тест виконується в інтерактивній транзакції, що завжди відкочується
(`inRolledBackTx`): звільнення слотів `@@unique`, вставка тестових рядків і всі перевірки живуть
усередині неї; raw-запити йдуть через той самий tx-клієнт. У БД нічого не комітиться — навіть
якщо процес убито посеред тесту. `cleanup()`/`beforeEach`/hard-delete прибрано. Імена кейсів не
змінились (baseline без diff).

**Перевірка фіксу:** той самий пробний рядок пережив звичайний прогін і прогін із
`--sequence.shuffle`. Мутація (`toBe(PLAINTEXT_KEY)` → `toBe('MUTANT')`) валить (b) і (d) — тести
не стали вічнозеленими через обгортку.

**Статус:** [x] виправлено

## Bug #783 — [MEDIUM] Escape закриває всю модалку, якщо календар DatePickerInput відкрито кнопкою-іконкою

**Файл:** `apps/web/src/components/ui/date-picker-input.tsx:153` (стан до фіксу)
**Severity:** MEDIUM
**Категорія:** frontend

**Опис:** коміт `918f21d9` додав `onKeyDown` з `stopPropagation()` лише на `<input>`. Але календар
відкривається ще й кнопкою-іконкою (фокус лишається на ній), а всередині попапа фокус може бути
на кнопках днів, навігації місяців і «Сьогодні». У всіх цих випадках обробник не спрацьовує, і
Escape доходить до `<Modal>` (слухач на `document`). Review перевірив у браузері лише випадок
«фокус у полі» і записав у CHANGELOG «у `date-picker-input.tsx` дефекту немає».

**Доказ (браузер, логін через UI, `/invoices` → «Рахунок»):** клік по іконці календаря →
`{cal:1, dialogs:1, active:BUTTON}` → Escape → `{cal:0, dialogs:0}` — модалка закрита разом із
формою. Для шляху «фокус у полі» це не регресія відносно `206df580` (там Escape закривав модалку
завжди), але заявлений фікс покривав один шлях із кількох.

**Очікувана поведінка:** Escape з відкритим календарем закриває лише календар, де б не був фокус.
**Фактична поведінка:** при фокусі поза полем закривалась модалка-батько.

**Фікс:** Escape перехоплюється на `document` у capture-фазі зі `stopImmediatePropagation()`,
доки календар відкритий — так само, як у `DateTimePickerInput` після `21ec0513`. Enter лишився на
полі (на кнопці Enter — це клік). Після фіксу в тій самій пробі: `{cal:0, dialogs:1}`, другий
Escape закриває модалку.

**Тест:** `DatePickerInput.test.tsx` — «Escape при фокусі на кнопці-іконці…» зі справжнім
слухачем на `document` (а не React-батьком, як у наявному тесті).

**Статус:** [x] виправлено

## Bug #784 — [LOW] Після Enter/Escape клік по полю дати не відкриває календар; кнопка-іконка без назви

**Файл:** `apps/web/src/components/ui/date-picker-input.tsx:149`, `:168` (стан до фіксу)
**Severity:** LOW
**Категорія:** frontend (регресія `918f21d9`) + a11y

**Опис:** календар відкривався лише на `onFocus`. До `918f21d9` закрити його можна було тільки
кліком поза компонентом або вибором дня — в обох випадках поле втрачало фокус, тож наступний
клік знову давав `focus`. Enter/Escape створили новий стан «фокус у полі, календар закритий»:
повторний клік по полю `focus` не генерує, і календар не відкривається (лишалась тільки іконка).
Попутно: у кнопки-іконки не було доступної назви (`<button>` лише з `<svg>`), хоча вона в
tab-порядку.

**Доказ (браузер):** фокус у полі → Escape → клік по полю → `{cal:0}`. Після фіксу → `{cal:1}`.

**Фікс:** `onClick={() => setOpen(true)}` на полі; `aria-label="Відкрити календар"` на кнопці.
**Тест:** «клік по вже сфокусованому полю після Escape знову відкриває календар».

**Статус:** [x] виправлено

### Підозри review — перевірено, НЕ баги

- **Enter у `DatePickerInput` усередині `<form>` сабмітить форму?** Ні, і не міг: у `apps/web/src`
  рівно один `<form>` — на `/login`, і `DatePickerInput` там немає. У браузері: `document.forms.length`
  = 0 на `/work-orders` і на `/invoices` з відкритою `InvoiceCreateModal`; Enter у полі дати з
  відкритим і з закритим календарем → модалка лишається, жодного не-GET запиту. Відносно `206df580`
  нічого не змінилось: новий обробник не чіпає типову дію Enter ні до, ні після.
- **Escape у фільтрі списку (поза модалкою) робить щось зайве?** Ні. `/work-orders`: фокус у
  «дата від» → Escape → календар закрито, URL той самий, діалогів 0. Через `useKeyboardShortcut`
  зареєстровано лише `ctrl+k`, `alt+*`, `n`, `?` — Escape серед них немає.

### Спостереження поза обсягом — НЕ виправлялись

- `apps/api/src/prisma/tenant-guard.integration.spec.ts:138` — `guarded.workOrder.deleteMany({ where: { deletedAt: null } })`
  під `rejects`. Поки guard працює, нічого не видаляється; якщо guard колись регресує, цей «має
  кинути» тест hard-delete-не всі наряди dev-БД. Варто звузити `where` до неіснуючого id.
- `scripts/check-spec-registry.py --gate-size` на успіху друкує `0 passed (0)` (gate B повертає
  кількість знайдених монолітів, а не перевірених файлів), і `verdict.sh` каже на це «ЧИСТО» —
  хоча для turbo той самий скрипт уже трактує «0 із 0» як «нічого не запускалось».
- Детектор «Escape на одному елементі складеного віджета» дає 6 кандидатів у
  `components/ui` (`columns-dropdown`, `entity-picker-field`, `InvoiceCreateModal`,
  `PurchaseOrderCreateModal`, `saved-filters-bar`, `search-combobox`) — не перевірялись.

---

## Session 2026-10-07 — Bug hunt `986e2240..HEAD` (селектор тестів `affected-tests.py`, Playwright на :3002, гейт C «Маршрути UI»)

Метод — мутаційний: у прод-файл вноситься зміна, що ламає поведінку, ганяється ПОВНИЙ набір
пакета і команда, яку для цього файла друкує селектор; тест, що впав у повному прогоні, мусить
бути у виборі. 16 unit-мутацій (api 7, web 7, `packages/shared` 2) і 4 E2E-мутації — разом 20.
Розбіжностей — чотири (a1, s1, s2, e3), вони дали три баги (#785, #786, #787); #788 знайдено
читанням виводу, не мутацією.

## Bug #785 — [HIGH] Селектор не вибирає спек, який читає код з диска (tenant-guard-static)

**Файл:** `scripts/affected-tests.py` — `select()`, гілка api-модуля (стан до фіксу)
**Severity:** HIGH
**Категорія:** tooling / tenant isolation

**Опис:** для файла api-модуля селектор друкує `vitest related <файл> <спеки теки модуля>`.
`vitest related` іде графом імпортів. `apps/api/src/prisma/tenant-guard-static.spec.ts` сервіси
не імпортує — він обходить `modules/**/*.service.ts` через `readdirSync`/`readFileSync` і шукає
`update/delete({ where: { id } })` без `orgId`. Тобто саме той спек, що стереже tenant isolation
статично (unit-специ мокають Prisma, і A1-guard у них не виконується), у локальний вибір не
потрапляв ніколи.

**Доказ (мутація):** `vehicles.service.ts:71` — `where: { id, orgId }` → `where: { id }`.
Повний api-набір: 1 файл червоний — `src/prisma/tenant-guard-static.spec.ts`. Команда селектора
(`vitest related "src/modules/vehicles/vehicles.service.ts" "…/vehicles.service.spec.ts"`):
зелена. Агент, що працює за інструкцією «локально лише зачеплене», отримав би зелений
прогін на записі без tenant-токена (у рантаймі — HTTP 500 від guard-а).

**Фікс:** `scanning_specs()` — тести, які читають файли з диска (`readFileSync`, `readdirSync`,
`globSync`, `import … from 'fs'`, `import.meta.glob`) І шукають їх від власного розташування
(`__dirname`, `process.cwd()`, `import.meta.url`), визначаються автоматично й додаються до
вибору при зміні будь-якого не-тестового файла пакета. Перелік вручну не ведеться. Спек, що
пише й читає власний тимчасовий файл (`bank-statement-parser.service.spec.ts`, `mkdtemp`),
сканером не вважається. Після фіксу та сама мутація вбивається командою селектора.

**Тест:** `scripts/test-affected-tests.py` — «спек, що читає код з диска (статичний детектор) →
у виборі для будь-якого файлу модуля».

**Статус:** [x] виправлено (`ca1186d3`)

## Bug #786 — [MEDIUM] Тест `packages/shared` не входить ні в «повний прогін» селектора, ні в CI

**Файл:** `scripts/affected-tests.py` — `render()`/`script_checks()`; `.github/workflows/ci.yml:55`
**Severity:** MEDIUM
**Категорія:** tooling / CI

**Опис:** для `packages/shared/**` селектор каже «ПОВНИЙ ПРОГІН» і друкує три команди —
API / WEB / E2E. Власний тест пакета (`packages/shared/src/i18n/key-parity.spec.ts`, 4 кейси:
парність ключів uk↔en, порожні значення, `VALIDATION_KEYS`, плейсхолдери) у жодну з них не
входить. Докстрінг селектора посилається на CI («ганяє все завжди»), але крок «Unit tests» у
CI фільтрував лише `@sto/api` і `@sto/web` — тобто цей спек не ганявся ніде, крім ручного
`pnpm test`.

**Доказ (мутації):** (1) видалено ключ `v.email` з `messages.en.ts` → shared червоний, api
червоний (`common/pipes/validation-i18n-parity.spec.ts` перекриває цей випадок), web зелений.
(2) `{{max}}` → `{{mx}}` у `messages.en.ts` → червоний ЛИШЕ `key-parity.spec.ts`; повні api і
web — зелені. Користувач en-локалі побачив би «{{max}}» у тексті.

**Фікс:** селектор для пакета з власними тестами друкує `ІНШЕ: cd packages/<name> && npx vitest run`
(пакет без тестів команди не отримує — вона впала б із «No test files found»); у CI до кроку
«Unit tests» додано `pnpm --filter @sto/shared run test`.

**Тест:** `scripts/test-affected-tests.py` — «пакет із власними тестами (packages/shared) → його
команда у виводі повного прогону».

**Статус:** [x] виправлено (`ca1186d3`)

## Bug #787 — [HIGH] Рядок `**Маршрути UI:**` ЗАМІНЯВ виведені маршрути; ребро «E2E-спек → API» не враховувалось

**Файл:** `scripts/affected-tests.py` — `module_routes()` (`if declared: return set(declared), None`), `select()`
**Severity:** HIGH
**Категорія:** tooling / E2E selection

**Опис:** дві причини одного пропуску.
(1) Якщо в дос'є є `**Маршрути UI:**`, селектор брав РІВНО ці маршрути і не дивився, які
сторінки звертаються до URL контролерів модуля. Для `counterparties` у дос'є стоїть
`/counterparties, /vehicles` — і це сховало 12 сторінок, де контрагента вибирають у документі
(наряди, рахунки, закупівлі, календар, оплати…).
(2) E2E-спеки самі ходять в API (`fetch(`${API}/counterparties?limit=1`)`), щоб узяти
контрагента для документа, який створюють. Це ребро не проходить через жодну сторінку —
ні маршрут, ні граф імпортів web його не бачать.

**Доказ (мутація, живий API на :3000):** `counterparties.service.ts` `findAll` → `items: []`.
Повний E2E (`--retries=1`): 13 failed, 1 flaky, 54 did not run; червоні 12 спек-файлів —
client-payments, crud-calendar-slot, crud-counterparty, crud-invoice, crud-purchase-order,
detail-panel-toggle, import-wizard, invoices, purchase-orders-receive, supplier-payments,
supplier-returns, work-orders-detail. Вибір селектора: 4 спеки (counterparty-detail, crm,
crud-counterparty, vehicles) — з червоних там був ОДИН.

**Фікс:** (1) рядок дос'є тепер ДОПОВНЮЄ виведене з коду: `declared ∪ однойменна сторінка ∪
сторінки з URL контролерів` (спільні файли, як і раніше, не враховуються; до «весь E2E» не
ескалюється). (2) `specs_calling()` — не наскрізні спеки, у тексті яких є URL контролерів
зміненого модуля, йдуть у вибір незалежно від маршруту. Після фіксу всі 12 червоних файлів
(і flaky crud-work-order) — у виборі; вибір для `counterparties` виріс із 4 до 35 спеків із 50,
і це чесна ціна: модуль справді використовується майже скрізь. Для решти api-модулів вибір
змінився лише в чотирьох (bank-statements +1, vehicles +1, dashboard +3, setup +3).

**Тест:** `scripts/test-affected-tests.py` — «**Маршрути UI:** доповнює виведене з коду…» і
«спек, який сам ходить в API модуля, у виборі…».

**Контроль після фіксу (нова мутація):** `vehicles.service.ts` `findAll` → порожній список.
Повний E2E: 2 червоні файли — `vehicles.spec.ts`, `work-orders-detail.spec.ts`; обидва у виборі
(другий — лише завдяки `specs_calling()`: спек ходить на `/work-orders`, а авто бере через API).

**Статус:** [x] виправлено (`cb46d0ff`)

## Bug #788 — [LOW] Зміна api, чию сторінку відвідує лише наскрізний спек: «E2E : —» і хибна примітка

**Файл:** `scripts/affected-tests.py` — `select()`, обчислення `no_e2e`
**Severity:** LOW
**Категорія:** tooling

**Опис:** для `apps/api/src/modules/setup/setup.service.ts` селектор друкував `E2E : —` і
`УВАГА: маршрути без жодного E2E-спека: setup`. Обидва твердження хибні: `/setup` відвідують
`smoke.spec.ts` і `api-errors.spec.ts`. Причина — наскрізні спеки виключені з пошуку за
маршрутом і для зміни лише api не додаються взагалі; для сторінки без власного спека вони
лишались єдиною вартою, яку селектор не називав. Знайдено читанням виводу, НЕ мутацією: тест
`/setup` у smoke сам читає `/setup/status` і підлаштовується під відповідь, тож убити його
зміною api не вдалось.

**Фікс:** маршрут без власного спека отримує ті наскрізні спеки, які його відвідують (літерал
у `goto`); примітка «без жодного E2E-спека» лишається лише для справді непокритих. Заодно
причина «використовується на 0+ сторінках» (модуль, який кличе оболонка) замінена на
«використовується оболонкою всіх сторінок».

**Тест:** `scripts/test-affected-tests.py` — «зміна api, чию сторінку відвідує лише наскрізний
спек → він у виборі, а не «E2E : —»».

**Статус:** [x] виправлено (`cb46d0ff`)

### Таблиця мутацій (сесія `986e2240..HEAD`)

| #   | Файл (мутація)                                                             | Упало в повному прогоні                                | Усе у виборі селектора?        |
| --- | -------------------------------------------------------------------------- | ------------------------------------------------------ | ------------------------------ |
| a1  | `vehicles.service.ts` — `where: { id }` без orgId                          | `prisma/tenant-guard-static.spec.ts`                   | НІ → Bug #785                  |
| a2  | `inventory.service.ts` — throw у `resolveCostMethod`                       | 2 файли inventory (12 тестів)                          | так                            |
| a3  | `document-number.service.ts` — throw у `next()`                            | `document-number.service.spec.ts` (7)                  | так                            |
| a4  | `invoices.dto.ts` — `@Min(0.01)` → `@Min(1000000)`                         | нічого (мутант вижив)                                  | — (прогалина покриття DTO)     |
| a4b | `goods.dto.ts` — прибрано `@Transform(trimQueryValue)`                     | `goods-query.dto.spec.ts` (2)                          | так                            |
| a5  | `invoice-overdue.processor.ts` — `OVERDUE` → `PAID`                        | `invoice-overdue.processor.spec.ts` (1)                | так                            |
| a6  | `email.provider.ts` — `sendMail` → `sendMailX` (ізольований проєкт vitest) | `email.provider.spec.ts` (3)                           | так                            |
| s1  | `packages/shared` `messages.en.ts` — видалено ключ                         | shared key-parity (2) + api validation-i18n-parity (2) | НІ (shared-спек) → Bug #786    |
| s2  | `packages/shared` `messages.en.ts` — `{{max}}` → `{{mx}}`                  | лише shared key-parity (1)                             | НІ → Bug #786                  |
| w1  | `lib/format.ts` — `fmtMoney` → `'MUT'`                                     | 4 файли (6 тестів)                                     | так                            |
| w2  | `hooks/api/useInvoices.ts` — URL transition                                | `useInvoices.test.tsx` (1)                             | так                            |
| w3  | `components/ui/button.tsx` — `{children}` → `{null}`                       | 24 файли (94 тести)                                    | так (1 файл у виборі не впав)  |
| w4  | `invoices/page.tsx` — текст кнопки                                         | нічого (unit-тесту сторінки немає)                     | — (ловить E2E, див. e1)        |
| w5  | `InvoiceCreateModal.tsx` — текст кнопки                                    | `DocumentCreateModals.test.tsx` (2)                    | так                            |
| w6  | `work-orders/[id]/InvoiceSection.tsx` — сума                               | `InvoiceSection.test.tsx` (1)                          | так (шлях із `[id]` і `(app)`) |
| w7  | `payroll/page.tsx` — ранній return                                         | 2 файли payroll (13)                                   | так                            |
| e1  | E2E: `invoices/page.tsx` — текст кнопки «Рахунок»                          | `crud-invoice`, `invoices`                             | так                            |
| e2  | E2E: `StockDocumentCreateModal.tsx` — «Створити документ»                  | `stock-documents`                                      | так                            |
| e3  | E2E: `counterparties.service.ts` — `findAll` → `[]` (живий API)            | 12 спек-файлів                                         | НІ (1 з 12) → Bug #787         |
| e4  | E2E: `vehicles.service.ts` — `findAll` → `[]` (після фіксу #787)           | `vehicles`, `work-orders-detail`                       | так                            |

w3: `QrPaymentModal.test.tsx` упав у повному прогоні й пройшов у вибраному (файл у виборі був) —
недетермінований під мутацією, не пропуск селектора.

### Спостереження поза обсягом — НЕ виправлялись

- **Мутант a4 вижив:** `@Min` на `CreateInvoiceDto.amount` не стереже жоден тест (повний api-набір зелений
  при `@Min(1000000)`).
- **w4:** у `invoices/page.tsx` немає unit-тесту — зміну тексту кнопки ловить лише E2E.
- **Гейт C і селектор мовчки відкидають маршрут із великою літерою** (`/Inventory` у `**Маршрути UI:**`):
  регекс `[a-z0-9-]+` його не бачить, рядок просто стає коротшим.
- **Видалений web-файл:** селектор не знаходить його в графі (файла вже немає) і друкує «не досягає
  жодної сторінки»; тести, що його імпортували, у вибір не йдуть. Ловить `tsc`, не селектор.
- **E2E-спек → API лише для модуля зміненого файла.** Для модулів-споживачів (ті, що імпортують
  змінений сервіс) правило `specs_calling()` не застосовується — свідомо, інакше зміна
  `settings.service.ts` давала б майже весь suite. Мутацією не перевірено.

---

## Session 2026-10-07 — Bug hunt `997cbdbb..HEAD` (розкладання скілів на ядро/секції/журнал, `check-skill-size.py`)

Продукт-код у діапазоні не мінявся. Обсяг: гейт розміру скілів як програма, правило селектора
для `.claude/skills/**`, придатність структури `sto-tester` на трьох уявних змінах, дослівність переносу.

## Bug #789 — [LOW] `check-skill-size.py`: вердикт залежав від ОС (регістр розширення, CRLF)

**Файл:** `scripts/check-skill-size.py:36` (`kb`), `:53` (обхід файлів)
**Severity:** LOW
**Категорія:** test-coverage

**Опис:** (1) `glob('**/*.md')` на Linux чутливий до регістру: файл `big.MD` гейт бачив на Windows
і пропускав у CI на ubuntu — хибне «зелено» саме там, де гейт обов'язковий. (2) Розмір брався з диска:
checkout із `core.autocrlf=true` додає байт на рядок (+2–3%), тож файл біля межі був би «понад ліміт»
локально і «в нормі» в CI. (3) Повідомлення для файла на 1 байт понад межу: «36 КБ (ліміт 36)».
**Очікувана поведінка:** однаковий вердикт на Windows і в CI для того самого вмісту.
**Фактична поведінка:** відтворено в тимчасовій копії `.claude/skills`: `.MD` 488 КБ — failed на
Windows; на Linux `glob` його не повертає. Реальних файлів у «плаваючій» зоні зараз немає
(найближчий — `sto-web/SKILL.md`: 94.3% ліміту як LF, 96.2% як CRLF).
**Статус:** [x] виправлено — обхід через `os.walk` + `lower().endswith('.md')`, розмір без CR, `%.2f`. Коміт `dd33a29f`.

## Bug #790 — [LOW] sto-tester: шість заголовків у переліках не давали обрати пункт за diff-ом

**Файл:** `.claude/skills/sto-tester/sections/s1-1-backend-logic.md`, `sections/s1-4-security.md`
**Severity:** LOW
**Категорія:** test-coverage

**Опис:** за заголовком пункт не обирався, а за повним текстом стосується зміни: `T1.1-019` («X налаштовано?» —
X не названо; текст про фіскального провайдера/платіжний шлюз/канал сповіщень), `T1.1-025` («Dead-feature
integration audit» — текст про сервіс із queue/processor, який не викликають payments/invoices), `T1.1-031`
(«довідниковий запис» — payment-method/tax-rate/template), `T1.1-033` («Soft string FK» — `paymentMethodCode`,
`eventType`), `T1.1-058` (`job.data`, DLQ), `T1.4-002` (єдине місце з правилом «external service → черга
attempts ≥ 10 + backoff» сховане під «Public endpoint double-strict audit»).
**Очікувана поведінка:** заголовка досить, щоб вирішити, чи діставати повний текст.
**Фактична поведінка:** для `payments.service.ts` і `sms.processor.ts` ці пункти лишались би непрочитаними.
**Статус:** [x] виправлено — уточнено заголовки в `sections/`; тексти в `journal/` не змінювались.

## Bug #791 — [LOW] sto-tester: матриця ядра не веде до частини потрібних пунктів

**Файл:** `.claude/skills/sto-tester/SKILL.md` (матриця AUTO, таблиця дос'є), `sections/s1-3-frontend.md`
**Severity:** LOW
**Категорія:** test-coverage

**Опис:** (1) для `page.tsx`/хука матриця дає лише §1.3, а 12 фронтенд-пунктів лежать у §1.1/§1.2
(`T1.1-011/012/021/037/039/040`, `T1.2-013/015/018/019/020/021`); (2) для BullMQ-процесора матриця дає
§1.1+§1.2, а правило про чергу/retry — у §1.4; (3) таблиця «ключові слова → дос'є» не знає `payments`,
`cash`, `supplier-payment`, `bank-statements`, `loyalty`, `payroll`, хоча дос'є існують.
**Очікувана поведінка:** матриця приводить до всіх пунктів, що стосуються типу зміни.
**Фактична поведінка:** розташування пунктів успадковане від монолітного файла, де секції читались підряд.
**Статус:** [x] виправлено — перехресна примітка на початку `s1-3`, «+ §1.4» у рядку процесора, рядок
«інший модуль» у таблиці дос'є. Пункти між секціями не переносились.

## Bug #792 — [LOW] sto-tester: у трьох пунктів продовження лишилось у переліку, а не в журналі

**Файл:** `.claude/skills/sto-tester/journal/details-1-3.md` (`T1.3-049`), `journal/details-1-5.md` (`T1.5-008`, `T1.5-013`)
**Severity:** LOW
**Категорія:** test-coverage

**Опис:** блок коду й абзац після нього (детектор, спосіб перевірки) стоять у `sections/` під заголовком
пункту, а в `journal/` їх немає: `awk` з початку переліку для `T1.3-049` повертає текст, що обривається на
«Кандидати:». Знання не втрачено і до сусіднього пункту воно не поїхало (порядок збережено), але обіцянка
«повний текст — у journal» для 3 зі 180 пунктів не виконується.
**Очікувана поведінка:** продовження пункту — разом із його повним текстом.
**Фактична поведінка:** продовження видно лише тому, хто читає перелік.
**Статус:** [x] виправлено частково — у заголовках трьох пунктів сказано, що детектор стоїть під пунктом;
`journal/` свідомо не чіпався (обмеження сесії). Перенос блоків у журнал — окреме рішення.

---

## Session 2026-10-07 — Bug hunt `6319d3ec..HEAD` (BR-WO-001: акт переводить наряд у INVOICED через FSM + CAS)

Продукт-код діапазону: `work-order-status.ts` (новий хелпер), `completion-acts.service.ts`, `.controller.ts`.
Обсяг після review: живий діагноз нумерації актів, гонка на живій dev-БД, підписання акта для
скасованого наряду, покриття нового коду. Тимчасові рядки з dev-БД прибрано (звірка `count(*)` усіх
таблиць до і після — без різниці; лічильник `INVOICE` повернуто на попереднє значення).

## Bug #793 — [HIGH] Скасування акта перезаписувало щойно підписаний акт (гонка `cancel()` × `sign()`)

**Файл:** `apps/api/src/modules/completion-acts/completion-acts.service.ts:266` (`cancel`)
**Severity:** HIGH
**Категорія:** business-logic

**Опис:** `cancel()` читав статус (`findFirst`), перевіряв «не SIGNED» і писав `update({ where: { id, orgId } })`
без предиката на статус. Коментар у коді стверджував «race-safe». `sign()`, що закомітився між читанням і
записом, мовчки перезаписувався. Код поза діапазоном (не чіпався BR-WO-001), знайдено тим самим стендом гонки.
**Очікувана поведінка:** рівно один переможець: або акт SIGNED (скасування → 400 «Підписаний акт не можна
скасувати»), або акт CANCELLED (підписання → 400).
**Фактична поведінка:** відтворено на живій dev-БД — пари запитів `PATCH …/sign` + `DELETE …/:id` зі зсувом
0–20 мс: у 6 із 40 обидва повернули успіх (200 і 204), підсумок: акт `CANCELLED`, наряд `INVOICED`, рахунок
виставлено. Підписаний юридичний документ зникає зі списку (`findAll` ховає CANCELLED), а для наряду можна
створити другий акт.
**Статус:** [x] виправлено — CAS `updateMany` з `status: { not: SIGNED }` у `where`, 0 рядків → 400. Після
виправлення той самий стенд: 0 порушень із 40. Три unit-тести, мутації «ігнорувати count=0» і «прибрати
предикат» вбиті. Коміт `f62f3b70`.

## Bug #794 — [CRITICAL] Нумерація документів: `COMPLETION_ACT` не має конфігурації ніде; `/setup/init` створює 8 типів із 13

> **ВИПРАВЛЕНО 2026-10-07.** `/setup/init` бере типи з `document-number-defaults.ts` —
> `Record<DocumentType, …>`, тож новий тип enum не скомпілюється без рядка там. Міграція
> `20261007120000_backfill_missing_document_number_configs` додає п'ять відсутніх типів наявним
> організаціям (ідемпотентно, наявні префікси й лічильники не чіпає); seed отримав
> `COMPLETION_ACT` («АВР»). На dev-БД міграцію застосовано: 13 типів із 13.
> НЕ перевірено: чиста інсталяція через інсталятор і створення акта через UI.

**Файл:** `packages/database/prisma/seed.ts:162` (`docConfigs`), `apps/api/src/modules/setup/setup.service.ts:89` (`docTypes`),
`packages/database/prisma/migrations/` (немає backfill для двох типів)
**Severity:** CRITICAL
**Категорія:** business-logic

**Опис:** `DocumentNumberService.next()` кидає 404, якщо для пари (org, тип) немає рядка `document_number_configs`.
Рядки створюють три місця, і вони розійшлися з enum `DocumentType` (13 значень):

| Тип                      | `seed.ts` (dev) | `/setup/init` (чиста інсталяція) | backfill-міграція              | Хто кличе `next()`                              |
| ------------------------ | --------------- | -------------------------------- | ------------------------------ | ----------------------------------------------- |
| `COMPLETION_ACT`         | немає           | немає                            | немає                          | `completion-acts.service.ts:165`                |
| `COUNTERPARTY_AGREEMENT` | є               | немає                            | немає                          | `counterparties.service.ts:219`, `:652`         |
| `SUPPLIER_RETURN`        | є               | немає                            | `20260615120100` (існуючі org) | `supplier-returns.service.ts:177`               |
| `GOOD_INTERNAL_CODE`     | є               | немає                            | `20260619140001` (існуючі org) | `goods.service.ts:192` — кожне створення товару |
| `SUPPLIER_PAYMENT`       | є               | немає                            | `20260703100001` (існуючі org) | `supplier-payments.service.ts:609`              |

Решта 8 типів є всюди. `RECONCILIATION_ACT` конфіг має, але `next()` для нього ніхто не кличе.

**Очікувана поведінка:** кожен тип, для якого код кличе `next()`, має конфіг у кожній org — і в dev, і після
`/setup/init`, і в org, що існувала до появи типу.
**Фактична поведінка:**

- **dev-БД (перевірено запуском):** у `document_number_configs` 12 типів, бракує лише `COMPLETION_ACT`.
  `POST /api/v1/completion-acts/from-work-order/7299ff2b-…` (наряд COMPLETED без акта) → `404 «Конфігурацію
нумерації для "COMPLETION_ACT" не знайдено»`. У таблиці `completion_acts` 0 рядків за весь час — акт не
  створювався жодного разу, тобто `sign()` (і весь BR-WO-001) через UI недосяжний.
- **чиста інсталяція (за кодом, не запуском):** `installer/scripts/First-Run.ps1` виконує лише
  `prisma migrate deploy` (seed свідомо вимкнено, H-1). Backfill-міграції відпрацьовують на порожній
  `organisations` і нічого не вставляють; org створює `/setup/init` уже після них — із 8 типами. Бракує всіх
  п'яти: не створюються товар (будь-який), контрагент типу SUPPLIER/BOTH і договір, повернення постачальнику,
  оплата постачальнику, акт виконаних робіт.
- **org, що існувала до міграцій:** три типи отримала backfill-ом; `COMPLETION_ACT` і `COUNTERPARTY_AGREEMENT` — ні.
- UI налаштувань не рятує: `PATCH /settings/document-numbers/:type` лише оновлює наявний рядок.
- `setup.service.spec.ts:51` мокає `createMany` з `count: 8` — перелік типів не звіряється з enum.
- Побіжно: префікси в `seed.ts` і `/setup/init` різні (`НРД`/`НЗ`, `РАХ`/`РФ`, `ЗАМ`/`ПО`, …).

Пункт чекліста `T1.1-060` цей клас описує (Bug #533), але перевіряє лише появу нового значення enum у diff-і —
старі пропуски він не знаходить.
**Статус:** [x] виправлено `ecce3220` (позначено 2026-10-22): backfill-міграція
`20261007120000_backfill_missing_document_number_configs`, `seed.ts` має `COMPLETION_ACT` («АВР»),
`/setup/init` створює всі типи з `DOCUMENT_NUMBER_DEFAULTS` (`setup.service.spec.ts`).

## Bug #795 — [MEDIUM] Акт підписується для вже скасованого наряду (правила немає, рішення за власником)

> **ВИПРАВЛЕНО 2026-10-07** за рішенням власника — обидва запобіжники (BR-WO-006):
> `WorkOrdersService.transition()` при переході в `CANCELLED` скасовує чернетки актів наряду в
> тій самій транзакції; `CompletionActsService.sign()` для скасованого наряду кидає 400
> «Наряд скасовано — акт підписати не можна». Наряд у `INVOICED`/`PAID`/`ARCHIVED` підпис
> дозволяє. Обидві гілки вбиті мутаціями. Наживо не перевірено.

**Файл:** `apps/api/src/modules/completion-acts/completion-acts.service.ts:184` (`sign`)
**Severity:** MEDIUM
**Категорія:** business-logic

**Опис:** `sign()` дивиться на статус наряду лише щоб вирішити, чи робити перехід COMPLETED→INVOICED. Акт,
створений поки наряд був COMPLETED, лишається DRAFT після `COMPLETED→CANCELLED` (скасування повертає запчастини
і сторнує борг, актів не чіпає) — і підписується. Після BR-WO-001 це ще й природне продовження гонки: програвший
`sign()` дістає «Статус наряду змінився — повторіть дію», а повтор підписує акт уже скасованого наряду.
**Очікувана поведінка:** не визначена — бізнес-правила немає.
**Фактична поведінка** (зафіксовано unit-тестом «наряд уже CANCELLED → акт усе одно стає SIGNED…», мутаційно
доведено): акт `SIGNED`; статус наряду не чіпається; події переходу немає; авто-рахунок відхилено
(`err.invoice.onlyCompletedInvoiceable`) і проковтнуто у `logger.warn` — користувач бачить успіх.
Що лишається неузгодженим:

- грошей і складу це не зачіпає: рахунку немає, борг уже сторновано, запчастини повернуто;
- лишається юридичний документ «роботи виконано й прийнято» для наряду, якого за обліком не було;
- стан незворотний через API: підписаний акт не скасовується (`signedNotCancelable`), зняти підпис нічим;
- за кодом (не запуском): CANCELLED-наряд можна видалити (`DELETABLE_STATUSES`), `remove()` актів не перевіряє —
  підписаний акт лишиться активним при soft-deleted наряді.

**Статус:** [x] виправлено `1e888c82` (позначено 2026-10-22): BR-WO-006 — акт скасованого наряду не
підписується (`err.completionAct.workOrderCancelled`), скасування наряду гасить чернетки актів.

## Bug #796 — [MEDIUM] Гілки нового коду BR-WO-001 без тесту

**Файл:** `apps/api/src/modules/completion-acts/completion-acts.service.spec.ts`, `apps/api/src/modules/work-orders/work-order-status.spec.ts`
**Severity:** MEDIUM
**Категорія:** test-coverage

**Опис:** мутації, які до цієї сесії не валили жодного тесту:

- емісія події лише за наявності `userId` (гейт перенесено з хендлера в сервіс);
- емісія всередині транзакції, до коміту (подія й аудит про перехід, який відкотився);
- контролер не передає `user.id` → перехід COMPLETED→INVOICED лишається без запису аудиту;
- дозволена ціль хелпера (`PAID`, `ARCHIVED`, …) помилково позначена як «має side-effects» — тести тримали
  лише `COMPLETED→INVOICED` і три заборонені цілі.

**Очікувана поведінка:** кожна з цих мутацій валить тест.
**Фактична поведінка:** усі виживали.
**Статус:** [x] виправлено — 5 кейсів у спеці акта (подія без `userId`; коміт не відбувся; довільний збій
авто-рахунку; контролер; поточна поведінка Bug #795) і матриця `from × to` у спеці хелпера. Мутації M1–M4, M7,
M8 вбиті. Гілка `act.workOrder` = null тестом не покрита свідомо: зв'язок у схемі обов'язковий
(`workOrderId` NOT NULL + FK), стан недосяжний. Коміт `f62f3b70`.

## Bug #797 — [LOW] E2E «FSM кнопки відповідають статусу наряду» падав, коли паралельний тест видаляв той самий наряд

**Файл:** `apps/web/e2e/crud-work-order.spec.ts:146` (`gotoFirstWoDetail`), `:191`
**Severity:** LOW
**Категорія:** test-coverage

**Опис:** хелпер брав найновіший наряд (`?limit=1`), а CRUD-тест того самого файла в паралельному воркері саме
створює і видаляє найновіший. Між запитом id і відкриттям картки наряд зникав. Окремо: регекс статус-бейджа не
знав «Призупинено» і «Скасовано» — на такому наряді тест упав би вже стабільно.
**Очікувана поведінка:** тест не залежить від рядка, який паралельно видаляє сусід.
**Фактична поведінка:** у прогоні 15 спеків селектора — 1 flaky: перша спроба «Наряд не знайдено»
(`error-context.md`), retry зелений. До змін діапазону стосунку не має.
**Статус:** [x] виправлено — хелпер бере останній із двадцяти найновіших, регекс доповнено. Саму гонку не
відтворював (вона залежить від розкладу воркерів): після правки три спеки нарядів з `--repeat-each=2` — 52 passed,
0 flaky; це перевірка «не зламав», а не доказ, що flake зник.

---

## Session 2026-10-07 — Bug hunt `98822531..HEAD` (історія пробігу авто: `GET /vehicles/:id/mileage`, секція в картці)

Перевірено живий endpoint на dev-БД (тимчасові авто й наряди, створені через API і прибрані soft delete),
секцію в браузері на :3002 (світла/темна тема, 360 px, порожній стан, помилка з «Повторити»), свіжість кешу.
У dev-БД до сесії не було жодного наряду з пробігом — усі 19 авто віддавали `[]`, тож реальні дані фічу не вправляли.

## Bug #798 — [MEDIUM] Наряд, відкритий того ж дня після завершеного, робить завершений «відкатом пробігу»

**Файл:** `apps/api/src/modules/vehicles/vehicles.service.ts:216` (ключ сортування) і `:222` (порівняння)
**Severity:** MEDIUM
**Категорія:** business-logic

**Опис:** Дата запису — `completedAt ?? documentDate`. `completedAt` — момент, а `documentDate` — `@db.Date`,
тобто дата без часу; Prisma віддає її як опівніч UTC. Сортування порівнювало їх як мітки часу, тому незавершений
наряд завжди ставав на 00:00Z свого дня — раніше за будь-який наряд, завершений того ж дня.
**Як відтворити (зроблено на живому API):** авто без історії → наряд №1091: `inMileage 50000`, робота,
`outMileage 50100`, перехід до `COMPLETED` (completedAt `2026-10-07T17:23:57Z`) → того ж дня новий наряд №1092 з
`inMileage 50200`, лишити чернеткою → `GET /vehicles/:id/mileage`.
**Очікувана поведінка:** №1091 (50 100), №1092 (50 200), відкатів немає.
**Фактична поведінка:** №1092 (50 200, дата `…T00:00:00Z`), потім №1091 (50 100) з `isRollback: true`; у картці
авто — жовтий рядок «Пробіг менший за попередній» і приріст «−100» на справному авто.
**Статус:** [x] виправлено — записи впорядковуються за календарним днем за Києвом (`kyivYmd(completedAt)` /
дата `documentDate`), у межах дня — за номером наряду (як і було сказано в BR-VEH-002 для «рівної дати»).
BR-VEH-002 у `docs/objects/vehicle.md` уточнено. Наслідок для графіка: `date` у межах одного дня тепер може не
зростати, тож `MileageChart` не дає X спадати (інакше лінія йшла б справа наліво). Регресія: два кейси в
`vehicles.mileage-history.spec.ts` (обидва червоні на старому коді; другий червоний і на мутації «день UTC
замість київського») + кейс у `MileageChart.test.tsx`. Після фіксу той самий сценарій на живому API дає
№1091, №1092 без відкатів.
**Рішення, яке варто знати власнику:** у межах одного дня порядок тепер за номером наряду, а не за часом
завершення — два наряди, ЗАВЕРШЕНІ одного дня, теж ідуть за номером. Інший варіант (час створення наряду)
точніший, але це вже нове правило, а не уточнення наявного.

## Bug #799 — [LOW] Після виправлення пробігу в картці наряду картка авто до 60 с показує стару історію

**Файл:** `apps/web/src/hooks/api/useVehicleMileage.ts:15` (`staleTime: 60_000`)
**Severity:** LOW
**Категорія:** frontend

**Опис:** Кеш `vehicleMileageKeys` скидався лише через `invalidateWorkOrderSideEffects`, тобто на перехід статусу
й видалення наряду. Збереження реквізитів у картці наряду (`saveEdit`: `inMileage`, `documentDate`) і створення
наряду (три місця з `CreateWorkOrderModal`) цього кешу не чіпають, а ще є планшет механіка й інші користувачі.
**Як відтворити (зроблено в браузері):** картка авто з рядком-відкатом (99 000) → клік по номеру наряду в
таблиці історії → виправити пробіг на 100 900 (PATCH 200) → «Назад».
**Очікувана поведінка:** рядок показує 100 900 без попередження.
**Фактична поведінка:** «99 000 · Пробіг менший за попередній · −1 800» ще до хвилини — тобто саме той шлях,
який секція підказує («побачив відкат → відкрив наряд → виправив»), завершувався старим попередженням.
**Статус:** [x] виправлено — `staleTime: 0`: історія перечитується на кожне відкриття картки (решта картки й
так вантажиться заново), `gcTime` лишено, тому скелетон при поверненні не блимає. Точкова інвалідація в
`saveEdit` закрила б одне місце з п'яти, тому обрано один фікс у хуку. Регресія: кейс у
`useVehicleMileage.test.tsx` (червоний на `60_000`). Після фіксу зворотний сценарій у браузері (100 900 → 99 000)
показує відкат одразу після повернення.

## Bug #800 — [MEDIUM] Ролі, `ParseUUIDPipe` і дві гілки правил нового endpoint-а без тесту

**Файл:** `apps/api/src/modules/vehicles/vehicles.controller.ts:100`, `apps/api/src/modules/vehicles/vehicles.mileage-history.spec.ts`
**Severity:** MEDIUM
**Категорія:** test-coverage

**Опис:** (1) contract-спеку контролера не було: заміна `MECHANIC` на `STOREKEEPER` у `@Roles` або зняття
`ParseUUIDPipe` лишали всі тести зеленими. (2) BR-VEH-003 на межі обрізання BR-VEH-005: чи лишається
`isRollback` у першого запису вікна, коли його попередника відрізано, — код це робить, тест не перевіряв.
(3) BR-VEH-004 «той самий текст, що в `GET /vehicles/:id`» — перевірявся лише клас винятку.
**Очікувана поведінка:** кожне з трьох ловиться тестом.
**Фактична поведінка:** не ловилося жодне.
**Статус:** [x] виправлено — `vehicles.contract.spec.ts` (15 кейсів, `RolesGuard` справжній: 4 ролі → 200,
STOREKEEPER/ACCOUNTANT/XLSX_MANAGER/CLIENT → 403, не-UUID → 400, 404 з текстом сервісу; мутації ролі й pipe
валять 5 кейсів) + 3 кейси в `vehicles.mileage-history.spec.ts`. Реєстр дос'є і `test-baseline.json` оновлено.
Живі 403 для ролей не перевірялись: у сесії E2E є лише адміністратор.

---

## Session 2026-10-08 — Bug hunt `28f93ad0..HEAD` (захід «борг специфікацій»: живі перевірки шести змін поведінки)

Перевірялось наживо через API (`127.0.0.1:3000`, сесія E2E-suite) і в браузері (`:3002`): BR-CP-001,
Bug #795 / BR-WO-006 (зокрема одночасність «підписати ‖ скасувати»), послідовне проведення рядків
складського документа, графік ТО видаленого авто, пошук робіт із trgm-індексом. Тестові дані — префікс
`TESTERDEBT`.

## Bug #801 — [MEDIUM] Складський документ на 500 рядків не проводиться: транзакція впирається у фіксовані 15 с

**Файл:** `apps/api/src/modules/stock-documents/stock-documents.service.ts:500` (до фіксу — `{ timeout: 15_000 }`)
**Severity:** MEDIUM
**Категорія:** business-logic

**Опис:** DTO пропускає до 500 рядків (`@ArrayMaxSize(500)`), рядки проводяться послідовно (BR-SDOC-004), а
бюджет транзакції проведення був фіксований — 15 с. `TRANSFER` робить два рухи на рядок і на dev-БД коштує
≈ 28 мс/рядок на чистих товарах; що більше партій накопичив товар, то дорожче списання FIFO.
**Як відтворити (зроблено на живому API, заміри через `127.0.0.1`):** 10 товарів, документи по 500 рядків
(по 50 рядків на товар). Перший прохід: `OPENING_BALANCE` 8,6 с, `TRANSFER` **14,3 с**, `WRITEOFF` 6,3 с — усі 201. Другий прохід на тих самих товарах (у кожного вже є історія партій): `TRANSFER` →
**500 «Внутрішня помилка сервера» через 15,1 с**, документ лишився `DRAFT`, усі рухи відкочено.
Документи на 250 рядків проходять із запасом: 4,5 с / 7,0 с / 3,2 с.
**Очікувана поведінка:** документ, який пройшов валідацію, проводиться.
**Фактична поведінка:** на межі розміру — 500 без пояснення; користувач мусить сам здогадатись розбити документ.
**Чи це регресія заходу:** ні за швидкістю (стара версія з `Promise.all` на тому самому наборі дала
`OPENING_BALANCE` 6,9 с — того самого порядку), але стара версія такий `TRANSFER` не проводила взагалі:
400 «Партію змінено іншою транзакцією» — саме те, що виправив `b1abe415`. Тобто великий документ з
повторами товару став можливим лише в цьому заході, і ліміт 15 с виявився наступною стіною.
**Статус:** [x] виправлено — `confirmTxTimeoutMs(n) = max(15 с, n × 120 мс)` (×4 від заміряного; 500 рядків →
60 с), правило `BR-SDOC-008` у дос'є. Регресія: 6 кейсів у `stock-documents.receipt-type.spec.ts` (п'ять
значень функції + «`$transaction` отримує таймаут із кількості рядків»; повернення `15_000` валить кейс).
Після фіксу той самий документ-чернетка проведено наживо: 201 за 15,0 с, далі `WRITEOFF` 500 рядків 6,3 с,
залишок по всіх десяти товарах 0.

## Bug #802 — [LOW] `PATCH /maintenance-schedules/:id` для графіка видаленого авто відповідає 200 із даними

**Файл:** `apps/api/src/modules/maintenance-schedules/maintenance-schedules.service.ts:120`
**Severity:** LOW
**Категорія:** business-logic

**Опис:** `8a2ec1dd` додав `vehicle: { deletedAt: null }` у `findOne` (BR-MAINT-005), але читання-guard у
`update` лишилось без цього фільтра. Той самий id: GET — 404, PATCH — 200 і повний DTO графіка.
**Як відтворити (зроблено на живому API):** авто → графік ТО → `DELETE /vehicles/:id` →
`GET /maintenance-schedules/:id` дає 404 «Графік ТО не знайдено», а `PATCH` з `{ intervalDays: 90 }` — 200.
**Очікувана поведінка:** PATCH → 404, як і GET.
**Фактична поведінка:** 200, запис змінено, у відповіді — дані графіка, якого «не існує».
**Статус:** [x] виправлено — той самий фільтр у guard-і `update`; `remove` свідомо без нього (графік
видаленого авто можна прибрати). Регресія: кейс у `maintenance-schedules.service.spec.ts` (без фільтра
червоний). Наживо після фіксу: PATCH живого авто 200, видаленого — 404. SMS-нагадування зачеплені не були:
`followup.processor.ts:129` відсіює видалене авто сам.

## Bug #803 — [LOW] Нестабільний тест шифрування: секрет `'r1'` шукається підрядком у випадковому шифротексті

**Файл:** `apps/api/src/prisma/field-encryption.extension.spec.ts:281` (тест із `bd9dc696`)
**Severity:** LOW
**Категорія:** test-coverage

**Опис:** кейс `upsertConfig FISCAL/checkbox` перевіряв «секрету немає в параметрах SQL» через
`args.filter(a => a.includes(secret))` по ВСІХ параметрах, включно із шифротекстом. Шифротекст —
випадковий base64 довжиною близько 110 символів, а один із «секретів» — `cashRegisterId: 'r1'` (два
символи з алфавіту base64). Збіг трапляється приблизно у 2–3% прогонів.
**Як відтворено:** повний прогін api — `1 failed | 3697 passed`: «секрет r1 у параметрах SQL: expected
[ 'enc:v1:…z20OTNj5P0y8nSsBRK72fA449PF93Ot3or1imm4t…' ] to deeply equal []» — у шифротексті є `r1`.
Наступні прогони того самого коду зелені.
**Очікувана поведінка:** тест падає лише на справжній витік.
**Фактична поведінка:** випадкове падіння без витоку — червоний CI на чужому коміті.
**Статус:** [x] виправлено — відкритий текст шукається лише серед параметрів БЕЗ префікса шифротексту;
сам шифротекст, як і раніше, перевіряється розшифруванням. Мутація «шифрування вимкнено»
(`prisma.service.ts:134`) валить усі п'ять кейсів `upsertConfig` — сторож не ослаб.

---

## Session 2026-10-08 — Bug hunt `832d749d..HEAD` (грошові модулі: звіти, онлайн-оплата, платник рахунку, акт звірки, зарплата — живі перевірки)

Жива перевірка через API й UI (`:3002`), дані з префіксом `TESTERMONEY`. Правила BR-RPT-022,
BR-PAY-016, BR-SETL-011, BR-PAYR-001/006/015 наживо підтверджено. Знайдено три дефекти.

## Bug #804 — [CRITICAL] Онлайн-оплата: опитування шлюзу обривається після першого запиту — оплачений QR не стає платежем

**Файл:** `apps/api/src/modules/payments/payment-polling.processor.ts:213-236` (`enqueueNextPoll`) і `:330-341` (повтор finalize)
**Severity:** CRITICAL
**Категорія:** business-logic

**Опис:** опитування — це self-re-enqueue: задача сама ставить наступну. Наступна ставилась під ТИМ
САМИМ `jobId` (`payment-poll-<намір>`), що й поточна. BullMQ мовчки відкидає `add` з id задачі, яка
ще існує, а активна задача існує до завершення `process`. Тобто наступне опитування не ставилось
ніколи — ні після «pending», ні після збою шлюзу (BR-PAY-007 із `bb250a77`/`9cec93f1`), ні повтор
finalize. Намір опитувався рівно один раз, через 5 с після створення QR; клієнт, що заплатив
пізніше, лишав намір `PENDING` назавжди — гроші в шлюзі є, платежу й проводки немає.
Unit-спек цього не бачив: черга замокана, а асерти прямо вимагали той самий `jobId`.
**Як відтворено:** (1) ізольована черга на dev-Redis, BullMQ 5.81.4: задача ставить наступну під
своїм `jobId` — виконано 1 крок із 5, `add` повернув об'єкт задачі без помилки. (2) Новий
інтеграційний спек зі справжньою чергою і справжнім процесором на старому коді: «expected getStatus
to be called 5 times, but got 1 times». Наживо через шлюз не відтворювалось: еквайринг у dev-БД не
налаштовано, а SSRF-guard не пускає `apiUrl` на локальний макет.
**Очікувана поведінка:** поки намір `PENDING`, кожен крок ставить наступний; оплата доходить до платежу.
**Фактична поведінка:** одне опитування — і тиша.
**Статус:** [x] виправлено — `jobId` наступного кроку унікальний і детермінований
(`payment-poll-<намір>-p<крок>` / `-f<спроба>`); дубль того самого кроку, як і раніше, зливається.
Регресія: `payment-polling.queue.integration.spec.ts` (живий Redis: 2 збої + 2 «pending» + «paid» →
5 звернень до шлюзу, намір `PAID`, платіж один) і оновлені асерти `jobId` в unit-спеку. Мутація
«спільний jobId» валить 5 кейсів (4 unit + інтеграційний).
**Той самий дефект поза цими змінами (не виправлено, лише зафіксовано):**
`purchase-orders/delivery/nova-poshta-polling.processor.ts:155` — трекінг Нової пошти ставить
наступне опитування під `np-poll-<замовлення>`, id активної задачі.

## Bug #805 — [MEDIUM] E2E зарплати суперечить правилу «наряд — в одну відомість» і назавжди забирає наряди бази

**Файл:** `apps/web/e2e/payroll.spec.ts:87-240`
**Severity:** MEDIUM
**Категорія:** test-coverage

**Опис:** три дефекти одного спеку, що проявились після BR-PAYR-015 (`493dca34`).
(1) Тест життєвого циклу розраховує й ВИПЛАЧУЄ відомість за 2020–2030. Виплачену відомість видалити
не можна, а наряд тепер входить лише в одну — кожен прогін назавжди забирав усі ще не нараховані
наряди бази у тестову виплату. (2) Тест drill-down одразу після цього створює другу відомість за той
самий діапазон і вимагає в ній розшифровку по нарядах («seed завжди має завершені наряди») — нарядів
уже немає, усі в першій. На чистій базі CI seed нарядів узагалі не створює. (3) Прибирання в
`afterAll` не працювало: токен читався із `sessionStorage` одразу після `goto`, до гідрації, `expect`
падав, помилку ковтав `.catch(() => {})`. У dev-БД накопичилось 66 розрахованих `[e2e]`-відомостей
за 2020–2030, і кожна тепер тримала б наряди.
**Як відтворено:** через API на dev-БД: відомість A за 2020–2030 → розрахунок (3 рядки, розшифровка
є); відомість B за той самий діапазон → розрахунок: 1 рядок (окладник), `hasWo = false` — умова
тесту drill-down. Обидві видалено.
**Очікувана поведінка:** спек зелений за чинного правила і не лишає в базі відомостей, що тримають наряди.
**Фактична поведінка:** drill-down червоний; після кожного прогону наряди бази замкнені у виплаченій
тестовій відомості.
**Статус:** [x] виправлено — виплата й FSM-guard ідуть у порожньому вікні 2099-01; drill-down сам
створює завершений наряд, а наприкінці видаляє відомість і скасовує та видаляє наряд; `token()`
чекає гідрації (`expect.poll`). Прогін спеку: 7 passed; у dev-БД 141 → 75 відомостей (66 завислих
розрахованих прибрало штатне прибирання). Виплачені `[e2e]`-відомості за 2020–2030 (70 шт.)
лишаються: видалити їх не можна.

## Bug #806 — [MEDIUM] Інтеграційний спек нарахування зарплати не виконується в CI

**Файл:** `.github/workflows/ci.yml:266` (job `integration-tests`), `apps/api/src/modules/payroll/payroll.accrual.integration.spec.ts:103-124`
**Severity:** MEDIUM
**Категорія:** test-coverage

**Опис:** `493dca34` додав `payroll.accrual.integration.spec.ts` — єдине місце, де сирий SQL
«наряд уже в іншій відомості» і блокування організації справді виконуються. Job `integration-tests`
запускає специ за ЯВНИМ списком шляхів, і нового файла в списку немає; у звичайному unit-job БД
немає, тож спек іде у skip. Якби його просто дописали в список, він упав би: дані для наряду спек
брав із «будь-якого наявного наряду», а seed нарядів не створює (з `REQUIRE_DB=1` це помилка).
**Очікувана поведінка:** спек виконується в CI на чистій базі з seed.
**Фактична поведінка:** у CI не запускається взагалі; правило BR-PAYR-015 стережуть лише unit-спеки
з моком `$queryRaw`.
**Статус:** [x] виправлено — спек бере філію, авто, контрагента й валюту з довідників seed; у список
job-а додано його і спек черги з Bug #804, job-у додано сервіс Redis і `REQUIRE_REDIS=1`. Локально з
`REQUIRE_DB=1`: 7 passed. Сам CI цим заходом НЕ запускався.

---

## Session 2026-10-08 — Bug hunt `dd391bf0..HEAD` («ПДВ у сумі наряду»: живі перевірки трьох режимів ПДВ)

## Bug #807 — [LOW] Акт виконаних робіт без ПДВ друкує суму рядків, а не суму наряду: розходиться з боргом на копійку

**Файл:** `apps/api/src/modules/completion-acts/completion-acts.service.ts:382`
**Severity:** LOW
**Категорія:** business-logic

**Опис:** `generatePdf` брав суму наряду лише коли в ній є ПДВ (`vatTotal > 0 ? woTotal : linesTotal`),
а без ПДВ — суму рядків акта. Коментар стверджував, що без ПДВ ці суми збігаються, але наряд
округлює суму рядків РАЗ, а рядки акта округлені кожен окремо. Наживо, режим «без ПДВ», наряд
НРД-2026-001245 (3 роботи 0,3 × 111,11 і запчастина 0,07): борг клієнта й рахунок 100,07, акт —
«Разом: 100,06». У режимах із ПДВ той самий наряд давав в акті 100,07 / 120,08 — як у боргу.
**Очікувана поведінка:** сума акта = сума наряду до сплати в усіх режимах (BR-WO-007).
**Фактична поведінка:** без ПДВ (і для нарядів «старої моделі») акт на копійку менший за борг.
**Статус:** [x] виправлено — `total = woTotal` завжди, коли акт має наряд; сума рядків лишилась
тільки для акта без наряду. Регресійний кейс у `completion-acts.pdf-totals.spec.ts`.

## Bug #808 — [MEDIUM] Звіт «Виручка»: наряди, завершені між 00:00 і 06:00 за Києвом, потрапляють у рядок попереднього дня

**Файл:** `apps/api/src/modules/reports/reports.service.ts:77`
**Severity:** MEDIUM
**Категорія:** business-logic

**Опис:** `DATE_TRUNC('day', "completedAt" AT TIME ZONE 'Europe/Kyiv')`: `completedAt` — timestamp без
зони в UTC, і один `AT TIME ZONE` читає його як київський час, тобто зсуває на 3 години НАЗАД, а не
вперед. Фільтр періоду при цьому рахується правильно (`normalizeDateRange`), тож наряд у вибірку
потрапляє, а підписується вчорашньою датою. Наживо: `GET /reports/revenue?from=2026-10-08&to=2026-10-08`
віддавав два рядки — «2026-10-07» (22 наряди, завершені 2026-10-07 22:xx UTC = 01:xx 08.10 за Києвом)
і «2026-10-08» (10 нарядів). Дефект старий (2026-06-03), знайдений при звірці трьох величин BR-RPT-023.
**Очікувана поведінка:** рядок дня = київська дата завершення; дати рядків не виходять за період.
**Фактична поведінка:** нічні завершення йдуть у попередній день, зокрема в дату поза запитаним періодом.
**Статус:** [x] виправлено — `AT TIME ZONE 'UTC' AT TIME ZONE 'Europe/Kyiv'`. Наживо після фіксу той
самий запит дає один рядок «2026-10-08». Unit-кейс стереже текст запиту (`$queryRaw` у спеку —
мок); межі 21:00 / 03:00 UTC і зимовий час перевірено SQL-ом на dev-базі.

## Bug #809 — [LOW] Нестабільний web-тест `QrPaymentModal` — `onPaid` перевірявся до пасивного ефекту

**Файл:** `apps/web/src/components/ui/__tests__/QrPaymentModal.test.tsx:109`
**Severity:** LOW
**Категорія:** test-coverage

**Опис:** тест чекав на текст «Оплачено» і одразу стверджував `onPaid` викликано 1 раз. `onPaid`
кличе пасивний `useEffect` ПІСЛЯ коміту, що намалював текст; оновлення приходить із таймера React
Query поза `act`, тож між текстом і ефектом є проміжок. Під навантаженням (повний web-набір поруч)
відтворено з третьої спроби: `expected "vi.fn()" to be called 1 times, but got 0 times` через
3052 мс. Компонент коректний — це гонка тесту.
**Очікувана поведінка:** тест стабільний незалежно від навантаження.
**Фактична поведінка:** падає під навантаженням, окремо проходить.
**Статус:** [x] виправлено — тест чекає сам виклик (`waitFor`), а «рівно один» перевіряє після
паузи; те саме в сусідньому кейсі «намір відразу PAID». П'ять прогонів під навантаженням — зелені.

## Bug #810 — [LOW] Property-тест рядків рахунку з наряду не генерував нульових кількостей і не перевіряв знак рядків

**Файл:** `apps/api/src/modules/invoices/invoices.work-order-lines.spec.ts:390`
**Severity:** LOW
**Категорія:** test-coverage

**Опис:** властивість «Σ рядків = тотали наряду» брала кількість від 0,01 і ціну від 1,00 та
перевіряла лише суми. Дефект, який знайшов review (копійка округлення робила нульовий останній
рядок від'ємним), вона не могла зловити: ні нульових рядків, ні копійчаних цін, ні перевірки знака.
**Очікувана поведінка:** властивість покриває роботу з 0 фактичних годин і рядки, чий ПДВ
округлюється до нуля, і вимагає невід'ємності кожного рядка.
**Фактична поведінка:** цей клас входів не генерувався.
**Статус:** [x] виправлено — друга властивість: кількість 0 або 0,01–3,00, ціни 0,01–0,60 і
1–500, три режими, ставки 7/14/20; перевіряє три рівності й невід'ємність трьох сум рядка. Мутація
(копійка завжди в останній рядок) валить її на 14-му прикладі; 150 000 прогонів на поточному коді —
без контрприкладу.

## Session 2026-10-09 — Bug hunt `0846809c..HEAD` (рішення власника щодо ПДВ і оплат: живі перевірки округлення рядків, перерахунку при завершенні, часткової оплати, звітів і UI)

## Bug #811 — [MEDIUM] Модалка наряду: підсумок і суми рядків рахуються від сирих добутків і розходяться зі збереженими тоталами на копійку

**Файл:** `apps/web/src/components/ui/CreateWorkOrderModal.tsx:1511`, `apps/web/src/components/ui/work-order/WorksTable.tsx:176`, `apps/web/src/components/ui/work-order/PartsTable.tsx:160`
**Severity:** MEDIUM
**Категорія:** frontend

**Опис:** після BR-WO-007 сума наряду — це сума ОКРУГЛЕНИХ рядків, а модалка складала сирі добутки
`години × ціна` і округлювала раз (`total += h * p`). Суму окремого рядка таблиці друкували через
`(h * p).toFixed(2)`. Наживо, «ПДВ зверху»: наряд НРД-2026-001306 (0,3 × 111,11 ×3 і 0,7 × 199,99)
збережено як 239,98 / 48,00 / 287,98 — так показують список і сторінка наряду, а модалка показувала
«Сума без ПДВ 239,99 · Разом 287,99» при власному «Разом робіт 239.98». Рядок 0,3 × 100,05 у модалці
— «30.01», збережено 30,02 (НРД-2026-001305).
**Очікувана поведінка:** підсумок і рядки модалки збігаються зі збереженими тоталами до копійки.
**Фактична поведінка:** розбіжність у копійку на «незручних» кількостях.
**Статус:** [x] виправлено — `lineAmount()` у `lib/utils.ts` (те саме округлення, що `money()` на
бекенді) для суми рядка й для бази підсумку. Регресія: `utils.money.test.ts` (2 кейси) і
`CreateWorkOrderModal.vat-totals.test.tsx` (2 кейси, мутація валить обидва). Наживо після фіксу:
239,98 / 48,00 / 287,98 і «30.02».

## Bug #812 — [LOW] Дашборд: «завершено сьогодні» рахує за UTC-датою — наряди, закриті в перші години київської доби, не потрапляють

**Файл:** `apps/web/src/app/(app)/dashboard/page.tsx:202`
**Severity:** LOW
**Категорія:** frontend

**Опис:** лічильник порівнював `completedAt.slice(0, 10)` (UTC-дата ISO-рядка) з київським «сьогодні».
Наживо о 00:20 за Києвом 09.10: за ніч завершено 10 нарядів (`completedAt` = `2026-10-08T21:…Z`),
картка «В роботі» показувала «0 завершено сьогодні». Той самий клас, що Bug #808 у звіті «Виручка».
**Очікувана поведінка:** наряд, завершений сьогодні за Києвом, рахується в «завершено сьогодні».
**Фактична поведінка:** перші 2–3 години доби лічильник бачить учорашню дату.
**Статус:** [x] виправлено — `kyivDateOf()` у `lib/format.ts` (київська дата мітки часу), дашборд
порівнює її з `kyivToday()`. Регресія: `format.test.ts` (3 кейси, літній і зимовий час). Наживо
після фіксу лічильник показав завершені за ніч наряди.

## Bug #813 — [LOW] Авто-рядок наряду з огляду авто пише неокруглену суму: план і факт того самого рядка розходяться на копійку

**Файл:** `apps/api/src/modules/inspection/inspection.service.ts:136`
**Severity:** LOW
**Категорія:** business-logic

**Опис:** `amount = normoHours * price` ішов у `Decimal(12,2)` сирим. Для 0,3 × 100,05 це
30.014999…, Postgres зберігає 30,01, а тотали наряду (BR-WO-007) беруть той самий рядок як
`money(0,3 × 100,05)` = 30,02. Кошторис (план, з `amount`) і сума наряду (факт) розходились на
копійку при плані = факту; ручне додавання роботи (`addLine`) округлює через `money()`. З читання
коду, підтверджено модульним тестом; наживо не відтворювалось (потрібна робота довідника з такою
ціною, прив'язана до пункту огляду).
**Очікувана поведінка:** сума авто-рядка округлена тим самим правилом, що й у тоталах наряду.
**Фактична поведінка:** сирий добуток, округлення робить база.
**Статус:** [x] виправлено — `money(normoHours * price)`. Регресійний кейс у
`inspection.service.spec.ts` (мутація валить).

## Bug #814 — [LOW] Друкований наряд і рахунок із наряду читають рядки без сортування: порядок рядків у документі випадковий

**Файл:** `apps/api/src/modules/work-orders/work-orders.service.ts:1264`, `apps/api/src/modules/invoices/invoices.service.ts:916`
**Severity:** LOW
**Категорія:** business-logic

**Опис:** `generatePdf` наряду й `writeLinesFromWorkOrder` рахунку читали роботи й запчастини без
`orderBy`; екран, акт і кошторис читають за `createdAt`. Наживо три однакові наряди
(НРД-2026-001289…001291, рядки введено в одному порядку) надрукувались трьома різними порядками
робіт, а в рахунку РАХ-2026-002024 запчастини стояли навпаки, ніж у РАХ-2026-002025. Для рахунку
це ще й робило випадковим «останній рядок», який забирає копійку округлення (BR-INV-002).
**Очікувана поведінка:** рядки документа — у порядку введення, як на екрані.
**Фактична поведінка:** порядок визначає Postgres.
**Статус:** [x] виправлено — `orderBy: [{ createdAt: 'asc' }, { id: 'asc' }]` в обох читаннях.
Регресійні кейси у `work-orders.pdf-totals.spec.ts` і `invoices.create-from-work-order.spec.ts`
(мутація валить обидва). Наживо після фіксу PDF трьох нарядів — у порядку введення.

## Session 2026-10-09 — Bug hunt `a22ef4a5..HEAD` (цикл 1: пошук і відбір за датою на п'яти списках документів, вкладки банку, живі перевірки API проти SQL і UI в браузері)

Наживо: п'ять endpoint-ів звірено з незалежним SQL (пошук по кожному полю, регістр, `%` `_` `\`
буквально, довгий `q`, поєднання з фільтрами, межі дат, чужа організація) — розбіжностей у
відборі не знайдено. Три дефекти — на межі «поле вводу ↔ запит».

## Bug #815 — [MEDIUM] Поле дати лишає на екрані відхилену дату: показаний період не дорівнює застосованому

**Файл:** `apps/web/src/components/ui/date-picker-input.tsx:172`
**Severity:** MEDIUM
**Категорія:** frontend

**Опис:** `DatePickerInput` не передає батькові дату поза межами `min`/`max` і недописану дату —
але введений текст лишався в полі назавжди. У відборі «З / По» (`DateRangeFilter`: склад, оплати,
банк, каса) межі обмежують одна одну, тож сценарій буденний. Наживо на «Касі»: період
09.03–09.03, ввід «З 11.03» (пізніше за «По» — відхилено мовчки), потім «По 11.03» (прийнято).
Поля показували «11.03 – 11.03», запит пішов `dateFrom=2026-03-09&dateTo=2026-03-11`, у таблиці
8 операцій за три дні замість 2 за один. Те саме на «Оплатах» («По 01.10» при «З 07.10») і
«Складі». Каса і склад відкриваються з періодом «сьогодні – сьогодні», тому перший же ввід «не
тієї» межі першою дає розбіжність.
**Очікувана поведінка:** поле показує ту дату, що застосована у відборі.
**Фактична поведінка:** поле показує відхилений ввід, список — інший період.
**Статус:** [x] виправлено — `onBlur` повертає в поле застосоване значення (поки поле у фокусі,
введений текст видно). Регресійні кейси: `DatePickerInput.test.tsx` (3), `DateRangeFilter.test.tsx`
(сценарій каси); мутація (без `onBlur`) валить 3 з них. Наживо після фіксу: «З 11.03» повертається
до 09.03, вибір дня в календарі працює.

## Bug #816 — [LOW] Пошук довший за 100 символів: запит 400, у таблиці лишаються рядки попереднього пошуку

**Файл:** `apps/web/src/app/(app)/stock-documents/page.tsx:485`, `apps/web/src/app/(app)/bank-statements/BankTransactionsTab.tsx:152` (+ три інші поля пошуку)
**Severity:** LOW
**Категорія:** frontend

**Опис:** `GET /stock-documents` і `GET /bank-statements/transactions` відхиляють `q` довший за
100 символів (DTO `@MaxLength(100)`, 400 «Поле "q" занадто довге»); рухи, оплати й каса мовчки
обрізають до 100. Поля пошуку довжину не обмежували. Наживо на «Складі» й у «Банківських
платежах»: вставлено 150 символів → 400, а таблиця й далі показує 6 рядків попереднього пошуку
«TESTER-C1» — під новим текстом у полі.
**Очікувана поведінка:** поле не дає ввести більше, ніж бекенд шукає.
**Фактична поведінка:** 400 і застарілі рядки під новим текстом пошуку.
**Статус:** [x] виправлено — `maxLength={LIST_SEARCH_MAX_LENGTH}` (100, `lib/utils.ts`) на всіх
п'яти полях. Регресійний кейс у кожному з п'яти `*.filters.test.tsx`; мутація валить. Наживо:
у полі лишається 100 символів, 400 немає.

## Bug #817 — [LOW] `GET /stock-documents`: неіснуюча дата у відборі мовчки стає іншим днем, дата з часом у `dateTo` — безіменний 400

**Файл:** `apps/api/src/modules/stock-documents/stock-documents.dto.ts:188`
**Severity:** LOW
**Категорія:** business-logic

**Опис:** `dateFrom` / `dateTo` перевірялись нестрогим `@IsDateString()`. Наживо:
`dateFrom=2026-02-31` → 200 і відбір від 03.03 (JS перекочує дату), `dateTo=2026-02-31` → 200;
`dateFrom=2026-10-09T10:00:00Z` → 200, а той самий рядок у `dateTo` → 400 «Некоректні дані
запиту» від Prisma (сервіс дописує `T23:59:59.999Z`). Банк і каса такі значення вже відхиляють
іменованою помилкою.
**Очікувана поведінка:** приймається лише календарна дата `YYYY-MM-DD`; решта — 400 з назвою поля.
**Фактична поведінка:** відбір за іншим днем без помилки.
**Статус:** [x] виправлено — `@Matches(YMD_RE)` + `@IsDateString({ strict: true })`, як у
`ListQueryDto` банку. Регресійні кейси у `stock-documents.contract.spec.ts` (6); мутація валить 4.
Наживо після фіксу: `2026-02-31` → 400 «Поле "dateFrom" має бути коректною датою», порожнє
значення — як і раніше «без межі». Оплати й рухи складу лишаються з неперевіреною датою —
відоме питання, не чіпав.

---

## Session 2026-10-09 — Bug hunt `22904be8..HEAD` (цикл 3: дати в розрізах залишків, суми рядків через `lineAmount`, каса — живі перевірки API і UI в браузері)

Наживо: розрізи «за документами» / «за партіями» з коректними, порожніми, неіснуючими датами й
роком із 5 цифр; наряд НРД-2026-001382 із дробовими кількостями і рахунок РАХ-2026-002176 з нього
(суми рядків і тотали зійшлися); каса — пошук, дати, зміна каси. Один дефект — у перетворенні
київської доби на межі UTC.

## Bug #818 — [LOW] Набір дати в полі «з / по» розрізів залишків: кожна дата дає чотири відповіді 500

**Файл:** `apps/api/src/common/utils/kyiv-date.ts:37` (`kyivOffsetMs`), `:106` (`isCalendarDate`)
**Severity:** LOW
**Категорія:** business-logic

**Опис:** `kyivOffsetMs` дізнається зсув поясу через рядок `toLocaleString('en-US')`. Для років
0–99 рік друкується без провідних нулів («10/9/2»), і `new Date` читає його як 2002: «зсув»
виходить близько 2000 років, межа доби йде в Prisma датою до нашої ери, Postgres відмовляє — 500.
Рідне поле дати (`InventoryTab`, «Звіти → Залишки → По документах / По партіях») віддає саме такі
значення, поки користувач набирає рік по цифрі: `0002-10-09`, `0020-10-09`, `0202-10-09`,
`2026-10-09`. Наживо в браузері: набір «09.10.2026» у полі «з» → `500 by-document?from=0002-10-09`
×2 (повтор React Query), `500 …from=0020-10-09` ×2, далі 200. Перевірка дати з циклу 2
(`assertCalendarDateQuery`) ці значення пропускає — вони календарні. Те саме на рівні API в рухах
складу (`GET /stock-items/movements`) і операціях каси (`GET /cash-registers/:id/operations`);
там поля власні й проміжних років не шлють. Окремо: рік `0000` і початок доби `0001-01-01`
(це 31.12 року 0 за UTC) давали 500 у всіх списках, оплати включно.
**Очікувана поведінка:** будь-яка календарна дата у відборі — 200 з коректними межами доби;
неіснуюча (рік 0000) — 400.
**Фактична поведінка:** 500 «Внутрішня помилка сервера» на звичайному наборі дати з клавіатури;
у журналі сервера — по чотири помилки на кожну набрану дату.
**Статус:** [x] виправлено — `kyivOffsetMs` для років 0–99 рахує зсув для тієї самої миті через
400 років (повний григоріанський цикл: той самий календар, той самий місцевий середній час);
межа доби не опускається нижче `0001-01-01T00:00:00Z`; `isCalendarDate` відхиляє рік `0000`.
Регресійні кейси в `kyiv-date.filters.spec.ts` (9 нових: у файлі 29 проти 20); три мутації валять відповідно 4, 1 і 2 кейси.
Наживо після фіксу: набір дати в обох полях обох розрізів — лише 200; `from=0001-01-01` → 200,
`from=0000-12-31` → 400 «Невірна дата у відборі».

---

## Session 2026-10-09 — Bug hunt `117e9f1e..HEAD` (київська доба в оплатах, звітах, зарплаті, календарі, акті звірки; спільне поле дати; смуга помилки списків — живі перевірки API проти SQL і UI в браузері)

## Bug #819 — [MEDIUM] Слот, що починається після кінця робочого дня, зберігається з кінцем раніше за початок

**Файл:** `apps/api/src/modules/calendar/calendar.service.ts:295`
**Severity:** MEDIUM
**Категорія:** business-logic

**Опис:** `createSlot` ділить слот на межі робочого дня за умовою `endAt > workDayEnd`, не
дивлячись, де слот починається. Для слота, що починається ПІСЛЯ кінця робочого дня, «сьогоднішня»
частина виходить від'ємною. Наживо: `POST /calendar/slots` 23:30–23:50 за Києвом (25.10.2026, без
підйомника, робочий день 8–20) → 201 і два записи: батьківський `21:30Z → 18:00Z` (кінець на
3,5 год раніше за початок) і продовження наступного дня `06:00Z → 09:50Z` — 3 год 50 хв замість
запитаних 20 хв. Те саме на 29.03 і на звичайний день. На підйомнику такий слот дає від'ємні
години у звіті «Завантаженість» і займає чужий ранок наступного дня.
**Очікувана поведінка:** слот поза робочим часом зберігається одним записом із запитаним часом —
так само, як слот до відкриття (00:30–00:50 зберігається як є).
**Фактична поведінка:** запис із `endAt < startAt` плюс продовження хибної тривалості.
**Статус:** [x] виправлено — ділиться лише слот, що починається в робочий час
(`startAt < workDayEnd && endAt > workDayEnd`); правило BR-CAL-007 у дос'є календаря. Два кейси в
`calendar.service.spec.ts`; мутація (стара умова) валить обидва. Наживо після фіксу: 23:30–23:50
на 29.03, 25.10 і 09.10 → один слот, видно у своєму дні й не видно в наступному. У базі живих
слотів із `endAt < startAt` — 0 (три створені перевіркою видалено через API).

## Bug #820 — [LOW] П'ять списків документів: `dateFrom=0000-01-01` → 500, `2026-02-31` → відбір за 03.03

**Файл:** `apps/api/src/modules/work-orders/work-orders.dto.ts:265`, `invoices/invoices.dto.ts:225`, `purchase-orders/purchase-orders.dto.ts:267`, `supplier-returns/supplier-returns.dto.ts:160`, `supplier-payments/supplier-payments.dto.ts:187`
**Severity:** LOW
**Категорія:** typescript

**Опис:** `dateFrom` / `dateTo` у списках нарядів, рахунків, замовлень, повернень і оплат
постачальнику стояли під нестрогим `@IsDateString()`. Після переходу на `dateOnlyRangeFilter`
значення йде в `new Date(...)` як є: `0000-01-01` доходить до Postgres (року 0 немає) — 500 на
всіх п'яти списках; `2026-02-31` JS перекочує в 03.03 — 200 і список за іншим днем. Той самий клас,
що Bug #817 / #818, але ці п'ять DTO тоді не зачепили.
**Очікувана поведінка:** некалендарна дата — 400.
**Фактична поведінка:** 500 або мовчазний відбір за іншим днем.
**Статус:** [x] виправлено — `@Matches(CALENDAR_DATE_RE)` + `@IsDateString({ strict: true })` у
п'яти DTO. Новий спек `apps/api/src/common/utils/list-date-query-dto.spec.ts` (45 кейсів, по 9 на
DTO); мутація одного DTO валить 5 його кейсів. Наживо: `0000-01-01`, `2026-02-31`, `0001-01-01` →
400; порожні межі й звичайна дата → 200, `total` збігається з SELECT.

## Bug #821 — [LOW] Онлайн-запис: `date=0000-01-01` і `0001-01-01` → 500, `2026-02-31` → вільний час іншого дня; список заявок не перевіряє дату

**Файл:** `apps/api/src/modules/booking/booking.controller.ts:83`, `:127`; `apps/api/src/modules/booking/booking.service.ts:142`, `:430`
**Severity:** LOW
**Категорія:** typescript

**Опис:** публічний `GET /booking/availability` перевіряв лише форму дати (`\d{4}-\d{2}-\d{2}`):
рік 0000 і початок київської доби 0001-01-01 (31.12 року 0 за UTC) давали 500, а `2026-02-31` —
200 з вільним часом 03.03. `GET /booking?date=` (список заявок) дату не перевіряв узагалі.
Після переведення модуля на спільний `kyivOffsetMs` виправлення Bug #818 сюди дійшло лише
наполовину: зсув рахується, а нижньої межі `0001-01-01T00:00:00Z` немає.
**Очікувана поведінка:** некалендарна дата — 400; будь-яка календарна — 200.
**Фактична поведінка:** 500 на публічному endpoint.
**Статус:** [x] виправлено — `isCalendarDate` у `availability`, `assertCalendarDateQuery` у списку
заявок, нижня межа доби `EARLIEST_DB_INSTANT_MS` в обох запитах сервісу. Кейс у
`booking.service.spec.ts`. Наживо: `0000-01-01`, `2026-02-31`, `abc` → 400; `0001-01-01`,
`9999-12-31` → 200; `2026-10-12` → 10 вільних годин 08:00–17:00 за Києвом (і у віджеті в браузері).

## Bug #822 — [LOW] Акт звірки з початком періоду пізніше за кінець створюється (201)

**Файл:** `apps/api/src/modules/settlements/settlements-account.service.ts:117`
**Severity:** LOW
**Категорія:** business-logic

**Опис:** `POST /counterparties/:id/reconciliation-acts` з `periodFrom=2026-10-09`,
`periodTo=2026-10-01` відповідав 201 і зберігав акт без рядків, з `periodFrom > periodTo` і
закриваючим балансом «на 01.10». Звіти й зарплата на той самий ввід дають 400.
**Очікувана поведінка:** 400 «Дата початку має бути не пізніше дати закінчення», акт не створюється.
**Фактична поведінка:** 201, у базі лишається перевернутий акт.
**Статус:** [x] виправлено — перевірка порядку меж до читань бази. Два кейси в
`settlements.reconciliation-act.spec.ts`. Наживо: перевернутий період → 400; акт за один день
(225 рядків) і за 01–09.10 (866 рядків) — рядки й сума збігаються з SELECT за київською добою.
Один перевернутий акт, створений перевіркою до фіксу, лишився в базі (акти не видаляються).

## Bug #823 — [LOW] «Звіти → Залишки», режим «По товарах»: збій завантаження показує «нічого не знайдено» і не дає повторити

**Файл:** `apps/web/src/app/(app)/inventory/InventoryTab.tsx:252`, `:407`
**Severity:** LOW
**Категорія:** frontend

**Опис:** смугу `ListLoadError` отримали лише розрізи «По документах» / «По партіях». У режимі «По
товарах» (типовий) відмова `GET /stock-items` показувала звичайний банер без кнопки повтору, а під
ним — порожній стан «товарів не знайдено», ніби склад порожній. Наживо: перехоплена відповідь 500
→ банер + порожній стан; після відновлення сервера екран лишався таким до перезавантаження.
**Очікувана поведінка:** смуга з текстом помилки і «Повторити», порожній стан прихований.
**Фактична поведінка:** порожній стан поруч із помилкою, повторити нічим.
**Статус:** [x] виправлено — `ListLoadError` з `refetch` для списку товарів, порожній стан не
рендериться за помилки. Два кейси в `InventoryTab.dates.test.tsx`. Наживо: 500 → смуга, 0 рядків,
без «не знайдено»; «Повторити» → 22 рядки, смуга зникла.

## Bug #824 — [LOW] Зарплата: смуга помилки розрахунку без «Повторити», кнопка «Розрахувати» вдруге нічого не робить

**Файл:** `apps/web/src/app/(app)/payroll/page.tsx:312`
**Severity:** LOW
**Категорія:** frontend

**Опис:** `ListLoadError` на сторінці зарплати стояв без `onRetry`. «Розрахувати» лише вмикає
запит (`setPreviewEnabled(true)`), тож після збою повторне натискання нічого не шле. Повторити
розрахунок із тими самими датами можна було тільки змінивши дату туди й назад.
**Очікувана поведінка:** смуга з «Повторити», як на касі, оплатах, банку й рухах.
**Фактична поведінка:** текст помилки без дії.
**Статус:** [x] виправлено — `onRetry={() => void preview.refetch()}`. Кейс у
`PayrollListPage.test.tsx`. Наживо: 500 → смуга з «Повторити»; після відновлення клік → таблиця
розрахунку й кнопка «Створити період».

---

## Session 2026-10-09 — вихідні банківські платежі: bug hunt наживо (імпорт файлом, краї ручного внесення)

Діапазон: `4298581c..73327fc2`. Наживо через API (`127.0.0.1:3000`) і web (`:3001`), дані з позначкою
`TESTER-OUT`. Файли імпорту згенеровано в scratch (CSV, XLSX через ExcelJS).

## Bug #825 — [MEDIUM] Імпорт виписки: рядок із сумою менше копійки блокує ВЕСЬ імпорт, суми не округлюються до копійок

**Файл:** `apps/api/src/modules/bank-statements/bank-statement-parser.service.ts:194`
**Severity:** MEDIUM
**Категорія:** business-logic

**Опис:** `resolveAmount` віддає суму як є: `-0,005` → `0.005`, числова комірка XLSX `0.1+0.2` →
`0.30000000000000004`, `-7,129` → `7.129`. Прев'ю показує такий рядок, а `import/apply` має
`@Min(0.01)` на кожен рядок — один рядок `0.005` дає 400 «Поле "rows.2.amount" менше за допустимий
мінімум» на весь запит, і виписку з цього файла імпортувати неможливо взагалі (майстер не дає
викинути рядок). Суми з хвостом проходять і округлюються вже базою, а `amountBase` рахується з
неокругленої.
**Очікувана поведінка:** сума рядка — у копійках; рядок, що округлюється до нуля, пропускається
(BR-BANK-017: «рядок із нульовою сумою не імпортується»).
**Фактична поведінка:** прев'ю 9 рядків → `apply` 400, жоден рядок не імпортовано.
**Статус:** [x] виправлено — `resolveAmount` округлює суму до копійок (`roundMoney`), нуль після округлення — пропуск; у режимі двох колонок теж. 7 кейсів у `bank-statement-parser.service.spec.ts`. Наживо: `-0,005` → 0.01, `-7,129` → 7.13, `apply` 201.

## Bug #826 — [MEDIUM] Імпорт виписки: списання у форматі «(150,00)», «−200,00», «150,00 грн», «1.234,56» мовчки зникають

**Файл:** `apps/api/src/modules/bank-statements/bank-statement-parser.service.ts:328`
**Severity:** MEDIUM
**Категорія:** business-logic

**Опис:** `parseNumber` розуміє лише `1 250,00` і `-150.5`. Бухгалтерський запис від'ємної суми в
дужках, типографський мінус (U+2212 — саме його ставить Excel у текстових експортах), сума з
позначкою валюти і сума з роздільниками тисяч і копійок разом (`1.234,56`, `1,234.56`) дають
`null`, і рядок пропускається як «заголовок». Після появи вихідних платежів це саме рядки списань:
у прев'ю їх просто немає, лічильника пропущених майстер не показує.
**Очікувана поведінка:** ці формати розбираються; `(150,00)` і `−200,00` — від'ємні (OUT у режимі SIGN).
**Фактична поведінка:** з 18 рядків файла у прев'ю 9; п'ять грошових рядків зникли без сліду.
**Статус:** [x] виправлено — `parseNumber` розбирає дужки, типографський мінус, позначку валюти і обидва роздільники (останній — десятковий); нерозбірне, як і раніше, `null`. 21 кейс у `bank-statement-parser.service.spec.ts`. Наживо: усі п'ять форматів у прев'ю з правильним напрямом.

## Bug #827 — [MEDIUM] Імпорт виписки: CSV з роздільником «;» не читається (400)

**Файл:** `apps/api/src/modules/bank-statements/bank-statement-parser.service.ts:212`
**Severity:** MEDIUM
**Категорія:** business-logic

**Опис:** `parseCsvGrid` викликає `csv-parse` з типовим роздільником `,`. CSV українських банків і
Excel з українською локаллю розділяють колонки `;` (кома зайнята копійками). Такий файл із полями в
лапках дає 400 «не вдалося прочитати файл» ще на першому кроці майстра; без лапок — одну колонку,
розрізану по комах сум.
**Очікувана поведінка:** роздільник (`,` / `;` / табуляція) визначається з файла.
**Фактична поведінка:** `raw-preview` → 400.
**Статус:** [x] виправлено — `detectCsvDelimiter`: `,` / `;` / табуляція — якого більше поза лапками в перших 20 рядках. 6 кейсів у `bank-statement-parser.service.spec.ts`. Наживо: файл із `;` → 5 колонок, прев'ю те саме, що й з комою.

## Bug #828 — [MEDIUM] Сума ≥ 10 000 000 000 у ручному внесенні та `import/apply` → 500

**Файл:** `apps/api/src/modules/bank-statements/bank-statement.dto.ts:197`
**Severity:** MEDIUM
**Категорія:** business-logic

**Опис:** `amount` у `CreateBankTransactionDto` і `ApplyRowDto` має лише `@Min(0.01)`. Колонка —
`Decimal(12,2)`: `1e10` доходить до бази і падає з `numeric field overflow` (Prisma P2020) →
«Внутрішня помилка сервера». У формі ручного внесення це одна зайва цифра в полі суми.
**Очікувана поведінка:** 400 із назвою поля.
**Фактична поведінка:** 500 на `POST /bank-statements/transactions` і `POST /bank-statements/import/apply`.
**Статус:** [x] виправлено — `@Max(BANK_TX_AMOUNT_MAX)` (9 999 999 999,99) на `amount` обох DTO. 2 кейси в `bank-statement.dto.spec.ts`. Наживо: 400 «Поле "amount" більше за допустимий максимум» на обох маршрутах. Лишилось: валютний рахунок, де сума проходить, а її еквівалент у базовій валюті — ні (понад 240 млн USD), досі дає 500.

## Bug #829 — [LOW] Ручне внесення: IBAN з пробілами відхиляється як «занадто довгий»

**Файл:** `apps/api/src/modules/bank-statements/bank-statement.dto.ts:290`
**Severity:** LOW
**Категорія:** business-logic

**Опис:** `payerIban` перевіряється `@MaxLength(34)` ДО нормалізації, а сервіс нормалізує IBAN
(UPPERCASE, без пробілів — BR-BANK-006) вже після. IBAN, скопійований із платіжки групами по
чотири (`UA90 3052 9929 9000 4149 1234 5678 9` — 36 символів), дає 400 «Поле "payerIban" занадто
довге», хоча сам IBAN — 29 символів.
**Очікувана поведінка:** пробіли прибираються до перевірки довжини.
**Фактична поведінка:** 400.
**Статус:** [x] виправлено — `@Transform(normalizeIbanInput)` перед `@MaxLength(34)`. 2 кейси в `bank-statement.dto.spec.ts`. Наживо: `ua90 3052 …` → 201, збережено `UA903052992990004149123456789`.

## Bug #830 — [LOW] Картка контрагента: рядок сторно повернення коштів показує лише причину, без назви операції

**Файл:** `apps/web/src/app/(app)/counterparties/[id]/PageClient.tsx:1313`
**Severity:** LOW
**Категорія:** frontend

**Опис:** Рядок взаєморозрахунків показує `tx.notes ?? settlementTxTypeLabel(tx.type)`. Проведення
`REFUND_OUT_CANCEL` завжди має примітку — причину скасування рознесення (BR-BANK-039), тож підпис
«Сторно повернення коштів» не з'являється ніколи: у картці стоїть «не той клієнт −1,07 ₴» без жодної
вказівки, що це за операція.
**Очікувана поведінка:** з рядка видно і примітку, і вид операції.
**Фактична поведінка:** лише текст причини й сума.
**Статус:** [x] виправлено — коли є примітка, вид операції додається до рядка дати
(«09.10.2026 · Сторно повернення коштів»). Перевірено наживо на картці клієнта; unit-тесту немає —
вкладку «Взаєморозрахунки» картки не покриває жоден компонентний тест.

## Bug #831 — [LOW] Банківські платежі на екрані 1280: кнопки рядка («Рознести», «Зняти рознесення») за горизонтальною прокруткою

**Файл:** `apps/web/src/app/(app)/bank-statements/BankTransactionsTab.tsx:252`
**Severity:** LOW
**Категорія:** frontend

**Опис:** З новою колонкою «Рознесено як» таблиця має ширину 1302 px, а її контейнер при вікні
1280 — 1014 px. Колонка дій остання, тож «Рознести», «Переказ між рахунками», «Ігнорувати»,
«Зняти рознесення» й «Видалити» лежать поза видимою частиною: щоб рознести платіж, таблицю треба
прокрутити вбік.
**Очікувана поведінка:** дії рядка видно без горизонтальної прокрутки.
**Фактична поведінка:** на 1280 колонки дій не видно зовсім.
**Статус:** [x] виправлено — колонка дій закріплена праворуч (`sticky right-0`). Наживо на 1280:
кнопка «Рознести» в межах вікна (x = 1083…1167); компонентні тести списку зелені.

## Session 2026-10-12 — Bug hunt `2ac13604..HEAD`: правила ціноутворення (список товарів, категорія з довідника), єдиний пошук товару у завантаженнях — наживо через API і в браузері

## Bug #832 — [HIGH] Закупівля, «розцінити правилом»: рядки поза областю обраного правила отримують ціну продажу = собівартість

**Файл:** `apps/api/src/modules/purchase-orders/purchase-orders.service.ts:954`
**Severity:** HIGH
**Категорія:** business-logic

**Опис:** `applyPricing(orgId, poId, ruleId)` будує контекст з ОДНОГО правила (`onlyRuleId`). Для рядка,
якого це правило не стосується (товар не у списку правила, інший бренд, інша категорія; правило
вимкнене або видалене), `resolveRule` повертає `{ price: costPrice, ruleName: null }`, і цей
результат пишеться в `Good.salePrice`, `PriceHistory` та `pricedSalePrice` рядка. Наживо: закупівля
з 4 рядків по 300 ₴, розцінка правилом-списком з одним товаром → у відповіді `updated: 1`, а три
інші товари отримали ціну продажу 300 (було 345). З неіснуючим `ruleId` — `updated: 0`, і всі
чотири товари стали по 300. Зі списками товарів (BR-GOOD-009) сценарій став типовим: правило
стосується частини рядків закупівлі.
**Очікувана поведінка:** обране правило розцінює лише свої рядки; решта рядків і товарів не змінюється.
**Фактична поведінка:** націнка решти товарів закупівлі мовчки обнуляється, тост каже «розцінено 1».
**Статус:** [x] виправлено — з `ruleId` рядок, якого правило не покрило, пропускається (BR-PO-006).
3 кейси в `purchase-orders.pricing.spec.ts` (мутація: без пропуску падають 2). Наживо: правило-список →
`updated: 1`, ціни 399/345/345/345; неіснуюче правило → `updated: 0`, ціни ті самі.

## Bug #833 — [MEDIUM] Файл, який не є Excel (або пошкоджений .xlsx), дає 500 «Внутрішня помилка сервера» в усіх завантаженнях із файла

**Файл:** `apps/api/src/modules/xlsx/good-ref-rows.parser.ts:126`, `apps/api/src/modules/xlsx/xlsx.service.ts:286`
**Severity:** MEDIUM
**Категорія:** business-logic

**Опис:** `workbook.xlsx.load()` без обробки помилки: текстовий файл, PNG, порожній файл чи
xlsx-вміст із чужим розширенням кидають виняток бібліотеки → 500. Наживо 500 дали
`POST /xlsx/pricing-rule-goods/resolve`, `/xlsx/apply-pricing-from-list`, `/xlsx/import/goods`,
`/xlsx/import/purchase-order-lines/:id`. У формі правила користувач бачить «Внутрішня помилка
сервера» замість пояснення, що з файлом.
**Очікувана поведінка:** 400 з українським текстом «файл не вдалося прочитати».
**Фактична поведінка:** 500.
**Статус:** [x] виправлено — `loadXlsxWorkbook()` (`xlsx/load-workbook.ts`) в усіх шести місцях читання
XLSX і обгортка розбору CSV; новий ключ `err.xlsx.tableFileUnreadable`. 3 кейси в
`good-ref-rows.parser.spec.ts`. Наживо: п'ять шляхів завантаження → 400 «Не вдалося прочитати файл…».

## Bug #834 — [MEDIUM] Правило, у списку якого лишились тільки видалені товари: обраний у формі бренд / категорія / тип мовчки відкидається

**Файл:** `apps/api/src/modules/inventory/pricing-rules.controller.ts:285`
**Severity:** MEDIUM
**Категорія:** business-logic

**Опис:** Форма показує лише живі товари списку, тому для такого правила список порожній, «Очистити»
вимкнено, а поля бренду, категорії й типу доступні. Користувач обирає бренд і зберігає: форма
`goodIds` не надсилає (список не чіпали), сервер бачить зв'язки з видаленими товарами
(`existing._count.goods > 0`), вважає правило правилом зі списком і обнуляє бренд. Відповідь 200,
форма закривається, у таблиці правило лишається «Весь асортимент», при повторному відкритті бренд
порожній. Наживо в браузері й через API (`PATCH {brandId}` → `brandId: null`).
**Очікувана поведінка:** явно обраний вимір зберігається; правило стає правилом бренду.
**Фактична поведінка:** вибір губиться без помилки, перетворити таке правило через форму неможливо.
**Статус:** [x] виправлено — PATCH без `goodIds`, який явно обирає вимір, рахує ЖИВІ товари списку;
якщо їх немає, правило стає правилом обраного виміру, мертві зв'язки знімаються. Правка без вибору
виміру список не чіпає. 2 кейси в `pricing-rules.contract.spec.ts`. Наживо: `brandId` збережено.

## Bug #835 — [LOW] `POST /purchase-orders/:id/apply-pricing` з `ruleId`, що не є UUID, дає 500

**Файл:** `apps/api/src/modules/purchase-orders/purchase-orders.controller.ts:168`
**Severity:** LOW
**Категорія:** business-logic

**Опис:** Тіло запиту без DTO (`@Body() body: { ruleId?: string }`). До `getPricingContext` правила
фільтрувались у пам'яті; тепер `ruleId` іде у `where: { id }`, і не-UUID кидає помилку Prisma → 500.
**Очікувана поведінка:** 400 з текстом про формат поля.
**Фактична поведінка:** 500 «Внутрішня помилка сервера».
**Статус:** [x] виправлено — `ApplyPricingDto` з `@IsUUID()`; кейс у `purchase-orders.pricing.spec.ts`.
Наживо: `ruleId: "abc"` → 400 «Поле "ruleId" має бути UUID».

---

## Session 2026-10-13 — Bug hunt `c1551c4f..HEAD`: «Зведення» й «Виконавці» в боковій панелі списків, нова панель у складі й поверненнях — наживо в браузері (:3001) і через API проти SQL

Числа зведення звірено з незалежним SELECT-ом по 513 документах п'яти типів і по 90 нарядах
(виконавці) — розбіжностей немає. Баги нижче знайдено в роботі: у картках документів, з яких
панель бере числа, і в поведінці панелі при повільній мережі.

## Bug #836 — [HIGH] Зміна виконавця (або роботи) наявного рядка в картці наряду мовчки не зберігається

**Файл:** `apps/api/src/modules/work-orders/work-orders.service.ts:938` (`updateLine`)
**Severity:** HIGH
**Категорія:** business-logic

**Опис:** `PATCH /work-orders/:id/lines/:lineId` приймає `workId` і `employeeId` (DTO, zod-схема,
картка шле їх для кожного рядка при кожному збереженні), але в `update` вони не потрапляли.
Наживо: у картці наряду рядку з виконавцем «MECHANIC Тст2» обрано «Петя Пупкін», «Зберегти зміни» →
PATCH 200, у відповіді й у базі — старий виконавець; після повторного відкриття картки він знову
в рядку. З виконавця рядка рахуються зарплата і новий блок «Виконавці» панелі (BR-WO-010).
**Очікувана поведінка:** нові робота й виконавець записуються; неіснуючі / чужі / видалені → 404.
**Фактична поведінка:** відповідь 200, зміна губиться без жодного повідомлення.
**Статус:** [x] виправлено — `updateLine` пише змінені `workId` / `employeeId`, перевіряє їх
існування в організації (лише змінене значення: рядок із уже видаленою роботою зберігається далі).
BR-WO-011; 7 кейсів у `work-orders.line-update.spec.ts` (мутації: без запису полів падають 2, без
перевірки існування — 2). Наживо: PATCH `employeeId` → у базі «Петя Пупкін»; неіснуючий → 404
«Співробітника не знайдено»; у браузері зміна виконавця → панель «MECHANIC Тст2 1 робота · 0,2 н-год».

## Bug #837 — [HIGH] Правка наявного рядка товару в картці наряду (кількість, ціна, одиниця, склад) не доходить до сервера

**Файл:** `apps/web/src/components/ui/CreateWorkOrderModal.tsx:1334`, `apps/web/src/components/ui/work-order/PartsTable.tsx:306`
**Severity:** HIGH
**Категорія:** frontend

**Опис:** `save()` слав POST лише рядкам товарів без `id` і DELETE видаленим; для збереженого
рядка, зміненого в картці, запиту не було взагалі (`PATCH /work-orders/:id/parts/:partId` web не
викликав ніде). Наживо: кількість третього товару 3 → 4, ✓, «Зберегти зміни» — жодного запиту по
товарах, у базі 3, у «Зведенні» панелі 3,3 од. (картка перед закриттям показувала 4).
**Очікувана поведінка:** змінений рядок зберігається.
**Фактична поведінка:** зміна губиться мовчки; сума наряду й резерв рахуються від старої кількості.
**Статус:** [x] виправлено — змінений збережений рядок позначається `_dirty`, `save()` шле йому
PATCH (кількість, ціна, одиниця); зміна товару або складу замінює рядок (DELETE старого + POST
нового — PATCH їх не міняє). 3 кейси в `CreateWorkOrderModal.part-edit.test.tsx` (3 мутації — кожна
валить свій кейс). Наживо: `PATCH /parts/… {"quantity":4,"price":50}`, у базі 4,3 од., у панелі
«2 найменування · 4,3 од. · 3 рядки».

## Bug #838 — [MEDIUM] Після імпорту рядків з XLSX у картці складського документа / замовлення список і «Зведення» панелі показують числа до імпорту

**Файл:** `apps/web/src/components/ui/StockDocumentCreateModal.tsx:1178`, `apps/web/src/components/ui/PurchaseOrderCreateModal.tsx:1483`
**Severity:** MEDIUM
**Категорія:** frontend

**Опис:** «Імпорт XLSX» і майстер імпорту пишуть рядки в базу одразу, без «Зберегти». Картка
перечитувала документ, але сторінку не сповіщала (`onSaved` не викликався). Закрили картку
хрестиком — у базі 4 рядки / 9,8 од., у панелі «2 найменування · 1,3 од. · 3 рядки», у колонці
«Позицій» списку — 3. Числа оновлювались лише після перезавантаження сторінки або нового вибору рядка.
**Очікувана поведінка:** після імпорту список і панель показують те, що в базі.
**Фактична поведінка:** застарілі числа, доки рядок вибрано.
**Статус:** [x] виправлено — після імпорту обидві картки кличуть `onSaved` (замовлення — лише в
картці наявного документа: у режимі створення `onSaved` сторінки картку закриває). 2 кейси в
`DocumentModals.import-notify.test.tsx`. Наживо: імпорт → закрити без «Зберегти» → панель
«3 найменування · 11,8 од. · 4 рядки» = база.

## Bug #839 — [MEDIUM] Скасований запит перемикає індикатор зв'язку в «Офлайн — збереження недоступне»

**Файл:** `apps/web/src/lib/api-client.ts:119`
**Severity:** MEDIUM
**Категорія:** frontend

**Опис:** `apiFetch` при будь-якому винятку `fetch` шле `sto:sync-status: offline`. Скасування
запиту (AbortController) — теж виняток. Хук зведення передає `signal`, тож TanStack Query скасовує
запит, коли панель закрили або вибрали інший рядок, поки він ішов. Наживо (затримка відповіді 4 с):
клік по рядку, одразу повторний клік → індикатор у боковому меню «Офлайн — збереження недоступне»
і лишається таким до наступної успішної відповіді, хоча сервер на місці.
**Очікувана поведінка:** скасований клієнтом запит стану зв'язку не змінює.
**Фактична поведінка:** хибний «Офлайн» на всіх п'яти списках при повільній відповіді.
**Статус:** [x] виправлено — `AbortError` / `signal.aborted` не шле `offline`. 2 кейси в
`api-client.test.ts` (скасований — подій немає; справжній обрив — `offline`, потім `idle`).
Наживо: той самий сценарій → «Синхронізовано»; справжній обрив → «Офлайн», після «Повторити» — назад.

## Bug #840 — [MEDIUM] Панель рахунків після швидкого перемикання рядків показує попередній рахунок

**Файл:** `apps/web/src/app/(app)/invoices/page.tsx:504` (`selectInvoice`)
**Severity:** MEDIUM
**Категорія:** frontend

**Опис:** `selectInvoice` показує рядок зі списку і довантажує `GET /invoices/:id`; відповідь
писалась у стан без перевірки, чий це рахунок. Наживо (затримка 2,5 с на запиті A): іконка рядка
РАХ-2026-002477, одразу РАХ-2026-002478 → через 3,5 с панель знову показує 002477 — шапку,
«Зведення» (1 позиція · 1,5 од. …) і кнопки дій чужого рахунку. Закрита під час завантаження панель
відкривалась сама.
**Очікувана поведінка:** панель лишається на останньому вибраному рахунку.
**Фактична поведінка:** пізня відповідь повертає попередній.
**Статус:** [x] виправлено — `setSelectedInv(cur => (cur?.id === inv.id ? detail : cur))`, як у
закупівель. 2 кейси в `InvoicesPage.panel-race.test.tsx` (без сторожа падають обидва). Наживо: той
самий сценарій → панель на 002478, «Рядків немає».

## Bug #841 — [LOW] Колонка «На складі» в картці наряду показує «294.96500000000003/294.96500000000003» і заходить на сусідні колонки

**Файл:** `apps/web/src/components/ui/work-order/PartsTable.tsx:226`
**Severity:** LOW
**Категорія:** frontend

**Опис:** Залишок — сума Float; у таблиці товарів наряду він виводився сирим числом (три місця:
рядок, рядок на правці, новий рядок). У вікні вибору товару те саме виправлено в цьому діапазоні
(`fmtQty`), у таблиці картки — ні.
**Очікувана поведінка:** «294,965/294,965».
**Фактична поведінка:** 18 цифр, текст перекриває колонки «К-сть» і «ОВ».
**Статус:** [x] виправлено — `fmtQty` у всіх трьох місцях; кейс у
`CreateWorkOrderModal.part-edit.test.tsx`. Наживо: «295,265/295,265 ; 118/118».

## Bug #842 — [LOW] Блок «Зведення» при обриві мережі показує «Failed to fetch»

**Файл:** `apps/web/src/components/ui/LinesSummarySection.tsx:66`
**Severity:** LOW
**Категорія:** frontend

**Опис:** Блок показував `error.message` як є; для обриву мережі це текст браузера англійською.
**Очікувана поведінка:** «Не вдалося завантажити зведення» + «Повторити».
**Фактична поведінка:** «Failed to fetch».
**Статус:** [x] виправлено — `TypeError` (мережева помилка браузера) дає загальне українське
повідомлення, текст сервера показується як раніше. Кейс у `LinesSummarySection.test.tsx`.
Той самий сирий текст показують інші місця застосунку, що виводять `e.message` (`apiFetch`
мережеву помилку не перекладає) — це не виправлялось, запис у `docs/TECH-DEBT.md`.

## Bug #843 — [HIGH] «Імпорт XLSX» у картці замовлення постачальнику не перераховує суму документа і ПДВ рядків

**Файл:** `apps/api/src/modules/xlsx/xlsx.service.ts:545` (`importPOLines`)
**Severity:** HIGH
**Категорія:** business-logic

**Опис:** Швидкий імпорт рядків із шаблону оновлює кількість і ціну наявних рядків і додає нові
напряму, а `totalAmount` / `totalVat` замовлення і `vatAmount` рядків не чіпав (майстер імпорту
через адаптер — перераховує). Наживо: замовлення на 103,00; імпорт змінив рядок 5 × 20 на 11 × 10 і
додав 0,5 × 10 → рядки на 118,00, у базі `totalAmount` 103,00, ПДВ зміненого рядка 20 (від старих
значень), нового — 0. Сума трималась до першого «Зберегти» в картці; від неї рахується залишок до
сплати постачальнику (`outstanding`) і сума в списку.
**Очікувана поведінка:** після імпорту сума документа = сумі рядків, ПДВ рядків — від чинних значень.
**Фактична поведінка:** сума й ПДВ до імпорту.
**Статус:** [x] виправлено — `PurchaseOrderImportAdapter.syncAfterDirectLineWrite` (ПДВ кожного
активного рядка + тотали агрегацією), `importPOLines` кличе його окремою транзакцією, якщо щось
записано. BR-PO-007; 3 кейси в `xlsx.po-lines-import-totals.spec.ts`, 3 — у
`document-line-import.adapter.spec.ts` (5 мутацій). Наживо: імпорт → `totalAmount` 98,00 = сума
рядків 98,00, ПДВ рядків 0,2 / 0,4 / 18 / 1.

## Session 2026-10-13 — Bug hunt `0e49cfda..HEAD`: звільнений не входить, повтори товару в поверненні, перегляд видалених документів, стандарт списків — наживо через API і в браузері (:3001)

## Bug #844 — [MEDIUM] Картка документа, який не завантажився, лишається «чернеткою» з діями: «Підтвердити» проводить документ наосліп

**Файл:** `apps/web/src/components/ui/StockDocumentCreateModal.tsx:246`, `PurchaseOrderCreateModal.tsx:585`,
`InvoiceCreateModal.tsx:385`, `CreateWorkOrderModal.tsx:545` (`viewOnly`)
**Severity:** MEDIUM
**Категорія:** frontend

**Опис:** Картки складського документа, замовлення постачальнику, рахунку й наряду до відповіді
`GET /<документ>/:id?withDeleted=true` тримали типовий стан «чернетка, не видалено». Якщо запит
завершувався помилкою (500, обрив мережі), цей стан лишався назавжди: над формою текст помилки,
а під ним — «Зберегти зміни» і кнопки переходу («Підтвердити», «Скасувати», «Замовлено»). Наживо
(відповідь 500 на завантаження): у всіх чотирьох картках «Зберегти зміни» є; у складському
документі є «Підтвердити» — запит підтвердження з порожнім номером, далі `POST …/transition` у
справжній документ, тобто незворотне проведення документа, якого користувач не бачив. Те саме
вікно (частку секунди) було при кожному відкритті; для видаленого документа — до появи смуги
«лише перегляд». У поверненні постачальнику це вже було закрито прапорцем `notLoaded`.
**Очікувана поведінка:** доки документ не завантажено, картка не дає жодної дії, що його змінює.
**Фактична поведінка:** після невдалого завантаження картка — редагована «чернетка» з переходами.
**Статус:** [x] виправлено — у чотирьох картках `loadedDocId` (ставиться лише успішною відповіддю,
скидається на початку завантаження), `notLoaded`, `viewOnly = isDeleted || notLoaded`; усі
запобіжники, що стояли на `isDeleted`, тепер на `viewOnly` (смуга «лише перегляд» — як і раніше
тільки для видаленого). Тест: `DocumentCards.not-loaded.test.tsx` (8 кейсів; без `|| notLoaded`
падають обидва кейси відповідної картки). Наживо після фіксу: при 500 кнопок збереження й
переходів немає в жодній із чотирьох карток.

## Bug #845 — [LOW] Кнопка видалення рядка в картці повернення постачальнику не має назви

**Файл:** `apps/web/src/components/ui/SupplierReturnCreateModal.tsx:829`
**Severity:** LOW
**Категорія:** frontend (a11y)

**Опис:** Кнопка-іконка (кошик) у рядку товару не мала ні `aria-label`, ні `title`: читач екрана
називав її просто «кнопка», підказки при наведенні не було. Після BR-PO-008 той самий товар стоїть
у документі кількома рядками, тож і за сусіднім текстом рядки не розрізнити. Наживо в браузері:
три кнопки без назви в картці чернетки з трьома рядками одного товару.
**Очікувана поведінка:** кожна кнопка видалення має доступну назву, що розрізняє рядки.
**Фактична поведінка:** кнопки без назви.
**Статус:** [x] виправлено — `aria-label="Видалити рядок N"` + `title`. Тест:
`SupplierReturnCreateModal.test.tsx` «у кожного рядка кнопка видалення має назву…» (заодно:
видалення одного з повторів прибирає саме його; без фіксу кейс падає).

## Session 2026-10-14 — Bug hunt `70365d81..HEAD`: каса як місце готівкових оплат — наживо в браузері (:3001) і через API, ролі RECEPTIONIST / ACCOUNTANT / STOREKEEPER

## Bug #846 — [MEDIUM] Сума понад місткість `Decimal(12,2)` у касі, оплаті клієнта й оплаті постачальнику дає 500

**Файл:** `packages/shared/src/schemas/forms/cash-operation.schema.ts:148`,
`packages/shared/src/schemas/forms/supplier-payment.schema.ts:24`, `apps/api/src/modules/payments/payments.dto.ts:26`
**Severity:** MEDIUM
**Категорія:** business-logic (валідація грошового поля)

**Опис:** Сума мала лише нижню межу (0,01). Наживо в картці каси: «Внести» 99999999999 →
банер «Внутрішня помилка сервера» (500, `numeric field overflow`). Те саме напряму:
`POST /payments` і `POST /supplier-payments` із сумою 99999999999 → 500. Нічого не записується
(транзакція відкочується), але користувач бачить безіменну помилку замість «сума завелика».
**Очікувана поведінка:** 400 із назвою поля, у картці — текст під полем суми.
**Фактична поведінка:** 500 «Внутрішня помилка сервера».
**Статус:** [x] виправлено (`67680169`) — спільна `MONEY_AMOUNT_MAX` (9 999 999 999,99): `.max()` у схемах касової
операції й оплати постачальнику (`v.cashOperation.amount.max`, `v.supplierPayment.amount.max`), `@Max` у
`CreatePaymentDto`. Тести: `cash-operation.schema.spec.ts` (межа й понад межу), `cash-registers.contract.spec.ts`
(«сума понад місткість колонки → 400»), `payments.money-model.spec.ts`, `supplier-payments.create.spec.ts`;
без стелі падають 4 кейси. Рахунок і решта документів мають ту саму прогалину — TECH-DEBT §10 п. 24.

## Bug #847 — [MEDIUM] Бухгалтер і приймальня на «Касі» отримують 403 на базову валюту й лишаються без колонки «У базовій»

**Файл:** `apps/web/src/hooks/api/useCash.ts:52` (`useBaseCurrency`), `apps/api/src/modules/settings/settings.controller.ts:79`
**Severity:** MEDIUM
**Категорія:** frontend / ролі

**Опис:** `useBaseCurrency` читає `GET /settings/organisation`, відкритий лише OWNER / ADMIN.
Наживо під тимчасовими акаунтами: RECEPTIONIST і ACCOUNTANT на `/cash` — `403 GET
/settings/organisation` (із повтором) при кожному відкритті; те саме на рахунках, нарядах,
взаєморозрахунках. Наслідок не лише шум у консолі: хук лишається без даних, каса вважається
«базовою», тож для каси в іншій валюті бухгалтер не бачить колонки «У базовій», а символ бази —
завжди «₴».
**Очікувана поведінка:** базову валюту читає кожна роль, якій показано екран із грошима.
**Фактична поведінка:** 403 для всіх, крім власника й адміністратора.
**Статус:** [x] виправлено (`6b66cf7f`) — `GET /settings/base-currency` (усі ролі, лише код валюти);
`useBaseCurrency` читає його. Тести: `settings.contract.spec.ts` (відповідь рівно `{ currency }`, ролі
маршруту проти `getOrganisation`), `useCash.mutations.test.tsx` «код валюти бере з маршруту для всіх
ролей». Інші місця, що читають `/settings/organisation` напряму (картка контрагента, довідники), не чіпались.

## Bug #848 — [MEDIUM] Після оплати з рахунку, із замовлення постачальнику чи виплати зарплати «Каса» показує старий залишок і історію

**Файл:** `apps/web/src/lib/cache-invalidation.ts:57` (`invalidatePaymentSideEffects`), `:101`
(`invalidatePurchaseSideEffects`), `apps/web/src/hooks/api/usePayroll.ts:149`
**Severity:** MEDIUM
**Категорія:** frontend (кеш суміжного ресурсу)

**Опис:** Список кас (у ньому залишок) має `staleTime` 5 хвилин, історія — 30 секунд. Кеш каси
скидала лише сама касова операція. Наживо: «Каса» (залишок 5 680,49) → замовлення постачальнику →
«Оплатити» 50 і 7 з цієї каси → назад у «Касу» через меню: залишок 5 680,49 (у базі 5 623,49),
у історії немає жодного з двох рядків; через 3 секунди — те саме. Так само після «Оплатити» в
рахунку й після виплати зарплати з каси.
**Очікувана поведінка:** будь-яка дія, що рухає готівку, скидає кеш каси.
**Фактична поведінка:** до 5 хвилин каса показує залишок до оплати.
**Статус:** [x] виправлено (`e9190b23`) — `invalidatePaymentSideEffects` і `invalidatePurchaseSideEffects`
скидають `cashKeys.all`; виплата зарплати з каси — теж. Тест: `lib/__tests__/cache-invalidation.test.ts`
(без рядків інвалідації падають 2 кейси).

## Bug #849 — [MEDIUM] Історія каси мовчки обрізається на 100 рядках

**Файл:** `apps/web/src/hooks/api/useCash.ts:79` (`useCashOperations`), `apps/web/src/app/(app)/cash/CashOperationsTab.tsx:298`
**Severity:** MEDIUM
**Категорія:** frontend

**Опис:** Web не передає `limit`, сервер віддає 100 найновіших рядків (BR-CASH-015), зсуву немає.
Наживо: каса «000 TST7 Історія» зі 105 операціями за день — у таблиці 100, жодного натяку, що
є ще 5; звірити касу за день чи тиждень за таким списком не можна. Підказка пошуку каже лише
«за приміткою або статтею», хоча пошук працює й за контрагентом.
**Очікувана поведінка:** запитувати максимум, який дає сервер (500), і казати, коли список обрізано.
**Фактична поведінка:** 100 рядків без пояснення.
**Статус:** [x] виправлено (`c5c830ac`) — вкладка просить `limit=500` (`CASH_HISTORY_LIMIT`, стеля сервера) і,
отримавши рівно стільки, пише «Показано останні 500 операцій… Звузьте період або скористайтесь пошуком»;
підказка пошуку називає й контрагента. Тести: `CashOperationsTab.states.test.tsx` (3 кейси; без третього
аргументу хука чи з `>` замість `>=` падають 2), `useCash.mutations.test.tsx` «межа рядків іде в запит».

## Bug #850 — [LOW] Помилка завантаження списку кас виглядає як «Кас немає — створіть касу»

**Файл:** `apps/web/src/app/(app)/cash/CashOperationsTab.tsx:176`
**Severity:** LOW
**Категорія:** frontend (стан помилки)

**Опис:** Вкладка «Операції» не читає помилку `useCashRegisters`. Наживо (`page.route` → 500 на
`GET /cash-registers`): порожній стан «Кас немає. Створіть касу у вкладці „Каси“…» — користувач
із сотнею кас бачить пораду створити касу, кнопки повтору немає.
**Очікувана поведінка:** смуга помилки з «Повторити», без порожнього стану.
**Фактична поведінка:** порожній стан замість помилки.
**Статус:** [x] виправлено (`ef223c3f`) — помилка списку кас без даних у кеші → `ListLoadError` з «Повторити».
Тест: `CashOperationsTab.states.test.tsx` «помилка, а не порожньо» + контролі (кас справді немає; список
є, впало фонове оновлення); без гілки помилки кейс падає.

## Bug #851 — [LOW] Комірник бачить «Оплатити» в картці замовлення постачальнику: картка оплати порожня, чотири запити 403

**Файл:** `apps/web/src/components/ui/PurchaseOrderCreateModal.tsx:1191`
**Severity:** LOW
**Категорія:** frontend / ролі

**Опис:** Кнопка не залежить від ролі, а `POST /supplier-payments` і довідники картки оплати
дозволені лише OWNER / ADMIN / ACCOUNTANT. Наживо під тимчасовим STOREKEEPER: кнопка є; клік →
`403 GET /supplier-payments?purchaseOrderId=…`, `/bank-accounts`, `/cash-registers`,
`/payment-methods`; картка «Оплата постачальнику» з порожніми списками каси й способу оплати, яку
неможливо заповнити.
**Очікувана поведінка:** кнопки немає в ролі, якій оплата заборонена.
**Фактична поведінка:** мертва картка й 403 у консолі.
**Статус:** [x] виправлено (`4ce078cb`) — кнопка лише для `SUPPLIER_PAYMENT_ROLES` (OWNER / ADMIN / ACCOUNTANT).
Тест: `PurchaseOrderCreateModal.pay-role.test.tsx` (власник і адміністратор бачать, комірник — ні; без
умови кейс комірника падає).

## Bug #852 — [LOW] У палітрі команд немає «Каси»: запит «оплата» веде лише в «Розрахунки»

**Файл:** `apps/web/src/lib/commands.ts:26`
**Severity:** LOW
**Категорія:** frontend

**Опис:** Після рішення «каса — місце готівкових оплат» сторінок оплат немає, а палітра (Ctrl+K)
каси не знає. Наживо: «Каса» → «Нічого не знайдено»; «Оплат» → лише «Розрахунки».
**Очікувана поведінка:** «Каса» знаходиться за назвою і за словами «оплата», «готівка» — у ролей,
яким доступна сторінка.
**Фактична поведінка:** команди немає.
**Статус:** [x] виправлено (`e395e629`) — команда `nav:cash` (ролі пункту меню, слова «готівка», «оплата»,
«внести», «видати»). Тест: `lib/__tests__/commands.cash.test.ts` (5 кейсів, зокрема ролі команди = ролі
пункту меню).

## Bug #853 — [LOW] Картка касової операції закривається по Escape разом із введеним, без запиту

**Файл:** `apps/web/src/app/(app)/cash/CashOperationModal.tsx:254`
**Severity:** LOW
**Категорія:** frontend

**Опис:** Решта карток документів (оплата постачальнику, рахунок, наряд) питає перед закриттям із
незбереженими змінами (`useDirtyForm`, вимикається налаштуванням). Нова картка каси — ні. Наживо:
сума 777, привід «Оплата контрагента», обраний клієнт → Escape → картка закрита, введене втрачено.
**Очікувана поведінка:** запит «Є незбережені зміни», як в інших картках.
**Фактична поведінка:** мовчазне закриття.
**Статус:** [x] виправлено (`5f6254d1`) — `useDirtyForm` + `DirtyConfirmDialog`: уведеним вважається сума,
контрагент, працівник, підстава, примітка (привід і підставлена стаття — ні). Тест:
`CashOperationModal.test.tsx`, блок «закриття з уведеним» (4 кейси; без запиту падають 2).

## Bug #854 — [MEDIUM] Частково оплачений рахунок зникає зі звіту ПДВ і з лічильника «рахунки до сплати»

**Файл:** `apps/api/src/modules/reports/reports.service.ts:476`, `apps/api/src/modules/dashboard/dashboard.service.ts:97`
**Severity:** MEDIUM
**Категорія:** business-logic (звіти)

**Опис:** Обидва відбори перелічують статуси рахунку вручну й не знають `PARTIALLY_PAID`: звіт ПДВ
бере `SENT / PAID / OVERDUE`, лічильник дашборда — `DRAFT / SENT / OVERDUE`. Часткова оплата
(«Оплатити» в рахунку з сумою, меншою за залишок, — наживо 100 із 300 → `PARTIALLY_PAID`)
прибирає рахунок із податкового зобов'язання періоду, доки його не доплатять, і з числа
неоплачених, хоча до сплати лишається 200.
**Очікувана поведінка:** виставлений рахунок із частковою оплатою лишається і в ПДВ, і серед
неоплачених.
**Фактична поведінка:** випадає з обох.
**Статус:** [x] виправлено (`a4281e5d`) — `PARTIALLY_PAID` додано в обидва відбори і в перелік статусів
рахунку конструктора звітів. Тести: `reports.service.spec.ts` «vatReport: ПДВ рахунків — усі виставлені
статуси», `dashboard.service.spec.ts` (перелік статусів); без фіксу падають обидва. Запасний шлях
дашборда у web (`GET /invoices?status=SENT`) — TECH-DEBT §10 п. 26.

## Session 2026-10-14 — Bug hunt `b741cfa5..HEAD`: сторно касової операції — наживо в браузері (:3001) і через API, ролі RECEPTIONIST / ACCOUNTANT

Наживо пройдено: сторно оплати за нарядом «Оплачено» (одна оплата й дві, 0,01 + решта; повторна
оплата тим самим нарядом і її сторно), аванс, оплата постачальнику частинами й графік оплат,
повернення клієнту й від постачальника, «під звіт», межі залишку каси, причина 500 / 501 / пробіли,
повтор із тим самим ключем ідемпотентності після 400, Escape на кроці підтвердження, обрив мережі
й повтор, бонуси (сторно до й після списання балів), акт звірки PDF, конструктор звітів, uk/en.
Розбіжностей у регістрах (каса, баланс, «сплачено», статуси, графік, бали) не знайдено.
Рахунок «Прострочено» після сторно повної оплати стає «Надіслано» до нічної позначки — це
затверджене власником правило (BR-CASH-024), тому питання, а не баг: TECH-DEBT §10 п. 30.

## Bug #855 — [LOW] Довга причина сторно без пробілів розтягує історію каси: суми всіх рядків за екраном

**Файл:** `apps/web/src/app/(app)/cash/CashOperationsTab.tsx:465`
**Severity:** LOW
**Категорія:** frontend

**Опис:** Колонка «Привід» не переносить слово, довше за ширину колонки. Причина сторно (до 500
символів) показується двічі — у рядку сторно й у позначці «Сторновано: …» оригіналу. Наживо
(1280 px): причина з 500 символів без пробілів (вставлене посилання чи номер) — таблиця стала
4596 px при контейнері 1014 px; колонки «Контрагент», «Підстава», «Сума» ВСІХ рядків сторінки пішли
за горизонтальну прокрутку. Та сама вада є в примітці ручної операції (вона теж до 500 символів),
сторно лише додало другий шлях і подвоїло текст.
**Очікувана поведінка:** довгий текст переноситься в межах колонки, суми видно без прокрутки.
**Фактична поведінка:** таблиця розтягується на ширину найдовшого «слова».
**Статус:** [x] виправлено (`8beec215`) — `wrap-anywhere` на комірці «Привід». Тест: E2E
`cash-reversal.spec.ts` «довга причина без пробілів не розтягує історію: суми видно» — без фіксу
падає (таблиця 6575 px у контейнері 1014 px), з фіксом зелений.

## Bug #856 — [LOW] Тести межі історії каси (500 рядків) падають за тайм-аутом під навантаженням

**Файл:** `apps/web/src/app/(app)/cash/__tests__/CashOperationsTab.states.test.tsx:99`
**Severity:** LOW
**Категорія:** test-coverage (flaky)

**Опис:** Два кейси Bug #849 рендерять 500 рядків історії синхронно. Колонка «Сторнувати» (кнопка з
іконкою й підказкою в кожному рядку) зробила рендер дорожчим: окремо файл — 1,3 с на кейс (без
колонки 0,85 с), а під паралельним навантаженням (три прогони web разом з api) — 5,3–6,4 с, і обидва
кейси падають із «Test timed out in 5000ms» (3 з 3 прогонів). Перший baseline цієї сесії впав саме
так (`2 failed | 209 passed`), повтор окремо — зелений.
**Очікувана поведінка:** кейс, що свідомо рендерить стелю історії, має запас часу під навантаженням.
**Фактична поведінка:** дефолтні 5 с — хибне падіння.
**Статус:** [x] виправлено (`a84b1562`) — явний тайм-аут 20 с лише цим двом кейсам. Перевірка: те саме
навантаження (три прогони web + api-спеки каси) — до фіксу 3 з 3 прогонів червоні, після — 3 з 3 зелені.

## Session 2026-10-14 — Bug hunt `1e8dfc30..HEAD`: каса за замовчуванням способу оплати, поле «Каса» у вікні «Оплатити» рахунку (BR-PAY-019) — наживо в браузері (:3001) і через API, роль RECEPTIONIST

## Bug #857 — [LOW] Каса за замовчуванням поза першими 200 пропонується рахунку іншої валюти

**Файл:** `apps/web/src/app/(app)/invoices/page.tsx:364`
**Severity:** LOW
**Категорія:** frontend (гроші, валюта)

**Опис:** Вікно «Оплатити» відсіює каси, валюта яких не збігається з валютою рахунку. Але касу за
замовчуванням способу, яка не потрапила в перші 200 списку кас, воно дописує в перелік за назвою від
сервера — не знаючи її валюти. Наживо: каса «ЯЯЯ TST9 Каса за межею» (UAH, 659 кас у базі — поза
першими 200) як каса за замовчуванням способу «000 TST9 Спосіб каса за межею»; рахунок у USD → вікно
пропонує й одразу обирає гривневу касу поруч із доларовими, «Підтвердити оплату» → 400 «Валюта оплати
має збігатися з валютою рахунку».
**Очікувана поведінка:** каса іншої валюти не пропонується ніколи — і з першої сотні, і поза нею.
**Фактична поведінка:** гривнева каса обрана для доларового рахунку, касир дізнається про це з відмови.
**Статус:** [x] виправлено (`4c2c7e0c`) — `GET /payment-methods` віддає `defaultDestinationCurrencyCode`
(валюта каси чи рахунку-призначення), вікно дописує касу за замовчуванням поза переліком лише у валюті
рахунку. Тести: `payment-methods.destination.spec.ts` «список несе код валюти…» і
`InvoicesPage.pay-cash-register.test.tsx` «каса за замовчуванням поза переліком…» — без фіксу обидва
червоні. Наживо після фіксу: доларовий рахунок — у полі лише доларові каси, гривневий — «ЯЯЯ TST9…» обрано.

## Bug #858 — [MEDIUM] Порожнє поле «Каса» без пояснення: збій завантаження кас і рахунок без каси у своїй валюті

**Файл:** `apps/web/src/app/(app)/invoices/page.tsx:378`
**Severity:** MEDIUM (обов'язкове поле, яке годує запит, що мовчки впав — `T1.3-004`)
**Категорія:** frontend (стан помилки)

**Опис:** Поле «Каса» обов'язкове для готівки, а його перелік — запит `GET /cash-registers`. Наживо
(перехоплено відповідь 500): вікно показує порожній список і червоне «Для оплати готівкою оберіть касу»
— обирати нема з чого, про збій ані слова, повторити нічим, крім закриття вікна. Те саме бачить касир
доларового рахунку, коли в організації немає жодної доларової каси: підказка просить обрати касу,
якої не існує.
**Очікувана поведінка:** збій завантаження — текст помилки в полі; жодної каси у валюті рахунку —
так і сказано, з кодом валюти.
**Фактична поведінка:** в обох випадках — «оберіть касу» над порожнім списком.
**Статус:** [x] виправлено (`4c2c7e0c`) — збій завантаження кас: «Не вдалося завантажити каси — закрийте
вікно й відкрийте знову» (повторне відкриття перечитує перелік — перевірено наживо); жодної каси у валюті
рахунку: «Немає жодної каси у валюті USD». Тести: `InvoicesPage.pay-cash-register.test.tsx` — два кейси,
без фіксу обидва червоні.

## Bug #859 — [LOW] Для monobank QR вікно показує поле «Каса», яке нічого не змінює

**Файл:** `apps/web/src/app/(app)/invoices/page.tsx:347`
**Severity:** LOW
**Категорія:** frontend (показане ≠ застосоване)

**Опис:** Поле «Каса» з'являється для будь-якого способу, у якого в НДІ задано касу за замовчуванням.
Для `monobank_qr` кнопка вікна — «Показати QR»: вона відкриває QR і не шле ні каси, ні оплати; оплату
потім створює сервер за способом оплати. Наживо (відповідь `/payment-methods` з касою для
`monobank_qr`): поле «Каса» є, касир може обрати іншу — вибір ніде не використовується.
**Очікувана поведінка:** для QR-оплати поля «Каса» немає — гроші йдуть туди, куди скаже спосіб оплати.
**Фактична поведінка:** поле є й мовчки ігнорується.
**Статус:** [x] виправлено (`4c2c7e0c`) — для `monobank_qr` поля «Каса» немає. Тест:
`InvoicesPage.pay-cash-register.test.tsx` «monobank QR із касою за замовчуванням…» — без фіксу червоний.

## Session 2026-10-15 — Bug hunt `d4308dfd..HEAD`: «Рознести як» у вікні «Новий банківський платіж» (BR-BANK-041), спільні поля рознесення, фільтри `GET /invoices` — наживо в браузері (:3001) і через API (збірка API `955ae996`), ролі ACCOUNTANT / RECEPTIONIST / STOREKEEPER

## Bug #860 — [MEDIUM] Рознесення у вікні рядка не оновлює інші розділи: рахунок «Надіслано» після оплати

**Файл:** `apps/web/src/hooks/api/useBankStatements.ts:136` (match), `:230` (reconcile), `:256` (unreconcile), `:190` (внесення з рознесенням)
**Severity:** MEDIUM
**Категорія:** frontend (крос-ресурсна інвалідація, `T1.3-012`)

**Опис:** Рознесення вхідного рядка окремим вікном (`POST …/match`) створює оплату клієнта, але
мутація збиває лише список банківських платежів. Наживо: сторінка «Рахунки» відкрита, потім
«Банківські платежі» → «Рознести» рядок на 40 ₴ → «Оплата рахунку» → у базі рахунок `PAID`; перехід
меню на «Рахунки» показує той самий рахунок «Надіслано» (кеш 30 с). Так само повернення клієнту
(`reconcile CLIENT_REFUND`) не оновлює борг контрагента, оплата постачальнику (і `reconcile`, і
внесення з рознесенням) — залишок за замовленням постачальнику («графік оплат»), а скасування
рознесення — борг клієнта / постачальника й замовлення.
**Очікувана поведінка:** наслідки в інших розділах однакові для внесення з рознесенням і рознесення
окремим вікном (BR-BANK-041) і видні одразу.
**Фактична поведінка:** застарілі «сплачено»/статус рахунку, борг, залишок за замовленням до 30 с.
**Статус:** [x] виправлено (`a7ed19db`) — `match` збиває ті самі списки, що й оплата клієнта
(`invalidatePaymentSideEffects`); оплата постачальнику (`reconcile`, внесення з рознесенням, скасування)
— ще й замовлення постачальнику та борги; повернення клієнту — борги. Наживо після фіксу той самий шлях
показує «Оплачено». Тест: `useBankStatements.mutations.test.tsx` — 5 кейсів, без фіксу червоні.

## Bug #861 — [LOW] Escape у пікері вікна рознесення рядка закриває й саме вікно

**Файл:** `apps/web/src/components/ui/MatchBankTransactionModal.tsx:98`, `apps/web/src/components/ui/MatchOutgoingBankTransactionModal.tsx:186`
**Severity:** LOW
**Категорія:** frontend (вкладена модалка, docs/GOTCHAS.md 2026-10-12)

**Опис:** Спільні поля рознесення вміють ставити прапорець «відкрито пікер» (`pickerOpenRef`), але
вікна рознесення рядка його не передають і `onClose` не стережуть. Наживо: «Рознести» вхідного рядка
→ «Обрати» контрагента → Escape → закрито і пікер, і вікно; вихідний рядок → «Оплата постачальнику» →
«Обрати» постачальника → Escape → те саме. У вікні «Новий банківський платіж» той самий Escape
закриває лише пікер.
**Очікувана поведінка:** Escape у пікері закриває лише пікер.
**Фактична поведінка:** закривається і вікно рознесення з обраним видом і полями.
**Статус:** [x] виправлено (`02f18bd4`) — обидва вікна передають полям `pickerOpenRef` і не закриваються, поки пікер
відкритий. Наживо після фіксу: Escape у пікері — відкрите лише вікно рознесення (вхідне й вихідне).
Тести: `MatchBankTransactionModal.test.tsx`, `MatchOutgoingBankTransactionModal.test.tsx` — по кейсу,
без фіксу червоні.

## Bug #862 — [LOW] «Новий банківський платіж» закривається по Escape з уведеним без запиту, і з кроку підтвердження теж

**Файл:** `apps/web/src/components/ui/BankTransactionCreateModal.tsx:312`
**Severity:** LOW
**Категорія:** frontend (як Bug #853)

**Опис:** Решта карток документів (оплата постачальнику, касова операція, рахунок) питають перед
закриттям із незбереженим (`useDirtyForm`). Вікно платежу — ні, хоча з розділом «Рознести як» у ньому
до десятка полів. Наживо: рахунок, сума 100, призначення, «Оплата рахунку», клієнт, рахунок клієнта →
«Внести й рознести» → на кроці підтвердження (кнопки «Назад» / «Підтвердити») Escape → вікно закрите,
усе введене втрачено.
**Очікувана поведінка:** на кроці підтвердження Escape — як «Назад»; на формі з уведеним — запит
«Є незбережені зміни», як в інших картках.
**Фактична поведінка:** мовчазне закриття з втратою введеного.
**Статус:** [x] виправлено (`5f53ffaf`) — `useDirtyForm` + `DirtyConfirmDialog`, як у Bug #853: уведеним вважається
сума, реквізити, призначення, обраний вид і крок підтвердження (рахунок, напрям, дата — ні). На кроці
підтвердження Escape питає «Є незбережені зміни», «Скасувати» лишає підтвердження (окремого «Escape =
Назад» не робив — один механізм для обох кроків). Escape у самому запиті закриває лише запит
(`closingRef`, знімається після події). Наживо перевірено всі переходи. Тести:
`BankTransactionCreateModal.allocation.test.tsx` — 3 кейси, два без фіксу червоні (третій — контроль
«порожнє вікно закривається без запиту»).

## Bug #863 — [LOW] Рахунок клієнта, обраний ПІСЛЯ суми, більшої за його залишок, приймається

**Файл:** `apps/web/src/components/ui/BankTransactionCreateModal.tsx:241`
**Severity:** LOW
**Категорія:** frontend (правило діє лише при одному порядку вводу)

**Опис:** Правило «сума, більша за залишок обраного рахунку, скидає рахунок» стоїть лише на зміні
суми. Наживо: сума 301 → «Оплата рахунку» → обрати рахунок із залишком 300 → крок підтвердження
обіцяє «проведено оплату рахунку … на 301,00 ₴», сервер відмовляє («Сума перевищує залишок»).
**Очікувана поведінка:** суму, більшу за залишок обраного рахунку, вікно не відправляє за будь-якого
порядку вводу — помилка під полем рахунку.
**Фактична поведінка:** залежить від порядку: сума після рахунку — рахунок скинуто, рахунок після
суми — підтвердження й відмова сервера.
**Статус:** [x] виправлено (`6d325afe`) — перевірка «сума ≤ залишок обраного рахунку» ще й під час відправки: помилка
під полем рахунку «Сума платежу більша за залишок до сплати за рахунком (300,00)», без підтвердження й
запиту (uk/en). Наживо після фіксу — саме так. Тест: `BankTransactionCreateModal.allocation.test.tsx`
«рахунок обрано ПІСЛЯ суми…» — без фіксу червоний; кейс серверної відмови переведено на суму в межах
залишку (рахунок оплатили паралельно). E2E `bank-allocation.spec.ts` «рознесення не вдалося» спирався
саме на цей порядок вводу — тепер відмову дає рахунок, скасований через API на кроці підтвердження.

## Bug #864 — [LOW] Пікер рахунку клієнта показує «₴» біля суми рахунку в будь-якій валюті

**Файл:** `apps/web/src/components/ui/IncomingAllocationFields.tsx:223`
**Severity:** LOW
**Категорія:** frontend (гроші без своєї валюти)

**Опис:** Рядок пікера рахунку — `${fmtMoney(inv.amount)} ₴`, хоча `InvoiceResponseDto` віддає
`currencyCode`. Рахунок на 100 USD показано як «100,00 ₴»; з доларового банківського рахунку пікер
пропонує гривневі рахунки без жодної різниці на вигляд, а сервер потім відмовляє («Валюта оплати має
збігатися з валютою рахунку»).
**Очікувана поведінка:** сума рахунку з його валютою (`fmtBankCurrencySuffix`).
**Фактична поведінка:** завжди «₴».
**Статус:** [x] виправлено (`a92d1631`) — `fmtBankCurrencySuffix(inv.currencyCode)`. Наживо: «77,00 USD» поруч із
«300,00 ₴». Рахунки іншої валюти пікер і далі показує — валюту перевіряє сервер. Тест:
`MatchBankTransactionModal.test.tsx` «пікер рахунку: сума рахунку з його валютою» — без фіксу червоний.

## Session 2026-10-15 — Bug hunt `5b3b307e..HEAD`: друк наряд-замовлення і рахунку з наряду, логотип і реквізити організації в НДІ — наживо (власний API зі свіжої збірки на :3010, web на :3012), PDF розібрано pdfjs і відмальовано, ролі MECHANIC / ACCOUNTANT

## Bug #865 — [MEDIUM] Друкований наряд, рахунок і акт виконаних робіт ставлять «грн» біля сум у будь-якій валюті

**Файл:** `apps/api/src/modules/pdf/pdf.service.ts` (`fmtMoney`)
**Severity:** MEDIUM
**Категорія:** business-logic (гроші без своєї валюти, клас Bug #864)

**Опис:** `fmtMoney` друкує `«… грн»` завжди, а рахунок і наряд мають власну валюту (`currencyId`,
мультивалюта Фаза 3). Наживо: рахунок `000 TST друк USD` (валюта USD) — PDF «Разом: 0,00 грн».
До цього diff-у там стояв «₴» — та сама помилка; огляд поміняв знак, але не джерело валюти.
**Очікувана поведінка:** суми документа — у його валюті: «грн» для UAH, код валюти для інших
(як `fmtBankCurrencySuffix` у web).
**Фактична поведінка:** «грн» біля доларових сум.
**Статус:** [x] виправлено (`ce995169`) — сервіси наряду, рахунку й акта передають код валюти
документа, `fmtMoney` друкує «грн» для гривні й код для інших. Наживо після фіксу: наряд USD —
«Разом: 12,00 USD», рахунок USD — «0,00 USD», гривневий наряд — «1 980,00 грн». Тести:
`pdf.service.spec.ts` «документ в іншій валюті…» / «гривня або валюту не передано…»,
`work-orders.print.spec.ts`, `invoices.pdf.spec.ts`, `completion-acts.pdf-totals.spec.ts` «валюта …
іде в PDF» — кожен червоний на мутанті без фіксу.

## Bug #866 — [LOW] Години й кількість у PDF друкуються з крапкою: «1.5» замість «1,5»

**Файл:** `apps/api/src/modules/pdf/pdf.service.ts` (`worksTable`, `partsTable`, таблиці рахунку й акта)
**Severity:** LOW
**Категорія:** frontend (локаль друкованого документа)

**Опис:** Колонки «Норма, год» / «Факт, год» нового наряд-замовлення і «Кіл.» усіх документів — це
`String(n)`. Наживо: робота з нормою 1,5 год — у PDF наряду «1.5», поруч суми «1 200,00 грн» з комою.
**Очікувана поведінка:** число в українському форматі, як суми: «1,5», «0,25».
**Фактична поведінка:** «1.5».
**Статус:** [x] виправлено (`3a7551c9`) — `fmtQty` (uk-UA, до 3 знаків) для годин і кількості в
усіх таблицях. Наживо: «1,5», «0,25». Тести: `pdf.org-header.spec.ts` (роботи наряду — очікування
«1.5» замінено на «1,5»), `pdf.service.spec.ts` «кількість у рядку…» — червоні на мутанті `String(n)`.

## Bug #867 — [LOW] Рядок банківських реквізитів у шапці PDF рветься посеред реквізиту

**Файл:** `apps/api/src/modules/pdf/pdf.service.ts` (`header`)
**Severity:** LOW
**Категорія:** frontend (вигляд друкованого документа)

**Опис:** Реквізити рядка шапки з'єднано звичайними пробілами, тож pdfmake переносить де завгодно.
Наживо (відмальований PDF наряду з логотипом): «IBAN: … Банк: ТСТ» / «Банк МФО: 322313»; у рахунку —
«… МФО:» / «322313»: назва банку й МФО розірвані між рядками.
**Очікувана поведінка:** переноситься лише між реквізитами, кожен «Підпис: значення» — цілим.
**Фактична поведінка:** перенос усередині реквізиту.
**Статус:** [x] виправлено (`e1fac2d4`) — усередині реквізиту нерозривні пробіли. Наживо
(відмальований рахунок): «IBAN: … Банк: ТСТ Банк» / «МФО: 322313» — реквізити цілі. Тест:
`pdf.org-header.spec.ts` «реквізит цілий…» — червоний без фіксу.

## Bug #868 — [MEDIUM] Рахунок з наряду губить одиницю товару: наряд «1 Пак × 450», рахунок «1 шт × 450»

**Файл:** `apps/api/src/modules/invoices/invoices.service.ts` (`writeLinesFromWorkOrder`, `generatePdf`, `addLine`)
**Severity:** MEDIUM
**Категорія:** business-logic (не в цьому diff-і — з'явилось разом із мультиодиницями `c6d89fc3`)

**Опис:** Наживо: товар у наряді в альтернативній одиниці «Пак» (коефіцієнт 10), кількість 1, ціна 450.
Друкований наряд — «1 Пак 450,00 грн» (правильно, `unitOfMeasureId` рядка), рахунок із того ж наряду
— «1 шт 450,00 грн»: `writeLinesFromWorkOrder` не переносить одиницю рядка товару, а PDF і картка
рахунку беруть базову одиницю товару. Окремо: додати рядок рахунку з альтернативною одиницею не можна
взагалі — `addLine` шукає `goodUoM` за `id`, а `InvoiceLine.unitOfMeasureId` — FK на
`UnitOfMeasure` (GoodUoM.id → 400 «Порушення зовнішнього ключа», UnitOfMeasure.id → 404). Роботи
в рахунку з наряду мають кількість у годинах, а одиницю «шт».
**Очікувана поведінка:** рахунок з наряду має ті самі одиниці, що й наряд.
**Фактична поведінка:** два документи одного наряду розходяться в одиниці при однаковій ціні.
**Статус:** [x] виправлено 2026-10-22 (техборг): рядок рахунку з наряду й клон несуть
`unitOfMeasureId`; картка й PDF показують одиницю рядка (коефіцієнт — `GoodUoM` пари товар/одиниця);
`addLine` шукає пару за `UnitOfMeasure.id`, як наряд (BR-INV-021, `invoices.line-units.spec.ts`).
Лишається питання власнику про одиницю робіт («год») — `docs/TECH-DEBT.md` §11.

## Session 2026-10-15 — Bug hunt `e6960201..HEAD`: оплата наряду з документа наряду (аванс / оплата), рахунок наряду — дзеркало, каса з підставою-нарядом, спільне вікно `ClientPaymentModal` — наживо (власний API зі свіжої збірки на :3010, web на :3012), ролі MECHANIC / STOREKEEPER

Наживо підтверджено без зауважень: «Оплатити» для DRAFT…INVOICED і немає для PAID / ARCHIVED /
CANCELLED / видаленого; заголовки «Аванс за нарядом» / «Оплата наряду»; сума за замовчуванням =
залишок; 0 / −5 / понад залишок — помилка у вікні без запиту; готівка без каси — кнопка неактивна,
API 400; каси лише у валюті наряду; подвійний клік — одна оплата; аванс → `PREPAYMENT`, баланс у
кредит, «Виконано» гасить борг авансом; повний аванс → «Виконано» сам іде в «Оплачено» (сторінка й
картка); акт на сплаченому наряді → рахунок-чернетка зі сплаченим = сума; рахунок наряду ↔ наряд в
обидва боки, ручний «Оплачено» рахунку наряду — 400 і немає в меню; сторно — наряд «Виставлено»,
рахунок перераховано, баланс; скасування / видалення сплаченого, сума нижче сплаченого, зміна
валюти — 400; каса з підставою-нарядом (аванс, оплата, «Скасовано» / «Оплачено» — 400 з текстом);
USD — одна курсова різниця на наряд у трьох сценаріях; паралельні оплати — одна проходить.

## Bug #869 — [HIGH] Картка наряду закривається після «Зберегти зміни», хоча сервер відхилив видалення рядка

**Файл:** `apps/web/src/components/ui/CreateWorkOrderModal.tsx` (`save`, видалення рядків і товарів)
**Severity:** HIGH
**Категорія:** frontend (мовчазна втрата відмови сервера)

**Опис:** Видалені рядки й товари картка шле паралельно через `Promise.allSettled` і результатів не
дивиться: список «видалених» очищається, далі картка закривається. Відмову сервера раніше майже не
можна було отримати, а з BR-WO-015 вона звичайна. Наживо: наряд «Затверджено», аванс 1100, один рядок
(разом 2400) → «Видалити роботу» → «Зберегти зміни» → `DELETE …/lines/:id` 400 «Сума наряду 0.00
стала б меншою за сплачене 1100.00 — спершу сторнуйте оплату», а картка закрилась без повідомлення;
рядок лишився в наряді.
**Очікувана поведінка:** текст відмови в картці, картка відкрита, повторне «Зберегти» пробує знову.
**Фактична поведінка:** картка закрита, помилки немає, користувач вважає рядок видаленим.
**Статус:** [x] виправлено (`b75f352d`) — відхилені DELETE лишаються в черзі на повтор, перша відмова
показується в картці. Наживо після фіксу: картка відкрита, текст «…спершу сторнуйте оплату», наряд
не змінився. Тест: `CreateWorkOrderModal.save-delete-error.test.tsx` (2 кейси; кейс відмови червоний
на коді до фіксу).

## Bug #870 — [MEDIUM] Вікно «Оплатити» наряду пропонує QR-способи PrivatBank QR і LiqPay QR

**Файл:** `apps/web/src/components/ui/ClientPaymentModal.tsx` (фільтр способів оплати)
**Severity:** MEDIUM
**Категорія:** frontend (гроші: оплата, якої не було)

**Опис:** QR-сценарій є лише в рахунку (BR-PAY-021, дос'є payments «QR лише для рахунку»), тож для
наряду вікно мало ховати QR-способи. Ховався лише `monobank_qr`, а setup створює ще `privat24_qr` і
`liqpay_qr`. Наживо у вікні «Аванс за нарядом»: «PrivatBank QR», «LiqPay QR» у переліку; обраний
такий спосіб одразу реєструє оплату, хоча жодного QR клієнт не бачив, а з `requiresFiscal` (так їх
створює setup) ставить фіскальний чек.
**Очікувана поведінка:** у вікні наряду немає жодного `*_qr`.
**Фактична поведінка:** два QR-способи доступні й проводять оплату без QR.
**Статус:** [x] виправлено (`73eb1eff`) — без QR-сценарію ховаються всі коди `<шлюз>_qr`. Наживо після
фіксу: у вікні наряду QR-способів немає; у вікні рахунку перелік не змінився. Тест:
`ClientPaymentModal.test.tsx` «наряд: жодного QR-способу…» (червоний на коді до фіксу).

## Session 2026-10-15 — календар: картки дня в «Місяці», легенда «?», лічильники «Дня» (tester, `2c9df746..1f24da04`)

Наживо на власному API :3010 і web :3012: 6 нарядів через інтерфейс (чернетка, погоджено, в роботі,
призупинено, виконано, скасовано), записи через «+ Слот» / «Новий запис» (зокрема 17:00 + 5 год через
межу місяця 31.10 → 01.11 і минулі/сьогоднішні — під `page.clock`), правка часу й наряду в формі.

## Bug #871 — [MEDIUM] Механік у «Місяці» бачить «Новий запис» і редаговану форму запису — збереження 403

**Файл:** `apps/web/src/app/(app)/calendar/useCalendarState.ts`, `page.tsx`, `CalendarMonthView.tsx`
**Severity:** MEDIUM
**Категорія:** frontend (ролі: дія, на яку немає права)

**Опис:** сторінку календаря відкриває MECHANIC (`useRequireAuth` з MECHANIC), а `POST/PATCH/DELETE
/calendar/slots` — лише OWNER/ADMIN/RECEPTIONIST. Нові входи виду «Місяць» цього не враховують:
дія «Новий запис на цю дату» є, клік по картці відкриває «Редагування слоту» з «Оновити» і
«Видалити». Наживо під тимчасовим механіком: картка 20.10 → «Оновити» → `PATCH` 403, у формі
«Недостатньо прав для виконання цієї дії». Те саме давно було у виді «День» («+ Слот», клік по
блоку, перетягування) — тепер на два кліки ближче.
**Очікувана поведінка:** механік бачить запис лише для перегляду; дій створення й зміни немає.
**Фактична поведінка:** дії показані, кожна закінчується 403.
**Статус:** [x] виправлено (`7b45ccee`) — `canManageCalendarSlots(role)` (дзеркало `@Roles`): без
права немає «+ Слот» і «Новий запис», форма — «Перегляд слоту» з поясненням, малювання, межі й
перетягування нічого не роблять. Наживо під механіком після фіксу: «+ Слот» 0, «Новий запис» 0,
картка → «Перегляд слоту», лише «Закрити»; адміністратор — без змін. Тести:
`CalendarSlotModal.read-only.test.tsx` (2), `CalendarMonthView.cards` +1, `useCalendarState.month` +1;
кожен червоний без свого запобіжника.

## Bug #872 — [LOW] Дії клітинки місяця на сенсорному екрані — цілі 20×20 px впритул (WCAG 2.5.8)

**Файл:** `apps/web/src/app/(app)/calendar/CalendarMonthView.tsx` (`CELL_ACTION`, «ще N», картка)
**Severity:** LOW
**Категорія:** frontend / a11y

**Опис:** на сенсорному екрані (`pointer: coarse`) дії показані завжди, але «Відкрити день» і «Новий
запис» — 20×20 px із проміжком 2 px; «ще N» — 15 px заввишки; картки — 19,8 px із проміжком 2 px.
Наживо (Playwright `hasTouch`+`isMobile`, 1280): кола 24 px навколо сусідніх цілей перетинаються —
WCAG 2.5.8 не виконано, промах по «Новий запис» відкриває інший день.
**Очікувана поведінка:** на `pointer: coarse` кожна ціль ≥ 24×24 px.
**Фактична поведінка:** 20×20 / 15 / 19,8 px.
**Статус:** [x] виправлено (`d4887c76`) — на `pointer-coarse` дії 24×24 з проміжком 4 px, картки
й «ще N» мін. 24 px; десктоп без змін (20×20, 19,8). Наживо після фіксу (hasTouch): 24/24/24 px.
Тест: `CalendarMonthView.cards` «сенсорний екран… 24 px» (червоний без будь-якого з класів).

## Bug #873 — [LOW] Номер минулого дня в «Місяці» — контраст 4,0:1 у світлій темі (WCAG 1.4.3)

**Файл:** `apps/web/src/app/(app)/calendar/CalendarMonthView.tsx` (`opacity-60` на номері дня)
**Severity:** LOW
**Категорія:** frontend / a11y

**Опис:** номер минулого дня блідне через `opacity-60` поверх фону завантаженості. На
найзавантаженішому минулому дні (7.10, 15 записів) — 4,0:1, на 14.10 — 4,3:1 (текст 14 px — норма
4,5:1). Темна тема — 4,8:1. Виміряно в браузері: колір із прозорістю, накладений на фон клітинки.
**Очікувана поведінка:** ≥ 4,5:1 в обох темах, день лишається блідішим за майбутні.
**Фактична поведінка:** 4,0:1 у світлій темі.
**Статус:** [x] виправлено (`5fa9a7c4`) — `opacity-70`: наживо 5,3:1 (7.10) і 5,9:1 (14.10) світла,
6,0 / 6,7 темна. Тест: `CalendarMonthView.categories` «минулий день блідне…» (червоний на `-60`).

## Bug #874 — [LOW] Заголовок форми «Новий слот на 2026-10-22» — дата в ISO, не ДД.ММ.РРРР

**Файл:** `apps/web/src/app/(app)/calendar/CalendarSlotModal.tsx` (`slot.titleNewOn`)
**Severity:** LOW
**Категорія:** frontend / i18n (формат дати)

**Опис:** дія місяця «Новий запис на 22.10.2026» відкриває форму із заголовком «Новий слот на
2026-10-22»: у заголовок іде сирий `date` ('YYYY-MM-DD'). Так само «+ Слот» у виді «День». Локаль
проєкту — ДД.ММ.РРРР.
**Очікувана поведінка:** «Новий слот на 22.10.2026».
**Фактична поведінка:** «Новий слот на 2026-10-22».
**Статус:** [x] виправлено (`987ef3d3`) — `fmtDate(date)`. Наживо: «Новий слот на 23.10.2026».
Тест: `CalendarSlotModal.title.test.tsx` (червоний із сирою датою).

## Session 2026-10-15 — календар, вид «День»: колір категорії, механік, лінія «зараз», «N год з M» (tester, `af9a68e1..69999a61`, BR-CAL-011) — наживо (власний API зі свіжої збірки на :3010, web на :3012), ролі OWNER / MECHANIC

## Bug #875 — [MEDIUM] Запис поза робочими годинами налазить на колонку підйомника — ховає назву і «N год з M»

**Файл:** `apps/web/src/app/(app)/calendar/CalendarDayGrid.tsx` (`DraggableSlot`, `left`/`width`)
**Severity:** MEDIUM
**Категорія:** frontend (верстка)

**Опис:** відступ і ширина блоку рахувались від справжнього часу запису без обмеження вікном
робочих годин. Запис 06:00–09:00 при годинах 08–18 (години змінили після запису; API запис
приймає) отримував `left: -20%` і лягав на колонку «Підйомник»: назву підйомника і нове
завантаження «1 год з 10» (BR-CAL-011) не видно. Запис, що закінчується після закриття,
розширював рядок за праву межу сітки.
**Очікувана поведінка:** блок — лише видима частина запису в межах сітки (08:00–09:00), назва й
завантаження підйомника видно; запис цілком поза годинами — коротка позначка біля краю.
**Фактична поведінка:** блок з `left: -20%` поверх колонки підйомника (скриншот
`40-outside-hours.png`).
**Статус:** [x] виправлено — відступ і ширина обмежені вікном `[windowStart, windowEnd]`, мінімум
15 хв. Наживо: блок 06:00–09:00 від 08:00, «E2E-Пост-007975 · 1 год з 10» видно
(`41-outside-hours-fixed.png`). Тест: `CalendarDayGrid.day-view.test.tsx` «запис за межами
робочих годин…» (червоний без обмеження).

## Bug #876 — [LOW] Вузький блок (30 хв на 1280) обрізає іконку категорії — «чернетку» не відрізнити від «без наряду»

**Файл:** `apps/web/src/app/(app)/calendar/CalendarDayGrid.tsx` (`DraggableSlot`, верхній рядок)
**Severity:** LOW
**Категорія:** frontend (верстка / a11y, WCAG 1.4.1)

**Опис:** у верхньому рядку блоку стоять іконка типу (12 px), час, «↩» і справа іконка категорії
(14 px). Блок 30 хв на ширині 1280 — 43 px, вміст після смуги, рамки й `px-3` — 14 px, тож
іконка категорії виходила за край і обрізалась (4 елементи за межею блоку). «Чернетка», «Без
наряду» і «Скасовано» мають той самий фон `bg-muted`, а «чернетка» й «без наряду» — ще й ту
саму смугу: без іконки категорію вузького блоку не відрізнити.
**Очікувана поведінка:** у вузькому блоці іконку категорії видно повністю.
**Фактична поведінка:** від іконки олівця видно лише край (`61-row1-zoom-1280.png`).
**Статус:** [x] виправлено — тіло блоку `@container`; при вмісті вужчому за 2,75rem іконка типу
й «↩» ховаються, час лишається лише для читача екрана (`sr-only`), іконка категорії лишається.
Наживо: 0 елементів за межею блоку на 1280 і 1920, олівець видно (`62-row1-zoom-fixed-1280.png`).
Тест: `CalendarDayGrid.day-view.test.tsx` «вузький блок…» (червоний без правила на іконці типу і
без `@container`).

## Session 2026-10-16 — календар: поле «Механік» (BR-CAL-012), сім кольорів категорій (BR-CAL-008), механік без DnD (BR-CAL-010), звільнені й завантаження без скасованих (BR-CAL-011), картка співробітника (tester, `7c7f6e9d..af9b1547`) — наживо (власний API зі свіжої збірки на :3010, web на :3012), ролі OWNER / MECHANIC

## Bug #877 — [MEDIUM] Блок запису у виді «День» — кнопка для клавіатури, але Enter і пробіл його не відкривають (адміністратор, рецепція)

**Файл:** `apps/web/src/app/(app)/calendar/CalendarDayGrid.tsx` (`DraggableSlot`, `contentProps`)
**Severity:** MEDIUM
**Категорія:** frontend (a11y, WCAG 2.1.1)

**Опис:** тіло блоку отримує від `useDraggable` атрибути `role="button"`, `tabIndex=0` і
`aria-roledescription="draggable"`, тож Tab на нього стає, а читач екрана оголошує кнопку. Але
`listeners` календаря містять лише `onPointerDown` (сенсор — тільки `PointerSensor`), а запис
відкриває `onClick`. Діапазон додав Enter і пробіл лише для механіка (BR-CAL-010) — для тих, хто
записи змінює, клавіатура запису не відкриває взагалі.
**Відтворення:** OWNER → «Календар», «День» 21.10.2026 → Tab на блок запису → Enter / пробіл →
форма не відкривається (наживо: `admin "Enter" opens form: false`, `" " … false`). Механік на тій
самій сітці — відкривається.
**Очікувана поведінка:** блок, на який стає фокус як на кнопку, відкриває запис Enter і пробілом
для будь-якої ролі.
**Фактична поведінка:** для OWNER / ADMIN / RECEPTIONIST — нічого.
**Статус:** [x] виправлено — обробник Enter і пробілу спільний для обох ролей, з правом він
додається до `listeners`/`attributes` dnd-kit. Наживо OWNER: Enter і пробіл відкривають
«Редагування слоту»; перетягування мишею між підйомниками далі працює (PATCH 200). Тест:
`CalendarDayGrid.day-view.test.tsx` «з правом змінювати: запис теж відкривається з клавіатури…»
(червоний без обробника для ролі з правом).

## Bug #878 — [LOW] Форма запису на 1024: п'ятий стовпець «Механік» обрізає хвилини в «Початок» і «Кінець»

**Файл:** `apps/web/src/app/(app)/calendar/CalendarSlotModal.tsx` (перший рядок полів)
**Severity:** LOW
**Категорія:** frontend (верстка)

**Опис:** діапазон додав поле «Механік» п'ятим стовпцем у той самий `grid-cols-5` без точок
переходу. На 1024 з розгорнутим меню стовпець — 134 px, а «20.10.2026 10:00» потребує 150 px:
у полях «Початок» і «Кінець» видно «20.10.2026 10:», хвилин не видно; «Механік (недоступний)»
теж обрізано, підпис «Норм-год (авто кінець)» переноситься й зсуває поле нижче сусідніх. До
діапазону (4 стовпці) поле дати мало ~180 px.
**Відтворення:** OWNER, вікно 1024×900 → «Календар», «День» 20.10.2026 → відкрити запис:
`INPUT 20.10.2026 10:00 150/134`, `INPUT 20.10.2026 11:00 146/134` (scrollWidth/clientWidth),
скриншот `17-form-1024.png`. На 1280 переповнення немає.
**Очікувана поведінка:** час запису видно повністю на поширених ширинах ноутбука.
**Фактична поведінка:** хвилини початку й кінця сховані.
**Статус:** [x] виправлено — п'ять полів у рядок лише від `xl` (1280), нижче — три стовпці.
Наживо: 1024 і 1280 — 0 обрізаних полів, сторінка без горизонтальної прокрутки
(`18-form-fixed-1024.png`). Тест: E2E `calendar-month-cards.spec.ts` — на 1024 `scrollWidth`
полів дати й часу форми не більший за `clientWidth` (червоний на `grid-cols-5`: різниця 9 px).

## Session 2026-10-16 — календар: рішення власника 2026-10-16 (зняття механіка перетягуванням, записи видаленого наряду, відпустка, колір «Місяця», довідники картки для механіка) (tester, `b6ea3e44..c4eb0d16`) — наживо (власний API зі свіжої збірки на :3010, web на :3012), ролі OWNER / MECHANIC / RECEPTIONIST

## Bug #879 — [HIGH] Дашборд механіка й приймальні — банер помилки замість показників (403 на заборонених ролі списках)

**Файл:** `apps/web/src/app/(app)/dashboard/page.tsx`, `apps/web/src/components/TopShell.tsx` (`PREFETCH_MAP['/dashboard']`)
**Severity:** HIGH
**Категорія:** frontend (ролі, клас Bug #729)

**Опис:** дашборд запитує списки, з яких рахує показники, для БУДЬ-ЯКОЇ ролі: `GET /stock-items/low`
(дозволено OWNER / ADMIN / STOREKEEPER), `GET /invoices?status=SENT` (без MECHANIC і STOREKEEPER),
`GET /maintenance-schedules/upcoming` (без MECHANIC, ACCOUNTANT, STOREKEEPER), `GET /warranties/expiring`
(без MECHANIC і STOREKEEPER). Гейт ролі стоїть лише на виручці. 403 → `isError` → банер «Не вдалося
завантажити частину показників» і `kpi = null` (потрібні всі три списки) → замість карток «Немає даних».
Наведення на пункт меню «Дашборд» (`PREFETCH_MAP`) шле ті самі запити плюс `GET /reports/revenue` без
гейту — ще 403 на кожне наведення. Самі лічильники (`pendingInvoices`, `lowStockCount`, `activeWo`) усім
ролям уже віддає `GET /dashboard/summary`. Знайдено, бо E2E діапазону
`calendar-owner-decisions.spec.ts` (механік відкриває картку наряду без 403) збирає 403 від входу, а
механік після входу потрапляє на дашборд: тест червоний у всіх трьох спробах.
**Відтворення:** RECEPTIONIST або MECHANIC → вхід → «Дашборд»: банер помилки, «Немає даних —
Не вдалося завантажити показники» (скриншоти `dash_recep.png`, `dash_mech.png`); мережа — 403 на
`/stock-items/low` (обидві ролі), `/invoices`, `/maintenance-schedules/upcoming`, `/warranties/expiring`
(механік), `/reports/revenue` при наведенні на «Дашборд».
**Очікувана поведінка:** роль бачить показники дашборда; запитів, які її роль не може читати, немає.
**Фактична поведінка:** порожній дашборд із банером помилки, 4–5 відповідей 403 на кожне відкриття.
**Статус:** [x] виправлено — набори ролей кожного списку (`DASHBOARD_READ_ROLES` у
`useDashboardData.ts`, дзеркало `@Roles`) гейтять і запити сторінки, і `PREFETCH_MAP['/dashboard']`;
показник, список якого роль не читає, — «—» (або лічильник `GET /dashboard/summary`), а не банер і не
«0». Наживо: механік, приймальня, власник — 0 відповідей 403 на дашборді й при наведенні на «Дашборд»,
картки показників на місці (`dash_*_fixed.png`); E2E `calendar-owner-decisions.spec.ts` 3/3,
`dashboard` + `console-errors` + `auth-flow` 41/41. Тести: `useDashboardData.roles.test.ts` (набори ролей
проти `@Roles` контролерів api — червоний, якщо додати MECHANIC у `lowStock`) і
`DashboardPage.roles.test.tsx` (механік / приймальня не просять заборонених списків, без банера —
червоний, якщо прибрати гейт `lowStock`).

## Session 2026-10-16 — довідники картки для приймальні й механіка, «у відпустці», виконавець поза списком (BR-WO-018) (tester, `2943db1d..760d3db7`) — наживо (власний API зі свіжої збірки на :3010, web на :3012), ролі OWNER / RECEPTIONIST / MECHANIC

## Bug #880 — [LOW] Поки довідник механіків вантажиться, активний виконавець рядка — «(недоступний)» з червоним поясненням

**Файл:** `apps/web/src/components/ui/work-order/ExecutorSelect.tsx`, `apps/web/src/hooks/useReferenceData.ts`
**Severity:** LOW
**Категорія:** frontend (стан завантаження)

**Опис:** `ExecutorSelect` вважав збереженого виконавця «недоступним», щойно його немає в `employees`.
До відповіді `GET /employees?limit=200&role=MECHANIC` (порожній кеш вкладки: перший вхід, нова вкладка)
перелік порожній — тож БУДЬ-ЯКИЙ збережений виконавець, зокрема активний механік, у режимі редагування
рядка показувався як «… (недоступний)» з поясненням «Не активний механік … — оберіть іншого» червоним.
Після збою запиту — так назавжди. Review лишив це як Suggestion; наживо видно користувачу.
**Відтворення:** адмін, порожній `cache:employees`, відповідь `/employees` затримана на 6 с → картка
наряду → «Редагувати роботу» в рядку активного механіка: «000 TST … Мех Робочий (недоступний)» і
пояснення (скриншот `16_flash_loading_active_mech.png`); після відповіді — звичайне ім'я.
**Очікувана поведінка:** до відповіді довідника — ім'я збереженого виконавця без позначки; «(недоступний)»
і пояснення — лише проти отриманого довідника.
**Фактична поведінка:** хибна позначка й червоне пояснення для активного механіка, поки йде запит.
**Статус:** [x] виправлено — `useReferenceData` віддає `employeesLoaded` (кеш або успішна відповідь),
`WorksTable` передає його в `ExecutorSelect`; до того збережений виконавець — звичайна обрана опція зі
своїм ім'ям. Наживо: той самий сценарій — «000 TST … Мех Робочий» без пояснення, після відповіді так само;
адмін / звільнений / у відпустці — «(недоступний)» і пояснення (скриншот `17_flash_fixed.png`). Тести:
2 кейси в `CreateWorkOrderModal.executor.test.tsx` (активний і адмін, поки `/employees` не відповів) —
червоні без умови `employeesLoaded` у `ExecutorSelect` (2) і без `setEmployeesLoaded` у хуку (4).

## Bug #881 — [LOW] E2E «повний FSM цикл» бере виконавцем першого працівника за прізвищем — тимчасового «000 TST …» іншого тесту

**Файл:** `apps/web/e2e/work-orders-detail.spec.ts` (`DRAFT → Кошторис`)
**Severity:** LOW
**Категорія:** test-coverage (дані E2E)

**Опис:** рядок роботи наряду тест додає через API з `employeeId` першого рядка `GET /employees?limit=1`
— будь-якої ролі, за прізвищем. Тимчасові працівники інших тестів («000 TST …») стоять першими, тож
виконавцем ставав чужий тимчасовий працівник (тут — приймальня), хоча за BR-WO-018 виконавець — механік.
Наряд доходить до «Оплачено», а оплачений наряд не дає видалити працівника (`err.employee.assignedToActiveOrders`):
прибирання іншого тесту (`work-order-lookups-roles.spec.ts` видаляє своїх працівників) отримує 400.
**Відтворення:** прогін `work-order-lookups-roles` + `work-orders-detail` разом → SELECT: рядок наряду
`НРД-2026-001925` (PAID) має виконавцем «000 TST 67331 Приймальня» (RECEPTIONIST); `DELETE /employees/:id` → 400
«співробітник призначений на активні наряди».
**Очікувана поведінка:** виконавець — сталий механік із seed, не тимчасовий працівник іншого тесту.
**Фактична поведінка:** перший за прізвищем працівник будь-якої ролі.
**Статус:** [x] виправлено — `/employees?limit=1&role=MECHANIC&sortBy=createdAt&sortDir=asc` (найстаріший
механік, seed). Повторний прогін спеку: 10/10, SELECT — виконавець `НРД-2026-001931` — механік seed (Петя).
Залишковий наряд `НРД-2026-001925` переведено в «Архів» (термінальний статус), приймальню тесту видалено.
Той самий запит прибрано ще з `lines-summary.spec.ts`, `work-order-payment.spec.ts`, `work-order-print.spec.ts`
(прогін трьох проти свіжого API — 11/11).

## Session 2026-10-16 — планові дати наряду й запис календаря наряду (BR-WO-019, BR-WO-020), робочі години одним джерелом, пікер `minDateTime`/`closeHour`, «Журнал змін» за ролями (tester, `d14f6ca3..a342c55d`) — наживо (власний API зі свіжої збірки на :3010, web на :3012), ролі OWNER / ADMIN / ACCOUNTANT / RECEPTIONIST / MECHANIC

## Bug #882 — [MEDIUM] Попередження «Підйомник зайнятий» обіцяє «Можна зберегти попри це», а сервер відхиляє збереження (картка наряду й форма запису)

**Файл:** `apps/web/src/components/ui/CreateWorkOrderModal.tsx` (попередження про конфлікт),
`apps/web/src/i18n/locales/{uk,en}/calendar.json` (`slot.conflictCanSave`, форма запису)
**Severity:** MEDIUM
**Категорія:** frontend (підказка обіцяє поведінку, якої немає — клас Bug #266)

**Опис:** з BR-WO-020 зайнятий підйомник при збереженні наряду — 400, з BR-CAL-006 зайнятий
підйомник чи механік при збереженні запису — 400. Попередження в картці наряду й у формі запису
календаря досі закінчується «Можна зберегти попри це» — з часів, коли перевірка була лише
порадою. Користувач читає дозвіл, тисне «Зберегти зміни» й отримує відмову.
**Відтворення:** запис без наряду на «Підйомник №2» 25.11 10:00–11:00; картка наряду
`НРД-2026-001954` → підйомник №2, початок 25.11 10:00, 1 нормогодина → «⚠ Підйомник зайнятий.
Є перетин з 1 слотом(и) у календарі. Можна зберегти попри це.» → «Зберегти зміни» → `PATCH` 400
«Підйомник вже зайнятий на цей час» (скриншоти `t2e_warning.png`, `t2e_error.png`). Те саме у формі
«+ Слот» (`t7_slot_conflict.png`, `POST /calendar/slots` 400).
**Очікувана поведінка:** попередження каже, що таке збереження буде відхилено, і що змінити.
**Фактична поведінка:** «Можна зберегти попри це».
**Статус:** [x] виправлено — картка наряду: «Збереження з цим часом і підйомником буде відхилено —
оберіть інший час або підйомник»; форма запису: ключ `slot.conflictCanSave` → `slot.conflictRejected`
(«Збереження буде відхилено — оберіть інший час, підйомник чи механіка», en — так само). Тести: по
кейсу в `CreateWorkOrderModal.planned-dates.test.tsx` і `CalendarSlotModal.work-order.test.tsx`
(перевірка зайнятості відповідає «зайнято») — обидва червоні на старому тексті (мутація: 2 failed).

## Bug #883 — [LOW] Новий наряд на зайнятий підйомник: картка не попереджає, а сервер тепер відхиляє створення

**Файл:** `apps/web/src/components/ui/CreateWorkOrderModal.tsx` (ефект перевірки зайнятості — лише `isEditMode`)
**Severity:** LOW
**Категорія:** frontend (попередження не збігається з відповіддю сервера)

**Опис:** до BR-WO-020 створення наряду не займало підйомника, тож перевірку зайнятості картка
робила лише в режимі редагування. Тепер сервер створює запис календаря в транзакції створення
наряду і на зайнятий підйомник відповідає 400 — а нова картка мовчить до натискання «Створити наряд».
**Відтворення:** запис без наряду на «Підйомник №2» 25.11 10:00–11:00; «+ Наряд» → підйомник №2,
початок 25.11 10:00, 1 нормогодина → попередження немає (`t8a_create_warning_before.png`) →
«Створити наряд» → `POST /work-orders` 400 «Підйомник вже зайнятий на цей час».
**Очікувана поведінка:** те саме попередження, що й у картці наявного наряду, до збереження.
**Фактична поведінка:** попередження лише в картці наявного наряду.
**Статус:** [x] виправлено — перевірка зайнятості йде, поки картка відкрита і має обидві планові
дати, і для нового наряду (без `excludeWorkOrderId`). Наживо: те саме відтворення — «⚠ Підйомник
зайнятий … буде відхилено» до збереження (`t8a_create_warning_after.png`), `POST` 400, наряду не
створено. Тест: кейс у `CreateWorkOrderModal.planned-dates.test.tsx` — червоний з поверненою умовою
`!isEditMode` (мутація: 1 failed).

## Session 2026-10-16 — наскрізний повторний прохід `d14f6ca3..11075dc1` (tester): наряд із плановими датами → календар «День»/«Місяць» → картка наряду поверх форми запису → оплата / скасування / видалення; ролі ADMIN / RECEPTIONIST / MECHANIC — наживо (власний API зі свіжої збірки на :3010, web на :3012, години філії 08–18)

## Bug #884 — [MEDIUM] Форма запису календаря лишається зі старим часом після збереження наряду з його картки — «Оновити» повертає запис на старий час, і він розходиться з датами наряду

**Файл:** `apps/web/src/app/(app)/calendar/useCalendarState.ts` (підписка `onCalendarChanged`, `refreshView`)
**Severity:** MEDIUM
**Категорія:** frontend (застарілий стан форми після зміни, зробленої поверх неї — BR-WO-020)

**Опис:** форма «Редагування слоту» відкриває картку наряду кнопкою «Відкрити картку». Збереження
картки з новими датами переносить запис календаря на сервері (BR-WO-020), сітка перечитується
(`notifyCalendarChanged` / `refreshView`) — а форма свідомо лишається відкритою зі СТАРИМИ
«Початок» / «Кінець» / «Норм-год». «Оновити» шле `PATCH /calendar/slots/:id` зі старим часом: для
одноденного запису — 200, і запис календаря тепер не збігається з плановими датами наряду; для
багатоденного — 400 «Слот розбитий на 2 дні». Якщо запис переїхав на інший день чи його
продовження створено заново, форма редагує запис, якого вже немає на сторінці.
**Відтворення:** «День» 22.10 → блок `НРД-2026-001979` (15:00–18:00, «Підйомник №2») → «Відкрити
картку» наряду → завершення 22.10 17:15 → «Зберегти зміни» (`PATCH /work-orders` 200) → сітка
оновилась, форма показує «22.10.2026 15:00 – 18:00» (`b884_stale_form.png`) → «Оновити» →
`PATCH /calendar/slots/…` 200 `endAt 18:00`; наряд `dueDate` 17:15, запис 15:00–18:00
(`b884_diverged.png`).
**Очікувана поведінка:** після збереження наряду форма показує збережений сервером час, підйомник
і механіка запису; запис, якого вже немає у виді (переїхав на інший день, перестворене продовження,
стерті дати), — форма закривається.
**Фактична поведінка:** форма зі старими значеннями, «Оновити» перезаписує перенесений запис.
**Статус:** [x] виправлено — `useCalendarState` запам'ятовує запис форми на момент відкриття;
`onCalendarChanged` і `refreshView` (збереження картки наряду поверх календаря) ставлять прапорець,
і після перечитування виду («День» — `slots`, «Місяць» — `monthSlots`) форма бере збережені час,
норм-год, підйомник і механіка; запису немає у виді — форма закривається; запис не змінився —
форма не чіпається (незбережені нотатки лишаються). Наживо: те саме відтворення — після збереження
наряду 13:00–16:00 форма показує «22.10.2026 13:00 – 16:00», норм-год 3 (`b884_fixed.png`). Тест:
`useCalendarState.work-order-sync.test.ts` (4 кейси); мутації — вимкнений ефект звірки: 3 failed;
без перевірки «запис не змінився»: 1 failed.

## Session 2026-10-18 — «Товари під замовлення — Управління купівлями», етап 1 (tester, `5fa1046b..a82a6136`) — наживо (власний API зі свіжої збірки на :3010, web на :3012): наряди з товаром у пакетах (коефіцієнт 4) і в штуках → «До списку купівлі» з картки й із «Нестачі» → розділення, перенесення, об'єднання списків → «Створити замовлення» → приймання двома заходами (FIFO між двома нарядами) → «В роботі» → «Зняти резерв» → скасування наряду; скасування замовлення після часткового приймання; ролі RECEPTIONIST / MECHANIC / STOREKEEPER; локаль en

## Bug #885 — [HIGH] Замовлення, закрите кнопкою статусу «Отримано» з недостачею, лишає позиції списків у «Замовлено» назавжди — нестача нарядів зникає

**Файл:** `apps/api/src/modules/purchase-orders/purchase-orders.service.ts` (`transition`)
**Severity:** HIGH
**Категорія:** business-logic (BR-PL-012)

**Опис:** FSM замовлення дозволяє `ORDERED → RECEIVED` і `PARTIAL → RECEIVED` простим переходом
(картка замовлення показує кнопку «Отримано» біля «Частково»). BR-PL-012 (остача → нова OPEN-позиція)
виконується лише в `receive()`; `transition()` обробляє тільки `CANCELLED`. Позиції лишаються
ORDERED із `purchaseOrderId` закритого замовлення, їхнє недоотримане рахується покриттям у нестачі
(BR-PL-014) — наряди більше не показують нестачі, а товару ніхто не замовить.
**Відтворення:** наряди `НРД-2026-002108` (5 шт) і `НРД-2026-002109` (3 шт) → список → «Створити
замовлення» `ЗАМ-2026-001891` (8) → «Замовлено» → прийом 2 → кнопка статусу «Отримано». Позиції: E —
RECEIVED 2/2 + ORDERED 3/0, F — ORDERED 3/0 (обидві з `purchaseOrderId` замовлення RECEIVED);
`GET /purchase-list-items/shortage` — жодного рядка для обох нарядів.
**Очікувана поведінка:** перехід у RECEIVED робить те саме, що й повне приймання: отримане → RECEIVED,
недоотримане → нова OPEN-позиція (решта закритого наряду — CANCELLED), нестача знову видима.
**Фактична поведінка:** позиції ORDERED на закритому замовленні, нестача прихована.
**Статус:** [x] виправлено — `PurchaseOrdersService.transition` у RECEIVED викликає
`onOrderFullyReceived` (у тій самій транзакції, позиції до рядка замовлення — порядок блокувань той
самий, що в скасуванні). BR-PL-012 у дос'є уточнено. Тест: `purchase-lists.po-lifecycle.spec.ts`
«замовлення закрите переходом «Отримано» з недостачею…» — до фіксу червоний (i1 лишалась ORDERED).

## Bug #886 — [MEDIUM] «До списку купівлі» в картці наряду показує нестачу в базових одиницях з одиницею рядка: «6 Пак» замість «6 шт»

**Файл:** `apps/web/src/components/ui/purchase-list/WorkOrderProcurement.tsx`, `ProcurementBadge` у
`work-order/PartsTable.tsx` і `work-orders/[id]/WorkOrderPartsSection.tsx`
**Severity:** MEDIUM
**Категорія:** frontend (BR-PL-002 — кількості позицій у базових одиницях)

**Опис:** нестача й кількість позиції — у базових одиницях товару (BR-PL-002), а діалог підписує їх
одиницею рядка наряду (`unitShortName` рядка). Рядок «1.5 Пак» (1 Пак = 4 шт) дає в діалозі
«Бракує 6 Пак», хоча бракує 6 шт = 1,5 Пак; комірник прочитає 24 шт. Бейдж поруч із «1.5 Пак»
пише «нестача 6», «прибуло 3, зарезервовано 3» взагалі без одиниці. Окремо — значення поля
«Кількість» за замовчуванням — `String(shortage)` без округлення: дробовий коефіцієнт дає
`0.30000000000000004`.
**Відтворення:** товар `000 TST Масло 97196` (шт, Пак = 4 шт) → наряд `НРД-2026-002106`, 1.5 Пак →
картка → «До списку купівлі»: «БРАКУЄ 6 Пак».
**Очікувана поведінка:** нестача, прибуле й зарезервоване — з базовою одиницею товару («6 шт»).
**Фактична поведінка:** одиниця рядка або жодної.
**Статус:** [x] виправлено — `GET /purchase-list-items/by-work-order/:id` віддає в рядку нестачі
`goodUnit` (базова одиниця товару, `uncoveredRowsByPart`); картка наряду (`useWorkOrderProcurementState`
→ `unitByPart` із нестачі й позицій) підписує ним діалог і бейдж у `PartsTable` і
`WorkOrderPartsSection`; одиниця рядка в діалог більше не передається. Кількість за замовчуванням
округлюється до 6 знаків. `pnpm gen:api-types`. Тести: api `purchase-lists.from-work-order.spec.ts`
«нестача рядка в картці наряду — у базових одиницях…»; web `CreateWorkOrderModal.procurement.test.tsx`
«рядок у пакетах…» (мутація — прибраний `unit` бейджа в PartsTable: 1 failed).

## Bug #887 — [MEDIUM] Картка замовлення після часткового прийому показує «Отримано 0» — повторний прийом з тієї ж картки пропонує всю кількість і отримує 400

**Файл:** `apps/web/src/components/ui/PurchaseOrderCreateModal.tsx` (`handleReceive`)
**Severity:** MEDIUM
**Категорія:** frontend (застарілий стан після дії)

**Опис:** після «Підтвердити прийом» картка перечитує лише статус (`setCurrentStatus`), а рядки
лишаються з `receivedQty` до прийому. Статус «Частково», колонка «Отримано» — 0. Другий захід
(приймання кількома заходами — сценарій списків купівлі) з тієї ж картки рахує «До отримання» і
«Оприбуткувати все» від застарілого `receivedQty` — сервер відповідає 400
`receiveExceedsLineRemaining`.
**Відтворення:** `ЗАМ-2026-001890` (8 шт) → «Замовлено» → «Оприбуткувати» 3 → «Підтвердити прийом»:
«Частково», рядок «Отримано 0»; після перезавантаження сторінки — 3.
**Очікувана поведінка:** після прийому картка перечитує замовлення цілком (рядки й статус).
**Фактична поведінка:** рядки застарілі до закриття картки.
**Статус:** [x] виправлено — `handleReceive` перечитує замовлення через `loadPo(id, true)` (рядки,
статус, `receivedQty`). Тест: `PurchaseOrderCreateModal.receive-reload.test.tsx` (прийом 3 з 8 →
«Отримано 3», «Оприбуткувати все» → 5); мутація — перечитування лише статусу: 1 failed.

## Bug #888 — [LOW] Лічильники в діалогах «Управління купівлями» без множини: «Перенести 1 позицій», «Обʼєднати 5 списки»

**Файл:** `apps/web/src/i18n/locales/{uk,en}/purchaseLists.json`
**Severity:** LOW
**Категорія:** i18n

**Опис:** рядки з `{{count}}` мають одну форму; у проєкті множина — ключі `_one/_few/_many/_other`
(`common.json` `positions_*`). Наживо: «Перенести 1 позицій»; «Обʼєднати {{count}} списки» дає
«Обʼєднати 5 списки», «Скасувати {{count}} позицій?» — «Скасувати 1 позицій?».
**Очікувана поведінка:** форми за числом (uk: позицію / позиції / позицій; en: item / items).
**Статус:** [x] виправлено — `items.createOrdersConfirm`, `items.cancelConfirm`,
`items.dialogs.supplierTitle`, `items.dialogs.moveTitle`, `lists.mergeTitle` — ключі
`_one/_few/_many/_other` в uk і en. Тест: `i18n/purchaseLists.plural.test.ts` (6 кейсів); мутація —
одна форма `moveTitle`: 3 failed.

## Bug #889 — [MEDIUM] Номер замовлення в «Управлінні купівлями» не відкриває картку замовлення — лише перемикає вкладку

**Файл:** `apps/web/src/app/(app)/purchase-orders/page.tsx` (deep-link `?open=`)
**Severity:** MEDIUM
**Категорія:** frontend (навігація всередині сторінки)

**Опис:** у «Позиціях» і в картці списку номер замовлення — кнопка `nav.toPurchaseOrder` →
`router.push('/purchase-orders?open=<id>')`. Вкладка «Управління купівлями» живе на ТІЙ САМІЙ сторінці
«Купівля», а ефект deep-link свідомо читав `?open=` лише при монтуванні — сторінка не
перемонтовувалась, URL ставав `?open=…`, вкладка — «Замовлення постачальникам», а картка не
відкривалась (після F5 — відкривається).
**Відтворення:** «Купівля» → «Управління купівлями» → «Позиції» → у рядку `НРД-2026-002110` кнопка
`ЗАМ-2026-001893` → URL `/purchase-orders/?open=290914e8-…`, діалогів 0.
**Очікувана поведінка:** відкривається картка замовлення.
**Фактична поведінка:** лише перемикання вкладки.
**Статус:** [x] виправлено — ефект deep-link залежить від значень `open`/`openReturn` (оброблений
параметр одразу прибирається з URL, тож повторного відкриття немає; зміни вкладки й фільтрів ефект
не повторюють). Наживо: та сама кнопка відкриває картку `ЗАМ-2026-001893`. Тест:
`PurchaseOrdersPage.open-deep-link.test.tsx` (2 кейси); мутація — залежності `[]`: 1 failed.

---

## Session 2026-10-18 — «Постачальники API», етапи 2+3 (tester, `7c9f5f03..f4badf46`) — наживо (власний API зі свіжої збірки на :3010 з `SUPPLIER_API_DEV_ALLOWED_ORIGINS`, web на :3012, фейки на :4100): підключення всіх 5 постачальників через інтерфейс (UTR з невірним паролем → 412 → виправлення → OK), каталог AVD, «Пропозиції» (кеш, EUR → гривня за курсом 45,3333 → 117,87 ₴, без курсу — «Немає курсу»), автопідбір «Швидко/Дешево/Оптимально» з «Перезаписати ручний вибір», «Створити замовлення» → відправка Tehnomir (кошик → замовлення → статуси до «відвантажено»), BM з 500 на резерві → RECONCILE → «Потребує перевірки», ON_ORDERED: AVD partial → «Повернути непідтверджене», UTR 429 → повтор через Retry-After → підтверджено, AD; скасування відправленого з підтвердженням і Escape у вкладеному діалозі; офлайн (фейки зупинено) → «Немає зв'язку — повтор о HH:MM» з останніми відомими пропозиціями → відновлення; аналог CREATE_AND_REPLACE; ролі STOREKEEPER / RECEPTIONIST / MECHANIC / ACCOUNTANT; локаль en

## Bug #890 — [MEDIUM] Ручний вибір пропозиції з кратністю не округлює кількість позиції — постачальнику йде некратна кількість

**Файл:** `apps/api/src/modules/supplier-api/offers/supplier-offers.service.ts` (`chooseOffer`)
**Severity:** MEDIUM
**Категорія:** business-logic

**Опис:** автопідбір (BR-SOFR-007) округлює замовну кількість до кратності пропозиції вгору й пише її в
позицію; ручний вибір («Обрати») кратність ігнорує. Наживо: позиція 1 шт, пропозиція Tehnomir EU01
«кратність 2» → «Обрати» → позиція лишається 1 шт → рядок замовлення 1 → планувальник відправляє
`quantity: 1` у кошик Tehnomir, хоча постачальник продає лише по 2 (реальний API відхилить або
змінить рядок). Рішення власника «надлишок через кратність допускається» стосується вибору загалом.
**Очікувана поведінка:** вибір пропозиції з кратністю > 1 округлює кількість позиції вгору до кратності
(як автопідбір).
**Фактична поведінка:** кількість позиції не змінюється.
**Статус:** [x] виправлено — `chooseOffer` пише `quantity = roundUpToStep(quantity, multiplicity)` у тій
самій CAS-зміні; тост діалогу називає нову кількість. Правило — у BR-SOFR-006. Тест:
`supplier-offers.choose.spec.ts` «Bug #890…»; мутація — без запису `quantity`: 1 failed.

## Bug #891 — [LOW] Назву підключення до API постачальника неможливо очистити

**Файл:** `packages/shared/src/schemas/forms/supplier-api.schema.ts` (`supplierConnectionUpdateSchema.name`),
`apps/web/src/app/(app)/settings/SupplierConnectionModal.tsx`
**Severity:** LOW
**Категорія:** frontend / contract

**Опис:** у картці підключення стерта назва надсилається як `undefined` (`form.name.trim() || undefined`),
а схема оновлення перетворює порожнє на `undefined` — «не чіпати». Після «Зберегти» стара назва
повертається. `apiUrl` і `defaultDeliveryDays` у тій самій схемі очищаються через `null`.
**Очікувана поведінка:** порожня назва → `null` (картка показує назву провайдера).
**Фактична поведінка:** назва лишається попередньою.
**Статус:** [x] виправлено — схема оновлення: порожня назва → `null` (як `apiUrl`); картка надсилає
`name: … || null`. Тести: `packages/shared/…/supplier-api.schema.spec.ts` (1 кейс) і
`SupplierApiTab.test.tsx` «Bug #891…»; мутації — `blankToUndefined` у схемі: 1 failed; без `name` у
тілі картки: 1 failed.

## Bug #892 — [LOW] Поля кредів, параметрів і мапи складів у картці підключення — українською в локалі en

**Файл:** `apps/web/src/app/(app)/settings/SupplierConnectionModal.tsx`
**Severity:** LOW
**Категорія:** i18n

**Опис:** підписи полів приходять із реєстру адаптерів (`GET /supplier-providers`, `label` українською),
і модалка показує їх як є. Наживо в локалі en: «Access keys» → «Логін (email)», «Пароль»; «Parameters» →
«Оплата (nal — готівка, beznal — безготівково)»; мапа складів → «Точка доставки UTR (GET /api/delivery-points)».
**Очікувана поведінка:** підписи перекладені (ключі `supplierApi:fieldLabels.<провайдер>.<поле>`),
підпис сервера — запасний варіант.
**Фактична поведінка:** українські підписи в англійському інтерфейсі.
**Статус:** [x] виправлено — `fieldLabel(f)` = `t('fieldLabels.<провайдер>.<поле>', { defaultValue: f.label })`
для підписів, `aria-label` і повідомлень валідації; каталоги uk (текст як у реєстрі) і en. Тест:
`SupplierApiTab.test.tsx` «Bug #892…» (en + поле поза каталогом); мутація — `fieldLabel` = `f.label`:
1 failed.

## Bug #893 — [LOW] «Підібрати автоматично» мовчки рахує розподіл без постачальників, що не відповіли

**Файл:** `apps/web/src/components/ui/purchase-list/AutoAllocateDialog.tsx`
**Severity:** LOW
**Категорія:** frontend

**Опис:** перегляд розподілу не чекає запитів у стані RETRYING («немає зв'язку — повтор о HH:MM») — це
задумано, але діалог ніяк не каже, що частина постачальників не відповіла: стратегія «Дешево» показує
«найдешевше» лише серед тих, хто відповів, і «Застосувати» доступне. Діалог «Пропозиції» в тій самій
ситуації показує чипи «повтор о HH:MM».
**Очікувана поведінка:** попередження «Без відповіді: <постачальник> — повтор о HH:MM; розподіл — з
отриманих пропозицій».
**Фактична поведінка:** жодної позначки.
**Статус:** [x] виправлено — під переглядом позначка «Не відповіли — <постачальник>: Немає зв'язку —
повтор о HH:MM» (RETRYING і FAILED, текст чипа з діалогу «Пропозиції»). Тест:
`AutoAllocateDialog.test.tsx` «Bug #893…»; мутація — блок вимкнено: 1 failed.

## Bug #894 — [LOW] Вибір контрагента в картці підключення обрізаний 200 записами — картка підключення з контрагентом поза першими 200 не зберігається

**Файл:** `apps/web/src/app/(app)/settings/SupplierConnectionModal.tsx` (`useSupplierCounterparties`)
**Severity:** LOW
**Категорія:** frontend (клас Bug #849 — мовчазне обрізання списку)

**Опис:** список постачальників — `GET /counterparties?types=SUPPLIER&types=BOTH&limit=200` (у dev-базі
167). Організація з понад 200 постачальниками не бачить решти, а картка вже наявного підключення,
чий контрагент поза першими 200 за абеткою, відкривається з порожнім «Контрагент-постачальник» —
«Зберегти» відмовляє «обов'язкове поле».
**Очікувана поведінка:** поточний контрагент підключення завжди в списку; коли постачальників більше,
ніж завантажено, — пошук за назвою на сервері.
**Фактична поведінка:** мовчазне обрізання.
**Статус:** [x] виправлено — поточний (і щойно обраний) контрагент завжди серед варіантів; коли
`total` більший за завантажене — поле «Пошук постачальника» (`q=` на сервері, 300 мс). Вибір лишився
`<select>` (E2E і тести вибирають за підписом). Тест: `SupplierApiTab.test.tsx` «Bug #894…»; мутації —
без поточного контрагента: 1 failed; без поля пошуку: 1 failed.

## Bug #895 — [MEDIUM] «Повернути непідтверджене в список» не зменшує рядок замовлення — замовлення чекає непідтверджене

**Файл:** `apps/api/src/modules/supplier-api/orders/supplier-orders.service.ts` (`releaseUnconfirmed`)
**Severity:** MEDIUM
**Категорія:** business-logic (потрібне рішення власника)

**Опис:** наживо: AVD підтвердив 1 з 2 → «Повернути непідтверджене в список» → позиція розділилась
(1 ORDERED + 1 OPEN без пропозиції), але рядок замовлення `ЗАМ-2026-001944` лишився 2 шт. Повернуту
одиницю замовляють в іншого постачальника, а це замовлення далі чекає 2: приймання 1 шт лишає його
«Частково», сума замовлення завищена; якщо постачальник таки привезе 2 — друга одиниця піде у вільний
залишок поверх нового замовлення. Рядки ORDERED-замовлення за FSM не редагуються
(`onlyDraftEditable`), тож правка — це зміна правила BR-SCON-013, а не точковий фікс.
**Очікувана поведінка (запропоновано):** повернення непідтвердженого зменшує рядок замовлення на
повернуту кількість (або замовлення позначає «очікується менше») — рішення власника.
**Фактична поведінка:** рядок замовлення не змінюється.
**Статус:** [x] закрито рішенням власника 2026-10-18 — лишити як є: рядок замовлення не змінюється,
недоотримане закриває приймання (BR-PL-012); записано в BR-SCON-013.

## Bug #896 — [LOW] Будь-яке збереження картки підключення скидає «Перевірено» і кеш токена

**Файл:** `apps/api/src/modules/supplier-api/connections/supplier-connections.service.ts` (`update`)
**Severity:** LOW
**Категорія:** business-logic

**Опис:** скидання перевірки (`verifyStatus = NEVER`, `authState = null`) спрацьовувало на
`dto.testMode !== undefined`, а картка надсилає `testMode` при кожному збереженні. Наживо: у
«TST UTR» стерто назву → «Зберегти» → картка «Не перевірено» (була «Перевірено 14:38»), а UTR/AD
наступним запитом логіняться заново.
**Очікувана поведінка:** перевірку й токен скидає лише зміна кредів, адреси або тестового режиму.
**Фактична поведінка:** скидає кожне збереження.
**Статус:** [x] виправлено — умова `testModeChanged` (порівняння з поточним). Тест:
`supplier-connections.service.spec.ts` «Bug #896…»; мутація — стара умова: 1 failed.

## Session 2026-10-18 — блок «рішення власника 2026-10-18» (tester, `07eaee94~1..30636475`): BR-CP-014 (комірник читає постачальників), BR-WO-022 (скасування звільняє календар), BR-WO-023 (перетягування запису наряду), BR-PL-010/012 — наживо (власний API зі свіжої збірки на :3010, web на :3012)

## Bug #897 — [HIGH] `sync push calendar_slots` прив'язує запис до скасованого наряду

**Файл:** `apps/api/src/modules/sync/sync.service.ts` (`validateForeignKeys`)
**Severity:** HIGH
**Категорія:** business-logic

**Опис:** review закрив `createSlot/updateSlot` від прив'язки запису до скасованого наряду
(`err.calendar.workOrderCancelled`, BR-WO-022), а синхронізація з планшета перевіряла лише, що
`workOrderId` існує в організації й не видалений. Планшет (офлайн-копія наряду до скасування)
створював живий запис скасованого наряду: його не показує календар і не бачить перевірка
зайнятості (`OF_LIVE_WORK_ORDER`), але EXCLUDE `calendar_slots_no_overlap` бачить — невидимий
тримач підйомника, 409 на вільному з вигляду часі. Той самий захист на альтернативному шляху запису
(T1.1-051).
**Очікувана поведінка:** запис зі скасованим нарядом — конфлікт синхронізації з причиною «Наряд
скасовано — записати його в календар не можна», нічого не записано.
**Фактична поведінка:** запис створювався / перепризначався.
**Статус:** [x] виправлено — FK-перевірка наряду читає ще й статус. Тест:
`sync.calendar-slots.spec.ts` «скасований наряд (BR-WO-022)» (3 кейси, наряди — таблиця в пам'яті,
що виконує `where` і віддає лише `select`); мутація — умова не спрацьовує: 2 failed.

## Bug #898 — [LOW] Підказка «додайте контрагента» комірнику, який створювати контрагентів не може

**Файл:** `apps/web/src/app/(app)/purchase-orders/procurement/ItemsView.tsx:118`
**Severity:** LOW
**Категорія:** frontend / i18n

**Опис:** «Позиції» → «Постачальник і ціна», постачальників немає: підказка `suppliersNone` радила
«додайте контрагента з типом «Постачальник»» будь-кому, а комірник (BR-CP-014 — лише читання
постачальників) створити контрагента не може (`POST /counterparties` — OWNER/ADMIN/RECEPTIONIST).
**Очікувана поведінка:** тим, хто створює контрагентів, — «додайте контрагента»; решті —
«попросіть власника чи адміністратора додати…» (uk/en).
**Фактична поведінка:** одна підказка для всіх ролей.
**Статус:** [x] виправлено — ключ `items.dialogs.suppliersNoneAsk` (uk/en), вибір за роллю. Тест:
`ItemsView.suppliers.test.tsx` (комірник — «попросіть», OWNER/ADMIN — «додайте»); мутація —
завжди `suppliersNone`: 1 failed.

## Bug #899 — [MEDIUM] Пункти меню й команди палітри ведуть на 403 (комірник: 4 з 9 пунктів)

**Файл:** `apps/web/src/lib/nav.ts`, `apps/web/src/lib/commands.ts`
**Severity:** MEDIUM
**Категорія:** frontend / RBAC

**Опис:** наживо комірником: у меню «Календар», «Наряди», «Рахунки клієнтам», «Контрагенти» — кожен
веде на 403 (сторінки мають `useRequireAuth` з іншими ролями, а пункти меню — без `roles`, тобто
для всіх). Механік так само бачив «Купівлю» й «Контрагентів». Палітра Ctrl+K — те саме, плюс
«Склад», «Розрахунки», «Новий наряд», «Новий контрагент» ролям, яким сторінка закрита. Рецензент
помітив «Контрагенти» після BR-CP-014; **баг не цього блоку** — розбіжність давня (guard сторінки
контрагентів і пункт меню без ролей існували до 2026-10-18), BR-CP-014 лише дав комірнику читання
постачальників для вибору, не сторінку.
**Очікувана поведінка:** роль бачить пункт меню / команду лише тоді, коли сторінка її пускає.
**Фактична поведінка:** пункти без `roles` показувались усім.
**Статус:** [x] виправлено — `roles` пунктів і команд = ролі guard-а сторінки (у «Купівлі» —
об'єднання оболонок: документи / управління купівлями / графік оплат, механіку — ні). Тест
`lib/__tests__/nav-page-roles.test.ts` читає guard зі сторінки і звіряє меню й палітру для кожної
ролі; мутація — без `roles` у «Контрагентах»: 2 failed.

## Bug #900 — [LOW] Комірник: номер наряду в «Нестачі» й «Позиціях» — посилання на 403

**Файл:** `apps/web/src/app/(app)/purchase-orders/procurement/ShortageView.tsx`, `ItemsView.tsx`
**Severity:** LOW
**Категорія:** frontend / RBAC

**Опис:** наживо комірником: «Управління купівлями» → «Нестача» → клік по номеру наряду → картка
наряду встигає відправити сім запитів (`/work-orders/:id`, `/completion-acts`, `/invoices/...`,
`/employees`, `/works`, огляд) — усі 403, — і сторінка йде на /403. Сторінки нарядів у комірника
немає (guard `/work-orders`). Не цей блок (етап 1 «Управління купівлями», 2026-10-17).
**Очікувана поведінка:** номер наряду — посилання лише для ролей, яких пускає сторінка нарядів;
комірнику — текст.
**Фактична поведінка:** посилання для всіх ролей вкладки.
**Статус:** [x] виправлено — `canOpenRoute('/work-orders', role)` (`lib/nav.ts`, за ролями пункту
меню, які звіряє тест Bug #899). Тест: `purchase-orders/__tests__/procurement.work-order-link.test.tsx`
(4 кейси); мутація — завжди посилання: 2 failed. Наживо: у комірника номер — текст, 403 немає.

## Session 2026-10-18 — блок BR-WO-024/025 (tester, `123f3e6b..33a7a6c1`): зміна запису наряду через дати наряду, скасування з підтвердженням — наживо (власний API зі свіжої збірки на :3010, web на :3012): ліва й права межа запису (успіх, затискання до 18:00, закритий наряд — тост із причиною), багатоденний запис через форму (норм-год 12 → ланцюжок 09–18 + 08–11), внутрішня межа продовження, минуле / поза годинами (400 з причиною), форма: примітка, механік, підйомник, час разом і окремо, «×» наряду, перев'язка на інший наряд, картка наряду поверх форми (Bug #884 — форма оновилась); скасування зі сторінки й картки з «Виконано» і «Чернетки» (текст, «Ні», Escape над підтвердженням, подвійний клік «Так» — один запит), en-локаль, журнал змін наряду

## Bug #901 — [MEDIUM] Форма запису: очищену примітку «Оновити» не зберігає

**Файл:** `apps/web/src/app/(app)/calendar/CalendarSlotModal.tsx` (`addSlot`, тіло PATCH)
**Severity:** MEDIUM
**Категорія:** frontend

**Опис:** наживо: запис наряду з приміткою «TST примітка» → у формі стерти примітку → «Оновити» →
тост «оновлено», але примітка в базі й у формі після повторного відкриття лишилась. Форма шле
`notes: form.notes || undefined`: порожнє поле = «поле не змінювалось», сервер примітку не чіпає.
Те саме для запису без наряду. Клас тих самих `employeeId`/`workOrderId` (review `26521058`).
Перевірено й решту полів із `|| undefined` з помітки review: `liftId` у формі обов'язковий
(`errSelectLift`), очищення клієнта скидає й наряд (а без клієнта й наряду «Оновити» вимкнено), авто
обов'язкове при клієнті — очистити `liftId`/`counterpartyId`/`vehicleId` у зміні запису з форми
неможливо, тож для них прихованої втрати немає.
**Очікувана поведінка:** стерта примітка у зміні запису шлеться як `notes: null` і стирається.
**Фактична поведінка:** примітка мовчки лишається.
**Статус:** [x] виправлено — `notes: form.notes || (editingSlotId ? null : undefined)` (як `employeeId`/`workOrderId`); сервер `null` уже приймав (`@IsOptional`) і стирав. Тести: `CalendarSlotModal.work-order.test.tsx` (PATCH з `notes: null`; мутація — `|| undefined`: 1 failed), `calendar.contract.spec.ts` (`notes: null` проходить валідацію). Наживо: стерта примітка після «Оновити» — `null` на обох записах ланцюжка.

## Bug #902 — [MEDIUM] Багатоденний запис наряду: лише примітку чи механіка змінити не можна — 400 «редагуйте кожен окремо»

**Файл:** `apps/api/src/modules/work-orders/work-orders.service.ts` (`updateCalendarSlot`)
**Severity:** MEDIUM
**Категорія:** business-logic

**Опис:** наживо: наряд на два дні (26.11 09:00 → 27.11 11:00, якір + продовження) → форма якоря →
змінити лише примітку → 400 «Слот розбитий на 2 дні — редагуйте кожен окремо», хоча час і межі
того ж запису форма змінює (через наряд, BR-WO-024). Зміна без часу/підйомника йде в
`CalendarService.updateSlot`, який відмовляє якорю з продовженням. На продовженні примітка й механік
зберігались лише на ньому і зникали при наступній перебудові ланцюжка (`upsertWorkOrderSlot` бере
механіка й примітку якоря). Давня поведінка (до блоку теж 400), але тепер видно поруч: час
змінити можна, примітку — ні.
**Очікувана поведінка:** механік і примітка запису багатоденного наряду змінюються для всього
ланцюжка — тим самим шляхом наряду, що й час (`upsertWorkOrderSlot` уже має ці поля «для всього
ланцюжка»), з перевірками механіка (BR-CAL-012) і зайнятості.
**Фактична поведінка:** 400 на якорі; на продовженні — зміна, що губиться.
**Статус:** [x] виправлено — `updateCalendarSlot`: запис наряду, що є частиною ланцюжка (`isSlotChain`), іде шляхом наряду (`moveWorkOrderSlot`) за будь-якої зміни, крім відв'язки/перев'язки; у наряд пишеться лише те, що змінилось (без порожніх записів у журналі наряду). Тести `work-orders.calendar-slot-edit.spec.ts` (+3: якір — механік і примітка на всьому ланцюжку, продовження — примітка на всьому ланцюжку, механік не за підйомником → 400 без змін); мутація — без гілки ланцюжка: 3 failed. Наживо: механік і примітка на якорі багатоденного наряду → 200, обидва записи, журнал наряду без порожньої зміни. BR-WO-024 у дос'є доповнено.

## Bug #903 — [LOW] Після зміни меж запису картка наряду показує старі «Нормогодин»

**Файл:** `apps/api/src/modules/work-orders/work-orders.service.ts` (`moveWorkOrderSlot`)
**Severity:** LOW
**Категорія:** business-logic

**Опис:** наживо: наряд 10:00–12:00 (нормогодин 2) → розтягування / форма запису → 09:00 → 27.11
11:00 → картка: дати нові, «Нормогодин» — 2. Картка тримає планові нормогодини рівними робочим
годинам між датами (`calcPlannedHours` при зміні дат), а зміна запису (BR-WO-024 — тривалість
змінюється) пише лише `plannedAt`/`dueDate`. Перетягування тривалість зберігає — там розбіжності не
було.
**Очікувана поведінка:** нові межі змінили тривалість — `plannedHours` = робочі години між новими
датами, як у картці.
**Фактична поведінка:** «Нормогодин» лишаються від старих дат.
**Статус:** [x] виправлено — `moveWorkOrderSlot` пише `plannedHours` = `workHoursBetween(нові межі)` (`work-order-slot-move.ts`, робочі години філії, до сотих — як `calcPlannedHours`), коли вони відрізняються від годин старих дат. Тести `work-orders.calendar-slot-edit.spec.ts` (+2); мутація — без `plannedHours`: 1 failed. Наживо: кінець продовження 10:00 → 12:00 — картка «Нормогодин» 4 → 6, журнал: `dueDate` + `plannedHours`.

## Bug #904 — [LOW] Відкріплення чи видалення запису наряду у формі не скидає кеш нарядів

**Файл:** `apps/web/src/app/(app)/calendar/useCalendarState.ts` (`handleModalSaved`)
**Severity:** LOW
**Категорія:** frontend

**Опис:** `onSaved({ workOrderChanged })` рахується з `form.workOrderId` ПІСЛЯ зміни: у формі
наряд відкріпили «×» (чи змінили клієнта) — поле порожнє, `workOrderChanged: false`; видалення
запису (`onDeleted`) — без опцій. Наряд утратив запис календаря, а кеш нарядів (лічильник
«Запис календаря» у списку `linked-counts`, `staleTime` 30 с) не скинуто.
**Очікувана поведінка:** запис, що на момент відкриття належав наряду, — після збереження чи
видалення кеш нарядів скидається.
**Фактична поведінка:** скидається лише коли наряд у полі ПІСЛЯ зміни.
**Статус:** [x] виправлено — `EditingSaved.workOrderId` (наряд запису на відкритті форми); `handleModalSaved` (і `onDeleted`) скидає кеш нарядів, якщо запис мав наряд. Тест `useCalendarState.work-order-record.test.ts` (+1); мутація — лише `workOrderChanged`: 1 failed. Наживо: список нарядів → календар → «×» наряду → назад — `linked-counts` перечитано.

## Session 2026-10-19 — блок BR-WO-026…028 (tester, `b212884e..9e964c3f`): видалення, статус і перев'язка запису наряду — наживо (власний API зі свіжої збірки на :3010, web на :3012): видалення одно- й дводенного запису (якір, продовження) → дати наряду стерто, журнал змін; відкріплення «×» одно- й дводенного запису; перев'язка на наряд іншого клієнта з датами (ланцюжок → один запис на його датах), на зайнятий підйомник (400); наряд «В роботі»: блок без ручок і курсору, підказка в title і sr-only, перетягування мишею нічого не змінює, у формі час/підйомник/клієнт/наряд недоступні з підказкою, примітка зберігається; створення запису формою «+ Слот» з обраним нарядом; відв'язка через API для наряду «В роботі»; en-текст відмови

## Bug #905 — [HIGH] Новий запис календаря з нарядом (форма «+ Слот», `POST /calendar/slots`, sync) обходить BR-WO-020/027/028

**Файл:** `apps/api/src/modules/calendar/calendar.controller.ts` (`createSlot`), `apps/api/src/modules/sync/sync.service.ts` (`!existing`)
**Severity:** HIGH
**Категорія:** business-logic

**Опис:** наживо: наряд 30.11 10:00–12:00 на «Підйомник №2» → «+ Слот», «Підйомник №1» 14:00 1 год,
обрано цей наряд → «Зберегти» → у «Дні» ДВА блоки наряду (10–12 на №2 і 14–15 на №1), дати наряду
старі. Наряд без дат → запис створено, наряд лишився без дат (у картці порожньо). Наряд «В роботі» →
новий запис створено (BR-WO-027 обійдено). `CalendarService.createSlot` перевіряв лише існування й
«не скасовано»; синхронізація створювала рядок напряму.
**Очікувана поведінка:** як перев'язка (BR-WO-028): наряд із датами — запис наряду на його датах
(один запис на наряд, BR-WO-020), без дат — час і підйомник запису стають датами наряду; лише в
редагованих статусах.
**Фактична поведінка:** другий запис наряду поза його датами / наряд без дат / запис закритого наряду.
**Статус:** [x] виправлено — `WorkOrdersService.createCalendarSlot` (контролер `POST /calendar/slots`): наряд із датами — `applyUpdate(forceSlot)` з механіком і приміткою форми на записі наряду, без дат — дати, підйомник і нормогодини з форми (поділ на робочі дні), статус — `assertSlotTimeEditable`, механік — BR-CAL-012; відповідь — записи наряду. Sync: запис створюється без наряду і перев'язується (`updateCalendarSlot`), відмова — запис позначено видаленим, конфлікт. Web: `onSaved({ workOrderChanged })` і для нового запису з нарядом; підказка «запис стоїть на датах і підйомнику наряду», коли сервер поставив запис не на час форми. Тести: lifecycle +7, sync +2, web +2, contract — шлях через наряд; мутації: без гілки наряду — 4 failed (api), sync — 2 failed, web — 2 і 1 failed. Наживо: 1 блок наряду з датами, наряд без дат отримав 11:00–12:00 і «Нормогодин» 1.

## Bug #906 — [MEDIUM] Відкріплення «×» дводенного запису наряду з якоря → 400 «Слот розбитий на 2 дні — редагуйте кожен окремо»

**Файл:** `apps/api/src/modules/work-orders/work-orders.service.ts` (`unlinkCalendarSlot`)
**Severity:** MEDIUM
**Категорія:** business-logic

**Опис:** наживо: наряд 30.11 16:00 → 01.12 10:00, у «Дні» 30.11 відкрити запис, «×» поля «Наряд»,
«Оновити» → помилка у формі й тост. Відв'язка йшла `CalendarService.updateSlot`, який відмовляє
якорю з продовженням (той самий клас, що Bug #902). З продовження відв'язка проходила.
**Очікувана поведінка:** увесь ланцюжок без наряду (клієнт, авто, примітка, механік — для ланцюжка),
дати наряду стерто (BR-WO-026); зміна часу разом із відв'язкою дводенного запису — 400, як для будь-якого
дводенного запису без наряду.
**Фактична поведінка:** 400, нічого не змінено.
**Статус:** [x] виправлено — для ланцюжка (>1 запису) відв'язка через `CalendarService.updateSlotChainDetails` (нові поля клієнт/авто, `inTx`: блокування наряду → відв'язка → стирання дат), механік — BR-CAL-012 і зайнятість на всіх днях. Тести lifecycle +3; мутація — без гілки ланцюжка: 2 failed. Наживо: «×» якоря → обидва дні без наряду з приміткою, дати наряду стерто.

## Bug #907 — [MEDIUM] Відв'язка запису наряду «В роботі» через API / планшет стирає дати наряду

**Файл:** `apps/api/src/modules/work-orders/work-orders.service.ts` (`unlinkCalendarSlot`)
**Severity:** MEDIUM
**Категорія:** business-logic

**Опис:** наживо: наряд «В роботі» 24.11 11:00–12:00 → `PATCH /calendar/slots/:id {workOrderId: null}`
→ 200, у наряду «В роботі» `plannedAt`/`dueDate` = null. Перев'язка (BR-WO-028) перевіряла статус
обох нарядів, відв'язка («перев'язка ні на що») — ні; web поле наряду для такого запису вимикає, тож
шлях — API і синхронізація.
**Очікувана поведінка:** 400 з причиною (у синхронізації — конфлікт), нічого не змінено.
**Фактична поведінка:** дати закритого наряду стерто.
**Статус:** [x] виправлено — статус наряду перевіряється до транзакції й повторно під блокуванням наряду (`err.calendar.workOrderRelinkLocked`). Тести lifecycle +2; мутація — без перевірки під блокуванням: 1 failed. Наживо: 400 «Перев'язати запис можна лише між нарядами…», en — «A record can be moved only…», дати наряду цілі.

## Session 2026-10-19 — доповнення BR-WO-026/028 і вкладка «Постачальники API» (tester, `14ebdb24..4100e648`): наживо (власний API зі свіжої збірки на :3010 з `SUPPLIER_API_DEV_ALLOWED_ORIGINS`, web на :3012): видалення запису наряду в кожному статусі (форма — «Кошторис», «Затверджено» видаляються, «В роботі» / «Призупинено» — кнопка недоступна з підказкою, API — 400), кошик «Без підйомника» (Чернетка — так, «В роботі» — недоступний з title і sr-описом), дводенний запис (видалення з продовження стерло весь ланцюжок і дати; продовження наряду «В роботі» — недоступно, API 400); перев'язка запису з механіком на наряд з іншим підйомником (механік лише за старим — знято з тостом; за обома — лишився; явно змінений у формі — 400; на наряд без підйомника); «+ Слот» з нарядом і механіком; картка наряду поверх форми: перехід у «В роботі» → форма заблокувала «Видалити» (клас Bug #884 — чисто); ролі (рецепція — як адмін, механік — без кошика, налаштування → /403); вкладка «Постачальники API»: зміна й збереження всіх 11 полів, порожнє «Зберегти» (без запиту), перезавантаження, en-локаль

## Bug #908 — [LOW] Перев'язка запису з механіком на наряд без підйомника: тост «Механіка знято: … не закріплений за підйомником «»»

**Файл:** `apps/web/src/app/(app)/calendar/calendar-mechanic-drop.ts:25`
**Severity:** LOW
**Категорія:** frontend

**Опис:** BR-WO-028: наряд із датами, але без підйомника (запис у переліку «Без підйомника»). Перев'язка на нього запису, що має механіка, — сервер знімає механіка з причиною `NOT_ON_LIFT` (механік без підйомника неможливий, BR-CAL-012), а форма будує тост з назвою підйомника нового запису, якої немає: «Механіка знято: TST19 a Мех не закріплений за підйомником «»». Те саме дала б будь-яка відповідь `mechanicDropped` для запису без підйомника.
**Очікувана поведінка:** «Механіка знято: <ім'я> — запис без підйомника».
**Фактична поведінка:** порожні лапки «» замість назви.
**Статус:** [x] виправлено

## Bug #909 — [LOW] Механік, обраний у формі, перевіряється за підйомником НАРЯДУ, а 400 каже «не закріплений за цим підйомником»

**Файл:** `apps/api/src/modules/work-orders/work-orders.service.ts` (`relinkCalendarSlot`, `createCalendarSlot`)
**Severity:** LOW
**Категорія:** business-logic / UX

**Опис:** BR-WO-028: явно обраний механік при перев'язці на наряд із датами і механік нового запису «+ Слот» для наряду з датами перевіряються за підйомником наряду (запис стане туди), а не за підйомником форми. Користувач обирає механіка зі списку підйомника форми (A), наряд стоїть на B — відповідь «Механік не закріплений за цим підйомником», хоча за підйомником, що на екрані, механік закріплений. Причину зрозуміти неможливо.
**Очікувана поведінка:** коли перевірено інший підйомник, ніж у формі, — назвати його: «Механік не закріплений за підйомником наряду «B»» (наряд без підйомника — окремий текст).
**Фактична поведінка:** загальне «за цим підйомником».
**Статус:** [x] виправлено

## Session 2026-10-19 — BR-WO-026 виняток «скасований наряд» і E2E співробітників через UI (tester, `9f3b0b03..8e87cc6b`): наживо (власний API зі свіжої збірки на :3010, web на :3012): гонка «новий запис / зміна меж запису наряду ‖ скасування наряду» через API; запис скасованого наряду в «Дні» з підміненою відповіддю `GET /calendar/slots` (реальні записи, що лишила гонка): блок (title, sr-only), кошик «Без підйомника», форма (підказка, «Видалити», підтвердження, Escape над підтвердженням — форма лишається, `DELETE` не йде), видалення → 204, запис видалено, дати наряду ті самі; en-локаль; минулий день; 6 E2E-спеків співробітників на 4 workers двічі `--retries=0`

## Bug #910 — [HIGH] Скасування наряду поруч зі зміною його запису лишає живий запис скасованого наряду (невидимий тримач підйомника)

**Файл:** `apps/api/src/modules/work-orders/work-orders.service.ts` (`applyUpdate`)
**Severity:** HIGH
**Категорія:** business-logic (гонка)

**Опис:** BR-WO-022: скасування наряду в транзакції позначає видаленими всі його записи, а новий запис до скасованого наряду не прив'язується. Але всі шляхи календаря, що пишуть запис наряду (`POST /calendar/slots` з нарядом, зміна меж / форма — `moveWorkOrderSlot`, перетягування — `reschedule`), перевіряють статус наряду ДО транзакції, а в транзакції `applyUpdate` записує наряд без умови на статус і робить `upsertWorkOrderSlot`. Скасування, що встигло між перевіркою і транзакцією, вже прибрало записи — і новий запис з'являється ПІСЛЯ нього. Наживо (API :3010): 25 пар «`POST /calendar/slots` з нарядом ‖ перехід у «Скасовано»» — усі 25 відповідей 201/201, у 22 скасованих нарядів лишився живий запис (і планові дати); 20 пар «зміна меж запису ‖ скасування» — 20 із 20. Такий запис `findSlots` не показує (BR-WO-022), тож і виняток BR-WO-026 «видалити запис скасованого наряду» до нього з web не дістає, а EXCLUDE `calendar_slots_no_overlap` його бачить — 409 на вільному з вигляду підйомнику. Те саме для «В роботі» поруч (BR-WO-027): час запису змінювався в наряду, що вже в роботі.
**Очікувана поведінка:** статус перечитується в самому записі наряду: закритий наряд — 400 «Не можна редагувати закритий наряд» (з календаря — «Наряд скасовано — записати його в календар не можна»), нередагований для календаря — 400 «Час і підйомник запису наряду змінюються лише…»; транзакція відкочується, запису немає.
**Фактична поведінка:** 201/200, живий запис скасованого наряду.
**Статус:** [x] виправлено — `applyUpdate`: статус — в умові запису наряду (`status in EDITABLE_STATUSES` для змін із календаря — `reschedule`, `createCalendarSlot`, `moveWorkOrderSlot`, перев'язка; `notIn CLOSED_STATUSES` для картки), P2025 → `assertStillUpdatable` дає ту саму причину, що перевірка до транзакції. Тести: `work-orders.cancel-calendar.spec.ts` +4 (новий запис, зміна меж, «В роботі», картка), мутація без умови — 4 failed; query-shape `work-orders.service.spec.ts` оновлено. Наживо після фіксу: 25 пар «новий запис ‖ скасування» — 23 × 400 + 2 × 201 (запис раніше за скасування, прибраний ним), живих записів скасованих нарядів 0; 20 пар «зміна меж ‖ скасування» — 20 × 400, живих 0.

## Bug #911 — [LOW] Підтвердження (`ConfirmDialog`) в англійській локалі — кнопки «Скасувати» / «Так»

**Файл:** `apps/web/src/components/ui/confirm-dialog.tsx:22`
**Severity:** LOW
**Категорія:** frontend / i18n

**Опис:** типові підписи кнопок підтвердження захардкожено українською (`confirmLabel = 'Так'`, `cancelLabel = 'Скасувати'`). В en-локалі підтвердження видалення запису: «Delete slot? … This action cannot be undone.» з кнопками «Скасувати» і «Так». Стосується всіх `confirm()` без власних підписів (видалення, скасування, переходи).
**Очікувана поведінка:** «Cancel» / «Yes» в en, «Скасувати» / «Так» в uk — з `common.cancel` / `common.yes`.
**Фактична поведінка:** завжди українською.
**Статус:** [x] виправлено — типові підписи з `common.yes` / `common.cancel` (`useTranslation('common')`), явні `confirmLabel`/`cancelLabel` як раніше. Тест: `confirm-dialog.test.tsx` +1 (en → «Yes» / «Cancel»), мутація з українськими дефолтами — 1 failed.

## Session 2026-10-21 — наскрізний QA 17–21.10 (tester, `bcf2f8e7..70ab4b75`): стики «Управління купівлями» × API постачальників × наряд × календар × ролі × en. Наживо (власний API зі свіжої збірки на :3010 з `SUPPLIER_API_DEV_ALLOWED_ORIGINS` і окремою базою Redis, web на :3012, фейки постачальників на :4100), документи й співробітники — через UI: наряд із товаром у нестачі → «До списку купівлі» (новий і наявний список) → «Пропозиції» (UTR-фейк + дзеркало AVD) → «Обрати» → «Створити замовлення» → «Відправити в API» (без параметрів доставки складу — підказка; з ними — підтверджено частково/повністю) → наряд скасовано посередині → «Повернути непідтверджене»; другий наряд → часткове й повне приймання → резерв у наряді → «Кошторис» → «Затверджено» → «В роботі» → «Виконано»; комірник і приймальня на «Позиціях», «Списках», картці наряду; en-локаль на купівлях, картці списку, панелі API в замовленні, «Постачальники API», календарі

## Bug #912 — [HIGH] «Повернути непідтверджене в список» відкриває позицію скасованого (завершеного, видаленого) наряду й не звіряє її з потребою наряду

**Файл:** `apps/api/src/modules/purchase-lists/purchase-list-link.service.ts` (`releaseFromOrder`), `apps/api/src/modules/supplier-api/orders/supplier-orders.service.ts` (`releaseUnconfirmed`)
**Severity:** HIGH
**Категорія:** business-logic (стик API постачальників × наряд)

**Опис:** BR-PL-010/012 (рішення власника 2026-10-18): решта позиції, наряд якої вже завершено, скасовано чи видалено, отримує «Скасовано», а не «Не замовлено». Третій шлях повернення позиції з замовлення — «Повернути непідтверджене в список» (BR-SCON-013, етап 2) — правило не успадкував: `releaseFromOrder` завжди ставить OPEN. Наживо: наряд НРД-…2736 (3 шт) → список → пропозиція UTR → замовлення → «Відправити в API», фейк підтвердив 1 із 3 → наряд скасовано через UI → «Повернути непідтверджене» → позиція 2 шт «Не замовлено» скасованого наряду в списку й «Позиціях» (її можна знову замовити, а отримане не зарезервується). Друга гілка того самого шляху: потребу наряду зменшили, поки замовлення в постачальника (ORDERED не урізаються, BR-PL-013), — повернене в OPEN покриває більше, ніж наряду треба (наряд 4 → 2, підтверджено 1: OPEN 3 замість 1).
**Очікувана поведінка:** повернене для закритого наряду — «Скасовано»; для живого — OPEN лише на непокрите (урізання як BR-PL-013); наряди позицій блокуються до змін (порядок «наряд → позиції», як у прийманні).
**Фактична поведінка:** OPEN на всю непідтверджену кількість незалежно від наряду.
**Статус:** [x] виправлено — `releaseFromOrder`: статус поверненого за наряд (`activeWorkOrderIds`, як `returnUndelivered`); `releaseUnconfirmed`: наряди ORDERED-позицій замовлення блокуються `lockWorkOrdersForUpdate` до читання, після повернення — `onWorkOrderPartsChanged` для кожного зачепленого наряду (урізання OPEN до непокритої потреби). Тести: `supplier-orders.send.spec.ts` +4 (наряд скасовано / завершено / видалено → «Скасовано»; потребу зменшено → OPEN 1, не 3), без фіксу — 4 failed. BR-SCON-013 у дос'є доповнено.

## Bug #913 — [LOW] «Зняти резерв» на позиції завершеного наряду — 400 `nothingToRelease`

**Файл:** `apps/web/src/app/(app)/purchase-orders/procurement/ItemsView.tsx`
**Severity:** LOW
**Категорія:** frontend

**Опис:** на «Виконано» резерв наряду списано (BR-WO-021), а `reservedQty` позиції свідомо лишається («прибуло 2, зарезервовано 2» як історія, `onWorkOrderClosed`). «Позиції» показують «Зняти резерв» за самим `reservedQty > 0`: наживо (наряд НРД-…2737 «Виконано», позиція «Отримано 2 / 2») — підтвердження «Товар стане вільним залишком…», «Так» → `POST …/release-reservation` 400, тост з помилкою.
**Очікувана поведінка:** кнопка лише для ручної позиції чи наряду в `WO_PROCUREMENT_ACTIVE_STATUSES`.
**Фактична поведінка:** кнопка є для завершеного (виставленого, оплаченого) наряду і веде на 400.
**Статус:** [x] виправлено — `reservationReleasable`: «Зняти резерв» лише для ручної позиції чи наряду в `WO_PROCUREMENT_ACTIVE_STATUSES`. Тест: `ItemsView.po-link-release.test.tsx` (наряд IN_PROGRESS / APPROVED / ON_HOLD — кнопка є; COMPLETED / INVOICED / CANCELLED — немає), без фіксу — 3 failed.

## Bug #914 — [LOW] Приймальня: номер замовлення в «Позиціях» — кнопка, що нічого не відкриває

**Файл:** `apps/web/src/app/(app)/purchase-orders/procurement/ItemsView.tsx`
**Severity:** LOW
**Категорія:** frontend / ролі

**Опис:** BR-PL-015: приймальня бачить на сторінці «Купівля» лише «Управління купівлями», картки замовлення не має (`GET /purchase-orders/:id` — 403). Номер замовлення в рядку позиції для неї — кнопка `nav.toPurchaseOrder`: наживо клік міняє URL на `/purchase-orders?open=<id>`, сторінка показує «Нестачу», картка не відкривається. Двійник Bug #900 (номер наряду для комірника): `canOpenRoute('/purchase-orders')` для приймальні — true (сторінку пускає), тож перевірка за маршрутом тут не допомагає.
**Очікувана поведінка:** номер замовлення — текст для ролей без картки замовлення (як номер наряду для комірника).
**Фактична поведінка:** «мертве» посилання.
**Статус:** [x] виправлено — `canOpenPurchaseOrder` (ролі з карткою замовлення — `DOCUMENT_ROLES` сторінки): для приймальні номер — текст. Тест: `ItemsView.po-link-release.test.tsx` (приймальня — текст; комірник, адмін — відкриває картку), без фіксу — 1 failed.

## Bug #915 — [LOW] Календар в англійській локалі: заголовок дня й місяця українською

**Файл:** `apps/web/src/app/(app)/calendar/calendar.utils.ts` (`formatKyivDate`, `fmtKyivMonthYear`)
**Severity:** LOW
**Категорія:** frontend / i18n

**Опис:** заголовок дня («Попередній / Середа, 21 жовтня 2026 р. / Наступний») і місяця календаря та вкладки статистики форматувались модульними `Intl.DateTimeFormat('uk-UA', …)`. Наживо в en-локалі: «Calendar · Day · Month · Previous · Середа, 21 Жовтня 2026 Р. · Next · Today». Решта сторінки — англійською. (Давніше за діапазон, але на календарі, який перевірявся в en.)
**Очікувана поведінка:** «Wednesday, October 21, 2026» / «October 2026» в en, «середа, 21 жовтня 2026 р.» в uk; зона — Київ.
**Фактична поведінка:** завжди українською.
**Статус:** [x] виправлено — форматери за мовою інтерфейсу (`getCurrentIntlLocale`, один на мову, як `lib/format.ts`). Тест: `calendar/__tests__/calendar-utils.locale.test.ts` (uk / en), з `'uk-UA'` — 1 failed. Наживо en: «Wednesday, October 21, 2026», місяць — «October 2026».

## Bug #916 — [HIGH] Звірка чернетки замовлення й повернення позицій із замовлення: позиція закритого наряду знову «Не замовлено», живого — понад потребу

**Файл:** `apps/api/src/modules/purchase-lists/purchase-list-link.service.ts` (`reconcileDraftOrder`, `returnUndelivered`)
**Severity:** HIGH
**Категорія:** business-logic (стик замовлення × наряд)

**Опис:** той самий клас, що Bug #912, в інших шляхах повернення позиції з замовлення. (1) BR-PL-009: наряд скасовано, поки його позиція ORDERED у чернетці (скасування наряду ORDERED не чіпає, BR-PL-013); у чернетці прибрали рядок, зменшили кількість чи змінили склад — `reconcileDraftOrder` ставить OPEN без огляду на наряд: «Не замовлено» скасованого наряду. BR-PL-010/012 цей випадок для скасування й приймання закривали, звірка чернетки — ні. (2) Потребу живого наряду зменшили, поки позиція в замовленні (ORDERED не урізаються); відв'язка з чернетки (4 → 1 при потребі 2: OPEN 3) і скасування замовлення / остача (потреба 1, повернено 4) лишають OPEN понад потребу — закупівля зайвого.
**Очікувана поведінка:** відв'язане від закритого наряду — «Скасовано»; від живого — OPEN лише на непокриту потребу (урізання як BR-PL-013).
**Фактична поведінка:** OPEN на всю відв'язану кількість.
**Статус:** [x] виправлено — `reconcileDraftOrder`: статус відв'язаного за наряд (`activeWorkOrderIds`), після звірки — `onWorkOrderPartsChanged` для живих зачеплених нарядів (без блокування нарядів: шлях замовлення пише позиції першими, `FOR UPDATE` на наряді тут перевернув би порядок); `returnUndelivered` — те саме урізання для нарядів, чия решта повернулась у OPEN. Тести: `purchase-lists.po-lifecycle.spec.ts` +3 (рядок прибрано, наряд скасовано → «Скасовано»; кількість чернетки зменшено, потреба менша → OPEN 1; скасоване замовлення, потреба менша → OPEN 1), без фіксу — 3 failed; дві фікстури приведено до реальних даних (позиція наряду має рядок наряду на своєму складі й товарі). BR-PL-009 і BR-PL-013 у дос'є доповнено.

## Bug #917 — [MEDIUM] «Пропозиції»: після двох «Оновити» поспіль без зв'язку зникають останні відомі пропозиції підключення

**Файл:** `apps/web/src/components/ui/purchase-list/SupplierOffersDialog.tsx` (`previous`)
**Severity:** MEDIUM
**Категорія:** frontend / офлайн (BR-SOFR-003)

**Опис:** діалог пам'ятав лише результат ОДНОГО попереднього пошуку. Перший пошук виконано (UTR — пропозиції), «Оновити» без зв'язку (429 чи 5xx) — UTR «повтор о HH:MM», рядки UTR показуються з першого пошуку; друге «Оновити» — попереднім стає результат другого пошуку (теж без пропозицій), виконаний перший губиться. Рядки тоді трималися лише на `lastKnown` (`GET /purchase-list-items/:id/offers`), завантаженому при відкритті паралельно з першим пошуком: прийшов раніше за нього — пропозицій UTR там немає. Знайдено повним E2E (`supplier-api.spec.ts` › 5, 1 з 3 прогонів без повторів); після прискорення відповіді пошуку (`3a0d7f6d`) гонка проявлялась частіше.
**Очікувана поведінка:** поки підключення не відповіло, у діалозі його останні відомі пропозиції — скільки б разів поспіль не натискали «Оновити».
**Фактична поведінка:** після другого «Оновити» рядків підключення немає.
**Статус:** [x] виправлено — діалог накопичує результати попередніх пошуків (до 5), `mergeRequests` бере серед них останній виконаний запит кожного підключення. Тест: `SupplierOffersDialog.test.tsx` › «два «Оновити» без зв’язку поспіль…», зі старою поведінкою — 1 failed.

## Session 2026-10-21 — цикл 2 QA після `/simplify`, фіксів #912–#917 і optimize (tester, `9cff845f..23b709f1`): наживо (власний API зі свіжої збірки на :3010 з окремою базою Redis і `SUPPLIER_API_DEV_ALLOWED_ORIGINS`, web на :3012, фейки постачальників на :4100), наряди, співробітники, списки, замовлення — через UI: «Повернути непідтверджене» (UTR підтвердив частину) для живого наряду зі зменшеною потребою (OPEN лише на непокрите) і скасованого (повернене — «Скасовано»); чернетка замовлення — зменшено кількість, змінено склад, прибрано рядок у скасованого наряду; скасування чернетки й частково отриманого замовлення (остача урізана до потреби); FSM «Отримано» з недопоставкою; часткове приймання на дві позиції одного товару для двох нарядів (FIFO, резерв = min(отримане, потреба, вільне)); завершений наряд + скасування замовлення (остача «Скасовано», `reservedQty` лишився, «Зняти резерв» прихована); «Пропозиції»: легке опитування `…/status`, «з кешу», «повтор о HH:MM» і останні відомі після трьох «Оновити» поспіль (429, 500), повторне відкриття; Ctrl+Enter ×3 у «Додати позицію» і «Розділити» — один запит; вкладені підтвердження й Escape у картці наряду, картці списку («Видалити», «Скасувати список», «Закрити список»), блоці API замовлення; комірник і приймальня на «Позиціях» і картці наряду (без 4xx); en-локаль (позиції, «Пропозиції», блок API замовлення, календар). Календар — зачепленими E2E на цьому ж стенді (`work-order-calendar-*`, `crud-calendar-slot`): перетягування, межі, перев'язка, відв'язка, видалення запису, «+ Слот» з нарядом

## Bug #918 — [LOW] «Позиції»: фільтр і «Постачальник і ціна» бачать лише перших 200 постачальників

**Файл:** `apps/web/src/app/(app)/purchase-orders/procurement/ItemsView.tsx` (`useSupplierOptions('', …)`)
**Severity:** LOW
**Категорія:** frontend (клас Bug #849 / #894 — мовчазне обрізання списку)

**Опис:** Bug #894 додав пошук на сервері лише в картку підключення; рефактор `/simplify` виніс
завантаження постачальників у спільний `useSupplierOptions`, але «Позиції» викликали його без пошуку.
Наживо (у dev-базі понад 200 постачальників): «TST22 Постачальник UTR» є в рядках позицій, але його
немає ні у фільтрі «Постачальник» (202 варіанти), ні в масовій дії «Постачальник і ціна» — позиції не
відфільтрувати за ним і не призначити його.
**Очікувана поведінка:** коли постачальників більше, ніж завантажено, — пошук за назвою на сервері;
обраний лишається серед варіантів після нового пошуку.
**Фактична поведінка:** мовчазне обрізання першими 200 за абеткою.
**Статус:** [x] виправлено — `SupplierOptionsSelect`: поле «Пошук постачальника» (300 мс, `q=` на
сервері), коли `total` більший за завантажене; обраний тримається у варіантах; у рядку фільтрів пошук
ліворуч від списку, у діалозі — над ним із підписом. Тест: `ItemsView.suppliers.test.tsx`
«постачальник поза першими 200 (Bug #918)» (фільтр і діалог), без фіксу — 2 failed. Наживо: пошук →
фільтр за «TST22 Постачальник UTR» → очищений пошук, фільтр лишився.

## Bug #919 — [MEDIUM] Escape у відкритому списку пошуку `EntityPickerField` закриває й вікно-власник — введене губиться

**Файл:** `apps/web/src/components/ui/entity-picker-field.tsx`
**Severity:** MEDIUM
**Категорія:** frontend / клавіатура (клас Bug #783, T1.3-049)

**Опис:** обробник Escape стояв лише на `<input>` і подію далі не зупиняв, а `<Modal>` слухає Escape на
`document`. Наживо: картка списку → «Додати позицію» → кількість 7 → «Товар»: «TST22 Ф» → випадний
список → Escape — закрились і список, і діалог «Додати позицію» (кількість втрачено). Поле
використовують 17 вікон (контрагент, авто, товар), і в кожному Escape у пошуку закривав вікно; при
«Нічого не знайдено» обробник поля взагалі не спрацьовував (`items.length === 0`).
**Очікувана поведінка:** перший Escape закриває лише випадний список (чи «Нічого не знайдено»),
другий — вікно.
**Фактична поведінка:** один Escape закриває вікно разом зі списком.
**Статус:** [x] виправлено — поки список видимий, capture-слухач на `document` із
`stopImmediatePropagation()` (як `DatePickerInput`). Тест: `entity-picker-field.test.tsx` (справжній
`Modal`, список і «Нічого не знайдено»), без фіксу — 2 failed. Наживо: Escape закрив лише список,
кількість 7 на місці, другий Escape закрив діалог.

## Bug #920 — [MEDIUM] Escape у відкритому списку `SearchCombobox` закриває вікно «+ Запчастина» в наряді

**Файл:** `apps/web/src/components/ui/search-combobox.tsx`
**Severity:** MEDIUM
**Категорія:** frontend / клавіатура (клас Bug #783 / #919, T1.3-049)

**Опис:** той самий клас, що Bug #919, у сусідньому полі пошуку. Детектор T1.3-049 після фіксу
#919 назвав `search-combobox.tsx`: Escape оброблявся лише на `<input>` і доходив до `<Modal>`. Наживо:
сторінка наряду → «+ Запчастина» → «TST22 К» → випадний список → Escape — вікно закрилось разом зі
списком.
**Очікувана поведінка:** перший Escape закриває лише список (чи «Нічого не знайдено»), другий — вікно.
**Фактична поведінка:** один Escape закриває вікно.
**Статус:** [x] виправлено — capture-слухач на `document` зі `stopImmediatePropagation()`, поки список
видимий. Тест: `search-combobox.escape.test.tsx` (справжній `Modal`, список і «Нічого не знайдено»),
без фіксу — 2 failed. Наживо: перший Escape — лише список, вікно на місці; другий — вікно.

## Bug #921 — [MEDIUM] «Постачальник і ціна»: після «Скасувати» / Escape наступне збереження ставить прихованого постачальника

**Файл:** `apps/web/src/app/(app)/purchase-orders/procurement/ItemsView.tsx` (`SupplierPriceDialog`), `SupplierOptionsSelect.tsx` (`picked`)
**Severity:** MEDIUM
**Категорія:** frontend / дані (клас «значення, якого не видно в полі»)

**Опис:** `SupplierPriceDialog` змонтований завжди і скидав `supplier`/`price` лише після успішного
збереження, а обраний пошуком постачальник (поза першими 200, Bug #918) жив у стані
`SupplierOptionsSelect`, який після закриття `Modal` демонтується. Сценарій: позиції → «Постачальник і
ціна» → пошук → обрати постачальника → «Скасувати» / Escape → ті самі чи інші позиції → «Постачальник і
ціна»: поле показує «— не змінювати —», ввести ціну → «Зберегти» — `bulk-update` ішов із прихованим
`supplierId`.
**Очікувана поведінка:** відкрите знову вікно — начисто; або видно те, що буде збережено.
**Фактична поведінка:** позиції отримують постачальника, якого користувач скасував і не бачив.
**Статус:** [x] виправлено — обраний варіант тримає власник (`selected` + `onChange(id, option)`,
компонент додає його до варіантів), «Скасувати» / Escape скидають чернетку діалогу. Тест:
`ItemsView.suppliers.test.tsx` › «обрано пошуком, «Скасувати» / Escape, відкрито знову…» (2 кейси),
без фіксу — 2 failed (тіло з `supplierId`). Наживо (свій стенд, `bulk-update` перехоплено, дані не
змінено): «TST22 Постачальник UTR» пошуком → «Скасувати» (і окремо Escape) → інша позиція → поле
«— не змінювати —», тіло лише `{ itemIds, expectedPrice }`. Заодно підказка пошуку — `{{count}}`
замість хардкоду «200».

## Bug #922 — [LOW] Відкритий список пошуку «ковтає» Escape із вкладеного вікна та з-поза поля

**Файл:** `apps/web/src/components/ui/entity-picker-field.tsx`, `search-combobox.tsx`
**Severity:** LOW
**Категорія:** frontend / клавіатура (наслідок фіксу Bug #919 / #920)

**Опис:** capture-слухач Escape (Bug #919/#920) реагував на БУДЬ-ЯКИЙ Escape у документі, поки список
видимий. Кнопка «…» відкривала `SearchPickerModal`, а список під ним лишався відкритим — перший Escape у
вікні вибору закривав невидимий список, вікно лишалось. Те саме після Tab-у з поля.
**Очікувана поведінка:** Escape з-поза поля доходить до вікна, «…» закриває список.
**Фактична поведінка:** перший Escape «зникав».
**Статус:** [x] виправлено — шість копій capture-Escape зведено в `hooks/useEscapeCapture.ts`
(`active`, `onEscape` у ref, опційний `scopeRef`); пікери пошуку передають `containerRef` (список не в
порталі), «…» закриває список перед `onPick()`; календарі, попап документа й конфлікт рахунку — без
`scopeRef`, поведінка та сама. Мертві гілки `Escape` в `onKeyDown` прибрано, умови видимості — одні
змінні. Тести: `useEscapeCapture.test.tsx` (6), `entity-picker-field.test.tsx` +2,
`search-combobox.escape.test.tsx` +1; без фіксу — 3 failed. Наживо: «Новий наряд» → «Клієнт»: «TST» →
список → «…» — список закрито, фокус у «Оберіть клієнта», Escape дійшов до вікон (див. Bug #923);
«Додати позицію» в списку купівлі: Escape у полі — лише список (кількість 7 на місці).

## Bug #923 — [MEDIUM] «Новий наряд»: Escape у вікні вибору «Оберіть клієнта» закриває картку наряду, а вікно вибору лишається

**Файл:** `apps/web/src/components/ui/CreateWorkOrderModal.tsx` (`handleModalClose`, `SearchPickerModal` поруч із `<Modal>`)
**Severity:** MEDIUM
**Категорія:** frontend / вкладені модалки (GOTCHAS: Escape над вкладеним вікном)

**Опис:** знайдено під час живої перевірки Bug #922, від нього не залежить (відтворюється й без списку
пошуку). Наряди → «Наряд» → у полі «Клієнт» кнопка «…» → «Оберіть клієнта» → Escape: закривається
«Новий наряд» (введене втрачено), «Оберіть клієнта» лишається відкритим поверх сторінки.
`handleModalClose` пропускає Escape лише над оплатою, «До списку купівлі» й підтвердженням; вікна вибору
(`cpPickerOpen`, `workPickerOpen`, `goodPickerOpen` …) не враховані.
**Очікувана поведінка:** Escape закриває лише вікно вибору.
**Фактична поведінка:** закривається картка наряду, вікно вибору лишається.
**Статус:** [x] виправлено — `handleModalClose` пропускає Escape, поки відкрите будь-яке вікно вибору (клієнт, роботи, послуги, товари) чи конфлікт рахунку (`nestedPickerOpenRef`; review циклу 3: знімається ПІСЛЯ події таймером, а не в ефекті — GOTCHAS 2026-10-12). Тест: `CreateWorkOrderModal.picker-escape.test.tsx` (2): без перевірки — 1 failed; зняття в ефекті — 1 failed.

## Session 2026-10-21 — QA цикл 3: Escape-шари в живому браузері (useEscapeCapture, картка наряду, «Позиції»)

Діапазон `771f00d5..HEAD`. Свій стенд API :3010 / web :3012, дані `TST24-`. Перевірено наживо: картка
наряду (нова й збережена) — «Клієнт» зі списком (Escape, Tab+Escape, «…», Enter), вікна «Оберіть
клієнта» / роботи / товару / послуги, пікери дати й дати-часу, конфлікт рахунку, «Документи» (попап
рахунку); «+ Запчастина» на сторінці наряду; «Додати позицію» в списку купівлі; календар (форма слота,
«Новий наряд» із календаря); нове правило ціноутворення (список і вікна вибору постачальника/товару);
«Позиції»: фільтр постачальника (пошук понад 200, вибір, очищення) і «Постачальник і ціна» (пошук,
«Скасувати», Escape, повторне відкриття, тіло `bulk-update`), ролі STOREKEEPER / RECEPTIONIST, en.
Зміни циклу 2 працюють; знайдене нижче — сусідні шари, яких цикл 2 не торкнувся.

## Bug #924 — [MEDIUM] Картка наряду: Escape у меню статусу чи «Зберегти як» закриває картку, а не меню

**Файл:** `apps/web/src/components/ui/CreateWorkOrderModal.tsx` (`statusMenuOpen`, `saveAsOpen`)
**Severity:** MEDIUM
**Категорія:** frontend / клавіатура (клас Bug #783: попап без власного Escape)

**Опис:** збережений наряд → клік по статусу («Чернетка») відкриває меню переходів, або «Зберегти як»
відкриває меню форматів → Escape: закривається вся картка (зі зміненим — «Є незбережені зміни»), меню
лишається відкритим до того. У обох меню є лише закриття кліком поза ними.
**Очікувана поведінка:** Escape закриває лише меню, картка на місці.
**Фактична поведінка:** закривається картка.
**Статус:** [x] виправлено — `useEscapeCapture(statusMenuOpen…)` і `useEscapeCapture(saveAsOpen…)` у картці:
Escape закриває лише меню. Тести: `CreateWorkOrderModal.menus-escape.test.tsx` › Bug #924 (2), без
фіксу — 2 failed.

## Bug #925 — [LOW] «Зберегти як»: меню, відкрите в момент закриття картки, відкрите й у наступній картці

**Файл:** `apps/web/src/hooks/useWorkOrderActions.ts` (`saveAsOpen`), `CreateWorkOrderModal.tsx` (скидання при відкритті)
**Severity:** LOW
**Категорія:** frontend / стан (клас Bug #784)

**Опис:** `saveAsOpen` живе в `useWorkOrderActions`, а скидання стану при відкритті картки його не
чіпає (`statusMenuOpen` скидає). Відкрити меню «Зберегти як» → закрити картку (Escape, Bug #924) →
відкрити наряд знову: меню PDF/Excel/Word уже розгорнуте, прозорий шар під ним перехоплює перший клік.
**Очікувана поведінка:** картка відкривається з закритим меню.
**Фактична поведінка:** меню відкрите.
**Статус:** [x] виправлено — картка скидає `saveAsOpen` при відкритті (як `statusMenuOpen`). Тест:
`CreateWorkOrderModal.menus-escape.test.tsx` › «меню «Зберегти як», відкрите при закритті картки…»,
без фіксу — failed.

## Bug #926 — [HIGH] «Створити рахунок?»: Escape переводить наряд у «Виставлено» без рахунку

**Файл:** `apps/web/src/components/ui/CreateWorkOrderModal.tsx` (`doTransition`), `hooks/useConfirm.ts`, `components/ui/confirm-dialog.tsx`
**Severity:** HIGH
**Категорія:** business-logic / FSM (клавіатура)

**Опис:** «Виконано» → «Виставлено» без рахунку питає «Створити рахунок?» з кнопками «Створити рахунок» /
«Тільки перевести статус». Escape, хрестик і клік поза вікном дають ту саму відповідь, що й «Тільки
перевести статус» (`ConfirmDialog` віддає `onCancel` і в `Modal.onClose`), тож Escape переводить наряд у
«Виставлено» — переходу назад FSM не має. Наживо: TST24-наряд «Виконано» → «Виставлено» → Escape →
статус «Виставлено», рахунку немає.
**Очікувана поведінка:** Escape / хрестик — відмова від дії, статус не змінюється.
**Фактична поведінка:** незворотний перехід статусу.
**Статус:** [x] виправлено — `useConfirm().choose()` повертає `null` на Escape / хрестик / клік поза вікном
(`ConfirmDialog.onDismiss` окремо від кнопки скасування), «Створити рахунок?» на `null` нічого не робить;
решта `confirm()` без змін (Escape = «ні»). Тести: `confirm-dialog.test.tsx` +2,
`CreateWorkOrderModal.menus-escape.test.tsx` › Bug #926 (2); без фіксу — Escape-кейс failed (перехід
пішов). Наживо: див. перевірку після фіксів у кінці сесії.

## Bug #927 — [MEDIUM] «Додати запчастину»: Escape у картці товару закриває вікно запчастини, картка товару лишається

**Файл:** `apps/web/src/components/ui/WorkOrderAddPartModal.tsx` (`handleClose`, `GoodEditModal` поруч із `<Modal>`)
**Severity:** MEDIUM
**Категорія:** frontend / вкладені модалки (клас Bug #923, GOTCHAS 2026-10-12)

**Опис:** сторінка наряду → «+ Запчастина» → обрати товар → «Відкрити картку» → «Редагування товару» →
Escape: вікно запчастини питає «Є незбережені зміни» (а без змін — закривається), картка товару лишається
відкритою над сторінкою. `handleClose` не знає про відкриту картку товару; власний Escape картки товару
в цій події губиться — ререндер власника пере-вішує її слухача `Modal` (нова стрілка `onClose`).
**Очікувана поведінка:** Escape закриває лише картку товару.
**Фактична поведінка:** закривається / питає вікно запчастини, картка товару висить окремо.
**Статус:** [x] виправлено — `goodDetailOpenRef`: `handleClose` вікна запчастини пропускає Escape, поки
картка товару відкрита; прапорець знімається `releaseNestedOpen` після події. Тест:
`WorkOrderAddPartModal.nested-escape.test.tsx` (1), без фіксу — failed («Є незбережені зміни» над
вікном).

## Bug #928 — [LOW] Після «Покинути» в «Є незбережені зміни» браузер усе одно питає про незбережене при переході

**Файл:** `apps/web/src/hooks/useDirtyForm.ts` (`handleConfirm`)
**Severity:** LOW
**Категорія:** frontend / стан

**Опис:** `confirmClose()` після «Покинути» закриває форму, але `isDirtyRef` лишається `true`, а
`beforeunload`-слухач живе, доки компонент змонтований (картки змонтовані завжди). Наживо: «+ Запчастина»
→ обрати товар → «Закрити» → «Покинути» → перейти в інший розділ — браузерне «Покинути сайт?»; те саме з
«Новий наряд» у календарі.
**Очікувана поведінка:** відкинуті зміни більше не охороняються.
**Фактична поведінка:** зайве системне підтвердження.
**Статус:** [x] виправлено — `handleConfirm` («Покинути») скидає `isDirty`: відкинуте більше не
охороняється; «Скасувати» лишає охорону. Тест: `hooks/useDirtyForm.test.tsx` (3), без фіксу — 1 failed.

## Bug #929 — [LOW] Список пошуку, закритий Escape-ом, не відкривається стрілкою вниз

**Файл:** `apps/web/src/components/ui/entity-picker-field.tsx`, `search-combobox.tsx` (`onKeyDown`)
**Severity:** LOW
**Категорія:** frontend / клавіатура (клас Bug #784)

**Опис:** після Escape (Bug #919/#920) фокус лишається в полі з тим самим текстом, а `onKeyDown` виходить
одразу, коли список закритий, — ArrowDown нічого не робить, клік по полю (фокус уже там) теж. Повернути
список можна лише змінивши текст. Наживо: «Клієнт» у наряді, «+ Запчастина».
**Очікувана поведінка:** ArrowDown відкриває вже знайдені варіанти (поведінка combobox за WAI-ARIA).
**Фактична поведінка:** нічого.
**Статус:** [x] виправлено — `onKeyDown` обох полів: закритий список + ArrowDown + є знайдене →
`setOpen(true)` без нового запиту. Тести: `entity-picker-field.test.tsx` +1,
`search-combobox.escape.test.tsx` +1; без фіксу — 2 failed.

## Bug #930 — [MEDIUM] Картка товару: Escape у картці постачальника закриває картку товару, картка постачальника лишається

**Файл:** `apps/web/src/components/ui/GoodEditModal.tsx` (`handleClose`, `CounterpartyEditModal` поруч із `<Modal>`)
**Severity:** MEDIUM
**Категорія:** frontend / вкладені модалки (той самий механізм, що Bug #927 / #923; поза діапазоном циклу)

**Опис:** знайдено під час живої перевірки Bug #927. «Редагування товару» (з «+ Запчастина», з каталогу) →
у полі «Основний постачальник» «Відкрити картку» → «Редагування контрагента» → Escape: закривається
картка товару, картка контрагента лишається над сторінкою (зі змінами в товарі — його «Є незбережені
зміни»).
**Очікувана поведінка:** Escape закриває лише картку постачальника.
**Фактична поведінка:** закривається картка товару.
**Статус:** [x] виправлено — `useNestedOpenFlag(cpDetailOpen)` у `handleClose` картки товару (Bug #931).
Тест: `GoodEditModal.nested-escape.test.tsx` (1), без фіксу — failed (`onClose` картки товару викликано).

## Bug #931 — [MEDIUM] Картки документів: Escape у вікні вибору закриває картку, вікно вибору лишається

**Файл:** `apps/web/src/components/ui/InvoiceCreateModal.tsx`, `PurchaseOrderCreateModal.tsx`, `StockDocumentCreateModal.tsx`, `SupplierPaymentCreateModal.tsx`, `SupplierReturnCreateModal.tsx` (`handleModalClose`)
**Severity:** MEDIUM
**Категорія:** frontend / вкладені модалки (той самий механізм, що Bug #923; цикл 2 виправив лише картку наряду)

**Опис:** знайдено детектором T1.3-075 і перевірено наживо: «Новий рахунок» → «Обрати» → «Оберіть
контрагента» → Escape — закрито рахунок, вікно вибору висить над сторінкою; те саме «Новий складський
документ» → «Оберіть замовлення (джерело)», «Нове замовлення постачальнику» → «Оберіть постачальника».
`handleModalClose` цих карток не знає про вкладені вікна (у замовленні — і картки постачальника/товару,
майстер Excel, розцінка, оплата).
**Очікувана поведінка:** Escape закриває лише верхнє вікно.
**Фактична поведінка:** закривається картка документа (зі змінами — питає), вікно вибору лишається.
**Статус:** [x] виправлено — спільний `hooks/useNestedOpenFlag.ts` (прапорець, знятий таймером після
події, як у Bug #923) і `if (nestedOpenRef.current) return;` у `handleModalClose` п'яти карток. Тести:
`useNestedOpenFlag.test.tsx` (2), `document-cards.nested-escape.test.tsx` (складський документ, оплата
постачальнику), без фіксу — 2 failed.

## Bug #932 — [MEDIUM] Картки рахунку, замовлення, складського документа: Escape у меню статусу / «Зберегти як» закриває картку

**Файл:** `apps/web/src/components/ui/InvoiceCreateModal.tsx`, `PurchaseOrderCreateModal.tsx`, `StockDocumentCreateModal.tsx`
**Severity:** MEDIUM
**Категорія:** frontend / клавіатура (той самий механізм, що Bug #924 / #925)

**Опис:** детектор T1.3-074: ті самі два меню без Escape, що в картці наряду; `saveAsOpen` не скидається
при відкритті картки.
**Очікувана поведінка:** Escape закриває лише меню; картка відкривається з закритим меню.
**Фактична поведінка:** закривається картка; меню «Зберегти як» переживає закриття.
**Статус:** [x] виправлено — `useEscapeCapture` для обох меню й `setSaveAsOpen(false)` у скиданні при
відкритті. Тест: `document-cards.nested-escape.test.tsx` › меню складського документа, без фіксу — failed.

## Bug #933 — [MEDIUM] Складський документ: Escape у підтвердженні переходу закриває і його, і картку

**Файл:** `apps/web/src/components/ui/StockDocumentCreateModal.tsx` (`handleModalClose`)
**Severity:** MEDIUM
**Категорія:** frontend / вкладені модалки (клас Bug #923 / #931: прапорець підтвердження з `useConfirm`)

**Опис:** review циклу 3: «Підтвердити» / «Скасувати» в меню статусу чи стрілкою відкриває
`confirm(…)` поверх картки, але `handleModalClose` перевіряв лише `nestedOpenRef` (вікна вибору, Excel),
а не `openRef` підтвердження; `transitioningRef` до відповіді ще `false`. Інші картки перевірено: наряд
уже тримає `confirmOpenRef`; рахунок, оплата й повернення постачальнику підтвердження перед переходом
не відкривають; підтвердження скасування відправленого замовлення ставить `supplierNestedRef` і йде під
`transitioningRef` — пропуску немає.
**Очікувана поведінка:** Escape закриває лише підтвердження, картка лишається.
**Фактична поведінка:** закриваються обидва (зі змінами — питання «Є незбережені зміни»).
**Статус:** [x] виправлено — `openRef: confirmOpenRef` з `useConfirm()` і
`if (nestedOpenRef.current || confirmOpenRef.current) return;`. Разом: меню статусу без переходів більше
не забирає Escape (`statusMenuShown` у `useEscapeCapture`), стрілки ◀/▶ закривають меню
(`setStatusMenuOpen(false)` у `doTransition`) — у картках наряду, рахунку, замовлення, складського
документа. Тести: `document-cards.nested-escape.test.tsx` (+3), без кожного фіксу — failed.

## Session 2026-10-21 — QA стеку шарів Escape у живому браузері (tester, `6444926c^..640e8125`)

Наживо на dev (:3001 / API :3000), документи — через UI з префіксом `000 E2E TST-ESC-1`: наряд
(меню статусу, «Створити рахунок?» через `choose()`, конфлікт рахунку одразу після відповіді сервера
і після Tab, вікно оплати, вкладка «Документи» з попапом перегляду, Ctrl+K над карткою, поля
дата/дата-час із фокусом на кнопці місяця), рахунок (вибір контрагента, рядок нової позиції, обидва
календарі, «Зберегти як», меню статусу), попап пов'язаних документів на списку з попапом перегляду,
складський документ (вибір замовлення, наведення й стрілки, вибір рядка → «Є незбережені зміни»),
замовлення постачальнику (вибір і картка постачальника, Excel, рядок «Пошук товару…» зі стрілкою
вниз, картка й вибір товару), банківський платіж (два вибори, запит про зміни: Escape → лише запит,
далі × і клік поза вікном), картка товару (меню статусів, редагування й видалення одиниці виміру),
менеджер категорій (перейменування — без запису на сервер, підкатегорія, підтвердження видалення),
поле пошуку клієнта (Escape → лише список, ArrowDown, Tab назовні → Escape вікну), відбір дат на
списку, клітинка пріоритету на списку нарядів.

## Bug #934 — [MEDIUM] Картки замовлення й наряду: помилка перевірки показує ключ перекладу замість тексту

**Файл:** `apps/web/src/components/ui/PurchaseOrderCreateModal.tsx` (`firstSchemaError`),
`apps/web/src/components/ui/CreateWorkOrderModal.tsx` (дві перевірки `workOrderFormSchema.safeParse`)
**Severity:** MEDIUM
**Категорія:** frontend / i18n

**Опис:** спільні схеми `@sto/shared` повертають у `issue.message` ключ (`v.purchaseOrder.warehouse.required`),
а не текст. `i18nZodResolver` перекладає помилки під полями, але ручні `safeParse` у картках клали
`issue.message` у банер як є. Наживо: нове замовлення з постачальником без складу → «Завантажити з
Excel» → над формою `v.purchaseOrder.warehouse.required`.
**Очікувана поведінка:** «Оберіть склад» (мовою інтерфейсу).
**Фактична поведінка:** сирий ключ перекладу.
**Статус:** [x] виправлено — `validationText()` у `lib/validation.ts` (`translateValidation` мовою
інтерфейсу) у `firstSchemaError` замовлення й обох перевірках наряду. Тести:
`PurchaseOrderCreateModal.validation-text.test.tsx` (без фіксу — failed), `lib/__tests__/validation.test.ts` (+2).

## Bug #935 — [LOW] Вкладена картка, що відкривається після запиту: Escape закриває вікно під нею, а картка домальовується сама

**Файл:** `PurchaseOrderCreateModal.tsx` (`openSupplierDetail`, `openGoodDetail`), `GoodEditModal.tsx`,
`pricing-rules/RuleFormModal.tsx`, `calendar/CalendarSlotModal.tsx`, `WorkOrderAddPartModal.tsx`
**Severity:** LOW
**Категорія:** frontend / вкладені вікна (клас Bug #923: Escape не тому шару)

**Опис:** «Відкрити картку» спершу вантажить товар / контрагента, і лише після відповіді ставить
`…DetailOpen(true)`. Поки йде запит, картка ще не шар Escape, тож Escape (або × / клік поза вікном)
закриває вікно-власника, а картка, що приходить слідом, відкривається сама над списком (або над
запитом «Є незбережені зміни»). Наживо: замовлення → рядок товару → «Відкрити картку» + одразу Escape
→ замовлення закрито, «Редагування товару» висить над списком. Не регресія стеку: прапорець
`goodDetailOpen` теж ставився лише після запиту.
**Очікувана поведінка:** Escape під час завантаження скасовує відкриття картки, вікно лишається;
закрите тим часом вікно-власник картку не відкриває.
**Фактична поведінка:** закривається вікно-власник, картка відкривається сирітою.
**Статус:** [x] виправлено — хук `usePendingOpen(ownerOpen)` (`hooks/usePendingOpen.ts`): завантаження —
шар Escape, Escape скасовує відкриття; закрите вікно-власник теж скасовує; застосовано в усіх шести
відкривачах. Наживо: «Відкрити картку» + одразу Escape — замовлення лишається, картка не з'являється.
Тести: `usePendingOpen.test.tsx` (5), `PurchaseOrderCreateModal.pending-open.test.tsx` (1); без шару /
без скасування при закритті власника — failed.

## Session 2026-10-22 — QA задач 2+3: BR-WO-029 (вільна кількість і автовибір складу) і картка наряду «варіант A», темніша рамка полів (tester, `7ca502d3^..9c96c313`)

Наживо (dev :3001 / API :3000), дані `000 E2E TST-WOA-*` через UI: два склади, чотири товари, три
прибуткові документи (проведені), клієнт з авто, наряд; механік із входом. Чотири пункти автовибору
в картці й у «+ Запчастина», швидка зміна товару (затриманий `stock-totals`), ручний вибір, правка
незбереженого рядка, збережені рядки, збій `stock-totals` (500), вільна з урахуванням резерву
наряду «В роботі», роль механіка; картка в світлій і темній темі на 1280 / 1600, згортання шапки
(фокус), меню статусу й Escape.

## Bug #936 — [MEDIUM] Картка наряду: той самий товар, обраний повторно вікном вибору, очищує склад рядка назавжди

**Файл:** `apps/web/src/components/ui/CreateWorkOrderModal.tsx` (`pickPartGood`)
**Severity:** MEDIUM
**Категорія:** frontend / BR-WO-029

**Опис:** вибір товару завжди ставив `warehouseId: ''` і чекав відповіді `stock-totals`, щоб
підставити склад. Коли через «Обрати» (вікно вибору) повторно обрано ТОЙ САМИЙ товар рядка, набір
товарів не змінюється — нового запиту немає, ефект автовибору не перезапускається, і поле складу
лишається порожнім; ручний вибір теж губиться. Наживо: рядок «TST-WOA-3», склад Б обрано вручну →
«Обрати» → той самий товар → склад «Склад», «+» рядка недоступний.
**Очікувана поведінка:** повторний вибір того самого товару — не зміна товару: склад лишається
(BR-WO-029: «ручний вибір не перезаписується, доки не змінено товар»).
**Фактична поведінка:** склад очищено, автовибору немає.
**Статус:** [x] виправлено — `pickPartGood` для того самого товару оновлює лише поля товару, склад і
очікування автовибору не чіпає. Тест: `CreateWorkOrderModal.part-warehouse.test.tsx` («той самий
товар, обраний повторно…») — без фіксу failed (`''` замість ручного складу).

## Bug #937 — [LOW] Картка наряду, «Планування»: поле «Підйомник» вище за поля дат (повідомив власник)

**Файл:** `apps/web/src/components/ui/CreateWorkOrderModal.tsx` (секція «Планування»),
`apps/web/src/components/ui/work-order/PlannedActualMetrics.tsx` (`METRICS_GRID`)
**Severity:** LOW
**Категорія:** frontend / верстка картки (варіант A)

**Опис:** fieldset-и «План» і «Факт» мають рядок-легенду над підписами полів, а «Підйомник» — лише
підпис, тож його поле стояло на ~32 px вище за поля «Дата та час початку» (1280 і 1600, світла й
темна тема; наряд НРД-2026-003121). У вужчому вікні (900) підпис «Дата та час завершення»
переносився на два рядки й зсував своє поле нижче за сусідні.
**Очікувана поведінка:** поле підйомника в одну лінію з полями дат за будь-якої ширини, де вони
поруч; поля «План» / «Факт» — в одну лінію між собою.
**Фактична поведінка:** поле підйомника вище; при перенесеному підписі поля дат — на різній висоті.
**Статус:** [x] виправлено — блок підйомника (`data-testid="wo-lift"`, підпис і поле під одним
батьком) притиснутий до низу рядка сітки (`md:self-end`), сітка полів «План» / «Факт» — `items-end`.
Наживо (низ полів, px): 1600 і 1280 — підйомник = дати (світла й темна), 900 — теж, 700 — підйомник
окремим рядком, «Факт» під «Планом» (Bug #878). Тест: `CreateWorkOrderModal.planned-dates.test.tsx`
(«підйомник — у тій самій сітці…»); без `md:self-end` і без `items-end` — failed.

## Session 2026-10-22 — QA блоку BR-WO-030 / BR-PAY-023 / BR-WAR-001…005 / техборг наживо (tester, `6ac07243..08c9d3aa`)

Наживо (dev :3001 / API :3000), дані `000 E2E TST-QA` через API й UI: свій підйомник із механіком
(категорія «Двигун»), дві роботи різних категорій, клієнт з авто, наряд із підйомником; користувачі
RECEPTIONIST / ACCOUNTANT / MECHANIC з входом. Без зауважень: виконавець у «+ Робота» і в картці
(пошуком; чужа категорія → порожньо; ручний вибір не перезаписується; зміна підйомника не чіпає
доданих робіт), «Оплатити» наряду — поле «Рахунок» лише UAH, кнопка неактивна без рахунку, роль
RECEPTIONIST без `GET /bank-accounts` (без способу — пояснення, з рахунком способу — підставлено,
оплата 201 з `bankAccountId`), сервер: 400 на безготівкову без призначення (і для `privat24_qr` без
наміру), валюта рахунку ≠ валюта наряду → 400; гарантія після «Виконано», вкладка, пошук, «Звернення»,
повторне — кнопки немає, `?open=` з «Пов'язаних документів» (панель), механік — без вкладки й
параметра, бухгалтер — вкладка без «Звернення»; рахунок з наряду з товаром у «Пак» (API —
`unitOfMeasureId` / «Пак» / коеф. 10).

## Bug #938 — [MEDIUM] Картки наряду, рахунку й замовлення: «Закрити» у футері закриває без питання про незбережені зміни

**Файл:** `apps/web/src/components/ui/CreateWorkOrderModal.tsx`, `InvoiceCreateModal.tsx`,
`PurchaseOrderCreateModal.tsx` (кнопка «Закрити» футера в режимі редагування)
**Severity:** MEDIUM
**Категорія:** frontend / втрата введених даних

**Опис:** футерна «Закрити» мала `onClick={onClose}` — повз `useDirtyForm.confirmClose`. Escape і «×»
питали «Є незбережені зміни», а кнопка в футері закривала картку мовчки. Наживо: наряд НРД-2026-003201,
додано роботу (рядок збережено «✓») → «Закрити» → картка закрита, робіт у наряді немає; так само зі
зміненим описом.
**Очікувана поведінка:** будь-який шлях закриття картки зі змінами — через підтвердження.
**Фактична поведінка:** футерна кнопка губила зміни без попередження.
**Статус:** [x] виправлено — у трьох картках `onClick={() => void handleModalClose()}`. Тест:
`DocumentCards.footer-close-dirty.test.tsx` (6: на кожну картку — зміни → підтвердження, «Покинути»
→ закрита; контроль без змін); мутація `onClick={onClose}` → падає кейс кожної картки.

## Bug #939 — [MEDIUM] `GET /work-orders?include=parts`: запчастина в альтернативній одиниці приходить у базовій

**Файл:** `apps/api/src/modules/work-orders/work-orders.service.ts` (`findAll`)
**Severity:** MEDIUM
**Категорія:** business-logic / клас Bug #868 (одиниця рядка)

**Опис:** список із `?include=parts` (синхронізація планшета, техборг цього блоку) мапив запчастини
`toPartDto` без розв'язання пари (товар, одиниця) → GoodUoM, яке робить лише `findOne`. Наживо:
наряд НРД-2026-003201, олива `1 Пак` (коеф. 10): `GET /work-orders/:id` → «Пак», а
`GET /work-orders?include=lines,parts` → `unitShortName: "шт"` при тому самому `unitOfMeasureId`.
Механік на планшеті бачив «1 шт» замість «1 Пак (10 л)». Коментар коду обіцяв «ті самі мапери, що
`findOne`».
**Очікувана поведінка:** одиниця й коефіцієнт рядка — як у картці.
**Фактична поведінка:** базова одиниця товару, коефіцієнт 1.
**Статус:** [x] виправлено — `loadPartUoMs` (один запит на картку чи сторінку) і `toPartDtoWithUoM`
спільні для `findOne` і `findAll`. Наживо після фіксу — «Пак». Тест:
`work-orders.list-include.spec.ts` («запчастина в альтернативній одиниці…» + запиту GoodUoM немає без
`include`); мутація `toPartDto(p)` у `findAll` → failed.

## Bug #940 — [MEDIUM] «Звернення» за гарантією приймає наряд, що цю гарантію видав

**Файл:** `apps/web/src/app/(app)/work-orders/WarrantyClaimModal.tsx`,
`apps/api/src/modules/warranties/warranties.service.ts` (`claim`)
**Severity:** MEDIUM
**Категорія:** business-logic / BR-WAR-004

**Опис:** вікно звернення пропонувало наряди клієнта, крім скасованих, — зокрема сам наряд гарантії
(наживо: гарантія за НРД-2026-003201 → у переліку «НРД-2026-003201 · Виконано»). Сервер такий
`claimWoId` теж приймав. Звернення одне на гарантію й незворотне: помилковий вибір «використовував»
гарантію без повторного ремонту.
**Очікувана поведінка:** наряд-звернення — окремий візит, не наряд, що видав гарантію.
**Фактична поведінка:** вибір і запис дозволені.
**Статус:** [x] виправлено — вікно не показує наряд гарантії; сервер → 400
`err.warranty.claimSameWorkOrder` до запису. BR-WAR-004/005 у дос'є доповнено. Тести:
`warranties.service.spec.ts` (+1), `WarrantiesTab.test.tsx` (наряд гарантії у переліку відсутній);
обидві мутації → failed.

## Bug #941 — [LOW] Картка рахунку показує кількість рядка без одиниці (BR-INV-021)

**Файл:** `apps/web/src/components/ui/InvoiceCreateModal.tsx`
**Severity:** LOW
**Категорія:** frontend / BR-INV-021

**Опис:** правило: «Картка й друкований рахунок показують одиницю рядка». Сервер після Bug #868
віддає `unitShortName` рядка, але картка рахунку (колонка «К-сть») показувала лише число: рядок
«Моторна олива 5W-40 (1л) — 1 Пак × 600» читався як «1 × 600». Наживо: РАХ-2026-003644.
**Статус:** [x] виправлено — одиниця рядка поруч із кількістю (ручний рядок — без неї). Тест:
`InvoiceCreateModal.line-unit.test.tsx` (2); мутація → failed.

## Bug #942 — [LOW] BR-WO-030: механік запису календаря поза підйомником підставляється без перевірки категорій

**Файл:** `apps/web/src/lib/work-line-executor.ts` (`pickLineExecutor`), виклики в
`CreateWorkOrderModal.tsx` / `WorkOrderAddLineModal.tsx`
**Severity:** LOW
**Категорія:** frontend / BR-WO-030

**Опис:** статус і категорії механіка правило брало лише з механіків підйомника. Механік запису,
якого вже немає на підйомнику (знято після запису), підставлявся на роботу будь-якої категорії, хоча
його категорії в переліку активних механіків (`GET /employees?role=MECHANIC`) відомі. Правило:
«механік, у якого задано категорії робіт без категорії цієї роботи, не підставляється».
**Статус:** [x] виправлено — `pickLineExecutor({ mechanics })`: рядок механіка запису шукається й
серед активних механіків; без рядка чи категорій (кеш довідника) — як раніше. Тест:
`work-line-executor.test.ts` (+1); мутація → failed.

## Bug #943 — [MEDIUM] BR-SETL-015: у базі з дублікатами CHARGE унікальний індекс не з'явиться ніколи

**Файл:** `packages/database/prisma/migrations/20261022120000_settlement_charge_one_per_document/migration.sql`
**Severity:** MEDIUM
**Категорія:** db / захист даних

**Опис:** міграція при наявних дублікатах лише пише WARNING і обіцяє: «дублі розбирає оператор
компенсуючими записами, після чого наступне оновлення створить індекс (IF NOT EXISTS)». Обидві
частини хибні: (1) Prisma виконує міграцію один раз — позначена застосованою, вона більше не
запускається; (2) ledger незмінний — компенсуючий запис не прибирає другий `CHARGE`, тож умова
«дублікатів немає» не стане істинною. На такій базі захист BR-SETL-015 відсутній назавжди й мовчки.
Dev-база — індекс є.
**Очікувана поведінка:** або індекс, що не зачіпає історичні дублікати (напр. частковий з межею
`createdAt` після міграції чи з виключенням відомих id), або перевірка при старті API з помилкою в
журналі; текст дос'є — без обіцянки, яку механізм не виконує.
**Статус:** [x] виправлено 2026-10-22 міграцією `20261022180000_settlement_charge_one_per_document_cutoff`:
якщо індексу немає, створюється той самий індекс для нарахувань від 2026-10-23 — старі дублікати лишаються
історією, нові блокуються. Застосовану міграцію не правлено (checksum).

## Session 2026-10-22 — QA блоку BR-PAY-024 / BR-WO-031 / BR-CP-015 / Idempotency-Key обов'язковий (tester, `d363ce91..f3df1fef`)

Наживо (dev :3001 / API :3000): наряд `000 E2E TESTER-REV` з роботою й 2 л оливи → «Виконано» →
«Виставлено» → рахунок → оплата 1 800 на банківський рахунок → «Оплачено»; три паралельні сторно з різними
ключами → одне 201, два 400; без ключа → 400; «Виставлено» → «Скасовано» з попередженням: склад 99,6 → 97,6 →
99,6, борг 0, рахунок CANCELLED, наряд видалено. Виписка: «Внести й рознести» 250 → сторно в en-локалі
(«Reverse payment», «Unmatched», причина) → повторне «Reconcile» → нова оплата, борг −250 → сторно → 0.
Гараж з живим авто → 400 (BR-CP-015).

## Bug #944 — [LOW] Програвший гонку двох безготівкових сторно чує касове «Операцію вже сторновано»

**Файл:** `apps/api/src/modules/payments/payments.service.ts` (`reverse`, CAS-програш і перша перевірка)
**Severity:** LOW
**Категорія:** business-logic (тексти відмов)

**Опис:** `reverse()` спільний для каси й `POST /payments/:id/reverse`, але відмову «вже сторновано» завжди
давав ключем каси `err.cash.alreadyReversed`. Послідовне повторне сторно ловить `reverseNonCash` своїм
ключем («Оплату вже сторновано»), а одночасне (два вікна, два ключі) доходить до CAS у `reverse` — і
програвший отримував «Операцію вже сторновано» про оплату, яка операцією каси не є. Відтворено наживо: три
паралельні запити → 201 + 2× «Операцію вже сторновано».
**Очікувана поведінка:** вхід без касового рядка — «Оплату вже сторновано», каса — як була.
**Статус:** [x] виправлено — ключ за входом (`ctx.cashOperationId`); тест-гонка в
`payments.reverse-noncash.spec.ts` (перевірено мутацією).

## Bug #945 — [MEDIUM] Скасований наряд («Виконано»/«Виставлено» → «Скасовано») лишає гарантію «Активною»

**Файл:** `apps/api/src/modules/work-orders/work-orders.service.ts` (`transition`, гілка CANCELLED)
**Severity:** MEDIUM
**Категорія:** business-logic (FSM side-effect)

**Опис:** «Виконано» створює гарантію (`createWarranty`, `defaultWarrantyDays`). Скасування з «Виконано»
(C2) і тепер з «Виставлено» (BR-WO-031) повертає запчастини на склад і сторнує борг, скасовує рахунок і
чернетки актів — а гарантія лишалась: `GET /warranties` показував її `ACTIVE`, вона потрапляла у віджет
«Гарантії, що закінчуються», і на неї можна було подати звернення. Відтворено наживо на НРД-2026-003363.
Ховалась лише після видалення наряду (`workOrder.deletedAt`).
**Очікувана поведінка:** гарантія наряду без звернення гасне разом із ним; звернену (історія) не чіпати.
**Статус:** [x] виправлено — `warranty.updateMany` (`claimedAt: null` → `deletedAt`) у транзакції переходу;
3 кейси в `work-orders.cancel-invoiced.spec.ts`, крок в E2E `payment-reversal.spec.ts`; BR-WO-031 у дос'є
доповнено. **Для власника:** гарантії нарядів, скасованих ДО цього фіксу, лишились живими (як і рахунки до 58432731) — міграцією не чіпались.

## Bug #946 — [LOW] Категорії робіт «+ Послуга» беруться зі старого кешу вкладки

**Файл:** `apps/web/src/components/ui/CreateWorkOrderModal.tsx` (`workCategoriesFor`)
**Severity:** LOW
**Категорія:** frontend (BR-WO-030)

**Опис:** блок прибрав завантаження `/works?limit=200` зі сторінки наряду — єдине місце, що оновлювало
`cache:works`. `workCategoriesFor` питав сервер лише про роботи, яких у кеші немає, тож категорія роботи,
вже записана в кеш, жила до закриття вкладки: роботу перенесли в іншу категорію — правило BR-WO-030
підставляло механіка за старою.
**Очікувана поведінка:** категорії робіт послуги — з `GET /works?ids=` щоразу; кеш — лише запасний варіант
без зв'язку.
**Статус:** [x] виправлено; тест у `CreateWorkOrderModal.line-executor.test.tsx` (мок кешу став керованим;
перевірено мутацією).

## Bug #947 — [LOW] E2E сторно оплати не проходив головний шлях «Оплачено» → сторно → «Виставлено» → «Скасовано»

**Файл:** `apps/web/e2e/payment-reversal.spec.ts`
**Severity:** LOW
**Категорія:** test-coverage

**Опис:** тест свідомо платив частково, бо «з «Виставлено» карта переходів не веде ні в «Скасовано», ні
до видалення» — після BR-WO-031 це неправда, а повний шлях (наряд «Оплачено» → «Виставлено» → скасування з
попередженням) через інтерфейс не перевірявся.
**Статус:** [x] виправлено — повна оплата, після сторно «Виставлено», «Скасувати» на сторінці наряду з
текстом про рахунок, «Скасовано», живої гарантії немає.

## Session 2026-10-23 — QA блоку «списки як наряди» (web; tester, `5d445e96..f28cbc60`)

Перевірено в браузері (Playwright на `:3002`, 1280 і 390 px, uk і en): 20 списків — горизонтальної
прокрутки сторінки немає, дії рядка фільтрів не виходять за вікно (на 390 переносяться групою);
збережене подання зі статусом → «Всі» → застосувати подання: кнопка статусу знову `aria-pressed=true`
(наряди, гарантії, рахунки, замовлення, повернення, склад, ЗП); Tab/Enter/пробіл по кнопках статусу;
в en у рядках статусів і фільтрів кирилиці немає (лише назви складів/кас із даних); вікно розрахунку ЗП
на 390 — без виходу за вікно, порожні дати вимикають «Розрахувати».

## Bug #948 — [LOW] ЗП: дати періоду й «Розраховано» у форматі ISO, «Розраховано» — UTC-зрізом

**Файл:** `apps/web/src/app/(app)/payroll/page.tsx` (колонки «Період», «Розраховано», вікно виплати)
**Severity:** LOW
**Категорія:** frontend (локаль)

**Опис:** список зарплатних періодів, переведений блоком на весь екран, показував межі як
`2099-01-01 — 2099-01-31`, а «Розраховано» — `computedAt.slice(0, 10)`: ISO замість ДД.ММ.РРРР (CLAUDE.md
«Локаль»), і для розрахунку між 00:00 і 03:00 за Києвом — учорашній день (UTC). Те саме в тексті вікна
виплати. В en — так само ISO.
**Очікувана поведінка:** `fmtDate` — `01.09.2026 — 30.09.2026`, «Розраховано» — день за Києвом.
**Статус:** [x] виправлено — `fmtDate` у трьох місцях; кейс у `PayrollListPage.test.tsx` (22:30 UTC →
01.10.2026; перевірено мутацією), E2E `payroll.spec.ts` шукає рядок за `01.03.2099 — 31.03.2099`.

**Не баг блоку, для власника:** у dev-базі 7 сторінок списку ЗП займають періоди `2099-01-01 — 2099-01-31` з приміткою
`[e2e]` — їх лишає `payroll.spec.ts` за задумом (виплачену відомість видалити не можна); на 390 px порожній
стан таблиці каси центрується по ширині таблиці й обрізається праворуч (наявна поведінка `EmptyState` у
`TableContainer`, блок її не змінював).

## Session 2026-10-23 — QA `b75c934f` + `e8881b8b` (сторно = дзеркало CHARGE) і `d906f133` (BR-CP-015 блокування гаража) (tester, наживо через API :3000)

Перевірено наживо (dev-база, контрагент `000 E2E TST-CN 035561`): наряд у USD із датою документа без
курсу (CHARGE узяв останній курс 43,25 → 120 USD = 5 190,00 грн) → внесено курс 40,00 на дату документа →
«Скасовано»: CREDIT_NOTE `amount 120.00 / rateUsed 43.25 / amountBase 5190.00` — дзеркало CHARGE, баланс
5 190 → 0 (до фіксу старий шлях узяв би 40,00 і лишив 390 грн). Наряд у гривні «Виконано» → «Виставлено» →
«Скасовано»: CHARGE 120 / CREDIT_NOTE 120, баланс 0. Гонка «видалити гараж» ‖ «створити авто», 55 пар
(без зсуву і зі зсувом 0–27 мс): лише `400 + 201` або `204 + 404`, авто у видаленому гаражі — 0.
Наряд без CHARGE через API не відтворюється (CHARGE пишеться завжди) — гілку стереже `credit-mirror.spec`.

## Bug #949 — [HIGH] Відновлення авто паралельно з видаленням гаража лишає живе авто у видаленому гаражі

**Файл:** `apps/api/src/modules/vehicles/vehicles.service.ts` (`restore`)
**Severity:** HIGH
**Категорія:** business-logic (BR-CP-015, гонка)

**Опис:** `d906f133` закрив гонку для `create` (FOR SHARE гаража в транзакції зі вставкою), але `restore`
— другий шлях, яким авто з'являється в гаражі, — перевіряє `customerGarage.deletedAt` окремим читанням без
блокування, а потім робить `updateMany`. `removeGarage` рахує лише живі авто, тож видалене авто його не
стримує. Наживо: 25 пар `DELETE /counterparties/:id/garages/:g` ‖ `POST /vehicles/:id/restore` — **25 із
25** дали `204 + 201`: гараж видалено, авто відновлено в ньому (вікно не вузьке — `removeGarage` спершу
робить два читання, `restore` встигає прочитати живий гараж).
**Очікувана поведінка:** або гараж не видаляється (400, в ньому живе авто), або відновлення відмовляє
(400 «спершу відновіть гараж»).
**Фактична поведінка:** авто «зомбі» — живе, у видаленому гаражі, не показується в списку авто клієнта.
**Статус:** [x] виправлено — `restore` блокує рядок гаража `FOR SHARE` (`deletedAt IS NULL`) у транзакції з
`updateMany`; немає рядка → 400 `garageDeletedRestoreFirst`. Кейси у `vehicles.service.spec.ts` (2, мутацію
спіймано). Наживо після фіксу 45 пар: лише `204 + 400` або `400 + 201`, авто у видаленому гаражі — 0.

## Bug #950 — [MEDIUM] Sync push авто з `customerGarageId` — та сама гонка з видаленням гаража

**Файл:** `apps/api/src/modules/sync/sync.service.ts` (`applyRecord`, таблиця `vehicles`)
**Severity:** MEDIUM
**Категорія:** business-logic (BR-CP-015, гонка)

**Опис:** планшет створює авто (і може перенести його в інший гараж — `customerGarageId` у whitelist push)
через `validateForeignKeys` (читання гаража без блокування) і окремий `create`/`update`. Одночасне видалення
гаража проходило між ними — авто лягало у видалений гараж; блокування з `d906f133` цей шлях обходив.
**Очікувана поведінка:** запис авто з гаражем — під `FOR SHARE` рядка гаража в одній транзакції, як
`VehiclesService.create`; видалений гараж — конфлікт запису.
**Статус:** [x] виправлено — `writeVehicleInGarage` у `sync.service.ts` (створення й оновлення з
`customerGarageId`); 2 кейси у `sync.contract.spec.ts` (мутацію спіймано). Наживо: push INSERT у живий
гараж — прийнято (шлях транзакції працює на реальній БД), INSERT і перенесення у видалений — конфлікт.

**Не баг цих комітів, для власника:** у dev-базі 4 живі авто у видалених гаражах, створені до BR-CP-015 чи до
цього фіксу (`b36485fe…` 2026-09-01, `5f7f9094…` TST-ESC-1, `44df9c1e…` AA0936TT, `c77b97e2…` TST-REV) — сліди
старих прогонів; прибрати через `DELETE /vehicles/:id`.

## Session 2026-10-23 — QA `ad0468be` + `6af8f902` + `f617a13b` (CodeQL: ключ ПРРО лише на збережену адресу, DNS-перевірка URL, назви полів кредів, safeImageSrc) (tester, наживо через API :3000 і браузер :3001)

Перевірено наживо: `fiscal/verify` (чужа адреса без ключа → «введіть ключ ще раз»; та сама адреса без
хвостового слеша приймається; `localhost.` і `127.0.0.1.nip.io` блокуються після DNS), 400
`err.providerConfig.invalidCredentialKey` українською на всіх чотирьох PATCH провайдерів і в модалці,
збереження кредів у кожній панелі (ПРРО, еквайринг, доставка, банк-виписки, сповіщення) на тимчасовій
філії (видалена після перевірки), кеш працівника з 5 полів і оптимістична шапка, реальний XLSX
`К - ть` / `Ціна, грн` → мапінг 5 колонок. Налаштування Checkbox і логотип повернуто як були.

## Bug #951 — [HIGH] Ліцензійний ключ ПРРО, PIN, токен monobank і ключ SMS відкритим текстом в аудиті

**Файл:** `apps/api/src/modules/settings/settings.service.ts` (`updateBranchSettings` → `auditSettings(..., { ...dto })`)
**Severity:** HIGH
**Категорія:** security

**Опис:** `PATCH /settings/branch/:id` писав увесь DTO в `audit_events.diff`, зокрема `checkboxLicenseKey`,
`checkboxPinCode`, `monobankToken`, `smsApiKey`. Ці поля write-only: шифруються at-rest
(`ENCRYPTED_FIELDS`), `GET /settings/branch` їх не віддає. Але `GET /audit?entityType=BranchSettings`
(ролі OWNER/ADMIN/**ACCOUNTANT**) віддавав їх відкритим текстом — бухгалтер, який не може ні прочитати,
ні змінити ключ, діставав його з аудиту. Той самий секрет, який `ad0468be` перестав пересилати на чужу адресу.
Відтворено: PATCH з `checkboxLicenseKey: "TESTER-FAKE-KEY-0001"` → `GET /audit` повернув ключ як є.
**Очікувана поведінка:** у сліді видно, що ключ змінили (або прибрали — `null`), але не його значення.
**Статус:** [x] виправлено — `maskSecrets` у `settings.service.ts` заміняє поля з `ENCRYPTED_FIELDS[entityType]`
на `***` (перелік той самий, що шифрує Prisma-розширення; експортовано з `prisma.service.ts`). 2 кейси у
`settings.service.spec.ts` (мутацію спіймано). Наживо після фіксу: `"checkboxLicenseKey":"***"`.
Залишок: у dev-базі лишився один рядок аудиту з фейковим ключем `TESTER-FAKE-KEY-0001` (до фіксу; роль
MCP лише на читання, API видалення аудиту немає) — значення фейкове.

## Bug #952 — [LOW] НДІ → Реквізити: після заміни логотипа, що не завантажився, новий не видно

**Файл:** `apps/web/src/app/(app)/ndi/OrgInfoTab.tsx` (`onError` у `<img>`)
**Severity:** LOW
**Категорія:** frontend

**Опис:** `onError` ховав `<img>` і показував заглушку прямою правкою `style.display` у DOM. React цих стилів
не контролює (у `<img>` немає `style`, у заглушки — та сама `display:'none'`, поки `logoSrc` істинний),
тож після «Замінити логотип» мінявся лише `src`: нова картинка завантажувалась (`naturalWidth > 0`),
але лишалась `display:none`, а поверх неї — «Немає логотипу», до перезавантаження сторінки.
Відтворено в браузері: збережений логотип із 403 сховища → завантаження нового PNG → `img display:none`, заглушка `flex`.
**Статус:** [x] виправлено — невдала адреса тримається в стані (`failedLogoSrc`), `logoSrc` для неї `null`,
відображення повністю керує React. Кейс у `OrgInfoTab.test.tsx` (на старому компоненті падає) + кейс
«`javascript:` → без `<img>` і лайтбокса, Видалити шле null». Наживо після фіксу: нова картинка видима, лайтбокс і Escape працюють.

## Bug #953 — [LOW] Публічний кошторис ставить `orgLogoUrl` у `<img src>` без перевірки схеми

**Файл:** `apps/web/src/app/estimate/[token]/EstimateClient.tsx`
**Severity:** LOW
**Категорія:** security (consistency з `ad0468be`)

**Опис:** `ad0468be` пропускає логотип у НДІ лише через `safeImageSrc` (вільний рядок, CodeQL
js/xss-through-dom), але той самий `logoUrl` приходить на публічну сторінку кошторису (`orgLogoUrl` з
`work-order-share`) і йде в `src` як є — `PATCH /settings/org-info` приймає будь-який рядок (`javascript:alert(1)` → 200).
**Статус:** [x] виправлено — `safeImageSrc(data.orgLogoUrl)`; небезпечна схема → логотипа немає. `tsc` web, E2E `estimate-share.spec.ts` зелені.

**Не баги цих комітів, для власника:** (1) `UpsertFiscalDto.apiUrl` та ін. — `@IsString()` без перевірки URL:
модалка провайдера зберігає `apiUrl: "будь-що"` (200) — суміжне з TECH-DEBT §19.5; (2) мережева помилка
`fiscal/verify` повертається англійською (`"fetch failed"`) — до цих комітів так само.

## Session 2026-10-23 — QA `801d8ab1` + `3d55af2d` (змінено адресу API провайдера → збережені ключі скидаються; legacy-ключ лише на свою адресу) (tester, наживо через API :3000 і браузер :3001, тимчасова філія)

Перевірено наживо: `upsertConfig` для FISCAL / PAYMENT / BANK / DELIVERY (типова адреса → креди; чужа без
кредів → `hasCredentials:false`; чужа з кредами → true; та сама з `/`, `//` і пробілами → креди лишаються);
`PATCH /settings/branch` (нова `checkboxApiUrl` без ключа → `fiscal/verify` «Не вказано ліцензійний ключ»,
нова `monobankApiUrl` → `hasMonobankToken:false`, у `audit_events.diff` — `null`, при встановленні — `***`;
та сама адреса з `/` → ключі лишаються); `resolveActive` через відкриття касової зміни (чужа адреса конфіга
→ 400 «Фіскалізацію не налаштовано», адреса legacy з `/` → спроба на legacy-хост `.invalid`); модалка кредів
(підказка, «Зберегти» вимкнено до обовʼязкових полів, ID каси / ID рахунку mono не вимагаються, Escape закриває).

## Bug #954 — [MEDIUM] Ctrl+Enter у модалці кредів провайдера зберігає повз вимкнену кнопку і стирає ключі

**Файл:** `apps/web/src/app/(app)/settings/ProviderRegistryPanel.tsx` (`saveCreds`, `Modal onSubmit`)
**Severity:** MEDIUM
**Категорія:** frontend

**Опис:** `801d8ab1` вимикає «Зберегти» й «Перевірити», доки після зміни адреси API не введено ключі заново.
Але `Modal` має `onSubmit={() => void saveCreds()}`, а Ctrl+Enter модалки кличе його без огляду на
`disabled` кнопки, і `saveCreds` `credsReady` не перевіряв. Відтворено в браузері: Вчасно.Каса з
токеном → змінити адресу → Ctrl+Enter з порожнім токеном → «Налаштування збережено», `hasCredentials:false`.
**Очікувана поведінка:** без обовʼязкових полів зі зміненою адресою збереження не відбувається ні кнопкою, ні Ctrl+Enter.
**Статус:** [x] виправлено — `saveCreds` повертається, якщо `!credsReady || savingCreds`. Кейс у
`FiscalTab.test.tsx` (Ctrl+Enter без ключів PATCH не шле; контроль — з ключами шле), на старому коді падає.
Наживо після фіксу: Ctrl+Enter зі зміненою адресою — креди лишились; з введеним токеном — зберігає.

## Bug #955 — [MEDIUM] `resolveActive`: конфіг з `apiUrl: ""` відправляє legacy-ключ на типову адресу провайдера

**Файл:** `apps/api/src/modules/payments/provider-config.service.ts` (`resolveActive`, legacy-fallback)
**Severity:** MEDIUM
**Категорія:** security (правило власника 2026-10-23, TECH-DEBT §19.6)

**Опис:** `3d55af2d` пускає legacy-ключ BranchSettings лише на його адресу: `if (cfg.apiUrl && !sameApiUrl(…)) return null`
і далі `apiUrl: cfg.apiUrl ?? legacy.apiUrl`. Для `apiUrl: ""` (PATCH конфіга напряму — DTO приймає порожній
рядок і зберігає його як є) перевірку пропущено, а `"" ?? legacy` дає `""`, і провайдер бере свою ТИПОВУ адресу.
Відтворено: legacy-ключ із `checkboxApiUrl=https://legacy.invalid`, конфіг checkbox без кредів з `apiUrl:""` →
`POST /cash-shifts/open` → `integration_logs`: `signIn` «Checkbox: неавторизовано» (запит пішов на api.checkbox.ua,
фейковий ключ), а не на legacy-адресу.
**Очікувана поведінка:** порожня адреса ≡ null (як у `sameApiUrl`) → legacy-ключ на legacy-адресу.
**Статус:** [x] виправлено — `cfgUrl = cfg.apiUrl?.trim() ? cfg.apiUrl : null`. Кейс у
`provider-config.service.spec.ts` (мутація `cfg.apiUrl ?? legacy` → падає). Наживо після фіксу: `signIn` — «fetch failed» на `legacy.invalid`.

**Не баги цих комітів, для власника:** (1) `POST /cash-shifts/open` при мережевій помилці провайдера віддає
500 «Внутрішня помилка сервера» замість зрозумілої відповіді; (2) «Перевірити» в модалці з уже збереженими
кредами й порожніми полями активне, але `verify` (за кодом контролерів) бере лише креди із запиту — результат «не дійсні» без вводу (наживо не перевірено);
(3) `fiscal/verify` повертає `"fetch failed"` англійською (вже записано в сесії Bug #951–953).

## Session 2026-10-23 — QA довідника марок і моделей авто `c8414df9..6beb689a` (tester, наживо через власний API :3020 і web :3022, дані «000 E2E …»)

Перевірено наживо й без знахідок: злиття марок зі збігом ключів моделей (авто переходять на модель-близнюк
цілі), злиття в ціль із видаленою моделлю-близнюком (вона оживає, авто — на ній), видалена модель джерела
переходить до цілі видаленою; перейменування марки й моделі в ключ видаленої — 409 «є серед видалених»;
видалення марки з моделями без авто — моделі видаляються разом, відновлення марки повертає лише їх;
відновлення моделі й створення моделі в видаленій марці — 400; відновлення авто видаленої марки — 400
(BR-VEH-014); злиття з собою, у видалену ціль, моделі в іншу марку — 400/404. Гонки: 12 пар «створення
авто ‖ видалення марки» — жодного разу обидва успішні; 8 пар «зміна марки авто ‖ злиття цієї марки» —
авто завжди на живій цілі. Знімок назви після перейменування — у картці авто й наряду (читається з авто
на льоту: PDF, календар, гарантії, нагадування — так само; знімок у відомості зарплати — свідома історія).
Через інтерфейс: створення авто вибором марки й моделі; зміна марки скидає модель, після спроби
зберегти — «Вкажіть модель»; перейменування у вкладці → нова назва в картці авто й наряду; злиття через
«Злити в…» (Escape на підтвердженні закриває лише підтвердження); приймальник не бачить видалення,
злиття, відновлення; механік обирає марку у формі авто (довідник читається), сторінка контрагентів — 403.

## Bug #956 — [MEDIUM] Dev/CI seed сіє одну марку (Toyota) замість стартового списку BR-VEH-012

**Файл:** `packages/database/prisma/seed.ts:438`
**Severity:** MEDIUM (`T1.1-080`: набір довідника в `seed.ts` розійшовся з `setup.service.ts`)
**Категорія:** business-logic (засів довідника)

**Опис:** Стартовий список марок сіють `SetupService` (нова організація) і міграція (наявні організації на
момент міграції). У CI і на свіжій dev-базі міграції йдуть на порожню базу (організацій ще немає), а
організацію створює `seed.ts` — і він сіяв лише Toyota/Camry. Наживо: свіжа база `sto_erp_tst_seed`,
`prisma migrate deploy` + `seed-catalog.ts` + `seed.ts` (кроки CI) → `vehicle_makes` = **1** рядок.
Імпорт `DEFAULT_VEHICLE_MAKES` у seed неможливий без порушення меж пакета: `packages/database` має
`rootDir: "."` — імпорт `apps/api/...` дає TS6059 у `tsc --noEmit` пакета (перевірено), пакет нижчого
шару не може залежати від застосунку, а `@sto/shared` у CI збирається ПІСЛЯ кроку seed.
**Очікувана поведінка:** dev/CI-організація має той самий стартовий список, що й організація з `/setup`.
**Фактична поведінка:** одна марка; E2E та ручні перевірки на CI-базі бачать не той довідник, що клієнт.
**Статус:** [x] виправлено — `seed.ts` сіє список із `packages/database/prisma/seed-vehicle-makes.ts`
(`createMany`, `skipDuplicates`: наявні й видалені власником марки не чіпаються). Наживо: свіжа база, кроки
CI, seed двічі → 58 марок, Toyota/Camry seed-авто — на марці зі списку. Сторож:
`vehicle-make-defaults.spec.ts` «dev/CI seed сіє ті самі марки…» звіряє назви seed-списку з
`DEFAULT_VEHICLE_MAKES` і що `seed.ts` сіє саме його; мутації (прибрати марку зі списку; сіяти порожній
масив) — червоний.

## Bug #957 — [MEDIUM] Вкладка «Марки авто» показує застарілу кількість авто після запису авто у вебі

**Файл:** `apps/web/src/hooks/api/useVehicleMakes.ts:34`
**Severity:** MEDIUM (на цю цифру спирається рішення видалити чи злити марку; `T1.3-012`)
**Категорія:** frontend (кеш після дії)

**Опис:** Список марок кешується на клієнті 5 хв (`REFERENCE_STALE_MS`) під тим самим ключем, що й у формі
авто. Запис авто (форма `/vehicles/new`, картка авто, `CounterpartyEditModal`, майстер календаря) кеш не
скидає — на сервері Redis скидається, а на клієнті ні. Наживо (клієнтська навігація, як через меню):
вкладка показала «Авто: 0» у новій марці → створено авто цієї марки → назад у вкладку: «0», сервер
віддає 1. Підтвердження злиття пише «(0) авто перейдуть», видалення несподівано дає 400.
**Очікувана поведінка:** вкладка показує актуальну кількість авто й моделей щоразу, як її відкривають.
**Фактична поведінка:** до 5 хв показує цифру з кешу форми авто.
**Статус:** [x] виправлено — `useVehicleMakes` / `useVehicleModels` приймають `{ fresh }`; вкладка
перечитує обидва списки при кожному відкритті (форми лишають 5-хв кеш). Наживо той самий сценарій: «1»,
як і сервер. Тест: `VehicleMakesTab.test.tsx` «кількість авто — свіжа при кожному відкритті…»; мутації
(прибрати `fresh` у марок; у моделей) — червоний.

## Bug #958 — [LOW] Збій завантаження марок чи моделей у формі авто — порожній список без пояснення

**Файл:** `apps/web/src/components/ui/VehicleMakeModelFields.tsx:66`
**Severity:** LOW (`T1.3-004`, клас Bug #858: обов'язкове поле годує запит, що мовчки впав)
**Категорія:** frontend (стан помилки)

**Опис:** Марка й модель — обов'язкові поля, і їх можна лише обрати. Якщо `GET /vehicle-makes` чи
`GET /vehicle-makes/:id/models` впав, поле показує лише «Оберіть марку» / «Оберіть модель»: обирати
нема з чого, про збій ані слова, а підказка «моделей ще немає» теж не з'являється (вона лише для
успішної порожньої відповіді).
**Очікувана поведінка:** збій завантаження — текст помилки під полем.
**Фактична поведінка:** порожній список без пояснення; «Зберегти» дає «Вкажіть марку».
**Статус:** [x] виправлено — під полями «Не вдалося завантажити марки» / «…моделі цієї марки» з кнопкою
«Повторити» (перечитує той запит, що впав). Наживо (відповідь 500 на `/vehicle-makes`): текст і
«Повторити» → список марок, текст зник. Тести: `VehicleMakeModelFields.test.tsx` — два кейси; мутація
(не показувати текст) — обидва червоні.

## Session 2026-10-23 — QA BR-CASH-027 «зміна фіскальної каси своя в кожної каси» `28ae9d7b..252b3788` (tester, unit + contract; наживо зміну не відкрити — у dev-базі немає ПРРО і фейка Checkbox)

## Bug #959 — [HIGH] Видалити фіскальну касу чи зняти з неї «фіскальна» можна при відкритій зміні — зміна лишається відкритою, закрити її з UI нічим

**Файл:** `apps/api/src/modules/cash-registers/cash-registers.service.ts:118` (`update`), `:197` (`remove`)
**Severity:** HIGH (фіскальна зміна без Z-звіту; регресія BR-CASH-027)
**Категорія:** business-logic

**Опис:** До BR-CASH-027 віджет каси питав зміну ФІЛІЇ, тож OPEN-зміну видаленої каси показував віджет
будь-якої іншої фіскальної каси філії, і її можна було закрити. Тепер віджет питає зміну саме вибраної
каси (`getCurrent` з касою: видалена → 404), а для нефіскальної каси взагалі не питає. Видалення каси
(`DELETE /cash-registers/:id`) чи `PATCH {isFiscal:false}` при відкритій зміні не перевіряють зміну:
вона лишається OPEN без жодного місця в UI, де її закрити (Z-звіт не робиться), а чеки оплат без каси
(картка, QR) обробник далі пробиває в неї (режим філії бачить будь-яку OPEN-зміну філії).
**Очікувана поведінка:** касу з відкритою зміною не можна видалити й не можна зробити нефіскальною — 400
«Спершу закрийте зміну каси (Z-звіт)».
**Фактична поведінка:** 200/204, зміна-сирота OPEN.
**Статус:** [x] виправлено — `CashRegistersService.assertNoOpenShift` у `remove` і в `update` при знятті
«фіскальна» (нове правило BR-CASH-028, текст `err.cashRegister.shiftOpen` uk/en; переведення в іншу філію
лишилось дозволеним). Тест: `cash-registers.open-shift-guard.spec.ts` (5); три мутації — червоні.

## Bug #960 — [MEDIUM] AUTO_OPEN для оплати без каси відкриває зміну на найстарішій касі філії, навіть нефіскальній — віджет її не бачить

**Файл:** `apps/api/src/modules/payments/cash-shift.service.ts:115` (`open` без `cashRegisterId`)
**Severity:** MEDIUM (зміна, яку не закрити з UI; регресія BR-CASH-027)
**Категорія:** business-logic

**Опис:** Обробник черги для оплати карткою/QR у режимі AUTO_OPEN кличе `open(org, філія)` без каси;
`open` бере найстарішу касу філії без огляду на `isFiscal`. Якщо найстаріша — нефіскальна (звичайна
готівкова каса, створена першою), зміна відкривається на ній. Віджет вкладки «Операції» показується
лише фіскальній касі й питає зміну саме цієї каси — цю зміну не видно ніде, закрити (Z-звіт) нічим,
а фіскальна каса показує «Зміну закрито»; відкриття там — друга зміна того самого ПРРО.
**Очікувана поведінка:** без явної каси зміна відкривається на найстарішій ФІСКАЛЬНІЙ касі філії
(фіскальних немає — як раніше, найстаріша будь-яка).
**Фактична поведінка:** на найстарішій будь-якій касі.
**Статус:** [x] виправлено — `open()` без каси: `orderBy: [{ isFiscal: 'desc' }, { createdAt: 'asc' }]`.
Тести: `cash-shift.per-register.spec.ts` «без каси — найстаріша фіскальна…» і «…без фіскальних кас — як
раніше» (фейкова Prisma тепер виконує `orderBy`); мутація (лише `createdAt`) — червоний.

## Bug #961 — [LOW] `POST /cash-shifts/open` з чужою чи невідомою касою — 400 «Немає каси для цієї філії» замість 404 «Касу не знайдено»

**Файл:** `apps/api/src/modules/payments/cash-shift.service.ts:125`
**Severity:** LOW
**Категорія:** api-contract

**Опис:** Для тієї самої каси (іншої організації / філії / видаленої) `GET /cash-shifts/current` дає 404
«Касу не знайдено», а `POST /cash-shifts/open` — 400 «Немає каси для цієї філії», хоча каси у філії є.
**Очікувана поведінка:** з явним `cashRegisterId`, якого немає у філії, — 404 «Касу не знайдено» (uk/en
з каталогу); «Немає каси для цієї філії» — лише коли касу не вказано й у філії немає жодної.
**Фактична поведінка:** 400 з оманливим текстом.
**Статус:** [x] виправлено — явна каса, якої немає → `NotFoundException(err.cashRegister.notFound)`, ПРРО не
кличемо. Тест: `cash-shift.per-register.spec.ts` «явна каса іншої філії / організації / видалена → 404»;
мутація — червоний.

## Bug #962 — [LOW] Віджет зміни на збій запиту показує «Зміну закрито» і кнопку «Відкрити зміну»

**Файл:** `apps/web/src/app/(app)/cash/CashOperationsTab.tsx:288`
**Severity:** LOW (`T1.3-004`: помилка ≠ порожній стан)
**Категорія:** frontend (стан помилки)

**Опис:** З BR-CASH-027 у запиту стану є новий шлях відмови — 404, коли каса вже в іншій філії (список кас
застарів). Будь-яка відмова (404, 500, мережа) дає `shift = undefined`, і віджет малює «Зміну закрито —
операції з готівкою недоступні» з кнопкою «Відкрити зміну», хоча зміна може бути відкрита; натиск дає
«Зміна вже відкрита».
**Очікувана поведінка:** «Не вдалося дізнатися стан зміни» з кнопкою «Повторити».
**Фактична поведінка:** хибне «Зміну закрито».
**Статус:** [x] виправлено — гілка `isError` у віджеті: «Не вдалося дізнатися стан зміни» (`role="alert"`) і
«Повторити» (`refetch`); операції лишаються заблокованими. Ключ `operations.shiftLoadError` uk/en. Тест:
`CashPage.test.tsx` «стан зміни не завантажився…»; мутація — червоний.

### Питання власнику (поведінку не змінено)

1. **Дві фіскальні каси філії на одному провайдері.** Креди ПРРО (`licenseKey`, `pinCode`) — у конфігу
   провайдера ФІЛІЇ; `CashRegister.providerCashRegisterId` зберігається, але в `signIn`/`openShift` не
   йде. Дві каси з тим самим `fiscalProvider` відкривають зміну на ОДНОМУ ПРРО: друга `open()` або отримає
   відмову Checkbox «зміна вже відкрита», або дві локальні зміни посилатимуться на одну зміну ПРРО, і
   Z-звіт однієї закриє обидві. Чи мають каси мати окремі ліцензії ПРРО (креди на касі)?
2. **Провайдер каси проти активного провайдера філії в обробнику.** Для оплати через фіскальну касу
   обробник бере режим (`shiftMode`) і «чи налаштовано» з АКТИВНОГО провайдера філії (`resolveActive`),
   а `open()`/`ensureToken` — з провайдера, до якого прив'язана каса (`resolveByCode`, без огляду на
   `enabled`). Каса, прив'язана до неактивного провайдера: AUTO_OPEN/MANUAL — від чужого конфіга; філія без
   активного провайдера — чек SKIPPED, хоча відкрити зміну касі можна. `resolveActiveForRegister` для
   цього написано (a11f6e01), але не викликається. Що має вирішувати — каса чи філія?
3. **Закриття зміни з чеками в черзі.** `close()` робить Z-звіт, навіть коли в каси є QUEUED-чеки
   (лічильник «чеків очікує» віджет показує). Готівку прийнято в цій зміні, а чек піде в наступну.
   Блокувати закриття, попереджати чи лишити?
4. **«Чеків очікує» для оплат карткою/QR.** У режимі каси лічильник — лише оплати цієї каси. Оплати без
   каси, що чекають зміни філії, віджет більше не показує ніде (раніше — у режимі філії). Показувати
   їх на кожній фіскальній касі філії?
5. **Явне відкриття зміни на НЕфіскальній касі** (`POST /cash-shifts/open?cashRegisterId=<нефіскальна>`)
   приймається; UI так не робить. Відмовляти 400?

---

## Session 2026-10-24 — bug hunt batch 1 (191fb4b6..d6a86889)

Перевірено 10 фіксів batch 1 за чеклістом sto-tester для api (§1.1/§1.2/§1.4/§1.5).
Підтверджено коректними: item 1 (NP polling — порядок id кроків, resumeLiveChain), item 2
(акт↔скасування наряду — порядок блокувань «наряд→акт» однаковий у create/sign/cancel; CAS;
SIGNED-акт при cancel лишається), item 3 (unknown lineId → 400; soft-deleted/чужий рядок теж),
item 4 (allowlist значень фільтра — об'єкт/масив у скаляр → 400), item 6 (followup 09:00 Kyiv
DST-aware; межа опівночі й день переходу DST — зсув стабільний, бо перехід ~01:00 UTC), item 8
(шифрування {set}/nested/*AndReturn; {set:null} очищає; read-side top-level-only — у коді немає
читання секрету через include батька, тож не експлуатується), item 9 (amountBase overflow, зокрема
-1e30 і amount*rate), item 10 (currencyId перевизначається; джерело завжди має non-null currencyId —
guard недосяжний на валідних чернетках).

## Bug #963 — [MEDIUM] `GET /payments?page=abc` / `?limit=xyz` → HTTP 500 (NaN у skip/take)

**Файл:** `apps/api/src/modules/payments/payments.service.ts:131-133,179`
**Severity:** MEDIUM (T1.2-003, клас Bug #764: NaN у Prisma skip/take = 500 замість 4xx/дефолт)
**Категорія:** business-logic / api-quality

**Опис:** Item 5 (BR-PAY-025) ввів `PaymentsListQueryDto`, де `page`/`limit` — `@IsString()` без
перевірки «це число». Контролер робить `+page`/`+limit`, тож `?page=abc` → `NaN`. У сервісі клемп
`Math.min(Math.max(opts.limit ?? 20, 1), 200)` та `Math.max(opts.page ?? 1, 1)` НЕ захищають від
NaN: `Math.max(NaN,1)=NaN`, `Math.min(NaN,200)=NaN` → `safeLimit=NaN`, `safePage=NaN`,
`skip=(NaN-1)*NaN=NaN` → `prisma.payment.findMany({ skip: NaN, take: NaN })` → `PrismaClientValidationError`
→ HTTP 500. `?? 20` спрацьовує лише на `undefined`, а не на `NaN` (NaN — не undefined).
Дефект пре-існував до batch, але лежить рівно в тій ланці, яку item 5 узявся загартувати
(«кожен параметр — коректний»), тож закриваємо тут.

**Очікувана поведінка:** нечислові / нескінченні `page`/`limit` → дефолт (page 1, limit 20), 200.
**Фактична поведінка:** 500 `numeric...`/`PrismaClientValidationError`.
**Статус:** [x] виправлено — у `findAll` `page`/`limit` проходять `Number.isFinite`-guard перед
клемпом (NaN/±Infinity → дефолт). Регресійний тест у `payments.list-query.contract.spec.ts`:
`?page=abc`, `?limit=xyz`, `?page=1e999` → 200 з page 1/limit 20. Мутація (прибрати guard) → 500.

---

## Session 2026-10-24 — security bug hunt: SSRF block stage 1 (BR-SEC-SSRF, range c687b0c6..47bcb2e9)

Ціль: `validatePublicUrlResolved` (DNS-resolved SSRF layer) + wiring у 7 провайдер-клієнтів,
webhooks (save+delivery) і два save-шляхи (provider-config.upsertConfig, settings.updateBranchSettings).
Перевірено атакувальними векторами через throwaway-спек (видалено). Код визнано коректним — exploitable
діри немає; знайдено одну прогалину покриття й дві owner-questions.

## Bug #964 — [MEDIUM] Немає прямого unit-тесту на `validatePublicUrlResolved` (resolved SSRF layer)

**Файл:** `apps/api/src/common/utils/url-guard.spec.ts` (тест); SUT — `url-guard.ts:148-168`
**Severity:** MEDIUM (клас «відсутній тест критичної security-гілки»)
**Категорія:** test-coverage / security

**Опис:** `url-guard.spec.ts` до цієї сесії тестував ЛИШЕ `validatePublicUrl` (літеральний шар).
Новий і найкритичніший код блоку — `validatePublicUrlResolved` (резолвить ім'я й ганяє КОЖНУ
A/AAAA-адресу через блок-лист) — мав покриття лише непряме, через модульні спеки з фейком на ОДНУ
адресу. Головний захист від DNS-rebinding — цикл `for (const a of addresses)`, що блокує, якщо
БУДЬ-ЯКА адреса приватна (у т.ч. mixed public+private) — не був закріплений жодним прямим тестом.
Поведінка коректна (підтверджено атакувальним прогоном), але не застрахована від регресії: «оптимізація»
циклу на перевірку лише першої адреси тихо відкриває bypass для multi-record хостів і не впала б у жодному
наявному тесті.

**Очікувана поведінка:** mixed public+private → block; приватна не-перша адреса → block; IP-літерал →
без DNS-виклику; збій lookup → null (allow, свідомо); поганий scheme → block без DNS.
**Фактична поведінка:** всі перелічені гілки працюють, але без регресійного guard.
**Статус:** [x] виправлено — у `url-guard.spec.ts` додано блок `validatePublicUrlResolved — DNS-resolved
SSRF layer (BR-SEC-SSRF)` (11 кейсів через фейкові HostLookup): public→allow, rebinding→block (loopback/
metadata/ULA/link-local), mixed public+private→block, приватна не-перша→block, IP-літерал→без lookup,
збій lookup→null, scheme→block без lookup. **Мутація підтверджена:** `break;` після першої адреси у циклі
(re-open rebinding для multi-record) → падають кейси «mixed» і «private NOT first». tsc 0, 72/72 green.

### Owner-question OQ-SSRF-1 — NAT64 (`64:ff9b::/96`) та 6to4 не блокуються

`validatePublicUrl('http://[64:ff9b::7f00:1]/')` (NAT64-вкладення 127.0.0.1, RFC 6052) і
`[2002:7f00:1::]` (6to4) повертають null (allow). Embedded-IPv4 regex ловить лише `::`/`::ffff:`/
`::ffff:0:`-префікси. Реальна експлуатація вимагає NAT64/6to4-шлюзу в мережі СТО (on-prem, зазвичай
відсутній), і DNS атакувальника не поверне `64:ff9b::` без його ж NAT64-інфраструктури. Поведінку НЕ
змінював. Питання власнику: додавати блок NAT64/6to4 як defense-in-depth чи лишити як свідому прогалину?

**Рішення власника 2026-10-24: лишити як є.**

### Owner-question OQ-SSRF-2 — `validatePublicUrlResolved` повертає null (allow) при збої DNS lookup

Рядок `catch { return null; }` (url-guard.ts:159-161): якщо ім'я не резолвиться — перевірка пропускає,
покладаючись на те, що сам `fetch` упаде з ENOTFOUND. Теоретично атакувальник, що КОНТРОЛЮЄ резолвер і
може зробити lookup керовано-невдалим, обходить guard — але тоді fetch теж не з'єднається, тож цінності
для SSRF немає (запит нікуди не йде). Документовано в коді як свідомий вибір. Поведінку НЕ змінював.
Питання власнику: лишити allow-on-failure (поточне) чи перейти на fail-closed (block при будь-якому збої
резолву)?

**Рішення власника 2026-10-24: лишити як є.**

---

## Session 2026-10-24 — security block Stage 2 (closed-by-default global JwtAuthGuard), range 4f453221..ad5d28e4

Bug hunt + required client fix on the "closed-by-default" authz block (BR-SEC-AUTHZ).
Backend changes (global JwtAuthGuard + @Public allowlist, contract spec) audited — no bug found,
closed-by-default verified at runtime (scratch unguarded controller → 401). One required client
fix applied: concurrent /auth/refresh dedup (now that refresh is rate-limited 30/min).

## Bug #965 — [HIGH] Паралельні 401 → N одночасних POST /auth/refresh → 429 → примусовий logout

**Файл:** `apps/web/src/lib/api-client.ts:71` (`tryRefresh`), викликається з рядків ~144/196/239
**Severity:** HIGH
**Категорія:** frontend / security

**Опис:** `tryRefresh()` викликається з трьох місць (`apiFetch`, `apiBlobFetch`,
`apiMultipartFetch`) без спільного in-flight promise. Коли access-токен протух, сплеск
одночасних 401 (кілька TanStack-запитів перезапускаються разом) → кожен шле власний
POST /auth/refresh. Після Stage 2 `/auth/refresh` більше не `@SkipThrottle`, а має явний ліміт
30/хв (`auth.controller.ts`). Сплеск може перевищити ліміт → 429 → `tryRefresh` повертає null →
`clearToken()` + redirect `/login` посеред сесії.
**Очікувана поведінка:** на один burst протермінування — рівно ОДИН мережевий refresh; усі
паралельні виклики чекають той самий promise і отримують той самий новий токен.
**Фактична поведінка:** N паралельних POST /auth/refresh (підтверджено мутацією: без дедупу
асерція «refresh рівно раз» дає 3 замість 1).
**Фікс:** module-level `refreshInFlight` promise (дзеркалить GET-dedup патерн ~рядок 90-96):
перший виклик стартує POST, решта awaitять той самий promise; очищається у `.finally()` після
settle (успіх чи помилка), тож наступне протермінування стартує свіжий refresh.
**Тест (mutation-checked):** `apps/web/src/lib/api-client.test.ts` — два кейси: (1) 3 паралельні
`apiFetch` з 401 → рівно 1 POST /auth/refresh, усі 3 отримують дані, токен у сесії оновлено;
(2) два 401 у різний час → два окремі refresh-и (in-flight очищено). Мутація (прибрати
`if (refreshInFlight) return refreshInFlight;`) валить кейс (1): `count401()` 1 → 3.
**Статус:** [x] виправлено

## Session 2026-10-24 (b) — регресія security Stage 2: 429 на /auth/refresh вивалює щойно залогінену сесію (sto-tester)

### Bug #966 — [HIGH, ✅ ВИПРАВЛЕНО 2026-10-24] throttle на /auth/refresh (Stage 2) + клієнт, що виходить з сесії на БУДЬ-ЯКИЙ не-OK refresh → користувача, який щойно увійшов, кидає на /login; у E2E — 4 рольові спеки

**Де:**

- Корінь регресії — `apps/api/src/auth/auth.controller.ts`: `@Post('refresh')` у Stage 2
  втратив `@SkipThrottle()`, натомість `@Throttle({ limit: 30, ttl: 60_000 })` (per-IP).
- Дефект застосунку — `apps/web/src/lib/auth/context.tsx` (`refreshToken`, фоновий refresh-on-mount)
  і `apps/web/src/lib/api-client.ts` (`doRefresh`/401-обробники × 3).
- Прогалина E2E-харнеса — чотири копії `loginAs` у `e2e/{calendar-owner-decisions,purchase-lists,
purchase-storekeeper-suppliers,work-order-lookups-roles}.spec.ts`.

**Severity:** HIGH (справжній auth-дефект: користувач, який щойно увійшов і має валідний
access-токен, вилітає на /login через тимчасовий 429; у CI — 4 падіння E2E, що маскують справжню причину).
**Категорія:** security / frontend / test-coverage

**Діагноз (з мережевими доказами, власний API :3010 + web :3012 зі збірки поточного HEAD):**

1. `POST /auth/login` → 200, ставить `sto_refresh` cookie (`SameSite=Strict`, `path=/api/v1/auth`).
   Дата-запити з валідним токеном через глобальний `JwtAuthGuard` → 200; без токена → 401.
   Отже гіпотеза «guard 401-ить роут, який UI смикає одразу після логіну» — ВІДКИНУТА.
2. `POST /auth/refresh` 40× з одного IP → перші ~30 = 200, далі `429` (ліміт 30/хв). До Stage 2
   роут був `@SkipThrottle()` → необмежений → 429 неможливий. Це і є зміна поведінки.
3. Ланцюг bounce: `loginAs` (свіжий контекст, форм-логін) → навігація `goto('/work-orders')` →
   AuthProvider ПЕРЕмонтовується → на mount (токен у sessionStorage, але БЕЗ `sto_e2e_skip_refresh`,
   бо `loginAs` його не ставив) викликає `refreshToken()` → у кількапотоковому прогоні спільний
   per-IP bucket на refresh вичерпано → `429` → `refreshToken` повертав `false` (трактував 429 як 401) → `sessionStorage.removeItem` + `dispatch(LOGOUT)` → `employee=null` → TopShell/`useRequireAuth`
   роблять `router.replace('/login')`. Знімок сторінки показував форму логіну з placeholder
   `admin@sto.local` — саме це бачив CI.

**Очікувана поведінка:** тимчасовий `429` на фоновому refresh НЕ означає мертву сесію. Доки є
валідний access-токен + кешований employee — сесія жива, її не можна гасити; вихід лише на
справжній `401` (недійсна/протермінована сесія).
**Фактична поведінка (до фіксу):** `!res.ok` трактувався однаково для 401 і 429 → примусовий logout.

**Фікс (у ПРАВИЛЬНОМУ шарі — і застосунок, і харнес):**

- **Застосунок (первинний):**
  - `context.tsx refreshToken()`: на `res.status === 429`, якщо в сесії ще є токен + кешований
    employee — повертає `true` (сесія жива), НЕ гасить стан. Інакше (нема на що спертись) — як раніше.
  - `api-client.ts`: `doRefresh` на 429 повертає сентинел `THROTTLED`; усі три 401-обробники
    (`_apiFetch`/`apiBlobFetch`/`apiMultipartFetch`) на `THROTTLED` кидають тимчасову помилку
    «Сервіс тимчасово перевантажений…» (TanStack Query повторить) замість `clearToken()`+redirect.
- **Харнес (вторинний, усуває сам сплеск):** спільний `loginViaForm(browser, login)` у `e2e/fixtures.ts`
  дзеркалить `setup-auth.ts` — після форм-логіну ставить `sto_e2e_skip_refresh`(+`sto_e2e_disable_devtools`,
  дзеркало токена), тож ad-hoc контексти поводяться як справжній застосунок для щойно залогіненого
  користувача й не роблять refresh-on-mount. Усі 4 спеки тепер кличуть цей хелпер (замість 4 копій).

**Тести (mutation-checked):**

- `apps/web/src/lib/auth/context.test.tsx` — (1) mount-refresh 429 → employee лишається, токен на
  місці; (2) контроль: 401 → LOGOUT, токен стерто. Мутація (прибрати гілку `res.status === 429`)
  валить кейс (1).
- `apps/web/src/lib/api-client.test.ts` — 401→refresh 429 → кидає тимчасову помилку, токен
  лишається, редіректу на /login немає. Мутація (прибрати гілку `THROTTLED`) валить кейс (Symbol
  тече у retry-гілку).

**E2E (власні сервери, `--retries=0`):** 4 раніше-червоні спеки + їхні сусіди — **17/17 passed**
(`--workers=2`, CI-парність). verdict.sh: ЧИСТО.

**Бонус:** `e2e/supplier-api.spec.ts` — `ARTICLE` sku зроблено унікальним (`OC 90 ${uid}`) замість
фіксованого «OC 90», що після першого прогону лишався soft-deleted і давав 409 (самоізоляція тесту).

**Статус:** [x] виправлено

## Session 2026-10-24 — share perimeter + money/overflow hunt (sto-tester, діапазон 4f69e769..17db4a45)

> Полювання на money + публічний share-периметр після M3 (стелі сум/кількостей, BR-FIN-001
> `assertMoneyFits`, share-token TTL/revoke). Share-периметр і повнота стель — підтверджено
> безпечними (деталі у звіті). Знайдено три діри переповнення `Decimal(12,2)`, усі того самого
> класу, що BR-FIN-001: безіменна 500 `numeric field overflow` замість 400 з назвою поля.

### Bug #969 — [HIGH] Рядок рахунку: `assertMoneyFits` стереже ЧИСТУ суму, а в колонку лягає сума З ПДВ — одного рядка на межі стелі досить для 500

**Файл:** `apps/api/src/modules/invoices/invoices.service.ts:845,905`
**Severity:** HIGH
**Категорія:** business-logic / overflow

**Опис:** `assertMoneyFits(dto.quantity * dto.unitPrice, …)` перевіряє ЧИСТИЙ добуток (net), але
`manualLineVat` у режимі `EXCLUSIVE` («ПДВ зверху») рахує `priceWithVat = net × (1 + vatRate/100)`,
і саме `priceWithVat` пишеться в колонку `InvoiceLine.priceWithVat Decimal(12,2)`. Якщо net рівно
на межі (`MONEY_AMOUNT_MAX = 9 999 999 999,99`), то при vatRate 20 `priceWithVat = 1,2e10` >
місткості колонки → `numeric field overflow` на ЄДИНОМУ `invoiceLine.create`/`update`. Гейт
перевіряє менше значення, ніж те, що реально зберігається (коментар у коді каже «priceWith*», але
асерт — на net).
**Очікувана поведінка:** 400 `err.money.lineAmountOverflow` з назвою поля, якщо сума рядка з ПДВ не
вміщується в `Decimal(12,2)`.
**Фактична поведінка:** безіменна 500 `numeric field overflow` (net на межі + ПДВ зверху).
**Статус:** [x] виправлено

### Bug #970 — [MEDIUM] Агрегатні тотали (рахунок `recalcTotals`, наряд `WorkOrderTotalsService.recalc`) пишуть суму рядків у `Decimal(12,2)` без `assertMoneyFits`

**Файл:** `apps/api/src/modules/invoices/invoices.service.ts:1098-1120` · `apps/api/src/modules/work-orders/work-order-totals.service.ts:95-107`
**Severity:** MEDIUM
**Категорія:** business-logic / overflow

**Опис:** Кожен рядок обмежений `MONEY_AMOUNT_MAX`, але СУМА рядків, що лягає в
`totalWithVat`/`amount` (рахунок) і `totalLabor`/`totalParts`/`totalAmount` (наряд) — теж
`Decimal(12,2)` — не перевіряється. Два рядки близько стелі (≈1e10 кожен) → сума ≈2e10 > місткості
колонки → 500 на `recalcTotals`/`recalc`. BR-FIN-001 у дос'є міркує лише про ПОЛЬОВИЙ добуток
рядка, агрегат пропущено.
**Очікувана поведінка:** 400 з назвою поля, якщо агрегатний тотал не вміщується в колонку.
**Фактична поведінка:** безіменна 500 `numeric field overflow`.
**Статус:** [x] виправлено

### Bug #971 — [MEDIUM] `goodFormSchema`: `purchasePrice`/`salePrice` БЕЗ стелі — обидва лягають у `Decimal(12,2)`, 1e30 → 500

**Файл:** `packages/shared/src/schemas/forms/good.schema.ts:21-22`
**Severity:** MEDIUM
**Категорія:** validation / overflow

**Опис:** `purchasePrice`/`salePrice` — `optionalNonNegNumber()` БЕЗ `MONEY_CAP`, тоді як колонки
`Good.purchasePrice Decimal?(12,2)` і `Good.salePrice Decimal(12,2)`. Маршрут `POST/PATCH /goods`
валідує `goodFormSchema` через `ZodValidationPipe`, тож `salePrice: 1e30` проходить Zod → доходить
до Prisma → `numeric field overflow` → безіменна 500. Та сама діра класу BR-FIN-001, яку
закрили для рахунку/наряду/оплати постачальнику, але не для ціни товару (поза діапазоном M3, але
названо в брифі як обов'язкова перевірка).
**Очікувана поведінка:** 400 `v.amountMax` з назвою поля для ціни понад `MONEY_AMOUNT_MAX`.
**Фактична поведінка:** безіменна 500.
**Статус:** [x] виправлено

---

## Session 2026-10-25 — Bug hunt F4 (UoM base-qty) + F6 (invoice CAS paidAmount), діапазон 98ac9adb..HEAD

F4 (BR-INVT-UOMBASE) і F6 (BR-INV-012) перевірені статично + наживо на dev-БД:
обидва фікси коректні, регресій не знайдено. Одна латентна не-регресійна знахідка (передана review).

## Bug #972 — [LOW] PO/StockDocument DTO `coefficient` читає `UnitOfMeasure.coefficient`, а леджер (F4) — `GoodUoM.coefficient`

**Файл:** `apps/api/src/modules/purchase-orders/purchase-orders.service.ts:1305`,
`apps/api/src/modules/stock-documents/stock-documents.service.ts:747`
**Severity:** LOW
**Категорія:** business-logic (display-vs-ledger drift, передує F4, НЕ регресія)

**Опис:** Дисплейне поле `coefficient` у рядку DTO обох агрегатів рахується з базової одиниці
товару (`l.good?.unitOfMeasure?.coefficient` = `UnitOfMeasure.coefficient`). Після F4 рух складу
й алокація конвертують у базові через `GoodUoM.coefficient` за парою (goodId, unitId). Для товару,
де ці два значення розходяться (dev: «000 TST Свічка пак 97196» af5ccc60 — `UnitOfMeasure`=10 проти
`GoodUoM`=4), DTO декларує інший множник, ніж фактично оприбутковується.
**Очікувана поведінка:** дисплейний коефіцієнт = той самий, що у леджері (GoodUoM per good+unit).
**Фактична поведінка:** DTO-коефіцієнт із `UnitOfMeasure`, леджер — із `GoodUoM`; можуть розходитись.
**Пом'якшення (перевірено в коді):** поле `line.coefficient` PO/StockDoc DTO **не рендериться**
жодним веб-компонентом (матчі `coefficient` у web — work-orders parts, catalog/GoodUoMTab,
UnitsTab — інші контексти; картка/модалка прийому PO показує лише `quantity × price`, без coeff).
Тож наживо користувача наразі НЕ збиває — це латентна неузгодженість DTO, не UI-помилка.
**Рішення:** джерело дисплейного coeff НЕ правити без рішення власника (доменне питання —
яка модель коефіцієнта канонічна для товару з альт-одиницею). Зафіксовано для видимості.
**Статус:** [ ] відкритий (свідомо не фіксується — доменне рішення власника)

## Session 2026-10-25 — sto-tester: конструктор звітів після d7d97cdf / e1f1e113

Звірка API з SQL dev-бази (наряди, рахунки, платежі — групування за датою й період; фільтри дати
= ≠ > ≥ < ≤ на `@db.Date` і мітці часу; Партії, Залишки, Рухи, Розрахунки — суми за групами;
склеювання запчастин), експорт CSV/XLSX групового і плоского звіту в браузері, збережений звіт зі
старим фільтром (підмінений список збережених).

## Bug #973 — [HIGH] Фільтр дати «≠» завжди давав 0 рядків

**Файл:** `apps/api/src/modules/report-builder/report-query.builder.ts` (`buildDateCond`, `ne`)
**Severity:** HIGH
**Категорія:** business-logic

**Опис:** `ne` будувався як `{ not: { gte: start, lte: end } }`. Prisma розкладає вкладений `not`
на `NOT(≥ start) AND NOT(≤ end)`, тобто `< start AND > end` — порожня множина. Unit-тест
перевіряв лише форму об'єкта (`ne.not.gte`), тож був зеленим.
**Доказ:** наряди `documentDate ≠ 22.10.2026`: API 0 рядків, SQL `"documentDate" <> '2026-10-22'`
— 553 (321 762,28); те саме для `completedAt` (0 проти 455), платежів `createdAt` (0 проти 1409),
рахунків `dueDate` (0 проти 1766), і разом із періодом 18–24.10 (0 проти 170).
**Очікувана поведінка:** «≠ день» — усі рядки поза цим днем (BR-RPT-025).
**Фактична поведінка:** порожній звіт без помилки.
**Виправлення:** `ne` → `AND: [{ OR: [{ поле: { lt: start } }, { поле: { gt: end } }] }]`; кейс у
`report-query.builder.spec.ts` (мутація до старої форми — червоний). Після фіксу всі 4 сутності
збігаються з SQL.
**Статус:** [x] виправлено

## Bug #974 — [MEDIUM] Збережений фільтр дати «ДД.ММ.РРРР» діяв, а поле дати було порожнім

**Файл:** `apps/web/src/app/(app)/reports/ReportBuilder.tsx` (`FilterZone`, `DatePickerInput`)
**Severity:** MEDIUM
**Категорія:** frontend

**Опис:** бекенд приймає день фільтра і як `ДД.ММ.РРРР` (BR-RPT-025), а `DatePickerInput` показує
лише `РРРР-ММ-ДД`. Збережений звіт `{ field: 'documentDate', op: 'gte', value: '22.10.2026' }`
(збережений до зміни або через API) відкривався з порожнім полем дати, а «Сформувати» віддавав 134
наряди замість 611 — прихований фільтр.
**Очікувана поведінка:** поле дати показує 22.10.2026.
**Виправлення:** `filterDayValue()` у `lib/report-export.ts` (ДД.ММ.РРРР → ISO; інше — порожньо),
FilterZone передає його у вибір дати; кейс у `report-export.test.ts`. Перевірено в браузері.
**Статус:** [x] виправлено

### Знахідки без виправлення (рішення за власником)

- **Платежі: сторновані оплати входять у суму.** Сутність `payment` не відсікає `reversedAt` —
  у dev-базі 113 сторнованих платежів на 34 312,03 грн у «Σ Сума». BR-CASH-024 каже, що сторно не
  входить у суми «сплачено»; у конструкторі є поле «Дата сторнування» (фільтр «порожнє»), тож
  це питання семантики звіту, а не помилка запиту.
- **Залишки: рядки видалених складів і товарів.** `stockItem` не має умови `deletedAt: null` на
  склад/товар (сторінка залишків її має): 29 рядків видалених складів (1 ненульовий) і 61 рядок
  видалених товарів (2 ненульові).
- **Старий збережений фільтр «містить» по даті** — UI показує «містить» і дату порожньою, запуск
  дає 400 «Неприпустиме значення фільтра "Дата"»; після вибору дати — «Недозволений оператор:
  contains» (код оператора англійською). Користувач виправляє зміною оператора; LOW.

## Session 2026-10-25 — sto-tester: SQL-агрегати конструктора (88053532, 551cb3cc, 5f47a22f; база 55f704fb)

Звірено проти незалежного SQL (psql, власні запити з `GROUP BY ROLLUP`): «Партії» склад → товар
(111 рядків груп), «Запчастини» контрагент наряду → товар (15), «Рухи товару» київський день →
склад → тип (281, з них 5023 руху о 00:00–03:00 за Києвом), «Платежі» за 09.10 день → контрагент,
період 1 день на `createdAt` запчастин (3 дні з рухами біля опівночі), плоский режим «Рухів» з усіма
колонками (1653 склеєні рядки, Σ склеєно = 6441, Σ кількість = 1682,93) — усе збіглося. У браузері:
«показано 100 з 102 записів», «Разом 6441 · 1 682,93» = CSV/XLSX, сортування за Σ, «Немає даних» без
фантомного рядка, оператори «порожнє/заповнене» лише для nullable, старий звіт із групуванням за
сумою — зрозуміла 400 у тості, CSV «Наряди»/«Завантаженість»/«Рентабельність» — BOM і кома.

## Bug #975 — [MEDIUM] Збережений звіт із групуванням за полем без `groupable` зберігався і ніколи не запускався

**Файл:** `apps/api/src/modules/report-builder/report-builder.service.ts` (`createSaved`, `updateSaved`)
**Severity:** MEDIUM
**Категорія:** business-logic

**Опис:** 88053532 додав серверну перевірку `groupable` (BR-RPT-002), але лише в `run`. Dry-run
збереження (BR-RPT-018) проганяв тільки `buildQuery`: `POST /reports/builder/saved` з
`groupBy: ['amount']` повертав 201, а кожен запуск — 400 «За полем "Сума" групувати не можна».
**Очікувана поведінка:** невалідний config не зберігається — 400 одразу при збереженні.
**Виправлення:** `dryRun()` = `buildQuery` + `assertGroupable`; кейс у
`report-builder.saved-reports.spec.ts` (мутація: без `assertGroupable` кейс падає). Живий API: 400.
**Статус:** [x] виправлено

## Bug #976 — [LOW] «Містить» трактував `%` і `_` як шаблон: «Спосіб містить a_h» знаходив «cash»

**Файл:** `apps/api/src/modules/report-builder/report-condition.ts` (`scalarCond`, `contains`)
**Severity:** LOW
**Категорія:** business-logic

**Опис:** ні Prisma `contains`, ні ILIKE SQL-агрегатів не екранують символи шаблону LIKE. Живий API:
`contains "%"` → 1456 платежів (усі), `contains "a_h"` → 1022 («cash»), `contains "_"` → 1456. Паритет
двох рендерерів тримався (обидва помилялись однаково), тож інтеграційний тест цього не бачив.
**Очікувана поведінка:** текст шукається буквально.
**Виправлення:** `escapeLike()` в єдиному місці умов — діє на обидва рендерери; кейс у
`report-query.builder.spec.ts`. Після фіксу живий API: `a_h` → 0, `_` → 374 (лише значення з «_»),
`bank_` → 68, детальні рядки Prisma = кількості груп SQL; паритет 9/9.
**Статус:** [x] виправлено

## Bug #977 — [MEDIUM] CSV вкладки «ПДВ» фіксованих звітів — порожній файл

**Файл:** `apps/web/src/app/(app)/reports/report-csv.ts` (`buildCsv`)
**Severity:** MEDIUM
**Категорія:** frontend

**Опис:** у `buildCsv` не було гілки `vat` — кнопка «Експорт CSV» на вкладці «ПДВ» (активна)
завантажувала файл з одного BOM. Перевірено в браузері до фіксу.
**Очікувана поведінка:** «Показник;Сума» + нараховано / сплачено / чисте зобов'язання, числа з комою.
**Виправлення:** гілка `vat`; кейси в `report-csv.test.ts` (вміст + «кожна вкладка дає непорожній
CSV»). У браузері: 9956,22 / 43062,15 / -33105,93 = картки екрана.
**Статус:** [x] виправлено

### Знахідки без виправлення

- **Збереження не перевіряє агрегації** (`SUM` по тексту зберігається, запуск — 400) — вже записано в
  дос'є як рішення власника («Знахідки 2026-10-08»).
- **Група «(порожньо)» ≠ фільтр «порожнє» на полі зв'язку:** «Платежі» за «Контрагентом» — група ∅ 930,
  фільтр «Контрагент порожнє» 928: 2 платежі контрагентів із soft delete потрапляють у групу (LEFT JOIN
  без `deletedAt`), але не у фільтр (Bug #607 — фільтр по зв'язку бере лише живі цілі). Так було і в
  Prisma+JS, паритет тримається; семантика — за власником.
- **Порядок груп з однаковим агрегатом** при сортуванні за Σ — у порядку виводу `ROLLUP` (стабільний між
  запусками, але не алфавітний). Косметика.

---

## Session 2026-10-25 — tester: група = фільтр, мультивалюта, агрегації при збереженні, CSV операцій (ab59bb13..a0c8b91e)

Перевірено наживо (API :3000 / web :3001 / SQL dev-бази):

- **Група = фільтр, вичерпно:** 9 сутностей × кожне групувальне поле, усі групи (для полів із >40 груп —
  вибірка 10 перших + 10 останніх + кожна 17-та, група «(порожньо)» — завжди), «заповнене» = всього − ∅,
  сума груп = всього — **1225 перевірок, 0 розбіжностей** (паритет-тест бере лише перші 8 груп, і
  «(порожньо)» сортується останньою — для полів з багатьма групами його не бачить; живий прогін закрив).
- **Мультивалюта:** «Платежі» / «Розрахунки (транзакції)» / «Рахунки» за «Валюта» з обома сумами —
  кількість і суми кожної групи та «Разом» у базовій = SQL до копійки (платежі в UI: UAH 909 /
  254 216,55; USD 9 / 344,00 → 14 878,00; ∅ 538 / 83 660,77; Разом базова 352 755,32).
- **Комбінація фільтрів** (наряд «порожнє» + контрагент «містить» + валюта «заповнене» + період) = SQL.
- **«Порожнє / заповнене» в UI:** пропонуються рівно полям canBeEmpty (текст, nullable, поле за
  optional-зв'язком); сумі, даті, enum — ні.
- **Збереження з недозволеною агрегацією:** 400 «Агрегація SUM недозволена для "Ціна"»; UI виводить
  `e.message` у toast. Звичайний UI таку агрегацію скласти не дає (список — з метаданих поля).
- **CSV операцій:** «АвтоДеталь ТОВ» 620 рядків = SQL, Σ базової 206 379,81 = SQL; «BE8 Клієнт Сторно»
  1183 рядки = SQL, 6 запитів по 200, Σ 204 791,10 = SQL; BOM є.
- **Інші споживачі** фільтра по зв'язку: `setWherePath` / `buildQuery` використовує лише модуль
  report-builder; збережених звітів у dev-базі — 1 (без фільтрів); дашборд конструктор не викликає.

Багів у коді diff-у не знайдено. Три знахідки потребують рішення власника (див. нижче) — код
працює так, як описано в правилах, але результат вводить в оману.

## Bug #978 — [MEDIUM] «Валюта» платежів і проводок: група «(порожньо)» — це базова валюта

**Файл:** `apps/api/src/modules/report-builder/report-registry.ts` (`payment`, `settlementTransaction` —
`currency.code`, `relation('currency', …, { optional: true })`)
**Severity:** MEDIUM
**Категорія:** business-logic

**Опис:** `Payment.currencyId` і `SettlementTransaction.currencyId` — `String?`, і NULL означає
БАЗОВУ валюту (схема: «nullable — backfill=UAH»; `payments.service.ts` пише `currencyId = null`, коли
рахунок-призначення без валюти). Записи з NULL з'являються й зараз (жовтень: 468 із 1360 оплат).
У конструкторі групування за «Валюта» дає три групи: «UAH» 909, «USD» 9, «(порожньо)» 538 — остання
теж гривня. Користувач, що за BR-RPT-029 складає «Суму (у валюті оплати)» в межах однієї валюти,
бачить у групі UAH 254 216,55 замість 337 877,32; фільтр «Валюта = UAH» так само пропускає 538 оплат
(група = фільтр тримається — обидва однаково неповні). CSV операцій ту саму NULL показує як базову
(`currencyCode ?? baseCode`) — два місця дають різні відповіді.
**Очікувана поведінка:** записи без валюти — у групі базової валюти і під фільтром «= UAH».
**Чому не виправлено:** чистий шлях — дані: `currencyId` = базова валюта у записувачах + backfill-міграція
(поза дозволеними шляхами цієї сесії: payments, settlements-сервіс, міграції); альтернатива в
конструкторі — «NULL = базова» у реєстрі з підстановкою в SQL, Prisma-умовах і JS-групуванні (4 місця

- паритет). Рішення за власником.
  **Рішення (власник, 2026-10-25):** порожня валюта = базова; сума у валюті документа — розбивкою за валютою в клітинці й колонкою на валюту в експорті; позначки «(у валюті …)» на всіх таких сумах (BR-RPT-029).
  **Статус:** [x] виправлено

## Bug #979 — [MEDIUM] «Разом» по сумі у валюті документа складає різні валюти

**Файл:** `apps/api/src/modules/report-builder/report-aggregator.ts` / `report-sql.builder.ts`
(grandTotals), `apps/web/src/app/(app)/reports/ReportBuilder.tsx` (рядок «Разом»)
**Severity:** MEDIUM
**Категорія:** business-logic

**Опис:** групування «Платежі» за «Валюта» з колонкою «Сума (у валюті оплати)» дає в рядку «Разом»
338 221,32 = 254 216,55 UAH + 344,00 USD + 83 660,77 — число без сенсу, яке BR-RPT-029 якраз
мало прибрати (так само проводки 1 448 601,41, рахунки 522 276,17, наряди «Сума з ПДВ»).
Підпис колонки попереджає, але рядок «Разом» стоїть під ним без жодної позначки.
**Очікувана поведінка (варіант):** «Разом» для суми у валюті документа — «—», коли у вибірці більше
однієї валюти; або завжди «—», а підсумок — лише в базовій.
**Чому не виправлено:** правило BR-RPT-029 сформульоване як «складати можна лише в межах однієї валюти»
без вимоги до «Разом»; потрібне рішення, як позначати (і чи рахувати кількість валют окремим запитом).
**Рішення (власник, 2026-10-25):** порожня валюта = базова; сума у валюті документа — розбивкою за валютою в клітинці й колонкою на валюту в експорті; позначки «(у валюті …)» на всіх таких сумах (BR-RPT-029).
**Статус:** [x] виправлено

## Bug #980 — [LOW] Підписи сум рахунку й наряду: «у валюті» стоїть лише на «Сумі»

**Файл:** `apps/api/src/modules/report-builder/report-registry.ts`
**Severity:** LOW
**Категорія:** business-logic

**Опис:** у «Рахунках» «Без ПДВ» / «ПДВ» / «З ПДВ» — теж у валюті рахунку (dev: USD-рахунки 40 / 8 / 48),
але підписані без «(у валюті рахунку)»; у «Нарядах» усі суми у валюті наряду (4 USD-наряди на 264),
підписів немає взагалі (BR-RPT-029: «наряд має лише Валюта»). «Разом» по них складає валюти мовчки.
**Чому не виправлено:** набір підписів — рішення власника 2026-10-25 (тест реєстру стереже лише `amount`);
зміна підписів зачепила б E2E. Пропозиція — разом із #979.
**Рішення (власник, 2026-10-25):** порожня валюта = базова; сума у валюті документа — розбивкою за валютою в клітинці й колонкою на валюту в експорті; позначки «(у валюті …)» на всіх таких сумах (BR-RPT-029).
**Статус:** [x] виправлено

## Bug #981 — [LOW] Паритет «кожна група = фільтр» не перевіряв групу «(порожньо)» у полях із >8 груп

**Файл:** `apps/api/src/modules/report-builder/report-builder.parity.integration.spec.ts`
**Severity:** LOW
**Категорія:** test-coverage

**Опис:** кейс BR-RPT-028 брав `tree.slice(0, 8)`, а «(порожньо)» сортується останньою (живий API:
`good.brand.name` → Bosch, MAHLE, ∅). Для «Контрагента», «Авто (номер)», «Наряду» (59–600 груп) саме
група ∅, заради якої правило змінювали (930 ≠ 928), тестом не покривалась.
**Виправлення:** до перших 8 груп додається ∅, якщо вона далі; прогін кейсу — 9 passed.
**Статус:** [x] виправлено

### Спостереження поза diff-ом (не заведено багами)

- «Контрагент» у конструкторі — лише `companyName`: усі фізособи потрапляють у «(порожньо)» (наряди 387,
  платежі 930). Група = фільтр тримається, але підпис «(порожньо)» читається як «без контрагента».
- Пошук контрагента у «Взаєморозрахунках» за повним показаним ім'ям фізособи («BE8 Клієнт Сторно»,
  де `lastName` = «BE8 Клієнт», `firstName` = «Сторно») — «Нічого не знайдено»; за «BE8» — знаходить.

---

## Session 2026-10-26 — tester: валюта як аналітика суми, BR-RPT-029 (1c4e5d68..e6af13d6)

Перевірено в браузері (`/reports?tab=builder`, dev :3001) і звірено з БД: «Платежі клієнтів» за
«Валюта» — UAH 1447 = 909 + 538 без валюти, 337 877,32 UAH; USD 9 / 344,00 USD; «Разом» —
«337 877,32 UAH / 344,00 USD», базова 352 755,32. За «Спосіб»: cash 1009 = «175 475,65 UAH / 1,00 USD»
(psql: 484 NULL 72 069,99 + 524 UAH 103 405,66 + 1 USD), групи з кількома валютами — в кінці за
обох напрямків сортування. Фільтр «Валюта = UAH» — 1447 (cash 1008, bank_transfer 67 = 45 + 22).
Шість сутностей × п'ять операторів (=, ≠, в списку, містить, >) — rowCount і розбивка однакові для
групового (Prisma-рядки) і плоского (SQL) шляхів; суми за валютами для проводок, рахунків, нарядів
збігаються з psql. 10 групувань (зокрема дата, 2 рівні) — сума дітей за валютою = батько, «Разом» =
сума верхнього рівня, змішані групи без спільного числа. Плоский: «cash 175 475,65 UAH ×1008» і
«cash 1,00 USD ×1» не склеєні; CSV/XLSX — колонки «…, UAH» / «…, USD», «Валюта» у плоскому.

## Bug #982 — [LOW] Експорт: сума у валюті документа зникає з файла, коли у вибірці немає жодного рядка

**Файл:** `apps/web/src/lib/report-export.ts` (`aggExportColumns`)
**Severity:** LOW
**Категорія:** frontend

**Опис:** колонки агрегації у валюті документа беруться з валют «Разом» (`grandTotalsByCurrency`).
Порожня вибірка (живий API: «Платежі», фільтр «Валюта = EUR») дає `grandTotalsByCurrency: {}` —
валют нуль, і колонка «Σ Сума (у валюті оплати)» із CSV/XLSX зникає разом із заголовком, хоча на
екрані вона є (значення 0,00). Файл не збігається з екраном (BR-RPT-021).
**Очікувана поведінка:** без жодної валюти — одна колонка агрегації без коду, як на екрані.
**Фактична поведінка:** колонки немає взагалі.
**Виправлення:** `aggExportColumns` — валют нуль → одна колонка без коду; кейс «порожня вибірка» у
`report-export.test.ts` (`// guards: BR-RPT-029`), мутація (прибрати гілку) — кейс червоний.
**Статус:** [x] виправлено

---

## Session 2026-10-26 — sto-tester: задачі співробітникам (aa609cdf~1..4cb41be7), браузер + API

Перевірено руками (web :3001, API :3000, адміністратор і два механіки зі своїм входом): створення /
правка / видалення задачі, валідація (порожня назва, термін раніше початку і зняття помилки при
зміні початку, звільнений / у відпустці — 400), фільтри (статус, виконавець, пріоритет, період,
«Прострочені», «Мої задачі»), сортування за пріоритетом в обидва боки, видимість механіка (список,
календар, `?open=<чужа>` — «Задачу не знайдено», API — 404 на картку, перехід і коментарі),
переходи й заборонені переходи механіка, коментарі, Escape у вкладених вікнах (незбережені зміни,
підтвердження скасування, картка задачі над карткою наряду), Ctrl+Enter у картці задачі над
нарядом (лише `POST /tasks`), смуга дня на 1280 / 700 / 400 px, місяць понад 200 задач (208 —
два запити, 237 карток + «ще N» = 237 розміщень).

## Bug #983 — [MEDIUM] Календар: задача довша за 62 дні зникає з днів після 62-го від початку

**Файл:** `apps/web/src/app/(app)/calendar/calendar-tasks.ts` (`taskDays`, `tasksByDay`, `tasksOfDay`)
**Severity:** MEDIUM
**Категорія:** frontend

**Опис:** `taskDays` розкладала задачу по днях від її початку з запобіжником `MAX_TASK_DAYS = 62`,
а день і місяць календаря вибирали з цього переліку. Сервер для 26.10 віддавав задачу
01.08–30.11 (BR-TASK-004, проміжок перетинає день), а смуга дня її не показувала; у «Місяці»
жовтня картка була лише 01.10 (62-й день).
**Очікувана поведінка:** задача видна в кожному дні видимого періоду, який перетинає її проміжок.
**Фактична поведінка:** день 26.10 — 4 блоки з 5 від сервера; жовтень — «довга» лише в клітинці 01.10.
**Виправлення:** `taskDays(t, range)` обрізає проміжок видимим періодом ДО розкладання; `tasksOfDay`
бере день як період, `useCalendarTasks` передає межі місяця в `tasksByDay`. Кейс у
`calendar-tasks.test.ts` (`// guards: BR-TASK-004`), мутація (ігнорувати `range`) — кейс червоний.
У браузері після фіксу: 26.10 — 5 блоків, жовтень — 31 картка «довгої».
**Статус:** [x] виправлено

## Bug #984 — [LOW] Смуга «Задачі»: блок багатоденної задачі підписано часом без дат

**Файл:** `apps/web/src/app/(app)/calendar/CalendarTaskStrip.tsx`
**Severity:** LOW
**Категорія:** frontend

**Опис:** задача 26.10 09:00 – 29.10 17:00 у дні 26.10 тягнулась на всю ширину, а підпис і
`aria-label` були «09:00–17:00» — читається як задача на цей день до 17:00.
**Очікувана поведінка:** на кілька днів — підпис з датами.
**Виправлення:** `taskTimeLabel` (`calendar-tasks.ts`): лише термін — «15:00», у межах доби —
«10:00–12:00», на кілька днів — «26.10 09:00 – 29.10 17:00». Кейс у `calendar-tasks.test.ts`,
мутація (завжди короткий підпис) — червоний. У браузері: «26.10 09:00 – 29.10 17:00 Задача …».
**Статус:** [x] виправлено

## Bug #985 — [MEDIUM] Картка задачі: виконавець у відпустці — поле «Виконавець» порожнє

**Файл:** `apps/web/src/components/ui/TaskEditModal.tsx` (select `#task-assignee`)
**Severity:** MEDIUM
**Категорія:** frontend

**Опис:** позначка «Прізвище Ім'я (недоступний)» рендериться лише коли значення форми вже дорівнює
збереженому виконавцю, а на першому рендері після `reset` воно ще порожнє. Некерований select
отримував значення до появи позначки й лишався без вибору (`selectedIndex = -1`): керівник бачив
порожнє обов'язкове поле, хоча виконавець є (BR-TASK-001). У браузері відтворювалось щоразу, коли
перелік працівників уже в кеші (сторінка «Задачі» читає той самий ключ для фільтра).
**Очікувана поведінка:** поле показує «… (недоступний)» обраним, як і задумано.
**Виправлення:** select керований (`value={form.assigneeId}` поверх `register`). Кейс у
`TaskEditModal.test.tsx` (`// guards: BR-TASK-001`; jsdom не губить вибір сам, тож тест зсуває DOM
і перевіряє, що поле повертає значення форми), мутація (прибрати `value`) — кейс червоний. У
браузері: `value = id виконавця`, текст «000 QA TesterB Механік (недоступний)».
**Статус:** [x] виправлено

## Session 2026-10-26 — sto-tester: техборг (а), S-пункти (eaa1ae05..3a22d252), браузер під ролями

Перевірено в браузері (dev :3001, API :3000): дашборд при null-полях summary, «Правила цін» під
STOREKEEPER/ADMIN, картка видаленого співробітника, картка проведеного складського документа,
«Оплатити» рахунку («1 000,50», «abc», Escape з уведеним), `/payments/<id>` → `/cash`, вкладка
згорнутої картки (Tab → Enter, назва кнопки закриття), «+ Слот» → «Новий наряд» (кінець 16:00 + 12 н-год),
новий банківський платіж (майбутні дні в пікері недоступні, сума з пробілами), сторінка наряду під
MECHANIC і ACCOUNTANT. Знайдено 2 баги.

## Bug #986 — [MEDIUM] Сторінка наряду: бухгалтер отримує 403 на гарантії, механіку видно «+ Гарантія» і «Пред’явити»

**Файл:** `apps/web/src/app/(app)/work-orders/[id]/PageClient.tsx:1069`
**Severity:** MEDIUM
**Категорія:** frontend

**Опис:** блок прибрав 403 у консолі на акти, рахунок і огляд (TECH-DEBT §11 п.8), але секція
гарантій лишилась без гейта ролі. `GET /warranties/by-work-order/:id` віддається лише
OWNER/ADMIN/RECEPTIONIST/MECHANIC — бухгалтер на кожне відкриття виконаного наряду отримував два
403 (запит + повтор) у консолі. Механік гарантії читає, але `POST /warranties` і
`POST /warranties/:id/claim` йому сервер не дозволяє, а кнопки «+ Гарантія» і «Пред’явити» він бачив
(клас T1.3-069). У браузері: ACCOUNTANT на НРД-2026-004148 — `403 GET /warranties/by-work-order/…` ×2.
**Очікувана поведінка:** бухгалтер секції гарантій не бачить і не запитує; механік бачить без дій.
**Виправлення:** секція рендериться лише для ролей читання, `readOnly` — ще й для ролей без
керування (ролі дзеркалять `warranties.controller`). Три кейси в `PageClient.role-gate.test.tsx`
(ACCOUNTANT — запиту немає; MECHANIC — без кнопок; RECEPTIONIST — контроль із кнопками), мутація
(гейт прибрано) — два кейси червоні. У браузері після фіксу: ACCOUNTANT — 0 помилок API, секції
немає; MECHANIC — секція є, «+ Гарантія» немає; ADMIN — кнопка є.
**Статус:** [x] виправлено

## Bug #987 — [MEDIUM] Дашборд: при збої підзапиту картки показують запасні числа з урізаного списку й за іншим правилом

**Файл:** `apps/web/src/app/(app)/dashboard/page.tsx:252`, `:257`
**Severity:** MEDIUM
**Категорія:** frontend

**Опис:** блок зробив поля `/dashboard/summary` null при збої підзапиту, щоб картка брала запасне
значення зі списків web. Раніше сервер давав 0, і запасний шлях не вмикався — тепер він видимий, і
його числа неправдиві: «В роботі» рахувало лише IN_PROGRESS (сервер — IN_PROGRESS + ON_HOLD), а
обидва списки беруть перші 200 (`limit=200`). У dev-базі при збої summary «В роботі» показувало 1
замість 11, «Несплачені рахунки» — 168 замість 830 (рахунків за статусами 878, віддано 200), а
підпис суми під карткою завжди рахувався з тих самих 200 рахунків.
**Очікувана поведінка:** запасне «В роботі» — тими самими статусами, що сервер; урізаний список
(`total > items.length`) — «—», а не часткове число.
**Виправлення:** фільтр IN_PROGRESS || ON_HOLD; `inProgressOrders`, `unpaidInvoices`, `unpaidAmount`
— null, коли список урізано. Два кейси в `DashboardPage.roles.test.tsx`, мутація — обидва червоні.
У браузері (summary підмінено на null): «В роботі —», «Несплачені рахунки —», «Оплати сьогодні —»;
живий summary — 11 / 830, як раніше. Поза фіксом: «Очікують» і «завершено сьогодні» теж рахуються
з перших 200 нарядів, але серверного відповідника не мають — це до-блокова поведінка.
**Статус:** [x] виправлено

---

## Session 2026-10-28 — sto-tester: календар «Місяць» (підсумки) і режими «Дня» (2837a470..87ec5c82), браузер

Живцем (localhost:3001, admin, записи на 05–06.11.2026 через API, прибрано після): «Години» —
перетягування вниз на 1 год і вбік на інший підйомник (`PATCH /calendar/slots`, після перечитування
запис на новому місці), нижня ручка (+1 год, збережено), запис наряду → `PATCH /work-orders/:id/reschedule`
(BR-WO-023), механік на незакріплений підйомник → `employeeId: null` і тост «Механіка знято…» (BR-CAL-012);
вертикальна прокрутка до низу + малювання 17:00 — чернетка на 17:00 (вісь Y з прокруткою); колонка годин
липка при `scrollLeft=2000`. «Список» — збереження з форми оновлює рядок. «Місяць» — 390 px без
горизонтальної прокрутки сторінки, порожній місяць — «За місяць записів і задач немає.»

## Bug #988 — [MEDIUM] Підсумки «Місяця»: задачі попереднього періоду під новим місяцем

**Файл:** `apps/web/src/app/(app)/calendar/useCalendarTasks.ts:51`
**Severity:** MEDIUM
**Категорія:** frontend

**Опис:** `useCalendarTasks` тримає один масив `tasks` і замінює його лише коли прийде відповідь нового
періоду. `CalendarMonthSummary` (BR-CAL-013) рахує «Задачі місяця» з усього `ct.tasks` без фільтра за
періодом, тож поки йде `GET /tasks` нового місяця, під листопадом стоять цифри жовтня (або дня, з якого
перейшли у «Місяць»). Сітка не страждає — `byDay`/`dayTasks` фільтрують за датами.
Відтворення: «Місяць» жовтень 2026 («Прострочені 1») → затримати `/api/v1/tasks` на 4 с → «Наступний» →
листопад показує «Прострочені 1», через 4 с — «Немає».
**Очікувана поведінка:** підсумок показує задачі лише того періоду, для якого їх завантажено.
**Фактична поведінка:** задачі попереднього періоду до приходу відповіді.
**Фікс:** `useCalendarTasks` тримає задачі разом із ключем періоду і до відповіді нового віддає порожньо. Регресія — `CalendarTasks.view.test.tsx` «до відповіді нового періоду задач попереднього не віддає» (без фіксу червоний). Браузер із затримкою 4 с: листопад під час завантаження — «Немає», не жовтневе «Прострочені 1».
**Статус:** [x] виправлено

## Bug #989 — [LOW] «Список» дня: довга примітка без пробілів розтягує таблицю, час переноситься

**Файл:** `apps/web/src/app/(app)/calendar/CalendarDayList.tsx:194`
**Severity:** LOW
**Категорія:** frontend

**Опис:** клас Bug #855 (`T1.3-058`): у комірці «Нотатки» немає `wrap-anywhere`, тому одне «слово»
на 300 символів робить `table.scrollWidth` 4432 px при контейнері 1174 px — усі рядки йдуть за
горизонтальну прокрутку, а колонки часу й підйомника стискаються («11:00–» / «13:00» у два рядки).
**Очікувана поведінка:** примітка переноситься в межах колонки, час — в один рядок.
**Фактична поведінка:** таблиця в 3,8 раза ширша за екран.
**Фікс:** `wrap-anywhere` на комірці «Нотатки», `whitespace-nowrap` на кнопці часу. Регресія — `CalendarDayList.test.tsx` (класи; без фіксу червоний). Браузер: `table.scrollWidth` 1172 при контейнері 1174.
**Статус:** [x] виправлено

## Session 2026-10-29 — sto-tester: блок 1929cc78..3caa7dfb (списки після review, «?» звітів, BR-INV-023, палітра й назва організації), браузер

Живцем (localhost:3001, admin): шість списків після рефакторингу review (рахунки, наряди, контрагенти,
працівники, замовлення, складські документи) — номер → картка `?open=<id>`, «Назад» закриває картку,
«Показати видалені» (`aria-pressed`), «Вибрати всі» → «Обрано: 20», порожній стан за фільтрами;
працівники — панель «Зони/Підйомники» з назвами («Підйомник №1/№2»), не id; «Звіти» — усі 8 «?»
відкриваються і Escape закриває лише вікно (вкладка в адресі лишається); «Рентабельність» → частка
праці 50 % (підпис «Праця (50%)», маржа 49,8 %) → повернуто 40 %, 150 / порожньо / −5 / 33.5 — текст
помилки без PATCH; «Завантаженість» — «N год з 2 590» (08–18, пн–сб філії); «Склад» — дві вартості;
дашборд `?status=IN_PROGRESS,ON_HOLD` → `statuses=` у запиті; рахунок без рядків — «Надіслано»
`aria-disabled` з підказкою, з рядком — `POST …/transition 201`; палітра «Зелений» переживає
перезавантаження й чистий localStorage, повернуто «Синій». Тестовий рахунок РАХ-2026-004400 скасовано
(видалити можна лише чернетку). Назву організації повернуто «СТО Демо».

## Bug #990 — [LOW] Назва організації в шапці меню не оновлюється після збереження реквізитів

**Файл:** `apps/web/src/app/(app)/ndi/OrgInfoTab.tsx:95`
**Severity:** LOW
**Категорія:** frontend

**Опис:** шапка меню бере назву з `GET /settings/branding` (`useBrandTheme`, `staleTime` 30 хв), а
TopShell не перемонтовується. НДІ → «Реквізити» → нова назва → «Зберегти»: шапка показує стару назву
до перезавантаження сторінки (живцем: «СТО Демо QA» збережено, на дашборді — «СТО Демо»). Те саме з
палітрою: «Оформлення» зберігало її, а кеш оформлення оболонки лишався старим.
**Очікувана поведінка:** після збереження шапка показує нову назву.
**Фактична поведінка:** стара назва до Ctrl+R.
**Фікс:** `useRefreshBranding()` у `useBrandTheme.ts` (інвалідує `brandingQueryKey`), виклик після
успішного збереження в `OrgInfoTab` і `ThemeTab`. Регресія — `OrgInfoTab.test.tsx` «після збереження
шапка меню перечитує назву організації» (без фіксу червоний) і «збій збереження — не перечитуємо».
Браузер: «СТО Демо QA» в шапці одразу після «Зберегти».
**Статус:** [x] виправлено

## Bug #991 — [LOW] Неприйнята палітра з «Оформлення» лишається на весь застосунок

**Файл:** `apps/web/src/app/(app)/settings/ThemeTab.tsx:97`
**Severity:** LOW
**Категорія:** frontend

**Опис:** клік по палітрі одразу викликає `applyTheme` (перегляд), а з 165e0700 `applyTheme` ще й
пише палітру в `localStorage` для скрипта `<head>`. Пішли з вкладки без «Зберегти» — весь інтерфейс
лишається в неприйнятій палітрі: `useBrandTheme` не виправляє, бо його дані не змінились (живцем:
«Фіолетовий» без збереження → дашборд фіолетовий, `sto_brand_theme=purple`; наступне відкриття
застосунку — спалах фіолетового до відповіді API).
**Очікувана поведінка:** без «Зберегти» після виходу з вкладки — палітра організації.
**Фактична поведінка:** перегляд стає палітрою до перезавантаження і в кеші.
**Фікс:** `ThemeTab` пам'ятає збережену палітру (`savedThemeRef`) і повертає її при розмонтуванні.
Регресія — `settings/__tests__/ThemeTab.preview.test.tsx` (2 кейси, без фіксу обидва червоні).
Браузер: «Фіолетовий» → «Дашборд» → `--color-brand-600 #2463eb`, кеш `blue`.
**Статус:** [x] виправлено

## Bug #992 — [LOW] `bg-surface` контейнера таблиці не діє: сіра смуга під коротким списком

**Файл:** `apps/web/src/app/globals.css:229`
**Severity:** LOW
**Категорія:** frontend

**Опис:** 5e870c77 дав `TableContainer` клас `bg-surface` («фон поверхні й під останнім рядком»), але
правило `.table-scroll-container { background-color: var(--color-secondary) }` у `globals.css` лежить
поза `@layer` і сильніше за утиліти Tailwind 4. Обчислений фон контейнера — `rgb(241,245,249)`: під
порожнім станом рахунків («За фільтрами нічого не знайдено») і під кількома рядками — сіре поле до
низу картки. Те саме в 10 інших таблицях із ручним `bg-surface` (каталог, банк, склад, інфраструктура).
**Очікувана поведінка:** під рядками — колір поверхні, сірий лише за шапкою (смуга прокрутки).
**Фактична поведінка:** увесь вільний простір контейнера сірий.
**Фікс:** контейнер — `background-color: surface`, сірий — фон-зображенням висотою шапки
(`--table-thead-h`, `background-origin: border-box`, щоб зайти під смугу прокрутки). Браузер:
фон `rgb(255,255,255)`, сіра лише смуга 33 px за шапкою.
**Статус:** [x] виправлено

---

## Session 2026-10-29 — sto-tester: BR-PAYR-016 (умови схеми, «Нараховано» по нарядах)

Перевірено в браузері (dev :3001): відомість 01.10–29.10.2026 — для КОЖНОГО з 4 працівників
Σ «Нараховано» по нарядах = «Нараховано» рядка (257 / 35 / 13 / 1 нарядів), «≈» із підказкою й
прихованим текстом; тестова відомість 29.10 зі «за нормо-годину» (333,33 ₴/год) і «оклад + бонус»
(20 000 + 5 %, рядок «Оклад за період» 645,16) — без «≈», суми сходяться; відомість без нарядів
(окладник) — «нараховано лише оклад»; вікно розрахунку — умови; 390 px — без горизонтальної
прокрутки сторінки. Від'ємної суми робіт у наряді не буває (`price @Min(0)`), наряд із нульовою
сумою не завершується («Загальна сума наряду дорівнює нулю»). Тестові дані прибрано.

## Bug #993 — [MEDIUM] Копійка залишку «стрибає» між нарядами з однаковою сумою

**Файл:** `apps/api/src/modules/payroll/payroll.service.ts` (`findOne`, `include.lines.workOrders`)
**Severity:** MEDIUM
**Категорія:** business-logic

**Опис:** розклад нарахування по нарядах (метод найбільшого залишку) віддає копійку при рівних
залишках «по порядку нарядів», а порядок задавав лише `orderBy: { baseAmount: 'desc' }`. Наряди з
однаковою сумою (типово: однакова робота за прайсом) йшли у фізичному порядку рядків таблиці —
наживо `НРД-…4395, 4396, 4393`. Після VACUUM/оновлення рядків порядок і разом із ним «Нараховано»
конкретного наряду (16,67 / 16,66) могли змінитись між двома відкриттями тієї самої відомості.
**Очікувана поведінка:** сталий порядок — однакова відомість завжди показує ту саму розшифровку.
**Фактична поведінка:** порядок рівних — випадковий для Postgres; Σ сходилась, окремі рядки — ні.
**Фікс:** `orderBy: [{ baseAmount: 'desc' }, { workOrderNumber: 'asc' }, { id: 'asc' }]`; тест форми
запиту в `payroll.rate-terms.spec.ts` (мутація: без другого ключа — червоний). Наживо після фіксу —
`4393, 4395, 4396`.
**Статус:** [x] виправлено

## Bug #994 — [LOW] «₴» і «%» умов схеми переносяться на новий рядок окремо від числа

**Файл:** `apps/web/src/i18n/locales/{uk,en}/payroll.json` (`rateTerms.*`)
**Severity:** LOW
**Категорія:** frontend

**Опис:** у вузькій колонці «Схема» (вікно розрахунку на 390 px) текст «оклад 20 000,00 ₴ + бонус
5 %» розривався як «20 000,00 / ₴ + бонус» — знак валюти відривався від суми, бо між `{{fixed}}` і
«₴» (а також перед «%», «₴/год» і після «≈») стояв звичайний пробіл.
**Очікувана поведінка:** число й одиниця нерозривні.
**Фікс:** нерозривний пробіл (U+00A0) у рядках `rateTerms` обох мов; сирий `textContent` перевіряє
`PayrollBreakdown.test.tsx` (мутація: стара локаль — червоний). Браузер: «20 000,00 ₴ / + бонус 5 %».
**Статус:** [x] виправлено

## Session 2026-10-29 — sto-tester: блок 89449c77a..a24102888 (outbox подій документів, BR-AUT-060/061), dev :3001/:3000 + E2E

Перевірено наживо: 16 зачеплених E2E-файлів через UI на :3002 (наряд, рахунок, оплати й сторно,
замовлення постачальнику й прийом, списки купівлі, склад, оплати й повернення постачальнику,
онлайн-запис, задачі) — після прогону в `domain_events` (postgres MCP): кожна подія з автором
(крім публічної заявки — клієнт), `processedAt` проставлено (обробник живий, `attempts` = 0),
ланцюжок подій кожного документа неперервний (`fromStatus` = попередній `toStatus`), останній
`toStatus` збігається з поточним статусом документа — розбіжностей 0. Нічне OVERDUE запущено вручну
(job `invoice-overdue` у dev Redis): два рахунки SENT із терміном 01.10 → OVERDUE за 1 с, подія
SENT → OVERDUE на кожен, автор — система. Dev :3000 мав ДВА `nest start --watch` (GOTCHAS
2026-10-29) — зайвий без дочірнього `main` зупинено, лишився один на свіжому `dist`.

## Bug #995 — [HIGH] Прийом замовлення постачальнику перезаписує паралельне «Скасовано»

**Файл:** `apps/api/src/modules/purchase-orders/purchase-orders.service.ts` (`receive`, запис статусу)
**Severity:** HIGH
**Категорія:** business-logic

**Опис:** `receive()` пише підсумковий статус (`PARTIAL` / `RECEIVED`) звичайним
`purchaseOrder.update({ where: { id, orgId } })` — без умови на прочитаний статус. Перечитування
статусу в транзакції — лише швидка відмова, не блокування. Блок перевів `transition()` на CAS, а
прийом лишився без нього, і BR-AUT-060 («запис статусу з подією — CAS за прочитаним статусом»)
порушено. Наживо (dev API, 6 гонок «Прийняти все» ‖ «Скасувати» на замовленні «Замовлено»): у 5 з 6
ОБИДВА запити відповіли 201, замовлення лишилось «Отримано», хоча користувач отримав успішне
скасування (позиції списків купівлі вже повернуті в OPEN); в outbox — `ORDERED → CANCELLED`, а
потім `ORDERED → RECEIVED` (неправдивий `fromStatus`).
**Очікувана поведінка:** програвший запит — 400 «статус змінився», його транзакція відкочується
(рядки, рух складу, борг постачальнику).
**Фактична поведінка:** скасування мовчки перезаписується прийомом.
**Фікс:** запис статусу в `receive()` — `updateMany` з `status: fromStatus` у `where`, `count === 0` →
400 `err.purchaseOrder.statusChanged` (відкат рядків, руху й боргу). Тест у
`purchase-orders.receive-ledger.spec.ts` (мутація: `where` без `status` — червоний); моки
`receive-uom` переведено на CAS. Наживо після фіксу: 6 з 6 гонок — прийом 400 «Статус замовлення
змінився», замовлення «Скасовано», `receivedQty` 0, події без розривів ланцюжка. Прийняті в гонці
до фіксу 5 замовлень (по 1 шт.) закрито поверненнями постачальнику ПВП-2026-0335…0339.
**Статус:** [x] виправлено

## Bug #996 — [LOW] «Відправити в API» переводить замовлення в «Замовлено» без автора події

**Файл:** `apps/api/src/modules/supplier-api/orders/supplier-orders.service.ts` (`send`)
**Severity:** LOW
**Категорія:** business-logic

**Опис:** з «Чернетки» `send()` викликає `purchaseOrders.transition(orgId, id, 'ORDERED')` без
`actorId`, тож подія `DRAFT → ORDERED` записується як системна, хоча кнопку натиснув працівник
(BR-AUT-023: ініціатор не отримує сповіщення про власну дію — автора потім не відновити).
**Очікувана поведінка:** `actorId` — працівник із токена.
**Фактична поведінка:** `actorId = null`.
**Фікс:** контролер передає `user.id`, `send()` — `transition(…, 'ORDERED', { actorId })`; тест у
`supplier-orders.send.spec.ts` (мутація: без `{ actorId }` — червоний).
**Статус:** [x] виправлено

## Session 2026-10-29 — sto-tester: flaky E2E payment-reversal «рознесений вхідний платіж → Сторнувати оплату»

## Bug #997 — [MEDIUM] Меню «⋯» рядка закривається запізнілою подією прокрутки

**Файл:** `apps/web/src/components/ui/row-actions-menu.tsx`
**Severity:** MEDIUM
**Категорія:** frontend / UX

**Опис:** `RowActionsMenu` закривав меню на будь-яку подію `scroll` (`window`, capture). Подія `scroll`
асинхронна — приходить у кадрі ПІСЛЯ самої прокрутки. Прокрутка, що підвела рядок перед кліком «⋯»
(колесо, автопрокрутка до кнопки), доходила вже після відкриття й закривала щойно відкрите меню.
У E2E `payment-reversal.spec.ts` («рознесений вхідний платіж → «Сторнувати оплату»») — 3 з 5 падінь:
меню з «Сторнувати оплату» видно рівно один кадр screencast, у наступному його немає, далі таймаут.
Рядок опинявся біля нижнього краю контейнера таблиці через накопичені залишки тестів, тож Playwright
прокручував контейнер перед кліком.
**Не регресія блоку outbox (89449c77a..c06087faf):** у трейсі падіння POST і обидва GET списку віддають
рядок `MATCHED` із заповненим `paymentId` (`canReversePayment` = true, кнопка «⋯» є, меню
відкрилося з потрібним пунктом). Модуль `bank-statements` блок не змінював; меню з'явилося в
8d4f074e7 (того ж дня, до блоку).
**Очікувана поведінка:** меню закриває лише прокрутка, що зрушила кнопку «⋯».
**Фактична поведінка:** меню закривається без дії користувача.
**Фікс:** позиція кнопки (`getBoundingClientRect`) запам'ятовується при розміщенні меню; на `scroll`
меню закривається лише якщо кнопка зрушила (> 1 px). Тести в `row-actions-menu.test.tsx` («запізніла
прокрутка не закриває», «прокрутка, що зрушила кнопку, закриває»; мутації: `scroll` → `close` без
перевірки — червоний перший, без слухача `scroll` — червоний другий). Супутньо в E2E: очікування
саме відфільтрованого списку (рядок є й у нефільтрованому — відповідь пошуку переставляла рядки під
відкритим меню) і сторно оплати в `afterAll`, якщо тест упав до сторно (рядок із оплатою не
видалявся — залишки накопичувались і зсували рядок до краю). Залишки п'яти падінь прибрано.
**Статус:** [x] виправлено

---

## Session 2026-10-29 — sto-tester: автоматизація, блок 2 (c941e4a24..eebabb22e) — двигун правил, дії, типові правила; живий API :3010

Перевірено наживо (власний API :3010 на dev-базі, dev :3000 не чіпали): типові правила є в єдиній
активній org, повторний старт api не дублює їх і не вмикає вимкнене власником; видалення типового —
400 українською. Наряд → «Виконано», оплата (безготівка), публічний онлайн-запис (без актора) —
кожне дає спрацювання типового правила `DONE` з відкладенням тихими годинами до 09:00 Києва
(`delayedUntil` 07:00Z, job у черзі `sms` з `delay`); тексти взято з job-ів черги. Сторно оплати →
подія `ACTIVE → REVERSED` → власне правило дало сповіщення механіку «Сторно оплати 600,00 грн
(Сторновано)». Маркетингове правило без згоди → `SKIPPED NO_MARKETING_CONSENT` і рядок
`notification_logs` SKIPPED. Задача: «відповідальний» звільнений → запасний виконавець, автор
`null` → «Автоматизація» в картці. MECHANIC: `/notifications/me*` 200 і лише свої (чуже — 404),
`/automation/*` — 403. CRUD правила: невідома змінна, порожні дії, чужа філія, неіснуючий /
звільнений працівник — 400 українською. Дві копії api (:3000 і :3010) обробляли outbox
одночасно — дублів спрацювань немає.

## Bug #998 — [MEDIUM] Типові правила: «…, тел. » з порожнім місцем, коли в організації немає телефону

**Файл:** `packages/shared/src/constants/automation-rules.ts` (`AUTOMATION_DEFAULT_RULES`),
`packages/database/prisma/migrations/20261029230000_automation_default_rules/migration.sql`
**Severity:** MEDIUM
**Категорія:** business-logic (текст повідомлення клієнту)

**Опис:** усі три типові правила закінчуються на `{{branchName}}, тел. {{branchPhone}}`, а
`{{branchPhone}}` — це `Organisation.phone`, необов'язкове поле, якого майстер `/setup` не питає.
Рендер підставляє порожній рядок. Наживо (dev-org без телефону) у черзі лежать тексти:
«…Чекаємо на вас у Головна філія, тел. », «Дякуємо, Клієнт Іван! Оплату 600,00 грн отримано
29.10.2026 о 22:07. Головна філія, тел. », «…(наряд НРД-2026-004583, сума 600,00 грн). Головна
філія, тел. ». Нова інсталяція отримує такі повідомлення з першого дня, доки власник не впише
телефон у реквізитах організації (нічого про це не попереджає). Старі шаблони мали той самий хвіст
(`тел: {{branchPhone}}`), але старий код його взагалі не передавав — дефект перенесено, а не
створено.
**Очікувана поведінка:** повідомлення клієнту без порожніх місць.
**Фактична поведінка:** хвіст «, тел. » без номера.
**Чому не виправлено в цій сесії:** виправлення — продуктове рішення. Варіанти: (а) необов'язковий
фрагмент у шаблоні (`[[, тел. {{branchPhone}}]]` — випадає, якщо змінна порожня) + нова міграція
даних для трьох типових правил, що їх власник не змінював, + паритет у
`automation.default-rules.spec.ts`; (б) телефон організації — обов'язкове поле майстра `/setup` і
попередження в налаштуваннях автоматизації (блок 4). Евристичне «прибирання» хвоста в рендері
відкинуто: шаблони пише власник, і правило «що вважати підписом змінної» ламало б інші тексти.
**Фікс:** варіант (а). Необов'язковий фрагмент `[[…]]` у `renderAutomationTemplate` (хоч одна
змінна фрагмента порожня — фрагмент прибирається цілком) і перевірка схеми (вкладений чи
незакритий фрагмент — `v.automation.template.fragment`; BR-AUT-014). Типові правила —
`{{branchName}}[[, тел. {{branchPhone}}]]`; рядки, вже вставлені першою міграцією, переводить
`20261030090000_automation_default_rules_branch_channels` (лише дослівно старе тіло). Тести:
`automation-rule.schema.spec.ts` «фрагмент [[…]]…» (мутація: не прибирати фрагмент — 2 червоні),
`automation.client-message.spec.ts` «типове правило: телефон організації порожній…»,
`automation.default-rules.spec.ts` (паритет міграцій).
**Статус:** [x] виправлено

## Bug #999 — [LOW] Задача від правила з назвою довшою за ліміт задачі — її вже не зберегти з форми

**Файл:** `apps/api/src/modules/automation/automation-actions.service.ts` (`createTask`)
**Severity:** LOW
**Категорія:** business-logic

**Опис:** схема правила обмежує ШАБЛОН назви задачі `TASK_TITLE_MAX` (200), але після підстановки
змінних (`{{clientName}}` — назва компанії, `{{vehicle}}`) текст виходить довшим, і двигун пише
його в `tasks.title` як є (колонка `text` без ліміту). Така задача порушує власну схему: будь-яке
збереження з картки задачі отримує 400 «назва задовга». Те саме для опису (`TASK_DESCRIPTION_MAX`).
**Очікувана поведінка:** назва й опис автозадачі в межах лімітів задачі.
**Фактична поведінка:** відрендерений текст без обмеження.
**Фікс:** `clip()` до `TASK_TITLE_MAX` / `TASK_DESCRIPTION_MAX` з «…» у кінці. Тест
`automation.create-task.spec.ts` «назва й опис задачі з підставленими змінними не перевищують
ліміт…» (мутація: прибрати `clip` з назви — тест червоний; контроль — короткий текст не змінюється).
**Статус:** [x] виправлено

---

## Session 2026-10-30 — sto-tester: блок 3 автоматизації (власний Telegram-бот), бажаний канал, скасована чернетка

Діапазон `909916459..HEAD`. Жива перевірка на своєму API :3010 (Redis `/5`) з фейком Telegram Bot
API (getMe / getUpdates / sendMessage, лог запитів): підключення (формат / невірний токен / немає
мережі — різні 400), коди клієнту й працівнику (`/employees/me/telegram-link` під MECHANIC; чужі
маршрути — 403), `/start` (успіх, повтор, використаний іншим чатом, без коду, невідомий, група —
ігнор), `/stop`, блокування (403 → підписку вимкнено, REJECTED, ланцюжок далі), доставка від правила
на справжню оплату — SENT, скасована чернетка оплати постачальнику — SKIPPED `DOCUMENT_CANCELLED`,
токен (відповіді, `notification_logs`, DLQ, аудит, лог процесу, усі ключі Redis `/5`) — не тече,
офлайн — api живий, одне попередження. Знайдено 3 баги.

## Bug #1000 — [HIGH] Згода й бажаний канал контрагента не зберігаються: PATCH / POST мовчки відкидає поля

**Файл:** `packages/shared/src/schemas/forms/counterparty.schema.ts` (`counterpartyBaseShape`);
`apps/api/src/modules/counterparties/counterparties.controller.ts` (`ZodValidationPipe`)
**Severity:** HIGH
**Категорія:** business-logic / contract

**Опис:** контролер контрагента валідує тіло спільною zod-схемою `counterpartyFormSchema` /
`counterpartyUpdateSchema`, а поля `noServiceMessages`, `marketingConsent`, `preferredChannel`
додали лише в class-validator DTO (`CounterpartyConsentDto`), який для цих маршрутів — тільки
Swagger. Zod викидає невідомі ключі, тож `PATCH {preferredChannel:'TELEGRAM_BOT'}` відповідає 200,
а в базі `null`; згоду на маркетинг поставити неможливо (маркетингові правила ніколи не
надсилаються), бажаний канал ніколи не впливає на порядок каналів (BR-AUT-011, 042). Unit-тест
перевіряв DTO-клас, яким запит не проходить. `null` у прапорцях теж «проходив» (200, нічого).
**Відтворення наживо:** PATCH з кожним із трьох полів → 200, у відповіді `preferredChannel: null`,
`marketingConsent: false`; правило «як у філії» для підписаного клієнта з бажаним ботом дало
ланцюжок `SMS → TELEGRAM_BOT → …` замість `TELEGRAM_BOT → SMS → …`.
**Очікувана поведінка:** поля зберігаються; `null` у прапорцях — 400 з назвою поля;
`preferredChannel: null` — очистити.
**Фікс:** поля згоди й `preferredChannel` (`z.enum(AUTOMATION_CHANNELS).nullable()`) — у
`counterpartyBaseShape` спільної схеми. Тест `counterparties.consent.spec.ts` «тіло PATCH / POST
проходить схему контролера…» — через `ZodValidationPipe` зі справжньою схемою (мутація: прибрати
`marketingConsent` зі схеми — червоний). Наживо після фіксу: поля зберігаються, дата й автор згоди
— сервером, журнал змін «було → стало», `null` у прапорцях і `PIGEON` — 400 з назвою поля;
підписаний клієнт із бажаним ботом — `TELEGRAM_BOT → EMAIL` при EMAIL(1)+BOT(2) у філії,
не підписаний — `EMAIL`, явний перелік `[EMAIL]` — лише `EMAIL`.
**Статус:** [x] виправлено

## Bug #1001 — [HIGH] Будь-який частковий PATCH контрагента скидає «Платник ПДВ» на «ні»

**Файл:** `packages/shared/src/schemas/forms/counterparty.schema.ts` (`counterpartyUpdateSchema`)
**Severity:** HIGH
**Категорія:** business-logic (дані для податкових документів)

**Опис:** `counterpartyUpdateSchema = z.object(base).partial()`, а в базі
`vatPayer: z.boolean().optional().default(false)`. У zod 4 `.partial()` не прибирає `default`:
тіло без `vatPayer` перетворюється на `{vatPayer: false, …}`. Форма картки шле всі поля, тож у
UI не видно; але будь-яке часткове оновлення (тег, інтеграція, а в блоці 4 — перемикач згоди чи
бажаного каналу) мовчки знімає ознаку платника ПДВ. Наживо: `PATCH {vatPayer:true}` → `true`;
`PATCH {notes:'…'}` → `vatPayer: false`.
**Очікувана поведінка:** поле, якого немає в PATCH, не змінюється.
**Фікс:** `counterpartyUpdateSchema` — `vatPayer: z.boolean().optional()` без default; BR-CP-016
у дос'є контрагента. Тест — той самий кейс у `counterparties.consent.spec.ts` (мутація: повернути
default — червоний). Наживо: `vatPayer:true` → PATCH з іншим полем → лишається `true`.
**Статус:** [x] виправлено

## Bug #1002 — [HIGH] Після /stop відкладене повідомлення правила все одно йде в Telegram

**Файл:** `apps/api/src/modules/notifications/sms.processor.ts`
**Severity:** HIGH
**Категорія:** business-logic (згода одержувача, BR-AUT-041)

**Опис:** chat id підписки потрапляє в крок ланцюжка в момент постановки в чергу. Повідомлення
клієнту, що виникло в тихі години, чекає до ранку (чи повтор після збою — до годин), а за цей час
клієнт надсилає `/stop` або адміністратор відписує його. `SmsProcessor` перед кроком
`TELEGRAM_BOT` підписку не перевіряє — повідомлення надсилається в чат, який явно відмовився.
Наживо: оплата клієнта в тихі години → `/stop` (підписку вимкнено) → job виконано → фейк
Telegram отримав «Бот-тест оплата 1,13 грн» у чат 5001 одразу після «Ви відписалися…».
**Очікувана поведінка:** на мить відправки чат без активної підписки (для повідомлення клієнту —
підписки цього контрагента) каналу бота не отримує, ланцюжок іде далі. Відповіді самого бота
(`/stop` → «Ви відписалися») — без перевірки.
**Фікс:** `SmsProcessor` перед кроком `TELEGRAM_BOT` повідомлення з `meta` перевіряє активну
підписку чату (`TelegramRecipientsService.isChatSubscribed`; клієнту — підписку цього контрагента,
тест — чат того, хто тестує); немає — `FAILED` «Одержувач відписався від Telegram-бота — канал
пропущено» і наступний канал. Тест `telegram-bot.send.spec.ts` «повідомлення правила чекало в
черзі, а одержувач відписався…» (мутація: вимкнути перевірку — червоний). Наживо після фіксу:
`/stop` → job виконано → у Telegram лише «Ви відписалися…», у журналі `FAILED` і далі EMAIL.
**Статус:** [x] виправлено

## Session 2026-10-30 — tester: автоматизація, блок 4 (інтерфейс), живі сценарії 1440 / 390 і ролі

## Bug #1003 — [MEDIUM] Дзвіночок на телефоні: панель сповіщень виходить за правий край екрана

**Файл:** `apps/web/src/components/ui/notification-center.tsx:96`
**Severity:** MEDIUM
**Категорія:** frontend (верстка, BR-AUT-021)

**Опис:** панель відкривається праворуч від дзвіночка (`absolute left-full ml-2`), а ширину обмежує
`max-w-[calc(100vw-5rem)]` — так, ніби дзвіночок стоїть біля лівого краю. У меню телефону він
стоїть на ~92 px (після аватара й імені), тож при 390 px панель — x 132…442: 52 px тексту
сповіщення й посилання «Відкрити документ» обрізано правим краєм. До блоку 4 дзвіночок був
порожнім (localStorage ніхто не наповнював), тепер це робоча функція механіка з планшета/телефона.
**Очікувана поведінка:** панель повністю в межах екрана на 390 px.
**Фактична поведінка:** правий край панелі за межами вікна (знімок `mech-bell-390.png`).
**Фікс:** `max-w-[calc(100vw-9rem)]` — запас від місця дзвіночка в меню (аватар, ім'я), не від краю; `data-testid="notification-panel"`. Наживо 390 px: панель x 132…378. Регресія — E2E `automation.spec.ts` тест 3: механік на 390 px відкриває дзвіночок у меню, правий край панелі ≤ 390 (мутація: повернути 5rem — 442 > 390).
**Статус:** [x] виправлено

## Bug #1004 — [LOW] «Налаштування → Автоматизація» для MECHANIC / RECEPTIONIST / ACCOUNTANT шле запит правил і отримує 403

**Файл:** `apps/web/src/app/(app)/settings/automation/page.tsx:93,117`
**Severity:** LOW
**Категорія:** frontend (ролі, клас Bug #729)

**Опис:** `useAutomationRules(!!employee)` гейтиться наявністю працівника, а не роллю:
`useRequireAuth(['OWNER','ADMIN'])` веде на `/403` ефектом, уже після першого рендеру, тож
механік за прямою адресою отримує `GET /automation/rules` → 403 (двічі — повтор), а з
`?tab=journal` — ще й запити журналу. Масив ролей створюється на кожен рендер — ефект редиректу
перезапускається щоразу.
**Очікувана поведінка:** роль без права — жодного запиту автоматизації, лише перехід на /403.
**Фікс:** `useRequireAuth(MANAGER_ROLES)` (константа модуля) → `isAuthorized` гейтить запит правил, сторінка без права — `null` (журнал і картка не монтуються). Наживо: механік на `/settings/automation?tab=journal` — /403, жодного запиту `/automation/*`. Тест `AutomationPage.roles.test.tsx` (мутація: `useAutomationRules(true)` без раннього `return` — 3 червоні).
**Статус:** [x] виправлено

## Bug #1005 — [LOW] Тихі години: порожній / недонабраний час — «Зберегти» вимкнено мовчки

**Файл:** `apps/web/src/app/(app)/settings/MessagingSettingsSections.tsx:47`
**Severity:** LOW
**Категорія:** frontend (клас Bug #815, T1.3-068)

**Опис:** поле часу, очищене чи набране не до кінця (`21:--` у Chrome дає порожнє значення),
робить `invalid`, кнопка «Зберегти» неактивна — але жодного пояснення, чому. Сервер на той самий
ввід відповідає «Формат “ГГ:ХХ” (00:00–23:59)», а форма до нього не доходить і нічого не каже.
**Очікувана поведінка:** під полем — помилка українською про формат ГГ:ХХ.
**Фікс:** `errorMessage` під полем «Початок» / «Кінець» — `settings:quietHours.invalid` «Вкажіть час у форматі ГГ:ХХ (00:00–23:59)» (uk / en). Наживо: Backspace у полі годин — текст під полем. Тест у `NotificationsTab.automation.test.tsx` (мутація: прибрати `errorMessage` — червоний).
**Статус:** [x] виправлено

## Bug #1006 — [LOW] Картка правила: стрілка списку «Додати канал» / «Додати працівника» відірвана від поля

**Файл:** `apps/web/src/components/ui/AutomationRuleActions.tsx:198,271`
**Severity:** LOW
**Категорія:** frontend (верстка)

**Опис:** `Select` обгортає `<select>` блоковим `div relative`, стрілку ставить `right-2.5` цієї
обгортки. Ширину (`w-56` / `w-64`) передано в `className` самого `<select>`, а обгортка
розтягується на всю ширину картки — стрілка стоїть біля правого краю картки, за 500+ px від поля
(1440 і 390 px, знімки `card-actions-390.png`). На сторінці-списку той самий клас працює лише
тому, що обгортку стискає flex-рядок фільтрів.
**Очікувана поведінка:** стрілка всередині поля.
**Фікс:** ширина — на обгортці (`div w-56` / `w-64`, `data-testid` `add-channel` / `add-employee`), поле — `w-full`. Наживо 1440: стрілка на 552 при правому краї поля 562. Регресія — E2E тест 1: стрілка всередині поля «Додати канал».
**Статус:** [x] виправлено

---

## Session 2026-10-30 — sto-tester: блок «борг (а) — 1» (f8be49ec7^..b73dca8ce) — isCash, NetworkError, LIKE, DST, fmtMoney; живі сценарії 1440 / 390

## Bug #1007 — [HIGH] `POST /payments` приймає `onlinePaymentIntentId`: обхід BR-PAY-023, несторнована оплата, чужий намір

**Файл:** `apps/api/src/modules/payments/payments.dto.ts:62` (знахідка review `2a8d13d34`)
**Severity:** HIGH
**Категорія:** security / business-logic

**Опис:** поле `onlinePaymentIntentId` («внутрішнє: лінк на онлайн-намір», задає лише
`payment-polling.processor`) стояло в публічному `CreatePaymentDto` з `@IsOptional() @IsUUID()`,
тож `forbidNonWhitelisted` його пропускав. Наживо (dev :3000, OWNER): `card_terminal` без рахунку
→ 400 «Безготівкова оплата: оберіть банківський рахунок…», той самий запит + `onlinePaymentIntentId:
<будь-який uuid>` → **201**, оплата без призначення й з `fiscalStatus: QUEUED`. Сторно її → 400
«Онлайн-оплату за QR тут не сторнувати» (BR-PAY-024): помилкову оплату не скасувати жодним шляхом
UI. Крім того, `@unique` поля дозволяє людині зайняти посилання справжнього наміру — тоді
реконсиляція шлюзу знайде «чужий» Payment (`findFirst({ onlinePaymentIntentId })`) і прив'яже намір до нього.
**Очікувана поведінка:** поле в тілі запиту → 400 українською; ставить його лише внутрішній викликач.
**Фікс:** поле прибрано з `CreatePaymentDto`; внутрішній вхід — `interface CreatePaymentInput extends
CreatePaymentDto` (`PaymentsService.create` приймає його). Глобальний ValidationPipe тепер відповідає
400 «Поле "onlinePaymentIntentId" недозволене». Обрано замість перевірки `fromRequest` у сервісі: DTO —
контракт маршруту (Swagger, `api-types.ts` перегенеровано — поля зникли), і поле, якого людина не
задає, не має там бути; перевірка в сервісі лишала б його в контракті й залежала б від прапорця.
Регресія: `payments.cash-register-required.spec.ts` › «POST /payments — внутрішні поля не з тіла
запиту» (через метадані маршруту й `globalPipes()`; мутація — повернути поле в DTO → 2 червоні).
**Залишок у dev-базі:** пробна оплата `358193d2-43d0-419d-a624-22ef643befe0` (0,01, «Restore Test»,
`card_terminal`, намір-фантом) — сторно API відхиляє (BR-PAY-024), прибрати можна лише в БД.
**Статус:** [x] виправлено

## Bug #1008 — [LOW] `POST /payments` приймає `settlementType` (PREPAYMENT / REFUND) з тіла запиту

**Файл:** `apps/api/src/modules/payments/payments.dto.ts:68`
**Severity:** LOW
**Категорія:** business-logic

**Опис:** той самий клас, що #1007: «внутрішнє: тип проводки (рознесення виписки)» лежало в
публічному DTO. Без наряду касир міг провести оплату як `REFUND` чи `PREPAYMENT` — знак балансу
той самий (−1), але тип проводки в історії розрахунків, акті звірки й звітах — хибний.
**Фікс:** разом із #1007 — у `CreatePaymentInput`; у тілі → 400. Той самий тест (кейс `settlementType`).
**Статус:** [x] виправлено

## Bug #1009 — [MEDIUM] Вхід і онлайн-запис: обрив зв'язку з сервером — «Failed to fetch» англійською

**Файл:** `apps/web/src/lib/auth/context.tsx:230`, `apps/web/src/app/booking/page.tsx:41`
**Severity:** MEDIUM
**Категорія:** frontend / i18n (неповний фікс пункту TECH-DEBT §8 L802)

**Опис:** блок увів `NetworkError` у `api-client.ts`, але вхід (`AuthProvider.login`) і публічний
запис `/booking` ходять прямим `fetch`. Наживо (1440, сервер недоступний — `route.abort`): форма
входу показує «Failed to fetch» — саме той екран, який людина бачить, коли сервер СТО впав.
**Очікувана поведінка:** «Немає зв'язку з сервером — перевірте мережу й спробуйте ще раз».
**Фікс:** `NetworkError` / `fetchOrNetworkError` / `isAbortError` винесено в `lib/network-error.ts`
(з `api-client` імпорт у `lib/auth/context.tsx` замкнув би цикл: `api-client → lib/auth → context`);
`api-client` реекспортує `NetworkError`; вхід і `publicFetch` запису — через `fetchOrNetworkError`.
Наживо 390 px: текст українською (`login-offline-after-390.png`). Тест `context.test.tsx` › «login —
обрив зв'язку» (мутація `fetchOrNetworkError(` → `fetch(` — червоний). `depcruise` — 0 циклів.
**Статус:** [x] виправлено

## Bug #1010 — [LOW] НДІ → «Оплата»: відмова сервера лишається над списком після успішного збереження

**Файл:** `apps/web/src/app/(app)/ndi/PaymentsTab.tsx:192,220,252,309`
**Severity:** LOW
**Категорія:** frontend (стан помилки)

**Опис:** обробники вкладки (`togglePayment`, `saveEditPayment`, `createPaymentMethod`,
`deletePaymentMethod`) лише СТАВЛЯТЬ `error`, ніхто не скидає. Новий шлях відмови блоку — ознака
«Готівка» з банківським рахунком (400 «Для готівки кошти надходять лише в касу — оберіть касу»):
наживо 1440 — відмова, «— не вказано —», «Додати» → спосіб створено (201), вікно закрилось, а
червона смуга з відмовою висить над списком, ніби збереження не вдалось.
**Фікс:** `setError('')` на початку кожної дії. Тест `PaymentsTab.destination.test.tsx` › «помилка
попередньої спроби зникає після успішного додавання» (мутація — прибрати скидання в
`createPaymentMethod`, червоний).
**Статус:** [x] виправлено

## Bug #1011 — [MEDIUM] Картки документів: ціна за одиницю — сирий рядок «30.02», ПДВ замовлення — `toFixed`

**Файл:** `apps/web/src/components/ui/work-order/WorksTable.tsx:345`, `work-order/PartsTable.tsx:461`,
`PurchaseOrderCreateModal.tsx:1726,1730`, `StockDocumentCreateModal.tsx:1067`
**Severity:** MEDIUM
**Категорія:** frontend / формат грошей (неповний фікс пункту TECH-DEBT (а) «суми рядків через toFixed», BR-WO-033)

**Опис:** блок перевів СУМИ рядків на `fmtMoney`, але колонка «Ціна, ₴» у картці наряду (роботи й
товари), замовлення постачальнику й складського документа друкує рядок форми як є: наживо (1440,
наряд НРД-2026-004728) — «30.02» поруч із «30,02» у сумі, а «1200» — без розрядів. Колонка «ПДВ»
замовлення постачальнику лишилась на `.toFixed(2)`: prettier переніс виклик на три рядки
(`.toFixed(` / `2,` / `)`), і сканер тесту, що шукав підрядок `.toFixed(2)`, його не бачив.
**Фікс:** ціна й ПДВ — через `fmtMoney`; сканер у `WorksTable.money-format.test.tsx` — регулярний
вираз, стійкий до переносу. Новий кейс «ціна за одиницю — «820,30»». Мутація: повернути
`{line.price || '—'}` і `toFixed` у замовленні — 2 червоні. Наживо: «30,02» у ціні робіт і товарів.
**Статус:** [x] виправлено

## Session 2026-10-30 — sto-tester: блок «чистка API + три доробки» (f19a8d68d^..795331142) — «Зберегти як послугу», «Документи» списку купівлі, рядок рахунку на місці; живі сценарії 1440 / 390, ролі ACCOUNTANT / RECEPTIONIST

## Bug #1012 — [MEDIUM] «Зберегти як послугу»: товар наряду, видалений з каталогу, валить усю послугу (404)

**Файл:** `apps/web/src/app/(app)/work-orders/[id]/SaveAsServiceButton.tsx:63`, `apps/web/src/lib/work-order-to-service.ts:57`
**Severity:** MEDIUM
**Категорія:** frontend / business-logic (BR-WO-036)

**Опис:** роботи, видалені з каталогу, кнопка відсіює (`GET /works?ids=`), а товари — ні: `POST /services`
перевіряє товари з `deletedAt: null` і відхиляє ВСЮ послугу. Наживо (1440, наряд НРД-2026-004866: дві
роботи, одна видалена; два товари, один видалений) — діалог «Один або кілька товарів не знайдено», без
назви товару; зберегти послугу з такого наряду неможливо взагалі. Міграція шаблонів (795331142) обидва
випадки обробляє, UI — лише роботи.
**Очікувана поведінка:** видалений товар пропущено, як роботу; повідомлення каже, скільки позицій пропущено.
**Фікс:** `GET /goods?ids=a,b` (фільтр за id у `GoodQueryDto`, до 200, як у робіт); кнопка питає роботи й
товари паралельно, `buildServiceFromWorkOrder(…, catalogGoodIds)` відсіює відсутні (`skippedGoodIds`), тост
«N позицій, видалених з каталогу, пропущено». Тести: `work-order-to-service.test.ts` (товар поза каталогом),
`SaveAsServiceButton.test.tsx` (товар не йде в POST, текст тосту), `goods.service.spec.ts` (`?ids=` +
`deletedAt: null`), `goods-query.dto.spec.ts` (розбір і межі). Мутації: прибрати 4-й аргумент — червоний;
прибрати `where.id` — червоний. Наживо: POST 201, тост «2 позиції … пропущено».
**Статус:** [x] виправлено

## Bug #1013 — [MEDIUM] Рахунок: змінений на місці рядок після збереження перескакує в кінець (картка й друк)

**Файл:** `apps/api/src/modules/invoices/invoices.service.ts:216,816,1511`
**Severity:** MEDIUM
**Категорія:** backend / порядок рядків документа (BR-INV-024)

**Опис:** рядки рахунку сортуються лише за `sortOrder`, а ручні рядки мають `sortOrder` 0 — порядок
однакових визначав Postgres. Поки рядок не можна було змінити, це не проявлялось; із PATCH на місці
(BR-INV-024) оновлений рядок фізично переїжджає, і наживо після правки рядків А і Б картка (і PDF)
показали В, А, Б.
**Фікс:** спільний `INVOICE_LINE_ORDER` = `sortOrder`, `createdAt`, `id` для картки, дублювання й друку.
Тести: `invoices.line-units.spec.ts` (картка), `invoices.pdf.spec.ts` (друк); мутація — прибрати `createdAt`
— 2 червоні. Наживо: після повторного збереження порядок А, Б, В.
**Статус:** [x] виправлено

## Bug #1014 — [MEDIUM] Рахунок: відмова збереження рядків невидима після «Додати» (помилка в згорнутій шапці)

**Файл:** `apps/web/src/components/ui/InvoiceCreateModal.tsx:867`
**Severity:** MEDIUM
**Категорія:** frontend / стан помилки (BR-INV-024 обіцяє «помилка — у картці»)

**Опис:** «Додати» згортає шапку (`setHeaderCollapsed(true)`), а смуга помилки жила всередині шапки
(`grid-template-rows: 0fr` + `overflow-hidden`). Наживо (1440): правка рядка + новий рядок, PATCH
зламаний через DevTools (500) — картка лишилась відкритою без жодного повідомлення; користувач не знає,
що збереження не відбулось.
**Фікс:** смуга помилки — над шапкою (`role="alert"`). Тест `InvoiceCreateModal.save-order.test.tsx` ›
«збій POST нового рядка»: помилка не всередині згортуваного блоку; мутація — повернути в шапку — червоний.
Наживо: «Тестовий збій» видно над таблицею, повтор зберіг.
**Статус:** [x] виправлено

## Bug #1015 — [LOW] Рахунок: прев'ю зміненого рядка на копійку відходить від збереженого

**Файл:** `apps/web/src/lib/invoice-line-total.ts:34`
**Severity:** LOW
**Категорія:** frontend / прев'ю суми (клас Bug #811)

**Опис:** змінений рядок рахувався пропорцією «стара сума з ПДВ × нова ÷ стара». Сервер (`manualLineVat`)
округлює ПДВ окремо: 0,3 × 111,11 = 33,33 → 40,00; ціна 200 → прев'ю 72,01 / «Разом» 492,19, а збережено
72,00 / 492,18 (наживо, РАХ-2026-004703).
**Фікс:** ставка рядка (`vatRate`) — у формі; змінений рядок: сума з ПДВ дорівнювала сумі рядка («ПДВ у
ціні» / без ПДВ) → нова сума; інакше — сума + `roundMoney(сума × ставка)`, як сервер. Тести
`invoice-line-total.test.ts` (2 нових), мутація — без гілки ставки — червоний. Наживо: 72,00 / 54,00 до й
після збереження.
**Статус:** [x] виправлено

## Bug #1016 — [LOW] Картка списку купівлі: лічильник вкладки «Документи» — лише після першого відкриття вкладки

**Файл:** `apps/web/src/app/(app)/purchase-orders/procurement/ListsView.tsx:419`
**Severity:** LOW
**Категорія:** frontend (BR-PL-020; помічено review)

**Опис:** число на вкладці бралось лише з `onLoad` панелі, тобто після кліку по вкладці; колонка таблиці
те саме число вже знає. Користувач не бачить, що документи є, доки не відкриє вкладку навмання.
**Фікс:** лічильник вкладки — з `usePurchaseListLinkedCounts([listId])` (той самий
`POST /purchase-lists/linked-counts`, ключ під `purchaseListsKeys.all` — перечитується після дій), після
відкриття — з відповіді панелі. Тест «лічильник на вкладці — до першого її відкриття», мутація — червоний.
Наживо: «Документи 1» одразу після відкриття картки (1440, 390, приймальня).
**Статус:** [x] виправлено

## Bug #1017 — [MEDIUM] Замовлення, складський документ, повернення постачальнику: відмова збереження невидима після «Додати» (клас Bug #1014)

**Файли:** `apps/web/src/components/ui/PurchaseOrderCreateModal.tsx`, `StockDocumentCreateModal.tsx`,
`SupplierReturnCreateModal.tsx`
**Severity:** MEDIUM
**Категорія:** frontend / стан помилки (T1.3-102)

**Опис:** у трьох картках «Додати» згортає шапку (`if (showLineInput) setHeaderCollapsed(true)`), а
смуга помилки лишалась усередині згортуваного блоку (`0fr` + `overflow-hidden`), як у рахунку до
Bug #1014. Відмова «Зберегти зміни» → картка відкрита, повідомлення немає. Знайдено гейтом клонів:
той самий блок (тіло картки → шапка → помилка) скопійований у чотири картки.
**Фікс:** спільні `DocumentCardBody` (смуга «видалено» + помилка `role="alert"` НАД шапкою),
`CollapsibleDocumentHeader`, `DocumentHeaderToggle` (`components/ui/document-card-body.tsx`),
`DocumentCloseButton`, `FormCurrencySelect`, `FormWarehouseSelect`, `FieldWithError` — чотири картки на
них. Тести `*.error-visible.test.tsx` (PO, SD, SR): «Додати» → шапка `data-collapsed="true"`, PATCH
падає → `role="alert"` поза шапкою; мутація — помилку в шапку — усі три червоні. Наживо (1440, route
PATCH → 500): замовлення й складський документ — смуга над згорнутою шапкою.
**Статус:** [x] виправлено

## Session 2026-10-31 — sto-tester: етап Г1 «каса й оплати клієнта» (c615bd284^..8ac7cf2e8) — сторно валютної оплати, межі повернень, чиста виручка, НДІ, «Повернення від постачальника»; живі сценарії 1440 / 390, ролі OWNER / ACCOUNTANT / RECEPTIONIST

## Bug #1018 — [MEDIUM] «Пов'язані документи»: оплата в доларах показана як «20,00 ₴», так само у вікні її сторно

**Файли:** `apps/web/src/lib/linked-configs.tsx` (секції «Оплати» рахунку й наряду, `paymentReversalFields`),
`apps/api/src/modules/payments/payment-cash-desk.ts` (`toLinkedPaymentRows`), `invoices.service.ts`,
`work-orders.service.ts` (`linked-documents`), DTO `InvoiceLinkedPaymentRowDto` / `LinkedPaymentRowDto`
**Severity:** MEDIUM
**Категорія:** frontend / гроші (клас Bug #864, T1.1-012)

**Опис:** рядок оплати в «Пов'язаних документах» рахунку й наряду підписувався літералом «₴»
(`${fmt(row.amount)} ₴`), а рядок DTO валюти не мав. Рахунок 120 USD, оплачений трьома платежами
на доларовий рахунок, показував «40,00 ₴», «60,00 ₴», «20,00 ₴». Після №42 (BR-PAY-028) іновалютну оплату
стало можна сторнувати саме звідси — і вікно сторно називало суму «20,00 ₴» замість «20,00 USD».
**Очікувана поведінка:** сума оплати — у її валюті (UAH — «₴», інша — код).
**Фактична поведінка:** завжди «₴».
**Фікс:** `toLinkedPaymentRows` віддає `currencyCode` (select `currency: { code }` у `linked-documents`
рахунку й наряду; DTO обох — `currencyCode: string | null`, api-types перегенеровано); web — `fmtPaymentAmount`
(`fmtBankCurrencySuffix`) у рядку, превʼю й картці сторно. Тести: `invoices.dto-and-linked-docs.spec.ts`,
`work-orders.linked-payments.spec.ts` (+1 кожен), `linked-configs.payment-reversal.test.tsx` (it.each ×3);
мутація (`currencyCode: null` / літерал «₴») — червоні. Наживо (1440, 390): «10,00 USD» у рядку, «Сторнувати
оплату 10,00 USD», картка сторно «Сума 10,00 USD».
**Статус:** [x] виправлено

## Bug #1019 — [LOW] Каса з вимкненою «Готівкою»: відмова називає код «cash» і радить «оберіть інший» — у касі вибору немає

**Файл:** `apps/api/src/modules/cash-registers/cash-desk.service.ts:296` (BR-CASH-031)
**Severity:** LOW
**Категорія:** api / текст помилки

**Опис:** оплата контрагента чи постачальнику в касі при вимкненому способі `cash` (№80) відповідала
спільним `err.payment.methodUnavailable` з параметром-кодом: «Спосіб оплати «cash» не знайдено, вимкнено
або видалено — оберіть інший у довіднику». Касир не обирає спосіб у картці каси (він завжди «Готівка»),
тож порада хибна, а код англійською. Наживо (1440, OWNER): картка «Внести готівку» → «Оплата
контрагента» → смуга з цим текстом.
**Очікувана поведінка:** «Спосіб оплати «Готівка» вимкнено в НДІ → «Оплата» — увімкніть його, щоб
приймати й видавати оплати через касу».
**Фікс:** свій ключ `err.cash.cashMethodDisabled` (uk/en) з назвою способу з довідника (`select name`), запасне —
код. BR-CASH-031 у `cash.md` оновлено. Тест `cash-desk.validation.spec.ts` «текст називає спосіб назвою і радить
увімкнути» + наявні it.each тепер чекають «увімкніть»; мутація (старий ключ) — 5 червоних. Наживо: 400 «Спосіб
оплати «Готівка» вимкнено або видалено в НДІ («Оплата») — увімкніть його…», `cash` увімкнено назад.
**Статус:** [x] виправлено

## Bug #1020 — [HIGH] «Оплатити» в картці замовлення постачальнику створює оплату й одразу її скасовує

**Файл:** `apps/web/src/hooks/api/useSupplierPayments.ts` (`useConfirmSupplierPayment`),
`apps/web/src/components/ui/SupplierPaymentCreateModal.tsx` (`onValid` / `settlePayment`)
**Severity:** HIGH
**Категорія:** web ↔ api контракт / гроші й нумерація

**Опис:** з 2026-10-25 (`a0e3890c2`) `POST /supplier-payments/:id/confirm` має `@RequireIdempotencyKey()`,
а web шле його без заголовка `Idempotency-Key`. Вікно оплати робить create → confirm, отримує 400 і, як
задумано на відмову проведення, скасовує щойно створену чернетку. Наживо (dev :3001, OWNER, 1440):
картка `ЗАМ-2026-002760` (Замовлено) → «Оплатити» → каса «Грн каса», 1 ₴ → «Оплатити»: `POST
/supplier-payments` 201, `POST …/confirm` 400 «Потрібен заголовок Idempotency-Key…», `GET …` 200, `POST
…/cancel` 200. Оплатити постачальнику з картки замовлення неможливо, а кожна спроба лишає скасований
документ і витрачений номер.
**Очікувана поведінка:** одна дія «оплатити» — проведена оплата або нічого (TECH-DEBT (б) №34).
**Фікс:** етап Г2 №34 (BR-SUPPAY-013) — `POST /supplier-payments/pay`: створення й проведення в одній
транзакції з `Idempotency-Key`, номер документа рухається в тій самій транзакції й відкочується разом із нею
(`DocumentNumberService.next(…, tx)`); каса — та сама дія. Web шле ключ на відкриття вікна; create → confirm →
cancel, `pendingIdRef` і `settlePayment` прибрано. Тести: `supplier-payments.pay.spec.ts`,
`supplier-payments.pay-rollback.integration.spec.ts` (жива БД: номер не витрачається),
`SupplierPaymentCreateModal.test.tsx`, E2E `supplier-payment-pay.spec.ts` («Оплатити» → `CONFIRMED:150`, жодної
скасованої). Наживо (:3010/:3012, OWNER): один `POST /supplier-payments/pay` 201, скасованих оплат немає.
**Статус:** [x] виправлено

## Session 2026-10-31 — sto-tester: етап Г2 «постачальники» (29fb5d7e3..7f4983061) — оплата однією дією, чернетки, підстава за статусом, ключ прийому, банк ↔ каса; живі сценарії 1440 / 390, ролі OWNER / ACCOUNTANT / STOREKEEPER

## Bug #1021 — [CRITICAL] Каса: оплата клієнта й оплата постачальнику читають відповідь ПІСЛЯ коміту — повтор із тим самим ключем проводить другу оплату

**Файл:** `apps/api/src/modules/cash-registers/cash-desk.service.ts` (`payByCounterparty`, `payToSupplier`, `readRowOf`)
**Severity:** CRITICAL
**Категорія:** business-logic / гроші / ідемпотентність

**Опис:** `POST /cash-registers/:id/operations` стоїть під `@RequireIdempotencyKey()`. Приводи «Оплата контрагента» і
«Оплата постачальнику» проводять оплату (`PaymentsService.create` / `SupplierPaymentsService.createAndConfirm`, кожна
у своїй транзакції), а рядок каси для відповіді `readRowOf` читав окремим запитом уже після коміту. Якщо це читання
падає (обрив з'єднання, тайм-аут пулу), обробник кидає 500, `IdempotencyInterceptor` знімає резервацію ключа — і
повтор клієнта з тим самим ключем проводить ДРУГУ оплату (гроші й борг двічі). Той самий клас, що review виправив у
`createAndConfirm` (`a1ebd73f5`).
**Очікувана поведінка:** відповідь формується з даних, записаних у транзакції оплати.
**Фікс:** писачі каси повертають створений рядок нагору: `CreatePaymentOptions.onCashRow` і
`createAndConfirm(…, { onCashRow })` — рядок, який повернув `CashService.createOperation` у транзакції, віддається
приймачу після коміту; `confirmInTx` повертає свій рядок. `readRowOf` прибрано, каса бере рядок із приймача
(`rowSink`). Тести: `cash-desk.client.spec.ts`, `cash-desk.supplier.spec.ts` («журнал каси після коміту не
перечитується» — читання журналу кидає, операція проходить), `payments.cash-register-required.spec.ts`,
`supplier-payments.pay.spec.ts` («приймачу onCashRow після коміту»). Мутація (старі сервіси) — 4 червоних.
**Статус:** [x] виправлено

## Bug #1022 — [HIGH] Прийом замовлення: відповідь читається після коміту — повтор часткового прийому оприбутковує товар удруге

**Файл:** `apps/api/src/modules/purchase-orders/purchase-orders.service.ts` (`receive`, `return this.findOne` після `$transaction`)
**Severity:** HIGH
**Категорія:** business-logic / склад і борг / ідемпотентність

**Опис:** `POST /purchase-orders/:id/receive` з Г2 під ключем ідемпотентності (TECH-DEBT (б) №40), але відповідь
`findOne` читалась після коміту. Впале читання знімає резервацію ключа; повтор ЧАСТКОВОГО прийому читає вже новий
`receivedQty`, CAS рядків сходиться — RECEIPT і SUPPLIER_CHARGE удруге. Ключ, доданий саме проти подвоєння прийому,
у цьому сценарії не захищав.
**Фікс:** `findOne(…, { db: tx })` — відповідь з транзакції прийому. Тест `purchase-orders.receive-ledger.spec.ts`
«відповідь читається В транзакції прийому»; мутація (старий сервіс) — червоний.
**Статус:** [x] виправлено

## Bug #1023 — [HIGH] Банк: внесення платежу з рознесенням (вихідні види) читає відповідь після коміту — повтор вносить і розносить удруге

**Файл:** `apps/api/src/modules/bank-statements/bank-reconciliation.service.ts` (`createAllocated`, `loadResponse`)
**Severity:** HIGH
**Категорія:** business-logic / гроші / ідемпотентність

**Опис:** `POST /bank-statements/transactions` під ключем; вставка рядка й рознесення (витрата, зарплата, переказ,
повернення клієнту, зняття готівки) — одна транзакція, а `loadResponse` — після неї. Впале читання → ключ знято →
повтор вносить новий рядок (`externalId` випадковий) і проводить витрату / касове надходження вдруге.
**Фікс:** `loadResponse(…, tx)` усередині транзакції. Тест `bank-reconciliation.create-allocated.spec.ts`
«відповідь читається в транзакції вставки й рознесення»; мутація — червоний.
**Лишається:** шлях вхідних видів і нової оплати постачальнику з виписки — кілька власних транзакцій за задумом
(BR-BANK-041), останнє читання там поза транзакцією; виправлення потребує переробки на одну транзакцію.
**Статус:** [x] виправлено (одно-транзакційний шлях)

## Bug #1024 — [MEDIUM] Проведення чернетки, сторно в касі й безготівкове сторно: відповідь після коміту — повтор із ключем отримує 400 замість збереженої відповіді

**Файл:** `apps/api/src/modules/supplier-payments/supplier-payments.service.ts` (`confirm`),
`apps/api/src/modules/cash-registers/cash-desk.service.ts` (`reverse` → `getHistoryRow`),
`apps/api/src/modules/payments/payments.service.ts` (`reverseNonCash` → `findOne`)
**Severity:** MEDIUM
**Категорія:** api contract / ідемпотентність

**Опис:** ті самі маршрути під ключем читали відповідь після коміту. Подвоєння тут тримають CAS (`DRAFT→CONFIRMED`,
`reversedAt: null`, унікальний `reversalOfId`), але впале читання знімало резервацію, і повтор отримував 400 «уже
проведено / сторновано» замість збереженої відповіді — контракт MV-M2 («повтор віддає збережене тіло») порушено.
**Фікс:** відповідь читається в транзакції: `readDetailInTx` у `confirm`, `getHistoryRow(…, tx)` (довідки рядка
історії — тим самим клієнтом), `findOne(…, tx)` у `reverseNonCash`. Тести: `supplier-payments.confirm.spec.ts`,
`cash-desk.reverse.spec.ts`, `payments.reverse-noncash.spec.ts`; мутація — 3 червоних. Попутно: мок
`getHistoryRow` у `cash-desk.spec-fixture.ts` мав переставлені аргументи (шукав рядок за id каси).
**Статус:** [x] виправлено

## Bug #1025 — [MEDIUM] «Оплатити» з банківського рахунку записує оплату постачальнику способом «Готівка»

**Файл:** `apps/web/src/components/ui/SupplierPaymentCreateModal.tsx` (вибір способу оплати)
**Severity:** MEDIUM
**Категорія:** frontend / дані оплати

**Опис:** спосіб ставився один раз — перший активний у довіднику («Готівка») — і не йшов за джерелом коштів.
Наживо (OWNER, 1440): картка `ЗАМ-2026-002808` → «Оплатити» → «Банківський рахунок» → «000 E2E Банк UAH
(рознесення)», 50 → `POST /supplier-payments/pay` з `"sourceType":"BANK_ACCOUNT","method":"cash"` → 201,
`ОПП-2026-001147` — безготівкова оплата в документі значиться готівковою.
**Фікс:** `methodForSource` — каса → готівковий спосіб (`isCash`), рахунок → безготівковий («Банківський
переказ», якщо є); обраний вручну спосіб лишається, доки він того самого роду. Тест
`SupplierPaymentCreateModal.test.tsx` (2 кейси), мутація — червоні.
**Статус:** [x] виправлено

## Bug #1026 — [LOW] Вікно оплати постачальнику: «Сума, ₴» для каси чи рахунку в іншій валюті

**Файл:** `apps/web/src/components/ui/SupplierPaymentCreateModal.tsx`, `locales/{uk,en}/supplierPayments.json` (`create.amount`)
**Severity:** LOW
**Категорія:** frontend / валюта

**Опис:** підпис суми — літерал «Сума, ₴» у перекладі, хоч оплата йде у валюті джерела (BR-SUPPAY-011): для
доларового рахунку людина бачила «₴» над сумою в доларах.
**Фікс:** «Сума, {валюта джерела}» — `fmtBankCurrencySuffix(currencyCode)` обраної каси / рахунку (як у
`BankTransactionCreateModal`); ключ без «₴». Тест у тому ж файлі («Сума, USD»).
**Статус:** [x] виправлено

## Bug #1027 — [LOW] Повторне «Оплатити» з картки замовлення без жодної правки на Escape питає «Є незбережені зміни»

**Файл:** `apps/web/src/components/ui/SupplierPaymentCreateModal.tsx` (ефект відкриття: `reset` + `setValue` передзаповнення)
**Severity:** LOW
**Категорія:** frontend / вкладені модалки

**Опис:** після першої оплати з картки замовлення (OWNER і ACCOUNTANT) друге вікно «Оплатити», в якому нічого
не чіпали, на Escape показувало «Є незбережені зміни — Покинути без збереження?». Передзаповнення
(постачальник, замовлення, залишок) клалось `setValue` поверх порожньої бази `reset()`, і після вже зміненої
першої форми RHF вважав нову зміненою. Наживо на коді HEAD — 2 з 2 повторів із питанням; з фіксом — 0 з 2.
**Фікс:** передзаповнення — частина бази `reset({...emptyDefaults(), ...prefill})`. Тест «вікно з
передзаповненням закривається без питання про незбережені зміни» (перше вікно змінене → закрито → знову
відкрите → «Закрити»); мутація — червоний.
**Статус:** [x] виправлено

## Bug #1028 — [MEDIUM] Картки документів на телефоні — смужка завширшки 174px

**Файл:** `apps/web/src/components/ui/modal.tsx` (`sizeWidths.content`)
**Severity:** MEDIUM
**Категорія:** frontend / мобільна верстка (спільний примітив)

**Опис:** `size="content"` (картки замовлення, наряду, рахунку, складського документа, повернення постачальнику,
пропозицій) мав `max-width: calc(100vw - 216px)` — мінус ширина бічного меню, якого на телефоні немає. При 390px
картка замовлення `ЗАМ-2026-002808` — 174px: поля обрізані, кнопки нижньої панелі вилазять за картку
(`.playwright-mcp/g2-po-card-390.png`). Перед Г2 так само — у `git diff 29fb5d7e3` верстку не чіпали.
**Фікс:** `max(calc(100vw - 216px), 768px)` — на десктопі як було (1440 → 1224px, 1024 → 808px), на телефоні
обмежує `w-full` у контейнері з відступами (390 → 358px, `g2-po-card-390-fixed.png`). Тест `modal.test.tsx`
«size="content": … не вужче 768px»; мутація — червоний.
**Статус:** [x] виправлено

## Bug #1029 — [MEDIUM] Оплата постачальнику з картки замовлення: у журналі каси немає «Підстави» — бухгалтер не відкриває замовлення з історії каси

**Файл:** `apps/api/src/modules/supplier-payments/supplier-payments.service.ts` (`confirmInTx`, рядок каси)
**Severity:** MEDIUM
**Категорія:** business-logic / журнал каси

**Опис:** рядок каси оплати постачальнику отримував підставу лише з картки касової операції. Оплата з вікна
«Оплатити» картки замовлення (головний шлях Г2) і проведення старої чернетки давали в історії каси «Підстава —»,
хоч оплата прив'язана до замовлення. Наживо (бухгалтер, 1440): 6 рядків `ОПП-2026-001151…001156` за
`ЗАМ-2026-002808` — без посилання; відкрити замовлення з історії каси (`?open=`, BR-PO-015) було нічим. Клієнтська
сторона так уже робить (BR-CASH-030, `cashRowBaseDocument`).
**Фікс:** BR-CASH-033 — оплата за замовленням пише в рядок каси `PurchaseOrder` / id замовлення; підстава з
картки касової операції має перевагу. Тест `supplier-payments.pay.spec.ts`, мутація — червоний. Наживо:
`ОПП-2026-001158` → рядок каси з «ЗАМ-2026-002808», клік бухгалтера відкриває картку
(`g2-accountant-open-from-cash-1440.png`).
**Статус:** [x] виправлено

## Session 2026-10-31 — sto-tester: етап Г3 «наряд, рахунок, склад, телефон» (45eef5dfe..c08a9cba2) — ПДВ рахунку з наряду, акт і рахунок наряду «Оплачено», склад послуги, оплата з картки рахунку, 390 px; живі сценарії 1440 / 390, ролі OWNER / ACCOUNTANT / RECEPTIONIST

## Bug #1030 — [MEDIUM] Рахунок з наряду з невідомим ПДВ: помилка радить «перерахувати наряд», а завершений наряд не редагується

**Файл:** `packages/shared/src/i18n/messages.{uk,en}.ts` (`err.invoice.workOrderVatRateUnknown`), `apps/api/src/modules/invoices/invoices.service.ts` (`writeLinesFromWorkOrder`)
**Severity:** MEDIUM
**Категорія:** business-logic / повідомлення помилки

**Опис:** наряд, порахований за ставкою, якої в довіднику вже немає (ставку змінили), на «Виставити рахунок» /
«Оновити з наряду» отримує 400 «…Перерахуйте наряд за чинною ставкою». Наряд «Виконано» / «Виставлено» /
«Оплачено» не редагується і назад у роботу не переходить (FSM), тож порада нездійсненна: рахунок не створити
ніяк. Наживо: `НРД-2026-004965` (13 %, ставку змінено на 14 %) — сторінка і картка; `НРД-2026-004964` — «Оновити з
наряду» після зміни ставки 7 → 8 %. Через картку наряд уже «Виставлено» без рахунку. Вихід є: ставки довідника
враховуються й вимкнені (BR-INV-002), тож достатньо додати ставку наряду в НДІ.
**Очікувана поведінка:** помилка називає ставку наряду (≈13 %) і дію, яку можна виконати: додати її в НДІ → Ставки ПДВ (можна вимкненою).
**Фікс:** повідомлення з параметром `{{rate}}` — наближена ставка наряду (`workOrderVatRateLabel`: ПДВ / сума без
ПДВ, до сотих, «13» / «7,5») і дія: «Додайте ставку 13 % в НДІ → Ставки ПДВ (можна вимкненою) і повторіть». Тест
`invoices.create-from-work-order.spec.ts` (≈20,01 %, «НДІ → Ставки ПДВ», без «Перерахуйте наряд»); мутація (старий
текст) — червоний. Наживо: 400 з «≈13 %» → вимкнена ставка 13 % у довіднику → «Виставити рахунок» на
`НРД-2026-004965` дав `РАХ-2026-004902` на 1 771,81 (= наряд).
**Статус:** [x] виправлено

## Bug #1031 — [MEDIUM] Картки наряду, складського документа і повернення на 390 px: шапка виходить за край — дата обрізана, «Статус» недосяжний

**Файл:** `apps/web/src/components/ui/{CreateWorkOrderModal,StockDocumentCreateModal,SupplierReturnCreateModal}.tsx` (`headerContent`)
**Severity:** MEDIUM
**Категорія:** frontend / мобільна верстка

**Опис:** після Bug #1028 картки на телефоні на всю ширину, але шапка (`flex items-center gap-6` без переносу)
лишилась одним рядком: у картці наряду `scrollWidth` 763 при 390, у складському документі 771, у поверненні 549.
Поле дати обрізане, перемикач статусу (кроки FSM) — за правим краєм, дійти до нього нічим. Рахунок і замовлення
вже з `flex-wrap` — тому в них усе на місці.
**Очікувана поведінка:** шапка переноситься, як у картках рахунку й замовлення.
**Фікс:** шапка трьох карток — `flex flex-wrap items-center gap-x-6 gap-y-2 min-w-0`, як у рахунку. Сторож
`document-card-phone-layout.census.test.ts` (усі картки з `headerContent`); мутація — червоний. Наживо 390: картки
наряду, складського документа, повернення — `scrollWidth = clientWidth = 390`, «Статус» видно; 1440 — без змін.
**Статус:** [x] виправлено

## Bug #1032 — [LOW] Таблиці рядків замовлення, складського документа і повернення на 390 px — стовпці стиснуті, заголовки налазять, замовлення обрізане

**Файл:** `apps/web/src/components/ui/{PurchaseOrderCreateModal,StockDocumentCreateModal,SupplierReturnCreateModal}.tsx`
**Severity:** LOW
**Категорія:** frontend / мобільна верстка

**Опис:** `table w-full table-fixed` без мінімальної ширини: при 390 таблиця 306–308 px, заголовки «АРТИКУЛ»/«ОД»,
«К-СТЬ»/«ОД», «ЦІНА»/«СУМА» налазять один на одного; у замовленні обгортка `overflow-hidden` ріже 30 px стовпців.
**Очікувана поведінка:** таблиця гортається всередині картки (`overflow-x-auto` + `min-w`), як у картці рахунку.
**Фікс:** таблиця гортається в картці — обгортка `overflow-x-auto`, `min-w` 880 / 560 / 640 px (підібрано
виміром: менше — заголовки «ОТРИМАНО», «К-СТЬ» обрізаються). Той самий сторож; мутація — червоний. Наживо 390:
заголовки без накладання.
**Статус:** [x] виправлено

## Bug #1033 — [LOW] Подвійний клік «Сформувати акт» / «Виставити рахунок» — другий запит і хибна помилка після успіху

**Файл:** `apps/web/src/app/(app)/work-orders/[id]/PageClient.tsx` (`generateAct`, `signAct`), `.../InvoiceSection.tsx` (`createInvoice`, `refreshInvoice`), `apps/web/src/hooks/useWorkOrderActions.ts` (`handleInvoice`)
**Severity:** LOW
**Категорія:** frontend / подвійне надсилання (клас Bug #630)

**Опис:** гейт лише `loading`/`disabled` через рендер. Два кліки в одному такті (наряд «Оплачено» `НРД-2026-004970`):
два POST акта і два POST рахунку; сервер другий відхилив, але на сторінці — червона смуга «Для цього наряду вже
існує активний акт» і тост «Інший користувач щойно виставив рахунок…» поруч із щойно створеними актом і рахунком.
Картка наряду «Виконано» (`НРД-2026-004973`): два переходи в «Виставлено», другий — 400.
**Очікувана поведінка:** синхронний ref-гейт першим рядком обробника — один запит, без помилки.
**Фікс:** синхронні ref-гейти першим рядком: `actBusyRef` (сформувати / підписати акт), `busyRef` у
`InvoiceSection` (створити / оновити), `invoiceBusyRef` у `useWorkOrderActions` (створити / оновити). Тести
`PageClient.role-gate`, `InvoiceSection`, `useWorkOrderActions.invoice-find`; мутація (гейти прибрано) — три
червоні. Наживо: `НРД-2026-004974` (сторінка, «Оплачено») і `НРД-2026-004975` (картка, «Виконано») — подвійний клік дає по одному POST, помилок немає.
**Статус:** [x] виправлено

## Session 2026-10-31 — sto-fixer: знахідки після етапу Г3 (рішення власника про ставку ПДВ, порядок «рахунок → перехід», ролі картки наряду) — наживо на :3001, ролі OWNER / ACCOUNTANT

## Bug #1034 — [HIGH] Число застосованої ставки ПДВ змінюється на місці — наряди, пораховані за старою ставкою, без рахунку

**Файл:** `apps/api/src/modules/settings/settings.service.ts` (`updateTaxRate`), `apps/web/src/app/(app)/ndi/TaxRatesTab.tsx`
**Severity:** HIGH
**Категорія:** backend / гроші (BR-INV-002)

**Опис:** `PATCH /settings/tax-rates/:id { rate: 7 }` на ставці 20 % проходив без перевірки. Рахунок з наряду бере лише
ставку довідника, що дає рівно ПДВ наряду (BR-INV-002), тож наряди, нараховані за 20 %, після «20 → 7» більше не
отримували рахунку (`err.invoice.workOrderVatRateUnknown`).
**Очікувана поведінка (рішення власника 2026-10-31, BR-INV-027):** число ставки, вже застосованої в документах
організації (рядки рахунків і замовлень постачальнику, нараховані наряди), не змінюється — 400 «…Додайте нову
ставку, а цю вимкніть»; назва й активність змінюються.
**Фікс:** перевірка в `updateTaxRate` (`usedTaxRates` — один SQL з трьома джерелами), `GET /settings/tax-rates`
віддає `inUse`; НДІ — поле числа застосованої ставки недоступне з поясненням, PATCH шле лише назву. i18n uk/en.
Тести: `settings.tax-rate-in-use.spec.ts` (6; мутація — без перевірки → червоний), E2E `ndi.spec.ts` (жива БД).
Наживо: «ПДВ 20%» — `inUse: true`, PATCH 21 → 400 з порадою; незастосована 14 → 15 → 14 — 200; у НДІ поле
недоступне, «Зберегти» шле `{"name":"ПДВ 20%"}` → 200.
**Статус:** [x] виправлено

## Bug #1035 — [MEDIUM] «Виставити рахунок» у картці наряду «Виконано»: збій створення лишав наряд «Виставлено» без рахунку

**Файл:** `apps/web/src/hooks/useWorkOrderActions.ts` (`handleInvoice`)
**Severity:** MEDIUM
**Категорія:** frontend / порядок дій (FSM без зворотного переходу)

**Опис:** обробник спершу переводив наряд у «Виставлено», потім `POST /invoices/from-work-order/:id`. Збій створення
(ставка ПДВ поза довідником, мережа) лишав наряд «Виставлено» без рахунку — назад у «Виконано» FSM не пускає.
Бухгалтер (рахунок створювати може, переводити наряд — ні) отримував 403 на переході й рахунку не мав.
**Очікувана поведінка:** спершу рахунок (сервер приймає «Виконано», `WO_INVOICE_CREATABLE_STATUSES`), потім перехід.
**Фікс:** порядок «рахунок → перехід» у web (серверний перехід у транзакції створення відкинуто: FSM нарядів —
лише `WorkOrdersService.transition`, і `createFromWorkOrder` кличуть також зі сторінки рахунків, де переходу немає).
Відхилений перехід після створеного рахунку — помилка «Рахунок № … створено, але наряд не переведено…».
Ролі без `POST /work-orders/:id/transition` (`WO_TRANSITION_ROLES`) лише створюють рахунок. Ref-гейт подвійного
кліку (Bug #1033) і покоління `/find` збережено. Тести: `useWorkOrderActions.invoice-find.test.ts` (6; мутація —
перехід перед POST → 5 червоних). Наживо: `НРД-2026-002737` — POST заблоковано (500) → лише POST, переходу немає,
наряд «Виконано», помилка; повтор → POST, потім `transition`, наряд «Виставлено» з одним рахунком.
**Статус:** [x] виправлено

## Bug #1036 — [MEDIUM] Бухгалтер відкриває картку наряду — 403 на довідниках, залишках і перевірці зайнятості

**Файл:** `apps/web/src/hooks/useReferenceData.ts`, `apps/web/src/hooks/useStockTotals.ts`, `apps/web/src/components/ui/CreateWorkOrderModal.tsx`
**Severity:** MEDIUM
**Категорія:** frontend (ролі, клас Bug #729)

**Опис:** картка наряду для будь-якої ролі запитувала `GET /lifts`, `GET /vehicles?counterpartyId=…`,
`GET /goods/stock-totals` і `POST /calendar/slots/check-conflicts`; бухгалтер (читає наряд, але не ці ресурси) щоразу
отримував 403. Знахідка називала два перші; наживо знайшлись ще два (картка із запчастинами й підйомником).
**Очікувана поведінка:** 0 відповідей 403; авто й підйомник у полях картки — з самого наряду.
**Фікс:** `WO_REFERENCE_READ_ROLES` (дзеркало `@Roles` чотирьох маршрутів) гейтить запити; роль без довідника отримує
в полі «Авто» `vehicleSummary` наряду, у «Підйомник» — `liftName` (`vehicleLabel`, `seedOwnLift`). Права на api не
розширювались. Тести: `useReferenceData.roles.test.ts` (дзеркало `@Roles`, бухгалтер / приймальня, залишки),
`CreateWorkOrderModal.role-requests.test.tsx`; мутації (гейти прибрано, підпис авто з наряду прибрано) — червоні.
Наживо: бухгалтер, `НРД-2026-002737` і `НРД-2026-003355` (підйомник, запчастина) — 0 відповідей 403, «Авто» й
«Підйомник» заповнені.
**Статус:** [x] виправлено

---

## Session 2026-11-01 — sto-tester: RETURN по рядку (18c9432e3, 1398ba468) — скасування «Виконаного» наряду, партії й залишки; живі сценарії через API :3000

Наживо (OWNER, головний склад + другий склад): два рядки різних товарів; два рядки одного товару зі спільної
партії (другий — span на 2 партії); один рядок — span на 3 партії з трьома паралельними «Скасувати» (201 / 400 / 400);
той самий товар на двох складах; три рядки одного товару на весь залишок. У кожному — залишок і `remainingQty`
кожної партії після «Скасувати» дорівнюють стану до списання, Σ активних партій == залишок, повторне
скасування — 400. Записи `BatchConsumption` (читання postgres MCP) — по рядку, повернення з ключем рядка.

## Bug #1037 — [HIGH] Скасування наряду повертає на склад перерахунок за ПОТОЧНИМ коефіцієнтом одиниці, а не списане

**Файл:** `apps/api/src/modules/work-orders/work-order-stock-effects.service.ts` (`returnPartsAndCredit`)
**Severity:** HIGH
**Категорія:** business-logic (склад)

**Опис:** RETURN рахувався як `part.quantity × коефіцієнт GoodUoM` на мить скасування. Коефіцієнт одиниці товару
змінюється `PATCH /goods/:id/uoms/:uomId` у будь-який час, зокрема між «Виконано» і «Скасувати». Наживо: 2 «Пак»
при коефіцієнті 10 списали 20 шт (залишок 50 → 30). Коефіцієнт 12 → «Скасувати» → залишок 54, Σ партій 50 (4 одиниці
без партій — інваріант BR-INVT-014 зламано, бо партії обмежено списаним рядком). Коефіцієнт 1 → залишок 32, партії 32
(18 шт не повернулись).
**Очікувана поведінка:** повертається рівно списане рядком: залишок і партії — 50.
**Фікс:** кількість RETURN — Σ від'ємних `BatchConsumption` рядка (`groupBy documentLineId`, документ наряду, org);
рядок без записів (списання до появи `documentLineId`) — перерахунок, як раніше. Правило BR-WO-039 у дос'є наряду.
Тести: `work-order-stock-effects.return-qty.spec.ts` (4; мутація — повернути `part.quantity × coeff` → 3 червоні).
Наживо після фіксу: обидва напрямки зміни коефіцієнта — залишок 50, Σ партій 50; п'ять сценаріїв вище — без змін.
**Статус:** [x] виправлено

---

## Session 2026-11-01 — sto-tester: очищення реквізитів контрагента (21713db6b, 9afce727b) — живий браузер :3001, API :3000, postgres MCP

Наживо (OWNER): картка `/counterparties/:id` — заповнити IBAN (`р/р ua21 3223 …`), e-mail, ЄДРПОУ, юр. адресу,
банк → у БД `iban` = `UA213223130000026007233566001`; очистити IBAN, e-mail, ЄДРПОУ, адресу → усі `null`, `iban`
`null`, «Банк» (не чіпали) лишився. Модалка зі списку (`?open=`): зміна «Нотаток» не стерла ні реквізит, ні ЄДРПОУ
(якого в рядку списку немає); очищення IBAN, e-mail, адреси, телефону, форми власності → `null`. Нова картка з
модалки з IBAN → `iban` нормалізований. Виписка: dry-run `POST /bank-statements/import/preview` (CSV, без запису) —
рядок з `payerIban` нового контрагента → `matched`, `matchReason: iban`, `matchConfidence: 1`; чужий IBAN → `notFound`.

## Bug #1038 — [MEDIUM] Модалка контрагента зі списку і щойно створений: ЄДРПОУ порожній, хоч збережений

**Файл:** `apps/web/src/components/ui/CounterpartyEditModal.tsx` (форма з пропа `counterparty`)
**Severity:** MEDIUM
**Категорія:** frontend

**Опис:** `edrpou` — detail-only: список `GET /counterparties` і відповідь `POST /counterparties` його не віддають
(`toDto` без `includeEdrpou`). Сторінка контрагентів передає в модалку рядок списку (і після створення — відповідь
POST), а модалка заповнює форму з пропа → поле «ЄДРПОУ» порожнє. Наживо: контрагент з ЄДРПОУ `12345678`, відкритий зі
списку, — поле порожнє; новий контрагент, створений з ЄДРПОУ `87654321`, — після «Зберегти» модалка лишається
відкритою, а щойно введений ЄДРПОУ «зник». Очистити ЄДРПОУ з такої модалки неможливо (його не видно), і з BR-CP-018
`counterpartyPatchBody` його й не шле — поле, якого немає в `original`, не стирається, тож даних не губить, але
бачить користувач неправду.
**Очікувана поведінка:** модалка показує збережений ЄДРПОУ звідки б її не відкрили; очищення ЄДРПОУ шле `null`.
**Фактична поведінка:** порожнє поле, хоч у БД значення є.
**Фікс:** модалка, якщо в пропі немає ключа `edrpou`, дочитує `GET /counterparties/:id` і ставить ЄДРПОУ через
`reset(…, { keepDirtyValues: true })` (не `resetField`: поле в згорнутій секції ще не зареєстроване, і `resetField`
його мовчки пропускав — наживо перевірено); дочитане йде в `original` для `counterpartyPatchBody`. Тести:
`CounterpartyEditModal.test.tsx` +2 (мутація — вимкнути дочитування → кейс «очищене — edrpou: null» червоний).
Наживо після фіксу: модалка зі списку показує `12345678`, очищення → `edrpou` `null` у БД, «Банк» лишився; нова
картка з ЄДРПОУ `11223344` після «Зберегти» показує його; Escape без змін закриває без питання.
**Статус:** [x] виправлено

### Знахідка без фіксу (за брифом): інші update-схеми не очищають рядкові поля

`optionalString()` у PATCH-схемах `@sto/shared` перетворює `''` і `null` на `undefined` → «не чіпати»; PATCH з
порожнім полем відповідає 200 і нічого не очищає. Клас Bug #891 / BR-CP-018.

- **vehicle** (`vehicleUpdateSchema`: vin, licensePlate, fuelType, color, notes, transmissionType, driveType,
  bodyType, engineCode): наживо — картка авто `/vehicles/:id` → «Редагувати» → очистити «Колір» і «Нотатки» →
  «Зберегти» → PATCH 200, у БД `color = 'red'`, `notes` старі. Картка шле `notes: notes ?? null` — тобто очищення
  нотаток колись працювало, а схема `null` тепер з'їдає. API: `{"color":"","notes":null}` → без змін.
- **good** (`goodUpdateSchema` = `goodFormSchema.partial()`: sku, unit, category, barcode, notes): API
  `{"barcode":"","notes":null}` → 200, без змін.
- Статично той самий шлях (наживо не перевірено): employee (phone, email, dateOfHire, dateOfFire), work-order
  (`description`, рядок і запчастина — `notes`), invoice / purchase-order / stock-document / supplier-return
  (`notes`).

---

## Session 2026-11-04 — sto-tester: очищення полів у картках (b43b830a6..f1ded7387) — живий браузер :3001, API :3000, postgres MCP

Наживо (UI → БД): працівник (телефон, дата прийому → NULL; e-mail, дата звільнення, схема — без змін), товар з рядка
списку (артикул → NULL, `skuNormalized` NULL; категорія-рядок, нотатки, одиниця «л», штрихкод — без змін), швидке
редагування авто з картки контрагента (VIN → NULL; колір, нотатки, пальне, пробіг — без змін), картка авто (колір і
пальне → NULL; нотатки без змін), наряд — опис зі сторінки наряду і з модалки списку (→ NULL; пріоритет, дата без
змін), рахунок, замовлення постачальнику, складський документ, повернення постачальнику (нотатки → NULL). Усе
очищення працює; поле, якого не чіпали, не змінюється.

## Bug #1039 — [MEDIUM] Дати працівника через API: 31.02 «перекочується» в 03.03, довільний текст стає датою, рік 0000 / 5+ цифр — 500

**Файл:** `packages/shared/src/schemas/validators.ts` (`clearableDateString`, `optionalDateString`), `packages/shared/src/schemas/forms/employee.schema.ts`
**Severity:** MEDIUM
**Категорія:** business-logic / api-validation

**Опис:** review-фікс b135feaa2 поставив датам працівника `clearableDateString` / `optionalDateString`, а ті
перевіряють лише `!isNaN(Date.parse(v))`. `Date.parse` у V8 приймає майже будь-що. Наживо `PATCH /employees/:id`:
`dateOfHire: "2026-02-31"` → 200, у БД 2026-03-03; `"hello 5"` → 200, у БД 2001-04-30; `"0000-01-01"`,
`"+275760-09-13"`, `"99999-01-01"`, `"-000001-01-01"` → **500** «Внутрішня помилка сервера». `POST /employees` з
`dateOfHire: "0000-01-01"` → теж 500. Дата прийому/звільнення входить у відбір нарахування зарплати (payroll), тож
тихо зсунута дата міняє період нарахування. Клас Bug #767/#817/#818 (той самий `CALENDAR_DATE_RE` уже є в
`@sto/shared/constants`).
**Очікувана поведінка:** дата працівника — лише календарна `YYYY-MM-DD`, що існує (рік не 0000); інакше 400 з
«Невірний формат дати».
**Фактична поведінка:** 200 з іншою датою або 500.
**Фікс:** `@sto/shared` validators — `isCalendarYmd` (той самий `CALENDAR_DATE_RE` + round-trip, що й api
`isCalendarDate`), `optionalCalendarDate()` (створення) і `clearableCalendarDate()` (PATCH, замість
`clearableDateString`); `employee.schema.ts` — дати прийому/звільнення на них. BR-EMP-004 у дос'є. Тести:
`validators.spec.ts` +20 (8 поганих рядків × 2 схеми, 3 справжні дати, '' / null), `employees.update-clear.spec.ts`
+4 через `ZodValidationPipe`. Мутація: повернути `Date.parse` у `calendarDate` → 16 кейсів червоні. Наживо після
фіксу: усі сім поганих значень → 400 «Невірний формат дати», `POST` з 0000-01-01 → 400; `''`, `null`, `2024-02-29`
→ 200; картка працівника в браузері зберігає дату 20.01.2026 (у БД 2026-01-20).
**Статус:** [x] виправлено

### Знахідка без фіксу (за брифом): бічна панель списку працівників — «Схема нарахування: —» при заданій схемі

Підтверджено наживо: працівник «ОчисткаQA 1104 Тестер» зі схемою `per_normo_hour` (200 ₴/нормо-год) — у бічній
панелі `/employees` «СХЕМА НАРАХУВАННЯ —», картка (модалка) показує «Ставка × нормо-год / 200».
**Причина:** `GET /employees` (список) свідомо НЕ віддає `rateScheme` — `EmployeesService.toDto(item,
includeRateScheme = false)`; схему віддає лише `GET /employees/:id` для OWNER/ADMIN (зарплатні дані, список бачить
RECEPTIONIST; коментар у `employees.controller.ts:58`). Панель (`apps/web/src/app/(app)/employees/page.tsx:426-430`,
`value={emp.rateScheme ? RATE_LABELS[…] : undefined}`) і колонка «rate» таблиці (`page.tsx:641`) читають
`emp.rateScheme` з РЯДКА СПИСКУ, де його ніколи немає → завжди «—». Модалка правильна, бо `openEditModal` дочитує
`GET /employees/:id`. Варіанти: дочитувати картку для панелі (як модалка) лише для ролей із доступом, або прибрати
поле/колонку для списку.

## Bug #1040 — [MEDIUM] Дати документів (`optionalDateString`): 31.02 зберігається як 03.03, рік 0000 — 500

**Файл:** `packages/shared/src/schemas/validators.ts` (`optionalDateString`)
**Severity:** MEDIUM
**Категорія:** business-logic / api-validation

**Опис:** той самий клас, що Bug #1039, у спільному `optionalDateString` (дата документа, термін і дата оплати
рахунку / замовлення, повернення, складського документа, оплати постачальнику, страховка й техогляд авто, планові
дати наряду). Перевірка — лише `Date.parse`. Наживо: `PATCH /invoices/:id {"documentDate":"2026-02-31"}` → 200, у
рахунку дата 03.03; `PATCH /purchase-orders/:id {"paymentDate":"2026-02-31"}` → 200, 03.03;
`{"documentDate":"0000-01-01"}` і `{"paymentDate":"0000-01-01"}` → **500**. Блок карток цих схем не вводив — знайдено,
проходячи ті самі PATCH-и.
**Очікувана поведінка:** `YYYY-MM-DD` або ISO-мітка часу, день існує, рік не 0000 → інакше 400.
**Фактична поведінка:** 200 з іншою датою (фінансовий документ) або 500.
**Фікс:** `isIsoDateOrDateTime` — форма `YYYY-MM-DD[THH:mm[:ss[.sss]][Z|±HH:MM]]`, календарний день через
`isCalendarYmd`, час читається; `optionalDateString` перевіряє ним. Тести: `validators.spec.ts` +15 (8 поганих, 5
справжніх включно з мітками часу й зсувом, '' / null). Мутація: повернути `Date.parse` → 7 кейсів червоні. Наживо після
фіксу: `0000-01-01`, `2026-02-31`, `hello 5` у `documentDate` рахунку й `paymentDate` замовлення → 400 «Невірний
формат дати»; `2026-11-03` → 200; `plannedAt` наряду ISO-міткою → 200. API-модулі, що беруть ці схеми (invoices,
purchase-orders, stock-documents, supplier-returns, supplier-payments, vehicles, work-orders, employees) — 1618 / 1618.
**Статус:** [x] виправлено

## Session 2026-11-05 — sto-tester: TECH-DEBT (а) — схема нарахування в списку, `deleteRow` інфраструктури, очищення чисел і дат авто й рахунку (d1d39b606..8cd3f7add) — живий браузер :3001, API :3000, postgres MCP

Перевірено наживо без знахідок: картка авто — рік / обʼєм / пробіг / дати страховки й техогляду встановлюються,
після перезавантаження ті самі (дати без зсуву: у БД `2027-03-01 00:00`, на картці 01.03.2027), «Зберегти» без змін
шле ті самі значення, очищення всіх п'яти полів клавіатурою → `NULL`; створення авто з датами й обʼємом 0 зі сторінки
гаража (`/vehicles/new?garageId=…`); PATCH `2026-02-31` / `0000-01-01` / `hello 5` у даті → 400, `engineVolume: -1` →
400, `currentMileage: 1.5` → 400. Рахунок DRAFT: очищений термін → `PATCH {"dueDate": null}` → `NULL`, дата документа
не очищається (поле лишається 05.11.2026); «Прострочено» не бере рахунок без терміну (`dueDate: { not: null }` у
`invoice-overdue.processor`, кейс `no-due` у його спеку). `GET /employees` — `rateScheme` у рядку для OWNER (зокрема
видалених), без нього для RECEPTIONIST (і з `showDeleted=true`, і в `GET /:id`); OWNER бачить колонку «Схема
нарахування» й поле панелі, картка видаленого — справжня схема («Ставка × нормо-год», 250).

## Bug #1041 — [LOW] Картка авто: обʼєм двигуна 0 — голе «0» без підпису замість рядка «Обʼєм, л»

**Файл:** `apps/web/src/app/(app)/vehicles/[id]/PageClient.tsx:400`
**Severity:** LOW
**Категорія:** frontend

**Опис:** блок даних авто рендерив `{vehicle.engineVolume && <Info …/>}`. Обʼєм 0 (електромобіль) після d747d4d2c
справді зберігається, і React для `0 && …` друкує саме `0` — на картці під держномером висіла цифра «0» без підпису,
а рядка «Обʼєм, л» не було. Наживо: авто TST-QA-1105 і TST-QA-NEW (обʼєм 0) — «Держ. номер TST-QA-1105 0».
**Очікувана поведінка:** «Обʼєм, л — 0».
**Фактична поведінка:** «0» без підпису.
**Фікс:** `!= null` замість truthy для обʼєму (і року — для однаковості). Тест: `PageClient.clear-fields.test.tsx`
«обʼєм 0 → рядок «Обʼєм, л» зі значенням 0» — до фіксу червоний (підпису немає).
**Статус:** [x] виправлено

## Bug #1042 — [MEDIUM] Приймальня у картці співробітника бачить вигадану схему нарахування «40%» і кнопки, що дають 403

**Файл:** `apps/web/src/components/ui/EmployeeEditModal.tsx:422`, `apps/web/src/app/(app)/employees/page.tsx`
**Severity:** MEDIUM
**Категорія:** frontend / roles

**Опис:** сторінка «Співробітники» відкрита й RECEPTIONIST. Колонку й поле панелі 8a283c09f для неї прибрав, але
картка (кнопка «Редагувати» в рядку) лишилась формою редагування: `GET /employees/:id` приймальні схеми не віддає, і
форма показувала значення за замовчуванням — «% від суми робіт, Відсоток 40» (наживо: QA-Tester «Логін приймальні
1105», справжня схема 15%). «Зберегти», «+ Співробітник», «Помітити на видалення» — `PATCH` / `POST` / `DELETE`
дозволені лише OWNER / ADMIN, тож приймальні — 403 (клас T1.3-073).
**Очікувана поведінка:** приймальні поля схеми немає ні в колонці, ні в панелі, ні в картці; картка — на перегляд,
без кнопок, яких сервер не виконає.
**Фактична поведінка:** вигадана схема 40% у картці; кнопки створення, видалення й «Зберегти» → 403.
**Фікс:** проп `canManage` у `EmployeeEditModal` (типово `true`): `readOnly = deleted || !canManage`, поле схеми —
лише `canManage`, смуга «видалено» й вкладка Telegram — за `deleted`, а не `readOnly`. Сторінка передає
`canManage` (OWNER / ADMIN), ховає «Помітити на видалення» й масові дії; `ListViewActions.onAdd` став необовʼязковим —
без нього кнопки «+ …» немає. Тести: `EmployeeEditModal.test.tsx` +2, `EmployeesPage.rate-scheme.test.tsx` +2;
мутації (`showRate` без `canManage`, `readOnly = deleted`, безумовний `onAdd`) → 2 кейси червоні. Наживо після фіксу:
приймальня — кнопок «Співробітник» і «Помітити на видалення» немає, картка без схеми й без «Зберегти», вкладка Telegram
є; OWNER — усе як було, у картці справжні 15%.
**Статус:** [x] виправлено

---

## Session 2026-11-05 — tester: область правила постачальника (BR-GOOD-012), файл переліку товарів (BR-GOOD-013), ApiError у web

Перевірено наживо (dev web :3001, API :3000, дані — через API/UI, тег `T1105`): закупівля ЗАМ-2026-002972 постачальника
«T1105 Постачальник» з двома товарами (бренд T1105-BrandIn — в області правила постачальника «+50», T1105-BrandOut —
поза нею; загальні правила брендів «+10» і «+20»). Прийом → партії 110 / 240 (загальні правила, як і раніше);
«Розцінити» → 150 (правило постачальника) / 240 (загальне); «За правилом» (правило постачальника) → змінено лише рядок
в області, другий лишився 240 після зміни загального правила на +30. Файли CSV Windows-1251 зі шапкою й реквізитами,
без заголовка, XLSX із прихованим першим аркушем — товари знайдено, номери рядків правильні. Дві знахідки нижче.

## Bug #1043 — [MEDIUM] Реквізит шапки «Назва:» забирає роль заголовка в таблиці з однією впізнаною колонкою

**Файл:** `apps/api/src/modules/xlsx/good-ref-rows.parser.ts` (`findHeader` / `recognisedColumns`)
**Severity:** MEDIUM
**Категорія:** business-logic (BR-GOOD-013)

**Опис:** заголовок — рядок із найбільшою кількістю впізнаних назв, за рівності — вищий. Реквізит «Назва:» | «ТОВ …»
дає 1 впізнану назву, і таблиця з однією впізнаною колонкою («Артикул» | «Кількість») теж 1 — нічия, перемагає шапка.
Наживо: `4-tie.csv` (`Назва:;ТОВ «Тест»` / порожній / `Артикул;Кількість` / два артикули) у «Список товарів» правила →
0 знайдено, 3 «не знайдено», артикули прочитано як назви, рядок «Артикул» — як товар. Перелік з однією колонкою
артикулів під шапкою прайсу — звичайний файл, а BR-GOOD-013 саме обіцяє, що реквізити підписами не забирають заголовок.
**Очікувана поведінка:** клітинка-підпис із двокрапкою («Назва:», «Код:») — реквізит, а не назва колонки; заголовок —
рядок «Артикул», знайдено обидва товари.
**Фактична поведінка:** заголовком узято рядок реквізиту; жодного товару не знайдено.
**Фікс:** `recognisedColumns` не рахує клітинку, що закінчується двокрапкою (підпис реквізиту). Тест
`good-ref-rows.parser.spec.ts` «Bug #1043» (CSV і XLSX); мутація (прибрати пропуск) → лише цей кейс червоний.
Наживо після фіксу: `4-tie.csv` у формі нового правила — «Рядків 2, Знайдено 2, Не знайдено 0».
**Статус:** [x] виправлено

## Bug #1044 — [MEDIUM] CSV через «;» із комами в назві: роздільник за 20 рядками обирає «,» — колонки розвалюються

**Файл:** `apps/api/src/modules/xlsx/good-ref-rows.parser.ts` (`detectDelimiter`)
**Severity:** MEDIUM
**Категорія:** business-logic (регресія BR-GOOD-013 щодо Bug-класу «коми в назві», BR-GOOD-008)

**Опис:** роздільник рахується за всіма знаками перших 20 рядків. У файлі Excel української локалі з двома колонками
(`Артикул;Назва`) і назвами з кількома комами без лапок («Товар, в, області, Bosch») ком більше, ніж «;» — обирається
«,». До 04736ddf4 роздільник визначався за рядком заголовків, і такий файл читався. Наживо: `5-commas.csv` → 0
знайдено, у полі «Код» — `Артикул;Назва`, `T1105-IN;Товар`.
**Очікувана поведінка:** роздільник — той, з яким знаходиться рядок заголовків; лише без заголовка — підрахунок знаків.
**Фактична поведінка:** «,» — колонки з'їжджають, жоден товар не знайдено.
**Фікс:** `detectDelimiter` спершу обирає роздільник, з яким у перших 20 рядках знаходиться рядок заголовків із
більшою кількістю назв (`splitLine` з урахуванням лапок); лише без заголовка чи за нічиєї — підрахунок знаків. Тест
«Bug #1044»; мутація (лише підрахунок) → лише цей кейс червоний. Наживо: `5-commas.csv` → 2 знайдено. BR-GOOD-013 у
`docs/objects/good.md` доповнено обома правилами.
**Статус:** [x] виправлено

## Session 2026-11-05 — tester: друк і «Зберегти як» чотирьох документів, рядок списку з клавіатури (ad78e8591..5456ea612)

Перевірено наживо (dev API :3000, web :3001, дані через API/UI): рахунок з ПДВ (робота «год» + товар), замовлення в USD з
ПДВ і рядком «Пак», оприбуткування з рядком без ціни, переміщення зі складом призначення, повернення (зокрема видалене) —
по три формати; XLSX і DOCX прочитано як файли (exceljs / word/document.xml): рядки в порядку картки, одиниці, суми й
валюта збігаються з карткою; ім'я `<Тип>-<номер>.<ext>`; «ВИДАЛЕНО» в усіх трьох форматах. Escape закриває меню
«Зберегти як», картка лишається. Кошторис наряду за share-посиланням (PDF/XLSX/DOCX) — як раніше.

## Bug #1045 — [LOW] Рядок без дії фокусується з клавіатури: залишки з вимкненою панеллю, видалений контрагент, системна одиниця

**Файл:** `apps/web/src/app/(app)/inventory/InventoryTab.tsx`, `apps/web/src/app/(app)/counterparties/page.tsx`,
`apps/web/src/app/(app)/catalog/UnitsTab.tsx` (поведінка задається `TableRow` у `components/ui/table.tsx`)
**Severity:** LOW
**Категорія:** frontend (a11y, TECH-DEBT (б) №27)

**Опис:** `TableRow` з `onClick` тепер отримує `tabIndex=0`, Enter і `cursor-pointer`. Три списки передають `onClick`
завжди, хоча за певних умов він нічого не робить: залишки «По товарах» з вимкненою боковою панеллю (картки залишку
немає), видалений контрагент із вимкненою панеллю (картки немає), системна чи видалена одиниця виміру (не
редагується). Наживо: «Звіти → Залишки», панель вимкнена — 146 із 146 рядків у порядку Tab, Enter нічого не робить,
курсор-«рука» над рядком, хоча `className` сторінки свідомо прибирає `cursor-pointer`.
**Очікувана поведінка:** рядок без дії не стоїть у порядку Tab і не показує «руку» — `onClick` не передається.
**Фактична поведінка:** порожня зупинка Tab на кожному такому рядку.
**Фікс:** три списки передають `onClick` лише коли рядок щось робить (залишки — з увімкненою панеллю; контрагент —
з панеллю або не видалений; одиниця — не системна й не видалена). Тести: `row-click-standard.tsx` (гілка «картки
немає»: без `tabindex` і «руки»), `CounterpartiesPage.row-click.test.tsx` (видалений рядок), новий
`catalog/__tests__/UnitsTab.row-focus.test.tsx`. Мутація (повернути безумовний `onClick` у трьох файлах) → 3 кейси
червоні. Наживо після фіксу: «Залишки», панель вимкнена — рядки поза порядком Tab.
**Статус:** [x] виправлено

## Bug #1046 — [LOW] Друк повернення постачальнику відкриває вікно із заголовком-UUID

**Файл:** `apps/web/src/components/ui/SupplierReturnCreateModal.tsx`
**Severity:** LOW
**Категорія:** frontend

**Опис:** у `DocumentExportActions` картки повернення `fallbackName={editId}`: вікно друку отримує заголовок
`622c19ef-f69a-4785-a392-74c181363e66` (наживо, ПВП-2026-0380), а запасне ім'я файла (коли проксі ховає
`Content-Disposition`) — `<uuid>.xlsx`. Решта трьох карток передають номер документа.
**Очікувана поведінка:** заголовок вікна й запасне ім'я — номер повернення, як у рахунку, замовленні й складському
документі.
**Фактична поведінка:** UUID.
**Фікс:** картка запам'ятовує номер завантаженого повернення й передає `fallbackName={docNumber || editId}`. Тест
`SupplierReturnCreateModal.file-actions.test.tsx`: запасне ім'я `ПОВ-1.pdf`, заголовок друку `ПОВ-1`; мутація
(`fallbackName={editId}`) → 2 кейси червоні.
**Статус:** [x] виправлено

## Session 2026-11-05 — tester: пошук історії каси, сторно ‖ оплата наряду, вихідні філії (`e9ea12ec5..3760a9ee6`)

Перевірено наживо (власний API :3010 зі збірки HEAD, dev-база): 40 разів оплата наряду готівкою ‖ касове сторно
попередньої оплати того самого наряду — 500 і deadlock немає, гроші сходяться (наряд `paidAmount` = Σ живих оплат,
баланс рахунку розрахунків = Σ проводок × знак, каса = Σ рядків). Відомий залишковий цикл (повернення клієнту з каси ‖
касове сторно) — 20 із 30 спроб дали 500, а не 400 (Bug #1048). Картка наряду в браузері: неділя в пікері недоступна
(філія пн–сб), сб 17:00 + 3 год → пн 10:00, сервер зберіг ті самі дати; дата на неділі → 400 «вихідний».

## Bug #1047 — [HIGH] «Налаштування → Робочі дні» не зберігаються: 400 на кожне збереження

**Файл:** `apps/web/src/app/(app)/settings/WorkdaysTab.tsx:86`
**Severity:** HIGH
**Категорія:** frontend

**Опис:** вкладка шле в `PATCH /settings/branch/:id` увесь об'єкт, прочитаний з `GET` — разом із `branchId`,
`orgId`, `hasMonobankToken`, `updatedAt` (і полями фіскалізації/SMS). Глобальний `ValidationPipe`
(`forbidNonWhitelisted`) відкидає запит: «Поле "branchId" недозволене; Поле "orgId" недозволене; Поле
"hasMonobankToken" недозволене; Поле "updatedAt" недозволене». Наживо: зняв «Сб» → «Зберегти» → червоний рядок,
`GET /settings/work-hours` і далі `[1..6]`, пікер наряду й далі пропонує суботу. Робочі дні й години філії, від яких
тепер залежать BR-WO-019 і BR-CAL-016, з інтерфейсу не змінити взагалі.
**Очікувана поведінка:** збереження шле лише поля вкладки (`workStartTime`, `workEndTime`, `workDays`,
`slotDurationMinutes`); сервер скидає кеш годин, пікер і сервер бачать нові дні.
**Фактична поведінка:** 400, нічого не збережено.
**Фікс:** `saveBranchSettings` шле `{ workStartTime, workEndTime, workDays, slotDurationMinutes }` і скидає помилку перед спробою. Тест `settings/__tests__/WorkdaysTab.test.tsx` (ключі тіла PATCH + скидання кешу годин); мутація (увесь об'єкт) → червоний. Наживо: зняв «Сб» → збережено, `work-hours` `[1..5]`, пікер наряду — субота недоступна, форма запису: пт 17:00 + 3 год → пн 10:00; «Сб» повернуто.
**Статус:** [x] виправлено

## Bug #1048 — [HIGH] Deadlock на сирому запиті (`$queryRaw` / `$executeRaw`) — 500 замість 400 «повторіть»

**Файл:** `apps/api/src/common/utils/prisma-errors.ts:32` (`isSerializationConflict`)
**Severity:** HIGH
**Категорія:** business-logic

**Опис:** Postgres знімає жертву deadlock (40P01) або конфлікту серіалізації (40001). На ORM-запиті й на COMMIT
`@prisma/adapter-pg` віддає це як `DriverAdapterError` з `cause.kind === 'TransactionWriteConflict'`, а на СИРОМУ
запиті клієнт Prisma загортає ту саму помилку в `PrismaClientKnownRequestError` з кодом **P2010** («Raw query
failed. Code: `40P01`») — адаптерна помилка лежить у `meta.driverAdapterError`. `isSerializationConflict` дивиться
лише на P2034 і на голий `DriverAdapterError`, тож P2010 проходить як «невідома» → 500. Сирі запити — саме
блокування: `pg_advisory_xact_lock` каси, `FOR UPDATE` наряду (`lockWorkOrdersForUpdate`), рахунку, рахунку
розрахунків. Наживо: повернення клієнту з каси ‖ касове сторно оплати того самого клієнта (залишковий цикл TECH-DEBT
§12 п. 9) — **20 із 30** повернень отримали 500 `err.internal`, лог: `Unhandled Prisma error P2010 … 40P01 deadlock
detected` у `CashService.createOperation` → `moveCashWithSettlement`. TECH-DEBT обіцяв для цього циклу 400.
**Очікувана поведінка:** будь-яка жертва deadlock/серіалізації — 400 «спробуйте ще» там, де викликач ловить
`isSerializationConflict`; грошей не губить (транзакція відкочена).
**Фактична поведінка:** 500 «Внутрішня помилка сервера».
**Фікс:** `isSerializationConflict` розпізнає P2010/P2039 з `meta.driverAdapterError.cause.kind === 'TransactionWriteConflict'`. Тест `common/utils/prisma-errors.spec.ts` (6 кейсів), мутація → 2 червоні. Наживо після фіксу: 30 спроб «повернення ‖ сторно» — 0 відповідей 500, жертви — 400 «Каса зайнята паралельною операцією — повторіть»; у лозі API — жодного `Unhandled Prisma`.
**Статус:** [x] виправлено

## Bug #1049 — [MEDIUM] Касове сторно оплати падає «Документ оплати змінився», коли бонуси нараховуються за ІНШУ оплату

**Файл:** `apps/api/src/modules/loyalty/loyalty.service.ts:255` (`reverseEarn`)
**Severity:** MEDIUM
**Категорія:** business-logic

**Опис:** `reverseEarn` читає залишок бонусного рахунку без блокування і списує CAS-ом `balance = прочитаний`.
Нарахування за будь-яку іншу оплату того самого клієнта (джоб BullMQ після коміту) між читанням і записом змінює
залишок — CAS програє, і все сторно відкочується з 400 `err.cash.reversalStateChanged` «Документ оплати змінився —
оновіть сторінку й повторіть», хоча документ оплати не змінювався. Наживо: 1 із 40 спроб «оплата ‖ сторно» —
EARN нової оплати о 14:51:32.042 між читанням і CAS сторно попередньої (леджер бонусів).
**Очікувана поведінка:** нарахування за іншу оплату не заважає сторно: рахунок бонусів блокується до читання
залишку (`FOR UPDATE`), нарахування чекає коміту сторно.
**Фактична поведінка:** хибна 400 з неправдивою причиною.
**Фікс:** `reverseEarn` блокує рядок `loyalty_accounts` (`FOR UPDATE`, через tx сторно) до читання залишку; CAS лишився другим рубежем. Кейс у `loyalty.reverse-earn.spec.ts` (порядок блокування й читання, параметри), мутація → червоний. Наживо після фіксу: 40 спроб «оплата ‖ сторно» — жодної «Документ оплати змінився».
**Статус:** [x] виправлено

## Bug #1050 — [MEDIUM] Відкриття «Робочих днів» нової філії міняє її вихідні, а кеш годин про це не знає

**Файл:** `apps/api/src/modules/settings/settings.service.ts:307` (`getBranchSettings`)
**Severity:** MEDIUM
**Категорія:** business-logic

**Опис:** філія, створена через `POST /branches`, рядка `BranchSettings` не має → `GET /settings/work-hours` і
перевірка BR-WO-019 вважають кожен день робочим (`workDays: [1..7]`). `GET /settings/branch/:id` (вкладка «Робочі
дні») лінь-створює рядок із `@default` колонки — пн–пт. З цієї миті сервер (`resolveWorkHours` читає БД) відхиляє
суботу й неділю, а `GET /settings/work-hours` ще до 60 с віддає з Redis усі сім днів: пікер пропонує вихідний, сервер
дає 400. Наживо: нова філія → `work-hours` `[1..7]` → вкладка показала `[1,2,3,4,5]` → `work-hours` знову `[1..7]`.
**Очікувана поведінка:** коли читання налаштувань створює рядок, кеш годин філії скидається — пікер і сервер
одразу бачать ті самі дні. (Котрий типовий перелік правильний для філії без рядка — питання власнику, див. звіт.)
**Фактична поведінка:** до хвилини розбіжності пікера й сервера після першого відкриття вкладки.
**Фікс:** коли `getBranchSettings` створює рядок, скидається кеш годин (`invalidateWorkHoursCache`). Кейс у `settings.contract.spec.ts`, мутація → червоний. Наживо: нова філія → вкладка → `work-hours` одразу `[1..5]`.
**Статус:** [x] виправлено

## Session 2026-11-05 — tester: життєвий цикл замовлення, завершення batch-у пропозицій, `canOpen(kind)` (`ff26b5822..de6816d6c`)

Наживо (API :3000, web :3001): скасування / «Отримано» / повне й часткове приймання / видалення чернетки
замовлення зі списку купівлі, PATCH рядків, імпорт XLSX «замінити» й «дописати» — 12/12; гонка «Прийняти ‖
Скасувати» 30 спроб — без 5xx, рівно один переможець, стан узгоджений. «Пов'язані документи» й номери документів
під п'ятьма ролями (власник, комірник, бухгалтер, приймальня, механік) — посилання там, де роль відкриває документ
(переходи без 403), текст — де ні.

## Bug #1051 — [HIGH] PATCH і імпорт рядків переписують замовлення, що вже не чернетка

**Файл:** `apps/api/src/modules/purchase-orders/purchase-orders.service.ts` (`update`),
`apps/api/src/modules/xlsx/document-line-import.adapter.ts` (`replaceLines`, `appendLines`)
**Severity:** HIGH
**Категорія:** business-logic

**Опис:** «лише чернетка» перевіряється читанням ДО транзакції, а запис замовлення в транзакції — `update` за
`{ id, orgId }` (імпорт — `updateMany` без `status`). «Замовлено», скасування чи видалення між читанням і записом
не зупиняли PATCH: рядки й тотали переписувались на замовленні, вже переданому постачальнику, чи на видаленому;
позиції списків звірялись (`reconcileDraftOrder`) з не-чернеткою. Наживо: PATCH ‖ «Видалити» — ЗАМ-2026-003154
отримало запис PATCH через 27 мс після `deletedAt`, відповідь 200; PATCH ‖ «Замовлено» — обидва успішні.
Клас T1.1-101 (Bug #995): перехід під CAS, а інший запис того самого документа — без умови.
**Очікувана поведінка:** запис замовлення в транзакції PATCH / імпорту — CAS «чернетка, не видалена»; програв —
400 / 403 і відкат рядків і звірки позицій.
**Фактична поведінка:** 200 і переписані рядки не-чернетки.
**Фікс:** `update` пише за `{ id, orgId, deletedAt: null, status: DRAFT }`, P2025 → 400
`onlyDraftEditable`; імпорт у транзакції пише тотали через `writeTotals(..., draftOnly)` — `status: DRAFT`, 0 рядків →
403 `purchaseOrderNotDraft`. CAS — останнім записом (порядок «позиції → замовлення» не змінився). Швидкий імпорт
(рядки поза транзакцією) — без змін. BR-PO-017; 3 кейси в `purchase-orders.lifecycle.spec.ts`, мутація → червоні.
Наживо після фіксу: PATCH ‖ «Замовлено»/«Видалити» — 4 із 20 PATCH отримали 400, запису після видалення немає.
**Статус:** [x] виправлено

## Bug #1052 — [MEDIUM] Приймальня бачить суми замовлень і повернень постачальнику в «Документах» контрагента

**Файл:** `apps/api/src/modules/counterparties/counterparties.service.ts` (`getLinkedDocuments`)
**Severity:** MEDIUM
**Категорія:** security (§2.1, закупівельна ціна)

**Опис:** поза diff-ом, знайдено під час перевірки ролей. `GET /counterparties/:id/linked-documents` (ролі OWNER,
ADMIN, RECEPTIONIST, ACCOUNTANT) віддає `totalAmount` замовлень і повернень постачальнику без огляду на роль.
Для списку купівлі та сама сума для приймальні — `null` (BR-PL-020, `PURCHASE_PRICE_VISIBLE_ROLES`). Наживо:
приймальня, картка постачальника → «Документи» → «Замовлення ЗАМ-2026-003119 · 100,00 ₴».
**Очікувана поведінка:** правило §2.1 однакове для обох вікон документів — потрібне рішення, чи приймальня бачить
суми документів постачальника (зокрема оплат) у картці контрагента.
**Фактична поведінка:** у картці контрагента сума видна, у картці списку — прихована.
**Статус:** [ ] відкритий — зміна контракту відповіді (nullable `totalAmount`) і питання власнику; передано
головному агенту

## Session 2026-11-06 — tester: банк і гроші — одна транзакція рознесення, сторно оплати постачальнику з рядка, №89 (`a13e191f7..ddf165230`)

## Bug #1053 — [HIGH] Паралельні оплати одного контрагента: 26 із 30 — 500 «expired transaction» (пул з'єднань)

**Файл:** `apps/api/src/modules/payments/payments.service.ts` (`createInTx`), `apps/api/src/modules/supplier-payments/supplier-payments.service.ts` (`confirmInTx`)
**Severity:** HIGH
**Категорія:** business-logic (гроші, пул з'єднань)

**Опис:** `createInTx` / `confirmInTx` передавали в `SettlementsService.createTransaction` лише `currencyId`, і той
читав курс заново через `this.prisma` — ДРУГЕ з'єднання пулу всередині інтерактивної транзакції. Пул — 25. Наживо
(власний API :3010): 30 паралельних «Внести й рознести» (передоплата) на одного контрагента → `201 × 4, 500 × 26`
(P2028: «Unable to start a transaction in the given time» і «expired transaction 5000 ms»); 10 / 20 / 24 паралельних —
усі 201 за ~0,6 с. Ті самі 500 давав і незмінений `POST /payments` (30 паралельних → `201 × 5, 500 × 25`), тобто
корінь давніший за блок, але одна транзакція рознесення його успадкувала. Атомарність трималась: 88 рядків — усі
MATCHED з оплатою, сиріт немає. Попутно: проводка й `Payment.amountBase` / `SupplierPayment.totalAmountBase` могли
розійтись, якщо курс додали між підготовкою й транзакцією.
**Очікувана поведінка:** жодного читання курсу через пул у транзакції; проводка — тим самим курсом, що й документ.
**Фактична поведінка:** 500 під паралельними оплатами > розміру пулу.
**Фікс:** проводка отримує `conversion: conv` з підготовки (`prepareCreate` / `prepareConfirm` — ті самі аргументи,
що читав `createTransaction`). Кейси в `payments.multicurrency.spec.ts` і `supplier-payments.rate-date.spec.ts`;
мутація (прибрати `conversion`) → 3 червоні. Наживо після фіксу: 30 і 40 паралельних рознесень → усі 201 (~1 с);
`POST /payments` × 40 → усі 201; 30 паралельних нових оплат постачальнику з рядка → усі 201, баланс = 30.
**Статус:** [x] виправлено

## Bug #1054 — [CRITICAL] Повна оплата валютного замовлення ДО прийому: FX_LOSS на всю суму оплати

**Файл:** `apps/api/src/modules/supplier-payments/supplier-payments.service.ts` (`confirmInTx`, гілка Payables FX)
**Severity:** CRITICAL
**Категорія:** business-logic (гроші, FX)

**Опис:** поза diff-ом, знайдено перевіркою FX сторно. Курсова різниця при першій повній оплаті замовлення =
Σ SUPPLIER_CHARGE − Σ SUPPLIER_PAYMENT. Оплатити можна й «Замовлено» (BR-SUPPAY-015), а нарахування SUPPLIER_CHARGE
з'являється лише при прийомі — тоді chargeBase = 0 і «різниця» дорівнює всій оплаті. Наживо: замовлення 500 USD
«Замовлено», «Внести й рознести» з USD-рахунку → `SUPPLIER_PAYMENT 21 625` + `FX_LOSS 21 625` → аванс постачальнику
зник (баланс 0); прийом потім нарахував би борг 21 625 удруге. Те саме з каси й вікна «Оплатити». Частково
прийняте — FX на неприйняту частину. Сторно (BR-SUPPAY-012) відкочувало FX коректно (FX_GAIN 21 625).
**Очікувана поведінка:** FX визнається лише для прийнятого замовлення (статус «Отримано»).
**Фактична поведінка:** FX_LOSS = вся сплачена сума на неприйнятому замовленні.
**Фікс:** умова «статус замовлення — RECEIVED», прочитаний у транзакції після CAS «сплачено» (рядок заблоковано).
2 кейси (`ORDERED`, `PARTIAL`) у `supplier-payments.payables-fx.spec.ts`; мутація → обидва червоні.
**Лишається (передано головному):** FX передоплаченого замовлення тепер не визнається й при прийомі (у прийомі FX-логіки
немає) — залишок = чиста різниця курсів прийому й оплати. Потрібне рішення власника, де визнавати FX передоплати.
Старі FX_LOSS на неприйнятих замовленнях у даних не виправлялись.
**Статус:** [x] виправлено (визнання FX на прийомі — відкрите питання)

## Bug #1055 — [MEDIUM] Підключення видаленого постачальника вмикається знову (обхід BR-CP-019)

**Файл:** `apps/api/src/modules/supplier-api/connections/supplier-connections.service.ts` (`update`)
**Severity:** MEDIUM
**Категорія:** business-logic

**Опис:** №89 пускає видалити контрагента лише з вимкненими підключеннями — «без контрагента в довіднику воно
працювало б у нікуди». Але `PATCH /supplier-connections/:id { enabled: true }` контрагента не перевіряв. Наживо:
контрагента видалено (204), його вимкнене підключення → `PATCH enabled:true` → 200, `enabled: true`. Створення того
самого вже відмовляло (400 notSupplier) — перевірку мав лише один шлях (клас T1.1-087).
**Очікувана поведінка:** увімкнення — лише за живого постачальника (як створення).
**Фактична поведінка:** 200, увімкнене підключення на видаленого контрагента.
**Фікс:** `update` при переході «вимкнено → увімкнено» без зміни контрагента викликає `assertSupplier`. Кейс у
`supplier-connections.service.spec.ts`; мутація → червоний.
**Статус:** [x] виправлено

## Bug #1056 — [LOW] Масове видалення контрагентів не каже причину відмови (зокрема №89)

**Файл:** `apps/web/src/app/(app)/counterparties/page.tsx` (bulk `delete`)
**Severity:** LOW
**Категорія:** frontend

**Опис:** одиничне видалення показує текст сервера («…спершу вимкніть їх у «Налаштування → Постачальники API»»),
масове — лише «Видалено 1 з 2. 1 не вдалось». Для BR-CP-019 (а так само для нарядів, замовлень, боргу) людина
не дізнається, що робити далі.
**Очікувана поведінка:** до лічильника додано причини відмов (тексти сервера, без повторів).
**Фікс:** `withReasons(...)` у toast і в рядку помилки. Новий `CounterpartiesPage.bulk-delete.test.tsx`; мутація →
червоний.
**Статус:** [x] виправлено

## Bug #1057 — [LOW] «Рознести» вхідний: відмова 409 не оновлює список платежів

**Файл:** `apps/web/src/hooks/api/useBankStatements.ts` (`useMatchBankTransaction`)
**Severity:** LOW
**Категорія:** frontend (кеш після дії)

**Опис:** `useReconcileBankTransaction`, `useCreateBankTransaction`, `useUnreconcileBankTransaction` оновлюють
список платежів в `onSettled` («409 «уже рознесено» означає, що рядок застарів»), а `useMatchBankTransaction` — лише
в `onSuccess`. Подвійне рознесення (інший користувач, друга вкладка) лишало рядок «Не рознесено» з кнопкою, яка
щоразу дає 409.
**Фікс:** список платежів — в `onSettled`; чужі списки — як і раніше, лише після успіху. Кейс відмови в
`useBankStatements.mutations.test.tsx` тепер вимагає `['bank-transactions']`; мутація → червоний.
**Статус:** [x] виправлено

## Session 2026-11-13 — tester: блок 2 техборгу «робочі дні філії й календар» + наряд із наявного запису (`796ab740a..86a936196`, без supplier-payments)

Перевірено: tsc api/web, зачеплені unit (api work-orders+calendar+sync, web calendar + `CreateWorkOrderModal.calendar-slot`,
shared), зачеплені E2E (`calendar-chains`, `calendar-form-guard`, `settings-workdays`, `work-order-calendar-record` —
12 passed), наживо — філія 10:00–16:00 вт–сб з окремим підйомником: порожній / дубльований перелік днів → 400 з
причиною, налаштування з'явились разом із філією, 12 год з пт 14:00 → пт · сб · вт (нд і пн пропущено), форма
«Редагування слоту» на дні ланцюжка — години філії підйомника.

Кандидат рев'ю №1 («механік знімається мовчки» при створенні наряду з наявного запису) — **не підтвердився як
мовчазний**: web після створення сам ставить механіка форми на запис наряду (`PATCH`), і сервер відповідає тим самим
400 «Механік не закріплений за цим підйомником» → тост «Механіка на запис наряду не призначено: <причина>». Відповідь
`POST /work-orders` причини не несе — свідомо не розширювалась. Знайдено суміжний Bug #1060.

Спостереження без фіксу (поза блоком): завантаження підйомника у «Дні» («N год з 10») рахує від спільного вікна
сітки, а не від годин філії підйомника; `POST /calendar/slots` з кінцем на іншу добу поза робочими годинами
(пт 14:00 → сб 02:00) зберігає лише пт 14:00–16:00 — кінець трактується як справжня мить (web шле справжній кінець,
тож із форми не відтворюється).

## Bug #1058 — [HIGH] Перев'язка запису без CAS: паралельно створений із запису наряд втрачає свій запис

**Файл:** `apps/api/src/modules/work-orders/work-orders.service.ts` (`relinkCalendarSlot`)
**Severity:** HIGH
**Категорія:** business-logic (гонка)

**Опис:** перев'язка читає запис і ланцюжок до транзакції, а в транзакції пише
`updateMany({ where: { id in chainIds } })` без умови на прочитаний `workOrderId`. Блокує лише наряди (новий і
попередній); запис без наряду не блокує нічого. Наряд, створений із цього запису (`calendarSlotId`, BR-WO-020), чи
друга перев'язка між читанням і транзакцією — і перев'язка мовчки відбирає запис: наряд лишається з датами без
запису (порушення BR-WO-020 «один запис на наряд»). Перебудований ланцюжок (нові id продовжень) перев'язувався
частково.
**Очікувана поведінка:** CAS за прочитаним нарядом запису і повнотою ланцюжка; інакше 400 «змінено паралельною
операцією», нічого не змінено.
**Фікс:** умова `workOrderId: oldWorkOrderId` + перевірка `count === chainIds.length` → 400
`err.calendar.slotConcurrentChange` (новий ключ у `@sto/shared`). Кейс у `work-orders.calendar-slot-relink.spec.ts`;
мутація (умову прибрано) → червоний.
**Статус:** [x] виправлено

## Bug #1059 — [HIGH] Наряд із форми запису отримує не ту філію: запис наряду розтягується на вихідні підйомника

**Файл:** `apps/web/src/app/(app)/calendar/CalendarSlotModal.tsx` (prefill `CreateWorkOrderModal`)
**Severity:** HIGH
**Категорія:** frontend / business-logic (BR-CAL-017, BR-WO-020)

**Опис:** форма запису рахує години й дні філії ПІДЙОМНИКА (№85), але картці наряду не передає філію: при кількох
філіях картка бере порожню / обрану вручну, а сервер ділить запис наряду за годинами філії НАРЯДУ. Відтворено через
API: ручний ланцюжок підйомника філії 10–16 вт–сб (пт 14–16, сб 10–16, вт 10–14, 12 год), наряд «Головної» (08–18,
пн–сб) з `calendarSlotId` → запис став пт 14–18, сб 08–18, **пн** 08–18, вт 08–14 — 32 год, на вихідному й поза
годинами філії підйомника. Те саме — для нового запису з датами.
**Очікувана поведінка:** філія нового наряду з форми запису — філія підйомника запису.
**Фікс:** prefill `branchId` = `lifts[form.liftId].branchId` (обидві гілки prefill). Кейс у
`CalendarSlotModal.work-order.test.tsx`; мутація → червоний. Сервер підйомник іншої філії в наряді досі приймає —
окреме рішення (правило «підйомник наряду — з його філії» в дос'є немає).
**Статус:** [x] виправлено (web)

## Bug #1060 — [LOW] Наряд забрав наявний запис: прибраний у формі механік лишається на записі

**Файл:** `apps/web/src/app/(app)/calendar/CalendarSlotModal.tsx` (`adoptWorkOrderSlot`)
**Severity:** LOW
**Категорія:** frontend (BR-WO-020 «разом із незбереженими змінами форми»)

**Опис:** сервер, забираючи запис, лишає збереженого механіка запису; web ставить механіка форми лише коли він
обраний. Механіка прибрали у формі без збереження — запис наряду з ним лишився.
**Фікс:** коли наряд забрав наявний запис, а механіка у формі немає, хоча збережений був, — `PATCH { employeeId: null }`.
Кейс у `CalendarSlotModal.work-order.test.tsx`; мутація → червоний.
**Статус:** [x] виправлено

## Session 2026-11-13 — bug hunt блоку 1b (сторно банківської оплати постачальнику, FX передоплати)

## Bug #1061 — [HIGH] Курсова різниця замовлення постачальнику з'їдає валютну переплату

**Файл:** `apps/api/src/modules/settlements/fx-net.ts` (`recognizeSupplierOrderFxInTx`)
**Severity:** HIGH (гроші: неправильний баланс постачальника)
**Категорія:** business-logic (BR-SUPPAY-012, 018)

**Опис:** `fx = Σ SUPPLIER_CHARGE.amountBase − Σ SUPPLIER_PAYMENT.amountBase` бере ВСІ проведені оплати. Сплачено у
валюті більше, ніж нараховано, — надлишок теж ішов у FX: передоплата 120 USD за 41 (4920) на замовлення 100 USD,
прийом за 42 (4200) → `FX_LOSS 720`, баланс постачальника 0, хоча він винен нам 20 USD (820 грн). Те саме в
проведенні оплати, що переплачує прийняте замовлення, і для «Отримано» без приймання (BR-PL-012): нарахування 0 →
`FX_LOSS` на всю оплату (як Bug #1054). Новий шлях прийому (018) зробив сценарій передоплати з переплатою типовим.
**Очікувана поведінка:** FX — лише на сплачене в межах нарахованого; надлишок — аванс за курсом своєї оплати.
**Фікс:** коли Σ сплачено (валюта) > Σ нараховано (валюта), сплачена база — оплати по черзі проведення до суми
нарахованого (остання — пропорційно); нічого не нараховано → FX немає. 2 кейси в
`purchase-orders.receive-fx.spec.ts` (обидва порядки + «Отримано» без приймання); без фіксу — червоні.
Відома межа: сторно, після якого замовлення лишається переплаченим, визнану FX не перераховує.
**Статус:** [x] виправлено

## Bug #1062 — [HIGH] Компенсація хибних FX передоплати не бачить «Частково» прийняті замовлення

**Файл:** `packages/database/prisma/migrations/20261113120000_compensate_prepaid_supplier_fx/migration.sql`
**Severity:** HIGH (гроші: хибна FX лишається назавжди)
**Категорія:** business-logic / db (BR-SUPPAY-019)

**Опис:** ознака ураження — «FX раніша за останнє `SUPPLIER_CHARGE`». Замовлення, частково прийняте, а ПОТІМ
повністю сплачене до `159d10adb`, має хибну FX (нараховано частину − сплачено все) ПІЗНІШЕ за останнє нарахування —
міграція його пропускає. Наступний прийом у «Отримано» бачить чисту FX ≠ 0 як «уже визнано» й правильну не пише:
аванс за неприйняту частину з'їдено назавжди.
**Очікувана поведінка:** будь-яке замовлення не в «Отримано» (лише там FX визнається; статус кінцевий) має чисту FX 0.
**Фікс:** міграція-доповнення `20261113140000_compensate_unreceived_supplier_fx` (застосовану й запушену міграцію не
правимо): для замовлень не «Отримано» чиста FX ≠ 0 → одна протилежна проводка + баланс рахунку; повтор нічого не
пише. Кейс у `supplier-payments.fx-compensation.integration.spec.ts` (перша міграція «Частково» не бачить,
доповнення зводить до 0, «Отримано» не чіпає); мутація умови статусу → червоний. Dev-база: застосовано.
**Статус:** [x] виправлено

## Session 2026-11-14 — tester: TECH-DEBT (б) №92 — зміна багатоденного ручного запису як ланцюжка (BR-CAL-020, `0f9242703..bff96f9a3`)

## Bug #1063 — [HIGH] Наряд, обраний у формі ручного ланцюжка, — 400 «Внутрішню межу змінити не можна»

**Файл:** `apps/api/src/modules/work-orders/work-orders.service.ts` (`relinkCalendarSlot`), `apps/web/src/app/(app)/calendar/CalendarSlotModal.tsx` (тіло `PATCH`)
**Severity:** HIGH (BR-WO-028 / BR-CAL-020: прив'язати багатоденний ручний запис до наряду з форми неможливо)
**Категорія:** business-logic / contract

**Опис:** після №92 форма ручного ланцюжка з будь-якого дня показує й шле межі ВСЬОГО ланцюжка, але `chainSpan`
додавала лише без наряду (`manualChain && !form.workOrderId`). Обраний у формі наряд без планових дат іде
перев'язкою (`relinkCalendarSlot`), а та рахувала межі `chainBounds(chain, slot.id, вікно форми)` — як межі частини:
початок ланцюжка на другому дні (чи кінець ланцюжка на першому) — «внутрішня межа» → 400 `chainInnerEdge`. Тобто з
будь-якого дня багатоденного ручного запису наряд у формі не прив'язувався; до №92 форма слала час самого дня — і
перев'язка працювала. Відтворено наживо на власному API (:3010): без `chainSpan` — 400, з ним — 200.
**Очікувана поведінка:** наряд без дат бере датами межі всього ручного ланцюжка, як показує форма.
**Фікс:** форма шле `chainSpan` для ручного ланцюжка й з обраним нарядом; перев'язка запису без наряду з `chainSpan`
бере вікно форми як межі ланцюжка (без `chainBounds`). Кейси: `work-orders.calendar-slot-relink.spec.ts` (з другого
дня → дати наряду пт 16:00 … сб 10:00, частини ланцюжка), `CalendarSlotModal.chain.test.tsx` (обраний наряд — `PATCH`
з `chainSpan`); без фіксу обидва червоні (400 `chainInnerEdge` / тіло без `chainSpan`).
**Статус:** [x] виправлено

## Bug #1064 — [MEDIUM] Перебудова ручного ланцюжка без CAS: паралельна зміна лишала «зайвий день», наряд втрачав записи

**Файл:** `apps/api/src/modules/calendar/calendar.service.ts` (`updateManualChain`)
**Severity:** MEDIUM (гонка; наслідок — фантомна частина ланцюжка чи записи наряду, зсунуті повз його дати)
**Категорія:** business-logic / concurrency

**Опис:** `updateManualChain` читає частини ланцюжка, а в транзакції soft-видаляє і перезаписує їх за прочитаними
id без жодної перевірки. Паралельна перебудова того самого ланцюжка (дві форми, форма + планшет), що додала частину,
лишала її живою поза новим ланцюжком (зайнятість її не бачить — вона на іншому дні); наряд, створений із запису між
читанням і транзакцією (BR-WO-020), отримував перебудовані без нього записи — час записів розходився з датами наряду.
Аналог у перев'язці запису наряду — Bug #1058 (CAS за нарядом).
**Очікувана поведінка:** зміна ланцюжка, який змінили між читанням і транзакцією, — 400 `slotConcurrentChange`,
нічого не змінено.
**Фікс:** `updateMany` за прочитаними id лише записів без наряду (він чекає на блокування паралельної транзакції),
далі `assertChainUnchanged`: змінено менше прочитаних чи в якоря є нова жива частина — 400, транзакція відкочується.
Кейси в `calendar.chain-edit.spec.ts` (наряд забрав ланцюжок — перебудова й лише примітка; паралельна частина);
мутація (вимкнено throw) — 3 червоні.
**Статус:** [x] виправлено

## Session 2026-11-14 — tester: блок 3 техборгу — №95 BR-WO-040, №96, №97 (`03f488cc2..45a36389e`)

Перевірено наживо (свій API :3010, web :3012): BR-WO-040 — створення з підйомником іншої філії, зміна
підйомника з картки (форма й підказка, збережено філію Б), з календаря (`PATCH` запису, години нової
філії: 09:00 при 10–19 → 400), `reschedule`, перев'язка ручного запису на наряд без дат, «В роботі» → 400
`liftBranchLocked`, повторна перевірка незмінених дат вихідними нової філії → 400, фільтр списку за
філією. №96 — одноденний ділиться при зміні кінця й підйомника. №97 — розпочатий ланцюжок: кінець
(частина й форма) — 200, початок — 400, у «Дні» блок без перетягування й ручки початку, форма з
заблокованим «Початком» зберігає новий кінець. Оплату наживо не відтворено (потрібен рядок і каса) —
покрито `work-orders.lift-branch.spec.ts`.

## Bug #1065 — [MEDIUM] Перетягнутий одноденний ручний запис: відкрита форма тримає старий час, «Оновити» повертає запис назад

**Файл:** `apps/web/src/app/(app)/calendar/useCalendarState.ts` (`handleDragEnd`, кінець зміни меж ручкою)
**Severity:** MEDIUM (мовчазний відкат зміни користувача; після №96 — ще й 400 «внутрішня межа», коли сервер поділив запис)
**Категорія:** frontend

**Опис:** після перетягування (чи зміни меж ручкою) одноденного запису без наряду вид перечитувався
`load()` без resync відкритої форми (resync — лише для запису наряду й ручного ланцюжка). Форма цього ж
запису показувала старі межі, і «Оновити» слала їх — запис мовчки повертався на старий час (відтворено в
браузері: перетягнутий на 19:15, після «Оновити» — знову 16:00–18:00). З №96 сервер ділить одноденний
запис і при зміні — тоді старі межі без `chainSpan` дають 400 «Внутрішню межу змінити не можна».
**Очікувана поведінка:** форма запису бере збережені межі після перетягування, як для наряду (Bug #884).
**Фікс:** після будь-якої зміни часу чи підйомника ручного запису — `notifyCalendarChanged()` (перечитання
виду з resync форми). Кейс у `useCalendarState.drag.test.ts`; мутація (повернуто `else load()`) — червоний.
**Статус:** [x] виправлено

## Session 2026-11-14 — tester: TECH-DEBT (б) №98 — підйомник іншої філії зберігає нормогодини (`22e2a2da5..eac44832f`)

Перевірено наживо (dev web :3001, API :3000 після останньої правки api): розпочатий ручний ланцюжок
пт 13.11 17:00–18:00 + пн 16.11 09:00–12:00 на підйомнику філії пн–пт 09–18, «зараз» — сб 14.11 08:50;
у формі обрано підйомник філії 08–21 щодня. До фіксу форма показала «Кінець» 13.11.2026 21:00 (у
минулому), сервер на тих самих межах зберіг би лише пт 17–21. Після фіксу форма — «Кінець» 16.11.2026
12:00, 34 нормогодини, «Буде розбито на 4 дні»; `PATCH` (межі ті самі, `chainSpan`) — сервер 200, 4
частини пт 17–21, сб і нд 08–21, пн 08–12. E2E `calendar-lift-branch-hours` і `calendar-chain-edit`
(форма запису й картка наряду через UI) — зелені. Решта пріоритетів (картка наряду при наявних /
порожніх нормогодинах, без дат, прострочений; `reschedule`; планшет; той самий годинник; DST) —
покрито аспектними спеками diff-у, нових розбіжностей не знайдено.

## Bug #1066 — [MEDIUM] Розпочатий ручний запис на підйомник філії з довшим днем: кінець за нормогодинами в минулому, день роботи стає вільним

**Файл:** `apps/api/src/modules/calendar/calendar.service.ts` (`updateManualChain`, №98),
`apps/web/src/app/(app)/calendar/CalendarSlotModal.tsx` (перерахунок кінця ручного ланцюжка)
**Severity:** MEDIUM (запис, що триває, зникає з поточного дня — підйомник показано вільним, можливий подвійний запис)
**Категорія:** business-logic / frontend

**Опис:** №98 рахує кінець від того самого початку за годинами нової філії. Для ланцюжка, що вже
почався (№97 дозволяє змінити підйомник без зсуву), такий кінець може бути в минулому: пт 16–18 +
пн 09–11 (4 год), «зараз» пн 10:00, нова філія 08–20 щодня → кінець пт 20:00. Увесь запис ішов у
минуле, а понеділок (авто на підйомнику) лишався порожнім на обох підйомниках. Наряд цей випадок
обробляв (`keptHoursDue`: минуле завершення — межі без змін, 0cb226c10), ручний ланцюжок — ні; форма
так само ставила минулий «Кінець» і слала його явно. У формі ще й похідний кінець від зміненого
користувачем кінця (гілка «межі змінено») не перевірявся на минуле.
**Очікувана поведінка:** як у наряду — кінець за нормогодинами, що вже минув, не застосовується:
межі ті самі, ланцюжок перебудовано за годинами нової філії (сервер і форма однаково).
**Фікс:** сервер — `keptEnd >= Date.now()`, інакше збережений кінець; форма — та сама умова на обох
гілках перерахунку (`nowMs`). Тести: `calendar.chain-edit.spec.ts` (+1), `CalendarSlotModal.chain.test.tsx`
(+2); мутації (умову прибрано на сервері / у кожній гілці форми) — червоні.
**Статус:** [x] виправлено

## Bug #1067 — [LOW] Форма ручного ланцюжка рахує «Кінець» нового підйомника за годинами основної філії, поки години його філії читаються

**Файл:** `apps/web/src/app/(app)/calendar/CalendarSlotModal.tsx` (умова `moved` перерахунку №98)
**Severity:** LOW (тимчасовий кінець за чужими годинами; «Оновити» в цю мить — збереження за ним; з Bug #1066 давало минулий кінець наживо)
**Категорія:** frontend

**Опис:** доки години філії нового підйомника не прочитано, `formWorkHours` — `null`, і форма рахує
за запасними годинами основної філії. Перерахунок №98 спрацьовував і на них: «Кінець» ставав часом
за годинами основної філії, а коли справжні години приходили, форма вже вважала межі «зміненими» і
рахувала далі від цього кінця. Наживо (основна філія з довшим днем) це й дало «Кінець» 13.11 21:00.
**Очікувана поведінка:** кінець за нормогодинами — лише за прочитаними годинами філії нового
підйомника; до того — збережені межі.
**Фікс:** `formWorkHours !== null` в умові перерахунку. Тест у `CalendarSlotModal.chain.test.tsx`
(rerender з годинами, що прийшли пізніше); мутація — червоний.
**Статус:** [x] виправлено

**Помічено, не виправлено (рішення контракту, не баг реалізації):** сервер не відрізняє «межі не
чіпали» від «користувач явно повернув збережені межі» — `PATCH` ручного ланцюжка з новим
підйомником і межами, рівними збереженим, завжди перераховує кінець за нормогодинами (так записано в
BR-CAL-020 / план №98). У формі запису це досяжно, лише якщо після зміни підйомника вручну
повернути старий кінець; картку наряду рятує `plannedHours` (його зміна йде в запит).

## Session 2026-11-14 — tester: блок 4 техборгу — бренди й ціноутворення (`b43ccdb80..ae742493c`)

## Bug #1068 — [LOW] Перейменування бренду на назву ВИДАЛЕНОГО бренду — 409 «Запис з таким значенням вже існує (поле)»

**Файл:** `apps/api/src/modules/brands/brands.service.ts` (`update`)
**Severity:** LOW (запис не відбувається, але текст відмови нічого не пояснює)
**Категорія:** business-logic

**Опис:** `@@unique([orgId, name])` не частковий — тримає й видалені бренди. `update()` перевіряв
лише активних тезок (№11, без регістру), тож перейменування живого бренду «Live» на точну назву
видаленого «Del» доходило до `brand.update` і падало на P2002; глобальний фільтр давав 409
`err.prisma.unique` «Запис з таким значенням вже існує (поле)». Наживо (dev API) відтворено скриптом.
`create()` цей випадок уже обробляв (воскресіння видаленого), `update()` — ні.
**Очікувана поведінка:** 409 до запису з поясненням: назва належить видаленому бренду — відновіть
його або оберіть іншу назву.
**Фікс:** `update()` до запису шукає видалений бренд із ТОЧНОЮ назвою (інше написання слот не займає) →
409 `err.brand.nameOfDeleted`. Тест у `brands.restore-and-name.spec.ts` (+1, фейк тримає обидва
унікальні індекси); мутація (перевірку вимкнено) — червоний; наживо dev API — новий текст.
**Статус:** [x] виправлено

## Session 2026-12-03 — tester: 40 зовнішніх ключів + перевірка defaultVatRateId (`2a6262e4f..bbaa0086b`)

Нових багів не знайдено. Що перевірено (рантайм-регресії, яких unit із мок-Prisma не бачить):

- **Запис FK-колонок наживо (dev API :3000):** касова операція з працівником (`ADVANCE_RETURN`) і
  її сторно (`cash_operations.employeeId`, `reversalOfId`); згода на маркетинг
  (`counterparties.marketingConsentById` = id працівника з JWT); ставка ПДВ організації (своя — 200);
  каса за замовчуванням способу оплати; запис календаря з механіком і видалення; чернетка наряду з
  записами календаря — видалення 204; онлайн-заявка з підйомником → підтвердження (матеріалізований
  `confirmedSlotId`) → скасування; правило автоматизації (`createdById`) → наряд → задача
  (`tasks.automationRuleId`) і сповіщення (`employee_notifications.ruleId`); гарантія на рядок
  виконаного наряду (`warranties.workOrderLineId`). Усе 2xx. Telegram-посилання й касова зміна —
  400 «бот не підключено» / потрібен ПРРО (до FK не доходить; Telegram покриває інтеграційний спек).
- **E2E (браузер, :3002):** supplier-api, purchase-lists, cash-reversal, cash-client-refund,
  automation, tasks, crud-booking, crud-calendar-slot, work-order-calendar-lifecycle,
  work-order-warranties, supplier-payment-reverse — 50 passed (verdict.sh: чисто).
- **Ідентифікатор від клієнта без перевірки організації:** `tasks.automationRuleId` (лише
  `run.rule.id`), `booking.confirmedSlotId` (створює сервер; явний `slotId` шукається з `orgId`),
  `supplier_offer_requests.*` / `supplier_offers.matchedGoodId` / `purchase_list_items.originalGoodId`
  (з серверних даних), `payments.onlinePaymentIntentId` (лише внутрішній `CreatePaymentInput`, у DTO
  запиту заборонено), мобільний sync `calendar_slots.employeeId` (`validateForeignKeys` + механік на
  підйомнику; таблиці без whitelist пишуть порожній payload), xlsx (`matchedGoodId` — з `good.findMany`
  з `orgId`), Telegram-код (`assertTarget`), отримувачі сповіщень (`employee.findMany` з `orgId`).
- **Restrict проти жорсткого видалення:** `.delete(`/`.deleteMany(`/сирий `DELETE` у `apps/api/src`
  (не спеки) — жодна батьківська таблиця нових FK не видаляється жорстко; `scripts/dev/purge-e2e-data.sql`
  бере FK з каталогу (нові ключі враховано автоматично). Порядок запису циклічних посилань:
  касова операція сторно створюється ДО `payments.reversalCashOperationId`, Payment — ДО
  `online_payment_intents.paymentId`. Усі нові FK у dev-базі `convalidated`.

Спостереження поза межами FK (не виправлялось): `PATCH /settings/organisation` приймає
`defaultVatRateId` деактивованої ставки (`isActive=false`), а `deleteTaxRate` не перевіряє, чи ставка
стоїть у налаштуваннях організації — поведінка була й до FK.

## Session 2026-12-03 — tester: FK orgId → organisations (77) і полів автора → employees (15) (`109f18349..96af8412f`)

Нових багів не знайдено. Що перевірено (рантайм-регресії, яких unit із мок-Prisma не бачить):

- **Звідки береться автор.** Усі 15 полів автора пишуться з `user.id` контролера (`JwtStrategy.validate`
  повертає лише `employee.id` чинного, не видаленого, не звільненого працівника; soft-deleted → 401, до
  запису не доходить) або `?? null`. Фонові задачі (20 `@Processor`/`@Cron`: payment-polling,
  bank-statement-pull, reconciliation, supplier-*, automation-events, loyalty…) полів автора не пишуть
  (`undefined` → NULL); жодна черга не носить `userId` у `job.data`; системних «акторів» на кшталт
  `00000000-…` у коді немає; DTO запиту поля автора не приймають (лише відповідь report-builder).
- **E2E через браузер (:3002), що пишуть автора під новими FK:** bank-allocation, bank-outgoing,
  cash-reversal, payment-reversal, payroll, report-builder, crud-stock-document,
  supplier-payment-reverse, crud-settlement — 41 passed; supplier-api — 6 passed (verdict.sh: чисто).
  У dev-базі за ці прогони записано з непорожнім автором: `bank_transactions.createdBy/matchedBy/
unmatchedBy` 9/1/6, `payments.reversedBy` 3, `payroll_periods.computedBy/paidBy` 3/1,
  `stock_documents.confirmedBy` 1, `settlement_transactions.createdBy` 21, `cash_operations.createdBy` 7,
  `stock_movements.createdBy` 1, `supplier_offer_batches.requestedBy` 5. Лог api після міграції: 0 відповідей
  5xx, 0 згадок FK; 14 відповідей 400 — бізнес-охорона статусу (видалення CONFIRMED/ORDERED/CANCELLED
  документів у прибиранні E2E, повторний compute), soft delete FK не зачіпає.
- **Майстер першого запуску на живій БД з новими FK:** `SetupService.init` прогнано в транзакції
  dev-бази з відкатом (`organisation.count` → 0 підмінено): організація створюється першою, усі 14+
  дочірніх рядків (налаштування, валюта, нумерація, правила автоматизації, філія, склад, власник,
  обліковий запис) — після неї; `organisations.orgId` — `no-fk`. Проходить; рядків не лишилось.
  Друга організація застосунком не створюється (`err.setup.alreadyConfigured`).
- **Restrict проти жорсткого видалення:** `employee.delete*`/`organisation.delete*`/сирий
  `DELETE FROM employees|organisations` у `apps/api/src` поза спеками — немає. У спеках — лише
  інтеграційні (automation-engine, record-document-event, telegram-bot, payroll.accrual) з прибиранням
  дочірніх рядків перед батьком; залишків `PAYR-IT` у dev-базі 0. `scripts/dev/purge-e2e-data.sql` бере
  FK з каталогу: тестовий працівник тягне в замикання рядки, де він автор (у dev-базі — 3 soft-deleted
  `bank_transactions` спека single-tx, усі тестові).

Спостереження поза diff-ом (не виправлялось): у dev-базі живе організація-привид «000 TST автоматизація»
(`b389977a…`, 2026-10-31) з 3 типовими правилами автоматизації та `organisation_settings` — залишок старого
прогону automation-engine (правила дописано через 11 хв після організації — типові правила, не спековий рядок; що саме заблокувало видалення тоді, не встановлено), а `.catch(() => undefined)` у
`afterAll` це сховав. Тепер, з FK `orgId` на 77 таблицях, будь-який рядок, який живий api (:3000) допише
тестовій організації між прибиранням і видаленням (типові правила при старті, лінивий
`organisation_settings`), так само мовчки лишить привида. Прибрати — `purge-e2e-data.sql` організацій не
чіпає; потрібен ручний SQL або доповнення скрипта.

---

## Session 2026-12-03 — tester: техборг (а), S-пункти блоків 2–4 (`d1138a49e..8df33f364`)

## Bug #1069 — [MEDIUM] Глобальний фільтр помилок ігнорує мову запиту: `en`-клієнт отримує українські тексти пайпів

**Файл:** `apps/api/src/common/filters/http-exception.filter.ts:100` (`getLocale()`)
**Severity:** MEDIUM
**Категорія:** business-logic / i18n

**Опис:** мова кладеться в AsyncLocalStorage `TenantContextInterceptor`-ом навколо `next.handle()`. Nest
викликає exception filter з `catch` роутера — ПІСЛЯ виходу з `als.run`, тож `getLocale()` у фільтрі
завжди `'uk'`. Новий переклад `ParseUUIDPipe`/`ParseIntPipe` (51bf29a86) і давніші гілки фільтра
(Prisma-мапінг, throttler, 413) для `Accept-Language: en` віддавали українською. Юніт-тест фільтра
обгортав `catch` у `runWithTenant({locale:'en'})` — сценарій, якого в живому застосунку не буває.
Живий запит: `GET /api/v1/goods/not-a-uuid` з `Accept-Language: en` → «Некоректний формат ідентифікатора»
(сервісні 404 у тому ж запиті — «Good not found», бо кидаються всередині scope).
**Очікувана поведінка:** «Invalid identifier format».
**Фікс:** `resolveLocale` перенесено в `tenant-context.ts`; новий `getRequestLocale(header)` — scope, якщо
є, інакше Accept-Language самого запиту; фільтр бере його. Регресійний кейс «поза tenant-scope мова — з
Accept-Language запиту» (мутацією перевірено: без заголовка падає). Живий запит після фіксу — «Invalid
identifier format» (і у шляху, і в query, і при відсутньому `entityId`).
**Статус:** [x] виправлено

## Bug #1070 — [LOW] Олівець «редагувати» у вкладках статусів без доступної назви

**Файл:** `apps/web/src/components/ui/StatusLabelsTab.tsx:262`
**Severity:** LOW
**Категорія:** frontend / a11y

**Опис:** кнопка-іконка редагування рядка не мала ні `aria-label`, ні `title` (успадковано з обох старих
вкладок, тепер — у спільному компоненті): у дереві доступності — безіменна кнопка, підказки при наведенні
немає, тоді як сусідні «Помітити на видалення» / «Відновити» назву мають.
**Фікс:** `title` і `aria-label` = `labels.editTitle` («Редагувати статус»); тест
`StatusLabelsTab.a11y.test.tsx` (обидві вкладки, мутацією перевірено).
**Статус:** [x] виправлено

**Перевірено в браузері (localhost:3001 — 127.0.0.1 без сесії, GOTCHAS 2026-12-03):** статуси товарів —
створення, правка (назва + колір), «Показати видалені» → видалення з підтвердженням → кеш активних без
мітки → відновлення (POST restore 200) → кеш з міткою; статуси контрагентів — створення, видалення,
відновлення в режимі з видаленими, кеш актуальний; вибір статусу в картці (`GoodStatusManager`,
`CounterpartyStatusManager`) кеш не читає — тягне `/…-statuses` при відкритті списку. Ціноутворення —
«застосувати до всіх» на правилі T1105 Out: POST 200, тост «Перераховано 0 товарів». Календар, «День»
2026-12-07: два тестові записи (07:00–09:00 і 10:00:30–12:30) → «3,5 год з 10» (години філії 08–18,
частину до 08:00 не враховано); у dev-базі одна філія — підйомників різних філій немає, гілку покриває
`calendar-day.test.ts`. Тестові записи прибрано (2 статуси, 2 слоти — через API).
Поза блоком (підтверджено, не правилось): відповідь 404 на неіснуючий маршрут — англійський текст Nest
«Cannot GET …» (`err.http.404`).

## Session 2026-12-04 — tester: техборг (а), блок 5 (`2ee547dfb..8f585d405`)

Нових багів: **0**. Зачеплені api-спеки (64 файли, filter / post-http-code / calendar / booking / sync /
work-orders / контрактні) і web (`CreateWorkOrderModal.*`, `purchase-list`) — зелені; E2E chromium
(15 спеків: оплата наряду, банк, зарплата, nested-escape, прийом замовлення, списки купівлі, календар) і
chromium-branches (`work-order-lift-branch`, `calendar-lift-branch-hours`) — зелені.

**Перевірено живими запитами (api :3000):** 404 невідомого маршруту — «Маршрут не знайдено» / «Route
not found» за `Accept-Language`, шлях у тексті без query; переходи наряду DRAFT→…→IN_PROGRESS→ON_HOLD→
CANCELLED — 200; прив'язки працівника (zones, lifts) — 200. BR-CAL-007 на філії 08–18 пн–сб: пт 14:00 →
сб 02:00, сб 14:00 → нд 10:00 (вихідний), сб 14:00 → пн 07:00 — 400 з «(08:00–18:00)» (uk і en);
пт 14:00 → сб 10:00 — ланцюжок пт 14–18 + сб 08–10; пт 14:00:20 → пт 23:59:30 (той самий день) — ланцюжок
як раніше; старт після закриття (пт 19:00 → сб 03:00) — один запис. Ручка кінця продовження на сб 20:00 і
перетягування ланцюжка з кінцем сб 03:00 — 400; ручка з секундами — `:00`. Онлайн-запис (booking) пт
16:00:45 + 8 год → підтвердження без 400: пт 16:00–18:00 + сб 08:00–14:00. BR-CAL-021 / BR-WO-041:
наряд з plannedAt 10:00:30.5 / dueDate 12:00:45 → у базі `:00` (наряд і запис); PATCH дат із секундами
тієї ж хвилини — без змін; у «В роботі» PATCH примітки запису з межами 10:00:30–12:00:30 → 200, межі
`:00`, зсув на хвилину → 400 `assertSlotTimeEditable`; sync push нового запису 07:00:30–08:00:59.999 →
у базі 07:00–08:00. Секунд у живих записах і нарядах dev-бази — 0.

**Перевірено в браузері (localhost:3001):** картка наряду в «Чернетці» без товарів — «До списку купівлі»
неактивна з підказкою; нова запчастина без збереження → кнопка активна → «Зберегти зміни й продовжити?»
(«Незбережених товарів: 1») над карткою; Escape закриває лише запит, «Скасувати» — теж, у базі рядків 0;
згода → PATCH + POST /parts, картка лишилась, діалог із новою запчастиною («бракує 2 шт»); повторне
«Зберегти зміни» → лише PATCH шапки, рядок у базі один; друга нова запчастина → діалог з обома, Escape ×2
закриває діалог і картку без запиту про незбережене. Підйомник іншої філії (тимчасова філія + зона +
підйомник): без оплат — доступний, підказки немає; передоплата 50 грн → опція `disabled`, підказка «Є
оплата чи рахунок — філію наряду не змінити…», `aria-describedby` на селекті. Тестові дані прибрано через
API (2 наряди скасовано й видалено, оплата сторнована касовою операцією, booking і записи — видалено,
філія / зона / підйомник — видалено).

**Спостереження, не баги (за текстом правил):**

- Кінець рівно о 00:00 наступної доби (пт 14:00 → сб 00:00) — 400, тоді як пт 14:00 → пт 23:59 —
  ланцюжок. Відповідає BR-CAL-007 дослівно («кінець на іншому календарному дні»); якщо власник вважатиме
  24:00 кінцем того ж дня — правити разом `manualSlotSegments`, `overflowEnd` і web `calendar-slot-span.ts`.
- Підтверджено питання review (за кодом `updateManualChain`): зміна ЛИШЕ підйомника розпочатого ланцюжка
  дає 400 `endOutsideWorkHours`, коли кінець за нормогодинами нової філії вже минув (Bug #1066 → межі ті
  самі), а збережений кінець на іншому дні поза годинами нової філії (напр. стара філія 09–18 пн–пт →
  нова 08–14 щодня, ланцюжок пт 09–18 + пн 09–17, «зараз» пн 16:00). До блоку — мовчазне обрізання до
  пн 14:00. Відповідає BR-CAL-020 («так само при перебудові ланцюжка»), але текст помилки радить «вкажіть
  кінець», хоча користувач міняв лише підйомник. Вузький випадок; у dev-базі не відтворюється (одна
  філія), окремої фікстури з такими годинами в `calendar.chain-edit.spec.ts` немає.
- Відоме з TECH-DEBT, підтверджено: `path` із query у тілі 404; `code: err.http.400` замість ключа
  `err.calendar.endOutsideWorkHours`; `POST /sync/push` — 201.

---

## Session 2026-12-04 — tester: зарплата — оклад за датами найму/звільнення, перетин відомостей, старі відомості (`cef8796e4..64ed60466`)

Режим AUTO (ланцюг QA після review). Живі сценарії через API :3000 і браузер :3001, граничні випадки,
яких немає в тестах. Формули, правила BR-PAYR-001/006/017/018 і UI підказки «за N дн. з M» наживо
збіглися з дос'є до копійки (цифри — у кінці сесії).

## Bug #1071 — [MEDIUM] Дату звільнення можна поставити раніше дати прийому — окладник мовчки без окладу

**Файл:** `apps/api/src/modules/employees/employees.service.ts` (`create`, `update`), `apps/web/src/components/ui/EmployeeEditModal.tsx`
**Severity:** MEDIUM
**Категорія:** business-logic

**Опис:** Після блоку дні окладу = період ∩ [прийом, звільнення] (BR-PAYR-006): дати стали грошовими.
`POST /employees` з `dateOfHire 2026-12-10`, `dateOfFire 2026-12-01` і `PATCH` такої пари → 200 (перевірено
наживо). Типовий шлях — повторний прийом: новий «Дата прийому», а стара «Дата звільнення» лишилась у
картці (у списку для не-FIRED вона ще й не показується). Розрахунок отримує `start > end` → днів окладу 0:
окладник без робіт зникає з відомості, з роботами — лише бонус. Жодної підказки ні в картці, ні у відомості.
**Очікувана поведінка:** звільнення раніше прийому відхиляється (400 українською) на створенні й зміні,
у PATCH — з урахуванням збережених дат (змінюється лише одна з двох); форма підсвічує поле.
**Фактична поведінка:** пара зберігається, оклад мовчки 0.
**Статус:** [x] виправлено — `assertFireNotBeforeHire` у `create` / `update` (PATCH — зі збереженою
другою датою), ключ `err.employee.fireBeforeHire` (uk/en), BR-EMP-005 у `docs/objects/employee.md`,
4 кейси в `employees.update-clear.spec.ts` (мутація «гард вимкнено» → 3 червоні). Наживо: POST і PATCH
«повторний прийом без очищення звільнення» → 400 з текстом; прийом + очищене звільнення → 200; картка
співробітника в браузері показує текст сервера над формою.

## Bug #1072 — [LOW] Три й більше відомостей за місяць дають оклад на копійку менший (Σ округлень ≠ оклад)

**Файл:** `apps/api/src/modules/payroll/payroll.calculator.ts` (`fixedPartOfPeriod` × `shareOfRanges`)
**Severity:** LOW
**Категорія:** business-logic (money-precision)

**Опис:** Наживо: оклад 3 100, листопад 2098 розбито на 08–14 (723,33), 12–18 після видалення місячної
(лише 15–18: 413,33) і місячну (19 дн.: 1 963,33) → разом **3 099,99**. Кожна відомість округлює свою
частку окремо (`round(M × дні/30)`), а BR-PAYR-006/017 обіцяють «у сумі один оклад». Не регресія блоку:
так само поводились тижневі відомості з 2026-10-08 (4 тижні: 3×723,33 + 930 = 3 099,99); блок лише робить
розбиття частішим (перетинні відомості тепер звичний сценарій).
**Очікувана поведінка:** або правило каже «з точністю до копійки на відомість», або оклад рахується
«телескопічно» по місяцях: `round(M × (оплачено + свої) / D) − round(M × оплачено / D)` — тоді
послідовні відомості місяця в сумі дають рівно `M`.
**Фактична поведінка:** −0,01 грн на місяць при ≥3 відомостях (залежить від чисел).
**Статус:** [x] закрито без зміни коду — рішення власника 2026-12-05: округлення до копійки в кожній відомості окремо, записано в BR-PAYR-006

**Живі перевірки (API :3000, браузер :3001; тестові дані прибрано — 15 працівників, 6 відомостей, 6 нарядів):**

- Березень 2098, оклад 3 100: прийнятий 15.03 → 17 дн. 1 700,00; 10.03–20.03 → 11 дн. 1 100,00; прийнятий
  01.04 (після кінця) → рядка немає; прийнятий 31.03 → 1 дн. 100,00; «У відпустці» без дат → 3 100,00;
  FIRED без дати → рядка немає; FIRED 05.03 → 500,00; FIRED 28.02 → рядка немає.
- 25.10–05.11.2098 → 12 дн., 1 216,67 (7/31 + 5/30).
- Перетин (листопад 2098): тиждень 08–14 → 723,33 (7 дн.); місяць після нього → 2 376,67 (23 дн.); третя
  12–18 → рядка немає (і в прев'ю); видалення місячної → прев'ю 12–18 дає 15–18 = 413,33 (4 дн.); місяць
  знову → 19 дн. 1 963,33 (сума 3 099,99 — Bug #1072).
- Філія: червень 2098 по філії → 3 000,00; прев'ю без філії на червень → рядка немає; 24.06–07.07 без
  філії → лише липень, 7 дн. 677,42.
- Зміна схеми (грудень 2026, справжні наряди): відсоток 10% у 01–04.12 → 50,00; після переходу на оклад
  3 100 + 10% місяць 01–31.12 → 31 дн. (дні на відсотку окладом не оплачені), 3 200,00 = 3 100 + 50 + 50 —
  розшифровка Σ нарядів + оклад = нараховано до копійки (API і браузер, підказки «за N дн.» немає).
- З роботами (сирий SQL-шлях дат): прийнятий 02.12 → 30 дн. 3 050,00; FIRED без дати → оклад 0, бонус 50,00;
  звільнений 03.12 з нарядом 04.12 → 3 дн. 350,00.
- Браузер: «(за 4 дн. з 7)» біля «немає завершених робіт» у відомості 12–18.11.2098; у грудневій — рядок
  «Оклад за період 3 100,00» без підказки. Англійська локаль наживо не перемикалась (рядок
  `breakdown.salaryDays` en перевірено в каталозі).
- BR-PAYR-018 наживо не відтворювався: відомість без розшифровки API вже не створює (покрито
  integration-кейсом із межами за Києвом і філією).

**Спостереження, не баги:** розподіл «Зарплати» у P&L (BR-RPT-030) ділить `accruedAmount` між місяцями
пропорційно дням ПЕРІОДУ, а не дням окладу (`salaryRanges`) — для відомості через межу місяців із прийомом
посередині частка окладу піде не в той місяць. За текстом BR-RPT-030 так і задумано; уточнення — за власником.

---

## Session 2026-12-05 — tester: «Гроші й документи», частина A (`92f5ef2b3..031b982cf`)

Обсяг: BR-WO-042 (номер наряду в транзакції), BR-CP-020 (зміна типу контрагента), BR-BANK-002/049 (дублі
виписки за externalId + напрям), BR-DASH-001..003 (дашборд із сервера, суми за валютами, рольове приховування),
tenant-guard для `createManyAndReturn`. Зачеплені спеки api (work-orders numbering + rollback integration,
calendar-slot-adopt, counterparties.type-change, bank-statements/*, dashboard, tenant-guard integration) і web
(dashboard, BankStatementImportModal, useDashboardData.roles) — зелені (`verdict.sh`).

**Живі перевірки (API :3000, браузер :3001; тестові дані прибрано — 43 наряди, 1 рахунок USD, 6 контрагентів,
2 авто, 2 банківські рахунки, 7 банк-транзакцій проігноровано, 9 працівників):**

- Наряд на зайнятий підйомник → 400 «Підйомник вже зайнятий на цей час»; наступний наряд — номер +1 (без дірки).
  Клон наряду з видаленим контрагентом → 404 «Контрагента було видалено…»; наступний — +1. 6 паралельних
  створень: номери унікальні й без пропусків (311 мс); 30 паралельних (половина з підйомником): 28 × 201,
  2 × 400 (вихідний філії), номери 6891..6918 без пропусків, 1,4 с, без зависань. Два паралельні наряди на той
  самий підйомник і час → 201 + 400, наступний номер без дірки.
- Контрагент CLIENT із 13 нарядами: → SUPPLIER 400 (текст із кількостями), → BOTH 200, BOTH → SUPPLIER 400,
  BOTH → CLIENT 200. У картці (браузер) 400 видно червоним блоком над формою, з кількістю нарядів і рахунків.
  Без документів: CLIENT → BOTH → SUPPLIER і SUPPLIER → CLIENT — 200 (договори — Bug #1073).
- Імпорт виписки: файл із парою IN/OUT одного externalId і повтором рядка → прев'ю: IN `matched` SERVICE 1.0,
  OUT `matched` SUPPLIER_PAYMENT 1.0 (IBAN контрагента BOTH), повтор `notFound`; запис: створено 3, пропущено 1
  (повтор у файлі). Повторний файл: усі 4 `duplicate`, створено 0, пропущено 4 поіменно. Видалений ручний рядок
  (його `MANUAL-…` у файлі): IN — `duplicate` і пропущений, OUT з тим самим id — заведений. Браузер: вікно
  імпорту «Імпортувати (0)» → «Створено: 0 · Пропущено 4 дублі», «Показати пропущені» → таблиця 4 рядків.
- Дашборд: `activeWo` 5, `waitingWo` 67, `completedTodayWo` 0, `pendingInvoices` 1007, UAH 143 453,74 / 1007 —
  збігаються з SQL (postgres MCP). Рахунок 300 USD → окремий рядок `USD 300 / 1`; у браузері картка
  «Несплачені рахунки 1008 · 143 453,74 ₴ · 300,00 USD». MECHANIC і STOREKEEPER: `unpaidByCurrency` = null,
  решта полів — ті самі числа; ACCOUNTANT — масив. Кеш: перший запит — механіка (заповнив кеш), далі ADMIN
  отримав суми з того самого знімка — не тече між ролями.

---

## Bug #1073 — [MEDIUM] Зняття ролі без документів лишає договір знятої ролі (SUPPLIER із самим SALE, CLIENT із самим PURCHASE)

**Файл:** `apps/api/src/modules/counterparties/counterparties.service.ts` (`update` → `assertRoleRemovable`)
**Severity:** MEDIUM
**Категорія:** business-logic

**Опис:** BR-CP-020 рахує документи ролі (наряди, рахунки, оплати / замовлення, повернення, оплати постачальнику),
але не договори. Відтворено наживо: CLIENT + головний SALE-договір → BOTH → SUPPLIER = 200, контрагент-постачальник
має лише `SALE` (головний) і жодного `PURCHASE`; SUPPLIER (створений з автодоговором PURCHASE) → CLIENT = 200,
клієнт має лише `PURCHASE`. Обидва стани заборонені іншими шляхами: `validateContractType` (SUPPLIER — лише
PURCHASE, CLIENT — лише SALE) і guard `removeContract` (постачальник без PURCHASE). Форма договору (BR-CP-005)
фільтрує вид за типом — збережений вид не входить у список. Не регресія: до BR-CP-020 тип мінявся вільно взагалі.
**Очікувана поведінка:** визначає власник — (а) договір знятої ролі теж тримає роль (400, як документи), але тоді
SUPPLIER, створений помилково, не стане CLIENT без проміжного BOTH і видалення автодоговору; (б) договори знятої
ролі soft-delete разом зі зміною типу; (в) лишити як є й дозволити редагування такого договору.
**Фактична поведінка:** договір знятої ролі лишається і стає «чужим» для типу контрагента.
**Статус:** [x] закрито без зміни коду — рішення власника 2026-12-05: договір не видаляємо, лишається для історії
(записано в BR-CP-020).

---

## Session 2026-12-05 — tester: дашборд — чернетки рахунків окремо від виставлених (`68dbe6a13..156737b9c`, BR-DASH-002/003)

Перевірено наживо (API :3000, web :3001, SQL через postgres MCP): `GET /dashboard/summary` для OWNER —
`pendingInvoices 972 / unpaidByCurrency UAH 125 004,00` і `draftInvoices 40 / draftByCurrency UAH 19 909,74`
збігаються з SQL (`SENT|PARTIALLY_PAID|OVERDUE` / `DRAFT`, `paidAmount < amount`, без видалених); 75 чернеток,
віддзеркалених з оплачених нарядів (`paidAmount = amount`), — ніде. Чернетка 123,45 USD → `draftByCurrency`
другим рядком; у браузері «Чернетки: 42 · 20 909,74 ₴ · 123,45 USD». DRAFT → SENT (API) → після кешу 25 с
картка «973 · 125 004,00 ₴ · 123,45 USD · Чернетки: 41 · 20 909,74 ₴». MECHANIC через API — суми `null`,
кількості ті самі. Лише чернетки (відповідь підмінено `page.route`) — картка «0», синя, рядок чернеток.

---

## Bug #1074 — [HIGH] Кеш TanStack Query переживає вихід: наступна роль у тій самій вкладці бачить суми попередньої

**Файл:** `apps/web/src/components/QueryProvider.tsx` (`queryClient` з `lib/query-client.ts`)
**Severity:** HIGH
**Категорія:** security / frontend

**Опис:** `logout()` гасить токен і кидає `sto:logout`, але кеш TanStack Query не чистить ніхто. Ключ
`['dashboard','summary']` не містить ролі, `staleTime` 25 с — після виходу OWNER і входу MECHANIC у тій самій
вкладці (клієнтська навігація `router.push`) дашборд показує знімок OWNER без запиту до сервера. Відтворено в
браузері: механік бачить «972 · 125 004,00 ₴ · Чернетки: 42 · 20 909,74 ₴ · 123,45 USD»; лише через ~30 с
(refetchInterval) — «972 · Чернетки: 42». Порушує BR-DASH-003; те саме стосується будь-якого запиту з кешу
(gcTime 5 хв) — дані попереднього користувача на спільному ПК.
**Очікувана поведінка:** вихід (ручний, «на всіх пристроях», протермінована сесія) очищує кеш запитів.
**Фактична поведінка:** кеш живе до `staleTime`/`gcTime`.
**Статус:** [x] виправлено — `QueryProvider` слухає `sto:logout` і робить `queryClient.clear()`; тест
`components/__tests__/QueryProvider.test.tsx` (мутація: без слухача падає). Наживо: власник → вихід → механік —
одразу «973 · Чернетки: 41», новий запит `summary` 200.

---

## Bug #1075 — [LOW] Немає тесту сторінки на «лише чернетки, жодного виставленого»

**Файл:** `apps/web/src/app/(app)/dashboard/__tests__/DashboardPage.roles.test.tsx`
**Severity:** LOW
**Категорія:** test-coverage

**Опис:** BR-DASH-002 каже «картка показує число виставлених і окремий рядок чернеток». Гілка `pendingInvoices = 0`
при `draftInvoices > 0` (картка «0», синя, лише рядок чернеток) не покрита — перевірено лише наживо.
**Статус:** [x] виправлено — кейс «лише чернетки, жодного виставленого» у `DashboardPage.roles.test.tsx`.

Тестові дані прибрано через API: чернетка UAH, контрагент і механік — видалені (soft delete); рахунок USD
виставлено й скасовано (CHARGE + CREDIT_NOTE 123,45 — нетто 0), видалити його API не дає («лише чернетку»),
тож він лишився `CANCELLED` у базі.

---

## Session 2026-12-05 — tester: живий дашборд і рахунок наряду іншому платнику (`ad73f5f5d..eecc4e993`, BR-DASH-004, BR-INV-029..031, BR-PAY-034, BR-SETL-017, BR-WO-043)

Наживо (dev API + браузер, admin): страхова 700,50 з 1 200 → «Виставити» → «Рахунок замовнику» на франшизу 499,50 →
часткова оплата страхової 300 → оплата франшизи з шапки → дашборд після клієнтської навігації: «Оплати сьогодні»
+499,50 без перезавантаження. API-сценарії: оплата чернетки страхової (400), переплата замовника (400), переплата
страхової (400), страхова платить наряд напряму / замовник — рахунок страхової (400), скасування рахунку страхової
з оплатами (400) і без (CREDIT_NOTE + CREDIT_NOTE_CANCEL, баланси повернулись), сторно оплати страхової після
«Оплачено» (наряд → «Виставлено», рахунок → «Частково оплачено», борг 300 на страховій), скасування наряду з
виставленим рахунком страховій (обидва баланси 0, обидва рахунки скасовані), валютний наряд (створення й зміна
платника — 400; кнопка в картці неактивна з підказкою), рахунок замовнику, виставлений повністю, блокує виставлення
страховій (I1), застаріла чернетка замовника → «Оновити з наряду» → рядок «Частка за нарядом» 499,50/ПДВ 83,33.
Звірка (SQL-аналоги звірок 2 і 3 по тестових контрагентах і нарядах) — 0 розбіжностей. Ролі: механік — `/all` і
`/find` 403 (картка їх не запитує), адміністратор — 200.

## Bug #1076 — [MEDIUM] Картка наряду (вікно зі списку) «Оплатити» пропонує замовнику залишок усього наряду, хоч частину виставлено страховій

**Файл:** `apps/web/src/components/ui/CreateWorkOrderModal.tsx` (ціль `ClientPaymentModal`)
**Severity:** MEDIUM
**Категорія:** frontend / business-logic

**Опис:** BR-PAY-034 обмежує оплату замовника несплаченою часткою (сума наряду − виставлене іншим платникам).
Сторінку наряду (`PageClient`) на це переведено, а картку наряду, що відкривається зі списку нарядів і календаря
(`?open=`), — ні: вона й далі брала `totalAmount`/`paidAmount` наряду. Наживо: наряд 1 200, страховій виставлено
700,50, страхова сплатила 300, замовник — франшизу 499,50 → вікно «Оплата наряду» картки: «Сума наряду: 1 200,00 ·
Уже оплачено: 799,50 · Залишок до сплати: 400,50» — порожнє поле суми = 400,50 (борг страхової), сервер відповідає
«Сума перевищує несплачену частку замовника (0.00)».
**Очікувана поведінка:** обидва «Оплатити» наряду пропонують одне — частку замовника й сплачене ним.
**Фактична поведінка:** правило стоїть лише на одному з двох шляхів (клас T1.3 «нове правило лише на одному шляху»).
**Статус:** [x] виправлено — спільний `customerPaySums` (`lib/invoice-payment.ts`) для сторінки й картки; картка
перед відкриттям вікна читає `GET /invoices/from-work-order/:id/all` (лише з «Виконано»). Тести:
`CreateWorkOrderModal.payment.test.tsx` (+2, мутація: без часток падає), `lib/__tests__/invoice-payment.test.ts` (+2).
Наживо після фіксу: «Частка замовника: 499,50 · Уже оплачено: 499,50 · Залишок до сплати: 0,00».

---

## Bug #1077 — [LOW] Вікно оплати сторінки наряду підписує частку замовника як «Сума наряду»

**Файл:** `apps/web/src/components/ui/ClientPaymentModal.tsx`
**Severity:** LOW
**Категорія:** frontend

**Опис:** після виставлення страховій сторінка наряду передає вікну частку замовника (499,50), а вікно пише
«Сума наряду: 499,50 ₴» при наряді на 1 200 — касир бачить хибну суму документа.
**Статус:** [x] виправлено — `ClientPaymentTarget.customerShare` → підпис «Частка замовника:» (ключ
`payment.customerShareAmount`, uk/en). Тести: `ClientPaymentModal.test.tsx` (+1), `PageClient.payer-shares.test.tsx`
(прапорець у цілі оплати).

---

## Bug #1078 — [LOW] Рахунок замовнику лишається на франшизу після скасування рахунку страховій

**Файл:** `apps/api/src/modules/invoices/invoices.service.ts` (`transition` → CANCELLED стороннього рахунку)
**Severity:** LOW
**Категорія:** business-logic (документ, не гроші)

**Опис:** наряд 1 200, страховій виставлено 400, рахунок замовнику — 800 (франшиза). Скасування рахунку страховій
повертає борг замовнику (баланс 1 200 — вірно), але рахунок замовнику лишається на 800. Замовник платить 1 200 →
наряд «Оплачено», рахунок замовнику «сплачено 800 з 800». Чернетку можна оновити з наряду лише поки наряд «Виконано»/
«Виставлено»; виставлений рахунок не оновлюється взагалі. Інваріанти (I1, звірка) не порушені, гроші вірні —
розходиться лише документ.
**Статус:** [x] виправлено — рішення власника 2026-12-05: скасування виставленого рахунку іншому платнику, поки
рахунок замовнику виставлено, → 400 `err.invoice.customerInvoiceIssuedCannotCancelThirdParty` (BR-INV-031); порядок —
скасувати рахунок замовнику, потім сторонній, виставити замовнику заново. Тест — `invoices.third-party.spec.ts`.

---

## Bug #1079 — [LOW] E2E «живий дашборд» рахує чернетки всієї організації — падає паралельно з іншими спеками

**Файл:** `apps/web/e2e/dashboard.spec.ts` («рахунок-чернетка, створена на іншій сторінці, одразу на дашборді»)
**Severity:** LOW
**Категорія:** test-coverage

**Опис:** тест очікував `draftInvoices` після ≥ до + 1. Лічильник спільний для організації: у прогоні разом із
`work-order-third-party-invoice.spec.ts` / `client-payments.spec.ts` (паралельні воркери виставляють і оплачують свої
чернетки) він падав і проходив лише з retry (`1 flaky`).
**Статус:** [x] виправлено — перевірка свіжості знімка: `timestamp` відповіді `GET /dashboard/summary` не раніший за
`createdAt` щойно створеного рахунку (без скидання на запис сервер віддав би знімок першого відкриття). Прогін
`--repeat-each=3 --retries=0` двічі і разом із трьома суміжними спеками — без падінь і flaky.

## Session 2026-12-05 — tester: сплачена чернетка рахунку наряду — «Оплачено» (`deccd9c2e..eb86c748a`, BR-INV-032, BR-PAY-034)

Наживо (dev :3000/:3001, дані через API й UI, клієнт «QA Клієнт INV032 …»): чернетка → повна оплата → «Оплачено»;
аванс 400 з 1200 → чернетка лишається чернеткою, доплата → «Оплачено»; сторно доплати → «Частково оплачено»
(400 лишилось), наряд «Виставлено»; видалення трьох із чотирьох рядків часткової чернетки (сума 300 ≤ сплачених 400)
— збереження пройшло, рахунок «Чернетка» 300/300; рахунок для сплаченого наряду (кнопка й підписання акта) — одразу
«Оплачено»; страхова 900 + замовник 300 → «Оплатити» неактивна з підказкою на сторінці й у картці, оплата страхової →
наряд «Оплачено». Дашборд: сплачені чернетки не в «чернетках» і не в «неоплачених». Звіт ПДВ (`reports.service`,
статуси SENT/PARTIALLY_PAID/PAID/OVERDUE) тепер включає такі рахунки — зафіксовано, не баг (рішення власника).

## Bug #1080 — [MEDIUM] Картка рахунку після «Виставити» показує «Надіслано», хоча сервер зробив його «Оплачено»

**Файл:** `apps/web/src/components/ui/InvoiceCreateModal.tsx` (`doTransition`)
**Severity:** MEDIUM
**Категорія:** frontend

**Опис:** після переходу картка ставила статус, який натиснули (`setCurrentStatus(newStatus)`), а не той, що
повернув сервер. Рахунок наряду, вже покритий оплатами наряду, на DRAFT → SENT сервер одразу переводить у
«Оплачено» чи «Частково оплачено» (BR-INV-018, BR-INV-032). Наживо: чернетка 300 зі сплаченими 300, «Надіслано» →
картка «Надіслано» з дією «Скасовано» (сервер: PAID, переходів немає — клік дав би 400).
**Очікувана поведінка:** статус і «Оплачено» картки — з відповіді `POST /invoices/:id/transition`.
**Фактична поведінка:** статус натиснутої кнопки до повторного відкриття картки.
**Статус:** [x] виправлено — статус і сплачене беруться з відповіді сервера; регресійний тест у
`InvoiceCreateModal.issue-without-lines.test.tsx`.

## Bug #1081 — [HIGH] Рахунок страховій не скасувати: рахунок замовнику на франшизу став «Оплачено» сам

**Файл:** `apps/api/src/modules/invoices/invoices.service.ts` (`assertWorkOrderInvoiceTransitionInTx`, BR-INV-031) ×
`work-order-invoice-mirror.ts` (BR-INV-032)
**Severity:** HIGH
**Категорія:** business-logic

**Опис:** BR-INV-031 (Bug #1078) забороняє скасувати виставлений рахунок страховій, поки рахунок замовнику на
франшизу «виставлено» (будь-який із SENT/PARTIALLY_PAID/OVERDUE/PAID), і радить «спершу скасуйте його». Рахунок
замовнику, створений після оплати франшизи, за BR-INV-032 одразу «Оплачено», а «Оплачено» — кінцевий статус
(`INV_TRANSITIONS.PAID = []`). Наживо: наряд 1200, страхова 900 виставлено, замовник сплатив 300, «Рахунок» замовнику
→ РАХ «Оплачено» 300/300; скасування рахунку страховій → 400 «спершу скасуйте рахунок замовнику», а його скасувати
не можна. Вихід — лише сторно реальної оплати замовника. До BR-INV-032 той самий рахунок лишався чернеткою й не
заважав (тупик був лише для рахунку, який виставили й потім сплатили).
**Очікувана поведінка:** відмова страхової (скасування її рахунку) має шлях без сторно отриманих грошей — потрібне
рішення власника: (а) BR-INV-031 не стосується сплаченого рахунку замовнику (борг повертається на наряд, рахунок
замовнику лишається документом на сплачену частку), або (б) «Оплачено» рахунку наряду можна скасувати, або
(в) текст відмови для сплаченого рахунку замовнику називає шлях через сторно.
**Фактична поведінка:** тупик із порадою, яку виконати неможливо.
**Рішення власника (2026-12-05):** (в) — через сторно оплати. Логіку не змінено; для сплаченого рахунку замовнику
відмова каже інше: «Замовник уже оплатив свій рахунок — спершу сторнуйте його оплату й скасуйте рахунок замовнику,
потім рахунок іншому платнику, і виставте замовнику заново» (`err.invoice.customerInvoicePaidCannotCancelThirdParty`).
**Тест:** `invoices.third-party.spec.ts` — «рахунок замовнику вже оплачено → 400 з вказівкою спершу сторнувати його оплату».
**Статус:** [x] виправлено

---

## Session 2026-12-06 — sto-tester: реєстр «Оплати клієнтів» (TECH-DEBT (б) №32 етап 1 + №79, BR-PAY-036), наживо в браузері

Наживо на власному web :3002 (API :3000): фільтри разом (пошук + період + джерело + каса/рахунок + стан + виписка),
скидання сторінки, порожній результат, смуга помилки з «Повторити»; сторно безготівкової з реєстру (баланс +120,
рахунок «Надіслано», «сплачено» 0, картка рахунку після клієнтського переходу — свіжа); Escape у вікні сторно з
причиною питає; «Відкрити в касі» — та каса, день, підсвітка рядка, «Назад» повертає реєстр; `/payments/<id>` →
`?open=`, неіснуючий id — «не знайдено», «Показати всі оплати»; «Пов'язані документи» рахунку → `?open=`; USD-оплата;
оплата з виписки й її сторно; чек у черзі ПРРО й онлайн-оплата (відповідь списку підмінена в браузері); приймальня
(без «Сторнувати», «Відкрити в касі» є, без фільтра рахунку), механік (/403 без запиту списку); Tab/Enter по рядках.

## Bug #1082 — [LOW] Оплата з банківської виписки в реєстрі й картці сторно — сирий код «bank» замість способу

**Файл:** `apps/web/src/app/(app)/payments/page.tsx` (`methodName`), `apps/web/src/hooks/api/usePaymentMethods.ts`
(`usePaymentMethodName`), `apps/web/src/lib/linked-configs.tsx` (`METHOD_LABELS`)
**Severity:** LOW
**Категорія:** frontend

**Опис:** рознесення рядка виписки (`bank-reconciliation.service.ts`, `matchTransaction` / авто-матч) створює оплату
зі службовим кодом способу `bank`, якого в довіднику НДІ немає. Реєстр бере назву лише з довідника й інакше показує
код: наживо колонка «Спосіб» — «bank» (у dev-базі 30 таких чинних оплат), панель — так само, вікно сторно з реєстру —
«Спосіб bank»; рядок оплати в «Пов'язаних документах» — «Метод bank».
**Очікувана поведінка:** службовий код має підпис — «Банківська виписка».
**Фактична поведінка:** «bank».
**Фікс:** `paymentMethodDisplayName` (довідник → службовий код `bank` → `null`) — спільний для реєстру й
`usePaymentMethodName` (картка сторно з будь-якого входу); ключ `payments:methodSystem.bank`; реєстр передає картці
готовий `methodLabel`; `METHOD_LABELS` «Пов'язаних документів» — `bank`.
**Тест:** `PaymentsPage.reversal.test.tsx` — «оплата з виписки (код `bank`) — «Банківська виписка» в колонці й у картці
сторно»; `PaymentReversalModal.test.tsx` — кейс `bank` у «спосіб %s — підпис …». Мутація (без підпису службового
коду) — обидва червоні.
**Статус:** [x] виправлено

## Bug #1083 — [LOW] За посиланням `/payments?open=<id>` збережене подання «вмикалося», а список не змінювався

**Файл:** `apps/web/src/app/(app)/payments/page.tsx` (`SavedFiltersBar`)
**Severity:** LOW
**Категорія:** frontend

**Опис:** у режимі посилання (`?open=`) рядок фільтрів схований, бо список відібраний до однієї оплати (`GET
/payments?id=`), а смуга збережених подань лишалась. Наживо: подання «Банк» (джерело «Банк») збережене, відкрито
`/payments?open=<готівкова оплата>`, клік по поданню — кнопка подання стала активною, запит лишився `?id=…`, у списку
та сама готівкова оплата. Позначка «активне подання» бреше: відбору немає.
**Очікувана поведінка:** за посиланням подань немає (як і рядка фільтрів); «Показати всі оплати» повертає їх.
**Фактична поведінка:** подання клікабельні й «активні» без жодного впливу на список.
**Фікс:** смуга подань — лише без `openId`.
**Тест:** `PaymentsPage.row-click.test.tsx` — «?open=<id> — збережених подань немає; без посилання — є» (мутація —
червоний).
**Статус:** [x] виправлено

## Session 2026-12-07 — sto-tester: походження оплати й прив'язка рядка виписки до наявних оплат (TECH-DEBT (б) №32 етап 2, `7594f2f8c^..6e7f2dcc1`, `b8fc16571`, `a487bc0d3`; BR-BANK-050/051/052, BR-PAY-024/036/037)

## Bug #1084 — [MEDIUM] «Наявні оплати»: вибрана оплата, якої вже немає серед кандидатів, лишається у виборі невидимою — зняти її не можна

**Файл:** `apps/web/src/components/ui/PaymentLinkFields.tsx`
**Severity:** MEDIUM
**Категорія:** frontend (гроші)

**Опис:** вибір зберігає самі рядки кандидатів (щоб сума не губилась, коли пошук їх ховає), а список прапорців
малює лише поточну відповідь `GET …/payment-candidates`. Оплата, яку між завантаженням і відправкою підтвердив інший
рядок, сторнували чи внесли в касу, дає 400 `paymentLinkMismatch`; `onSettled` перечитує кандидатів — її там уже
немає, а у виборі вона лишилась: прапорця, щоб її зняти, немає, підсумок і комісія рахують її, кожна наступна спроба
— та сама відмова. Вихід — лише закрити вікно. Те саме з оплатою, схованою пошуком чи періодом: вона в сумі, але не
видно, що саме вибрано; порожній результат пошуку ховає і вибрані.
**Очікувана поведінка:** вибрані оплати завжди видно в списку з прапорцем (зняти можна), навіть коли поточний пошук /
період їх не повертає.
**Фактична поведінка:** невидима «застрягла» оплата в сумі; відправка неможлива до перевідкриття вікна.
**Фікс:** список прапорців = вибрані, яких поточна відповідь не містить (зверху), + кандидати сервера; порожнє
повідомлення — лише коли немає ні тих, ні інших. Наживо (:3001): вибрано оплату 120 ₴, пошук «zzz-немає» — рядок
лишився з поставленим прапорцем.
**Тест:** `MatchBankTransactionModal.payment-link.test.tsx` — «вибрану оплату вже забрав інший рядок…» і «вибрана
оплата, яку пошук не повертає, видно в списку» (мутація `listed = кандидати` — обидва червоні).
**Статус:** [x] виправлено

## Bug #1085 — [LOW] «Наявні оплати»: понад 200 вибраних — технічна відмова сервера «Масив "paymentIds" містить забагато елементів»

**Файл:** `apps/web/src/components/ui/PaymentLinkFields.tsx`, `MatchBankTransactionModal.tsx`
**Severity:** LOW
**Категорія:** frontend

**Опис:** сервер приймає 1…200 оплат (`@ArrayMaxSize(PAYMENT_LINK_MAX_PAYMENTS)`), кандидатів віддає до 200 на запит,
але вибір накопичується між пошуками й періодами без стелі. 201-ша оплата → 400 з загальним текстом class-validator
`Масив "paymentIds" містить забагато елементів` — назва поля замість пояснення.
**Очікувана поведінка:** вікно не дає вибрати понад 200 і пояснює чому.
**Фактична поведінка:** вибір без обмеження, відмова сервера з технічним текстом (наживо: 201 id →
`400 Масив "paymentIds" містить забагато елементів`).
**Фікс:** `PAYMENT_LINK_MAX_SELECTED = 200` (дзеркало `PAYMENT_LINK_MAX_PAYMENTS`): на стелі невибрані прапорці
вимкнені, під списком — «Не більше 200 оплат на один платіж — зніміть зайві, щоб вибрати інші» (uk/en).
**Тест:** `MatchBankTransactionModal.payment-link.test.tsx` — «стеля вибору — 200 оплат» (мутація `disabled={false}`
— червоний).
**Статус:** [x] виправлено

## Bug #1086 — [LOW] Помилки прив'язки рядка: сума «1500.49» з крапкою замість «1 500,49»

**Файл:** `apps/api/src/modules/bank-statements/bank-reconciliation.service.ts` (`linkPayments`)
**Severity:** LOW
**Категорія:** i18n / API-помилки

**Опис:** `paymentLinkShort` і `paymentLinkFeeCategory` підставляли суми через `toFixed(2)`. Наживо: «Сума вибраних
оплат (120.00) менша за суму рядка (200.00) — доберіть оплати». Решта сум у помилках (каса, залишок) — через
`formatMoneyForMessage` за мовою запиту.
**Очікувана поведінка:** «1 500,49» (uk) / «1,500.49» (en).
**Фікс:** `formatMoneyForMessage(…, locale)` для `selected`, `row`, `fee`.
**Тест:** `bank-reconciliation.payment-link.spec.ts` — очікування двох кейсів переведено на «50,00» і
`1\s500,49` (мутація назад на `toFixed` — обидва червоні).
**Статус:** [x] виправлено

## Bug #1087 — [LOW] Flaky E2E `payments-registry.spec.ts:303` «Відкрити в касі»: меню рядка зникає після відкладеного пошуку

**Файл:** `apps/web/e2e/payments-registry.spec.ts` (`openRegistry`)
**Severity:** LOW
**Категорія:** test (E2E)

**Опис:** `openRegistry` вводить пошук і повертає керування одразу. Пошук сторінки іде з затримкою
(`useDebounce`): спершу видно список БЕЗ пошуку, і рядок клієнта в ньому вже є — тест відкриває меню рядка;
потім приходить запит із `q`, ключ запиту змінюється, список на мить порожніє (без `placeholderData`) і монтується
заново — меню зникає. Лог: «element was detached from the DOM, retrying» → тайм-аут 120 с на `menuitem`
«Відкрити в касі»; на повторі — проходить. Продукт працює, гонка — у тесті.
**Фікс:** `openRegistry` чекає відповідь `GET /payments` із `q = CLIENT`, а не перший видимий рядок.
**Перевірка:** `payments-registry.spec.ts --repeat-each=3 --retries=0` — 12/12 (до фіксу: 1 flaky на 4 тести).
**Статус:** [x] виправлено

## Session 2026-12-07 — sto-tester: повна бокова панель у всіх списках (TECH-DEBT №25, `854315dcd..5873863f3`), наживо в браузері

Пройдено в браузері (dev :3001): оплати клієнтів, оплати постачальникам (`?openPayment=`, перехід
вкладок), правила цін, інфраструктура (4 вкладки), каса (операції, каси, статті), каталог (одиниці,
марки, статуси товарів), статуси контрагентів, банк (рядки виписки, рахунки), марки авто (`?open=`,
давнє `?make=`, моделі в панелі), НДІ (оплата, ставки ПДВ, валюти, курси). Клік / Enter перемикають
панель; «⋯» = дії панелі; Escape закриває лише верхній шар (меню, вкладена картка, підтвердження);
після дії список і панель свіжі; видалені — лише перегляд; налаштування полів панелі переживають
перезавантаження; кеші інших сторінок (валюта → картка рахунку, філія → вибір зони) — свіжі.
Правила: BR-CASH-035 (каса з грошима — «Позначити на видалення» вимкнене з причиною), системні
спосіб оплати й валюта без «Видалити», BR-VEH-009 (марка видаляється разом із моделями).
Роль ACCOUNTANT наживо не перевірено: живого бухгалтера з логіном у dev-базі немає.

## Bug #1088 — [LOW] Довідники без фільтра дат радять «зокрема період дат»

**Файл:** `apps/web/src/components/ui/empty-state.tsx` (`ListEmptyState`) + 8 списків №25
**Severity:** LOW
**Категорія:** frontend

**Опис:** №25 перевів довідники (одиниці, марки, статуси, марки авто, інфраструктура, НДІ, правила
цін, каси) на `ListEmptyState`. Його порожній стан «за фільтрами» має один текст «Змініть або
скиньте фільтри — зокрема період дат», написаний для журналів із датою. У довідника фільтра дат
немає — підказка посилає шукати поле, якого на екрані немає.
**Очікувана поведінка:** у списку без дат — «Змініть або скиньте пошук і фільтри».
**Фактична поведінка:** «…зокрема період дат» після пошуку без збігів на кожному довіднику.
**Фікс:** проп `withoutDates` у `ListEmptyState` (ключ `common:emptyFiltered.descNoDates`), його
передають вісім списків без дат; журнали з датою не змінено. Тест — `list-ux-primitives.test.tsx`
(мутацію перевірено: без фіксу падає).
**Статус:** [x] виправлено

## Bug #1089 — [LOW] Графік оплат постачальникам: дубль ключа рядка «борг без документа»

**Файл:** `apps/web/src/app/(app)/purchase-orders/SupplierPaymentScheduleTab.tsx`
**Severity:** LOW
**Категорія:** frontend

**Опис:** у панелі документів клітинки «Разом» (усі постачальники) синтетичний рядок «борг без
документа» (`poId === ''`) є в кожного постачальника, а ключ рядка — `doc.poId || doc.number`.
Номер однаковий → React: «Encountered two children with the same key» (видно в лозі зачепленого
E2E `supplier-payments.spec.ts`); при оновленні рядки можуть зникати чи дублюватись. Поза №25, але
трапилось у зачепленому прогоні.
**Фікс:** ключ синтетичного рядка — `${supplierId}:${number}`. Тест у
`SupplierPaymentScheduleTab.test.tsx` (мутацію перевірено).
**Статус:** [x] виправлено
