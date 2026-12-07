# PATTERNS — STO ERP

> UI/UX компоненти, Design System, стійкі патерни кодування.
> Читати перед написанням нових сторінок або компонентів.

---

## Ключові компоненти (apps/web/src/components/ui/)

| Компонент                           | Файл                       | Що робить                                                                                                                                                                                                    |
| ----------------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Modal`                             | `modal.tsx`                | `useId()` per instance, AnimatedBody, Escape, focus trap                                                                                                                                                     |
| `AnimatedBody`                      | `modal.tsx` (export)       | ResizeObserver + height transition 260ms                                                                                                                                                                     |
| `ModalTabs`                         | `modal-tabs.tsx`           | Вкладки для 1→N (Авто, Наряди, Штрихкоди)                                                                                                                                                                    |
| `DetailPanel`                       | `detail-panel.tsx`         | Бокова панель з tabs, configFields (⚙), PanelField/PanelSection                                                                                                                                              |
| `DetailPanelToggle`                 | `detail-panel-toggle.tsx`  | Кнопка поруч з ColumnsDropdown                                                                                                                                                                               |
| `PhoneInput`                        | `phone-input.tsx`          | Маска `+38 (0XX) XXX-XX-XX`                                                                                                                                                                                  |
| `DirtyConfirmDialog`                | `dirty-confirm-dialog.tsx` | Діалог підтвердження закриття                                                                                                                                                                                |
| `TabBar`                            | `TabBar.tsx`               | Taskbar для згорнутих модалок (amber chips)                                                                                                                                                                  |
| `BulkActionsBar`                    | `BulkActionsBar.tsx`       | Панель bulk-actions з Promise.allSettled                                                                                                                                                                     |
| `InlineEditCell` / `InlineViewCell` | —                          | Inline editing у таблиці                                                                                                                                                                                     |
| `ListStatusRow` / `ListFiltersRow`  | `list-toolbar.tsx`         | Рядок статусів і рядок фільтрів списку (див. «Панель списку»)                                                                                                                                                |
| `LinkedDocRef`                      | `LinkedDocRef.tsx`         | Номер пов'язаного документа: посилання, якщо роль відкриє документ (`canOpen(kind)` з `lib/nav`), інакше текст; власних переліків ролей біля переходів не писати (сторож `linked-doc-access.census.test.ts`) |

---

## Hooks (apps/web/src/hooks/)

| Hook                   | Файл                      | Що робить                                                                    |
| ---------------------- | ------------------------- | ---------------------------------------------------------------------------- |
| `useDetailPanel`       | `useDetailPanel.ts`       | localStorage toggle для бокової панелі                                       |
| `useDetailPanelConfig` | `useDetailPanelConfig.ts` | Offline-first конфіг полів (localStorage + API)                              |
| `useDirtyForm`         | `useDirtyForm.ts`         | `confirmClose(): Promise<boolean>`                                           |
| `useBulkSelect`        | `useBulkSelect.ts`        | Множинний вибір, auto-prune stale IDs                                        |
| `useInlineEdit`        | `useInlineEdit.ts`        | Inline editing з savingRef race guard                                        |
| `useSavedFilters`      | `useSavedFilters.ts`      | Пресети фільтрів в localStorage                                              |
| `useUiFeatures`        | `useUiFeatures.ts`        | 10 UX-прапорців, module-level cache + TTL                                    |
| `useConflictCheck`     | `useConflictCheck.ts`     | Conflict probe для calendar slots                                            |
| `useTabBar`            | `useTabBar.ts`            | activateTab/closeTab                                                         |
| `useNavConfig`         | `useNavConfig.ts`         | Per-user кастомізація sidebar (user-preferences `nav_layout` + localStorage) |
| `useEscapeLayer`       | `useEscapeLayer.ts`       | Шар стеку Escape: закривається лише верхній (див. нижче)                     |

### Патерн: шар Escape (`useEscapeLayer`, `lib/escape-layers`)

Escape отримує лише шар, відкритий останнім. `Modal` — уже шар; власник вікна прапорців не тримає.

```tsx
// Попап / меню в картці — шар, поки видимий:
useEscapeLayer(menuOpen, () => setMenuOpen(false));
// Список пошуку в DOM поля — лише Escape зсередини поля (Tab із поля → Escape вікну):
useEscapeLayer(listVisible, () => setOpen(false), containerRef);
// Поле в режимі редагування у вікні — скасовує редагування, вікно лишається:
useEscapeLayer(editing, cancelEdit, inputRef);
```

Власний `addEventListener('keydown')` з Escape чи `onKeyDown` з Escape у вікні — ні (сторож
`escape-layers.census.test.ts`, GOTCHAS 2026-10-21).

Картка, що відкривається ПІСЛЯ запиту («Відкрити картку» товару / постачальника), — через
`usePendingOpen`: поки йде запит, відкриття — шар, Escape його скасовує, а не закриває вікно під ним
(Bug #935).

### Патерн: per-user overlay-resolver поверх статичних дефолтів

Коли треба дозволити користувачу кастомізувати статичний конфіг (порядок/приховані/групування), НЕ
мутуючи дефолт: тримай **дефолт як єдине джерело** (напр. `MASTER_NAV_ITEMS`), а per-user зміни — як
тонкий **overlay** (`NavLayout`: order/hidden/custom-groups/moves), і застосовуй чистою функцією
`resolve(master, overlay, ...)`. Взірець — `lib/nav-layout.ts` (`resolveNav`). **Ключове правило —
FAIL-SAFE:** будь-який дефолтний елемент, відсутній в overlay, ЗАВЖДИ зʼявляється (нові пункти після
апдейту застосунку не губляться) — overlay лише перевпорядковує/ховає, ніколи не є whitelist-ом.
Зберігати через `useDetailPanelConfig`-патерн (user-preferences generic key/value + localStorage-кеш).
Безпекові фільтри (roles) застосовуй у resolver-і завжди — overlay не має обходити доступ.

### API Hooks (apps/web/src/hooks/api/) — вже мігровані на TanStack Query

`useWorkOrders`, `useCounterparties`, `useInvoices`, `useInventory`, `usePurchaseOrders`, `useEmployees`, `useBookingRequests`, `usePricingRules`, `useStockDocuments`, `useInfrastructure`, `useReports`, `useSyncStatus`, `useDashboardData`, `useWorks`

---

## Патерн: List Page (еталон: work-orders/page.tsx)

```tsx
// 1. TanStack Query
const { data, isLoading } = useWorkOrders(filters);

// 2. Фільтри — module-level frozen const
const TYPE_FILTERS = Object.freeze(['', ...Object.keys(LABELS)]);

// 3. Bulk select
const bulkSelect = useBulkSelect(data?.items ?? []);

// 4. Inline edit
const inlineEdit = useInlineEdit({ enabled: features.inlineEditEnabled, onSave });

// 5. Detail panel
const detailPanel = useDetailPanel('page-key');

// 6. Saved filters
const { saved, save, remove } = useSavedFilters<Filters>('page-key');
```

---

## Патерн: CreateModal (еталон: CreateWorkOrderModal.tsx)

- **lines у body** POST /resource (не POST /resource/:id/lines)
- **initialLineIdsRef** snapshot при відкритті edit-mode → DELETE для removed lines
- **toNumberOrUndefined()** нормалізує кому→крапку
- **close-guard**: `onClose={saving ? () => {} : onClose}`
- **Retry-safety**: `createdRefId` зберігає id після POST, до рядків
- **disabled**: умовний (`saving || !required || (TRANSFER && !targetWarehouseId)`)
- **Шапка табличної частини (рішення власника 2026-10-14):** назва ліворуч, «+ Додати» праворуч
  НАД таблицею — компонент `DocLinesHeader` (наряд перейшов на `DocumentSection`, див. нижче)
  (`components/ui/doc-lines-header.tsx`); імпорт та інші дії таблиці — його `children`.
  Кнопка додавання під таблицею або з іншим підписом («Додати товар», «Додати позицію») —
  відхилення від стандарту. Порожня таблиця показує `DocLinesEmptyRow` з того самого файла
  («Натисніть «Додати» для початку»; на перегляд — «Рядки відсутні»); у незавантаженій картці
  (`notLoaded`) підказки немає. Місце кнопки тримає `DocumentCards.lines-header.test.tsx`.
- **Картка документа з секціями — `DocumentSection` (варіант A, рішення власника 2026-10-22;
  перший — наряд, далі рахунок, замовлення, складський документ замість `DocLinesHeader`):**
  - `Modal bodyClassName="bg-secondary" footerClassName="bg-surface"` — сіре тіло, білий футер;
  - кожен блок — `DocumentSection({ icon, title, count?, subtitle?, actions?, flush? })`
    (`components/ui/document-section.tsx`): біла картка, заголовок `h3` (ним підписано `section`),
    лічильник рядків, дії праворуч — `SectionActionButton` (`outline` / `accent` для «Додати»);
    таблиця — `flush`, заголовок колонок звичайним регістром на `bg-secondary`;
  - порожня таблична частина — `DocumentSectionEmpty` (пунктирна рамка) замість порожньої таблиці;
  - згортання шапки — `CollapsibleHeader variant="card"` (картка-зведення з чипами й «Розгорнути»),
    згортає дія «Згорнути» в заголовку першої секції;
  - підсумок — `VatTotalsSummary layout="inline"` у футері ліворуч (один примірник), кнопки праворуч.
    Тримають `document-section.test.tsx` і тести `CreateWorkOrderModal*`.

---

## Патерн: Modal+ModalTabs для 1→N (§14 sto-dev)

```tsx
// State-блоки на кожну колекцію:
const [modalItems, setModalItems] = useState<Item[]>([]);
const [modalItemsLoading, setModalItemsLoading] = useState(false);
const [itemsError, setItemsError] = useState<string | null>(null);
const modalItemsReqRef = useRef(0);

// Race guard:
const openEdit = async item => {
  const reqId = ++modalItemsReqRef.current;
  setModalItemsLoading(true);
  apiFetch(`/items?parentId=${item.id}`)
    .then(d => {
      if (reqId === modalItemsReqRef.current) setModalItems(d.items);
    })
    .catch(e => {
      if (reqId === modalItemsReqRef.current) setItemsError(e.message);
    })
    .finally(() => {
      if (reqId === modalItemsReqRef.current) setModalItemsLoading(false);
    });
};

// При відкритті скидати:
setModalItems([]);
setItemsError(null);
setModalGarageId(null); // скинути залежний стан
```

---

## Панель списку: статуси над фільтрами (рішення власника 2026-10-22)

«Приведи всі списки до вигляду наряду: зверху статуси, під ними фільтри». Еталон — список нарядів;
спільні компоненти — `components/ui/list-toolbar.tsx`. Порядок зверху вниз усередині
`page-fill p-4 md:p-6` (сторінка на весь екран, без `page-container max-w-*` і карток):

1. `page-header` — лише заголовок; далі вкладки сторінки, якщо є.
2. `SavedFiltersBar` (`hideSaveButton`) — збережені подання.
3. **Рядок статусів** — `<ListStatusRow label="Статус">` з `StatusPill` (`aria-pressed`): «Всі» +
   статуси; праворуч слот `right` для перемикачів на кшталт «Мої наряди». Статус — завжди кнопки,
   не випадаючий «Всі статуси». Перемикач розрізу без статусів (залишки: товари / документи /
   партії) стоїть у тому ж рядку.
4. **Рядок фільтрів** — `<ListFiltersRow actions={…}>`: ліворуч пошук (`w-72 h-8 text-[13px]` з
   лупою або `ListSearchInput`), `DateRangeFilter`, `Select`-и `h-8 text-[13px] py-0.5 px-2 pr-7`
   з `aria-label`; праворуч (`ml-auto`) у такому порядку: «видалені» (`variant="outline"
size="icon-sm"`), `SaveFilterButton`, `ColumnsDropdown`, `DetailPanelToggle`, другорядні дії
   (імпорт, «Внести / Видати»), основна кнопка «+ Документ». Список без статусів — лише цей рядок.
5. `BulkActionsBar` → `div.flex.flex-1.min-h-0` з `TableContainer` (прокрутка в таблиці, а не
   сторінкою) і `DetailPanel` → `Pagination`.

Готові частини (2026-10-29, гейт клонів): `ListToolbar` (`list-view-actions.tsx`) — рядок фільтрів
з пошуком (`search`), періодом (`period`) і стандартними діями та «+ Документ»; `ListTableLayout` —
масові дії, `TableContainer`, бокова панель (`panel`); `ListTableHeader` (`table.tsx`) — прапорець
«усі», колонки з `sortKeys` / `rightAligned`; `TableLoadingRow`, `RowDeleteButton`,
`LinkedDocCounters`. Зміна фільтра — `changeFilter(fn)` / `filterSetter(setX)` з `useListPage`
(перша сторінка, без активного подання), ширина рядка-заглушки — `colSpan` звідти ж.

Розрахунок / створення, що не вміщується в рядок, — вікно з основної кнопки (ЗП: «Розрахувати
період» → `PayrollPreviewModal`), а не картка над списком. Довідники-вкладки (марки, одиниці, статуси,
каси, статті, НДІ, банк) — теж за стандартом (TECH-DEBT №25, 2026-12-07); поза ним лише сторінки-картки
(онлайн-запис, взаєморозрахунки, реквізити організації).

Список без масових дій (довідник, реєстр) — готові частини 2026-12-07 (гейт клонів):
`useListPageNoBulk(key, columns)` — `list` без прапорців і `colSpan`; `useSelectedRowId(rows, {loading,
panelEnabled, openId})` — вибір за id (скидається, коли панель вимкнено або рядок пішов зі сторінки;
`?open=` вибирає рядок); `useListFilters(initial)` — фільтри й збережені подання; `useTranslatedColumns`;
`PanelListTable` / `RowActionsCell` (`components/ui/panel-list-table.tsx`) — таблиця без прапорців із
рядками завантаження й порожнечі; `SchemaDetailPanel` / `PanelActionsSection`
(`components/ui/schema-detail-panel.tsx`) — панель за схемою `lib/panel-schemas/<агрегат>.ts` і її «Дії».

## Стандарт списку з боковою панеллю (рішення власника 2026-10-13)

Один для всіх списків, де є `DetailPanel`:

| Дія                          | Панель увімкнена                                     | Панель вимкнена             |
| ---------------------------- | ---------------------------------------------------- | --------------------------- |
| Клік по рядку                | вибирає рядок і показує панель; повторний клік ховає | відкриває документ / картку |
| Олівець у рядку              | відкриває документ / картку                          | те саме                     |
| Кнопка «Відкрити …» у панелі | відкриває документ / картку                          | —                           |
| Tab до рядка + Enter         | те саме, що клік по рядку                            | те саме, що клік по рядку   |

- Логіка кліку — лише через `activateRow` (`apps/web/src/lib/row-activation.ts`); спільні кейси
  тестів — `apps/web/src/__tests__/row-click-standard.tsx`.
- Вибір скидається, коли панель вимкнули, рядок пішов зі сторінки або змінилась вкладка.
- Чекбокси, колонка «Документи» й кнопки дій рядка мають `stopPropagation`.
- Рядок з клавіатури (рішення власника 2026-10-30, TECH-DEBT (б) №27) дає сам `TableRow`
  (`components/ui/table.tsx`): з `onClick` — `tabIndex` 0, видиме кільце `focus-visible`, Enter
  кличе `click()` рядка, лише коли подія від самого рядка (`e.target === e.currentTarget`):
  Enter на прапорці, олівці, посиланні чи `<select>` усередині рядок не відкриває. Рядок без
  `onClick` не фокусується. Окремого `tabIndex` / `onKeyDown` у списках не додавати.
- Документ, позначений на видалення, відкривається тією ж карткою лише на перегляд
  (`DeletedDocumentBanner`, `GET :id?withDeleted=true`, BR-WO-012).
- Фільтр дат списку — лише спільний `DateRangeFilter` (кнопка «Очистити дату» в кожній межі);
  порожня дата = «без межі».

## Патерн: Detail Panel з конфігуратором

```tsx
// page.tsx
const config = useDetailPanelConfig('crm');

<DetailPanel
  configFields={[
    { fieldKey: 'phone', label: 'Телефон' },
    { fieldKey: 'balance', label: 'Баланс' },
  ]}
  onToggleField={config.toggleField}
  onReset={config.reset}
  tabs={selectedItem ? buildPanelFields(selectedItem, config) : undefined}
/>;
```

Поля НІКОЛИ не хардкодяться — схема у `lib/panel-schema.ts` + `buildPanelFields()`.

---

## Патерн: Settings Tab (§26 sto-dev)

```tsx
// Snapshot при завантаженні
const initialRef = useRef({ recalc: false, actual: false });

// PATCH тільки змінені поля
const patch = {};
if (form.recalc !== initialRef.current.recalc) patch.recalcPlannedHoursFromLines = form.recalc;
if (form.actual !== initialRef.current.actual) patch.recalcActualHoursFromLines = form.actual;
if (Object.keys(patch).length === 0) {
  toast.info('Змін немає');
  return;
}

// Toggle (не checkbox) для boolean налаштувань
<Toggle checked={form.recalc} onChange={v => setForm(f => ({ ...f, recalc: v }))} />;
```

---

## Патерн: TanStack Query Key factory

```typescript
export const workOrdersKeys = {
  all: ['work-orders'] as const,
  list: (f: Filters) => [...workOrdersKeys.all, 'list', f] as const,
  detail: (id: string) => [...workOrdersKeys.all, 'detail', id] as const,
};

// usePaginatedList ОБОВ'ЯЗКОВО:
queryKey: [key, 'list', filters]; // НЕ [key, filters]

// TopShell prefetch — ПОВНИЙ initial filter object:
queryKey: workOrdersKeys.list({
  page: 1,
  limit: 20,
  status: '',
  q: '',
  sortBy: 'createdAt',
  sortDir: 'desc',
});
```

---

## Патерн: apiFetch vs apiMultipartFetch

```typescript
// ✅ JSON (default):
const data = await apiFetch<WorkOrder[]>('/work-orders');

// ✅ File upload (FormData):
await apiMultipartFetch('/xlsx/import', formData);
// ❌ НЕ apiFetch з body: FormData → 406 "not multipart"
```

---

## Патерн: Типи API — беремо згенероване, не пишемо своє (Крок 4 аудиту)

**Правило:** форму відповіді API у web **НЕ описують руками**. Тип приходить із
`@sto/shared`, згенерований із Swagger-документа беку.

```bash
pnpm run gen:api-types   # офлайн: БЕЗ запущеного API і БЕЗ інтернету
```

Що робить команда (два кроки, обидва локальні):

1. `apps/api/scripts/compile-for-openapi.js` + `apps/api/scripts/emit-openapi.ts` —
   піднімають Nest у `NestFactory.create(AppModule, { preview: true })` (граф модулів
   будується, провайдери **не** інстанціюються → `PrismaService.$connect` і BullMQ не
   стартують) і пишуть `packages/shared/openapi.json`.
2. `openapi-typescript openapi.json -o packages/shared/src/api-types.ts`.

`api-types.ts` і `openapi.json` **комітяться**: `pnpm install && pnpm build` на чистій
машині не має потребувати ні генерації, ні БД (ADR-001). Генерацію перезапускають, коли
змінився DTO або контролер.

### Як брати тип

```typescript
// ✅ хук/компонент:
import type { ApiSchema } from '@sto/shared';

export type Invoice = ApiSchema<'InvoiceResponseDto'>;
export type InvoiceLine = ApiSchema<'InvoiceLineResponseDto'>;
export type InvoiceStatusValue = Invoice['status']; // union, не string

// ❌ НЕ так — копія розійдеться з беком і буде слабшою:
export interface Invoice {
  status: string; // замість 'DRAFT' | 'SENT' | ... → опечатка компілюється
  totalWithVat?: number | null; // у беку це обов'язковий number
}
```

Еталон міграції — `apps/web/src/hooks/api/useInvoices.ts` (знято 5 копій
`InvoiceResponseDto`: хук, `invoices/page.tsx`, `InvoiceCreateModal.tsx`,
`InvoiceSection.tsx`).

### Передумова: контролер мусить оголосити тип відповіді

Без `@ApiOkResponse({ type: ... })` у документі лишається `200: { description: '' }`,
і згенерованого типу просто **немає**. Тому разом із міграцією хука анотують контролер:

```typescript
// ✅
@Get()
@ApiOperation({ summary: 'Список рахунків' })
@ApiOkResponse({ type: PaginatedInvoicesDto })
findAll(...) {}

@Post()
@ApiCreatedResponse({ type: InvoiceResponseDto })  // 201, не 200
create(...) {}

@Delete(':id')
@ApiNoContentResponse()                            // 204 без тіла
remove(...) {}
```

Якщо метод повертає inline-форму (`Promise<{ id: string; number: string }>`), її
виносять в окремий `*ResponseDto` — інакше у Swagger її немає зовсім
(приклад: `InvoiceByWorkOrderResponseDto`).

### Коли згенерований тип незручний

| Ситуація                                       | Рішення                                                                                              |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Треба вужчий зріз (кілька полів)               | `Pick<Invoice, 'id' \| 'number' \| 'amount'>`                                                        |
| Поле опційне у DTO, але в цьому роуті завжди є | `Invoice & { documentDate: string }`                                                                 |
| Локальне поле лише для UI (`_key`, `_dirty`)   | окремий `LocalLine`-тип, **не** правити згенерований                                                 |
| Тип виглядає неправильним                      | баг у DTO беку → правити DTO й перегенерувати, **не** обходити у web                                 |
| Потрібен тип тіла запиту                       | `ApiSchema<'CreateInvoiceDto'>`; для форм джерело правди лишається zod-схема з `@sto/shared` (MP-F6) |

`packages/shared/src/api-types.ts` **не правлять руками** — файл перезаписується
генератором. Усі зручності живуть у `api-types.helpers.ts`.

### Вкладені форми — тільки класами

`interface` у Swagger не існує (декоратори живуть на класах), тож вкладений DTO,
оголошений як `interface`, доводиться описувати як `items: { type: 'object' }` —
і форма елемента зникає зі згенерованих типів. Деталі й детектор — `docs/GOTCHAS.md`,
запис «Кодогенерація типів, пастка 3».

### Коли рукописний тип — правильна відповідь

Якщо роут приймає `multipart` і контролер розбирає поля вручну, його форма запиту
через декоратори не проходить, тож у документі її немає взагалі. Генерувати нема з
чого — рукописний тип лишається, але **з коментарем чому**, інакше наступний прохід
спробує «домігрувати» його навмання. Приклад: `ColumnMapping` у `useBankStatements`.

### Grep-детектор (для review)

```bash
# рукописні копії *ResponseDto у web: status як рядок замість union
grep -rn "status: string" --include=*.ts --include=*.tsx apps/web/src/hooks/api/

# контролери без оголошеного типу відповіді (кандидати на анотацію)
for f in apps/api/src/modules/*/*.controller.ts; do
  grep -q "ApiOkResponse\|ApiResponse(\|ApiCreatedResponse" "$f" || echo "$f"
done
```

---

## Патерн: Ref-cache для довідників

```typescript
// Consumer page (не CRUD-source):
const cached = getCached<Branch[]>('cache:branches');
if (cached?.length) setBranches(cached);
apiFetch<Branch[]>('/branches').then(d => {
  setBranches(d);
  setCache('cache:branches', d);
});
```

---

## Патерн: BulkActions з Promise.allSettled

```typescript
const bulkActions: BulkAction[] = [
  {
    id: 'cancel',
    label: 'Скасувати',
    variant: 'destructive',
    onClick: async ids => {
      const results = await Promise.allSettled(
        ids.map(id =>
          apiFetch(`/resource/${id}/transition`, {
            method: 'POST',
            body: JSON.stringify({ status: 'CANCELLED' }),
          }),
        ),
      );
      const ok = results.filter(r => r.status === 'fulfilled').length;
      bulkSelect.clear();
      load();
      if (features.toastEnabled) {
        if (ok === ids.length) toast.success(`Скасовано ${ok}`);
        else toast.warning(`Скасовано ${ok} з ${ids.length}`);
      }
    },
  },
];
```

---

## Патерн: TabBar (TaskBar для згорнутих модалок)

- `TabBarContext` + `useTabBar` → `activateTab/closeTab`
- `minimizeModal(modalKey, label, restoreProps)` — dedupe по (modalKey + identity-keys)
- `setPendingRestore(tab)` → `RestoredDocumentModal` (у `TopShell`) відкриває картку документа
- `dynamic(() => import(...), { ssr: false })` — запобігає circular module init

**Стандарт (рішення власника 2026-10-14): картка, що згортається у вкладку, відновлюється кліком
по вкладці.** Нова картка з кнопкою «Згорнути у вкладку» потребує трьох речей разом:

1. `minimizeModal({ modalKey, restoreProps: { <idProp>: id } })` у картці;
2. запис `modalKey → { idProp, invalidate }` у `RESTORABLE_MODALS`
   (`apps/web/src/components/RestoredDocumentModal.tsx`) і гілка `switch` там само;
3. `<idProp>` у `IDENTITY_KEYS` (`contexts/TabBarContext.tsx`) — інакше той самий документ,
   згорнутий двічі, дає дві вкладки.

Без п. 2 вкладка з'являється, але клік по ній нічого не відкриває — так було з рахунком,
замовленням і складським документом, доки відновлювався лише наряд. Тести:
`components/__tests__/RestoredDocumentModal.test.tsx` (заглушки карток + звірка реєстру із
сирцями карток) і E2E `e2e/document-tab-restore.spec.ts` (справжні картки).

Відновлена картка змінює документ на БУДЬ-ЯКІЙ сторінці, тому сторінка не може покладатись на
власний `onSaved`: список оновлює `invalidate` з реєстру, а копію документа в боковій панелі —
`useSelectedRowRefresh(rows, selectedId, onChanged)` (`hooks/useSelectedRowRefresh.ts`). Панель,
що бере рядок зі списку за `selectedId` (склад), цього не потребує.

---

## Design System (Tailwind 4 canonical tokens)

```
bg-surface          bg-surface-hover      bg-surface-raised
text-primary        text-secondary        text-muted
border-border       border-input (рамка поля)
ring-ring
text-destructive    bg-destructive
text-primary-foreground  bg-primary
```

Заборонено: arbitrary values (`w-[37px]`, `text-[#333]`), raw colors (`bg-gray-100`), pixel magic.

**Рамка поля — `border-input`, розділювач — `border-border` (рішення власника 2026-10-22).** Токен
`--color-input` — рамка поля вводу, не фон: світла hsl(215 20% 55%) — 3,6:1 проти білого, темна
hsl(215 16% 46%) — 3,4:1 проти поля і 3,7:1 проти картки (WCAG 1.4.11; давніше 1,24:1). Спільні
поля (`Input`, `Select`, `DateTimePickerInput`, `DatePickerInput`, `EntityPickerField`,
`SearchCombobox`) — `border-input hover:border-input-hover`; сирий `<input>` у таблиці документа —
те саме. Темна тема — блок `.dark input/select/textarea` у `globals.css` бере той самий токен.
`bg-input` як фон не вживати (поле — `bg-surface`). Тримає `field-border-token.test.tsx`.

---

## UX Feature Flags (useUiFeatures)

```typescript
const features = useUiFeatures(); // module-level cache + TTL

features.toastEnabled; // Toast після мутацій
features.unsavedGuardEnabled; // useDirtyForm
features.bulkActionsEnabled; // BulkActionsBar
features.savedFiltersEnabled; // useSavedFilters
features.inlineEditEnabled; // useInlineEdit
features.stockIndicatorEnabled; // К-т на складі
features.commandPaletteEnabled; // Ctrl+K
features.keyboardShortcutsEnabled;
features.syncIndicatorEnabled;
features.notificationCenterEnabled;
```

**Правило:** `if (features.toastEnabled) toast.success(...)` — НЕ напряму без прапорця.

---

## Pricing Hierarchy (PricingService.resolveRule)

Список товарів правила > бренд > категорія з довідника (з підкатегоріями, ближча перемагає) >
тип > весь асортимент. Одне місце правди — [docs/objects/good.md](objects/good.md), розділ
«Ціноутворення».

COST_TIER: знайти тір де `costMin <= costPrice < costMax`; `costMax IS NULL` = останній тір.

---

## Universal Patterns (B1-B7 + C)

**B1 — SharedStatusConstants** (`packages/shared/src/constants/statuses.ts`):

- `WO_STATUS_LABELS/BADGE/TRANSITIONS`, `WO_PRIORITY_*`, `WO_CATEGORY_LABELS`
- `INVOICE_STATUS_*`, `INVOICE_TYPE_LABELS`
- `PO_STATUS_*`, `PO_STATUS_ACTION_LABELS`
- `STOCK_DOC_STATUS_*`, `STOCK_DOC_TYPE_*`
- `EMPLOYEE_STATUS_*`, `EMPLOYEE_ROLE_*`
- Re-exported від `@sto/shared`. Всі 7 сторінок мігровані.

**B2 — usePaginatedList** (`apps/web/src/hooks/api/usePaginatedList.ts`):

- `buildParams` пропускає `null/undefined/''/false` значення, без trailing `?` для пустих params
- Всі 5 list hooks делегують findAll до `usePaginatedList`

**B3 — useListPage** (`apps/web/src/hooks/useListPage.ts`): composable для list сторінок — pagination + bulkSelect + tableColumns + detailPanel + panelConfig + savedFilters

**B4 — FSMButtons** (`apps/web/src/components/ui/fsm-buttons.tsx`): shared FSM transition кнопки, `size: 'sm' | 'md'` (НЕ 'default' — Button uses xs/sm/md/lg/icon)

**B5 — useApiMutation** (`apps/web/src/hooks/useApiMutation.ts`): unified mutation wrapper з toast+error+saving state

**B6 — Shared Zod validators** (`packages/shared/src/schemas/validators.ts`): `phoneUaSchema`, `emailSchema`, `ibanUaSchema`, `uuidFieldSchema`, `positiveNumberSchema`, `nonNegativeNumberSchema`. Увага: не конфліктувати з `uuidSchema` у `schemas.ts`

**B7 — useApiError** (`apps/web/src/hooks/useApiError.ts`): `useApiError(initial?)` + `parseApiError(e: unknown): string`

**C — Schema-driven audit** (`apps/web/src/lib/panel-schema.ts`):

- `COUNTERPARTY_PANEL_SCHEMA`, `EMPLOYEE_PANEL_SCHEMA`
- `schemaToPanelConfigFields(schema)` → `buildPanelFields(item, config)` з renderOverrides
- Поля НІКОЛИ не хардкодяться: схема → авторендер

---

## Патерн: EntityPickerField

Будь-яке поле форми що посилається на інший об'єкт — через `EntityPickerField`:

```tsx
// Layout: [ display text    × 🔍 … ]  (кнопки всередині поля)
<EntityPickerField
  display={form.counterpartyDisplay}
  placeholder="Обрати контрагента..."
  onOpenDetail={form.counterpartyId ? openCpDetail : undefined} // undefined = disabled
  onPick={() => setCpPickerOpen(true)}
  onClear={() => setForm(f => ({ ...f, counterpartyId: '', counterpartyDisplay: '' }))}
/>
// + SearchPickerModal для вибору зі списку
// + *EditModal відкривається через лупу (lazy fetch перед відкриттям)
```

### Правила EntityPickerField

- `onOpenDetail = undefined` → кнопка 🔍 disabled (об'єкт не обраний)
- lazy fetch у `openDetail()` — НЕ у useEffect при mount
- `onSaved` оновлює `display` у батьківській формі
- Кнопка "Створити новий" — ЗОВНІ поля, праворуч
- Paired-state reset: якщо picker змінює supplier → скидати залежні поля (contractId тощо)

### Реєстр \*EditModal компонентів

| Компонент                  | Для об'єкта                                            |
| -------------------------- | ------------------------------------------------------ |
| `CounterpartyEditModal`    | контрагент (tabs: main/vehicles/contracts/work-orders) |
| `GoodEditModal`            | товар (tabs: info/barcodes/batches)                    |
| `EmployeeEditModal`        | співробітник (tabs: main/zones/lifts/categories)       |
| `WorkOrderAddLineModal`    | додавання роботи до наряду                             |
| `WorkOrderAddPartModal`    | додавання запчастини до наряду                         |
| `PurchaseOrderCreateModal` | замовлення постачальнику                               |
| `InvoiceCreateModal`       | рахунок                                                |
| `StockDocumentCreateModal` | документ складу                                        |

---

# Мета-патерни (наскрізні архітектурні принципи)

> Не «де файл», а «ЧОМУ так писати». Кожен підкріплений реальним багом, який виникав при
> порушенні. Формат: **суть → еталон file:line → який КЛАС багів ловить → grep-детектор**.

## BACKEND

### MP-B1. Single-source-of-truth для знаку/константи-осі

Доменна вісь (знак, мапа міток) визначається ОДИН раз, `export`-ується; споживачі імпортують,
а не дублюють inline. Фронт-дзеркала явно позначаються коментарем «дзеркалить …».

- **Еталон:** `settlements.service.ts:25` `export const BALANCE_SIGN: Record<...>`; переюз у
  `settlements-account.service.ts:133` (reconciliation act) замість власного CASE.
- **Сімейство:** `*_SORT_FIELDS` (module-level allow-list у кожному findAll: PO/SP/INV/WO/SD),
  FSM-осі `work-orders.fsm.ts:16-52` (`CLOSED_STATUSES`/`STATUS_LABELS`, «Mirrors @sto/shared»).
- **Клас багів:** розсинхрон осі — та сама цифра фарбується різними кольорами / знак балансу
  різниться між списком і карткою (Bug #606 — 5 копій осі знаку balance).
- **Детектор:** `type ==?= 'CHARGE'|'PAYMENT'`, inline `balance > 0 ?` поза utils/settlements;
  локальний `const BALANCE...` замість import.

### MP-B2. Централізація мутацій через ЄДИНУ точку

Інваріантні мутації — ЛИШЕ через один метод; побічні ефекти вбудовані ВСЕРЕДИНІ, не поряд.

- **Еталони (CLAUDE.md):** залишки → `InventoryService.createMovement` (партійне списання
  вбудоване туди ж, після `stockItem.upsert`, у тій самій tx); баланс →
  `SettlementsService.createTransaction`; FSM → `WorkOrdersService.transition`.
- **Клас багів:** «мертвий код» — метод написаний, протестований, але не викликається з
  централізованої точки → залишок/баланс розходиться з журналом (партійне списання
  `consumeBatch` — 0 викликів до 2026-09-02).
- **Детектор:** прямі `prisma.stockItem.update(`, `settlementAccount.update(`,
  `workOrder.update({...status`, `.delete(` поза відповідним service.

### MP-B3. Tenant isolation (orgId) + soft-delete скрізь

Кожен запит фільтрується `orgId`; `deletedAt: null` за замовчуванням; restore — atomic
`updateMany({ NOT: { deletedAt: null } })`; mutation-update перевіряє `result.count === 0`.

- **Еталони:** `counterparties.service.ts:361` (restore-atomic, «еталон brands»),
  `settings.service.ts` (updateMany з `count===0` guard).
- **Клас багів:** Bug #607 — reports не фільтрував soft-deleted CP → видалені у звіті + 404 на deep-link.
- **Детектор:** `findMany`/`findFirst` без `orgId`; `.update({ where: { id }` (без orgId); `prisma.X.delete(`.

### MP-B4. Async tenant-guard після await

Після кожного `await` у handler звіряємо live-id (ref) / captured `idAtStart` ПЕРЕД `setState`
(фронт) або cross-tenant guard (бек) — інакше stale-response потрапляє в чужий контекст.

- **Еталон:** `CounterpartyEditModal.tsx` `cpIdAtStart` + `currentCpIdRef`; бек-дзеркало —
  `inventory.service.ts:87` UoM-guard («FK enforces global existence, not orgId»).
- **Клас багів:** race при швидкому перемиканні — відповідь на старий fetch перезаписує новий контекст.
- **Детектор:** `await apiFetch` → `setState` без `if (...Ref.current !== ...AtStart) return`.

### MP-B5. Configuration over Hardcode

Параметри з БД (`OrganisationSettings`/`BranchSettings`), не magic numbers; читання через
`SettingsService.get*` (Redis-кеш + offline-fallback через try/catch).

- **Еталон:** `inventory.service.ts:resolveCostMethod` → `getOrganisationSettings`, `?? 'FIFO'`;
  `settings.service.ts:32` (cache-key, TTL, catch при Redis-down = offline-first).
- **Клас багів:** захардкоджений costMethod/dueDays ігнорує налаштування org (перемикач «Метод
  списання партій» був у UI, але код його не читав).
- **Детектор:** числові літерали `invoiceDueDays`/`slotDurationMinutes`; `'FIFO'`/`'AVG_COST'`
  захардкоджені поза resolveCostMethod.

### MP-B6. Cross-field валідація на ВСІХ entry-points

Guard на беку (canonical) + ІДЕНТИЧНИЙ guard на КОЖНІЙ frontend-точці, що б'є в endpoint;
дзеркало має ту саму семантику (`.trim()`).

- **Еталон:** `counterparties.service.ts:hasCounterpartyName` (create + update-merged); фронт-дзеркала
  CounterpartyEditModal + CalendarSlotModal (обидва з `.trim()`).
- **Клас багів:** другий entry-point без дзеркала шле невалідний payload / guard без trim пропускає whitespace.
- **Детектор:** `grep POST /counterparties` (усі відправники) → звірити наявність guard з `.trim()`.

### MP-B7. Enum-axis розширення

Новий enum-value → додати в exhaustive `Record<Enum, ...>` (compile-check ловить пропуск);
НЕ `Partial<Record>`. + runtime-assert exhaustiveness у spec.

- **Еталон:** `settlements.service.ts:25` `Record<SettlementTransactionType, 1|-1>` (коментар:
  «Record not Partial — новий enum-value → compile-error»); `settlements.invariants.spec.ts`
  (forEach по `Object.values(enum)` + expect на кожен ключ).
- **Клас багів:** `Partial<Record>` → новий enum без запису = runtime exception у проді (блокує
  фінансову операцію).
- **Детектор:** `Partial<Record<` для sign/label/transition-мап; inline списки типів.

### MP-B8. Міграції ручні SQL (БД offline)

Enum `ADD VALUE` — ОКРЕМА міграція перед використанням (PG-constraint); backfill ідемпотентний
recompute (не «переворот»); `syncVersion++` для реплік; reconcile з BACKUP.

- **Еталон:** `20260902120000_add_supplier_settlement_types` (лише ADD VALUE) → окремо
  `20260902120100_backfill_...` (re-type по documentType + `balance=Σ signed(tx)` + syncVersion++).
- **Клас багів:** `ADD VALUE` + DML з новим value в одній транзакції → PG помилка; неідемпотентний
  backfill ламає при повторному прогоні.
- **Детектор:** `ADD VALUE` + INSERT/UPDATE у тому ж migration.sql.

### MP-B9. Гарячий шлях: hoisting алокацій + sibling-drift audit

`SORT_FIELDS`/`INCLUDE`/`SELECT` — на module-level (одна алокація), не в тіло `findAll`/`transition`
(polling). Після оптимізації одного findAll — grep ВСІХ однотипних сервісів (sibling-drift).

- **Еталон:** `SLOT_INCLUDE`/`CONFLICT_SELECT` (calendar), `PO_LINE_GOOD_INCLUDE`, narrow-select у transition.
- **Клас багів:** re-allocation select/include на polling-ендпоінтах; overfetch relation-ів;
  drift — один findAll оптимізували, «брати» лишили.
- **Детектор:** inline `include:`/`select:` у тілі findAll; `take: 1000`.

### MP-B10. Атомарність фінансових інваріантів

Consume + decrement в ОДНІЙ `$transaction` (інваріант тримається за конструкцією); FIFO span —
while-пагінація з guard проти нескінченного циклу; append-only логи (audit trail); explicit timeout.

- **Еталон:** `batch.service.ts:consumeBatch` (while-пагінація + `progressed` guard + throw при
  нестачі), викликається ПІСЛЯ `stockItem.upsert` → `Σ remainingQty == quantity`;
  `settlements.createTransaction` (Promise.all transaction+account у $transaction).
- **Клас багів:** partial state (списали з партії, рух не створився); втрата audit trail.

### MP-B12. URI-версіонування API (/api/v1) + version-neutral винятки

`enableVersioning({type:URI, defaultVersion:'1'})` після `setGlobalPrefix('api')` → бізнес-роути під
`/api/v1/*`. Мета: v2 співіснує з v1 для offline-клієнтів, що оновлюються рідко (mobile, cloud-sync).

- **Еталон:** `apps/api/src/main.ts` (enableVersioning); `health.controller` + `work-orders-public.controller`
  (`@Controller({ path, version: VERSION_NEUTRAL })`).
- **VERSION_NEUTRAL — для роутів із зовнішнім fixed-URL консюмером** (URL НЕ отримує /v1): health
  (docker/installer healthcheck), public share-лінки (SMS/email). Перед версіонуванням — grep УСІ
  `@Controller` і спитати «хто б'є цей URL іззовні?»: docker healthcheck, installer PS, SMS/email-лінк,
  external webhook/callback, cross-service. Такі → VERSION_NEUTRAL, інакше тихо переїдуть і зламаються.
- **Клас багів (усі знайдено QA-ланцюгом, unit-тести з мок-apiFetch їх НЕ ловлять):**
  1. **Прямий fetch поза api-client** (AuthProvider context.tsx, mobile upload.ts мали власний BASE_URL) →
     лишився на голому /api → 404. Re-grep `fetch(.../api/` у web+mobile, не лише api-client.
  2. **Cookie path coupling:** httpOnly-cookie з `path:'/api/auth'` НЕ дійде до `/api/v1/auth/*` (browser
     path-prefix match). Cookie path МУСИТЬ мінятись синхронно з версійним префіксом (set + УСІ clear).
  3. **Спільний client-префікс-хелпер маскує neutral/versioned поділ:** `publicFetch` форсив /api/v1, але
     version-neutral public-роут живе під /api → розділити (`publicNeutralFetch` → /api).
     app-404 (handler кинув NotFound) vs routing-404 («Cannot GET») — діагностика: routing-404 = клієнт
     б'є не той префікс.
- **E2E:** glob `route('**/api/**')` матчить і /api/v1 (не чіпати); exact-match `route('**/api/auth/**')`
  → оновити на /v1 (інакше мок не перехоплює, тест б'є живий бек). setup-auth/fixtures login → /api/v1.

### MP-B11. Централізований DLQ для BullMQ (durable dead-letter)

Job, що вичерпав УСІ спроби (attempts), не має тихо зникати після `removeOnFail:N` — для offline-first
(ПРРО/SMS/webhook) втрачений job = юридична/бізнес-проблема. Централізований durable DLQ у БД-таблиці.

- **Еталон:** `modules/dead-letter/` — `DeadLetterWorkerHost extends WorkerHost` з `protected
deadLetterOnFailed(job,err)` (терминальний гейт `attemptsMade >= opts.attempts`); процесори extend-ять
  базу + однорядковий `@OnWorkerEvent('failed') onFailed(j,e){return this.deadLetterOnFailed(j,e)}`.
  `DeadLetterService.capture` пише `DeadLetterJob` (TENANT_EXEMPT, orgId nullable) через `runUnscoped`.
- **ЧОМУ у процесі, не QueueEvents:** BullMQ5 `QueueEvents.failed` несе лише `{jobId,failedReason}` (без
  attemptsMade/data), а `removeOnFail` може евіктнути job до `getJob` → втрата capture. `@OnWorkerEvent`
  має повний `Job` синхронно.
- **Клас багів (money/legal infra):**
  1. **Secrets-at-rest:** `payload: job.data` персистить креденшели plaintext (webhooks `secret: ep.secret`).
     → `sanitizePayload()` з **токен-орієнтованим** `isSensitiveKey()` (НЕ плоский substring-regex:
     `auth|sign|pass|key` ловлять `authorId/assignee/passenger/bypass` → over-redaction нищить діагностику).
  2. **Non-JSON-safe payload:** BigInt/Date/cyclic у job.data → Prisma JSONB throw → fail-open ковтає →
     ТИХА втрата DLQ-рядка. → нормалізувати (BigInt→String/Date→ISO/cyclic→'[CIRCULAR]', depth-cap).
  3. **TENANT_EXEMPT write:** `resolve` мусить `updateMany({where:{id,orgId}})` (orgId у write-where), НЕ
     `findFirst({id,orgId})→update({where:{id}})` (guard не страхує exempt-модель → race-вікно).

---

## FRONTEND

### MP-F1. onSaved контракт + модалка lifecycle

create→edit транзиція через `onSaved(cp, isNew)`; tenant-guard по live-ref; reqRef stale-drop
(bump при close, discard in-flight); dirty-form confirm.

- **Еталон:** `CounterpartyEditModal` (isNew→edit-режим); reqRef stale-drop — `GoodPickerModal.tsx:52`
  (`reqId !== reqRef.current` return, bump при close).
- **Клас багів:** stale-response від попереднього модала перезаписує новий; setState після unmount.

### MP-F2. Схема-driven UI

`COLUMNS`-масив + `panel-schema` + `useListPage` → toggle/reorder/rename/панель автоматично, без
хардкоду полів у JSX.

- **Еталон:** `useListPage.ts` (композитний хук); споживач `counterparties/page.tsx` (`CRM_COLUMNS`
  - `COUNTERPARTY_PANEL_SCHEMA` + `buildPanelFields`).
- **Клас багів:** хардкод `<th>`/`<td>` → toggle/reorder не працюють; drift список↔панель.

### MP-F3. Skip-first-run / hydration у toggle-useEffect

Persist-стан: SSR-safe дефолт у `useState`, гідратація з localStorage в ОКРЕМОМУ effect
(deps=[pageKey], `typeof window === 'undefined' return`); persist лише в user-actions, не в effect.
Skip-first-run ref скидається на зміну parent-id.

- **Еталон:** `useTableColumns.ts:48-74` (hydrate-effect окремо, persist у toggle/reorder).
- **Клас багів:** effect що пише дефолт назад → цикл/скидання вибору; дубль-fetch при зміні parent-id
  (skip-first-run ref не скинутий на CP-switch).

### MP-F4. Спільний хелпер після 3-ї копії

Третя inline-копія логіки → винести в `lib/utils`.

- **Еталон (`lib/utils.ts`):** `settlementBalanceTone` (Bug #606), `displayCounterpartyName` (Bug #139),
  `daysUntil` (4 IIFE), `UUID_RE`, `calcVatTotals`, `toIdMap`.
- **Клас багів:** N копій евристики розходяться (одну виправили, інші ні).
- **Детектор:** повтори `balance > 0 ?`, inline `[lastName, firstName].join`, inline UUID-regex поза utils.

### MP-F5. SSR-safe today

`useState(0|null)` + `useEffect(() => setTodayMs(Date.now()), [])` замість `new Date()` у render;
`daysUntil(date, nowMs)` повертає null коли `!nowMs` — SSR-safe за конструкцією.

- **Еталон:** `counterparties/[id]/PageClient.tsx` (`todayMs`) + `ExpiryBadge`; 17+ споживачів.
- **Клас багів:** `new Date()` у render → server≠client → hydration mismatch, бейджі «expired/soon» мигають.
- **Детектор:** `new Date()`/`Date.now()` у render-body (не в effect/handler).

---

## MP-F6 — Форми: react-hook-form + спільна zod-схема (ЄДИНЕ джерело валідації)

Валідація форм НЕ дублюється між фронтом і беком. Одна zod-схема у `@sto/shared` валідує обидва боки:
web через `zodResolver`, бек через `ZodValidationPipe`. Усуває клас багів «фронт каже ОК, бек 400/500».

**Схема** — `packages/shared/src/schemas/forms/<domain>.schema.ts`, з примітивів `schemas/validators.ts`
(reuse `optionalString`/`optionalUuid`/`optionalNonNegNumber` — коерсять рядкові web-поля: `'' → undefined`,
`'350' → 350`). Експорт через `schemas/forms/index.ts`. **Після зміни shared — `pnpm --filter @sto/shared build:cjs`**
(api споживає CJS `dist`, не source; web бачить source через `transpilePackages`).

```ts
// good.schema.ts
export const goodFormSchema = z.object({
  name: z.string().trim().min(1, 'Вкажіть назву товару'),
  purchasePrice: optionalNonNegNumber(),
  brandId: optionalUuid(),
  // ...
});
export type GoodFormValues = z.infer<typeof goodFormSchema>; // після парсингу (number/undefined)
export type GoodFormInput = z.input<typeof goodFormSchema>; // web-стан (рядки) для useForm
export const goodUpdateSchema = goodFormSchema.partial(); // PATCH — усі поля опційні
```

**Бек** — `@Body(new ZodValidationPipe(schema)) dto: GoodFormValues`
(`apps/api/src/common/pipes/zod-validation.pipe.ts`). Pipe дзеркалить формат 400 глобального
`validationExceptionFactory` (`{ statusCode, message: string[], error }` укр.), тож контракт відповіді
НЕ змінюється — `apiFetch` і всі споживачі працюють без змін, class-validator та zod-DTO співіснують безпечно.

**Фронт** — `useForm<GoodFormInput>({ resolver: zodResolver(goodFormSchema), defaultValues })`:

- `{...register('field')}` + `errorMessage={errors.field?.message}` → **per-field inline-помилки** (нове).
- Взаємозалежні / кастомні поля (EntityPicker, залежні селекти) — `setValue('f', v, { shouldDirty: true })` + `watch`.
- `reset(data)` при відкритті/зміні сутності → встановлює «чисту» базу; програмне заповнення НЕ вмикає dirty
  (уникнення Bug #639-класу з ручним markDirty).
- **Міст у `useDirtyForm`:** `useEffect([formState.isDirty]) → isDirty ? markDirty() : resetDirty()` —
  зберігає `DirtyConfirmDialog` + beforeunload-guard.
- `handleSubmit(onValid)` → `onValid` отримує коерснуті значення (числа — number); синхронний `savingRef`-guard
  лишається (WEB-H3 double-submit).

- **Еталон:** `apps/web/src/components/ui/GoodEditModal.tsx` (пілот); схема `good.schema.ts`.
- **Клас багів:** ручна useState-валідація розсипана по хендлерах, 1 банер помилки, рас-синк із class-validator DTO.
- **Детектор:** нова модалка з `useState`-полями + ручні `if (!x) setError(...)` перед submit → мігрувати на MP-F6.

### MP-F6.1 — Line-items через useFieldArray (масиви рядків)

Форма з масивом рядків (Invoice/PO/StockDoc lines) — `useFieldArray({ control, name: 'lines' })` замість
`useState<Line[]>`. Схема: `lines: z.array(lineSchema).default([])` (per-field помилки на шлях `['lines', i, 'field']`).

- **Еталон:** `InvoiceCreateModal.tsx` (перший useFieldArray) + `invoice.schema.ts`.
- **Read-only рядки + inline-add:** якщо існуючі рядки НЕ редагуються inline (редагування = видалити+додати),
  `fields.map` рендерить read-only рядки; окремий локальний `newLine` useState для inline-add, `append(newLine)`
  на «+», `remove(index)` на видалення. Живі значення — `watch('lines')` (не `field` з useFieldArray — воно snapshot).
- **Lines у ТІЛІ create/update (StockDoc/SupplierReturn/PO — ДОМІНУЮЧИЙ варіант, Фаза 4):** бек приймає
  `dto.lines` і створює/пересоздає рядки в атомарному `$transaction` — БЕЗ окремого `/lines`-endpoint.
  Submit ПРОСТИЙ: `handleSubmit(onValid)` → один POST/PATCH з `lines` у тілі. **Без** multi-request retry,
  createdLineRef, DELETE-diff (усе робить бек транзакційно). Ризик нижчий за Invoice-варіант.
  - **Inline-edit рядка:** `register(\`lines.${index}.quantity\`)`для прямого редагування (SupplierReturn),
АБО staging`editingLine`useState +`update(index, {...editingLine})`(PO). ⚠️ **row-match за`field.id`**
(RHF-генерований), НЕ за власним `_key`—`field.id ≠ _key`, інакше edit-row ніколи не активується
(реальний баг, спіймано у Фазі 4 review). `startEdit(line, index, field.id)`тримає`field.id`.
  - **Display/persist-поля поза схемою** (goodName/unit/unitOfMeasureId/pricedSalePrice): зберігаються у
    field-об'єкті (RHF не втрачає їх у runtime), читаються через `line as unknown as {...}` cast; при PATCH
    ті, що потрібні беку (unitOfMeasureId), беруться з `getValues('lines')` за індексом.
  - **Оманлива submit-помилка:** якщо submit читає `safeParse(getValues())` вручну (щоб повернути id, як PO
    handleCreate) — НЕ хардкодь «Оберіть X»; бери `err.issues[0].message` (українські зі схеми) + префікс
    `Рядок N:` коли `path[0]==='lines'`. Інакше line-item фейл (порожня ціна) показує помилку про шапку.
- **Multi-request submit** (коли бек не приймає lines у тілі документа, як Invoice — рядки окремими POST /lines):
  RHF-масив локальний; `handleSubmit(onValid)` рахує похідні (напр. `amount` зі суми рядків), POST шапку,
  далі цикл POST/DELETE рядків. **Retry-safety зберегти:** `createdDocRef` (не плодити дублі документа на retry),
  `initialLineIdsRef` diff для DELETE прибраних. Читати рядки через `getValues('lines')`, НЕ мутувати field-array у циклі.
- **Тип field-item ширший за схему:** локальні `_key`/`id`/`lineTotalWithVat` — у field-item, не валідуються
  (лишити `.optional()` у формовій line-схемі або widened local type).
- **Тест:** «додати позицію → рядок рендериться у таблиці» + збережені double-submit/DELETE-diff регреси.
  ⚠️ Фікстури контрагента/UUID-полів МУСЯТЬ бути валідними UUID (схема тепер `.uuid()` — старий `'cp1'` → submit блоковано).
- **SHIM-bridge для дуже великих модалок** (WorkOrder 2372р, ~700р money-логіки): коли повне
  переписування header/lines-JSX ризиковане, тримай RHF як джерело правди, але місток над старим
  useState-surface: `form`/`lines`/`parts` = `useMemo`-відбиток `watch()`; `setForm`/`setLines`/`setParts`
  = shim-и що diff-ять `getValues()` і пишуть через `setValue({shouldDirty:true})`/`replace()`. Уся наявна
  логіка читає `form.*`/`lines` без змін → money-код зберігається byte-for-byte. Row identity лишається
  `_key` (не `field.id`), бо parent не ітерує `fields` — суб-компоненти ітерують `_key`-несучий `watch()`-масив,
  а `replace()` зберігає `_key`. Валідація — гейт `workOrderFormSchema.safeParse(getValues())` перед submit.
- **UA-кома у FORM-схемах (ОБОВʼЯЗКОВО для числових полів):** free-text інпути приймають `1,5` (укр.
  роздільник). `numericString()`/`z.coerce.number()` роблять `Number('1,5')=NaN` → safeParse-гейт хибно
  блокує submit; `parseFloat('1,5')=1` — ще гірше (тихе усічення). Числові поля FORM-схем → `moneyString()` /
  `optionalMoneyNumber()` (comma-aware `.replace(',','.')`). ENDPOINT-схеми (ZodValidationPipe) не чіпати —
  туди летить уже-numeric JSON. Детектор: `grep -n "numericString()\|z\.coerce\.number\|parseFloat" *.schema.ts`.

---

## MP-F7 — i18n: багатомовність UI (react-i18next, client-side, offline)

Фундамент багатомовності під `output:'export'` (SPA). Клієнтський i18n — next-intl/RSC ВИКЛЮЧЕНО
export-обмеженням (той самий рубіж, що й Server Components). Каталоги = статичні JSON у бандлі → offline,
0 network. Дефолт українська, додано англійську.

**Інфра** — `apps/web/src/i18n/`:

- `config.ts` — i18next init (lng з `resolveInitialLocale()` sync-localStorage → no-flash), namespaces
  `common/nav/settings/statuses/format`, `previewFeatures` немає (це фронт). Double-init guard.
- `resources.ts` — статичні import каталогів (`locales/{uk,en}/*.json`) → бандлер інлайнить.
- `locale.ts` — registry `getCurrentLocale/setCurrentLocale` + `INTL_LOCALE` (uk→uk-UA, en→en-US).
- `apply.ts` — `applyLocale(l)`: i18next.changeLanguage + `<html lang>` + setCurrentLocale (format-registry).
- `enumLabel.ts` — `tEnum(map, code)` + 19 типованих обгорток (`woStatusLabel`…). Fallback-ланцюг:
  `i18n.t('statuses:MAP.CODE') || shared-uk-map[code] || code`; null/''→'—'.
- `I18nProvider` — у root layout (біля ColorModeProvider); підписаний на `languageChanged` → LIVE-фліп.
- `useLanguage()` — вибір мови (дзеркалить `useNavConfig`): localStorage+TTL + `/user-preferences` key
  `locale`. Резолюція **user-override → org-default (`OrganisationSettings.language`) → uk**.

**Зберігання**: org-default = `OrganisationSettings.language` (як `currency`/`brandTheme`); user-override =
`/user-preferences` key `locale` (value `{locale}`).

**Правила**:

- `@sto/shared` `statuses.ts` НЕ чіпати — його споживає backend (PDF україномовний). Web перекладає
  через `enumLabel`-обгортки + web-каталог `statuses.json` (uk byte-identical до shared = fallback baseline).
- Нову enum-мітку рендерити через обгортку, НЕ `LABELS[x] ?? x`. Заведення i18n-ключа+каталогу — це ще
  НЕ переклад; ОБОВ'ЯЗКОВО викликати `t()`/обгортку у місці рендера (див. GOTCHAS Bug #762).
- format.ts — per-locale memo, ISO/machine-хелпери locale-INDEPENDENT (див. GOTCHAS).
- vitest: `src/__tests__/setup.ts` імпортує `@/i18n/config` (lng='uk') → `t()` резолвить укр. у тестах.
- Детектор недо-міграції: `grep -rn "_LABELS\[" apps/web/src --include=*.tsx | grep -v __tests__`
  (лишились лише локальні мапи поза 19 обгортками — TRANSITION/RATE/VIEW/DELIVERY тощо).

Увесь (app) UI перекладено (28 namespaces, 21 батч). Свідомо поза цим блоком: backend-exception (694) —
окремий блок (споживатиме getLocale, нижче).

### MP-F7b — Backend-локаль + shared-zod повідомлення (uk/en)

Спільна zod-схема біжить на web (zodResolver) І api (safeParse), тож повідомлення НЕ можуть бути
локалізовані у місці визначення. Рішення — **messages-as-KEYS + переклад per-side**:

- **Локаль per-request**: web `buildHeaders()` (api-client.ts) шле `Accept-Language=getCurrentLocale()`;
  api `TenantContextInterceptor.resolveLocale()` кладе локаль у tenant-ALS; `getLocale()` (tenant-context.ts,
  default 'uk' поза request — BullMQ/cron/seed) читається будь-де.
- **Каталог**: `packages/shared/src/i18n/` — `translateValidation(key, locale, params?)` (fallback
  locale→uk→key), `messages.uk.ts` (byte-identical до старих рядків = baseline), `messages.en.ts`,
  `keys.ts` (V + VALIDATION_KEYS). Offline (статичний TS у бандлі).
- **Схеми**: zod-повідомлення = KEY (`.min(1,'v.good.name.required')`). issue.message = key.
- **Seams**: api `ZodValidationPipe.formatIssue` (translateValidation + getLocale + `v.fieldSuffix`);
  web `i18nZodResolver` (обгортка zodResolver, РЕКУРСИВНО перекладає nested errors — skip лише
  `message`/`ref`, НЕ `type` бо це поле, Bug #763); `validateContactFields`. 400-контракт незмінний.
- **Guard**: `validation-i18n-parity.spec` (uk===en===VALIDATION_KEYS). Новий key → у ОБИДВА каталоги.
- Правило: не забути `pnpm --filter @sto/shared build` перед api tsc/тестом (api на dist/cjs). Див. GOTCHAS.

### MP-F7c — Backend exception + class-validator локалізація (ЗАВЕРШЕНО 2026-09-19)

Розширення MP-F7b на ВЕСЬ backend-вивід. 0 захардкодженого укр у throws/zod/class-validator/filter.
Той самий каталог (`err.*` ключі, `translateError` = alias `translateValidation`), той самий `getLocale()`.

- **Exception-throws** (~693 сайтів): `throw new X(translateError('err.<module>.<what>', getLocale(), {params}))`.
  Interpolated (`Валюта "${code}"`) → `{code}`-параметр + `{{code}}` у каталозі. Import `translateError`
  з '@sto/shared' + `getLocale` з правильної глибини '../../common/tenant/tenant-context'.
- **http-exception.filter**: `mapPrismaErrorToHttp` повертає `{status, key, params?}` (НЕ рядок); `catch()`
  робить `translateError(key, getLocale(), params)`. Ключі err.prisma.P2002/P2003/P2025/… + err.internal +
  err.badRequest + err.fastifyBadRequest.
- **class-validator** (єдиний seam — `validationExceptionFactory` у validation-error.factory.ts):
  `CV_TEMPLATE_KEYS` мапить constraint→`err.cv.<constraint>` (30 ключів, isIn→isEnum). `translateLeaf`
  резолвить БУДЬ-ЯКИЙ constraint-рядок через translateError → generic-constraint дає err.cv._, а inline
  `@IsX({message:'err.dto.*'})` override (тепер ключ) дає err.dto._; не-ключ default → fallback locale→uk→
  сам рядок. getLocale(); порожній fallback → v.validationFailed. 400-контракт {statusCode,message:string[],
  error} незмінний, дзеркалить ZodValidationPipe.
- **DTO inline** (65 сайтів / 25 файлів): `@IsX({message:'err.dto.<domain>.<field>.<what>'})`.
- Каталог виріс до ~550 keys (87 v.* + 472 err.*), uk BYTE-IDENTICAL (тести асертять thrown message).
- ⚠ Pre-existing mojibake (employees/services/settings.dto) скопійовано verbatim заради byte-identity —
  окремий дефект (перекодувати початкові рядки), НЕ частина i18n.

---

## MP-B8 — Staging-реконсиляція вхідних платежів (bank-statements, 2026-09-20)

Патерн «сирі зовнішні надходження → матч → грошовий документ» (bank-statements; переюзовний для будь-якого
імпорту що створює Payment/рух після ручного/авто-рознесення). Деталі — docs/objects/bank-statements.md.

- **Staging-модель** (BankTransaction) тримає сирі дані з `externalId` (унікальний ключ джерела) +
  `status` FSM (UNMATCHED→MATCHED|IGNORED). Цільовий документ (Payment) створюється ЛИШЕ при матчі —
  НЕ ламаємо NOT NULL-інваріанти цілі (Payment.counterpartyId), «непрознесене» живе у staging.
- **Дворівнева ідемпотентність:** `@@unique(orgId, <scope>, externalId)` (повторний імпорт/pull не дублює
  staging) + `<target>Id @unique` на staging (1 документ на staging-рядок). Дзеркалить OnlinePaymentIntent→Payment.
- **CAS-захват при матчі:** `updateMany where status=UNMATCHED, <targetId>=null → MATCHED` (count===0 →
  Conflict/NotFound). Порядок: CAS-mark → create цільового (він має ВЛАСНУ транзакцію — НЕ обгортати) →
  link targetId. На помилці create → відкат UNMATCHED (retriable). Orphan (create ok, link fail) benign:
  retry → CAS-Conflict, без дублю. Зразок: bank-reconciliation.service.matchTransaction.
- **BULK-матчинг без N+1:** зібрати унікальні ключі ознак → ОДИН findMany({in}) на ознаку → Map-lookup
  (не findMany-per-row). Каскад пріоритетів (точна ознака → слабша → parse-евристика → notFound); >1 → ambiguous.
- **Файловий імпорт:** rawPreview (сира сітка) → column-mapping → previewImport (dry-run + дедуп) → applyImport
  (createMany skipDuplicates). Реюз xlsx-парсера (UA-кома parseNumber, cellText). ⚠ date-парсер МУСИТЬ мати
  round-trip guard (Bug #767: `new Date(Date.UTC(...))` тихо перекочує 31.02→03.03 → битий operationDate → FX).
- **Staging поза sync PULL_TABLES** (payer PII, серверна реконсиляція).
- **Auto-pull (Фаза 4, Privat24):** зовнішній API-провайдер за DELIVERY-зразком (client SSRF/timeout/redact +
  provider захисна mapTx з fallback-ключами + registry) + scheduler-ЛЕАФ (окремий модуль лише queue+scheduler
  — розриває цикл коли важкий feature-модуль тягне інші) + processor (repeat.every, resolveActive(kind),
  applyImport(source), авто-матч confidence===1). ⚠ **Per-item isolation у for-of loop** (Bug #768): try/catch
  МУСИТЬ охоплювати ВЕСЬ хвіст ітерації (не лише перший external-крок) — інакше збій одного елемента відкидає
  весь process()→решта пропущена. Курсор (lastPulledAt) НЕ рухати на збої write → 0 втрати (наступний pull
  повторить ідемпотентно). Тог самий патерн: nbu-fetch, delivery-poll, forEachActiveOrg-loops.
- **Multi-provider (кілька банків/провайдерів одночасно):** ексклюзивна `activate` (1 enabled per kind) НЕ
  масштабується на «орг має рахунки в N банках». Рішення — **per-entity provider-код + `resolveByCode`**
  (не `resolveActive`): додати `<Entity>.provider String?` (як `BankAccount.provider` / `CashRegister.fiscalProvider`),
  processor резолвить `provider ? resolveByCode(kind, entity.provider) : resolveActive(kind)` (legacy-fallback).
  ⚠ `resolveByCode` (provider-config.service.ts:109) шукає за `(orgId,branchId,kind,provider)+hasCreds` — **НЕ
  фільтрує по `enabled`** → кілька провайдерів із кредами співіснують, activate-ексклюзивність не чіпаємо
  (нульовий ризик). Джерело правди — per-entity provider, не enabled-прапор. Мапінг provider-код→source/enum
  через helper (не хардкод). Додати провайдера = один клас у registry-масив (Open/Closed).
- **Мінор-одиниці зовнішнього API:** деякі банк-API віддають суму у копійках (monobank amount) — `amount=minor/100`
  з `Number.isFinite` guard ПЕРЕД діленням (money-critical, легко забути; lock тестом 15000→150.00).
- **Windowing зовнішнього API з лімітом періоду:** розбити [from,to] на ≤N-денні шматки (MAX cap проти нескінченного
  циклу; from>=to→одне вироджене вікно; суміжні межі from[i+1]===to[i] без gap/overlap); rate-limit sleep МІЖ
  шматками ЛИШЕ у BullMQ-воркері (не request-шлях).

---

## MP-B13 — бренд `Money`: брендувати обчислення, не серіалізацію

`Money` (`common/utils/money.ts`) — `number` із фантомним полем. Він не змінює рантайм;
його сенс у тому, що **пропущене округлення стає помилкою типу**. Саме тому його не можна
ставити скрізь: якщо `moneyFromDecimal` стоїть на кожному читанні з БД, він перестає
означати «тут рахують гроші» і сигнал зникає.

**Брендувати — там, де значення годує арифметику, результат якої пишеться назад:**

```ts
// ✅ множиться, результат іде в БД
const unitPrice = moneyFromDecimal(existing.unitPrice);
const priceWithoutVat = money(quantity * unitPrice);

// ✅ різниця порівнюється з порогом і створює транзакцію
const paymentRemaining = money(moneyFromDecimal(inv.amount) - moneyFromDecimal(inv.paidAmount));
```

**Не брендувати — мапінг `Decimal`→JSON у `toResponseDto`:**

```ts
// ✅ лишається Number(): значення вже округлене Postgres, нової арифметики немає
return { amount: Number(inv.amount), totalVat: Number(inv.totalVat) };

// ❌ шум: бренд нічого не стереже, лише ховає справжні точки обчислення
return { amount: moneyFromDecimal(inv.amount) };
```

**Ставки й кількості — не гроші.** `vatRate`, `rateUsed`, коефіцієнти, `quantity`,
`normoHours` лишаються `Number()`: округлення до копійок на них неправильне за змістом
(кількість буває дробовою — літри, кг; `coefficient` у схемі взагалі `Decimal(18,6)`).
Якщо треба округлити кількість для читабельності у тексті помилки — явний
`Math.round(x * 100) / 100`, а не `money()`.

**Унарний мінус до `Money` заборонений** (`@typescript-eslint/no-unsafe-unary-minus`):
заперечення не зберігає інваріант бренду. У знакових акумуляторах — `sum * -1`:

```ts
// ❌ eslint error
const signed = dir === 'IN' ? sum : -sum;
// ✅
const signed = dir === 'IN' ? sum : sum * -1;
```

**Суматори округлюють РАЗ у кінці** (`sumMoney`, `sumLineTotals`) — не покроково.
Виміряно на 200 000 наборів: на сирих значеннях покрокове округлення **накопичує** помилку
(~51% розходжень), на вже-округлених рядках із БД різниці немає. Обидва суматори мусять
лишатись узгодженими — інваріант `Σ(рядки) === total` стереже
`money.invariants.spec.ts`.

**Σ(рядки) мусить дорівнювати total — навіть якщо round-once точніший** (Bug #777/#778).
Якщо per-line сума НЕ зберігається в БД, а рахується мапером на льоту
(`amount = money(q × price)`), то total теж мусить бути **сумою вже-округлених рядків**:

```ts
// ❌ round-once точніший АРИФМЕТИЧНО, але не збігається з тим, що бачить бухгалтер
const total = money(lines.reduce((s, l) => s + l.quantity * l.price, 0)); // 5.00
// ✅ Σ(відображених рядків)
const total = sumMoney(lines.map(l => money(l.quantity * l.price))); // 5.01
```

Розходиться лише на **дробових кількостях** (`quantity` — `Float`: літри, кг):
3 × (0.5 л × 3.33 ₴) → рядки 1.67 × 3 = 5.01, round-once = `money(4.995)` = 5.00.
Контраст: у `work-orders` та `invoices` дивергенція **структурно неможлива** — там
per-line `amount` зберігається в БД уже округленим, тож сума читає ті самі числа.

**Публічний тип — найцінніше застосування.** Коли `Money` стає типом ПОВЕРНЕННЯ сервісного
методу (`CashService.getBalance(): Promise<Money>`), його успадковують усі виклики, а не
лише рядки в одному файлі. Саме це дає захист «на виріст».

Застосовано: `vat.ts`, `payroll.calculator`, `settlements-account`, `invoices.service`,
`work-orders.service`, `work-order-stock-effects`, `purchase-orders.service`,
`cash.service` (баланси), `payments.service` (FX).

---

## Зведення grep-детекторів (для CI / review)

| Патерн                   | Сигнал порушення                                                                      |
| ------------------------ | ------------------------------------------------------------------------------------- |
| MP-B1/B7 SOT осі         | `type ==?= 'CHARGE'\|'PAYMENT'`; `Partial<Record<`                                    |
| MP-B2 Централізація      | `prisma.stockItem.update(`, `settlementAccount.update(`, `.delete(` поза service      |
| MP-B3 Tenant/soft-delete | `findFirst`/`findMany` без `orgId`; `where:{id}` в update                             |
| MP-B4/F1 Async guard     | `await apiFetch` → `setState` без `Ref.current !== …AtStart`                          |
| MP-B5 Config             | magic `invoiceDueDays`/`'FIFO'` поза settings                                         |
| MP-B6 Cross-field        | POST-точки без дзеркального guard + `.trim()`                                         |
| MP-B8 Міграції           | `ADD VALUE` + DML в одному файлі                                                      |
| MP-B9 Hot-path           | inline `include:`/`select:` у findAll; `take: 1000`                                   |
| MP-B10 Sentinel UUID FK  | in-band `''`-sentinel у `@db.Uuid` — тип має бути `string \| null`, не порожній рядок |
| MP-F5 SSR today          | `new Date()`/`Date.now()` у render-body                                               |
| MP-B13 Money бренд       | `money(`/`moneyFromDecimal(` у `toResponseDto`; `roundMoney(` у новому коді           |
| MP-B13 Σ(рядки)≠total    | `money(…reduce(` для total, коли mapper рахує per-line `money(q×price)` на льоту      |
