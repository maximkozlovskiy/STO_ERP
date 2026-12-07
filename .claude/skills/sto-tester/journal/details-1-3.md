# sto-tester — повні тексти пунктів §1.3 — Frontend (Next.js)

> Не читати цілком. Перелік пунктів — `../sections/s1-3-frontend.md`; звідси беруться лише
> ті, чий код `T1.3-NNN` обрано за diff-ом.

<!-- T1.3-001 -->

- [ ] **Concurrent double-submit у create/save-модалці (Bug #630, #632-#634):** будь-який async submit-handler (`handleCreate`/`handleSave`/`create`/`save`/`update`) у `apps/web/src/components/ui/*Modal.tsx`, що пише **документ АБО master-data** (не лише «великі» документні модалки — Й edit-модалки довідників Counterparty/Employee/Good/Unit/Brand/Category), МАЄ синхронний re-entrancy guard `if (savingRef.current [|| transitioningRef.current]) return;` **першим рядком, ПЕРЕД будь-яким `await`**. Особливий сигнал edit-модалок: кнопка `<Button onClick={save} loading={saving} disabled={!field}>` — `disabled` БЕЗ `saving` → гейт лише async (loading через re-render) → same-tick дубль (Bug #632 контрагент, #633 співробітник+auth-акаунт, #634 товар). `disabled={saving}` НЕдостатньо — він спирається на re-render React МІЖ подіями кліку; два click-и в одному event-loop tick (швидкий double-click, синтетичні події a11y-інструментів, Enter-repeat на сфокусованій кнопці) обидва входять у handler до застосування disabled → 2 POST → 2 документи (фінансовий ризик: подвійний борг/списання). Idempotency-ref (`createdIdRef`/`createdInvoiceRef`) закриває ЛИШЕ retry-після-обриву (виставляється після await першого POST), НЕ concurrent double-submit — потрібні ОБИДВА механізми. `savingRef.current` фліпається СИНХРОННО (у `setSaving`/`setSavingBoth`) → другий вхід одразу повертається. Grep: див. блок вище. **Пастка:** модалка часто ВЖЕ має `savingRef` (у `setSavingBoth`) і гейтить edit/transition-handler, але забуває create-шлях — split-coverage. Регресія-guard: component-тест з **нативним** подвійним `(btn as HTMLButtonElement).click(); btn.click();` — двічі СИНХРОННО в одному блоці БЕЗ `await`/`act`-обгортки між кліками (НЕ `userEvent.click`×2 і НЕ `fireEvent.click`×2 — обидва обгортають кожен клік у act()/pointer-чергу і flush-ять стан між кліками → `disabled={loading}` стає гейтом → хибно-зелений 1 POST навіть без ref-guard). Ввід у поля — `fireEvent.change` (синхронний). Розрулити in-flight POST у фінальному `await act(async () => resolve())`. assert рівно 1 POST; **ОБОВ'ЯЗКОВО верифікувати дискримінацію: revert guard→FAIL «expected 2 to be 1» / fix→PASS** (інакше тест хибно-зелений — див. Meta 2026-09-05). Severity HIGH для фінансово-облікових документів (SupplierPayment/Invoice/PurchaseOrder/StockDocument/WorkOrder), MEDIUM для інших. Where else: усі create-модалки + `SettlementsTabContent.handleCreateAct` (raw apiFetch без savingRef).

      **Покриття поза модалками (Bug #1033, 2026-10-31):** детектор вище дивиться лише `components/ui/*Modal.tsx`;
      обробники сторінки (`generateAct`, `signAct` у `work-orders/[id]/PageClient.tsx`), секцій (`InvoiceSection`) і
      хуків дій (`useWorkOrderActions.handleInvoice`) мали той самий гейт лише `loading`. Наживо — два `click()` в одному
      `evaluate`: два POST, друга відповідь «вже існує» лишала смугу помилки поруч зі щойно створеним документом.
      `grep -rnE "const (generate|sign|create|handle)[A-Z]\w* = async" apps/web/src/app apps/web/src/hooks` → перший рядок — ref-гейт?

<!-- T1.3-002 -->

- [ ] **Multi-request submit — per-row idempotency, не лише per-header (Bug #755, HIGH/гроші):** submit, що пише документ КІЛЬКОМА послідовними запитами (POST шапка → N× POST `/:id/lines` → DELETE видалених), при обриві на K-му дочірньому запиті і повторному кліку МАЄ до-постити ЛИШЕ ще-незбережені рядки. Header-idempotency-ref (`createdInvoiceRef`/`createdIdRef`) рятує ТІЛЬКИ від дубля шапки — НЕ від дубля рядків: список рядків для POST щоразу перебудовується з RHF/state-масиву (`collectLines()`/`getValues('lines')`), тож уже-збережені рядки #1..#K-1 ре-постяться → задвоєна сума (бек `addLine`/`createLine` без dedup створює новий рядок на кожен POST). **Сигнал:** у `handleCreate`/`handleSave` є `createdInvoiceRef`-guard на шапці, АЛЕ line-POST-loop бере всі рядки з форми і НЕ звіряється з жодним ref «уже збережено»; коментар у loop типу «видаляємо зі state після успіху» БЕЗ фактичного коду, що прибирає рядок зі state/ref (мутація локального `remaining.shift()` НЕ рахується — форма незмінна). Особливо: відповідь POST нового рядка відкидається (`await apiFetch(...)` без захоплення `id`) → на ретраї рядок усе ще без `id` → знову у фільтрі `.filter(l => !l.id)`. **Фікс:** `postedLineKeysRef: Set<string>` (стабільний `_key` per-line: nextKey() при load/append/flush) — loop пропускає рядок, чий `_key` уже у сеті, і додає `_key` ПІСЛЯ успіху; скидати при open і після повного успіху. DELETE-шлях зазвичай уже коректний, якщо після кожного DELETE робиться `initialLineIdsRef.delete(id)` (тоді retry не 404-ить видалений). Grep-сигнал: `grep -rn "createdInvoiceRef\|createdIdRef" apps/web/src/components/ui/*Modal.tsx` → для кожної модалки перевірити, чи line-loop має per-row skip. Регресія-guard: mock reject 2-го line-POST → після повторного кліку рівно N успішних line-POST (не N+K), 1 POST шапки; **верифікувати дискримінацію: revert skip → FAIL (N+1 line-POST), fix → PASS**. Where else: усі multi-request submit-модалки з дочірніми рядками — Invoice/PurchaseOrder/StockDocument/WorkOrder, а також split-flow «create header → attach items».

<!-- T1.3-003 -->

- [ ] Timeline/gantt drag/resize: кожен px→decimal-hours converter clamp-ить результат у `[WINDOW_START, WINDOW_END]` ПЕРЕД побудовою `new Date(...).toISOString()` (інакше `endH>maxHour`/`startH<0` → `"24:30"`/`"-1:00"` → Invalid Date → RangeError у `toISOString()` → handler мовчки падає). Resize-гілка ОКРЕМО від draw-гілки — draw зазвичай clamp-ить через `pxToDecimalHours`, resize рахує delta і clamp-ить тільки проти протилежного краю

<!-- T1.3-004 -->

- [ ] Swallowed-fetch що годує **обов'язковий** контрол → MEDIUM (не LOW): якщо `.catch(() => {})`/`.catch(noop)` ховає помилку завантаження списку, який рендериться у `<Select required>` або гейтить `disabled={!state}` submit-кнопку — порожній список = назавжди заблокований workflow без feedback. Фікс: `errorState` + inline `<p>` під контролом

<!-- T1.3-005 -->

- [ ] **Swallowed-fetch у read-only panel мапиться у empty-state (Bug #414):** будь-який `<*Panel/>` viewer (`LinkedDocumentsPanel`, `HistoryPanel`, `AuditLogPanel`, `RelatedDocsList`) що має `.catch((e) => setData(emptyShape))` (замість `setError`) → backend помилка 500/network drop рендериться так само як справжній empty state (`"немає документів"`). Користувач думає що даних просто немає — приймає рішення на основі цієї хибної інформації (наприклад «створимо рахунок, бо немає активного»; backend насправді впав і відповідний invoice існує). Severity MEDIUM (UX false reassurance). Grep: `grep -rn "\.catch.*=>" apps/web/src/components/ui apps/web/src/app --include="*.tsx" -A 2 | grep -B 1 "setData\|setItems\|setX\|setList"` → для кожного match перевірити чи render має `if (error) return <ErrorBanner/>`. Фікс: окремий `error` state + Retry-кнопка (bumps local `retryKey` у useEffect deps).

<!-- T1.3-006 -->

- [ ] **FE canX status-whitelist симетричний з backend X_STATUSES (Bug #401):** для КОЖНОГО `const canShare/canEdit/canDelete/canReserve = [...].includes(currentStatus)` у `apps/web/src/components/ui/*.tsx` знайти відповідну backend константу `(SHAREABLE|EDITABLE|DELETABLE|RESERVATION_ACTIVE)_STATUSES`. Backend = єдине джерело правди (security validation). Якщо FE масив ⊂ BE → MEDIUM (silent UX-обмеження); FE масив ⊃ BE → HIGH (UI обіцяє кнопку, click → 400). Регресія-гард: contract spec кейс на кожен статус з BE масиву → 200; статус поза масивом → 400

<!-- T1.3-007 -->

- [ ] Мертвий стан після inline→shared-component рефактору: коли inline-патерн (dropdown/picker/search) замінюють на shared-компонент (`SearchPickerModal` тощо), старі `useState`/`useCallback`/`useRef` лишаються «сиротами». Ознака: setter викликається ТІЛЬКИ в reset-ефекті (`if (!open) setX('')`), а value НІКОЛИ не читається у JSX; handler (`searchX`) визначено але не викликано. `tsc` без `noUnusedLocals` мовчить. Видалити повністю (включно з cleanup-ефектом orphaned `timeoutRef`)

<!-- T1.3-008 -->

- [ ] **Next.js App Router convention-файли — точна сигнатура (Bug #206):** `app/**/error.tsx` має приймати `{ error: Error & { digest?: string }; reset: () => void }` — bare `Error` валідний у tsc але блокує майбутній моніторинг (Sentry/Datadog) що читає `error.digest`. Перевіряти сигнатуру кожного нового error.tsx проти Next.js docs (`https://nextjs.org/docs/app/api-reference/file-conventions/error`). Аналогічно для `layout.tsx` (`{ children, params }`), `page.tsx` (`{ params, searchParams }`), `loading.tsx` (no props). Grep: `grep -rn "error.*:\s*Error[^&]" apps/web/src/app --include="error.tsx"` — кожен match без `digest` = Bug

<!-- T1.3-009 -->

- [ ] **Decorative SVG/icon без `aria-hidden="true"` (Bug #207):** SVG-іконки що дублюють semantic-сигнал поряд (warning-icon біля заголовка "Помилка", info-icon біля banner-тексту) → `aria-hidden="true"` обов'язково, інакше screen-reader озвучує "image" перед текстом. Іконки-кнопки без тексту → `aria-label` (вже у §1.7). Іконки з текстом-аналогом поряд → `aria-hidden="true"`

<!-- T1.3-010 -->

- [ ] **App Router convention-файли з інтерактивом (`useEffect`/`onClick`/`'use client'`) → парний `*.test.tsx` (Bug #208):** `error.tsx`/`not-found.tsx`/кастомний `global-error.tsx` потребують компонент-тестів. Шаблон: `apps/web/src/app/__tests__/error.test.tsx` — heading render, error.message render, fallback при empty, reset callback клік, navigate link/button, console.error effect, type-regression test (digest support), aria-hidden SVG. `loading.tsx` без логіки skip

<!-- T1.3-011 -->

- [ ] **FormData upload через `apiFetch` замість `apiMultipartFetch` (Bug #197) → CRITICAL**: `apiFetch` ЖОРСТКО додає `Content-Type: application/json` до КОЖНОГО запиту → коли тіло — `FormData`, browser НЕ може автоматично виставити правильний `multipart/form-data; boundary=...`. Сервер отримує binary FormData з JSON content-type → `fastify-multipart` кидає `the request is not multipart` → upload завжди валиться 400/406. **Фіча повністю мертва у проді.** Grep: `grep -rn "apiFetch\b.*body:\s*\(fd\|formData\|new FormData\)" apps/web/src --include="*.tsx"` — кожен match замінити на `apiMultipartFetch(path, formData)` (БЕЗ ручного `method: POST` — функція сама POST). Особливо при додаванні нової upload-фічі: «нагуглив схожий аплоад» → `apiFetch` looks similar → CRITICAL регресія

<!-- T1.3-012 -->

- [ ] **React Query cross-resource invalidation audit (Bug #210-#212, повторено у #590):** для КОЖНОГО `await apiFetch(/X/:id/Y, { method: 'POST'|'PATCH'|'DELETE' })` у migrated page **АБО** для КОЖНОГО `useMutation` hook у `apps/web/src/hooks/api/use*.ts` → прочитати **серверний** controller+service цього endpoint і знайти всі side-effect updates на ІНШИХ resource-ах: (1) `inventory.createMovement(...)` → invalidate `inventoryKeys.all`; (2) `workOrders.transition(...)` → invalidate `workOrdersKeys.all`; (3) `settlements.createTransaction(...)` → invalidate `counterpartiesKeys.all` (якщо list показує balance); (4) `priceHistory.create(...)` + `good.update({ salePrice })` → invalidate `inventoryKeys.all` / `goodsKeys.all`. Same-resource invalidation (own-keys.all) — звичайна; cross-resource — невидимий gap бо клієнт не знає що endpoint мутує сторонній resource. Не покладатись на `staleTime=30s` — користувач може мати другий tab з відповідним list-view або переходити швидше за staleTime. **Особливо ризикова категорія — FSM confirm-like мутації (`use<X>Confirm`/`use<X>Complete`/`use<X>Approve`/`use<X>Issue`) що триггерять `settlements.createTransaction(PAYMENT|CHARGE|CREDIT_NOTE|REFUND|PREPAYMENT)` у $transaction** — без `counterpartiesKeys.all` invalidate CRM balance застаріває до 30s. Sanity-grep: `grep -rln "createTransaction" apps/api/src/modules/*/*.service.ts` → для кожного service-метода знайти всі FE-хуки що його триггерять (`grep -rn "endpoint-path" apps/web/src/hooks/api`) → у кожному хуку `.onSuccess` перевірити `counterpartiesKeys.all`. Reference-fix: `useCreatePayment` (useInvoices.ts, Bug #245), `useConfirmSupplierPayment` (useSupplierPayments.ts, Bug #590). Grep: `grep -B2 -A5 "method: 'POST'\|method: 'PATCH'\|method: 'DELETE'" apps/web/src/app/<migrated-page>` → кожен endpoint pair-check проти `apps/api/src/modules/<resource>/<resource>.service.ts`. Severity: MEDIUM коли впливає на бізнес-метрику (залишки/ціни); HIGH коли впливає на balance/фінансовий-стан і user приймає рішення на його основі (продовжити оплату/не продовжити); LOW коли лише UX (new row не з'являється у list до router.back)

<!-- T1.3-013 -->

- [ ] **Same-data-другий-namespace invalidation gap: dashboard/summary-віджет читає окремий query-namespace, який мутація ресурсу НЕ чіпає (Bug #718):** відрізняється від cross-resource (#210/#590 — той про СЕРВЕРНІ side-effects на іншому ресурсі). Тут той САМИЙ ресурс матеріалізується у ДРУГЕ дерево query-ключів на іншій сторінці/віджеті — типово дашборд/summary/badge-count, що свідомо тримає власний namespace (`dashboardKeys.*`, `<x>SummaryKeys.*`, `notificationsKeys.count`), щоб TopShell-prefetch/SSE-stream керували ним незалежно. Мутація ресурсу робить `invalidateQueries({queryKey: <x>Keys.all})` і вважає справу закритою — але дашборд-віджет під `dashboardKeys.<widget>()` лишається стале до staleTime (і TopShell route-prefetch `/dashboard` часто НЕ перелічує цей віджет → навіть навігація на дашборд його не рефрешить). **Найгостріше — коли віджет фільтрує за станом, який мутація змінює** (expiring читає `claimedAt=null` → claim мусить прибрати рядок; low-stock badge → writeoff; unpaid-count → payment): stale-віджет показує вже-неактуальний рядок як актуальний. Grep: `grep -rn "dashboardKeys\.\|SummaryKeys\.\|Keys\.count\b" apps/web/src/hooks/api` → для кожного summary/widget-ключа знайти ресурс, який його наповнює, і перевірити що КОЖНА мутація того ресурсу (`use<X>Create/Claim/Complete/Cancel` у `use*.ts`) інвалідує І `<x>Keys.all` І цей widget-ключ. Reference-fix: `invalidateWarrantyAffected(qc)` (cache-invalidation.ts) інвалідує `warrantiesKeys.all` + `dashboardKeys.expiringWarranties()`; дзеркалить `invalidateStockAffected`/`invalidateBalanceAffected` (обидва вже кидають `dashboardKeys.all`). Fix-pattern: cross-namespace хелпер у `lib/cache-invalidation.ts`, обидві мутації кличуть його в `onSuccess`. Regression-guard: hook-тест зі spy на `client.invalidateQueries` → assert widget-ключ присутній (revert onSuccess до own-keys-only → fail). Severity MEDIUM (UX stale, до staleTime); HIGH якщо віджет гейтить фінансове рішення. **Де шукати ще:** low-stock badge (inventory writeoff/receipt), unpaid-invoices count (payment), upcoming-ТО (maintenance mutate), notification-count.

<!-- T1.3-014 -->

- [ ] **React Query migration completeness: mutation hooks експортовані але не використовуються (Bug #213):** після `feat(rq): migrate X` commits — grep usage `useXMutation`/`useDeleteX`/`useUpdateX` у `apps/web/src/app` (поза tests). Якщо count === 0 → migration зробила лише READ-path, WRITE-path лишається raw `apiFetch` + manual invalidate. Це **не runtime-bug**, але: (1) bundle bloat; (2) misleading commit-message; (3) maintenance burden (invalidation у двох місцях). Severity LOW; фікс: задокументувати у MemoryManual як known-state АБО видалити hooks; full migration = окремий sprint

<!-- T1.3-015 -->

- [ ] **React Query custom hook без `*.test.tsx` (Bug #214):** новий `apps/web/src/hooks/api/use*.ts` з `useQuery`/`useMutation` потребує парний `*.test.tsx`. Тести покривають: (1) queryKey factory ізоляція (різні фільтри → різні ключі); (2) enabled-gate (`employee=null` → no fetch); (3) URLSearchParams build (кожне опціональне поле → відповідний URL param АБО відсутній якщо false-y); (4) signal abort (apiFetch отримує signal). Шаблон: `useWorkOrders.test.tsx`. Mock `apiFetch` + `useAuth`. Не використовувати реальний `QueryClientProvider` — створити свіжий `QueryClient` per-test з `retry: false`. Без цих тестів — silent URL param drift (як 3d5136d repairCategory regression) пройде CI зеленим

<!-- T1.3-016 -->

- [ ] **Token-guard debouncer: early-return гілка інкрементує reqId (Bug #396):** для КОЖНОГО хука з `reqIdRef`/`requestIdRef`/`tokenRef` (last-fetch-wins pattern) — переконатись що ВСІ гілки `check()`/`run()`/`load()` що змінюють стан (включно з early-return на невалідних параметрах: `!startAt || endAt<=startAt`) бамптять `reqIdRef.current++` ПЕРЕД `setX(null)`. Інакше pending in-flight fetch розпочатий до невалідного зміни перезапише очищений стан (banner мигне з фальшивими даними). Grep: `grep -rn "reqIdRef\|requestIdRef\|tokenRef" apps/web/src --include="*.ts" --include="*.tsx" -l` → для кожного `check`/`run`/`load` метод знайти early-return з `setX(null)` без `reqIdRef.current++`. Регресія-гард тест: simulate in-flight via never-resolving Promise + trigger early-return + delayed resolve → assert state still null

<!-- T1.3-017 -->

- [ ] **Conflict-check endpoint: parent-context потребує `excludeParentId` (Bug #397):** для кожного `POST /X/check-conflicts|check-availability|check-overlap` що має `excludeSelfId` — перевірити чи фронт викликає його з контексту "edit parent" (modal батьківської entity що має 1:N до self-entity). Приклад: WO modal → check-conflicts по slots (1 WO → N slots). Без `excludeParentWO Id` backend завжди знаходить власні slots цього WO → false positive banner при кожному відкритті уже-запланованого batch-parent. Grep usage: `grep -rn "check-conflicts\|checkConflict" apps/web/src --include="*.tsx" -l`; для кожного споживача — чи контекст modal = parent-entity (WO/RecurringEvent/PurchaseOrder)? Якщо так — потрібен симетричний `excludeParentId` field у DTO та фільтр у сервісі (обидва прапори незалежні, поєднуються). Тест: contract case на прокидання `excludeParentId` + 400 на не-UUID + `excludeParentId` deps у useEffect модалки

<!-- T1.3-018 -->

- [ ] **Read-only DTO degraded-form: contract drift (Bug #398):** будь-який service-метод що повертає `T[]` де `T = SharedResponseDto` (той самий тип що інші CRUD-методи) і має ЛОКАЛЬНИЙ mapper `toDtoSimple()`/`mapBriefly()`/`projectMinimal()` — потенційна латентна регресія. Optional поля у DTO компілюються БЕЗ enrichment → TS green → UI зараз тільки `.length` → майбутній рендер деталей отримає undefined у всьому масиві. Grep: `grep -rn "const toDto[A-Z]\w* = " apps/api/src/modules --include="*.service.ts" -A 2`. Фікс: видалити локальний mapper, використовувати `this.toDto(s)`; розширити CONFLICT_SELECT/SEARCH_SELECT щоб включити ті ж relations (counterparty/vehicle/parent). Якщо degraded shape потрібна для публічного endpoint — окремий type (`PublicXDto`) замість того ж загального

<!-- T1.3-019 -->

- [ ] **UoM display-vs-base mismatch на submit (Bug #231):** будь-який `<Select>` що дозволяє перемикати UoM з recalc display quantity (Krok 5 patten: `coefficient` + `unitId` + `unitShortName` у local lines state) ОБОВ'ЯЗКОВО має у submit-функції конвертувати display→base: `quantity: parseFloat(l.quantity) * (l.coefficient || 1)` і `price: parseFloat(l.price) / (l.coefficient || 1)`. Display-transition formula `newDisplay = oldDisplay * oldCoeff / newCoeff` зберігає інваріант між двома UoMs, АЛЕ submit потребує **окремої** конверсії до base. Якщо submit шле `parseFloat(l.quantity)` як-є → backend (що очікує base units) отримує display value → silent data corruption у stock movement / payable / applyPricing. Видно ЛИШЕ коли coefficient != 1; happy-path з default UoM (coeff=1) — без регресії. Grep: `grep -rnE "quantity:\s*parseFloat\(l\.quantity\)[^*]" apps/web/src/app --include="*.tsx" -B5 | grep -B5 "coefficient"` — кожен match без `* coeff`/`* (l.coefficient` = CRITICAL bug. Backend пара: `inventory.createMovement(quantity: l.quantity)` без UoM-conversion — підтвердження що quantity ОЧІКУЄТЬСЯ у base units. Severity: CRITICAL (release-blocker)

<!-- T1.3-020 -->

- [ ] **Local FE interface ↔ backend ResponseDto field-list symmetry (Bug #434):** для КОЖНОГО великого modal/page компонента (`CreateXModal`, `EditXModal`, `XDetailModal`, `app/(app)/<entity>/[id]/PageClient.tsx`) що оголошує **локальний** TypeScript-interface `<EntityDetail>`/`<EntitySummary>` (НЕ імпортує з `@sto/shared` чи backend DTO) — cross-check взаємно-зворотно проти backend `*.dto.ts` `ResponseDto`. Якщо backend DTO має `<field>?: <type>` АЛЕ FE-interface його пропускає → silent type-drift. tsc green (локальний interface незалежний). Симптом drift: **display** працює (бо backend повертає форматоване значення типу `unitShortName`), але **inline-edit/clone/duplicate** mappers хардкодять дефолт замість preserved value. Особливо помітно для FK з default-value у dropdown (`unitOfMeasureId: ''` показує "шт" замість реального `'kg'`). Grep: `git diff HEAD~N HEAD -- "apps/api/src/modules/**/*.dto.ts" | grep "^+.*?: " | grep -E "@ApiPropertyOptional"` → нові optional fields у backend → перевірити кожен у відповідних FE-interface. Альтернатива (long-term): експортувати interface у `packages/shared/src/types.ts` і використати з обох сторін. Регресія-guard: компонент-test `it('edit existing X зберігає <new field> з backend response')` (mock `apiFetch` з backend response що містить new field, відкрити inline-edit, асертити state включає field). Severity: MEDIUM (inline-edit drift); HIGH якщо submit-path записує hardcoded default замість preserved value.

<!-- T1.3-021 -->

- [ ] **Mass DTO field migration completeness — include audit (Bug #232):** додавання нового поля (`unitShortName`/`coefficient`) у `*.dto.ts` `LineResponseDto` + `toLineDto`-mapping без оновлення Prisma `include` queries → поле завжди undefined у API response. Розробник додав `select: { unitOfMeasure: { select: { shortName, coefficient } } }` у service X, забув у service Y. Grep: для кожного `unitShortName`/`coefficient`/інше нове DTO-поле — для кожного `prisma.X.findFirst/findMany/findFirstOrThrow/create/update` що повертається через `toLineDto`/`toDto` → перевірити що relevant `include` присутній. Pair-check: `grep -n "good?.unitOfMeasure" apps/api/src/modules/**/*.service.ts` (consumer) vs `grep -n "unitOfMeasure:" apps/api/src/modules/**/*.service.ts | grep -v ".dto.ts"` (producer/include). Якщо consumer-count > producer-count за модулем — bug. Severity: MEDIUM (data display, не runtime crash; але feature що додано саме для UX — мертвий)

<!-- T1.3-022 -->

- [ ] **Frontend hint обіцяє backend behavior якого немає (Bug #266):** для кожного UI-хінту що містить «буде (додано|застосовано|скопійовано|створено|нараховано|використано|враховано|оновлено)» / «автоматично (X|застосується|створиться|нарахується|спрацює)» / «після (створення|відкриття|збереження)» — знайти найближчу POST/PATCH-функцію + перевірити чи body передає поле що упроваджує обіцяну дію. Grep: `grep -rnE "буде (додано|застосовано|скопійовано|створено|нараховано|використано|враховано|оновлено)|автоматично" apps/web/src --include="*.tsx"`. Парний сигнал: `<Select>`/`<input>` поряд з хінтом — value не передається у submit body → bug. Severity HIGH (feature розрекламована як автоматична). Фікс: реалізувати backend integration АБО переписати hint чесно `"додайте вручну ... після створення"`

<!-- T1.3-023 -->

- [ ] **`useState(initializer)` з React Query error як initializer (Bug #278):** `const [error, setError] = useState(queryError instanceof Error ? queryError.message : '')` — **antipattern.** `useState`-initializer запускається ТІЛЬКИ на першому render. На першому render `queryError === undefined` (запит in-flight, не resolved) → `error` ініціалізується як `''`. Потім query завершується з error → `queryError` стає `Error` → але `error` state застиглий на `''`. UI не показує помилку. Подвійно небезпечно з `refetchInterval` — кожне poll-failure ховається. **Правильний паттерн:** derive `displayError` value на кожному render: `const displayError = error || (queryError instanceof Error ? queryError.message : '');`. Local `error` state лишається для manual mutations (post-action errors), `queryError` derive завжди актуальний. Grep: `grep -rn "useState(.*queryError\|useState(.*statusError\|useState(.*Error instanceof Error" apps/web/src/app --include="*.tsx"` — кожен match потребує перетворення у derived value. Severity: MEDIUM (silent failure mode для polling sync/dashboard widgets).

<!-- T1.3-024 -->

- [ ] **Prefetch queryKey ↔ page queryKey shape mismatch (Bug #281):** `qc.prefetchQuery({ queryKey: Xkeys.list({}), queryFn: ... })` у `TopShell` / nav-prefetch буде у різному cache slot ніж сторінка що читає через `useX({ page: 1, limit: 20, status: '', q: '', showDeleted: false, ... })`. Default first-mount state хука зазвичай має **повний об'єкт** з derived empty-string/false values, НЕ `{}`. TanStack hashFn виробляє різні хеші. Prefetched data зберігається у unused cache slot, сторінка робить SECOND fetch при mount. Net: bandwidth+API load без жодного perceived speedup. Grep: для кожного `prefetchQuery` у `TopShell`/nav-компонентах знайти споживача сторінки → перевірити що `Xkeys.list({...})` shape ІДЕНТИЧНА (всі ключі і значення). Severity: MEDIUM (фіча декларована як «instant nav» не працює).

<!-- T1.3-025 -->

- [ ] **Sub-resource default-flag mutation → parent-list staleness (Bug #226-#227):** для будь-якого sub-resource CRUD у modal-табі (`addX`/`setDefaultX`/`removeX` що викликають `/<parent>/:id/<sub>` ендпоінти) — pair-check проти backend service: чи endpoint виконує `prisma.<Parent>.update/updateMany({...})` (наприклад `Good.unitId` оновлюється коли default UoM змінюється)? Якщо так, success-handler frontend ОБОВ'ЯЗКОВО викликає `load()` для parent-table АБО invalidate `<parentKeys>.all`. Conditional: `addX` тільки коли `isFirst === true` (зчитати з backend → у response `created.isDefault`); `setDefaultX` завжди; `removeX` тільки якщо видаляли default (capture `wasDefault` перед DELETE). **Auto-promote next-default:** коли backend `removeX` логіка пише `findFirst({orderBy:createdAt asc}) + update({isDefault:true})` (наприклад `removeUoM` у `goods.service.ts`), оптимістичний `setModalXs(prev => prev.filter(...))` у клієнті НЕВІРНИЙ — replace optimistic filter на `refreshXs(parentId)` (race-guarded через існуючий reqRef). Grep: `grep -rn "apiFetch.*method:.*'POST\|PATCH\|DELETE'" apps/web/src/app --include="*.tsx" | grep -E "/uoms|/barcodes|/categories|/tax-rates|/warranties|/contacts|/services"` — pair-check проти backend. Severity: MEDIUM коли стале значення впливає на бізнес-сприйняття; HIGH коли стале значення гейтить наступну дію

<!-- T1.3-026 -->

- [ ] **Filter pill chicken-and-egg для soft-delete UI (Bug #295):** будь-який toggle/filter-pill що відкриває **єдиний шлях** до архівних/прихованих даних (`Архів`/`Видалені`/`Корзина`) — його видимість НЕ МОЖЕ залежати від `derivedCount > 0` де count обчислюється з даних, видимих ТІЛЬКИ після toggle. Сценарій: initial state `showHidden=false` → API повертає лише видимі → `hiddenCount=0` → кнопка `{hiddenCount > 0 || showHidden ? <Toggle/> : null}` НЕ рендериться → користувач не має способу побачити архів → soft-delete фіча недосяжна. Grep: `grep -rnE "(deleted|archived|hidden|removed)Count\s*>\s*0\s*\|\|" apps/web/src/app --include="*.tsx"` — кожен match де count обчислюється з відфільтрованого списку = bug. Фікс: toggle завжди видимий, count показувати ТІЛЬКИ коли `showHidden=true` (бо у `false` mode count завжди 0 за визначенням). Severity: CRITICAL (feature недосяжна без power-user URL hack)

<!-- T1.3-027 -->

- [ ] **AbortController у `useEffect` для filter-toggle race (Bug #301):** будь-який `useEffect(() => { load() }, [filterState])` де `filterState` toggle-able і `load()` робить `apiFetch` — потребує `AbortController` у cleanup. Без нього: швидке перемикання filter → попередній fetch не cancelled → resolve order non-deterministic → last setUnits(...) wins, який може суперечити поточному UI mode (stale state shown for current filter). Grep: `grep -rn "useEffect" apps/web/src/app --include="*.tsx" -A 5 | grep -B1 "load\(\)\|apiFetch" | grep -v "AbortController\|signal"` — кожен match без AbortController при наявності залежності від toggle/filter state = bug. Severity: MEDIUM

<!-- T1.3-028 -->

- [ ] **In-flight guard для async-кнопок без overlay-блокування (Bug #303):** будь-яка `<Button onClick={() => action(id)}>` де `action` робить async POST/PATCH/DELETE і немає `disabled` prop тримати `inFlightIds` Set state. Без нього: користувач клікає 5 разів швидко → 5 паралельних POST → перший успіх, 2nd-5th повертають 404/409 (ресурс уже змінено) → setError shows стається помилка хоча перший успіх. Особливо при операціях що змінюють стан рядка (delete/restore/approve/cancel) — наступні reqs після першого побачать новий стан і обуряться. Грубий tip-off: відсутність `setRestoringIds`/`processingIds`/`busyIds` state у компоненті який має destructive/state-changing button-actions. Severity: MEDIUM (UX flash false errors)

<!-- T1.3-029 -->

- [ ] **Input-mask wrapper re-extracts digits from formatted prefix (Bug #369):** для КОЖНОГО mask-wrapper у `apps/web/src/components/ui/` (`PhoneInput`, майбутні `CardNumberInput`/`IBANInput`/`VinInput`/`EDRPOUInput`) що мутирує `e.target.value` напряму у onChange — функція форматування ОБОВ'ЯЗКОВО стрипає **фіксований локований prefix** маски (`+38 (` для phone, `UA` для IBAN, etc.) з raw string ПЕРЕД digit extraction. Інакше при ітеративному типінгу `e.target.value` повертає ВЕСЬ formatted string з власним prefix → `replace(/\D/g, '')` витягує prefix digits РАЗОМ з user input → country/prefix code акумулюється в subscriber portion. **One-shot paste happy-path** (`+380501234567` в порожнє поле) працює бо немає префіксу у raw. **Iterative typing fails** silently — користувач вводить `380501234567` посимвольно і отримує `+38 (380) 501-23-45` замість `+38 (050) 123-45-67`. Grep: `grep -rn "e\.target\.value\s*=\s*" apps/web/src/components/ui --include="*.tsx"` + `grep -rnE "function (apply|format)[A-Z]" apps/web/src/components/ui --include="*.tsx" -A 10`. Регресія-guard: `it('iterative typing matches one-shot paste')` + `it('idempotency applyMask(applyMask(x)) === applyMask(x)')`. Severity: HIGH (silent data corruption — невалідний номер у БД, backend приймає бо 10 цифр).

<!-- T1.3-030 -->

- [ ] **Toggle-state UI desync: highlight/cursor не gated на enabled-flag (Bugs #310-#311):** додавання toggle-component (`DetailPanelToggle`, `useDetailPanel`, `FilterToggle`, `CompactModeToggle`) що керує boolean state, але ефекти toggle (highlight рядка `bg-secondary`/`bg-primary/5`, `cursor-pointer`, hover-effects) застосовуються на основі іншої state-змінної (`selectedX?.id === item.id`, `expandedRows.has(id)`) **БЕЗ** gate на toggle-state → після `toggle()` → `enabled=false`, але `selectedX` залишається non-null → класи рендеряться, action недоступна, UX desync. Grep: `grep -rnE "selected[A-Z][a-zA-Z]*\?.id\s*===\s*[a-z]+\.id\s*&&\s*'bg-" apps/web/src/app --include="*.tsx" | grep -v "detailPanel\.enabled\|panel\.enabled\|enabled &&"` — кожен match без enabled-gate. Парний grep для cursor: `grep -rnE "'group cursor-pointer'|className=\\\`group cursor-pointer" apps/web/src/app --include="\*.tsx"`. Фікс: додати `&& detailPanel.enabled`до КОЖНОГО affordance class (cursor + highlight + hover). Альтернатива:`useEffect(() => { if (!detailPanel.enabled) setSelectedX(null) }, [detailPanel.enabled])` у consumer-page. Симетрія: якщо одне gated → друге теж має бути gated; асиметрія = bug. Severity: MEDIUM для stale highlight; LOW для cursor-only

<!-- T1.3-031 -->

- [ ] **Dead `/X/new` маршрут у keyboard shortcut / Command Palette (Bug #354):** будь-який `router.push('/<resource>/new')` у `apps/web/src/hooks/useGlobalShortcuts.ts` АБО `href: '/<resource>/new'` у `apps/web/src/lib/commands.ts` — перевірити що відповідна директорія `apps/web/src/app/<group>/<resource>/new/` ІСНУЄ. Якщо resource має create-flow через модалку (`<page.tsx>` → `setModal(true)`) і НЕ має окремої `/new` сторінки → `[id]` dynamic route ловить `'new'` як id → `apiFetch('/<resource>/new')` → 404/broken detail page. Grep для виявлення: `grep -rn "router\.push('/[^']*/new')\|href:\s*'/[^']*/new'" apps/web/src --include="*.ts" --include="*.tsx"` → для кожного match: `test -d apps/web/src/app/\(*\)/$(echo URL | cut -d/ -f2)/new && echo OK || echo DEAD`. Фікс-pattern: `?action=new` query param + `useSearchParams` listener у page.tsx + ОБОВ'ЯЗКОВО `<Suspense fallback={null}>` обгортка (Next.js static-export вимагає для `useSearchParams`). Severity HIGH (feature декларована, маршрут broken).

<!-- T1.3-032 -->

- [ ] **`usePaginatedList` queryKey shape ↔ `xKeys.list()` factory shape mismatch (Bug #355 — Bug #281 шаблон, глибинна варіація):** будь-який shared helper-hook (`usePaginatedList`, `useResourceList`, custom `useXXX`) що приймає `{ queryKey: 'X' }` option і будує `queryKey: [key, filters]` — ОБОВ'ЯЗКОВО має МАТЧИТИ shape парного factory. Стандарт `xKeys.list(filters)` = `[...xKeys.all, 'list', filters]` (3-element) → hook має `queryKey: [key, 'list', filters]`. Без `'list'` як другого елемента TopShell prefetch (що використовує factory) потрапляє у dead cache slot для ВСІХ ресурсів які споживають helper. Grep: `grep -rn "queryKey:\s*\[.*filters\]" apps/web/src/hooks/api/ --include="*.ts"` — кожен match без `'list'` як другого елемента та з парним `Keys.list()` factory у тому ж файлі = bug. Regression-guard: тест через `qc.getQueryCache().getAll()` + асерт `queryKey.toEqual([key, 'list', filters])`. Severity MEDIUM (silent — кожна nav робить FETCH вдруге, performance тільки). Виявляється ТІЛЬКИ якщо порівняти shape helper-hook vs factory shape — code review зазвичай пропускає.

<!-- T1.3-033 -->

- [ ] **TopShell prefetch payload-shape ↔ page first-mount filter object (Bug #356 — Bug #281 шаблон, sortBy/dateFrom defaults):** TopShell `prefetchQuery({ queryKey: xKeys.list({...}) })` має передавати ПОВНИЙ filter object що сторінка передає на first mount. Поля що часто пропускаються у prefetch: (а) `sortBy/sortDir` — додаються через `useSortState('createdAt', 'desc')` хук на сторінці; (б) `dateFrom/dateTo` — додаються через `useState(() => kyivToday())` initializer; (в) специфічні фільтри `employeeId`/`repairCategory`/`type` що сторінка передає як `undefined`. Кожен новий фільтр на сторінці потребує парного оновлення PREFETCH_MAP у `TopShell.tsx`. Grep: для кожного `prefetchQuery({ queryKey: xKeys.list({...}) })` у TopShell — знайти споживача сторінки + порівняти ВСІ keys filter object. Якщо count keys у TopShell < count keys у page-hook call → bug. Альтернатива (захищеніший паттерн): експортувати `defaultXFilters()` з hook-файлу і викликати ОБИДВІ сторони з неї. Regression-guard: integration тест через `qc.getQueryCache().getAll()` після TopShell mount + page mount → асерт `cache.length === 1` (один slot, не два). Severity MEDIUM (silent — prefetch не hit).

<!-- T1.3-034 -->

- [ ] **Imperative `.focus()`/`.scrollIntoView()`/`.select()` на conditionally-rendered ref у click-handler (Bug #386):** будь-який `xxxRef.current?.focus()` (або `.select()`, `.scrollIntoView()`, `.click()`) викликаний у click/event handler ТОГО Ж компонента — перевірити чи ref належить **умовно-рендереному** елементу (`{cond && <input ref={xxxRef}/>}` або `cond ? <input ref={xxxRef}/> : <span/>`). Якщо так і handler змінює state-умову яка контролює mount/unmount цього ref-елемента (наприклад `setForm(f => ({...f, x: ''}))` → display='' → input mounted) — `?.focus()` ВИКОНУЄТЬСЯ ДО React commit → ref still null → optional-chaining ховає → focus loss. Фікс: обгорнути у `requestAnimationFrame(() => xxxRef.current?.focus())` АБО використати declarative `useEffect([cond])` що ставить focus коли cond flip-нулась. Grep: `grep -rnE "[a-zA-Z]Ref\.current\?\.(focus|select|scrollIntoView|click)" apps/web/src/components/ui --include="*.tsx" -B 3` → для кожного match перевірити чи ref-елемент рендериться умовно. Severity LOW (UX-дрібниця) до HIGH (для `.scrollIntoView` у list-modal — модал виглядає ламаним). Регресія-guard: component-test `await user.click(clearBtn); expect(input).toHaveFocus();`.

<!-- T1.3-035 -->

- [ ] **Non-type-aware name/required guard рахує значення УМОВНО-ПРИХОВАНОГО поля як валідне (Bug #739):** будь-яка форма що ПРИХОВУЄ поля залежно від дискримінатора (`{f.type !== 'SUPPLIER' && <FirstNameInput/>}`, `mode==='X' && ...`, `category==='Y' ? ...`) АЛЕ валідує «є хоч якась назва/значення» незалежним від того ж дискримінатора guard-ом (`companyName || firstName || lastName`) — приховане поле лишає ненульове значення у стані форми (напр. лишок після перемикання типу), guard рахує його як валідне → submit проходить → у БД сутність де «назва» = поле недоступне для перегляду/редагування у цьому UI. Кнопка `disabled={!hasName(form)}` та submit-guard обидва хибно-зелені. Grep: `grep -rnE "f\.type !== |mode === |=== 'SUPPLIER'|&& <.*Input" apps/web/src/components/ui/*Form.tsx *Modal.tsx` → для кожного умовно-рендереного input перевірити чи його значення входить у name/required-guard БЕЗ звірки з тим самим дискримінатором. **Обидва шари:** frontend guard (`validate*`/`hasName`) І backend cross-field guard (`hasCounterpartyName`) мають бути type-aware — сирий API-виклик оминає FE. При editable-дискримінаторі (type тепер PATCH-able): backend merged-guard МУСИТЬ брати ЕФЕКТИВНИЙ (пост-PATCH) type (`dto.type ?? existing.type`), інакше зміна X→Y за старим типом. Fix: винести type-aware guard у спільний компонент (єдине джерело), reuse у модалці+DetailPage+backend. Регресія (mutation-verified): FE-тест «SUPPLIER+приховане ім'я→валідація падає»; BE-spec «create/update SUPPLIER лише firstName→400», «CLIENT→SUPPLIER без companyName→400». Severity HIGH (тихе порушення бізнес-інваріанта «SUPPLIER має companyName» + осиротіле недоступне поле, масковане displayName-fallback). Де ще: будь-яка форма з type/mode/category-залежним прихованням полів + агрегатний required-guard (Counterparty, Good pricing-mode, Employee rate-scheme, WorkOrder vehicle-vs-anonymous). Деталі: «Накопичені підходи» 2026-09-13 (Bug #739).

<!-- T1.3-036 -->

- [ ] **Sequential FE mutation chain without rollback on later-step failure (Bug #404):** будь-яка async UI-функція що робить **2+ послідовних** `apiFetch(/X/, {method:'POST'})` де крок 1 змінює state-A (FSM transition / create-related-resource), а крок 2 змінює state-B (create-invoice / charge-payment / send-notification) — потребує rollback крок-1 у catch коли крок-2 провалюється. Сценарій: `await transition(WO, INVOICED); await createInvoice(WO);` — якщо invoice POST throws (validation, network, race), WO застряг у INVOICED без рахунку → FSM-інваріант "INVOICED = invoice exists" порушений. Pattern: захопити `originalStatus` ПЕРЕД step 1, прапор `transitionedHere=false`, після успіху step 1 → `transitionedHere=true`. У catch (поза branch що очікувано-успішний як conflict-409): `if (transitionedHere) try { await transition(WO, originalStatus) } catch {/* warn */}`. Альтернатива (бажана): атомарний backend endpoint що робить обидва steps у `$transaction`. Grep: `grep -rnE "await apiFetch\(.*transition.*\);" apps/web/src --include="*.tsx" -A 5` — для кожного match перевірити чи наступний await є мутацією і чи catch робить rollback. Severity HIGH (порушує business invariant). Регресія-guard: vitest mock step1→200, step2→500 → assert наступний viкlik transition→originalStatus.

<!-- T1.3-037 -->

- [ ] **Inline ad-hoc modal/dialog без використання shared `<Modal>` (Bug #408):** будь-який `<div className="fixed inset-0 z-[XX] flex items-center justify-center bg-black/50">` всередині `apps/web/src/components/ui/*.tsx` або `apps/web/src/app/**/*.tsx` що НЕ обгорнутий у shared `<Modal>` — потенційний пропуск modal affordances. Перевірити: (а) `onKeyDown` listener для ESC що закриває; (б) `onClick` на overlay + `e.stopPropagation()` на inner div; (в) `autoFocus` на головну кнопку (або focus trap логіка); (г) `role="dialog" aria-modal aria-labelledby` (часто фіксовано sto-review). Хоча shared `<Modal>` має все це вбудовано, інлайн-копії повторюють виключно макет і обходять shared behaviors. Grep: `grep -rnE "fixed inset-0 z-\[\d+\].*bg-black/50" apps/web/src --include="*.tsx" -A 2` → для кожного match перевірити: чи `onKeyDown` на wrapper? Чи `onClick` на overlay? Чи `autoFocus`? Якщо ні — bug. Парне: важливо guard `!isLoading` щоб не закрити dialog під час in-flight action. Severity MEDIUM (a11y + UX, не release-blocker). Регресія-guard: vitest `userEvent.keyboard('{Escape}')` закриває.

<!-- T1.3-038 -->

- [ ] **Hardcoded `0`/`false`/`null` у side-channel mutation що дублює canonical create (Bug #406):** будь-який `tx.<Model>.create({ data: { vatRate: 0, ... } })` або similar copy-from-source mutation де canonical create-метод (`addLine`/`addX`/`createX`) використовує `dto.vatRate ?? <DEFAULT>` АБО читає `<DEFAULT>` з OrganisationSettings — копія повинна використати ТЕ САМЕ дефолтне значення. Сценарій (Bug #406): `addLine` дефолтить `vatRate=20`; `refreshFromWorkOrder` (alternate endpoint) hardcode-ить `vatRate: 0` → totalVat завжди 0 → ПДВ-облік ламається. Інші risk-spots: `discountPercent: 0`, `currencyCode: 'UAH'`, `paymentDays: 14`, `warrantyDays: 0`. Grep для виявлення: спочатку знайти canonical defaults (`grep -rnE "vatRate:\s*dto\.vatRate\s*\?\?\s*\d+" apps/api/src/modules --include="*.service.ts"`), потім alternate mutations у тому ж модулі (`grep -rnE "vatRate:\s*0\b|currencyCode:\s*'UAH'" apps/api/src/modules --include="*.service.ts"`) → mismatch = bug. Pattern fix: extract `const DEFAULT_VAT = 20` constant у service (або читати з OrganisationSettings), використати у обох. Severity HIGH для фінансових полів (ПДВ/discount/currency). Парне з Bug #360 (auto-create child ignores parent settings inheritance).

<!-- T1.3-039 -->

- [ ] **`useState` guard у async handler з pending `await` між set і guard-read (Bug #430):** будь-який `handleClose`/`handleCancel`/`handleDismiss`/`handleEscape` що читає React state (`saving`, `loading`, `transitioning`, `submitting`) у тілі — race-prone якщо парний async handler робить `setX(true)` → `await externalCall()`. React batching: state-flush НЕ відбувається до завершення event handler; pending `await` тримає handler open → handleClose v1 з closure `state=false` живий → guard обходиться → modal закривається на pending POST → orphan data. Grep: `grep -rnE "if \((saving|loading|transitioning|submitting)\)\s*return" apps/web/src/components --include="*.tsx" | grep -v "Ref\.current"` — кожен match читає state замість ref. Cross-check: `grep -rnE "set(Saving|Loading|Transitioning|Submitting)\(true\)" apps/web/src/components --include="*.tsx" -A 3` → знайти парний `await apiFetch\|await fetch` — якщо є, race-window CONFIRMED. Фікс-pattern: двошарова state — `useState` для render (disabled-props/spinners) + `useRef` для guard-read у async paths. Wrapper-сетер `setXBoth(v)` оновлює обидва. Guard у handleClose читає **виключно** з ref. Регресія-guard vitest: pending Promise mock (`new Promise(resolve => { resolveFn = resolve; })`) → click submit → keyboard Escape → assert onClose NOT called. Severity: HIGH (data-integrity: orphan rows, silent failed POSTs)

<!-- T1.3-040 -->

- [ ] **`vi.mock(...)` зі shared lib НЕ оновлений після refactor-extract (Bug #429):** будь-який `refactor(simplify|extract)` commit що додає нові exports у shared lib (`apps/web/src/lib/*.ts`, `@/hooks/*`, `@sto/shared`) і модифікує компонент щоб імпортувати їх — ОБОВ'ЯЗКОВО перевірити кожний test що мокає той же модуль. Grep: `git diff HEAD~N HEAD -- "apps/web/src/lib/*.ts" "apps/web/src/hooks/*.ts" | grep "^+export"` → для кожного нового export `<X>`: `grep -rln "vi.mock\(['\"]@/lib/<libName>['\"]" apps/web/src --include="*.test.tsx"` → для кожного матчу перевірити чи містить `<X>:` у returned object → якщо ні → stale mock. **Симптом runtime:** тест fail'ить за НЕ ПОВ'ЯЗАНИМ assert (наприклад спостережувана state assertion), а не за "missing export" — бо exception ловиться у `try/catch` у компоненті, `finally` нормалізує state. DEBUG-перевірка: тимчасові `console.log` у компоненті `try/catch/finally` блоки → у логах `[catch] Error: No "X" export is defined on the "@/lib/Y" mock`. Фікс: додати pass-through stub для нового export (identity-mapping `(v) => v` достатньо якщо тест не залежить від DST/Intl-поведінки). Альтернатива (preferable): `vi.mock(..., async () => { const actual = await vi.importActual(...); return { ...actual, override: stub }; })` — only override what test controls. Severity: HIGH (release-blocker, ховає інші регресії). Парний шаблон з Bug #430: stale mock ховав race-window 10+ commit-ів — після фіксу mock, real bug випливає назовні.

<!-- T1.3-041 -->

- [ ] **Behavior-change fix + stale regression-guard який асертить СТАРУ (виправлену) поведінку (Bug #648):** коли fix змінює що робить handler на певну подію (race-фікс: Enter тепер ФЛАШИТЬ debounce замість тихо ігнорувати; guard-move: умова переїхала нижче нової гілки) — ОБОВ'ЯЗКОВО перечитати ВСІ парні `*.test.tsx` що покривають цей handler. Ризик: існуючий тест досі асертить ДО-фіксну поведінку («scanSubmit НЕ викликається», «onSelect НЕ спрацьовує») і **проходить лише за async-таймінгом** — новий flush `.then()` резолвиться ПІСЛЯ синхронної асерції, тому на момент `expect(...).not.toHaveBeenCalled()` сет-стейт ще не стався. **Сигнал-детектор:** `Warning: An update to <Component> inside a test was not wrapped in act(...)` у тесті що асертить _відсутність_ дії — майже завжди означає що late async setState втікає повз синхронну асерцію = тест закріплює прибраний баг як «правильну» поведінку. Grep: `git diff <range> -- 'apps/web/src/components/**/*.tsx' | grep -E "^\+.*(clearTimeout|debounceRef|timeoutRef).*null"` (сигнал зміни async-контролю) → для кожного зачепленого компонента: `grep -rln "<Component>" apps/web/src/**/__tests__/*.test.tsx` → перечитати кожен тест з `.not.toHaveBeenCalled()`/`НЕ викликається` на подію яку фікс тепер обробляє. **Фікс:** видалити stale тест (він шкідливий — хибно-зелений guard приховує регресії самого фіксу); замінити на дискримінуючі тести НОВОЇ поведінки з `flushMicrotasks()` helper (`await act(async () => { await Promise.resolve(); await Promise.resolve(); })`) щоб коректно дочекатися flush-promise під fake timers. **ОБОВ'ЯЗКОВО довести дискримінацію:** revert flush-гілки → нові тести падають. Severity: MEDIUM (test-integrity — хибно-зелений guard гірший за відсутній: приховує майбутню регресію фіксу і документує баг як правило). Where else: будь-який picker/combobox/autocomplete з debounce+Enter (`search-picker-modal`, `search-combobox`, `GoodPickerModal`), будь-який `refactor`/`fix(review)` що чіпає `setTimeout`/`clearTimeout`/AbortController у обробнику події.

<!-- T1.3-042 -->

- [ ] **`setX(value)` викликається, але `x` не читається у JSX (Bug #497, sub-patern Bug #160):** на відміну від класичного dead-state (setter не викликається І value не читається — обидві сторони мертві), цей варіант **гірший**: setter ВИКЛИКАЄТЬСЯ під час async-операцій (`apiFetch`/`mutateAsync`), state перерендерить компонент, але value НІКОЛИ не зчитується у JSX → user не бачить loading-spinner/disabled-state/error-banner під час operation. На відміну від dead state — тут є performance impact (extra renders) + UX gap. Grep: `grep -rnE "useState[<(](bool|number|null|string)" apps/web/src/app --include="*.tsx" -A 5` → для кожного state-name взяти grep по файлу: `grep -nE "\b<name>\b" $file` — якщо є тільки декларація + setter calls але **немає** читання `{<name> && ...}`/`disabled={<name>}`/`loading={<name>}` у JSX → bug. Найчастіше: `detailLoading`/`loadingId`/`saving` після refactor що видалив conditional render. Severity MEDIUM (silent UX). Фікс: ЛИБО видалити state (якщо feature не потрібна), ЛИБО додати render-time consumption (loading-button, spinner, disabled-row). Особливо ризиковано коли state описує per-row tracking — `detailLoadingId: string | null` дозволяє per-row loading-state на action-кнопках.

<!-- T1.3-043 -->

- [ ] **`mutateAsync()` у inline click-handler без try/catch — silent failure (Bug #499):** TanStack Query mutation hook без `useMutation({onError})` АБО без global `MutationCache.onError` у `QueryClientProvider` config → `await mutateAsync` throw перериває handler. Якщо handler має `toast.success` ПІСЛЯ await — success тост не показується, але також НЕ показується error тост. Користувач клікнув "Видалити" → нічого не відбулось → бачить що рядок все ще там → плутанина. Grep: `grep -rnE "await\s+\w+\.mutateAsync\(" apps/web/src/app --include="*.tsx" -B 1 -A 2` — для кожного match перевірити: (а) `try/catch` обгортка; АБО (б) hook має `useMutation({onError: ...})`; АБО (в) `MutationCache.onError` глобально. Якщо жодного з трьох — bug. Cross-check: `grep -rn "MutationCache\|mutationCache:" apps/web/src` — якщо взагалі немає global onError, КОЖЕН inline mutateAsync без try/catch = bug. Severity MEDIUM (silent failure, user confusion). Фікс-pattern inline: `try { await mut.mutateAsync(); toast.success } catch (e) { toast.error(e.message) }`. Альтернативний фікс (preferable): додати `onError` у сам hook — спрацює для ВСІХ callers. Регресія-guard: vitest mock mutation з `mockRejectedValue` → click button → assert `toast.error` called.

<!-- T1.3-044 -->

- [ ] **Dead state cleanup у paired файлах після review (Bug #496, paired with Bug #341):** коли review-fix commit ВИДАЛЯЄ dead state з одного файлу (наприклад `selectDoc`/`toggleSelectDoc` у stock-documents), часто паралельний файл (`purchase-orders/page.tsx`, `invoices/page.tsx`) має **той самий патерн** — `useState<X | null>(null)` + setter тільки до `null` + ніколи non-null. Grep: для кожного `useState<\w+\s*\|\s*null>` у `apps/web/src/app/(app)/**/page.tsx`: підрахувати кількість `setName(<value>)` де value НЕ `null` → якщо 0 → dead state. Pair-check: якщо review-fix щойно видалив dead state з одного `<entity>/page.tsx` → пройти ВСІ інші list-pages (`grep -rln "DetailPanel\|<entity-name>Panel" apps/web/src/app/(app)`) і перевірити. Severity HIGH якщо state годує панель/модал що рендериться у JSX (feature мертва). Регресія-guard: vitest snapshot тест на JSX → щоб видалення DetailPanel не пройшло як silent regression.

<!-- T1.3-045 -->

- [ ] **URL deep-link writer без парного reader (Bug #596):** будь-який `router.push('/<page>?<param>=<value>')` де таргет-сторінка НЕ має `searchParams.get('<param>')` handler → deep-link мертвий (кнопка перекидає у голий список без візуальної відмітки/дії). Класика: `/supplier-payments/[id]` пушить `?highlight=<poId>` а `/purchase-orders/page.tsx` не читає → 0 UX-ефекту. Grep-команда: для кожного writer `grep -rnE "router\.(push|replace)\(\`?[/'\"]<page>[^)]_\?[a-z]+=" apps/web/src --include="_.tsx"`— витягти`<param>`name, потім`grep -n "searchParams.get\('<param>'\)" apps/web/src/app/\*\*/<page>/page.tsx`. Якщо 0 matches → broken deep-link. Fix pattern: (а) reader додає `useEffect(() => { const v = searchParams.get(<param>); if (v && ...валідно) { setState(v); params.delete(<param>); router.replace... } }, [])` — ідемпотентний, mount-only (свідомо БЕЗ deps щоб refresh не спамив дію); (б) якщо feature непотрібна — просто прибрати param у writer. Severity: LOW (broken UX-feature, не data loss); MEDIUM якщо feature розрекламована tooltip'ом/label'ом («відкрити картку X» → нічого). Where else: будь-який pair сторінок з cross-linking (`/counterparties/[id]`↔`/work-orders`, `/vehicles/[id]`↔`/work-orders`, `/invoices/[id]`↔`/counterparties`).

<!-- T1.3-046 -->

- [ ] **Review-fix completeness audit для крос-файлових патернів (Bug #341):** будь-який review-fix commit `fix(review): replace X with Y` що чіпає **N файлів** (наприклад заміна `.catch(() => {})` на `console.warn`) — після кожного такого commit пройти **ВЕСЬ codebase** на той самий патерн і переконатись що review знайшов УСІ файли. Grep-команда має бути така ж яка вживалась у review, але БЕЗ filter по changed-files. Типові пропуски: (а) сторінки `[id]/PageClient.tsx` коли review працював зі сторінкою у root (`/X/page.tsx`); (б) tabbed-content (`*Tab.tsx`) поза основним route файлом; (в) sub-components всередині той самий сторінки; (г) shared hooks/utilities у `apps/web/src/hooks` чи `lib`. Парний сигнал у git log: `git log --oneline | grep "fix(review)" | head -3` — для останнього review-fix-commit взяти grep-паттерн з нього (наприклад `\.catch(() => {})`) і виконати `grep -rn "<pattern>" apps/web/src --include="*.tsx" --include="*.ts" | grep -v <вже-виправлені>` → нові match = upskipped review (BUG нової tester-сесії). Виключення з cleanup: легітимні випадки документуються у самому місці (toast-double-protection, optional PWA SW, fire-and-forget telemetry) — тестер відрізняє за наявністю парного user-feedback каналу (toast/setError/console.warn вище у фукнції). Severity: успадковує severity оригінального review-fix bug-у. Grep шаблон: `git show --stat <last-review-commit> -- '*.tsx' '*.ts' | awk '/^ /{print $1}'` — список файлів review-fix; для кожного знайденого згодом match → перевірити чи серед них. Якщо ні → bug.

<!-- T1.3-047 -->

- [ ] **Хардкоджений label службової/обчисленої колонки колізує з користувацьким полем даних тієї ж назви (Bug #626):** будь-яка динамічна таблиця-конструктор (Report Builder, pivot, будь-який `cols.map(c => <th>{c.label}</th>)`) що додає ПОРУЧ службову колонку з **хардкодженим label-літералом** (`<th>Кількість</th>`, `<th>Всього</th>`, `<th>Разом</th>`) — перевірити чи цей літерал може збігтися з `label` користувацького поля даних, яке юзер має право вибрати у ту ж таблицю. Сценарій: merge-count колонка має назву «Кількість», а поле даних `quantity` у 6+ сутностей реєстру теж має label «Кількість» → сценарій «Товар + Кількість» рендерить ДВІ сусідні колонки «Кількість» з різним сенсом (сума vs лічильник). Aggregate-колонки НЕ страждають (мають префікс Σ/сер./мін./макс.). Grep: `grep -rnE "<th[^>]*>\s*(Кількість|Всього|Разом|Сума|Ціна)\s*<" apps/web/src/app --include="*.tsx"` → для кожного хардкод-літерала перевірити чи існує registry-поле з тим же label поряд у тій же таблиці (`grep -n "label: '<той-же-текст>'" apps/api/src/modules/*/registry*.ts`). Fix: службовій колонці дати унікальну назву що НЕ збігається з жодним полем даних (merge-count → «Склеєно»); АБО зробити label умовним за режимом (`{hasGroups ? 'Кількість' : 'Склеєно'}` — grouped=розмір групи node.count, flat-merge=скільки склеєно). Severity MEDIUM (дані коректні, вирівнювання коректне, але дублювання назв вводить в оману — особливо у головному сценарії фічі). Виявляється ЛИШЕ живою eyes-on перевіркою (§5.4) — colspan-вирівнювання (що перевіряє review) при цьому цілком коректне. Де шукати ще: будь-яка pivot/matrix-таблиця де юзер вибирає колонки + движок домішує обчислені (count/subtotal/rank) з фіксованими назвами.

<!-- T1.3-048 -->

- [ ] **Застарілий коментар після інверсії доменного арифм. оператора `/`↔`*` у ІНШОМУ шарі (Bug #737):** commit що інвертує семантику множника/дільника (coefficient `qty/coeff`→`qty*coeff`, rate, VAT-дільник, знижка) править арифметичні САЙТИ + backend-коментарі, але лишає паралельні коментарі-обґрунтування guard-ів у frontend/mobile/shared зі старою семантикою («divide-by-zero», «Infinity», «дільник»). Guard часто ще коректний → tsc/тести/review зелені, брехливий лише коментар → вводить в оману майбутнього розробника money/stock-конверсії. Grep ПІСЛЯ будь-якого коміту-інверсії: `grep -rn "divisor\|divide-by-zero\|Infinity\|дільник\|/ *coeff\|qty */ *co" apps packages --include="*.ts" --include="*.tsx" | grep -iE "coeff|qty_base|base" | grep -iv "множник\|multiplier\|\* *coeff"` → кожен збіг у шарі поза diff коміту = кандидат-застарілий. Крос-шаровий фокус: backend-формулу оновлено → перевір frontend guard-и того ж поля. Fix: переписати коментар під нову семантику, guard не чіпати якщо коректний для обох; переконатись що guard дійсно валідний під нову формулу (множник 0 обнуляє кількість → `coeff<=0` доречний з іншої причини). Severity LOW (коментар-only; MEDIUM якщо застарілий коментар «виправдовує» тепер-НЕкоректний guard — вже логічний баг). Де ще: будь-яка інверсія оператора з наміром продубльованим у 2+ шарах: coefficient (fixed), currency rate, VAT `/1.2`↔`*0.2`, знижка `price*(1-d)`↔`price-price*d`, half-away-rounding напрям. Деталі: «Накопичені підходи» 2026-09-13.

<!-- T1.3-049 -->

- [ ] **Клавіатурний обробник (Escape/Enter) на ОДНОМУ елементі складеного віджета (Bug #783):** попап/календар/дропдаун має кілька фокусованих елементів (поле, кнопка-іконка, пункти всередині попапа). `onKeyDown` лише на `<input>` покриває один шлях; якщо попап відкрито кнопкою або фокус перейшов усередину, Escape йде до `<Modal>` (слухач на `document`) і закриває форму. Компонентний тест із React-батьком (`<div onKeyDown>`) цього не ловить — модалка слухає нативно. Кандидати:

Пояснення до детектора (перенесено з переліку §1.3):

Кожен рядок — поле на сторінці-списку (поза вікном), інакше `useEscapeLayer(active, onEscape, scopeRef?)`: у вікні `onKeyDown` з Escape не спрацює (стек зупиняє подію в capture). Власний `keydown` на document і `key === 'Escape'` поза списком `ALLOWED_REACT_ESCAPE` ловить сторож `escape-layers.census.test.ts`. Браузер — КОЖЕН спосіб відкрити попап (фокус у полі / клік / Tab усередину): Escape → закрито лише попап.

<!-- T1.3-050 -->

- [ ] **Новий спосіб ЗАКРИТИ віджет створює стан, з якого старий спосіб ВІДКРИТИ не працює (Bug #784):** відкриття лише на `onFocus` трималось на тому, що кожне закриття забирало фокус (клік поза компонентом). Додали закриття клавішею → фокус лишився в полі → повторний клік не дає `focus`, попап не відкривається. Після додавання будь-якого нового переходу «відкрито→закрито» пройти всі способи відкрити з НОВОГО стану.

<!-- T1.3-051 -->

- [x] **Закрито 2026-10-21 стеком шарів Escape: пікер — `Modal`, верхній шар; проп `pickerOpenRef` прибрано. Історія нижче.**
- **Спільні поля з необов'язковим пропом-прапорцем «вкладене відкрито» (Bug #861):** поля рознесення (`IncomingAllocationFields`, `OutgoingAllocationFields`) приймають `pickerOpenRef?` і ставлять його, відкриваючи пікер; власник-вікно має передати ref і не закриватись, поки він `true` (docs/GOTCHAS.md 2026-10-12). Необов'язковий проп — нове вікно-власник легко його пропускає: після винесення полів у спільний компонент його отримало лише одне з трьох вікон, і у двох інших Escape у пікері закривав саме вікно. Детектор: `for c in $(grep -rl "pickerOpenRef?:" apps/web/src/components/ui); do n=$(basename $c .tsx); grep -rl "<$n" apps/web/src --include=*.tsx | grep -v __tests__ | xargs grep -L "pickerOpenRef="; done`. Наживо: у КОЖНОМУ вікні-власнику відкрити кожен пікер → Escape → лишається одне вікно. Тест: справжній `Modal` у вікні, `fireEvent.keyDown(document, {key:'Escape'})` при відкритому пікері → `onClose` не викликано (стуб пікера теж підходить — слухач вікна однаково отримує подію).

<!-- T1.3-052 -->

- [ ] **Правило сумісності двох полів стоїть лише на зміні ОДНОГО з них (Bug #863):** «сума більша за залишок обраного рахунку — скинути рахунок» висіло на `onChange` суми; рахунок, обраний ПІСЛЯ більшої суми, проходив до кроку підтвердження («буде проведено оплату на 301 ₴») і відмови сервера. Сигнал: обробник `onChange` поля A читає стан поля B і скидає B, а при виборі B (пікер, select) перевірки A немає. Наживо: обидва порядки вводу для кожної пари «сума ↔ документ із залишком», «валюта ↔ каса», «дата ↔ період». Фікс: перевірка ще й під час відправки (помилка під полем), а не лише скидання на зміні. Grep: `grep -rnE "onAmountChange|amount > .*[Rr]emaining" apps/web/src/components --include=*.tsx`.

<!-- T1.3-053 -->

- [ ] **`Promise.allSettled` у збереженні документа без розбору результатів (Bug #869):** паралельні DELETE рядків картки «ізолювали відмови», але результат не читався — список «видалених» очищався, картка закривалась, а рядок лишався на сервері. Безпечно це лише поки сервер майже не відмовляє; нове правило на сервері (сума не нижча за сплачене) робить відмову звичайною. Детектор: `grep -rn "await Promise.allSettled" apps/web/src --include=*.tsx | grep -v "const \|= await"` — результат не присвоєно. Наживо: правило, що змушує DELETE відмовити (оплата, статус), → «Зберегти» → картка відкрита, текст відмови, повтор шле той самий DELETE. Фікс: відхилені лишаються в черзі, перша відмова — `throw`.

<!-- T1.3-054 -->

- [ ] **Фільтр за одним кодом, а сімейство ширше (Bug #870):** вікно оплати наряду ховало `monobank_qr`, а setup створює ще `privat24_qr` і `liqpay_qr` — вони проходили й реєстрували оплату без QR. Сигнал: `filter(m => m.code !== CONST)` поруч із правилом про КЛАС («QR лише для рахунку»). Детектор: `grep -rnE "code !== [A-Z_]+_CODE|code !== '[a-z0-9_]+'" apps/web/src --include=*.tsx`, звірити з тим, що сідить `setup.service.ts` / `seed.ts`. Наживо — перелік способів у вікні на базі після setup, не на мінімальному seed.

<!-- T1.3-055 -->

- [ ] **Блок часової сітки рахується від справжнього часу без обмеження вікном (Bug #875):** `left = (startH - windowStart) / total`, `width = (endH - startH) / total` без `Math.max/min` до `[windowStart, windowEnd]`. Запис 06:00–09:00 при годинах 08–18 отримав `left: -20%` і ліг на колонку підйомника — назву й «N год з M» не видно; запис після закриття розширює рядок. Такий запис буває: години змінили після запису, запис через API/онлайн-запис. Це дзеркало `T1.3-003` (px→час), але для рендеру (час→px). Детектор: `grep -rnE "left = \(\(\w+ - windowStart\)" apps/web/src/app` — поруч має бути обмеження вікном. Наживо: запис через API на 06:00–09:00 і на 17:00–20:00, скриншот колонки підйомника; запис цілком поза годинами має лишатися видимим (коротка позначка біля краю), а підказка — з справжнім часом.

<!-- T1.3-056 -->

- [ ] **Позначка «поза переліком / недоступний» рахується проти ще НЕ отриманого переліку (Bug #880):** `ExecutorSelect` вважав збереженого виконавця «(недоступний)», щойно `!employees.some(e => e.id === value)`, а до відповіді `/employees` (порожній кеш вкладки) перелік порожній — активний механік отримував позначку й червоне пояснення «оберіть іншого»; після збою запиту — назавжди. Двійник-взірець (`CalendarMechanicField`) мав гілку «ще вантажиться» (`!!items && !inList`), копія її загубила. Детектор: `grep -rnE "!\w+\.some\(\w+ => \w+\.id === value\)" apps/web/src/components apps/web/src/app --include=*.tsx` — поруч має бути прапорець «перелік отримано» (`items !== null`, `loaded`). Наживо: порожній `cache:*` вкладки + `page.route` із затримкою 6 с на перелік → відкрити редагування збереженого значення: до відповіді — назва без позначки, після — позначка лише для справді відсутнього. Тест: відкладений `Promise` переліку, перевірка до і після `resolve`.

<!-- T1.3-057 -->

- [ ] Картка/форма редагування до відповіді `GET /:id` і ПІСЛЯ НЕВДАЛОГО завантаження: типовий стан форми («чернетка», «не видалено») не має давати дій (Bug #844). Наживо `page.route` → 500 і `abort('internetdisconnected')` на запит документа: у картці лише текст помилки й «Закрити», без «Зберегти» і переходів статусу. Детектор: `grep -n "useState<.*>('DRAFT')" apps/web/src/components/ui/*Modal.tsx` — поруч має бути прапорець «завантажено саме цей id».

<!-- T1.3-058 -->

- [ ] Таблиця з довільним текстом користувача (примітка, причина, коментар до 500 символів): одне «слово» без пробілів (посилання, номер) розтягує `<table>` на свою ширину, і суми ВСІХ рядків ідуть за горизонтальну прокрутку (Bug #855). Наживо: 500 × «Ж» → `table.scrollWidth` проти `clientWidth` контейнера. Фікс — `wrap-anywhere` на комірці (`break-words` не зменшує min-content і таблицю не рятує)

<!-- T1.3-059 -->

- [ ] **Форма лишається відкритою над записом, який змінила ІНША форма поверх неї (Bug #884):** форма запису календаря відкриває картку наряду; збереження картки переносить запис на сервері (BR-WO-020), вид перечитується (`notifyCalendarChanged` / `refreshView` «не закриваючи форму»), а поля форми — зі знімка на момент відкриття. «Оновити» шле старий час і повертає запис, розводячи його з документом-власником. Детектор: колбек «перечитати вид, не закриваючи форму» (`grep -rn "не закриваючи форму\|onUpdated={.*refresh" apps/web/src/app --include=*.ts*`) — чи звіряє він відкриту форму з перечитаним записом. Наживо: відкрити запис → з його форми відкрити документ-власник → змінити дати → зберегти → значення форми мають стати збереженими; запис переїхав чи перестворений — форма закривається. Фікс: прапорець «змінено поверх форми» + звірка після перечитування (змінились серверні поля → взяти їх; запису немає → закрити; без змін — не чіпати незбережені правки).

<!-- T1.3-060 -->

- [ ] Спільний компонент стану (смуга помилки, порожній стан) розкладено по екранах НЕ скрізь однаково: є на додаткових режимах вкладки, а типовий режим лишився зі старим банером і порожнім станом поруч (Bug #823); або стоїть без `onRetry` там, де основна кнопка вдруге нічого не шле (Bug #824). Наживо: перехопити 500 на КОЖНОМУ запиті КОЖНОГО режиму вкладки, звірити «смуга + Повторити + без порожнього стану + після відновлення зникає». Grep: `grep -rn "<ListLoadError" apps/web/src/app | grep -v onRetry`

<!-- T1.3-061 -->

- [ ] **Кількість у БАЗОВИХ одиницях підписана одиницею РЯДКА (Bug #886):** сервер рахує нестачу/резерв у базових одиницях (`кількість × коефіцієнт`), а клієнт підписує `unitShortName` рядка документа: рядок «1.5 Пак» (Пак = 4 шт) → «Бракує 6 Пак». Детектор: `grep -rn "unitShortName" apps/web/src --include=*.tsx` поруч із `shortage|reserved|received|fmtQty(` — звідки одиниця? Має бути базова одиниця товару з відповіді (`goodUnit`), не одиниця рядка. Наживо: товар із двома одиницями (базова + упаковка), рядок в упаковках дробовою кількістю. Супутнє: значення поля за замовчуванням із Float (`String(x)`) — округлити до епсилону кількостей.

<!-- T1.3-062 -->

- [ ] **Deep-link `?open=` читається лише при монтуванні, а нова вкладка тієї ж сторінки навігує на цей самий маршрут (Bug #889):** «Управління купівлями» на сторінці «Купівля» → номер замовлення → `router.push('/purchase-orders?open=<id>')` — App Router не перемонтовує сторінку, ефект `useEffect(…, [])` не повторюється: вкладка перемикається, картка не відкривається (після F5 — так). Детектор: `grep -rn "eslint-disable-next-line react-hooks/exhaustive-deps" -B3 apps/web/src/app --include=page.tsx | grep -n "get('open\|deep-link"` + `grep -rn "router.push(`/<маршрут сторінки>?open=" apps/web/src/lib/linked-nav.ts` — чи є посилання на цей маршрут ізсередини самої сторінки. Фікс: залежності ефекту — значення самих параметрів (`open`, `openReturn`); оброблений параметр прибирати з URL.

<!-- T1.3-063 -->

- [ ] **Перевірка стала жорсткою (сервер — 400), а попередження форми лишилось «порадою»:** текст «Можна зберегти попри це» і перевірка лише в режимі редагування, хоча відмова тепер і при створенні (Bug #882, #883). Наживо: зайняти ресурс записом, відкрити форму створення й редагування — попередження і відповідь сервера мають збігатися. `grep -rnE "попри це|anyway|!isEditMode \|\|" apps/web/src --include=*.tsx --include=*.json`

<!-- T1.3-064 -->

- [ ] **Розрахунок на неповних асинхронних даних без позначки (Bug #893):** «Підібрати автоматично» свідомо не чекає запитів у RETRYING («немає зв'язку — повтор о HH:MM») і рахує розподіл з отриманих пропозицій — але не казав, що частина постачальників не відповіла: «найдешевше» виглядало остаточним. Детектор: умова завершення очікування (`searchActive`, `isDone`, `every(r => …)`) виключає якийсь статус (`RETRYING`, `FAILED`) — тоді в UI має бути позначка про ці записи. `grep -rnE "status === '(QUEUED|RUNNING)'" apps/web/src --include=*.tsx`. Наживо: зупинити зовнішній сервіс, відкрити діалог — позначка «не відповіли: …».

<!-- T1.3-065 -->

- [ ] **Меню / палітра / посилання → 403 (Bug #899, #900).** Пункт меню / команда палітри / номер документа іншого розділу без ролей, а сторінка має `useRequireAuth([...])`: роль бачить посилання і йде на 403 (Bug #899, #900). Наживо — меню й палітра під КОЖНОЮ роллю; статично — `lib/__tests__/nav-page-roles.test.ts`, посилання — через `canOpenRoute(href, role)`

<!-- T1.3-066 -->

- [ ] **Прапорець скидання кешу рахується зі стану форми ПІСЛЯ зміни (Bug #904):** `onSaved({ workOrderChanged: !!form.workOrderId })` — у формі наряд відкріпили «×» (чи видалили запис), поле порожнє, кеш нарядів не скидався, хоча наряд утратив запис календаря (лічильник у списку). Детектор: `grep -rnE "Changed: .*!!form\.\w+Id" apps/web/src` і `onDeleted` без опцій поруч. Правильно: зв'язок на момент ВІДКРИТТЯ форми АБО після зміни. Наживо: список → календар → відкріпити → назад у список: лічильник має перечитатись.

<!-- T1.3-067 -->

- [ ] **Текст із назвою пов'язаного об'єкта («за підйомником «{{lift}}»») для випадку, коли об'єкта немає (запис без підйомника, наряд без підйомника) → «» (Bug #908):** Наживо: та сама дія над рядком з порожнім FK. `grep -rnE "«\{\{\w+\}\}»" apps/web/src/i18n/locales/uk` — для кожного ключа знайти виклик і гілку без значення

<!-- T1.3-068 -->

- [ ] Поле з власним текстом (`inputText` поруч із `value`) відхиляє ввід мовчки, але лишає його на екрані: показане ≠ застосоване (Bug #815). Наживо у відборі «З / По»: ввести межу, що суперечить іншій, потім виправити другу — порівняти поля з query-рядком запиту. Grep: `grep -rnL "onBlur" $(grep -rlE "setInputText|setRawText" apps/web/src/components)`

<!-- T1.3-069 -->

- [ ] **Дія показана, а бекенд її відхилить (Bug #913, #914):** (1) «Зняти резерв» показано за `reservedQty > 0`, а на «Виконано» резерв уже списано — поле лишилось як історія (свідоме рішення), і кнопка вела на 400 `nothingToRelease`. Умова показу дії має брати стан, у якому бекенд її приймає (статус батька: `workOrderStatus` є в DTO), а не поле-історію. (2) Номер замовлення для приймальні — кнопка `nav.toPurchaseOrder`, хоча картки замовлення вона не має: `canOpenRoute('/purchase-orders')` дає true, бо сторінку їй відкрито вкладкою «Управління купівлями». Перевірка за маршрутом не ловить роль, якій сторінку відкрито частково — звіряти з ролями картки (`DOCUMENT_ROLES` сторінки, `@Roles` на `GET /…/:id`). Детектор: `grep -rn "nav.to\w*(" apps/web/src/app --include=*.tsx` у вкладках, які бачать ролі без доступу до цільового документа; кнопки дій з умовою лише на кількість. Наживо: КОЖНОЮ роллю вкладки клікнути кожне посилання на документ і кожну дію на рядку закритого батька.

<!-- T1.3-070 -->

- [ ] Бекенд змінив правило округлення суми (сума округлених рядків) — preview у формі лишився на сирих добутках (Bug #811). Наживо: 0,3 × 111,11 ×3 + 0,7 × 199,99 і 0,3 × 100,05 — підсумок і рядки форми проти збережених тоталів. Grep: `grep -rnE "\+= *[a-z]+ \* [a-z]+;|\([a-z]+ \* [a-z]+\)\.toFixed" apps/web/src/components`

<!-- T1.3-071 -->

- [ ] Картка з табличною частиною, яка зберігається кількома запитами: `save()` шле POST новим і DELETE видаленим — а ЗМІНЕНИМ збереженим? Наживо змінити кількість наявного рядка, зберегти, звірити SELECT-ом і список запитів (Bug #837). `grep -n "filter(.* => !.*\.id)" apps/web/src/components/ui/*Modal.tsx` — поруч має бути шлях для рядків з `id`

<!-- T1.3-072 -->

- [ ] Фіча робить ресурс X «єдиним місцем» (каса для готівки): перелічити ВСІ мутації поза сторінкою X, що його рухають (оплата з рахунку, із замовлення, зарплата), і наживо пройти «X → дія деінде → назад у X меню»: залишок і список мають бути новими (Bug #848). `grep -rn "staleTime" apps/web/src/hooks/api` — довгий `staleTime` на X робить пропуск видимим на хвилини

<!-- T1.3-073 -->

- [ ] Картку відкриває ширше коло ролей, ніж має право на дію в ній: кнопка («Оплатити») без гейту за роллю відкриває порожню форму й сипле 403 (Bug #851). Під тимчасовим акаунтом КОЖНОЇ ролі сторінки натиснути кожну кнопку картки; звірити `@Roles` маршруту дії з умовою показу кнопки

<!-- T1.3-074 -->

- [ ] **Попап-меню в картці без Escape (Bug #924, #925):** у картці наряду меню статусу (`statusMenuOpen`) і «Зберегти як» (`saveAsOpen`) мали лише закриття кліком поза ними; Escape ішов до `<Modal>` і закривав картку. Детектор `T1.3-049` шукає файли, де Escape обробляється «не там», а тут Escape немає зовсім. Детектор: `grep -rnE "\{[a-zA-Z]*(Menu|As|Dropdown|Popover)Open && " apps/web/src/components/ui apps/web/src/app --include=*.tsx | grep -v __tests__` → у файлі має бути `useEscapeLayer(<той стан>` . Стан меню, винесений у хук (`useWorkOrderActions`), не скидається разом зі станом картки при відкритті — меню розгорнуте в наступній картці. Наживо: відкрити меню → Escape → картка на місці; відкрити меню → закрити картку → відкрити знову. Фікс: `useEscapeLayer(open, close)` + скидання в ефекті відкриття картки.

<!-- T1.3-075 -->

- [x] **Закрито 2026-10-21 стеком шарів Escape (`lib/escape-layers`, `useEscapeLayer`): вкладений `Modal` — верхній шар, прапорці й `releaseNestedOpen` прибрано, сторож `escape-layers.census.test.ts`. Історія нижче.**
- **Вікно рендерить іншу картку поруч зі своїм `<Modal>` без прапорця (Bug #927, #930; клас Bug #861/#923):** «Додати запчастину» → «Відкрити картку» товару, «Редагування товару» → картка постачальника. Обидва `<Modal>` слухають Escape на `document`; власник не знає, що зверху інше вікно, і закривається (зі зміненим — питає), а Escape верхньої картки в браузері ГУБИТЬСЯ: ререндер власника дає нову стрілку `onClose` → `Modal` перевішує слухача під час тієї ж події (знятий слухач не викликається). jsdom цього не відтворює, але тест «Escape → власник не питає / не закривається» без фіксу червоний. Детектор: `grep -rlE "<(GoodEditModal|CounterpartyEditModal|[A-Z][a-zA-Z]*PickerModal)" apps/web/src --include=*.tsx | grep -v __tests__ | xargs grep -lE "<Modal" | xargs grep -LE "releaseNestedOpen|OpenRef"`. Фікс: `xOpenRef` = true при відкритті, `releaseNestedOpen(ref)` при закритті, `if (ref.current) return;` першим рядком `handleClose`.

<!-- T1.3-076 -->

- [ ] **Вкладена картка відкривається ПІСЛЯ запиту (Bug #935):** «Відкрити картку» спершу `await apiFetch(…)`, потім `setXOpen(true)`. Поки запит у дорозі, картка ще не шар Escape: Escape (і ×, клік поза вікном) закриває вікно-власника, а картка, що приходить слідом, відкривається сиротою над списком чи над «Є незбережені зміни». Стек шарів цього не ловить — шару ще немає. Детектор: `grep -rnE "set[A-Za-z]*(Detail|Card)[A-Za-z]*Open\(true\)" apps/web/src --include=*.tsx | grep -v __tests__` → у функції перед ним `await`, а не `openAfterLoad(load, show)` з `usePendingOpen(open)`. Наживо: клік «Відкрити картку» і одразу Escape — вікно лишається, картка не з'являється. Фікс: `const openAfterLoad = usePendingOpen(open)` (завантаження — шар Escape, скасування при закритті власника).

<!-- T1.3-077 -->

- [ ] **Повторний вибір того самого значення (Bug #936):** обробник вибору очищує залежне поле й чекає ефекту, що його заповнить (`warehouseId: ''` → автовибір складу після `stock-totals`). Ефект залежить від ідентифікатора (`goodId`) і даних, а не від факту вибору: той самий товар вдруге (вікно вибору, «Обрати») не міняє ні ключа, ні даних — ефект не перезапускається, поле лишається порожнім, ручний вибір втрачено. Детектор: `grep -rnE "set[A-Za-z]*\(p => \(\{ \.\.\.p, \.\.\.[a-zA-Z]+\([a-z]\), [a-zA-Z]+: ''" apps/web/src --include=*.tsx` → в обробнику має бути гілка «те саме значення — залежне поле не чіпати». Наживо: обрати → дочекатись автозаповнення → змінити вручну → обрати ТЕ САМЕ через вікно вибору. Фікс: ранній вихід для того самого значення (або лічильник вибору в ключі ефекту).

<!-- T1.3-078 -->

- [ ] **Рядок сітки: поле без легенди поруч із fieldset-ом із легендою (Bug #937):** «План» / «Факт» мають `<legend>` над підписами, «Підйомник» — лише підпис, і його поле стоїть на висоту легенди вище за поля дат; у вузькій колонці перенесений підпис («Дата та час завершення») зсуває поле нижче сусідніх. Наживо: `getBoundingClientRect().bottom` полів одного рядка на 1600 / 1280 / 900 (світла й темна) мають збігатися. Детектор: `grep -rn "<legend" apps/web/src --include=*.tsx` → сусід у тій самій сітці має `self-end`, а сітка полів — `items-end`. Фікс: притиснути до низу рядка (`md:self-end`, `items-end`), DOM і «підпис + поле під одним батьком» не міняти.

<!-- T1.3-079 -->

- [ ] **Кнопка закриття в обхід сторожа незбережених змін (Bug #938):** картка має `useDirtyForm` і `handleModalClose` (Escape, «×» питають «Є незбережені зміни»), але футерна «Закрити» (режим редагування) — `onClick={onClose}`: зміни, зокрема додані рядки, зникають мовчки. Тест на Escape зелений, бо кнопки не торкається. Детектор: у файлах із `confirmClose` — `for f in $(grep -rl "confirmClose" apps/web/src --include=*.tsx | grep -v __tests__); do grep -Hn "onClick={onClose}\|onClick={() => onClose()}" "$f"; done` → кожен хіт: кнопка мусить кликати той самий обробник, що й `Modal.onClose`. Наживо: змінити поле → «Закрити» в футері. Фікс: `onClick={() => void handleModalClose()}`; тест — зміни → кнопка → підтвердження, і контроль без змін.

<!-- T1.3-080 -->

- [ ] ISO-мітка часу з API порівнюється з київським «сьогодні» через `.slice(0, 10)` — це UTC-дата, перші 2–3 години доби випадають (Bug #812). Перевіряти наживо між 00:00 і 03:00 або тестом на `…T21:30Z`. Grep: `grep -rnE "At\??\.slice\(0, 10\) ===" apps/web/src`

<!-- T1.3-081 -->

- [ ] Поле пошуку без `maxLength`, а бекенд відхиляє довгий `q` (`@MaxLength` у query-DTO) → 400 і рядки попереднього пошуку під новим текстом (Bug #816). Наживо: вставити 150 символів. Grep: `grep -rn "MaxLength" apps/api/src/modules --include=*.dto.ts | grep -B3 " q?:"` проти `grep -rn "searchPlaceholder" apps/web/src/app -A3 | grep -c maxLength`

<!-- T1.3-082 -->

- [ ] **`onError` картинки правит DOM-стилі напряму (`e.currentTarget.style.display = 'none'`, `querySelector(...).style.display = 'flex'`), а показ керується пропом (Bug #952):** React не скидає стилів, яких не контролює, тож після зміни `src` (заміна логотипа/фото, інший запис у тій самій картці) нова картинка лишається прихованою, а заглушка — поверх неї, до перемонтування. Grep: `grep -rn "currentTarget.style.display" apps/web/src --include=*.tsx`. Перевірка наживо: зламаний URL → `onError` → заміна файла → `naturalWidth > 0`, але `display:none`. Fix: невдалу адресу — у стан (`failedSrc`), показ — `src && src !== failedSrc`. Тест: `fireEvent.error(img)` → заміна → нова картинка видима, заглушка схована. Severity LOW. Де ще: `EstimateClient` (логотип кошторису), фото в актах/дефектовці, аватари.

<!-- T1.3-083 -->

- [ ] **`Modal onSubmit` (Ctrl+Enter) кличе обробник повз `disabled` кнопки «Зберегти»: умова блокування лише на кнопці (Bug #954).** `grep -rn "onSubmit={() => void save" apps/web/src` → обробник сам перевіряє ту саму умову Фікс: `if (!ready || saving) return` на початку обробника; тест — Ctrl+Enter у заблокованому стані запиту не шле, контроль — у готовому шле.

<!-- T1.3-084 -->

- [ ] Дія в картці, що пише в базу без «Зберегти» (імпорт файла, перехід статусу, розцінка): після неї закрити картку хрестиком і звірити список і бокову панель із базою — картка перечитала себе, а сторінку не сповістила (Bug #838)

<!-- T1.3-085 -->

- [ ] **Вкладка керування довідником показує лічильник залежних записів (`vehicleCount`, «використано в N»), а список кешується під ТИМ САМИМ ключем, що й у формі вибору, з довгим `staleTime` (Bug #957):** форма завантажила довідник → користувач зберіг запис, що міняє лічильник (авто цієї марки) → клієнтська навігація у вкладку → цифра з кешу форми («0 авто»), хоча сервер (Redis скинуто) уже рахує 1. На цю цифру спираються рішення «видалити / злити». Детектор: `grep -n "staleTime" hooks/api/use<Довідник>.ts` + чи DTO списку має лічильник (`*Count`) + хто пише залежний ресурс (`grep -rn "apiFetch.*'/<ресурс>'" apps/web/src`) і чи скидає ключ довідника. Наживо — саме клієнтська навігація (меню), бо `page.goto` скидає кеш і баг ховає. Фікс: вкладка керування читає з `staleTime: 0` (перечитує при відкритті), форма лишає свій кеш; або скидання ключа після кожного запису залежного ресурсу — але таких місць багато (форма, картка, модалка контрагента, майстер), і планшет (sync) їх обходить.

<!-- T1.3-086 -->

- [ ] **Новий варіант discriminated-union / enum у бекенді, а write-форма його не будує (Bug #728).** Детектор:

```bash
# Bug #728: новий тип discriminated-union / enum доданий у backend Zod + read-модель + labels,
# але WRITE-форма (create/edit модалка) його НЕ підтримує → значення недоступне користувачу.
# Сигнал: backend `z.discriminatedUnion('type', [...])` / enum має N варіантів, а форма-білдер
# (buildRateScheme / buildX / EMPTY_FORM / <Select> опції) — менше.
# Крок 1: порахувати варіанти у backend union/enum:
grep -rnE "z\.literal\('|z\.enum\(\[" apps/api/src/modules --include="*.dto.ts" | grep -iE "type|scheme|kind|mode" | head -20
# Крок 2: для КОЖНОГО union/enum знайти write-форму (модалку) що його будує:
grep -rnE "build[A-Z][A-Za-z]*Scheme|EMPTY_FORM|rateType|===\s*'(percent_normo|per_normo_hour|fixed_plus_bonus)'" apps/web/src/components --include="*.tsx" | head -20
# Звірити: чи форма має гілку + input + label + edit-гідрацію для ВСІХ backend-варіантів?
# Пропущений варіант = HIGH (нова можливість фічі недоступна з UI; edit наявного губить тип).
# 4 місця мають бути оновлені разом: LABELS-мапа, EMPTY_FORM поле, edit-гідрація (читання rs.params.*),
# build-функція (гілка+валідація), JSX-input. Пропуск будь-якого = мовчазний write-path gap.
```

<!-- T1.3-087 -->

- [ ] **Проміжок (задача, відпустка, бронювання на кілька днів) розкладається по днях від ПОЧАТКУ з запобіжником «не більше N днів», а день/місяць вибирає з цього переліку (Bug #983):** запис, що почався раніше за N днів до видимого періоду, сервер віддає (проміжок перетинає період), а клієнт його не показує — у «Місяці» лише в N-й день, у «Дні» зовсім. Детектор: `grep -rnE "MAX_[A-Z_]*DAYS|days.length <" apps/web/src/app --include=*.ts*` і для кожного — чи обрізається проміжок межами видимого періоду ДО циклу. Наживо: запис на 4 місяці, відкрити поточний місяць і день у середині — порівняти кількість блоків із відповіддю API. Фікс: `days(range)` з `first = max(start, range.from)`, `last = min(end, range.to)`; день — період з одного дня. Запобіжник лишається, але вже на видимих днях.

<!-- T1.3-088 -->

- [ ] **Native select через `register()` (некерований), а одна з опцій рендериться за умовою від `watch()` — «збережений недоступний», «поза переліком» (Bug #985):** на першому рендері після `reset` значення форми ще старе, опції немає; `reset` ставить DOM-значення, якого серед опцій нема (`selectedIndex = -1`); опція з'являється рендером пізніше, а некерований select її не обирає — обов'язкове поле виглядає порожнім, хоча значення форми є. jsdom цього не відтворює (сам обирає), тож unit-тест має зсунути DOM-значення і перевірити, що поле його повертає. Детектор: `grep -rn "{...register(" apps/web/src --include=*.tsx -A0 | grep -i select` і в тому ж select — опція з умовою на `form.`/`watch`. Наживо: відкрити картку з таким значенням, коли перелік уже в кеші (перехід зі сторінки, що читає той самий ключ). Фікс: `value={form.field ?? ''}` поверх `register` (керований select) або умова опції без залежності від значення форми.

<!-- T1.3-089 -->

- [ ] **Клік-перегляд глобального стану (палітра, щільність, мова) застосовується одразу, а скасування — лише «Зберегти» (Bug #991):** пішли з вкладки без збереження — перегляд лишається на весь застосунок, а якщо сеттер ще й пише кеш (`localStorage` для скрипта `<head>`), то й на наступне відкриття. Хук-синхронізатор із сервером не виправляє, бо його дані не змінились. Детектор: `grep -rn "onClick={() => {" -A3 apps/web/src/app --include=*.tsx | grep -E "apply[A-Z]\w*\("` — у компоненті має бути повернення збереженого значення в cleanup розмонтування. Наживо: обрати без «Зберегти» → інша сторінка → перевірити CSS-змінну й кеш. Фікс: `savedRef` (з відповіді завантаження й збереження) + `useEffect(() => () => apply(savedRef.current), [])`.

<!-- T1.3-090 -->

- [ ] **Утиліта Tailwind 4 на елементі, якого стосується правило `globals.css` поза `@layer` (Bug #992):** звичайне правило сильніше за будь-яку утиліту (`@layer utilities`), тож `bg-*`/`p-*`/`text-*` на такому класі мовчки не діє — коміт «додав bg-surface» нічого не змінює. Детектор: класи з правилами в `globals.css` (`grep -nE "^\.[a-z-]+ ?\{" apps/web/src/app/globals.css`) проти утиліт тієї ж властивості на елементах із цим класом. Наживо: `getComputedStyle(el).backgroundColor` проти очікуваного токена. Фікс: правка в самому правилі (або перенести його в `@layer components`), а не ще одна утиліта.

<!-- T1.3-091 -->

- [ ] Список без пагінації: web не шле `limit`, а сервер має типову стелю → рядки мовчки зникають (Bug #849). Наживо створити на 5 рядків більше за стелю й порівняти число рядків із базою; має бути або все, або напис «показано N». `grep -rnE "take = |Math.min\(.*limit" apps/api/src/modules --include=*.service.ts`

<!-- T1.3-092 -->

- [ ] **Попап (меню «⋯», випадний список у порталі з `position: fixed`) закривається на будь-яку подію `scroll` (Bug #997):** подія `scroll` приходить асинхронно — у кадрі ПІСЛЯ самої прокрутки. Прокрутка, що підвела рядок до кліку (колесо, автопрокрутка Playwright `scrolling into view if needed`, фокус), доходить уже після відкриття й закриває щойно відкрите меню; у E2E — «пункт меню не знайдено» лише тоді, коли рядок біля краю контейнера (накопичені тестові дані зсувають його вниз), тобто flaky. Детектор: `grep -rnE "addEventListener\('scroll', *(close|onClose|\(\) => set\w+\(false\))" apps/web/src --include=*.tsx`. Наживо: кадри трейсу (`screencast/*.jpeg`) навколо кліку — меню є в одному кадрі й зникає в наступному без дії користувача. Фікс: запам'ятати `getBoundingClientRect()` кнопки при розміщенні; на `scroll` закривати лише якщо кнопка зрушила (> 1 px). Тест: мок `getBoundingClientRect` + `fireEvent.scroll` — і «не зрушила → відкрите», і «зрушила → закрите».

<!-- T1.3-096 -->

- [ ] Новий query-хук ПОХІДНИХ даних (історія/зведення, зібране з чужого ресурсу) зі `staleTime` > 0: перелічити ВСІ місця, що міняють джерело (сторінка без useMutation, модалки створення, інші пристрої), і пройти в браузері шлях «побачив → перейшов за посиланням із цього ж блоку → виправив → Назад». Якщо місць більше, ніж інвалідацій, — `staleTime: 0` (Bug #799)

<!-- T1.3-097 -->

- [ ] Запит із `signal` скасовано (закрили панель, вибрали інший рядок під час повільної відповіді): глобальні наслідки `catch` у клієнті API — індикатор «Офлайн», тост — не мають спрацьовувати на `AbortError` (Bug #839). Наживо: `page.route` із затримкою 4 с, клік по рядку й одразу повторний

<!-- T1.3-098 -->

- [ ] Хук періоду (день/місяць) тримає один масив до відповіді нового періоду, а новий споживач (зведення, лічильник) рахує його без фільтра датами — цифри минулого періоду під новим (Bug #988). Наживо: `page.route` із затримкою і «Наступний». Фікс — `{ key: from|to, items }`

<!-- T1.3-093 -->

- [ ] Попап `absolute left-full`/`right-full` з `max-w-[calc(100vw-…)]`: на 390 px з даними зміряти `rect.right` проти `innerWidth` — якір у меню телефону не біля краю (Bug #1003). `grep -rn "left-full\|right-full" apps/web/src/components --include=*.tsx`

<!-- T1.3-094 -->

- [ ] `<Select className="w-…">` поза flex-рядком: ширина йде на `<select>`, а стрілка — до краю обгортки, далеко від поля (Bug #1006). Ширина — на `div`-обгортці, поле `w-full`. `grep -rnE "<Select" -A8 apps/web/src/components | grep -E "className=\"[^\"]*w-[0-9]"`

<!-- T1.3-095 -->

- [ ] Сторінка з `useRequireAuth([ролі])`: запити — `enabled: isAuthorized`, не `!!employee` (редирект іде ефектом після рендеру); наживо роллю поза переліком за прямою адресою й з `?tab=` — 0 запитів ресурсу (Bug #1004). `grep -rn "useRequireAuth(\[" apps/web/src/app`

<!-- T1.3-099 -->

#### Фікс «переклад / формат» зроблено в спільному модулі, а сусідні шляхи йдуть повз нього (Bugs #1009, #1011)

**Сигнал:** пункт боргу закрито словами «X через Y» (`NetworkError` в `api-client`, `fmtMoney` для
сум рядків), а на екрані той самий дефект лишився поруч: вхід і публічний `/booking` ходять прямим
`fetch` → «Failed to fetch»; колонка «Ціна» картки друкує сирий рядок форми «30.02», хоча «Сума»
поруч уже «30,02».
**Детектор:** після такого фіксу — grep усіх шляхів того ж класу, не лише змінених файлів:
`grep -rn "await fetch(\|= fetch(" apps/web/src --include=*.ts* | grep -v __tests__` (кожен прямий
fetch, що показує `e.message`, — через `fetchOrNetworkError`, `lib/network-error.ts`);
`grep -rnE "\{(line|part)\.price( \|\| '—')?\}|String\(line\.price\)" apps/web/src/components/ui`.
Наживо: форма входу з `route.abort` на `/auth/login`; картка наряду з ціною 30.02.
**Фікс:** спільна функція в модулі БЕЗ циклів (`api-client → lib/auth → context` замкнув би коло),
кожен шлях — через неї; ціна — `fmtMoney(p)`.

<!-- T1.3-100 -->

- [ ] До таблиці додали колонку: на 1280 зміряти `table.scrollWidth` проти ширини контейнера й `boundingBox` кнопки дії рядка — остання колонка з діями опиняється за горизонтальною прокруткою (Bug #831)

<!-- T1.3-101 -->

- [ ] Рядок журналу показує `notes ?? підпис типу`: тип, що ЗАВЖДИ має примітку (сторно з причиною), свого підпису не покаже ніколи — перевірити наживо на новому типі (Bug #830). `grep -rn "notes ?? " apps/web/src/app`

<!-- T1.3-102 -->

#### Смуга помилки всередині згортуваної шапки картки (Bug #1014)

**Сигнал:** картка документа зі згортуваною шапкою (`gridTemplateRows: headerCollapsed ? '0fr' : '1fr'`

- `overflow-hidden`), яку згортає дія з табличною частиною («Додати» рядок); `{error && …}` стоїть
  усередині шапки. Відмова збереження → картка відкрита, повідомлення немає.
  **Детектор:** `grep -n "headerCollapsed\|{error &&" <модалка>` — номер рядка `{error &&` між
  відкриттям згортуваного блоку і його кінцем. Наживо: «Додати» → зламати PATCH/POST у DevTools
  (route → 500) → «Зберегти» — смугу має бути видно.
  **Фікс:** смуга помилки — над згортуваним блоком (`role="alert"`). Тест: `closest('[style*="grid-template-rows"]')`
  для тексту помилки — `null`. Взірець — `CreateWorkOrderModal` (смуга вже над шапкою).
  **Повтор (Bug #1017):** той самий блок жив ще в замовленні, складському документі й поверненні —
  тепер тіло картки з табличною частиною будується на `DocumentCardBody` + `CollapsibleDocumentHeader`
  (`components/ui/document-card-body.tsx`): помилка завжди над шапкою. Нова картка — на них, а не
  копією розмітки; детектор: `grep -n "gridTemplateRows: headerCollapsed" apps/web/src/components/ui`.

<!-- T1.3-103 -->

#### Видалені з каталогу позиції відсіяно для одного виду, а сервер перевіряє всі (Bug #1012)

**Сигнал:** дія «з документа → довідник» (зберегти як послугу / шаблон / комплект) питає каталог про
роботи (`GET /works?ids=`) і пропускає видалені, а товари шле як є; `POST` перевіряє обидва списки з
`deletedAt: null` і відхиляє ВЕСЬ запис 404 «Один або кілька товарів не знайдено».
**Детектор:** у функції-збирачі — `skipped*` лише для одного з масивів;
`grep -n "worksNotFound\|goodsNotFound" apps/api/src/modules/<mod>/*.service.ts` проти того, що
відсіює web. Наживо: позиція кожного виду, видалена з каталогу після додавання в документ.
**Фікс:** пакетний `GET /<ресурс>?ids=` для кожного виду, відсіювання й підсумок «N позицій пропущено»;
міграційний аналог (SQL) — та сама умова для обох видів.

<!-- T1.3-104 -->

#### Правило відкрило дію для нового класу записів — екрани дії з «₴» без валюти в DTO (Bug #1018)

**Сигнал:** у diff-і прибрано відмову за класом запису (`err.cash.reversalForeignCurrency` — сторно
іновалютної оплати стало дозволеним), а UI цієї дії старий: рядок у «Пов'язаних документах», превʼю й
вікно підтвердження підписують суму літералом «₴».
**Чому пропускається:** детектор Bug #864 шукає «₴» поруч із DTO, що МАЄ `currencyCode`; тут DTO рядка
валюти не мав зовсім — до правила валютний запис сюди просто не доходив, тож і валюта «не була потрібна».
**Перевірка:** для кожної відмови, яку прибрав diff, знайти всі входи цієї дії в web (`grep` за назвою
дії/картки) і подивитись, що вони показують про запис нового класу. Наживо — створити запис нового класу
(USD-оплата на доларовий рахунок) і відкрити кожен екран дії.
`grep -rn '} ₴`' apps/web/src/lib/linked-configs.tsx` — кожен рядок звірити: чи може сутність бути в іншій валюті.
**Фікс:** код валюти в DTO рядка (`null`— базова) і`fmtBankCurrencySuffix` у рядку, превʼю й тексті дії.
**Де ще:** у тих самих «Пов'язаних документах» — рахунки (`invoiceSection`) і оплати постачальнику
(`supplierPaymentSection`) так само «₴» без валюти в DTO.

<!-- T1.3-105 -->

- [ ] Вибір рядка в панель із довантаженням `GET /:id`: пізня відповідь попереднього рядка перетирає вибір (Bug #840). Наживо затримати запит A, клікнути A → B, чекати довше за затримку. `grep -rnE "setSelected\w+\((detail|full|data)\)" "apps/web/src/app/(app)"` — має бути сторож `cur?.id === …`

<!-- T1.3-106 -->

- [ ] Нова картка/форма: Escape з уведеним — чи питає, як сусідні (`useDirtyForm`)? І з кроку підтвердження (Bug #853, #862). `grep -L "useDirtyForm" $(grep -rl "<Modal" "apps/web/src/app/(app)" apps/web/src/components/ui --include=*Modal.tsx)`. Сторінку прибрали/перенесли — перевірити палітру команд (`lib/commands.ts`): новий «дім» функції має знаходитись за старими словами (Bug #852)

<!-- T1.3-107 -->

- [ ] **Передзаповнення форми накладено `setValue` поверх порожньої бази `reset()` (Bug #1027, LOW):** вікно
      «Оплатити» з картки замовлення робило `reset(emptyDefaults())`, потім `setValue('supplierId'|'purchaseOrderId'|'amount')`.
      Перше відкриття чисте, але після першої (зміненої й успішної) оплати повторне вікно без жодної правки на Escape
      питало «Є незбережені зміни»: RHF порівнює значення з базою `reset`, а передзаповнене від неї відрізняється.
      Виявлення: `grep -rn -A12 "reset(emptyDefaults())" apps/web/src --include=*.tsx | grep "setValue("` — кожен
      `setValue` передзаповнення одразу після `reset` підозрілий. Наживо: дія → успіх → ту саму дію знову → Escape без
      правок; unit — перше вікно змінити, закрити (`rerender open=false`), відкрити, «Закрити». Фікс: передзаповнення —
      частина бази `reset({...emptyDefaults(), ...prefill})`. Де ще: усі `*CreateModal` з `prefill` (повернення
      постачальнику, складський документ, оплата клієнта з наряду).

<!-- T1.3-108 -->

- [ ] **Залежне поле ставиться один раз і не йде за полем, від якого залежить (Bug #1025, MEDIUM):** спосіб оплати
      у вікні оплати постачальнику — «перший активний у довіднику» (Готівка); джерело «Банківський рахунок» його не
      міняло: `POST /pay` з `"sourceType":"BANK_ACCOUNT","method":"cash"`, сервер приймає. Виявлення: ефекти, що ставлять
      похідне поле лише за `!watch(field)` (`grep -rn "!watch('method')" apps/web/src`); наживо — змінити джерело й
      подивитись тіло запиту. Фікс: ефект на `[довідник, джерело]`, що ставить узгоджене значення (`isCash` ↔ каса),
      лишаючи ручний вибір того самого роду. Де ще: оплата клієнта, рознесення виписки, повернення клієнту.

<!-- T1.3-109 -->

- [ ] **Ширина модалки «100vw − ширина бічного меню» без нижньої межі (Bug #1028, MEDIUM):** `size="content"`
      (картки документів) мав `max-width: calc(100vw - 216px)`; на телефоні меню сховане, і при 390px картка — 174px:
      поля обрізані, кнопки футера за краєм. Виявлення: `grep -rn "100vw - " apps/web/src/components/ui/modal.tsx`;
      наживо — картка документа на 390px, `getBoundingClientRect().width` панелі ≈ viewport − 32. Фікс:
      `max(calc(100vw - 216px), 768px)` — на вужчому екрані обмежує `w-full` контейнера з відступами. Де ще: інші
      inline-розміри, що віднімають меню чи шапку (`calc(100vh - …)` у панелях).
- [ ] **Продовження: картка на всю ширину телефона, а вміст — ні (Bugs #1031, #1032, 2026-10-31):** після #1028
      шапка картки (`headerContent`) без `flex-wrap` лишилась одним рядком — дата обрізана, «Статус» (кроки FSM) за
      правим краєм (наряд, складський документ, повернення: `scrollWidth` 549–771 при 390); таблиця рядків
      `w-full table-fixed` без `min-w` стиснулась до накладання заголовків, а обгортка `overflow-hidden` різала
      стовпці (замовлення). Виявлення: на 390 для КОЖНОЇ картки `[role=dialog]` `scrollWidth === clientWidth` і
      `th.scrollWidth <= th.clientWidth`; статично — сторож `components/ui/__tests__/document-card-phone-layout.census.test.ts`.
      Фікс: `flex flex-wrap … gap-y-2 min-w-0` на шапці; `overflow-x-auto` + `min-w-[N]` (N — вимір, з якого
      заголовки не обрізаються). Правило: фікс ширини спільного примітиву — прогнати 390 на ВСІХ його споживачах.

<!-- T1.3-110 -->

- [ ] Перелік відфільтровано (валюта, роль), а «збережене значення поза першою сторінкою» дописується за назвою — повз фільтр (Bug #857). Сервер має віддати й поле фільтра (валюту). `grep -rn "unshift(" apps/web/src/app`

<!-- T1.3-111 -->

- [ ] **Форма редагування заповнюється з рядка списку, а поле — detail-only (Bug #1038, MEDIUM):** `toDto` списку
      й відповіді `POST` не віддає поле (`edrpou` — `includeEdrpou` лише в `GET /:id`), сторінка передає модалці
      рядок списку → `counterpartyToForm` дає `''`, поле порожнє, щойно введене при створенні «зникає». Виявлення:
      для кожної модалки редагування — звідки береться проп (рядок списку / відповідь POST / `GET /:id`) і чи
      `toDto` списку віддає ВСІ поля форми (`grep -n "include[A-Z]\w* ? item" apps/api/src/modules/*/*.service.ts`);
      наживо — відкрити картку зі списку (`?open=`) і з повної сторінки, порівняти поля. Фікс: модалка дочитує
      `GET /:id`, коли ключа немає, і ставить значення `reset({...}, { keepDirtyValues: true })` — НЕ `resetField`:
      поле в згорнутій секції ще не зареєстроване, `resetField` його мовчки пропускає (jsdom-тест зелений, браузер —
      ні). Дочитане — і в `original` тіла PATCH (клас BR-CP-018), інакше очищення поля не дійде до сервера.
      **Той самий клас у бічній панелі й колонці списку (знахідка 2026-11-04):** панель `/employees` і колонка
      «rate» читають `emp.rateScheme` з рядка `GET /employees`, а список схему свідомо не віддає (зарплатні дані,
      `toDto(item, includeRateScheme = false)`) → «Схема нарахування: —» при заданій схемі. Модалка правильна —
      `openEditModal` дочитує `GET /:id`. Перевірка: для кожного поля панелі/колонки, яке пише `toDto` лише за
      прапорцем `include…`, — чи панель дочитує картку; наживо — запис із заданим полем, панель зі списку.

<!-- T1.3-112 -->

- [ ] Сервер став віддавати `null` замість `0` при збої — запасне значення web (`?? kpi.x`) уперше видиме: воно з `limit=200` (`total > items.length`) і за тим самим правилом, що сервер? (Bug #987). `grep -rn "?? kpi\." apps/web/src/app`

<!-- T1.3-113 -->

- [ ] **Число, що законно буває 0, рендериться умовою `{x && <JSX/>}` (Bug #1041, LOW):** для числа `0 && …` дає
      `0`, і React друкує його текстом — на картці авто під держномером висіло голе «0», а рядка «Обʼєм, л» не було.
      Виникає, коли поле, що раніше не могло бути 0 (обʼєм губився при збереженні, d747d4d2c), почали зберігати
      нулем: умова показу лишилась truthy. Детектор:
      `grep -rnE "\{\w+\.(engineVolume|year|currentMileage|mileage\w*|quantity|qty|amount|price|discount\w*|count|total\w*|percent\w*|rate\w*) && " apps/web/src --include=*.tsx | grep -v __tests__`.
      Для кожного — чи 0 допустимий (схема `min(0)`, колонка без `CHECK > 0`). Фікс: `x != null && …`. Наживо —
      запис із нулем у полі. Пара в sto-review: «truthy numeric default у формі» (`x ? String(x) : ''`) — той самий
      корінь при заповненні форми; виправили форму — перевір і блок показу.

<!-- T1.3-114 -->

- [ ] **Картку похідного документа відкрито з іншої форми, а контекст, за яким СЕРВЕР рахує, не передано в prefill
      (Bug #1059, HIGH):** форма запису календаря рахувала години й дні філії ПІДЙОМНИКА, а картці наряду передавала
      підйомник, дати й клієнта — без філії. При кількох філіях наряд отримував іншу філію, і сервер ділив запис
      наряду за її годинами: ланцюжок 12 год (пт · сб · вт) став 32 год із понеділком — вихідним філії підйомника.
      З однією філією (dev-база, E2E) баг не видно: картка сама обирає єдину філію.
      Детектор: `grep -n "prefill={" -A30 <форма>` — для кожного поля, яке форма бере з довідника з власним
      контекстом (`lift.branchId`, `warehouse.branchId`, валюта рахунку), перевірити, що цей контекст теж у prefill.
      Наживо — друга філія з іншими годинами/днями, документ із форми, звірка того, що сервер записав.

<!-- T1.3-115 -->

- [ ] **Перечитування після мутації розгалужене за класифікацією, яку сервер щойно змінив (Bug #1065, MEDIUM):**
      після перетягування одноденного ручного запису календар кликав `load()` без resync відкритої форми
      (resync — лише `if (chain)` / запис наряду). Форма того самого запису лишалась зі старими межами, «Оновити»
      мовчки повертала запис назад; після №96 сервер ділить і одноденний — старі межі дали 400 «внутрішня межа».
      Детектор: `grep -nE "else load\(\)|\? notify[A-Za-z]*\(\) : load\(\)" apps/web/src/app/**/use*State.ts` — для
      кожної гілки спитати: чи може відкрита форма/панель показувати цей самий запис, і чи нова серверна логіка
      (поділ, перебудова, зміна id) ще відповідає умові гілки. Наживо: відкрити форму запису, перетягнути його
      в сітці, звірити поля форми з блоком, натиснути «Оновити» й подивитись тіло `PATCH`.

<!-- T1.3-116 -->

- [ ] Підтвердження, де кнопка скасування — теж дія («Тільки перевести статус»): Escape не має її виконувати —
      `choose()` замість `confirm()` (Bug #926). `grep -rn "cancelLabel: '" apps/web/src --include=*.tsx`

<!-- T1.3-117 -->

- [ ] **Нова межа суми оплати поставлена лише в одній точці «Оплатити» того самого документа (Bug #1076, MEDIUM):**
      BR-PAY-034 обмежив оплату замовника його часткою (сума наряду − виставлене страховій); сторінку наряду
      перевели на частку, а картка наряду зі списку й календаря (`CreateWorkOrderModal`) відкривала те саме вікно
      оплати із залишком усього наряду — порожня сума = борг страхової, сервер відповідав 400. Сервер гроші
      вберіг, але касир застрягав.
      Детектор: `grep -rn "kind: 'workOrder'\|kind: 'invoice'" apps/web/src --include=*.tsx` — кожна точка, що
      будує ціль `ClientPaymentModal` для того самого документа, мусить брати суму й сплачене з ОДНОГО хелпера
      (`customerPaySums`), а не з `totalAmount`/`paidAmount` документа. Наживо: стан, у якому межа відрізняється
      від «сума − сплачено» (частину виставлено іншому платнику, і він частково заплатив), — відкрити «Оплатити»
      з кожного місця, порівняти «Залишок до сплати» і тіло `POST /payments` при порожній сумі.

<!-- T1.3-118 -->

- [ ] Смуга помилки вкладки лише ставиться (`setError(msg)`), ніде не скидається: після успішної повторної дії відмова висить над списком (Bug #1010). Кожен обробник — `setError('')` першим рядком

<!-- T1.3-119 -->

- [ ] **Картка після переходу ставить статус натиснутої кнопки, а сервер повернув інший (Bug #1080, MEDIUM):** `setCurrentStatus(newStatus)` після `POST …/transition` ігнорує відповідь. Сервер може дійти далі за натиснуте: рахунок наряду, вже покритий оплатами наряду, на «Виставити» стає «Оплачено» / «Частково оплачено» (дзеркало BR-INV-018/032); наряд із «Виконано» сам іде в «Оплачено» (BR-WO-016). Картка показує «Надіслано» і пропонує дії, яких сервер не прийме (PAID — кінцевий). Детектор: `grep -rn "setCurrentStatus(newStatus)\|setStatus(newStatus)" apps/web/src --include=*.tsx` — для кожного: чи має сервер автоперехід після цього статусу (дзеркало, «повністю сплачено», авто-закриття). Фікс: статус і похідні суми — з тіла відповіді (`updated?.status ?? newStatus`). Наживо: стан, у якому сервер іде далі (аванс покриває рахунок), — перехід із картки, і порівняти шапку картки з `GET` того самого документа. Де ще: `PurchaseOrderCreateModal` (приймання → «Отримано»), `StockDocumentCreateModal`.

<!-- T1.3-120 -->

- [ ] Обов'язковий select із порожнім переліком: збій запиту і «нема з чого обрати» мають свій текст, не «оберіть …» (Bug #858). Наживо: 500 на перелік і фільтр, що відсіює все

<!-- T1.3-121 -->

- [ ] **Підпис за кодом із довідника, а сервер пише службовий код, якого в довіднику немає (Bug #1082, LOW):** реєстр
      бере назву способу оплати з `GET /payment-methods` і показує код, коли назви немає. Рознесення рядка виписки пише
      оплату кодом `bank` — у довіднику його немає, тож колонка, панель і картка сторно показували «bank». Детектор:
      `grep -rn "method: '" apps/api/src --include=*.service.ts | grep -v spec` — кожен літерал-код, що сервер пише сам, звірити
      з довідником (`payment-methods` seed) і з підписом у web (`paymentMethodDisplayName`, `METHOD_LABELS`). Наживо:
      рознести рядок виписки й відкрити оплату в реєстрі та в «Пов'язаних документах». Той самий клас — будь-яке
      «назва з довідника за кодом» (статті, причини, типи), куди сервер пише службові значення.

<!-- T1.3-122 -->

- [ ] **Режим «за посиланням» (`?open=`) ховає рядок фільтрів, а інші відбори сторінки лишились (Bug #1083, LOW):**
      список відібраний до одного запису за id, фільтри ігноруються, але смуга збережених подань рендериться: клік робить
      подання «активним», а список не змінюється. Детектор: у сторінці з `openId ? { id: openId } : { …filters }` — кожен
      елемент, що змінює `filters` / `activeSavedFilterId` (`SavedFiltersBar`, пагінація, сортування колонок), має бути
      схований або виходити з режиму посилання. Наживо: зберегти подання, відкрити `?open=`, клікнути подання — запит
      має змінитись, або подання не видно.

<!-- T1.3-123 -->

- [ ] Поле показано для режиму, чия кнопка його не шле (QR, «Показати…») — вибір мовчки ігнорується (Bug #859). Звірити умову показу поля з гілками футера

<!-- T1.3-124 -->

- [ ] Кожен list-fetch в `useEffect` має: `let cancelled=false` + `return () => {cancelled=true}`; `setLoading(true)` перед; `.finally(() => !cancelled && setLoading(false))`; `.catch((e) => !cancelled && setError(...))`; у JSX `{loading && <Spinner/>}` + `{!loading && items.length===0 && <Empty/>}`

<!-- T1.3-125 -->

- [ ] **Вибір тримається самими рядками (щоб сума не губилась, коли пошук їх ховає), а список прапорців малює лише
      поточну відповідь сервера (Bug #1084, MEDIUM, «Наявні оплати»):** вибраний рядок, якого вже немає у відповіді
      (його забрала інша дія — сервер відмовив, список перечитано; сховав пошук / період; порожній результат пошуку
      показує «нічого не знайдено» замість списку), лишається в сумі й у тілі запиту, але прапорця, щоб його зняти,
      немає: кожна відправка — та сама відмова, вихід — лише закрити вікно. Детектор: компонент із
      `selected: Row[]` / `Set<id>` + `data.map(... checked={selected.has(id)})` і пошуком/періодом/перечитуванням після
      мутації. `grep -rn "selected: .*\[\]" apps/web/src/components --include=*.tsx` → у кожного звірити, з чого
      рендериться список. Фікс: список = вибрані поза відповіддю (зверху) + відповідь; «порожньо» — лише коли нема ні
      тих, ні інших. Тест: мутація повертає відмову й перечитаний список без вибраного → прапорець є, знімається.
      Пара: стеля вибору клієнта = `@ArrayMaxSize` сервера (Bug #1085), інакше технічний текст class-validator.

<!-- T1.3-126 -->

- [ ] Прибрали єдине місце, що ОНОВЛЮВАЛО кеш вкладки (`setCache`), а читачі лишились: дані живуть до закриття вкладки (Bug #946). `grep -rn "setCache('cache:X'"` проти `getCached('cache:X'`

<!-- T1.3-127 -->

- [ ] Спільний стан / підказку (порожній стан «за фільтрами», банер, hint) перенесли на нові списки, а текст
      спирається на умову, якої там немає: «зокрема період дат» у довіднику без дат (Bug #1088). Перевірка: для
      кожного нового споживача спільного компонента з фіксованим текстом — чи правдиве кожне слово тексту на
      ЦЬОМУ екрані. Фікс — проп-варіант тексту, а не правка спільного рядка (журнали з датою його потребують).
      `grep -rn "<ListEmptyState" apps/web/src --include=*.tsx -A4 | grep -v withoutDates` → звірити з наявністю дат.

<!-- T1.3-128 -->

- [ ] Ключ рядка `a.id || a.<людське поле>`: запасне поле (номер, назва) однакове в синтетичних рядків різних груп
      («борг без документа» кожного постачальника) — дубль ключа, React губить / дублює рядки (Bug #1089). Сигнал —
      `Encountered two children with the same key` у лозі E2E (`[WebServer] [browser]`). `grep -rnE "key=\{[a-z.]+Id \|\| " apps/web/src --include=*.tsx`
      → запасний ключ складати з групи (`${supplierId}:${number}`).

<!-- T1.3-129 -->

- [ ] Одна серверна дія з двох вікон (внесення з рознесенням / рознесення рядка): `onSuccess` обох мутацій мають збивати ті самі ключі (Bug #860)

<!-- T1.3-130 -->

- [ ] Сума з DTO, що має `currencyCode`, — з літералом «₴» (Bug #864). `grep -rn '} ₴`' apps/web/src --include=*.tsx`
