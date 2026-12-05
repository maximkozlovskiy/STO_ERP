/** Ключ знімка дашборда в Redis — одне місце для сервісу й інтерцептора скидання (BR-DASH-004). */
export function dashboardCacheKey(orgId: string): string {
  return `dashboard:summary:${orgId}`;
}
