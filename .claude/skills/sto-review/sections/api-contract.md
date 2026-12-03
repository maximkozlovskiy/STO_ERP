# sto-review — секція: API — контракт і спеки (§13, продовження)

> Частина скіла `sto-review`, продовження `api.md` (винесено 2026-12-03: `api.md` перейшов ліміт
> 36 КБ). Читати цілком разом із `api.md`, коли матриця призначила §4, §5 чи §13.
> Реальні випадки з детекторами: `../journal/api.md` (шукати, не читати цілком).

### §13 API Contract

```bash
# Frontend інтерфейси
grep -rn "^interface \|^type [A-Z]" apps/web/src/app/ --include="*.tsx" | grep -v "Props\b"
# Backend toResponseDto
grep -rn "toResponseDto\|toDto\|toDetailDto" apps/api/src/modules/ --include="*.ts" | grep -v spec
# syncVersion BigInt напряму у response
grep -rn "return\s*await\s*this\.prisma\.[a-zA-Z]\+\.\(findMany\|findFirst\|create\|update\)" \
  apps/api/src/modules/ --include="*.service.ts" | grep -v spec
# Payload spread з BigInt (Bug #128)
grep -rn "payload.*\.\.\.row\|payload:\s*row" apps/api/src/modules/ --include="*.ts" | grep -v spec
# Dynamic model lookup plural→singular (Bug #127)
grep -rn "toCamel\|snakeToCamel\|snake_to_camel" apps/api/src/ --include="*.ts" | grep -v spec
```

- [ ] Кожне обов'язкове поле frontend-`interface` повертається у `toResponseDto()`
- [ ] `Decimal` → `Number(x)` у DTO; `createdAt`: `string` (не `Date`) у фронті
- [ ] `syncVersion BigInt` **ніколи** напряму у response — `Number(row.syncVersion)` або `select` без нього
- [ ] `payload = { ...row }` → normalize loop: `if (typeof v === 'bigint') Number(v)`
- [ ] Dynamic `(prisma as any)[modelName]` → explicit `TABLE_TO_MODEL: Record<string,string>` + `if (!model) throw`
- [ ] Polymorphic `entityType` → `IsIn([...ENTITY_TYPES])` + фронт використовує ті самі константи
- [ ] **Кнопка дії, яку сервер може відхилити, показується за ОЗНАКОЮ від сервера, обчисленою тією ж
      функцією, що й відмова** — не за підмножиною полів у web. Сервер відхиляв сторно «касової»
      оплати за `sourceType` АБО `cashRegisterId` АБО рядком каси, а web дивився лише на `sourceType`:
      стара готівкова оплата показувала «Сторнувати» й діставала 400 (`paymentsInCashDesk` →
      `inCashDesk`). Grep: `git diff <base> -- apps/web/src | grep -nE "^\+.*row\.[a-zA-Z]+ === '[A-Z_]+'"`
      → для кожної умови дії знайти відмову сервера і звірити набір ознак (`journal/api.md`, 2026-10-22)
- [ ] **Змінив DTO / `@Query` / `@ApiProperty` → `pnpm gen:api-types` у тому ж коміті** (CI дрейфу
      `openapi.json` не ловить, а web, що шле параметр рядком URL, компілюється й без нього). Перевірка:
      `pnpm gen:api-types && git diff --stat -- packages/shared/openapi.json` → порожньо
- [ ] **Маршрут став ВИМАГАТИ заголовок чи поле (`Idempotency-Key` → 400) → пройти КОЖНОГО клієнта,
      не лише хуки й спільні хелпери E2E:** сирі `fetch` у `page.evaluate` сід-функцій, mobile,
      `scripts/`; і вимога — у Swagger (`@ApiHeader({ required: true })` + `gen:api-types`). Сід без
      перевірки відповіді мовчить, а тест падає далі з чужою причиною. Grep:
      `grep -rnE "fetch\(\`\\\$\{API\}/<маршрут>" apps/web/e2e` (`journal/api.md`, 2026-10-22)
- [ ] **Запис, що належить ОБ'ЄКТУ (зміна → каса), шукають за id об'єкта, без його змінюваного
      батька (`branchId`)**, якщо PATCH батька дозволяє міняти: інакше після переводу запис зникає з
      пошуку, а guard за id його бачить (`journal/api.md`, 2026-10-23)

---

## Спеки: підміна спільного модуля цілком (повний прогін, 2026-10-12)

```bash
# vi.mock спільного модуля фабрикою БЕЗ importOriginal — підозра на витік у чужі спеки
grep -rnE "vi\.mock\(['\"](\.\./)+common/" apps/api/src --include="*.spec.ts" | grep -v importOriginal
```

<!-- 2026-12-03: `dead-letter.service.spec.ts` (повний мок tenant-context, ще з Bug #764) пережив цей пункт —
     у повному прогоні впали 30 кейсів field-encryption. Детектор — на ВЕСЬ репозиторій, не лише diff. -->

- [ ] Детектор вище запускати по всьому `apps/api/src`, а не лише по файлах diff-у: витік б'є по
      ЧУЖОМУ файлу, і старий повний мок спрацьовує, коли новий імпорт змінює розклад файлів по воркерах.

- [ ] `vi.mock` модуля з `common/` (особливо `tenant/tenant-context`) — лише частковий
      (`async importOriginal => ({ ...(await importOriginal()), … })`) або відсутній, якщо типова
      поведінка годиться. Проєкт `shared` у vitest не ізолює модулі між файлами: мок без
      `runUnscoped` / `isTenantBypassed` валить `field-encryption.extension.spec.ts` і
      `for-each-active-org.spec.ts` — і лише в ПОВНОМУ прогоні (деталі — `docs/GOTCHAS.md`).
