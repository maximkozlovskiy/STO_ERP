import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Ambient tenant-контекст запиту/джоба (A1 — tenant-isolation guard).
 *
 * orgId у STO ERP приходить з JWT (`@OrgContext()` → `request.user.orgId`) як ЯВНИЙ аргумент методу —
 * ambient-контексту не було. Prisma `$extends` guard ([tenant-guard.extension.ts]) не має доступу до
 * аргументів контролера, тож потрібен AsyncLocalStorage-міст: interceptor кладе сюди orgId на весь
 * request, процесори — з `job.data.orgId`, а guard читає `getOrgId()` для create-стемпу і `isBypassed()`
 * для легітимних глобальних запитів (login/setup/share/cross-org).
 *
 * Плоский модуль (не Nest-provider), щоб guard-extension — теж плоска функція — імпортував напряму
 * без DI (дзеркалить `for-each-active-org.ts`).
 */
/** Мова відповідей per-request (i18n). Береться з Accept-Language у TenantContextInterceptor. */
export type Locale = 'uk' | 'en';

export interface TenantContext {
  /** Активний orgId для стемпу create-даних. undefined на public/unauth-роутах. */
  orgId?: string;
  /**
   * Guard пропускає запит без throw (легітимний глобальний доступ: login by email, setup-bootstrap,
   * public share-token, cross-org scheduler). Встановлюється лише через `runUnscoped`.
   */
  bypass?: boolean;
  /** Мова запиту (uk/en) для локалізації повідомлень. undefined поза request-scope. */
  locale?: Locale;
}

const tenantStore = new AsyncLocalStorage<TenantContext>();

/**
 * Виконує `fn` у межах tenant-scope. Вкладені виклики наслідують/перекривають зовнішній контекст.
 *
 * ⚠️ КРИТИЧНО: `fn` МУСИТЬ виконати (await) Prisma-запит УСЕРЕДИНІ себе. ALS-scope тримається лише поки
 * триває `fn` — якщо повернути lazy-PrismaPromise назовні й await-нути ПІСЛЯ, реальний запит виконається
 * ПОЗА scope (Prisma-запити ліниві: `.findMany()` планує, а не виконує). Тому:
 *   ✅ `runWithTenant(ctx, async () => await prisma.x.findMany(...))`
 *   ❌ `runWithTenant(ctx, () => prisma.x.findMany(...))`  // scope вийде до виконання
 */
export function runWithTenant<T>(ctx: TenantContext, fn: () => T): T {
  return tenantStore.run(ctx, fn);
}

/** Поточний orgId зі scope (undefined поза scope або на unauth-роуті). */
export function getTenantOrgId(): string | undefined {
  return tenantStore.getStore()?.orgId;
}

/** Чи активний bypass — guard тоді пропускає запит без tenant-перевірки. */
export function isTenantBypassed(): boolean {
  return tenantStore.getStore()?.bypass === true;
}

/**
 * Поточна мова запиту (uk/en). Default 'uk' коли немає scope (BullMQ-процесори, cron, seed) —
 * узгоджено з uk byte-identical fallback у shared-каталозі, тож поведінка поза request незмінна.
 */
export function getLocale(): Locale {
  return tenantStore.getStore()?.locale ?? 'uk';
}

/**
 * Accept-Language → 'uk'|'en'. Web-клієнт шле голе 'uk'|'en' (getCurrentLocale), але браузер може
 * прислати 'en-US,uk;q=0.9' — беремо перший тег, перші 2 літери. Невідоме/відсутнє → 'uk' (default).
 */
export function resolveLocale(header: string | string[] | undefined): Locale {
  const raw = Array.isArray(header) ? header[0] : header;
  if (!raw) return 'uk';
  const first = raw.split(',')[0]?.trim().slice(0, 2).toLowerCase();
  return first === 'en' ? 'en' : 'uk';
}

/**
 * Мова запиту для коду, що може працювати ПОЗА tenant-scope того самого запиту: глобальний
 * exception filter Nest викликається з `catch` роутера, тобто вже після виходу з `als.run`
 * interceptor-а — `getLocale()` там завжди 'uk'. Тому scope, якщо є, інакше — заголовок запиту.
 */
export function getRequestLocale(header: string | string[] | undefined): Locale {
  return tenantStore.getStore()?.locale ?? resolveLocale(header);
}

/**
 * Виконує `fn` з bypass=true — guard НЕ перевіряє tenant-scope для запитів усередині.
 * Обгортати ЛИШЕ явні легітимні глобальні запити (login by email, setup, public share, cross-org).
 * Зберігає наявний orgId (щоб create-стемп усередині все ще працював, якщо orgId відомий).
 *
 * ⚠️ Те саме застереження, що й runWithTenant: await Prisma-запит УСЕРЕДИНІ `fn` (не повертати lazy назовні).
 */
export function runUnscoped<T>(fn: () => T): T {
  const current = tenantStore.getStore();
  return tenantStore.run({ ...current, bypass: true }, fn);
}
