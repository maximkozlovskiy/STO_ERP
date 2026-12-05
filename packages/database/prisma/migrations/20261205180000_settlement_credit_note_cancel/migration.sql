-- BR-SETL-017: сторно кредит-ноти. Рахунок наряду іншому платнику (страхова) переносить борг
-- замовника на платника: платнику CHARGE(Invoice), замовнику CREDIT_NOTE(Invoice). Скасування такого
-- рахунку повертає борг замовнику проводкою CREDIT_NOTE_CANCEL (+1) — ledger append-only.
-- ADD VALUE — окремою міграцією: Postgres не дає використати нове значення в тій самій транзакції.
ALTER TYPE "SettlementTransactionType" ADD VALUE IF NOT EXISTS 'CREDIT_NOTE_CANCEL';
