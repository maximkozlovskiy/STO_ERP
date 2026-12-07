# Payment — Dossier

> Платіж клієнта: реєстрація, привʼязка до Invoice/WorkOrder, проведення у settlement-ledger,
> фіскалізація (ПРРО), онлайн-оплата (QR-еквайринг) і касова зміна (cash-shift).

---

## Prisma модель

```prisma
// Append-only — ніколи не редагується (окрім delivery-метаданих fiscalStatus/fiscalError/… і
// одноразової позначки сторно reversedAt/reversalCashOperationId, BR-CASH-024)
model Payment {
  id              String   @id @default(dbgenerated("gen_random_uuid()")) @db.Uuid
  orgId           String   @db.Uuid
  counterpartyId  String   @db.Uuid
  workOrderId     String?  @db.Uuid
  invoiceId       String?  @db.Uuid
  amount          Decimal  @db.Decimal(12, 2)          // у валюті оплати (currencyId — з рахунку-призначення)
  currencyId      String?  @db.Uuid                    // мультивалюта Фаза 2 (валюта рахунку bank/cash)
  amountBase      Decimal? @db.Decimal(12, 2)          // у БАЗОВІЙ валюті org по курсу на дату (backfill=UAH)
  rateUsed        Decimal? @db.Decimal(18, 6)          // застосований курс (base за 1×coeff)
  method          String                              // код PaymentMethodConfig (cash, monobank_qr, …)
  notes           String?
  fiscalReceiptId String?                             // id чека у ПРРО (заповнюється при DONE)
  fiscalStatus    FiscalReceiptStatus?                // null | QUEUED | DONE | FAILED | SKIPPED
  fiscalError     String?
  sourceType      PaymentSourceType?                  // BANK_ACCOUNT | CASH_REGISTER
  bankAccountId   String?  @db.Uuid
  cashRegisterId  String?  @db.Uuid
  onlinePaymentIntentId String? @unique @db.Uuid      // лінк на OnlinePaymentIntent (idempotency)
  reversedAt      DateTime?                           // оплату сторновано з каси (BR-CASH-024); пишеться ОДИН раз (CAS)
  reversalCashOperationId String? @db.Uuid            // рядок каси-сторно
  syncVersion     BigInt   @default(0)
  createdAt       DateTime @default(now())
  // немає deletedAt, updatedAt — append-only грошова операція
}
```

**Відносини:** → `Counterparty`, → `WorkOrder?`, → `Invoice?`, → `BankAccount?`, → `CashRegister?`, → `Currency?`.

> **Мультивалюта (Фаза 2, 2026-09-14):** `PaymentsService.create` бере валюту з рахунку-призначення
> (bank/cash `currencyId`), конвертує суму у base (`ExchangeRatesService.resolveBaseConversion`, курс
> на дату; немає курсу → 400) і пише `currencyId`/`amountBase`/`rateUsed`. У `settlements.createTransaction`
> передається `currencyId` → борг лягає у base. **Loyalty** нараховує від `amountBase` (не `amount`).
> **Інваріант «фіскальна каса = UAH»:** оплата у фіскальну касу/метод у не-базовій валюті → 400 (ПРРО
> фіскалізує лише у base). Оплата без рахунку-призначення → base (rate=1). Курсові різниці — поза Фазою 2.

**Індекси:** `(orgId, workOrderId)`, `(orgId, counterpartyId, createdAt)`, `(orgId, createdAt)`,
`(orgId, invoiceId)` (covering для `getLinkedCounts`), `(orgId, fiscalStatus, createdAt)`
(фільтр за fiscalStatus — пошук FAILED-чеків), `(orgId, syncVersion)`.

### Супутні моделі

```prisma
model PaymentMethodConfig {   // довідник способів оплати (per-org)
  code, name, isActive, isSystem, sortOrder
  requiresFiscal Boolean      // TRUE → платіж цим методом фіскалізується
  defaultSourceType PaymentSourceType?    // мапінг method → куди лягають гроші (підказка)
  defaultBankAccountId / defaultCashRegisterId  // @@unique([orgId, code])
}

model OnlinePaymentIntent {   // намір QR-оплати (soft-delete є)
  gateway (default 'monobank'), gatewayInvoiceId, pageUrl, amount, counterpartyId,
  invoiceId?, workOrderId?, status OnlinePaymentStatus @default(PENDING),
  paymentId? (лінк створеного Payment), error?, expiresAt?
}

model BranchProviderConfig {  // конфіг провайдера per-branch per-kind (ПРРО/еквайринг/доставка)
  kind ProviderKind, provider, enabled, apiUrl?,
  credentials?  // JSON-рядок секретів, шифрується at-rest (ENCRYPTED_FIELDS)
  shiftMode ShiftMode @default(MANUAL)  // лише FISCAL
  @@unique([branchId, kind, provider])  // рівно 1 enabled per kind (ексклюзивна активація)
}

model CashShift {             // касова зміна ПРРО
  branchId, cashRegisterId, provider (default 'checkbox'), checkboxShiftId?,
  status CashShiftStatus @default(OPEN), openedById?, openedAt, closedAt?, zReportId?,
  checkboxAccessToken? (шифрується), tokenExpiresAt?
  // partial-unique cash_shifts_one_open_per_register_uq WHERE status='OPEN' AND deletedAt IS NULL
}
```

> Модель `Invoice` (`paidAmount`, часткова оплата) — див. [invoice.md](invoice.md).
> Settlement-ledger (`SettlementTransaction`, `BALANCE_SIGN`) — див. [settlements.md](settlements.md).

---

## Enums

- **`FiscalReceiptStatus`:** `QUEUED` (у черзі) · `DONE` (чек пробито) · `FAILED` (вичерпано ретраї) · `SKIPPED` (ПРРО вимкнено на філії). `null` = метод без `requiresFiscal`.
- **`OnlinePaymentStatus`:** `PENDING` · `PAID` · `FAILED` · `EXPIRED`.
- **`ProviderKind`:** `FISCAL` (ПРРО) · `PAYMENT` (еквайринг) · `DELIVERY` (Нова Пошта).
- **`ShiftMode`:** `MANUAL` (касир вручну) · `AUTO_OPEN` (авто-відкриття перед першим чеком).
- **`PaymentSourceType`:** `BANK_ACCOUNT` · `CASH_REGISTER`.

---

## FSM — fiscalStatus (ПРРО)

Не бізнес-FSM платежу (Payment append-only), а delivery-статус фіскального чека. Оновлюється
processor-ом черги `checkbox`.

```
create (requiresFiscal) → QUEUED ──(sellReceipt ok)──→ DONE   (fiscalReceiptId заповнено)
                             │  ├─(ПРРО не налаштовано)→ SKIPPED
                             │  └─(MANUAL без відкритої зміни)→ лишається QUEUED (throw → retry)
                             └─(вичерпано всі attempts / enqueue-fail)→ FAILED
FAILED ──(POST /:id/retry-fiscal, лише коли fiscalReceiptId=null)──→ QUEUED
create (метод без requiresFiscal) → null
```

| Перехід        | Тригер / умова                                                                                        |
| -------------- | ----------------------------------------------------------------------------------------------------- |
| → `QUEUED`     | `create` з `requiresFiscal` метода; або `retryFiscal` після FAILED                                    |
| → `DONE`       | `CheckboxProcessor` пробив чек → пише `fiscalReceiptId`                                               |
| → `SKIPPED`    | ПРРО не налаштовано на філії (конфіг-стан, не помилка)                                                |
| stays `QUEUED` | MANUAL-режим без відкритої зміни — чек чекає (throw → retry дренить)                                  |
| → `FAILED`     | вичерпано **всі** attempts (`attemptsMade >= opts.attempts`); або Redis-enqueue провалився при create |

Черга `checkbox`: `attempts: 288`, exponential backoff `300_000` мс (5 хв ≈ 24 год ретраїв —
офлайн-незалежність ПРРО). Один `CheckboxProcessor` (concurrency 3) обслуговує **обидва** ПРРО-
провайдери (Checkbox і Вчасно) — резолвить активний FISCAL-провайдер через registry попри назву черги.

---

## API Endpoints

Усі під guard `JwtAuthGuard + RolesGuard`. Префікс `/api`.

### `/api/payments` (`PaymentsController`)

| Метод | URL                              | Дія                                                                                                                                                               | Ролі                                   |
| ----- | -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| GET   | `/api/payments`                  | Список-реєстр (page, limit, counterpartyId, dateFrom, dateTo, method, fiscalStatus, q, id, source, cashRegisterId, bankAccountId, reversed, fromBank; BR-PAY-036) | OWNER, ADMIN, ACCOUNTANT, RECEPTIONIST |
| POST  | `/api/payments`                  | Реєстрація платежу (`CreatePaymentDto`, `Idempotency-Key` обов'язковий — 400)                                                                                     | OWNER, ADMIN, ACCOUNTANT, RECEPTIONIST |
| POST  | `/api/payments/:id/retry-fiscal` | Повторна фіскалізація (лише `FAILED` + `fiscalReceiptId=null`); throttle 10/60с                                                                                   | OWNER, ADMIN, ACCOUNTANT               |
| POST  | `/api/payments/:id/reverse`      | Сторно безготівкової оплати `{ reason }` (BR-PAY-024, `Idempotency-Key` обов'язковий)                                                                             | OWNER, ADMIN, ACCOUNTANT               |

`CreatePaymentDto`: `counterpartyId`, `amount` (Min 0.01), `method` (required); `workOrderId?`,
`invoiceId?`, `notes?`, `sourceType?`, `bankAccountId?`, `cashRegisterId?`.

### `/api/online-payments` (`OnlinePaymentController`)

| Метод | URL                        | Дія                                                           | Ролі                                   |
| ----- | -------------------------- | ------------------------------------------------------------- | -------------------------------------- |
| POST  | `/api/online-payments`     | Створити QR-намір (`{ invoiceId, amount? }`); throttle 20/60с | OWNER, ADMIN, ACCOUNTANT, RECEPTIONIST |
| GET   | `/api/online-payments/:id` | Статус наміру (frontend-polling нашого статусу)               | OWNER, ADMIN, ACCOUNTANT, RECEPTIONIST |

### `/api/cash-shifts` (`CashShiftController`)

| Метод | URL                          | Дія                                                                                                                                                      | Ролі                                   |
| ----- | ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| GET   | `/api/cash-shifts/current`   | OPEN-зміна каси (`?branchId&cashRegisterId`, BR-CASH-027) чи філії (без каси) або null                                                                   | OWNER, ADMIN, ACCOUNTANT, RECEPTIONIST |
| POST  | `/api/cash-shifts/open`      | Відкрити зміну (`?branchId&cashRegisterId`; без каси — найстаріша фіскальна каса філії, далі будь-яка; чужа каса — 404; PIN→token→ПРРО); throttle 10/60с | OWNER, ADMIN, ACCOUNTANT, RECEPTIONIST |
| POST  | `/api/cash-shifts/:id/close` | Закрити зміну (Z-звіт); throttle 10/60с                                                                                                                  | OWNER, ADMIN, ACCOUNTANT, RECEPTIONIST |

### `/api/payment-gateways` (`PaymentGatewaysController`, `kind=PAYMENT`) · `/api/fiscal-providers` (`FiscalProvidersController`, `kind=FISCAL`)

Дзеркальні набори (ролі **OWNER, ADMIN**):

| Метод | URL (…= `payment-gateways` / `fiscal-providers`) | Дія                                                                |
| ----- | ------------------------------------------------ | ------------------------------------------------------------------ |
| POST  | `/api/…/:code/verify`                            | Перевірка креденшелів (без реального чека/інвойсу); throttle 5/60с |
| GET   | `/api/…/branch/:branchId`                        | Конфіги філії (без сирих секретів, лише `hasCredentials`)          |
| PATCH | `/api/…/branch/:branchId`                        | Створити/оновити конфіг (creds write-only); `enabled` у тілі → 400 |
| POST  | `/api/…/branch/:branchId/activate`               | Ексклюзивна активація (решта того ж kind → `enabled:false`)        |

---

## UI (Web)

| Компонент / сторінка           | Файл                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Оплати клієнтів (реєстр)       | `/payments` — усі оплати клієнтів з джерелом, фільтрами, бічною панеллю й сторном (BR-PAY-036); `/payments/<id>` → `/payments?open=<id>`                                                                                                                                                                                                                                                                                          |
| Чек і «Повторити» (FAILED)     | історія каси `cash/CashOperationsTab.tsx`; рядок оплати в «Пов'язаних документах» рахунку (`LinkedDocumentsPanel`, `fiscalStatus` з `GET /invoices/:id/linked-documents`)                                                                                                                                                                                                                                                         |
| Оплата клієнта готівкою        | форма каси `cash/CashOperationModal.tsx` (привід `SALE_PAYMENT` → `POST /payments`)                                                                                                                                                                                                                                                                                                                                               |
| Оплата з рахунку               | «Оплатити» у боковій панелі `invoices/page.tsx` → `POST /payments`; поле «Каса» для готівки (BR-PAY-019)                                                                                                                                                                                                                                                                                                                          |
| Оплата з наряду                | «Оплатити» у картці (`CreateWorkOrderModal.tsx`) і на сторінці наряду (`work-orders/[id]/PageClient.tsx`) → `POST /payments { workOrderId }` (BR-PAY-020)                                                                                                                                                                                                                                                                         |
| Вікно «Оплатити» (спільне)     | `components/ui/ClientPaymentModal.tsx`: спосіб, каса для готівки, каси за валютою, сума = залишок (від 0,01 до залишку; текстове поле з UA-комою й пробілами, нерозбірне — помилка у вікні без запиту), ключ ідемпотентності на відкриття, Escape з уведеним питає, QR лише для рахунку (для наряду — жодного `*_qr`, Bug #870)                                                                                                   |
| Сторно безготівкової оплати    | `components/ui/PaymentReversalModal.tsx` (два кроки, причина, ключ ідемпотентності на відкриття) і `useReversePayment` (`hooks/api/useBankStatements.ts`); дія «Сторнувати» в «Оплатах» «Пов'язаних документів» наряду й рахунку (`lib/linked-configs.tsx`, `dialogAction` у `LinkedDocumentsPanel`; касова — підказка «Сторнується в касі»), «Сторнувати оплату» на рядку `bank-statements/BankTransactionsTab.tsx` (BR-PAY-024) |
| Звірка з випискою (реєстр)     | `/payments`: фільтр «Звірка з випискою» (`reconciled`), у панелі — рядок походження («… · повернуто в нерознесені» / «рознесено заново», BR-PAY-037) і «Підтверджено випискою»; підтверджена рядком оплата — «Сторнувати» вимкнене з датою рядка (`paymentReversalAction` → `settled`, і в «Пов'язаних документах», BR-BANK-050)                                                                                                  |
| Каса (cash-shift open/close)   | `app/(app)/cash/page.tsx`, `hooks/api/useCashShift.ts`                                                                                                                                                                                                                                                                                                                                                                            |
| QR-оплата (online-payment)     | `components/ui/QrPaymentModal.tsx`, `hooks/api/useOnlinePayment.ts`                                                                                                                                                                                                                                                                                                                                                               |
| ПРРО-провайдери (налаштування) | `app/(app)/settings/FiscalTab.tsx`, `ProviderRegistryPanel.tsx`                                                                                                                                                                                                                                                                                                                                                                   |
| Довідник способів оплати       | `/api/payment-methods` (окремий модуль `payment-methods`); НДІ → «Оплата» `ndi/PaymentsTab.tsx` — «Куди надходять кошти»                                                                                                                                                                                                                                                                                                          |

---

## Бізнес-правила (BR-PAY)

### `create()` — реєстрація платежу

- **BR-PAY-001**: Валідація: `counterparty` існує (org-scoped); якщо `workOrderId` — WO існує (org-scoped, не видалений; інакше 404 до транзакції) і його статус — у `WO_PAYABLE_STATUSES` (усі, крім «Скасовано», «Оплачено», «Архів»; рішення власника 2026-10-15), інакше 400 з назвою статусу. Наряд виводиться і з рахунку (BR-PAY-021). Якщо `invoiceId` — рахунок існує (org-scoped, не видалений; інакше 404 до транзакції, а видалений між перевіркою і транзакцією — 404 і відкат), а не оплата з посиланням на рахунок, якого немає (review 2026-10-15).
- **BR-PAY-002**: **Рахунок-призначення** (`resolveDestinationAccount`): DTO явно → сувора валідація (4xx на невалідний);
  дефолт з `PaymentMethodConfig` → best-effort (stale конфіг → тихо `null`, не валимо платіж; для готівки
  це 400 — BR-PAY-019). Запит із `cashRegisterId` (або `bankAccountId`) без `sourceType` — тип береться з
  id, а не зі способу оплати: інакше каса з запиту мовчки губилась (готівка → 400, інший спосіб — повз касу). Деталі — [invoice.md](invoice.md#рахунок-призначення-платежу-paymentsourcetype) («Рахунок-призначення платежу»).
  Замовчування задають у НДІ → «Оплата» → «Куди надходять кошти» (`POST/PATCH /payment-methods`:
  `defaultSourceType` + `defaultCashRegisterId` | `defaultBankAccountId`; каса лише з `CASH_REGISTER`, рахунок
  лише з `BANK_ACCOUNT`, інакше 400; тип без id → 400; чужа чи видалена каса/рахунок → 404; `null` знімає
  призначення, id іншого типу при зміні обнуляється; ролі OWNER, ADMIN). Відповідь `GET /payment-methods` несе
  ці поля, `defaultDestinationName` — назву живої каси чи рахунку — і `defaultDestinationCurrencyCode` — її
  валюту (два запити на весь список; кеш списку назв і валют не тримає).
- **BR-PAY-003**: **Часткова оплата Invoice** (у `$transaction`): дозволені статуси `SENT`/`PARTIALLY_PAID`/`OVERDUE`;
  overpay (`amount > remaining`) → 400; CAS по `paidAmount` → `PAID`/`PARTIALLY_PAID`; `count=0`
  (гонка) → rollback. Повна механіка — [invoice.md](invoice.md#часткова-оплата-модель-грошей-фаза-1) («Часткова оплата»).
- **BR-PAY-004**: **Settlement:** у тій самій `$transaction` → `SettlementsService.createTransaction(PAYMENT)`
  (борг клієнта ↓). Ніколи не змінює баланс напряму. Знак/семантика — [settlements.md](settlements.md).
- **BR-PAY-005**: Якщо є наряд: `workOrder.paidAmount += amount` у транзакції платежу (рядок наряду блокується ПЕРШИМ — раніше за рахунок і рахунок розрахунків; сторно оплати — касове й безготівкове — так само першим блокує наряд, а оплата без наряду — рахунок, до рядка оплати й проводки сторно: інакше одночасні оплата й сторно одного наряду ловили deadlock, TECH-DEBT §12 п. 9, 2026-11-05); у тій самій транзакції при повній оплаті (BR-PAY-017) наряд у «Виставлено» стає «Оплачено», у «Виконано» — «Виставлено» → «Оплачено» без створення рахунку (BR-WO-016); події переходів — після коміту.

### Сторно оплати (BR-CASH-024, BR-PAY-024)

Сторно запускають два входи — обидва викликають той самий внутрішній
`PaymentsService.reverse(orgId, paymentId, ctx, tx)`: каса для оплат із касовим рядком (нижче) і
`POST /payments/:id/reverse` для безготівкових і старих оплат без призначення (BR-PAY-024). Каса
(`POST /cash-registers/:id/operations/:operationId/reverse` → `CashDeskService.reverse`) у тій самій
транзакції викликає внутрішній `PaymentsService.reverse(orgId, paymentId, ctx, tx)` (`ctx` — id рядка сторно,
причина, користувач). Що він робить, у порядку записів: CAS `reversedAt: null → now()` (друге сторно →
400; відхилений ПРРО чек `FAILED` одразу `SKIPPED`) → проводка `PAYMENT_CANCEL` / `PREPAYMENT_CANCEL` (за типом
проводки оригіналу, курс оригіналу, документ — рядок сторно каси) → «сплачено» рахунку і наряду мінус
сума (не нижче нуля) — спершу наряд, потім рахунок (той самий порядок блокувань, що в оплаті), статус
наряду PAID → INVOICED (`reopenPaidWorkOrderInTx`); рахунок наряду перераховується з наряду (дзеркало,
BR-INV-018), рахунок без наряду — за `invoiceStatusForPaid` (BR-INV-025) → курсова різниця повної оплати
відкочується, якщо документ перестав бути сплаченим повністю (BR-PAY-028) → списання нарахованих бонусів
(`LoyaltyService.reverseEarn`, `EARN_REVERSAL`).
Відмови (400): чек уже пробито (`DONE` / є `fiscalReceiptId`), чек ще в черзі ПРРО (`QUEUED`, BR-PAY-029),
наряд в архіві, рахунок скасовано (лише для оплати рахунку без наряду: рахунок наряду — дзеркало, його скасування сторно
оплати наряду не блокує).

Сторнована оплата **виключена** (`reversedAt: null` у відборі): із сум «сплачено», нічної звірки
(`reconciliation.processor`), курсових різниць, нарахування бонусів (джоб `earn` пропускає її) і
фіскальної черги (`checkbox.processor` пропускає). У відповідях `GET /payments` і пов'язаних документів
вона віддається з `reversedAt` / `reversalCashOperationId`; у конструкторі звітів — поле «Сторновано».

Тести касового сторно оплати — у реєстрі `cash.md` (`payments.reverse.spec.ts`, `payments.reverse-fx.spec.ts`,
`payments.reversal-excluded.spec.ts`); безготівкового (BR-PAY-024) — у реєстрі нижче
(`payments.reverse-noncash.spec.ts`, `payments.reverse-route.contract.spec.ts`).

- **BR-PAY-025**: **Параметри списку `GET /payments` — через DTO** (`PaymentsListQueryDto`, 2026-10-24).
  Кожен параметр — рядок: повторений параметр (масив) → 400; `counterpartyId` — UUID; `method` —
  код способу оплати до 64 символів (довільний рядок організації, тому без переліку), `fiscalStatus`
  до 32, `q` до 200; невідомий параметр → 400 (`forbidNonWhitelisted`, як у решті DTO). Раніше
  параметри йшли без DTO, і `?method=a&method=b` ставав масивом у `where.method` — 500 від Prisma.
  Символ NUL у будь-якому query- чи path-параметрі будь-якого маршруту — 400
  `err.query.nulCharacter` від глобальної труби `RejectNulCharacterPipe` (`globalPipes()` у
  `main.ts`), а не 500 від Postgres.

- **BR-PAY-026**: **Секрети провайдерів шифруються на всіх шляхах запису Prisma** (2026-10-24).
  Розширення `withFieldEncryption` (`prisma.service.ts`) шифрує поля `ENCRYPTED_FIELDS` у `create`,
  `createMany`, `createManyAndReturn`, `update`, `updateMany`, `updateManyAndReturn`, `upsert` — і
  рядком, і обгорткою `{ set: … }`, — а також у вкладених записах через зв'язки будь-якої моделі
  (`create`, `createMany`, `connectOrCreate`, `update`, `updateMany`, `upsert`; зв'язки — з DMMF),
  напр. `garageBranch.update({ data: { branchSettings: { update: { smsApiKey } } } })`. До
  2026-10-24 (проба 2026-10-08) повз шифрування йшли `{ set }`, `*AndReturn` і вкладений запис.
  Поза розширенням лишається сирий SQL (`$executeRaw`) — секрети ним не пишуться.

- **BR-SEC-SSRF** (спільне правило безпеки, 2026-10-24): **адреса зовнішнього API перевіряється
  ПІСЛЯ резолву DNS — і при збереженні, і перед кожним запитом.** `validatePublicUrlResolved`
  (`common/utils/url-guard.ts`) резолвить ім'я й ганяє КОЖНУ адресу через блок-лист (loopback,
  RFC1918, link-local/cloud-metadata 169.254.169.254, ULA, CGNAT), тож публічне ім'я, що веде на
  приватну адресу (`127.0.0.1.nip.io`, власний DNS-запис, DNS-rebinding), не минає перевірку, яка
  бачила б лише текст. `HostLookup` інжектиться спільним DI-токеном `HOST_LOOKUP` (глобальний
  `CommonModule`, дефолт `lookupAllAddresses`; тест-модуль підставляє фейк, тому unit/contract
  тести не ходять у мережу). Шлях застосування:
  - **Клієнти провайдерів** (у запитовому шляху, помилка = той самий виняток, що й раніше):
    `checkbox.client`, `monobank.client` (еквайринг), `fiscal/vchasno.provider`,
    `gateways/liqpay.gateway`; банки — `bank-statements` (`mono-statement.client`,
    `privat24.client`, дос'є [bank-statements.md](bank-statements.md)); доставка — Нова Пошта
    (`purchase-orders/delivery/nova-poshta.client`, дос'є [purchase-order.md](purchase-order.md)).
    Хардкод-URL (`turbosms`, `esputnik`, `nbu-fetch`) не користувацький ввід — не перевіряються.
  - **Запис адреси** (раніше без перевірки): `ProviderConfigService.upsertConfig` (`apiUrl`) і
    `SettingsService.updateBranchSettings` (будь-яке поле `*ApiUrl` з dto — `checkboxApiUrl`,
    `monobankApiUrl`, …) → `BadRequestException` (400) ще до upsert.
  - **Вебхуки**: `WebhooksService.create`/`update` → 400; `OutboundWebhookProcessor` (доставка)
    → лог FAILED + `return` БЕЗ re-throw (config-level блок не ретраїти).

- **BR-SEC-NUL** (спільне правило безпеки вводу, 2026-10-25): символ NUL (`\u0000`) у query-,
  path-параметрі **АБО тілі запиту** → 400 `err.query.nulCharacter`. Глобальна труба
  `RejectNulCharacterPipe` (`common/pipes/reject-nul-character.pipe.ts`, перша у `globalPipes()`)
  рекурсивно (глибина 5) обходить значення й відсікає NUL до того, як рядок дійде до Prisma:
  Postgres не приймає NUL у текстовому полі («invalid byte sequence for encoding UTF8: 0x00») і
  давав безіменну 500 — і в пошуку `?q=a%00b` (TECH-DEBT §8), і в полі тіла `{name:"a\u0000b"}`.
  До 2026-10-25 труба перевіряла лише query/param; тепер і `body`. Multipart-файли йдуть повз
  трубу (сирий потік), custom-аргументи (`@OrgContext`) — теж.

### Side-effects після `create` (усі поза транзакцією, best-effort)

Перехід наряду в «Оплачено» серед них більше немає: він у транзакції оплати (BR-PAY-005); після
коміту — лише події TRANSITIONED для зроблених кроків (`WorkOrdersService.emitStatusSteps`).

| Ефект        | Умова / деталь                                                                                                           |
| ------------ | ------------------------------------------------------------------------------------------------------------------------ |
| Фіскалізація | якщо `method.requiresFiscal` → job `fiscal-receipt` у черзі `checkbox`; enqueue-fail → `fiscalStatus=FAILED`             |
| Лояльність   | `LoyaltyService.queueEarn(orgId, counterpartyId, amount, payment.id)` → нарахування балів; див. [loyalty.md](loyalty.md) |
| Сповіщення   | `PAYMENT_RECEIVED` (якщо є phone/email)                                                                                  |
| Audit        | `audit.record('Payment', …, 'CREATE')`                                                                                   |

### Онлайн-оплата (QR-еквайринг)

- **BR-PAY-006**: `createIntent()`: резолвить активний `PAYMENT`-провайдер (`resolveActive(orgId, branchId, 'PAYMENT')`);
  немає → 400. Створює `OnlinePaymentIntent` (`PENDING`, `expiresAt = now+15хв`) **першим** — його `id`
  = стабільний `reference`. Викликає `gateway.createInvoice()` → `gatewayInvoiceId`, `pageUrl` (QR).
- **BR-PAY-007**: Enqueue у чергу `payment-polling` (перша задача — `jobId=payment-poll-<intentId>`). `PaymentPollingProcessor`
  (concurrency 3, self-re-enqueue) опитує gateway: `paid` → **CAS** `PENDING→PAID` → `finalizePayment`.
  **Кожен наступний крок — під новим `jobId`** (`payment-poll-<intentId>-p<крок>`, повтор finalize —
  `-f<спроба>`): BullMQ мовчки відкидає `add` з id задачі, яка ще існує, а активна задача існує до
  кінця `process` — зі спільним id ланцюг обривався після першого опитування (Bug #804).
  Збій самого опитування (шлюз недоступний, 5xx, таймаут) намір не кидає: ставиться наступне
  опитування з лічильником +1. **Намір закриває лише відповідь шлюзу або стеля опитувань, а не
  годинник:** після `expiresAt` шлюз питають ще раз — `paid` → Payment створюється, `pending` →
  `EXPIRED` «Час на оплату вичерпано»; шлюз недоступний → намір лишається `PENDING`, опитування
  раз на 60 с (клієнт міг заплатити, поки наш інтернет лежав). Стеля `MAX_POLL_ATTEMPTS=1440`
  (≈ доба після `expiresAt`) закриває намір як `EXPIRED`; якщо останнє опитування впало — з
  причиною «Статус оплати у шлюзі не підтверджено… перевірте оплату вручну». Finalize —
  `MAX_FINALIZE_ATTEMPTS=360`.
- **BR-PAY-008**: **`finalizePayment` idempotency:** спершу шукає Payment по `onlinePaymentIntentId`; якщо є — лише
  релінкує. Інакше `payments.create({ method: '<gateway>_qr', onlinePaymentIntentId })`. `P2002` на
  `@unique onlinePaymentIntentId` → знаходить наявний і лінкує (без подвійного списання, Bug #688).
- **BR-PAY-009**: Frontend polls **наш** `/online-payments/:id`, не gateway напряму.

### Касова зміна (cash-shift)

- **BR-PAY-010**: `open()`: резолвить активний FISCAL-провайдер; бере вказану касу (немає у філії → 404) або найстарішу фіскальну касу філії (BR-CASH-027); **one-open-per-register**
  guard (pre-check + partial-unique `cash_shifts_one_open_per_register_uq` як race-backstop → повертає
  переможця). `provider.signIn` (PIN→token) + `provider.openShift` → `checkboxShiftId`. Токен шифрується.
- **BR-PAY-011**: `close()`: **CAS-claim** `OPEN→CLOSED` **до** зовнішнього виклику (Bug #711 — проти подвійного Z-звіту);
  `count=0` → «Зміна вже закрита». Потім `provider.closeShift` → `zReportId`; при провалі — revert CLOSED→OPEN.
- **BR-PAY-012**: `getCurrent`: рахує `pendingReceipts` = платежі з `fiscalStatus=QUEUED` у межах філії (через `workOrder.branchId`);
  із `cashRegisterId` — зміна й лічильник саме цієї каси (BR-CASH-027 у `cash.md`).

### Провайдери (`BranchProviderConfig`)

- **BR-PAY-013**: **Ексклюзивна активація** (`activate`): у `$transaction` — усі інші того ж `kind` → `enabled:false`,
  target → `enabled:true`. Рівно 1 enabled per kind per branch. Target мусить мати збережені креденшели.
  Це ЄДИНИЙ шлях змінити `enabled`: PATCH-upsert поля не приймає (400), а повторне збереження
  конфіга `enabled` не чіпає — активний лишається активним (рішення власника 2026-10-23).
  Окремого вимкнення провайдера немає — лише перемкнути на іншого через `activate`.
- **BR-PAY-014**: **Legacy fallback**: якщо немає enabled-конфігу — читає `BranchSettings` (checkbox: `checkboxLicenseKey/
PinCode/CashRegisterId`; monobank: `monobankToken/ApiUrl`). Лише FISCAL(checkbox) і PAYMENT(monobank).
- **BR-PAY-015**: `credentials` — JSON-рядок, шифрується at-rest (`prisma.service ENCRYPTED_FIELDS`); write-only у API
  (GET-и повертають лише `hasCredentials`). `BranchProviderConfig` виключено з PULL_TABLES (містить секрети).
  Так само write-only legacy-секрети `BranchSettings` (BR-PAY-014: `monobankToken`, `checkboxLicenseKey`,
  `checkboxPinCode`, а також `smsApiKey`): `GET` і `PATCH /settings/branch/:branchId` — і з бази, і з кешу
  Redis — не віддають їх ні ключем, ні значенням, лише `hasMonobankToken` (`SettingsService.mapBranchSettings`).
- **BR-PAY-016**: Рахунок закриває лише його платник: платіж із `invoiceId` приймається, тільки якщо
  контрагент платежу — контрагент цього рахунку, інакше 400 «Рахунок виписано на іншого
  контрагента…», рахунок і баланс не чіпаються. Перевірка стоїть у `PaymentsService.create`, тож діє
  для ручного платежу, рознесення банківської виписки й онлайн-оплати. Те саме для прямої оплати
  наряду (`workOrderId` без `invoiceId`): контрагент платежу мусить бути замовником наряду, інакше
  400 «Наряд оформлено на іншого контрагента…» ДО транзакції. Якщо вказано і рахунок, і наряд —
  платника визначає рахунок (його можна виписати на іншого платника, напр. страхову).
- **BR-PAY-017**: Наряд переходить у `PAID` лише коли оплачено всю суму до сплати
  (`paidAmount ≥ totalAmount`). Часткова оплата з `workOrderId` збільшує `paidAmount` і лишає наряд
  `INVOICED` — решту можна доплатити наступним платежем через наряд. Пряма оплата наряду (без
  `invoiceId`) не може перевищити залишок `totalAmount − paidAmount` → 400. `paidAmount` наряду
  пишеться в транзакції платежу умовно (CAS за прочитаним значенням): паралельний платіж → 400
  «повторіть», а не втрачене оновлення. Залишок обмежує будь-яку оплату наряду, зокрема аванс і оплату
  через рахунок наряду; наряд із сумою 0 оплати не приймає (400)
- **BR-PAY-018**: Відбір списку оплат за датою (`dateFrom` / `dateTo`) — це КИЇВСЬКА доба за
  міткою часу `createdAt` (мить, не дата без часу): межі включні, `dateFrom` = 00:00:00.000 за
  Києвом, `dateTo` = 23:59:59.999 за Києвом, з урахуванням переведення годинника. Оплата,
  створена 10.10 о 00:30 за Києвом (09.10 21:30 UTC), входить у відбір «10.10» і не входить у
  «09.10». Так само рахують добу каса й рухи складу. Списки документів із датою БЕЗ часу
  (`documentDate` наряду, рахунку, замовлення, повернення й оплати постачальнику) порівнюють
  календарні дати без зсуву на пояс
- **BR-PAY-019**: Оплата способом-«готівкою» мусить мати касу — з запиту
  (`sourceType: 'CASH_REGISTER'` + `cashRegisterId`) або касу за замовчуванням способу оплати. Перевірка
  стоїть у `PaymentsService.create` ПІСЛЯ розв'язання рахунку-призначення (BR-PAY-002): якщо після нього
  призначення не каса — каси не вказано, касу за замовчуванням видалено (застаріле замовчування мовчки
  знімається) або призначення — банківський рахунок — 400 «Для оплати готівкою вкажіть касу», до транзакції,
  без оплати й без руху балансу. Явна каса з запиту перемагає замовчування. Інші способи — BR-PAY-023
  (безготівкова оплата мусить мати банківський рахунок чи касу способу). Викликачі: каса (`CashDeskService`) передає касу явно; рознесення
  банківської виписки — спосіб `bank`; онлайн-оплата — `<шлюз>_qr`. Вікно «Оплатити» рахунку має поле «Каса»
  (див. [cash.md](cash.md#ui-web)). Так само способу «Готівка» не можна задати банківський рахунок за
  замовчуванням: `POST`/`PATCH /payment-methods` з `BANK_ACCOUNT` для `code = 'cash'` → 400 «Для готівки кошти
  надходять лише в касу», нічого не пишеться; НДІ цього варіанта для «Готівки» не показує (рішення власника
  2026-10-14; `PaymentMethodsService.resolveDestination`). Рахунок, збережений до правила, НДІ показує
  недоступною опцією з поясненням — змінити його можна на касу чи «не вказано»; запит без полів призначення
  (активність, фіскалізація) його не чіпає й проходить. **«Готівка» — ознака способу в довіднику, не код**
  (рішення власника 2026-10-30, TECH-DEBT (б) п. 45): `PaymentMethodConfig.isCash` (міграція
  `20261030170000_payment_method_is_cash` — наявним організаціям ознаку отримав спосіб `cash`; `setup` і
  `seed` ставлять її «Готівці»). Правило вище, заборона банківського рахунку за замовчуванням (і
  УВІМКНЕННЯ ознаки способу, чиї кошти за замовчуванням ідуть на банківський рахунок, → 400), поле
  «Каса» у вікні «Оплатити» (`ClientPaymentModal`) і тип оплати в чеку ПРРО (Checkbox і Вчасно: `CASH` /
  `CASHLESS`, ознака йде в job черги `checkbox`; job, поставлений до ознаки, — за кодом `cash`) діють
  для будь-якого способу з ознакою — зокрема власного `CASH` з НДІ. Код `cash` без ознаки — безготівковий
  (BR-PAY-023). Оплата від шлюзу (`<шлюз>_qr` з наміром онлайн-оплати, не з `POST /payments`) — безготівкова
  завжди, і в чеку, і при повторній фіскалізації: ознака, помилково ввімкнена на QR-способі, інакше давала б 400
  на кожну спробу фіналізації вже прийнятих грошей. `POST /payment-methods`, що відновлює видалений спосіб,
  пише ознаку з запиту (без неї — `false`), а не лишає ознаку видаленого рядка. Ознаку вмикає перемикач
  «Готівка» в картці способу (НДІ → «Оплата»), у списку — «· готівка». НДІ не шле запитів, які сервер
  відхилить за цим правилом і BR-PAY-031: новий спосіб «готівка + банківський рахунок» чи «онлайн-код + каса»
  — «Додати» неактивна; у картці наявного способу «Зберегти» неактивна, коли суперечність вносить сама правка
  (увімкнули «Готівку» способу з банківським рахунком, змінили призначення на суперечливе), а збережений до
  правила рядок зберігається з іншими правками (2026-11-01).
- **BR-PAY-020**: **Аванс і оплата наряду — за статусом** (рішення власника 2026-10-15). Тип проводки
  оплати наряду визначає статус, прочитаний у транзакції (`woPaymentKind` з `@sto/shared`): «Чернетка»…
  «Призупинено» (`WO_PREPAYMENT_STATUSES`) — `PREPAYMENT` (борг ще не нараховано — це аванс),
  «Виконано» і «Виставлено» — `PAYMENT`. В обох випадках `Payment.workOrderId` заповнено і
  `paidAmount` наряду росте; аванс і пізніший борг (`CHARGE` при «Виконано») гасять одне одного на
  балансі без окремої проводки заліку. Повернення (`settlementType = REFUND`) з нарядом → 400.
- **BR-PAY-021**: **Оплата рахунку наряду — це оплата наряду.** Наряд платежу = `workOrderId` із
  запиту, інакше — наряд рахунку (сторінка рахунків, рознесення банківської виписки, онлайн-оплата
  дають лише `invoiceId`). Рахунок, що не належить наряду із запиту, або рахунок без наряду разом із
  `workOrderId` → 400 «Рахунок не належить до вказаного наряду». Оплата з наряду отримує `invoiceId`
  активного (не скасованого, не видаленого) рахунку наряду, якщо платник — контрагент рахунку.
  Статус такого рахунку оплату не обмежує (обмежує статус наряду), а його `paidAmount` і статус
  перераховуються з наряду (BR-INV-018). Шлях рахунку без наряду не змінюється (BR-PAY-003).
- **BR-PAY-022**: **Курсова різниця — за нарядом.** Для наряду в іноземній валюті курсова різниця
  проводиться, коли наряд сплачено повністю і борг уже нараховано («Виконано» / «Виставлено»; якщо
  все сплачено авансом — при переході в «Виконано»): нараховано — проводка `CHARGE` наряду,
  сплачено — Σ `amountBase` оплат наряду без сторно; документ — `WorkOrder`; повторно не проводиться,
  поки **чиста** курсова різниця (Σ `FX_GAIN` − Σ `FX_LOSS`) наряду й попередніх курсових проводок його
  рахунків ≠ 0 (`netFxBalanceEffect`, `settlements/fx-net.ts`); сторно, що зробило наряд не сплаченим,
  обнуляє її (BR-PAY-028) — тоді повна оплата пише заново. Та сама перевірка — у курсовій різниці рахунку
  без наряду (`postInvoiceFx`) і ручного «Оплачено» рахунку (`InvoicesService.transition`).
- **BR-PAY-028**: **Сторно валютної оплати — за курсом оплати** (рішення власника 2026-10-30, TECH-DEBT
  (б) №42). Оплата у валюті, відмінній від базової, сторнується (у касі й `POST /payments/:id/reverse`) —
  400 «не підтримується» прибрано: проводка `PAYMENT_CANCEL` / `PREPAYMENT_CANCEL` бере суму, валюту, курс
  і базову суму проводки оплати. Курсова різниця, визнана при повній оплаті, відкочується в тій самій
  транзакції, коли сторно робить документ **не сплаченим повністю**: одна проводка протилежного знаку на
  чисту суму (`reverseNetFxInTx`) — наряд (документ `WorkOrder`, враховуються й FX його рахунків), рахунок
  без наряду (`Invoice`). Документ і після сторно сплачений повністю (переплата) — FX не чіпається; чиста
  FX уже 0 — нічого не пишеться. Наступна повна оплата бачить чисту FX = 0 і визнає різницю заново за
  курсами оплат, що лишились (BR-PAY-022). Постачальник — BR-SUPPAY-012.
- **BR-PAY-029**: **Сторно, поки чек у черзі ПРРО, — 400** (рішення власника 2026-10-30, TECH-DEBT (б) №43).
  Оплата з `fiscalStatus = QUEUED` не сторнується (`err.cash.reversalFiscalQueued`) до першого запису:
  запит на чек міг уже піти в ПРРО, і пробитий після сторно чек лишився б за оплатою, якої немає. Текст
  пояснює й закриту зміну (чек чекає її відкриття). `FAILED` (ПРРО відхилив) — сторно проходить і знімає чек
  (`SKIPPED`), `DONE` — як раніше 400 «оформіть повернення в ПРРО». Web: у касі пункт «Сторнувати» меню рядка
  вимкнений із причиною; у «Пов'язаних документах» замість кнопки — підказка (`linked-configs`).
- **BR-PAY-030**: **«Оплати сьогодні» на дашборді — чиста сума** (рішення власника 2026-10-30, TECH-DEBT (б)
  №39). `DashboardService.getSummary.todayRevenue` = Σ `amountBase` за київську добу (`createdAt` від
  київської півночі до кінця доби): `PAYMENT` + `PREPAYMENT` − `REFUND_OUT` + `REFUND_OUT_CANCEL` −
  `PAYMENT_CANCEL` − `PREPAYMENT_CANCEL`. Нарахування, курсові різниці й проводки постачальників не
  входять. Валютні оплати — у базовій валюті. Картка має «?» з поясненням складу (поза посиланням картки).
- **BR-PAY-031**: **Онлайн-спосіб (QR) — призначення лише банківський рахунок** (рішення власника 2026-10-30,
  TECH-DEBT (б) №46). Код `<шлюз>_qr` (`isOnlineMethodCode`, без урахування регістру) у `POST` / `PATCH
/payment-methods` з касою призначенням → 400 `err.paymentMethod.onlineBankOnly`; банківський рахунок —
  пишеться. Каса, збережена до правила, лишається (інші правки без призначення проходять, як BR-PAY-019).
  НДІ: у картці QR-способу каси немає серед варіантів; збережену видно недоступною з поясненням.
- **BR-PAY-032**: **Ознаку «Готівка» системного способу `cash` не зняти** (рішення власника 2026-10-30,
  TECH-DEBT (б) №81). `PATCH /payment-methods/:id { isCash: false }` для коду `cash` → 400
  `err.paymentMethod.cashFlagLocked` до запису (оплата з каси йде цим способом — без ознаки чек ПРРО був би
  безготівковим). Інші правки й інші способи — без змін. НДІ: прапорець заблокований із поясненням,
  коли ознаку збережено; `cash` без ознаки (знятої до правила) прапорець має ввімкненим — ознаку можна
  повернути (review 2026-10-31).
- **BR-PAY-033**: **QR-способи у вікні оплати рахунку — лише підключеного шлюзу** (рішення власника
  2026-10-30, TECH-DEBT (б) №55). `GET /online-payments/gateway?invoiceId=` (OWNER, ADMIN, ACCOUNTANT,
  RECEPTIONIST) віддає `{ provider }` — шлюз, через який пройде QR-оплата рахунку (той самий вибір, що
  `createIntent`: філія наряду рахунку або будь-яка філія; невідомий системі шлюз чи жодного — `null`),
  без кредів. `ClientPaymentModal` на рахунку показує лише `<provider>_qr` і веде його до QR
  (`QrPaymentModal`); PrivatBank QR провайдера не має — не показується ніколи; на наряді QR немає.
- **BR-PAY-034**: **Оплата наряду з кількома платниками** (BR-INV-029, ревізія BR-PAY-016/021). Оплата
  стороннього рахунку — лише його платником (BR-PAY-016) і лише виставленого (`DRAFT` → 400
  `err.payment.thirdPartyInvoiceNotIssued`); межа — залишок рахунку (`err.payment.amountExceedsInvoiceRemaining`).
  Оплата замовника (з наряду чи з рахунку замовнику) — не більше несплаченої частки замовника
  (частка − сплачено замовником), інакше 400 `err.payment.exceedsCustomerShare`; без виставлених
  сторонніх рахунків частка = сума наряду, і межа збігається з колишньою (`amountExceedsWorkOrderRemaining`).
  `invoiceId` оплати з наряду — переданий або активний рахунок того самого платника. `workOrderId`
  мають усі оплати наряду, тож `wo.paidAmount` — Σ оплат усіх платників, а наряд стає «Оплачено»,
  коли сплачено всю суму (BR-PAY-017). Дзеркало (`work-order-invoice-mirror.ts`) переписує сплачене
  для кожного активного рахунку наряду окремо: стороннім — Σ оплат з його `invoiceId`, рахунку
  замовнику — сплачено замовником.
- **BR-PAY-035**: **Бали лояльності — лише замовнику за його оплати** (рішення власника 2026-12-05).
  Оплата наряду іншим платником (страхова; контрагент оплати ≠ замовник наряду) балів не нараховує
  нікому. Власні оплати замовника, оплати рахунку без наряду — як і раніше (`PaymentsService.afterCreate`).
- **BR-PAY-036**: **Реєстр «Оплати клієнтів» (`/payments`) — усі оплати клієнтів в одному списку**
  (рішення власника 2026-12-06, TECH-DEBT (б) №32, етап 1). Готівка з каси, оплата з рознесеного рядка
  виписки, термінал, QR і онлайн-оплата від шлюзу — однаково `Payment`, тож реєстр їх не розрізняє за
  походженням запису, лише за **джерелом** (куди лягли гроші). Джерело — одне з чотирьох, взаємовиключних:
  `ONLINE` — є намір онлайн-оплати (`onlinePaymentIntentId`), переважає банківське призначення шлюзової
  оплати; `CASH_REGISTER` — `sourceType = CASH_REGISTER` або є `cashRegisterId`; `BANK_ACCOUNT` —
  `sourceType = BANK_ACCOUNT` без наміру онлайн-оплати; `NONE` — без призначення (історичні оплати до
  BR-PAY-023). Фільтр `GET /payments?source=` дає рівно оплати з цим джерелом; разом із `cashRegisterId` /
  `bankAccountId`, `reversed` (`true` — сторновані, `false` — ні) і `fromBank` (`true` — оплата створена з
  рядка виписки, `false` — ні). Невідоме значення → 400 (BR-PAY-025). Рядок списку несе номери рахунку й
  наряду, `isOnline` і шлюз, `inCashDesk` (та сама ознака, що в «Пов'язаних документах», `paymentsInCashDesk`),
  первинний рядок каси `cashOperationId` і його касу `cashOperationRegisterId` (стара готівкова оплата без
  `cashRegisterId` теж веде в касу; рядок видаленої каси не віддається — сторінка «Каса» її не показує, тож
  переходу немає, лише підказка), рядок виписки (id і дата операції), вид проводки оплати
  (`PAYMENT` / `PREPAYMENT` / `REFUND` — з `SettlementTransaction` оплати) і хто сторнував. Фільтр `id`
  (UUID) дає одну оплату: адреса `/payments?open=<id>` (журнал автоматизацій, дзвіночок, «Пов'язані
  документи», стара `/payments/<id>`) показує реєстр із цією оплатою й банер «Показати всі оплати» —
  окремого `GET /payments/:id` немає.
  **Реєстр нічого не створює:** оплату вносять «Оплатити» в рахунку чи наряді, каса або рознесення виписки.
  **Сторно з реєстру — та сама логіка, що в «Пов'язаних документах» (BR-PAY-024):** сторнована й онлайн-оплата —
  без дії; чек у черзі ПРРО — підказка; оплата в касі (`inCashDesk`) — перехід у касу з підсвіткою її рядка
  (сторно готівки лише в касі, BR-CASH-023); безготівкова — вікно сторно з причиною. Ролі сторінки — ролі
  `GET /payments` (OWNER, ADMIN, ACCOUNTANT, RECEPTIONIST), сторно — `PAYMENT_REVERSAL_ROLES`. Оплата, чиє
  призначення в dev-базі зникло (старе прибирання E2E сирим `DELETE` кас і рахунків, FK `SET NULL`), показує
  джерело за `sourceType` без назви і без переходу в касу.
  **Доповнення 2026-12-07 (етап 2, BR-PAY-037, BR-BANK-050):** `fromBank` — за походженням
  (`originBankTransactionId`), тож знаходить і сторновані; поля `fromBankTransactionId` / `bankOperationDate`
  — рядок ПОХОДЖЕННЯ (і після сторно), нове `originBankRowReleased` (`true` — рядок звільнено сторно,
  BR-BANK-040) і `settledBankTransactionId` / `settledBankOperationDate` (рядок, що ПІДТВЕРДИВ оплату).
  Фільтр `reconciled`: `true` — є рядок походження чи підтвердження; `false` — безготівкова (не в касі),
  не сторнована, без жодного з двох рядків. Колонка «Виписка» — дата будь-якого з двох рядків.
- **BR-PAY-037**: **Походження оплати з виписки не губиться** (рішення власника 2026-12-07). Рознесення
  вхідного рядка, що СТВОРЮЄ оплату (`matchTransaction`, рознесення з розподілом BR-BANK-041), пише
  `Payment.originBankTransactionId` = рядок, у тій самій транзакції. Поле пишеться один раз і не
  стирається: сторно (BR-PAY-024) звільняє рядок (`BankTransaction.paymentId = null`, BR-BANK-040), а
  походження лишається — реєстр показує «з виписки» і для сторнованої, панель — «рядок від ДД.ММ.РРРР
  повернуто в нерознесені» (рядок `UNMATCHED`) чи «рознесено заново» (рядок знову `MATCHED`). Історичні
  оплати отримали поле міграцією `20261207120000` з живого `paymentId`; оплати, чий рядок звільнено до неї,
  походження не мають. (`PaymentsService.createInTx` / `BankReconciliationService.postIncoming`)
- **BR-PAY-023**: **Безготівкова оплата — лише з призначенням** (рішення власника 2026-10-22). Оплата
  будь-яким способом, крім «Готівки», мусить мати призначення після розв'язання (BR-PAY-002): банківський
  рахунок із запиту чи за замовчуванням способу, або касу, коли вона — призначення способу за замовчуванням
  (картка через термінал із ПРРО). Без призначення — зокрема коли рахунок за замовчуванням видалено — 400
  «Безготівкова оплата: оберіть банківський рахунок…» до транзакції, без оплати й руху балансу (раніше такі
  оплати гасили борг, а на жодному рахунку грошей не було). Онлайн-оплата від шлюзу (`onlinePaymentIntentId`)
  під правило не підпадає. Наявні оплати без призначення не змінюються. Вікно «Оплатити» для безготівкового
  способу без каси показує обов'язкове поле «Рахунок» (рахунки у валюті документа), заповнене рахунком
  способу, доки касир не обрав інший; без рахунку кнопка оплати неактивна. Роль без `GET /bank-accounts`
  (RECEPTIONIST) переліку рахунків не запитує: поле пропонує рахунок способу (назва й валюта — з
  `GET /payment-methods`), а без нього пояснює, що способу не задано рахунку у валюті документа.
  Рознесення виписки й каса передають призначення самі. `PaymentsService.create`, `ClientPaymentModal`
- **BR-PAY-027**: **Спосіб оплати із запиту — лише з довідника** (рішення власника 2026-10-30, TECH-DEBT
  (б) п. 45). `POST /payments` приймає лише код способу, що є в довіднику організації (`PaymentMethodConfig`,
  точний збіг коду), активний (`isActive`) і не видалений; інакше 400 `err.payment.methodUnavailable`
  («Спосіб оплати «…» не знайдено, вимкнено або видалено…») до транзакції, без оплати й руху балансу.
  Раніше `method: 'Cash'`, вимкнений чи видалений спосіб давали оплату. Внутрішні викликачі передають
  спосіб самі й під правило не підпадають (гроші вже прийнято): каса (`cash`), рознесення банківської
  виписки (`bank` — у довіднику його немає), онлайн-оплата від шлюзу (`<шлюз>_qr`).
  (`PaymentsService.create` з `{ fromRequest: true }` від `PaymentsController.create`)
  Поля внутрішніх викликачів — намір онлайн-оплати (`onlinePaymentIntentId`) і тип проводки
  (`settlementType`) — у тілі `POST /payments` дають 400 «Поле … недозволене»: їх немає в
  `CreatePaymentDto`, лише у внутрішньому `CreatePaymentInput` (Bug #1007, #1008).
- **BR-PAY-024**: **Сторно безготівкової оплати** (рішення власника 2026-10-22). `POST /payments/:id/reverse
{ reason }` сторнує оплату клієнта без касового рядка: на банківський рахунок (з вікна «Оплатити» чи з
  рознесення виписки) і стару оплату без призначення. Ролі — OWNER, ADMIN, ACCOUNTANT (як сторно в касі);
  причина обов'язкова, до 500 символів (`paymentReversalSchema` = `cashReversalSchema`); `Idempotency-Key` обов'язковий (без нього — 400, `RequiredIdempotencyInterceptor`).
  Відмови — 400 до першого запису: оплата в касі (`sourceType = CASH_REGISTER`, `cashRegisterId` або рядок
  каси `documentType = 'Payment'` у старої оплати без призначення — «сторнуйте касову операцію»,
  `err.payment.reversalCashRow`; одна функція `paymentsInCashDesk` дає й ознаку `inCashDesk` рядка оплати
  в «Пов'язаних документах», де замість кнопки тоді підказка «Сторнується в касі»; сума рядка там — у
  валюті оплати, `currencyCode`, Bug #1018); онлайн-оплата QR (`onlinePaymentIntentId`,
  `err.payment.reversalOnlineQr`); уже сторнована (`err.payment.alreadyReversed`); решта — як у BR-CASH-024
  (пробитий чек, чек у черзі ПРРО — BR-PAY-029, наряд в архіві, скасований рахунок без наряду). Іновалютну
  оплату сторно приймає за курсом оплати (BR-PAY-028). Наслідки — ті самі, що в
  касовому сторно (той самий `reverse`): проводка `PAYMENT_CANCEL` / `PREPAYMENT_CANCEL` з курсом оригіналу,
  «сплачено» й статуси наряду та рахунку, чек у черзі, бонуси; документ проводки сторно — сама оплата
  (`documentType = 'Payment'`), не касовий рядок. Оплата з рознесення виписки: у тій самій транзакції рядок
  виписки CAS MATCHED → UNMATCHED, `paymentId = null`, `unmatchReason/At/By` — рядок можна рознести заново
  (BR-BANK-040). Причину й автора сторно оплата зберігає (`reversalReason`, `reversedBy`) — для будь-якого
  сторно, касового теж. Дія «Сторнувати» — у «Пов'язаних документах» рахунку й наряду (рядок оплати) і на
  рознесеному вхідному рядку «Банківських платежів». **Оплату, ПІДТВЕРДЖЕНУ рядком виписки**
  (`settledBankTransactionId`, BR-BANK-050), сторнувати не можна — 400 `err.payment.reversalLinkedBankRow`
  «Оплату підтверджено рядком виписки від ДД.ММ.РРРР — спершу розрознесіть рядок»: рядок пакета покриває й
  інші оплати й комісію (як `reverseUnreconcileFirst` у постачальників). Умова — і в CAS спільного `reverse`
  (`settledBankTransactionId: null` поруч із `reversedAt: null`), тож паралельні прив'язка й сторно не
  проходять обидва (прив'язка блокує рядки оплат `FOR UPDATE`). `PaymentsService.reverseNonCash`, `PaymentReversalModal`

### Конкретні провайдери

| Kind    | code       | Обгортка / API                                                                                          |
| ------- | ---------- | ------------------------------------------------------------------------------------------------------- |
| FISCAL  | `checkbox` | `CheckboxClient` → Checkbox ПРРО REST (`api.checkbox.ua`): signinPinCode, shifts, receipts/sell         |
| FISCAL  | `vchasno`  | Вчасно.Каса — єдиний dispatcher `POST /api/v3/fiscal/execute` (task-коди 0/1/11/18), token без `Bearer` |
| PAYMENT | `monobank` | `MonobankClient` → monobank Acquiring (`api.monobank.ua`, `X-Token`): invoice/create, invoice/status    |
| PAYMENT | `liqpay`   | LiqPay v3: `data=base64(JSON)`, `signature=base64(SHA1(priv+data+priv))`, checkout-URL як QR            |

> Sandbox-креденшели та деталі інтеграцій — `docs/INTEGRATIONS.md`.

---

## Пов'язані об'єкти

- [invoice.md](invoice.md) — часткова оплата, `paidAmount` · [settlements.md](settlements.md) — ledger, `BALANCE_SIGN`
- [loyalty.md](loyalty.md) — earn при кожному платежі · [work-order.md](work-order.md) — FSM `INVOICED → PAID`

---

## Аспекти і тести, що їх стережуть

Правите один аспект — ганяєте один файл:

```bash
cd apps/api && npx vitest run src/modules/payments/<файл>.spec.ts
```

**Модуль:** `apps/api/src/modules/payments/`

**Маршрути UI:** `/payments` (реєстр, BR-PAY-036), `/cash`, `/invoices`

| Аспект                                                                                                                                                                                                                     | Тест                                                     | Кейсів |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- | ------ |
| сервісна логіка                                                                                                                                                                                                            | `cash-shift.service.spec.ts`                             | 31     |
| зміна своя в кожної каси (BR-CASH-027)                                                                                                                                                                                     | `cash-shift.per-register.spec.ts`                        | 13     |
| HTTP-контракт стану зміни (BR-CASH-027)                                                                                                                                                                                    | `cash-shift.current-route.contract.spec.ts`              | 3      |
| HTTP-клієнт (+SSRF resolved, BR-SEC-SSRF)                                                                                                                                                                                  | `checkbox.client.spec.ts`                                | 36     |
| BullMQ-processor                                                                                                                                                                                                           | `checkbox.processor.spec.ts`                             | 28     |
| fiscal provider registry                                                                                                                                                                                                   | `fiscal/fiscal-provider-registry.spec.ts`                | 15     |
| провайдер (+SSRF resolved, BR-SEC-SSRF)                                                                                                                                                                                    | `fiscal/vchasno.provider.spec.ts`                        | 34     |
| payment gateway registry (+SSRF resolved, BR-SEC-SSRF)                                                                                                                                                                     | `gateways/payment-gateway-registry.spec.ts`              | 13     |
| HTTP-клієнт (+SSRF resolved, BR-SEC-SSRF)                                                                                                                                                                                  | `monobank.client.spec.ts`                                | 29     |
| сервісна логіка; підключений шлюз рахунку (BR-PAY-033)                                                                                                                                                                     | `online-payment.service.spec.ts`                         | 19     |
| BullMQ-processor                                                                                                                                                                                                           | `payment-polling.processor.spec.ts`                      | 26     |
| ланцюг опитування (Redis)                                                                                                                                                                                                  | `payment-polling.queue.integration.spec.ts`              | 1      |
| fiscal gate                                                                                                                                                                                                                | `payments.fiscal-gate.spec.ts`                           | 8      |
| idempotency                                                                                                                                                                                                                | `payments.idempotency.spec.ts`                           | 7      |
| money model                                                                                                                                                                                                                | `payments.money-model.spec.ts`                           | 23     |
| multicurrency                                                                                                                                                                                                              | `payments.multicurrency.spec.ts`                         | 27     |
| query dto                                                                                                                                                                                                                  | `payments.query-dto.spec.ts`                             | 48     |
| передумови + наряд; подія «створено» оплати (BR-AUT-060); наряд — підстава рядка каси (BR-CASH-030)                                                                                                                        | `payments.work-order.spec.ts`                            | 57     |
| оплата наряду з кількома платниками: сторонній рахунок — лише платник і виставлений, межа частки замовника; бали лише замовнику; сплачена чернетка (BR-PAY-034, 035, BR-INV-032)                                           | `payments.third-party.spec.ts`                           | 11     |
| політика повторів черг                                                                                                                                                                                                     | `payments.queue-retry-policy.spec.ts`                    | 6      |
| сервісна логіка (+SSRF upsert, BR-SEC-SSRF)                                                                                                                                                                                | `provider-config.service.spec.ts`                        | 40     |
| upsert провайдера без `enabled` (лише activate)                                                                                                                                                                            | `provider-upsert-dto.contract.spec.ts`                   | 12     |
| шифрування at-rest, усі шляхи запису (BR-PAY-026)                                                                                                                                                                          | `../../prisma/field-encryption.extension.spec.ts`        | 30     |
| шифрування (сервіс)                                                                                                                                                                                                        | `../../common/crypto/encryption.service.spec.ts`         | 11     |
| готівка (ознака isCash) — через касу, безготівкова — з рахунком; спосіб із довідника (BR-PAY-027)                                                                                                                          | `payments.cash-register-required.spec.ts`                | 29     |
| куди надходять кошти; QR лише на рахунок, ознака «Готівка» `cash` (BR-PAY-031, 032)                                                                                                                                        | `../payment-methods/payment-methods.destination.spec.ts` | 34     |
| HTTP-контракт способів                                                                                                                                                                                                     | `../payment-methods/payment-methods.contract.spec.ts`    | 7      |
| системні способи оплати                                                                                                                                                                                                    | `../payment-methods/payment-methods.service.spec.ts`     | 5      |
| сторно безготівкової оплати; підтверджену рядком виписки — 400 з датою рядка, зокрема в гонці CAS (BR-PAY-024, BR-BANK-050)                                                                                                | `payments.reverse-noncash.spec.ts`                       | 27     |
| HTTP-контракт сторно (BR-PAY-024)                                                                                                                                                                                          | `payments.reverse-route.contract.spec.ts`                | 15     |
| HTTP-контракт списку: query DTO, NUL (BR-PAY-025); параметри реєстру, джерело, `reconciled`, 400 на невідоме (BR-PAY-036)                                                                                                  | `payments.list-query.contract.spec.ts`                   | 23     |
| реєстр оплат: джерело (фільтр = колонка), прапорці сторно й виписки (за походженням), поля рядка походження й підтвердження, `reconciled`, первинний рядок каси (лише чинної каси), вид проводки, tenant (BR-PAY-036, 037) | `payments.registry.spec.ts`                              | 15     |
| NUL у query/param/тілі → 400, глоб. труби (BR-PAY-025, BR-SEC-NUL)                                                                                                                                                         | `../../common/pipes/reject-nul-character.pipe.spec.ts`   | 7      |
| секрети філії не у відповіді й кеші (BR-PAY-015)                                                                                                                                                                           | `../settings/settings.branch-secrets.contract.spec.ts`   | 9      |

Web (`apps/web/src`), ознака «Готівка» (BR-PAY-019): `components/ui/__tests__/ClientPaymentModal.test.tsx`
(43; поле «Каса» за ознакою способу, не за кодом) і `app/(app)/ndi/__tests__/PaymentsTab.destination.test.tsx`
(15; перемикач «Готівка» в картці способу, позначка в списку, POST / PATCH несуть `isCash`, «Додати» /
«Зберегти» неактивні при суперечливому призначенні).

Правило → тест для BR-PAY-036 — реєстр «Оплати клієнтів» (мітки `// guards:`), web (`apps/web/src`):
`lib/__tests__/payment-reversal-action.test.ts` (12) — дія «Сторнувати» однаково для «Пов'язаних
документів» і реєстру (сторнована й онлайн — без дії, черга ПРРО — підказка, каса — перехід, безготівкова —
сторно), адреса каси з переходом; `app/(app)/payments/__tests__/PaymentsPage.filters.test.tsx` (6) —
колонки, параметри фільтрів, каса й рахунок лише свого джерела, приймальня без вибору рахунку, роль поза
переліком не шле запитів; `PaymentsPage.reversal.test.tsx` (12) — чотири гілки дії в меню рядка й панелі,
ролі сторно, «Відкрити в касі» з київським днем, касова без рядка каси — без переходу, оплата з виписки (код `bank`) —
підпис «Банківська виписка» в колонці й картці сторно;
`PaymentsPage.row-click.test.tsx` (9) — стандарт кліку рядка, `?open=<id>` показує саму оплату (і тогл панелі в банері),
за посиланням збережених подань немає;
`app/(app)/cash/__tests__/CashOperationsTab.jump.test.tsx` (4) — каса з `?register=&op=&date=` обирає касу,
день і підсвічує рядок; `lib/__tests__/nav-layout.test.ts` (19, з них 1) — пункт меню, ролі, ролі реєстру
⊆ ролей каси; `lib/__tests__/automation.test.ts` (6, з них 1) — посилання на оплату з журналу.
E2E `apps/web/e2e/payments-registry.spec.ts` (4) — оплата рахунку на банківський рахунок у реєстрі «Банк» і
фільтр джерела; сторно з реєстру → «Сторновано», борг відновлено; оплата з каси → «Каса» без сторно,
«Відкрити в касі» підсвічує рядок; `/payments/<id>` → одна оплата й «Показати всі оплати».

Правило → тест для BR-PAY-034 — оплата наряду з кількома платниками (мітки `// guards:`):

- api: `payments.third-party.spec.ts` (11) — оплата іншого платника балів лояльності не дає (BR-PAY-035); оплата, що покрила чернетку рахунку замовнику, робить її «Оплаченою» (BR-INV-032); сторонній рахунок оплачує лише його платник і лише
  виставлений (`DRAFT` → 400), межа — залишок рахунку; оплата замовника — не більше несплаченої
  частки (чернетка її не зменшує); страхова й замовник разом → наряд і обидва рахунки «Оплачено»;
  страхова за нарядом без свого рахунку і замовник за рахунком страхової → 400; `../invoices/work-order-invoice-mirror.spec.ts` (2 кейси правила) — дзеркало пише
  сплачене замовником лише в рахунок замовника; `../reconciliation/reconciliation.processor.spec.ts`
  (1) — очікуване сплачене окремо для стороннього рахунку й рахунку замовника.
- web: `app/(app)/work-orders/[id]/__tests__/PageClient.payer-shares.test.tsx` (3) — «Оплатити» в
  шапці наряду — частка замовника; сплачено — кнопка неактивна з підказкою «Частку замовника сплачено» (сума − виставлене іншим, сплачено без оплат інших платників) і
  підпис «Частка замовника» у вікні (`ClientPaymentModal.test.tsx`, 1 кейс правила);
  `components/ui/__tests__/CreateWorkOrderModal.payment.test.tsx` (18, з них 3) — «Оплатити» картки наряду
  зі списку й календаря читає частки разом із грошима наряду й пропонує ту саму частку (Bug #1076), частку
  сплачено — кнопка неактивна з підказкою, до «Виконано» часток не
  запитує; `lib/__tests__/invoice-payment.test.ts` (12, з них 2) — `customerPaySums`, спільна ціль оплати;
  `InvoiceSection.third-party.test.tsx` (11, з них 3) — «Оплатити» рахунку іншого платника від його
  імені, без кнопки для чернетки, сплаченого й ролі без права оплати.
- E2E `apps/web/e2e/work-order-third-party-invoice.spec.ts` — страхова платить за своїм рахунком,
  замовник — франшизу з шапки (порожня сума), наряд «Оплачено», баланси обох нуль.

Разом: **693** кейси — сума рядків таблиці, разом зі спеками шифрування й довідника способів оплати
(`payment-methods`) поза модулем; спеки сторно оплати (`payments.reverse*`) — у реєстрі cash.md. Цифри з
`vitest --reporter=json` (звірено 2026-10-30), не з grep.

**Чого тут НЕМА.** Інваріантного спеку (`*.invariants.spec.ts`) немає, хоча агрегат на шляху грошей або статусів: властивості на кшталт «фінальний статус без виходів» не стережуться нічим. Свідома прогалина — кандидат на окремий крок.

HTTP-контракт є в маршруту сторно `POST /payments/:id/reverse` (`payments.reverse-route.contract.spec.ts`)
і списку `GET /payments` (`payments.list-query.contract.spec.ts`); решту маршрутів `/payments` (DTO,
статуси, валідацію) покриває лише E2E. У довідника способів оплати контракт є — `../payment-methods/payment-methods.contract.spec.ts`.

Виключення `branch_provider_configs` з `PULL_TABLES` (друга половина правила про креденшели
провайдерів) unit-тестом не стережеться: список живе в `sync/`, там тестів на цю модель немає.

Шифрування at-rest: поза розширенням лишається лише сирий SQL (`$executeRaw`) — продукт-код секрети
ним не пише, тесту, що заборонив би, немає.
Integration-спек `field-encryption.integration.spec.ts` ганяє round-trip на живій БД, проте на
власній копії розширення — зміну продуктового `ENCRYPTED_FIELDS` він не помічає.

Статичний сторож `payments.queue-retry-policy.spec.ts` тримає білий список відомих порушень правила
«зовнішнє API → attempts ≥ 10, exponential backoff» — лише polling-черги (`payment-polling`,
`nova-poshta-polling`, перша постановка онлайн-наміру): вони самі ставлять наступну задачу, тож
BullMQ-повторів не мають за задумом. Запис у списку — не дозвіл, а межа між старим і новим. Черги
`nbu-fetch` і `bank-statement-polling` зі списку вийшли 2026-10-24: CRON — attempts 10, exponential
від 60 с (повтори ~8,5 год), кнопка «зараз» — attempts 10, exponential від 5 с. Чому `payment-polling` має `concurrency: 3`, у коді не записано — тест фіксує число.

→ [docs/BUSINESS-RULES.md](../BUSINESS-RULES.md)
