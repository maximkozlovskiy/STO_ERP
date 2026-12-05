# Counterparty — Dossier

> Контрагент: клієнт (CLIENT), постачальник (SUPPLIER), або обидва (BOTH).
> Центральний агрегат CRM — пов'язаний з нарядами, рахунками, замовленнями, розрахунками.

---

## Prisma модель

```prisma
model Counterparty {
  id            String           @id @default(dbgenerated("gen_random_uuid()")) @db.Uuid
  orgId         String           @db.Uuid
  type          CounterpartyType              // CLIENT | SUPPLIER | BOTH
  firstName     String?
  lastName      String?
  companyName   String?
  edrpou        String?
  vatPayer      Boolean          @default(false)
  phone         String?
  email         String?
  notes         String?
  legalForm     LegalForm?                    // INDIVIDUAL | FOP | TOV | AT | PP | OTHER
  legalAddress  String?
  actualAddress String?
  bankAccount   String?
  bankName      String?
  contactPerson String?
  taxNumber     String?
  syncVersion   BigInt           @default(0)
  createdAt     DateTime         @default(now())
  updatedAt     DateTime         @updatedAt
  deletedAt     DateTime?
}

model CounterpartyContract {
  id               String       @id ...
  orgId            String       @db.Uuid
  counterpartyId   String       @db.Uuid
  number           String
  contractType     ContractType              // PURCHASE | SALE
  startDate        DateTime     @db.Date
  endDate          DateTime?    @db.Date
  isPrimary        Boolean      @default(false)
  creditLimit      Decimal?     @db.Decimal(15, 2)
  paymentDeferDays Int?
}

// Кастомні статуси-мітки (VIP / Постійний / Проблемний / Чорний список) — per-org довідник.
model CounterpartyStatus {
  id          String    @id @default(dbgenerated("gen_random_uuid()")) @db.Uuid
  orgId       String    @db.Uuid
  name        String
  color       String    @default("#6b7280")   // hex, керує кольором badge-мітки у картці
  syncVersion BigInt    @default(0)
  createdAt   DateTime  @default(now())
  updatedAt   DateTime  @updatedAt
  deletedAt   DateTime?
  // @@unique([orgId, name]); @@index([orgId, deletedAt]); @@index([orgId, syncVersion])
}

// Junction M:N (контрагент ↔ статус). Без deletedAt/syncVersion (як інші junction).
model CounterpartyStatusLink {
  id             String   @id @default(dbgenerated("gen_random_uuid()")) @db.Uuid
  orgId          String   @db.Uuid
  counterpartyId String   @db.Uuid
  statusId       String   @db.Uuid
  createdAt      DateTime @default(now())
  // @@unique([counterpartyId, statusId]); @@index([orgId, counterpartyId]); @@index([orgId, statusId])
}
```

**Відносини:**

- ← `CustomerGarage[]` (гаражі клієнта, кожен може мати кілька авто)
- ← `CounterpartyContract[]` (договори: PURCHASE для постачальника, SALE для клієнта)
- ← `CounterpartyStatusLink[]` (statusLinks — M:N до `CounterpartyStatus`, кастомні мітки)
- ← `SettlementAccount?` (один рахунок розрахунків per counterparty)
- ← `WorkOrder[]`, `Invoice[]`, `PurchaseOrder[]`, `Payment[]`
- ← `CalendarSlot[]` (прямий запис без наряду)
- → `Good[]` (as `preferredSupplier`)

**Індекси:**

- `(orgId, deletedAt)`, `(orgId, type, deletedAt)`, `(orgId, syncVersion)`

---

## API Endpoints (`/api/counterparties`)

| Метод  | URL                                                     | Дія                                                                            |
| ------ | ------------------------------------------------------- | ------------------------------------------------------------------------------ |
| GET    | `/api/counterparties`                                   | Список (фільтри: type, q — пошук по імені/телефону); STOREKEEPER — BR-CP-014   |
| GET    | `/api/counterparties/:id`                               | Деталь                                                                         |
| POST   | `/api/counterparties`                                   | Створити                                                                       |
| PATCH  | `/api/counterparties/:id`                               | Оновити                                                                        |
| DELETE | `/api/counterparties/:id`                               | Soft-delete                                                                    |
| GET    | `/api/counterparties/:id/garages`                       | Гаражі контрагента                                                             |
| POST   | `/api/counterparties/:id/garages`                       | Додати гараж                                                                   |
| DELETE | `/api/counterparties/:id/garages/:garageId`             | Видалити гараж                                                                 |
| GET    | `/api/counterparties/:id/contracts`                     | Договори (?showDeleted=true → з soft-deleted); STOREKEEPER — BR-CP-014         |
| POST   | `/api/counterparties/:id/contracts`                     | Додати договір                                                                 |
| PATCH  | `/api/counterparties/:id/contracts/:contractId`         | Оновити договір                                                                |
| DELETE | `/api/counterparties/:id/contracts/:contractId`         | Soft-delete договору (→ promote isPrimary на наступний)                        |
| POST   | `/api/counterparties/:id/contracts/:contractId/restore` | Відновити (deletedAt→null, isPrimary→false) — OWNER/ADMIN                      |
| POST   | `/api/counterparties/:id/statuses`                      | Призначити статус-мітку `{statusId}` (ідемпотентно) — OWNER/ADMIN/RECEPTIONIST |
| DELETE | `/api/counterparties/:id/statuses/:statusId`            | Зняти статус-мітку — OWNER/ADMIN/RECEPTIONIST                                  |
| POST   | `/api/counterparties/:id/telegram-link`                 | Посилання підписки на Telegram-бот (7 днів) — automation.md, BR-AUT-041        |
| DELETE | `/api/counterparties/:id/telegram-subscription`         | Відписати від бота — OWNER/ADMIN/RECEPTIONIST                                  |

**Довідник статусів** (`/api/counterparty-statuses`, окремий модуль — дзеркалить brands):

| Метод  | URL                                      | Дія                                              |
| ------ | ---------------------------------------- | ------------------------------------------------ |
| GET    | `/api/counterparty-statuses`             | Список (?showDeleted=true) + `counterpartyCount` |
| POST   | `/api/counterparty-statuses`             | Створити `{name, color?}` — OWNER/ADMIN          |
| PATCH  | `/api/counterparty-statuses/:id`         | Rename/recolor — OWNER/ADMIN                     |
| DELETE | `/api/counterparty-statuses/:id`         | Soft-delete (links лишаються) — OWNER/ADMIN      |
| POST   | `/api/counterparty-statuses/:id/restore` | Відновити (active-dup → 409) — OWNER/ADMIN       |

> `GET /api/counterparties` (список) і `/:id` (detail) обидва повертають `statuses: {id,name,color}[]`
> (лише активні, `deletedAt:null`) — badge-и у таблиці списку + у картці. `edrpou` лишається detail-only
> (toDto без `includeEdrpou`-прапора мапить statuses, але НЕ edrpou). `counterpartyCount` рахує лише
> активних контрагентів (`_count.links where counterparty.deletedAt:null` — Bug #723).

> **Комірник (STOREKEEPER, BR-CP-014).** `GET /api/counterparties` віддає йому
> `PaginatedSupplierLookupsDto`: лише невидалені SUPPLIER/BOTH (`types`/`type` лише звужують,
> `showDeleted` не діє), поля `id`, `type`, `firstName`, `lastName`, `companyName`, `edrpou`; пошук
> `q` — за назвою, ім'ям і ЄДРПОУ (не телефоном і не номером авто); сортування за балансом не діє.
> `GET /api/counterparties/:id/contracts` — `ContractSupplierLookupDto[]`: лише невидалені договори
> PURCHASE постачальника (`id`, `number`, `contractType`, `isPrimary`, `paymentDeferDays`); контрагент
> без ролі постачальника — 404. Решта маршрутів (`GET /:id`, гаражі, пов'язані документи, будь-який
> запис) — 403. Web: «Позиції» → фільтр і «Постачальник і ціна» (`ItemsView`), пошук постачальника в
> `PurchaseOrderCreateModal` (другим рядком — ЄДРПОУ; «Відкрити картку» комірнику недоступна).
> `SupplierConnectionModal` комірник не відкриває — підключення до API лише OWNER/ADMIN (BR-SCON).
> Сторінки «Контрагенти» в комірника немає: пункт меню й команда палітри йому не показуються
> (Bug #899, `lib/__tests__/nav-page-roles.test.ts`); «Постачальників немає» — порада звернутися до
> власника чи адміністратора, а не «додайте контрагента» (Bug #898).
> Тести: api `counterparties.storekeeper-suppliers.spec.ts`; web `ItemsView.suppliers.test.tsx`,
> `PurchaseOrderCreateModal.storekeeper-supplier.test.tsx`, `GoodsTab.suppliers-cache.test.tsx` (вкладка
> «Товари» переліку постачальників не тягне й кешу `cache:suppliers` не має — картка товару шукає
> постачальника на сервері, 2026-10-22); E2E
> `apps/web/e2e/purchase-storekeeper-suppliers.spec.ts` (комірник через інтерфейс: список, позиція,
> «Постачальник і ціна», пошук у картці замовлення — без 403, лише поля постачальника).

> Restore авто — `POST /api/vehicles/:id/restore` (OWNER/ADMIN). Перевіряє ланцюг parent'ів:
> `BadRequest` якщо гараж або контрагент авто видалені (спочатку відновити їх — Bug #601/#602).
> Vehicles `GET /api/vehicles?...&showDeleted=true` теж повертає soft-deleted (з `deletedAt`).

---

## UI (Web)

| Компонент / сторінка     | Файл                                                                                                                                                                   |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Список + вкладки         | `app/(app)/counterparties/page.tsx` (таб-роутер `?tab`: список / статуси / марки авто)                                                                                 |
| Картка контрагента       | `app/(app)/counterparties/[id]/page.tsx`                                                                                                                               |
| Довідник статусів (таб)  | `app/(app)/counterparties/CounterpartyStatusesTab.tsx`                                                                                                                 |
| Керування мітками        | `components/ui/CounterpartyStatusManager.tsx` (badge-и + dropdown; режими: керований / self-fetch) — у `CounterpartyEditModal` (вкладка «Основне») + `[id]/PageClient` |
| Edit Modal (з вкладками) | `components/ui/CounterpartyEditModal.tsx`                                                                                                                              |
| Detail Panel schema      | `lib/panel-schema.ts` → `COUNTERPARTY_PANEL_SCHEMA`                                                                                                                    |
| Hook (TanStack Query)    | `hooks/api/useCounterparties.ts`                                                                                                                                       |

**Вкладки CounterpartyEditModal:** main / vehicles / contracts / work-orders / messaging

**Вкладка «Повідомлення» (`components/ui/CounterpartyMessagingBlock.tsx`, автоматизація блок 4,
BR-AUT-011, 041, 042):** «не надсилати службові», «згода на маркетинг» (коли й хто змінив — лише
показ), бажаний канал з поясненням; кожен перемикач — `PATCH` лише свого поля. Блок «Telegram-бот»
(`TelegramSubscriptionBlock`): статус підписки, «Отримати посилання» → посилання й QR
(`TelegramLinkModal`, `next/dynamic`), «Відписати». Тести — `docs/objects/automation.md` (Web).

**Форма контрагента (`CounterpartyForm`, рішення власника 2026-10-12):** статуси-мітки стоять у
рядку з полем «Тип» (проп `typeAside`; лише при редагуванні наявного контрагента); секції
«Юридичні реквізити» й «Банківські реквізити» згорнуті за замовчуванням — вміст ховається, а не
розмонтовується (поля лишаються у формі), секція з помилкою валідації розкривається сама й
лишається розкритою після виправлення поля (згортає її лише користувач), а згорнута із заповненими полями позначена «заповнено». Та сама форма — у картці контрагента.
**Вкладки сторінки контрагентів (`?tab`):** список «Контрагенти» / за роздільником довідники
«Статуси» (мітки) і «Марки авто» (`?tab=vehicle-makes`, `VehicleMakesTab.tsx`; правила
BR-VEH-006…013 і тести — у [vehicle.md](vehicle.md))

---

## Бізнес-правила (BR-CP)

- **BR-CP-001**: `CounterpartyType`: CLIENT — тільки у клієнтських WO/Invoice; SUPPLIER — тільки у PO й оплаті постачальнику; BOTH — обидва потоки. Перевіряє API (`assertCounterpartyRole`, `common/utils/counterparty-role.ts`) при створенні й клонуванні наряду та рахунку, при зміні контрагента чернетки рахунку, при створенні PO і зміні його постачальника, при створенні й правці оплати постачальнику, при створенні повернення постачальнику і зміні його постачальника → 400. Пікер рахунку у web (`InvoiceCreateModal`) пропонує лише CLIENT/BOTH. Документи, створені до 2026-10-07 з «чужим» типом, лишаються редагованими (перевірка лише на вході контрагента в документ)
- **BR-CP-002**: Пошук по `firstName + lastName` АБО `companyName` (similarity окремо для кожного)
- **BR-CP-003**: `companyName` — B2B клієнти, `firstName + lastName` — фізичні особи; поля nullable у схемі, але **«назва» обов'язкова на рівні сервісу** (cross-field, гнучко): `create`/`update` вимагають `companyName` АБО `firstName`/`lastName` (`hasCounterpartyName()` guard, `BadRequest`). PATCH перевіряє merged-стан (очищення останньої назви теж → 400). Frontend: 3 точки створення (`CounterpartyEditModal` create/edit + `CalendarSlotModal` майстер) синхронізовані — guard з `.trim()` + однакове повідомлення; кнопка «Зберегти» disabled без назви; SUPPLIER → «Назва компанії» required
- **BR-CP-004**: **isPrimary в CounterpartyContract:** при soft-delete договору з `isPrimary: true` → promote наступного (`findFirst({ orderBy: { createdAt: 'asc' } })`) у той самий `$transaction`
- **BR-CP-005**: **Вид договору у формі (CounterpartyEditModal):** поле «Вид договору» — завжди редагований `<Select>` (НЕ disabled-блок), пункти ФІЛЬТРУЮТЬСЯ за типом контрагента через `contractTypesForCounterparty()`: SUPPLIER → лише `PURCHASE`, CLIENT → лише `SALE`, BOTH → обидва + порожній placeholder (обов'язковий вибір, guard на кнопці «Зберегти»). Дефолт при відкритті форми — `defaultContractType()` (єдиний доступний тип, або '' для BOTH). Submit бере вибір користувача (не перевизначає за типом контрагента).
- **BR-CP-006**: **CRUD договору у формі (CounterpartyEditModal):** рядок договору має кнопки олівець (редагувати) + кошик (soft-delete з `useConfirm`). `saveContract()` об'єднує POST (create) та PATCH (edit за `editingContractId`); `deleteContract()` → `DELETE` + optimistic filter із промоутом наступного головного ТОГО Ж `contractType`. isPrimary-optimistic scoped по `contractType` — дзеркалить бековий `swapType`-scope (для BOTH не чіпає інший тип). Усі handler'и з tenant-guard (`cpIdAtStart` vs `currentCpIdRef`).
- **BR-CP-007**: **CRUD авто у формі (CounterpartyEditModal, вкладка «Авто»):** рядок авто має кнопки олівець (редагувати) + кошик (delete з `useConfirm`). `saveVehicle()` об'єднує POST (create, auto-створює гараж «Основний» якщо нема) та PATCH `/vehicles/:id` (edit за `editingVehicleId`, БЕЗ `customerGarageId`). Форма редагує 5 базових полів (make/model/year/licensePlate/vin) — повне редагування на сторінці авто. tenant-guard як у договорів.
- **BR-CP-008**: **Картка лишається відкритою після create (CounterpartyEditModal):** `onSaved(cp, isNew)` — після СТВОРЕННЯ (`isNew=true`) батько (`counterparties/page`) не закриває модалку, а передає створеного назад як `counterparty` proc → модалка перемикається в edit-режим (вкладки Авто/Договори/Історія) для одразу-заповнення. `update` (`isNew=false`) закриває як раніше. Edit-only споживачі (CalendarSlotModal та ін.) ігнорують 2-й параметр.
- **BR-CP-009**: **Показ видалених + відновлення (CounterpartyEditModal, вкладки «Договори»/«Авто»):** галка «Показувати видалені» → GET з `?showDeleted=true`; видалені рядки приглушені (opacity-60) + бейдж «Видалено», дії → кнопка «Відновити» (RotateCcw) замість олівець/кошик. Restore: `deletedAt→null`; для договору `isPrimary→false` (уникнення дубля-головного). **Restore авто перевіряє ланцюг parent'ів** — не можна відновити авто у видалений гараж/контрагента (Bug #601/#602 — silent orphan). Окремі toggle-useEffect на кожну галку (both directions, skip-first-run ref скидається на CP-switch), stale-guard reqRef.
- **BR-CP-010**: **Статуси-мітки (кастомні, M:N):** per-org довідник `CounterpartyStatus` (name+color, configuration-over-hardcode — не enum), M:N через `CounterpartyStatusLink`. Assign/unassign валідують, що і контрагент, і статус належать org (tenant-isolation); assign ідемпотентний (`@@unique[counterpartyId,statusId]`, P2002→no-op); unassign неіснуючого → 404. **Soft-delete статусу лишає links** (не каскадить) — `toDto` контрагента фільтрує `status.deletedAt:null`, restore статусу відновлює призначення. Assign/unassign скидають кеш довідника (`counterpartyCount` застаріває). Керування правами: assign/unassign — OWNER/ADMIN/RECEPTIONIST; CRUD довідника — OWNER/ADMIN.
- **BR-CP-011**: **isDefault в CustomerGarage:** аналогічна поведінка при видаленні
- **BR-CP-012**: `SettlementAccount` — один на контрагента, створюється **одразу разом із контрагентом**: `CounterpartiesService.create` робить `settlementAccount.create` (баланс 0) у тому самому `$transaction`, що й самого контрагента, для будь-якого типу. Лінивого створення немає: `SettlementsService.createTransaction` для контрагента без рахунку кидає `NotFound`, а не дотворює рахунок
- **BR-CP-013**: `syncVersion` — поле для cloud sync (pull blacklist: `phone`, `edrpou`, `email` не синхронізуються на мобільний)
- **BR-CP-015**: **Гараж із живим авто не видаляється** (рішення власника 2026-10-22). `DELETE /counterparties/:id/garages/:garageId` — 400 «У гаражі є авто — спершу видаліть їх або перенесіть в інший гараж», поки в гаражі є невидалене авто; перевірка в транзакції видалення, до запису. Видалення гаража через sync push заборонено (як контрагента й авто) — інакше правило обходилось би. Гонку з одночасним створенням авто закрито блокуванням рядка гаража: `removeGarage` — `FOR UPDATE` перед лічильником, `VehiclesService.create` — `FOR SHARE` у транзакції зі вставкою (видалений гараж — 404); так само `VehiclesService.restore` (видалений гараж — 400, Bug #949) і sync push авто з `customerGarageId` — створення й перенесення (конфлікт запису, Bug #950). Раніше авто лишалось живим на видаленому гаражі. Web кнопки видалення гаража не має.
- **BR-CP-014**: **Комірник читає постачальників** (рішення власника 2026-10-18). STOREKEEPER отримує читання лише контрагентів із роллю постачальника — для вибору постачальника в позиції списку купівлі, у картці замовлення й у підключенні до API: id, назва (ім'я / назва компанії), тип, ЄДРПОУ, ролі й договори закупівлі (номер, умови оплати). Клієнтів, телефонів, e-mail, балансів і розрахунків комірник не бачить; створення, зміна й видалення контрагентів — 403, як і раніше.
- **BR-CP-016**: Частковий `PATCH /counterparties/:id` змінює лише поля, що є в тілі: поле, якого немає, лишається як було (зокрема «Платник ПДВ» — Bug #1001: `.partial()` над `.default(false)` у zod скидав `vatPayer` на кожному PATCH). Поля згоди й бажаний канал (BR-AUT-042) проходять схему контролера (`counterpartyFormSchema` / `counterpartyUpdateSchema` у `@sto/shared`), а не лише Swagger-DTO (Bug #1000); `null` у прапорцях — 400 з назвою поля.
- **BR-CP-017**: **Пошук у списках — буквальний** (TECH-DEBT §8 L521(3), 2026-10-30). Текст пошуку `?q=` (контрагенти: ім'я, прізвище, назва, телефон, ЄДРПОУ, номер авто) шукається як є: `%` і `_` — звичайні символи, а не символи підстановки (`ILIKE` у PostgreSQL), — «50%» не знаходить «500», «050_» не знаходить «0501». Те саме в усіх пошуках api (товари, наряди, замовлення, оплати й повернення постачальникам, послуги, рухи складу, роботи й бренди за назвою): значення проходить `escapeLike` через `searchContains` / `containsInsensitive` / `equalsInsensitive` (`apps/api/src/common/utils/like-pattern.ts`); сирої умови `contains` / `equals` + `insensitive` у сервісах немає (сканер у тесті).
- **BR-CP-018**: **IBAN для автозіставлення виписок — з реквізиту** (TECH-DEBT (а) §8 L441, 2026-11-01). `Counterparty.iban` — ключ зіставлення рядка виписки з контрагентом (`payerIban`, BR-BANK). Окремого поля у формі немає: при створенні й зміні реквізиту «Розрахунковий рахунок» (`bankAccount`) сервер записує в `iban` перший український IBAN із тексту (UA + 27 цифр, без пробілів, великими літерами) або `null`; PATCH без `bankAccount` `iban` не змінює (`ibanFromBankAccount`, `counterparty-iban.ts`). Два IBAN у тексті (рахунки у двох банках) → береться **перший**: зіставлення одне на контрагента, виписка з другого рахунку автоматично не зіставиться (ручний вибір). Очищення реквізиту очищає й `iban`: схема PATCH (`counterpartyUpdateSchema`) дає для порожнього рядкового поля `null`, а форма шле `null` для поля, яке мало значення й стало порожнім (`counterpartyPatchBody`); до 2026-11-01 '' і `null` ставали `undefined`, і PATCH з порожнім полем відповідав 200, нічого не очищаючи. Нормалізація збігається з виписочною (`normalizeIban` у `bank-reconciliation.service.ts`: великі літери, без пробілів), тож `iban: { in }` порівнює однакові рядки.
- **BR-CP-019**: **Контрагента з увімкненим підключенням до API постачальника не видалити** (рішення власника 2026-11-06, TECH-DEBT (б) №89). `DELETE /counterparties/:id`, коли в нього є підключення `SupplierConnection` увімкнене й не видалене, → 409 `err.counterparty.hasActiveSupplierConnections` з назвами підключень («спершу вимкніть їх у «Налаштування → Постачальники API»»); нічого не змінюється. Вимкнене чи видалене підключення видаленню не заважає. Зворотний шлях закрито теж: підключення видаленого контрагента не вмикається (`PATCH /supplier-connections/:id { enabled: true }` → 400 `err.supplierConnection.notSupplier`, Bug #1055). До 2026-11-06 видалення підключень не чіпало: каталог синхронізувався, а замовлення відправлялись постачальнику, якого вже немає в довіднику (BR-SOFR-011).
- **BR-CP-020**: **Зміна типу контрагента: розширити можна, забрати роль із документами — ні** (рішення власника 2026-10-30, TECH-DEBT (б) №1). `PATCH /counterparties/:id` з новим `type`: додати роль (`CLIENT` → `BOTH`, `SUPPLIER` → `BOTH`) можна завжди. Зміна, що забирає роль (`BOTH` → `CLIENT` / `SUPPLIER`, `CLIENT` ↔ `SUPPLIER`), перевіряє невидалені документи цієї ролі: клієнт — наряди, рахунки, оплати клієнта (`Payment`); постачальник — замовлення постачальнику, повернення постачальнику, оплати постачальнику. Є хоч один → 400 `err.counterparty.clientRoleHasDocuments` / `supplierRoleHasDocuments` з кількістю документів кожного виду, нічого не змінено. Оплати клієнта рахуються всі, зокрема сторновані (оплата — фінансовий документ; рішення власника 2026-12-05). Без документів — зміна проходить, як і раніше (з правилом назви постачальника, Bug #739). Розширення до `BOTH` не вимагає нових полів чи договорів. **Договори знятої ролі лишаються** (рішення власника 2026-12-05, Bug #1073): зміна типу їх не видаляє і ними не блокується — договір зберігається для історії, навіть якщо після зміни постачальник має лише договір продажу чи клієнт — лише купівлі. До 2026-12-05 тип мінявся вільно: клієнт із нарядами ставав постачальником, і клон його наряду давав 400 (BR-CP-001).

→ [docs/BUSINESS-RULES.md](../BUSINESS-RULES.md)
→ [docs/PATTERNS.md](../PATTERNS.md) (EntityPickerField для вибору в формах)

---

## Аспекти і тести, що їх стережуть

Правите один аспект — ганяєте один файл:

```bash
cd apps/api && npx vitest run src/modules/counterparties/<файл>.spec.ts
```

**Модуль:** `apps/api/src/modules/counterparties/`

**Маршрути UI:** `/counterparties`, `/vehicles`

| Аспект                                                                                                                                                                       | Тест                                                 | Кейсів |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- | ------ |
| audit snapshot                                                                                                                                                               | `counterparties.audit-snapshot.spec.ts`              | 4      |
| HTTP-контракт (DTO, статуси, валідація)                                                                                                                                      | `counterparties.contract.spec.ts`                    | 21     |
| counterparty contracts                                                                                                                                                       | `counterparties.counterparty-contracts.spec.ts`      | 32     |
| crud search                                                                                                                                                                  | `counterparties.crud-search.spec.ts`                 | 17     |
| видалення з увімкненим підключенням до API постачальника → 409 (BR-CP-019)                                                                                                   | `counterparties.remove-supplier-connections.spec.ts` | 7      |
| гаражі (isDefault, гараж з авто й блокування рядка — BR-CP-015)                                                                                                              | `counterparties.garages.spec.ts`                     | 8      |
| пов'язані документи                                                                                                                                                          | `counterparties.linked-docs.spec.ts`                 | 5      |
| рахунок розрахунків (SettlementAccount)                                                                                                                                      | `counterparties.settlement-account.spec.ts`          | 3      |
| статуси-мітки (assign / unassign)                                                                                                                                            | `counterparties.status-labels.spec.ts`               | 9      |
| комірник читає постачальників (BR-CP-014)                                                                                                                                    | `counterparties.storekeeper-suppliers.spec.ts`       | 22     |
| supplier naming (+ назва обов'язкова)                                                                                                                                        | `counterparties.supplier-naming.spec.ts`             | 6      |
| зміна типу: розширити до «обидва» завжди, забрати роль із невидаленими документами → 400 з кількостями (BR-CP-020)                                                           | `counterparties.type-change.spec.ts`                 | 9      |
| IBAN з реквізиту для автозіставлення виписок (BR-CP-018)                                                                                                                     | `counterparties.iban.spec.ts`                        | 12     |
| згода на повідомлення й підписка на бот; тіло через схему контролера — поля згоди не губляться, `vatPayer` не скидається частковим PATCH (BR-AUT-041, 042; Bug #1000, #1001) | `counterparties.consent.spec.ts`                     | 6      |

Разом: **154** кейси (цифри з `vitest --reporter=json`, не з grep).

Поза модулем правила цього агрегату стережуть ще три файли:

- `apps/web/src/components/ui/__tests__/CounterpartyEditModal.test.tsx` — 21 кейс: вкладки
  «Договори» й «Авто» форми контрагента (вид договору за типом контрагента, CRUD договору,
  CRUD авто з авто-створенням гаража) група «Статуси» в рядку з «Типом», очищення реквізиту в PATCH (BR-CP-018) і ЄДРПОУ з картки, коли рядок списку його не має (Bug #1038). Запуск:
  `cd apps/web && npx vitest run src/components/ui/__tests__/CounterpartyEditModal.test.tsx`.
- `apps/api/src/modules/sync/sync.contract.spec.ts` — кейс «pull counterparties: phone / email /
  edrpou НЕ потрапляють у payload» (pull-blacklist живе в `sync/sync.service.ts`, не в цьому модулі)
  і BR-CP-015: «DELETE customer_garages через sync відхиляється», авто з гаражем пишеться під `FOR SHARE`
  гаража (Bug #950, 2 кейси).

- `apps/api/src/common/utils/like-pattern.sites.spec.ts` — BR-CP-017: емулятор `ILIKE` виконує `where`,
  побудований `findAll` («50%», «050_»), і сканер сирих `contains` / `equals` + `insensitive` в api.

**Чого тут НЕМА.** Правил без жодного тесту не лишилось; розходжень дос'є з кодом теж.

Часткове покриття правил, що мають мітку `guards:` (щоб мітка не читалась як «покрито все»):

- правило 002 — міткою стережеться пошук списку (`findAll ?q=`, `contains` по трьох полях). Частина «similarity окремо для кожного» — це глобальний пошук `search/search.service.ts` (`sim_person` / `sim_company`), у `search.service.spec.ts` на неї кейсу немає.
- правило 005 — стережуться обидві половини: фільтр і дефолт у формі (web) та
  `validateContractType` (api). Форма РЕДАГУВАННЯ договору, вид якого вже не дозволений типу
  контрагента (тип контрагента змінили після створення договору), тестом не покрита — і в
  правилі цей випадок не описаний.
- правило 006 — tenant-guard (`cpIdAtStart` vs `currentCpIdRef`) перевірений лише для
  збереження договору; у `deleteContract` / `restoreContract` той самий guard — без тесту.
- правило 007 — tenant-guard у `saveVehicle` / `deleteVehicle` без тесту (перевірено лише
  CRUD-шлях: POST із гаражем, PATCH без `customerGarageId`, DELETE через `useConfirm`).
- правило 009 — міткою стережеться бекова частина для договорів (`?showDeleted=true`, restore → `isPrimary:false`). UI (галка, приглушення рядків, кнопка «Відновити») — без компонентного тесту; restore авто з перевіркою ланцюга parent'ів — у модулі `vehicles`.
- правило 010 — міткою стережеться сервіс. Ролі (`@Roles` на assign/unassign) не перевіряються: у contract-спеку `RolesGuard` замокано. «Soft-delete статусу лишає links» — поведінка модуля `counterparty-statuses`.
- правило 012 — міткою стережеться створення рахунку в `create()`. Друга половина («транзакція
  без рахунку → NotFound») перевіряється в `settlements/settlements.service.spec.ts`, кейс
  `кидає NotFoundException якщо немає SettlementAccount`; це модуль агрегату розрахунків, мітки
  цього правила там немає.
- правило 020 — перевірка документів іде до `update` без блокування рядка контрагента: наряд чи
  замовлення, створені для нього в ту саму мить (перевірка ролі в документі теж читає тип без блокування), можуть
  проскочити, і контрагент лишиться без ролі за новим документом. Свідомо не закрито (review
  2026-12-05): закриття — блокування рядка контрагента в обох шляхах; тесту гонки немає.
- правило 013 — стережеться лише pull-blacklist. Парний push-whitelist (ті самі три поля не
  приймаються з мобільного) у правилі не згаданий і окремого кейсу не має.
