-- BR-PAY-036: реєстр «Оплати клієнтів» фільтрує за джерелом оплати (каса / банківський рахунок /
-- без призначення) і сортує за createdAt DESC. Наявні індекси ведуть orgId + createdAt, рівність
-- sourceType не покрита — рівність ліворуч, сортування в хвості.
CREATE INDEX "payments_orgId_sourceType_createdAt_idx" ON "payments"("orgId", "sourceType", "createdAt");
