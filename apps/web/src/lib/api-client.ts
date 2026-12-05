import { TOKEN_KEY } from './auth';
import { ApiError, NetworkError, fetchOrNetworkError, isApiError } from './network-error';
import { getCurrentLocale } from '@/i18n/locale';
import { filenameFromDisposition } from './download';

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3000';
// API-версіонування (backend #3): усі бізнес-роути під /api/v1. Version-neutral винятки
// (health, public/work-orders) б'ються напряму по /api/... — вони не проходять через apiFetch.
const API_BASE = `${API_URL}/api/v1`;

function getToken(): string | null {
  if (typeof window === 'undefined') return null;
  return sessionStorage.getItem(TOKEN_KEY);
}

/**
 * Спільна побудова заголовків для всіх 4 fetch-обгорток. Accept-Language=getCurrentLocale() (uk/en)
 * на КОЖНОМУ запиті (вкл. public/unauth) → бек локалізує zod/повідомлення per-request (ALS getLocale).
 * json → Content-Type (не для multipart — браузер сам ставить boundary; не для порожнього body).
 */
function buildHeaders(opts: {
  json?: boolean;
  auth?: string | null;
  extra?: HeadersInit;
}): HeadersInit {
  return {
    'Accept-Language': getCurrentLocale(),
    ...(opts.json ? { 'Content-Type': 'application/json' } : {}),
    ...(opts.auth ? { Authorization: `Bearer ${opts.auth}` } : {}),
    ...opts.extra,
  };
}

// R3 (pre-prod re-review): сигналимо SyncIndicator про доступність ЛОКАЛЬНОГО API. navigator.onLine
// ловить лише browser-offline, але найімовірніший LAN-збій — «сервер СТО впав, робоча станція онлайн»:
// тоді navigator.onLine=true, а кожен запит кидає network-error. Тут при мережевій помилці шлемо
// 'offline', при успішній відповіді — 'idle' (відновлення). Індикатор слухає 'sto:sync-status'.
function emitSyncStatus(status: 'idle' | 'offline'): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent('sto:sync-status', { detail: { status } }));
}

export { ApiError, isApiError, NetworkError };

function setToken(token: string): void {
  if (typeof window !== 'undefined') sessionStorage.setItem(TOKEN_KEY, token);
}

function clearToken(): void {
  if (typeof window !== 'undefined') sessionStorage.removeItem(TOKEN_KEY);
}

/**
 * Спільний парсинг error-body → throw Error. NestJS class-validator повертає `message: string[]`
 * при 400 → join '; '; інакше рядок; не-JSON body → fallback. Централізує 3 копії цієї логіки
 * (apiFetch/apiBlobFetch/apiMultipartFetch). Ніколи не повертає — завжди кидає.
 * (_publicFetch має інший fallback для non-JSON vs null-message → лишений inline.)
 */
async function throwFromResponse(res: Response, fallback: string): Promise<never> {
  const body = (await res.json().catch(() => ({ message: fallback }))) as {
    message?: string | string[];
    code?: string;
  };
  const msg = Array.isArray(body.message) ? body.message.join('; ') : (body.message ?? fallback);
  throw new ApiError(msg, res.status, body.code);
}

// Dedup concurrent token refreshes. On token expiry a burst of parallel 401s (several
// TanStack queries re-firing at once) would each POST /auth/refresh. Since /auth/refresh is
// now rate-limited (30/min, @SkipThrottle removed — owner decision 2026-10-24), an un-deduped
// burst can exceed the limit → 429 → tryRefresh returns null → forced logout mid-session.
// Mirror the GET-dedup pattern above: the first caller starts the POST; concurrent callers
// await the SAME promise; it is cleared when it settles so the next expiry starts a fresh one.
// Bug #966: a throttled refresh (429) is TRANSIENT, not a dead session. tryRefresh signals it
// with THROTTLED so the 401-handlers below retry later instead of clearing the token and
// redirecting to /login — a forced logout on a transient throttle is a worse failure than a
// momentary 401 that resolves on the next poll.
const THROTTLED = Symbol('refresh-throttled');
type RefreshResult = string | null | typeof THROTTLED;

let refreshInFlight: Promise<RefreshResult> | null = null;

async function tryRefresh(): Promise<RefreshResult> {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = doRefresh().finally(() => {
    refreshInFlight = null;
  });
  return refreshInFlight;
}

async function doRefresh(): Promise<RefreshResult> {
  try {
    const res = await fetch(`${API_BASE}/auth/refresh`, {
      method: 'POST',
      credentials: 'include',
      headers: buildHeaders({}),
    });
    // 429: refresh is rate-limited (30/min per IP, @SkipThrottle removed in security Stage 2).
    // Do NOT treat a throttle as an invalid session — surface it so callers back off and retry.
    if (res.status === 429) return THROTTLED;
    if (!res.ok) return null;
    const data = (await res.json()) as { accessToken?: string };
    if (data.accessToken) {
      setToken(data.accessToken);
      return data.accessToken;
    }
    return null;
  } catch {
    return null;
  }
}

// Dedup identical in-flight GET requests — prevents double-fetch on StrictMode
// double-invoke and rapid UI interactions hitting the same endpoint.
const inFlight = new Map<string, Promise<unknown>>();

/**
 * Спільний 401→refresh→retry для всіх трьох авторизованих обгорток (apiFetch/apiBlob/apiMultipart).
 * `makeRequest(token)` — як кожна обгортка будує свій fetch (різні метод/тіло/заголовки).
 * Повертає остаточний Response, АБО null — коли сесія справді мертва: токен скинуто й виконано
 * redirect на /login, викликач має завершитись без кидання (apiFetch повертає undefined).
 * 429 (throttle) — транзієнт (Bug #966): кидаємо «тимчасово перевантажений», НЕ логаутимо.
 * `sessionExpired` — текст для випадку мертвої сесії, якщо обгортці треба кинути (blob/multipart).
 */
async function fetchWithRefresh(
  makeRequest: (token: string | null) => Promise<Response>,
  sessionExpired?: string,
): Promise<Response | null> {
  const res = await makeRequest(getToken());
  if (res.status !== 401) return res;

  const newToken = await tryRefresh();
  if (newToken === THROTTLED) {
    throw new Error('Сервіс тимчасово перевантажений, спробуйте ще раз');
  }
  if (newToken) return makeRequest(newToken);

  clearToken();
  if (typeof window !== 'undefined') window.location.replace('/login');
  if (sessionExpired) throw new Error(sessionExpired);
  return null;
}

export async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const method = (init?.method ?? 'GET').toUpperCase();
  // Only dedup plain GETs. A request carrying an AbortSignal must NOT share a promise:
  // if caller A aborts, the underlying fetch rejects and that rejection would wrongly
  // propagate to caller B who never aborted. Such callers always run their own fetch.
  if (method === 'GET' && !init?.signal) {
    const key = path;
    const existing = inFlight.get(key);
    if (existing) return existing as Promise<T>;
    const promise = _apiFetch<T>(path, init).finally(() => inFlight.delete(key));
    inFlight.set(key, promise);
    return promise;
  }
  return _apiFetch<T>(path, init);
}

/**
 * BR-DASH-004: успішний запис (не-GET) повідомляє застосунок, що дані змінились, — `QueryProvider`
 * перезапитує дашборд, якщо він відкритий. `/auth/*` (вхід, оновлення токена, вихід) — не дані.
 */
export const DATA_CHANGED_EVENT = 'sto:data-changed';

function notifyDataChanged(method: string, path: string): void {
  if (typeof window === 'undefined' || method === 'GET' || method === 'HEAD') return;
  if (path.startsWith('/auth/')) return;
  window.dispatchEvent(new Event(DATA_CHANGED_EVENT));
}

async function _apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  // Only add Content-Type: application/json when there is a body to send.
  // Sending Content-Type: application/json with an empty body causes Fastify to
  // attempt JSON parsing → SyntaxError → 500 (e.g. PATCH /booking/:id/confirm).
  const hasBody = init?.body != null;
  // makeRequest also carries this wrapper's offline-signal logic (only apiFetch feeds the
  // SyncIndicator), so it fires around the refresh-retry too, not just the first attempt:
  // T3: втрата зв'язку з локальним API → запит НЕ виконано. Черги offline-запису немає (система
  // працює в LAN, але не накопичує мутації для подальшої синхронізації) — просто прокидаємо помилку,
  // а SyncIndicator показує «Офлайн — збереження недоступне». Fake pending-ops лічильник прибрано.
  // Bug #839: скасований запит (AbortController) — це НЕ втрата зв'язку, індикатор не чіпаємо.
  const makeRequest = async (accessToken: string | null): Promise<Response> => {
    const res = await fetchOrNetworkError(
      `${API_BASE}${path}`,
      {
        credentials: 'include',
        ...init,
        headers: buildHeaders({ json: hasBody, auth: accessToken, extra: init?.headers }),
      },
      () => emitSyncStatus('offline'),
    );
    // R3: успішна відповідь від локального API → відновлення зв'язку (скидає 'offline' у indicator).
    emitSyncStatus('idle');
    return res;
  };

  // Silent token refresh on 401; null = dead session (token cleared, redirected to /login).
  const res = await fetchWithRefresh(makeRequest);
  if (res === null) return undefined as T;

  if (!res.ok) {
    await throwFromResponse(res, res.statusText);
  }
  notifyDataChanged((init?.method ?? 'GET').toUpperCase(), path);

  // 204 No Content
  if (res.status === 204) return undefined as T;

  return (await res.json()) as T;
}

/** POST із JSON-тілом (тіло не передано — без тіла). Заголовки — додатково, напр. Idempotency-Key. */
export function apiPost<T>(
  path: string,
  body?: unknown,
  headers?: Record<string, string>,
): Promise<T> {
  return apiFetch<T>(path, {
    method: 'POST',
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    ...(headers ? { headers } : {}),
  });
}

/**
 * Bug #77: PDF/blob downloads must also do silent refresh on 401.
 * Same auth/refresh logic as `apiFetch`, but returns the raw Response (no JSON parsing).
 */
async function fetchFileResponse(path: string, init?: RequestInit): Promise<Response> {
  const res = await fetchWithRefresh(
    accessToken =>
      fetchOrNetworkError(`${API_BASE}${path}`, {
        credentials: 'include',
        ...init,
        headers: buildHeaders({ auth: accessToken, extra: init?.headers }),
      }),
    'Сесія застаріла, увійдіть знову',
  );
  // null unreachable here (sessionExpired passed → throws on dead session); narrow for TS.
  if (res === null) throw new Error('Сесія застаріла, увійдіть знову');

  if (!res.ok) {
    await throwFromResponse(res, `Помилка завантаження файлу (${res.status})`);
  }
  return res;
}

/** Файл із сервера як `Blob` (PDF для друку, вкладення). */
export async function apiBlobFetch(path: string, init?: RequestInit): Promise<Blob> {
  const res = await fetchFileResponse(path, init);
  return await res.blob();
}

/**
 * Файл із сервера разом з його ім'ям із `Content-Disposition` («Рахунок-INV-1.xlsx»). Заголовка
 * не видно (проксі чи CORS його сховали) — ім'я `fallback`.
 */
export async function apiFileFetch(
  path: string,
  fallback: string,
): Promise<{ blob: Blob; filename: string }> {
  const res = await fetchFileResponse(path);
  const filename = filenameFromDisposition(res.headers.get('content-disposition'), fallback);
  return { blob: await res.blob(), filename };
}

/**
 * Bug #85: multipart/form-data upload з silent refresh.
 * `apiFetch` фіксує Content-Type=application/json — не підходить для FormData.
 * Browser сам додасть `multipart/form-data; boundary=...` — НЕ задавай Content-Type вручну.
 */
export async function apiMultipartFetch<T>(
  path: string,
  formData: FormData,
  init?: Omit<RequestInit, 'body' | 'headers'>,
): Promise<T> {
  const res = await fetchWithRefresh(
    accessToken =>
      fetchOrNetworkError(`${API_BASE}${path}`, {
        method: 'POST',
        credentials: 'include',
        ...init,
        headers: buildHeaders({ auth: accessToken }),
        body: formData,
      }),
    'Сесія застаріла, увійдіть знову',
  );
  if (res === null) throw new Error('Сесія застаріла, увійдіть знову');

  if (!res.ok) {
    await throwFromResponse(res, `Помилка завантаження (${res.status})`);
  }
  notifyDataChanged((init?.method ?? 'POST').toUpperCase(), path);

  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

/**
 * Bug #292/#293: публічні сторінки (`/`, `/setup`, `/booking`, `/login`, `/403`) НЕ повинні
 * використовувати `apiFetch` — той надсилає Authorization header зі stale токена і при 401
 * робить `window.location.replace('/login')`. Це ламає setup wizard / root redirect logic.
 *
 * `publicFetch` шле raw `fetch` БЕЗ Authorization, БЕЗ refresh, БЕЗ auto-redirect.
 * Використовувати тільки для публічних endpoint-ів (`/setup/status`, `/setup/init`, `/booking/*`).
 */
export async function publicFetch<T>(path: string, init?: RequestInit): Promise<T> {
  return _publicFetch<T>(API_BASE, path, init);
}

/**
 * Bug #761: version-neutral публічні роути (public/work-orders — share-лінки на кошторис
 * зі SMS/email) НЕ версіонуються: бекенд монтує їх під /api/... (VERSION_NEUTRAL), а НЕ під
 * /api/v1/... . Звичайний publicFetch додає /api/v1 → routing-404 «Cannot GET /api/v1/public/...»
 * → публічна сторінка кошторису завжди показувала «Посилання не дійсне». `publicNeutralFetch`
 * б'є напряму по /api/<path> (без версії), дзеркалячи бекендний VERSION_NEUTRAL-контракт.
 * Використовувати ЛИШЕ для version-neutral публічних роутів (public/work-orders, health).
 */
export async function publicNeutralFetch<T>(path: string, init?: RequestInit): Promise<T> {
  return _publicFetch<T>(`${API_URL}/api`, path, init);
}

async function _publicFetch<T>(base: string, path: string, init?: RequestInit): Promise<T> {
  const hasBody = init?.body != null;
  const res = await fetchOrNetworkError(`${base}${path}`, {
    ...init,
    headers: buildHeaders({ json: hasBody, extra: init?.headers }),
  });

  if (!res.ok) {
    // NestJS class-validator повертає `message: string[]` при 400 — join '; '.
    const body = (await res.json().catch(() => ({ message: res.statusText }))) as {
      message?: string | string[];
      code?: string;
    };
    const msg = Array.isArray(body.message)
      ? body.message.join('; ')
      : (body.message ?? `HTTP ${res.status}`);
    throw new ApiError(msg, res.status, body.code);
  }

  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}
