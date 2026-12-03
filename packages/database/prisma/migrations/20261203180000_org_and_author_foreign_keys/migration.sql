-- Цілісність посилань, блок 2: FK orgId → organisations (77 таблиць) і поля автора → employees (15).
--
-- Навіщо (рішення власника 2026-12-03, «цілісність тримає база»): після блоку 1
-- (20261203120000_reference_foreign_keys) розділення організацій трималось лише tenant-guard-ом
-- у Prisma, а поля автора (createdBy, paidBy, confirmedBy…) — лише конвенцією: тести вписували туди
-- випадкові id (bank_transactions 35, settlement_transactions 4, supplier_offer_batches 1), рухи складу
-- лишались з orgId неіснуючої організації (2). Гейт check-db-references тепер перевіряє будь-яке
-- поле String @db.Uuid, без винятку для orgId.
--
-- idempotency_keys_orgId_fkey уже створено міграцією 20260909180000 — тут не дублюється (схема
-- лише оголошує його, що прибирає відомий шум check-schema-drift.py).
--
-- Безпечно для оновлення на ПК клієнта — як у блоці 1: прибирання → NOT VALID → VALIDATE у DO-блоці
-- (аномалія дає WARNING, а не зупинку інсталятора).

-- 1. Прибирання посилань у нікуди: необов'язкові → NULL
UPDATE "saved_reports" x SET "createdBy" = NULL WHERE "createdBy" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "employees" p WHERE p."id" = x."createdBy");
UPDATE "batch_consumptions" x SET "createdBy" = NULL WHERE "createdBy" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "employees" p WHERE p."id" = x."createdBy");
UPDATE "price_history" x SET "createdBy" = NULL WHERE "createdBy" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "employees" p WHERE p."id" = x."createdBy");
UPDATE "stock_documents" x SET "confirmedBy" = NULL WHERE "confirmedBy" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "employees" p WHERE p."id" = x."confirmedBy");
UPDATE "payments" x SET "reversedBy" = NULL WHERE "reversedBy" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "employees" p WHERE p."id" = x."reversedBy");
UPDATE "bank_transactions" x SET "createdBy" = NULL WHERE "createdBy" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "employees" p WHERE p."id" = x."createdBy");
UPDATE "bank_transactions" x SET "matchedBy" = NULL WHERE "matchedBy" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "employees" p WHERE p."id" = x."matchedBy");
UPDATE "bank_transactions" x SET "unmatchedBy" = NULL WHERE "unmatchedBy" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "employees" p WHERE p."id" = x."unmatchedBy");
UPDATE "payroll_periods" x SET "computedBy" = NULL WHERE "computedBy" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "employees" p WHERE p."id" = x."computedBy");
UPDATE "payroll_periods" x SET "paidBy" = NULL WHERE "paidBy" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "employees" p WHERE p."id" = x."paidBy");
UPDATE "reconciliation_acts" x SET "createdBy" = NULL WHERE "createdBy" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "employees" p WHERE p."id" = x."createdBy");
UPDATE "cash_operations" x SET "createdBy" = NULL WHERE "createdBy" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "employees" p WHERE p."id" = x."createdBy");
UPDATE "dead_letter_jobs" x SET "orgId" = NULL WHERE "orgId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "organisations" p WHERE p."id" = x."orgId");
UPDATE "supplier_offer_batches" x SET "requestedBy" = NULL WHERE "requestedBy" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "employees" p WHERE p."id" = x."requestedBy");

-- 1б. Ledger (append-only): тригер незмінності вимикається ЛИШЕ на час прибирання рядків-сиріт і
-- вмикається тут же. Сироти в ledger — слід сирого DELETE у тестах dev-бази (рух складу організації,
-- якої немає; проводка з вигаданим автором); у базі клієнта їх бути не повинно, і тоді ці
-- оператори нічого не змінюють. Реверс/сторно ledger у застосунку, як і раніше, — лише компенсуючим записом.
--
-- Кожна таблиця — ОДИН DO-блок, а не окремі оператори: Prisma 7 `migrate deploy` НЕ загортає
-- міграцію в транзакцію (перевірено 2026-12-03 на 7.10.1: оператор, що впав між DISABLE і ENABLE,
-- лишив тригер вимкненим, а DELETE — закоміченим). Update.ps1 при падінні міграції лишає старі
-- контейнери працювати — тобто ledger без захисту. DO-блок атомарний: збій відкочує і прибирання,
-- і DISABLE (тригер лишається ввімкненим), а ALTER TABLE тримає блокування до кінця блоку, тож
-- запис застосунку ніколи не бачить вимкненого тригера. Збій дає WARNING (FK тоді перевірить лише
-- нові рядки — як і VALIDATE нижче), а не зупинку оновлення.
DO $$
BEGIN
  ALTER TABLE "stock_movements" DISABLE TRIGGER trg_stock_movements_immutable;
  -- рядок неіснуючої організації; на який посилається партія — лишається (WARNING у VALIDATE)
  DELETE FROM "stock_movements" x WHERE "orgId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "organisations" p WHERE p."id" = x."orgId")
    AND NOT EXISTS (SELECT 1 FROM "stock_batches" b WHERE b."stockMovementId" = x."id");
  UPDATE "stock_movements" x SET "createdBy" = NULL WHERE "createdBy" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "employees" p WHERE p."id" = x."createdBy");
  ALTER TABLE "stock_movements" ENABLE TRIGGER trg_stock_movements_immutable;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'stock_movements: прибирання сиріт пропущено (%), тригер незмінності не змінено', SQLERRM;
END $$;
DO $$
BEGIN
  ALTER TABLE "settlement_transactions" DISABLE TRIGGER trg_settlement_transactions_immutable;
  -- рядок неіснуючої організації
  DELETE FROM "settlement_transactions" x WHERE "orgId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "organisations" p WHERE p."id" = x."orgId");
  UPDATE "settlement_transactions" x SET "createdBy" = NULL WHERE "createdBy" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "employees" p WHERE p."id" = x."createdBy");
  ALTER TABLE "settlement_transactions" ENABLE TRIGGER trg_settlement_transactions_immutable;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'settlement_transactions: прибирання сиріт пропущено (%), тригер незмінності не змінено', SQLERRM;
END $$;

-- 2. Ключі: NOT VALID (діє одразу для нових записів) + VALIDATE, що не зупиняє оновлення
ALTER TABLE "saved_reports" ADD CONSTRAINT "saved_reports_createdBy_fkey" FOREIGN KEY ("createdBy") REFERENCES "employees"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "auth_accounts" ADD CONSTRAINT "auth_accounts_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "zones" ADD CONSTRAINT "zones_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "lifts" ADD CONSTRAINT "lifts_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "warehouses" ADD CONSTRAINT "warehouses_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "counterparty_status_links" ADD CONSTRAINT "counterparty_status_links_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "good_status_links" ADD CONSTRAINT "good_status_links_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "counterparty_contracts" ADD CONSTRAINT "counterparty_contracts_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "customer_garages" ADD CONSTRAINT "customer_garages_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "vehicles" ADD CONSTRAINT "vehicles_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "vehicle_nodes" ADD CONSTRAINT "vehicle_nodes_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "work_categories" ADD CONSTRAINT "work_categories_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "good_categories" ADD CONSTRAINT "good_categories_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "works" ADD CONSTRAINT "works_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "brands" ADD CONSTRAINT "brands_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "brand_synonyms" ADD CONSTRAINT "brand_synonyms_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "counterparty_import_mappings" ADD CONSTRAINT "counterparty_import_mappings_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "goods" ADD CONSTRAINT "goods_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "good_barcodes" ADD CONSTRAINT "good_barcodes_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "good_uom" ADD CONSTRAINT "good_uom_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "units_of_measure" ADD CONSTRAINT "units_of_measure_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "services" ADD CONSTRAINT "services_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "work_orders" ADD CONSTRAINT "work_orders_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "work_order_lines" ADD CONSTRAINT "work_order_lines_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "work_order_parts" ADD CONSTRAINT "work_order_parts_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "invoice_lines" ADD CONSTRAINT "invoice_lines_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "maintenance_schedules" ADD CONSTRAINT "maintenance_schedules_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "completion_acts" ADD CONSTRAINT "completion_acts_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "stock_items" ADD CONSTRAINT "stock_items_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_createdBy_fkey" FOREIGN KEY ("createdBy") REFERENCES "employees"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "stock_batches" ADD CONSTRAINT "stock_batches_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "batch_consumptions" ADD CONSTRAINT "batch_consumptions_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "batch_consumptions" ADD CONSTRAINT "batch_consumptions_createdBy_fkey" FOREIGN KEY ("createdBy") REFERENCES "employees"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "pricing_rules" ADD CONSTRAINT "pricing_rules_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "pricing_rule_goods" ADD CONSTRAINT "pricing_rule_goods_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "price_history" ADD CONSTRAINT "price_history_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "price_history" ADD CONSTRAINT "price_history_createdBy_fkey" FOREIGN KEY ("createdBy") REFERENCES "employees"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "purchase_orders" ADD CONSTRAINT "purchase_orders_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "purchase_order_lines" ADD CONSTRAINT "purchase_order_lines_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "purchase_lists" ADD CONSTRAINT "purchase_lists_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "purchase_list_items" ADD CONSTRAINT "purchase_list_items_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "supplier_returns" ADD CONSTRAINT "supplier_returns_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "supplier_return_lines" ADD CONSTRAINT "supplier_return_lines_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "supplier_payments" ADD CONSTRAINT "supplier_payments_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "stock_documents" ADD CONSTRAINT "stock_documents_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "stock_documents" ADD CONSTRAINT "stock_documents_confirmedBy_fkey" FOREIGN KEY ("confirmedBy") REFERENCES "employees"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "stock_document_lines" ADD CONSTRAINT "stock_document_lines_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "payments" ADD CONSTRAINT "payments_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "payments" ADD CONSTRAINT "payments_reversedBy_fkey" FOREIGN KEY ("reversedBy") REFERENCES "employees"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "online_payment_intents" ADD CONSTRAINT "online_payment_intents_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "bank_transactions" ADD CONSTRAINT "bank_transactions_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "bank_transactions" ADD CONSTRAINT "bank_transactions_createdBy_fkey" FOREIGN KEY ("createdBy") REFERENCES "employees"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "bank_transactions" ADD CONSTRAINT "bank_transactions_matchedBy_fkey" FOREIGN KEY ("matchedBy") REFERENCES "employees"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "bank_transactions" ADD CONSTRAINT "bank_transactions_unmatchedBy_fkey" FOREIGN KEY ("unmatchedBy") REFERENCES "employees"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "branch_provider_configs" ADD CONSTRAINT "branch_provider_configs_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "settlement_accounts" ADD CONSTRAINT "settlement_accounts_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "settlement_transactions" ADD CONSTRAINT "settlement_transactions_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "settlement_transactions" ADD CONSTRAINT "settlement_transactions_createdBy_fkey" FOREIGN KEY ("createdBy") REFERENCES "employees"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "payroll_periods" ADD CONSTRAINT "payroll_periods_computedBy_fkey" FOREIGN KEY ("computedBy") REFERENCES "employees"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "payroll_periods" ADD CONSTRAINT "payroll_periods_paidBy_fkey" FOREIGN KEY ("paidBy") REFERENCES "employees"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "payroll_lines" ADD CONSTRAINT "payroll_lines_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "payroll_line_work_orders" ADD CONSTRAINT "payroll_line_work_orders_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "reconciliation_acts" ADD CONSTRAINT "reconciliation_acts_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "reconciliation_acts" ADD CONSTRAINT "reconciliation_acts_createdBy_fkey" FOREIGN KEY ("createdBy") REFERENCES "employees"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "cash_operations" ADD CONSTRAINT "cash_operations_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "cash_operations" ADD CONSTRAINT "cash_operations_createdBy_fkey" FOREIGN KEY ("createdBy") REFERENCES "employees"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "cash_shifts" ADD CONSTRAINT "cash_shifts_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "branch_settings" ADD CONSTRAINT "branch_settings_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "notification_channel_configs" ADD CONSTRAINT "notification_channel_configs_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "notification_logs" ADD CONSTRAINT "notification_logs_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "integration_logs" ADD CONSTRAINT "integration_logs_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "dead_letter_jobs" ADD CONSTRAINT "dead_letter_jobs_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "calendar_slots" ADD CONSTRAINT "calendar_slots_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "sync_jobs" ADD CONSTRAINT "sync_jobs_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "user_preferences" ADD CONSTRAINT "user_preferences_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "supplier_connections" ADD CONSTRAINT "supplier_connections_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "supplier_offer_batches" ADD CONSTRAINT "supplier_offer_batches_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "supplier_offer_batches" ADD CONSTRAINT "supplier_offer_batches_requestedBy_fkey" FOREIGN KEY ("requestedBy") REFERENCES "employees"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "supplier_offer_requests" ADD CONSTRAINT "supplier_offer_requests_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "supplier_offers" ADD CONSTRAINT "supplier_offers_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "supplier_catalog_items" ADD CONSTRAINT "supplier_catalog_items_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "supplier_orders" ADD CONSTRAINT "supplier_orders_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "supplier_order_lines" ADD CONSTRAINT "supplier_order_lines_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "domain_events" ADD CONSTRAINT "domain_events_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "automation_rules" ADD CONSTRAINT "automation_rules_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "automation_runs" ADD CONSTRAINT "automation_runs_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "employee_notifications" ADD CONSTRAINT "employee_notifications_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "telegram_subscriptions" ADD CONSTRAINT "telegram_subscriptions_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "telegram_link_codes" ADD CONSTRAINT "telegram_link_codes_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;

DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT c.conrelid::regclass AS tbl, c.conname FROM pg_constraint c
           WHERE c.contype = 'f' AND NOT c.convalidated AND c.conname = ANY (ARRAY[
             'saved_reports_createdBy_fkey',
             'auth_accounts_orgId_fkey',
             'zones_orgId_fkey',
             'lifts_orgId_fkey',
             'warehouses_orgId_fkey',
             'counterparty_status_links_orgId_fkey',
             'good_status_links_orgId_fkey',
             'counterparty_contracts_orgId_fkey',
             'customer_garages_orgId_fkey',
             'vehicles_orgId_fkey',
             'vehicle_nodes_orgId_fkey',
             'work_categories_orgId_fkey',
             'good_categories_orgId_fkey',
             'works_orgId_fkey',
             'brands_orgId_fkey',
             'brand_synonyms_orgId_fkey',
             'counterparty_import_mappings_orgId_fkey',
             'goods_orgId_fkey',
             'good_barcodes_orgId_fkey',
             'good_uom_orgId_fkey',
             'units_of_measure_orgId_fkey',
             'services_orgId_fkey',
             'work_orders_orgId_fkey',
             'work_order_lines_orgId_fkey',
             'work_order_parts_orgId_fkey',
             'invoice_lines_orgId_fkey',
             'maintenance_schedules_orgId_fkey',
             'completion_acts_orgId_fkey',
             'stock_items_orgId_fkey',
             'stock_movements_orgId_fkey',
             'stock_movements_createdBy_fkey',
             'stock_batches_orgId_fkey',
             'batch_consumptions_orgId_fkey',
             'batch_consumptions_createdBy_fkey',
             'pricing_rules_orgId_fkey',
             'pricing_rule_goods_orgId_fkey',
             'price_history_orgId_fkey',
             'price_history_createdBy_fkey',
             'purchase_orders_orgId_fkey',
             'purchase_order_lines_orgId_fkey',
             'purchase_lists_orgId_fkey',
             'purchase_list_items_orgId_fkey',
             'supplier_returns_orgId_fkey',
             'supplier_return_lines_orgId_fkey',
             'supplier_payments_orgId_fkey',
             'stock_documents_orgId_fkey',
             'stock_documents_confirmedBy_fkey',
             'stock_document_lines_orgId_fkey',
             'invoices_orgId_fkey',
             'payments_orgId_fkey',
             'payments_reversedBy_fkey',
             'online_payment_intents_orgId_fkey',
             'bank_transactions_orgId_fkey',
             'bank_transactions_createdBy_fkey',
             'bank_transactions_matchedBy_fkey',
             'bank_transactions_unmatchedBy_fkey',
             'branch_provider_configs_orgId_fkey',
             'settlement_accounts_orgId_fkey',
             'settlement_transactions_orgId_fkey',
             'settlement_transactions_createdBy_fkey',
             'payroll_periods_computedBy_fkey',
             'payroll_periods_paidBy_fkey',
             'payroll_lines_orgId_fkey',
             'payroll_line_work_orders_orgId_fkey',
             'reconciliation_acts_orgId_fkey',
             'reconciliation_acts_createdBy_fkey',
             'cash_operations_orgId_fkey',
             'cash_operations_createdBy_fkey',
             'cash_shifts_orgId_fkey',
             'branch_settings_orgId_fkey',
             'notification_channel_configs_orgId_fkey',
             'notification_logs_orgId_fkey',
             'integration_logs_orgId_fkey',
             'dead_letter_jobs_orgId_fkey',
             'calendar_slots_orgId_fkey',
             'sync_jobs_orgId_fkey',
             'user_preferences_orgId_fkey',
             'supplier_connections_orgId_fkey',
             'supplier_offer_batches_orgId_fkey',
             'supplier_offer_batches_requestedBy_fkey',
             'supplier_offer_requests_orgId_fkey',
             'supplier_offers_orgId_fkey',
             'supplier_catalog_items_orgId_fkey',
             'supplier_orders_orgId_fkey',
             'supplier_order_lines_orgId_fkey',
             'domain_events_orgId_fkey',
             'automation_rules_orgId_fkey',
             'automation_runs_orgId_fkey',
             'employee_notifications_orgId_fkey',
             'telegram_subscriptions_orgId_fkey',
             'telegram_link_codes_orgId_fkey'
           ])
  LOOP
    BEGIN
      EXECUTE format('ALTER TABLE %s VALIDATE CONSTRAINT %I', r.tbl, r.conname);
    EXCEPTION WHEN foreign_key_violation THEN
      RAISE WARNING 'FK % на % не пройшов перевірку наявних рядків — діє лише для нових записів', r.conname, r.tbl;
    END;
  END LOOP;
END $$;
