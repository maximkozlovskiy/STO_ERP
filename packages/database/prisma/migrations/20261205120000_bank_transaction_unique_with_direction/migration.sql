-- Ключ дубля банківської транзакції — з напрямом (BR-BANK-002, рішення власника 2026-10-30):
-- той самий externalId з іншим напрямом — інша транзакція. Наявні рядки унікальні за вужчим
-- ключем (orgId, bankAccountId, externalId), тож новий ширший ключ конфліктів не дає.
DROP INDEX IF EXISTS "bank_transactions_orgId_bankAccountId_externalId_key";
CREATE UNIQUE INDEX "bank_transactions_orgId_bankAccountId_externalId_direction_key"
  ON "bank_transactions"("orgId", "bankAccountId", "externalId", "direction");
