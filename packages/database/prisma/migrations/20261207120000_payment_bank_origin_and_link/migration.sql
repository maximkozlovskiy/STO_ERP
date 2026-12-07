-- BR-PAY-037 (походження оплати з рядка виписки) і BR-BANK-050 (рядок виписки підтверджує наявні оплати
-- клієнтів: переказ 1:1 чи пакет еквайра з комісією). Рішення власника 2026-12-07, TECH-DEBT (б) №32 етап 2.

-- AlterEnum
ALTER TYPE "BankTransactionMatchType" ADD VALUE 'PAYMENT_LINK';

-- AlterTable
ALTER TABLE "payments" ADD COLUMN     "originBankTransactionId" UUID,
ADD COLUMN     "settledBankTransactionId" UUID;

-- AlterTable
ALTER TABLE "bank_transactions" ADD COLUMN     "feeAmount" DECIMAL(12,2);

-- CreateIndex
CREATE INDEX "payments_orgId_settledBankTransactionId_idx" ON "payments"("orgId", "settledBankTransactionId");

-- CreateIndex
CREATE INDEX "payments_orgId_originBankTransactionId_idx" ON "payments"("orgId", "originBankTransactionId");

-- CreateIndex
CREATE INDEX "payments_orgId_bankAccountId_createdAt_idx" ON "payments"("orgId", "bankAccountId", "createdAt");

-- AddForeignKey
ALTER TABLE "payments" ADD CONSTRAINT "payments_originBankTransactionId_fkey" FOREIGN KEY ("originBankTransactionId") REFERENCES "bank_transactions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payments" ADD CONSTRAINT "payments_settledBankTransactionId_fkey" FOREIGN KEY ("settledBankTransactionId") REFERENCES "bank_transactions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Backfill походження: кожна оплата, на яку зараз указує рознесений рядок виписки, створена з нього
-- (до цієї міграції рядок міг лише СТВОРИТИ оплату — прив'язки до наявних не було). Оплати, чий рядок
-- уже звільнено сторно (BR-BANK-040), зв'язку не мають — відновити їх нема з чого.
UPDATE "payments" p
SET "originBankTransactionId" = bt."id"
FROM "bank_transactions" bt
WHERE bt."paymentId" = p."id"
  AND bt."orgId" = p."orgId"
  AND p."originBankTransactionId" IS NULL;
