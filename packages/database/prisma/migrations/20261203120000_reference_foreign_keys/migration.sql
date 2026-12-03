-- Цілісність посилань: зовнішні ключі для 40 полів-посилань, що жили без FK.
--
-- Навіщо (аудит 2026-12-03, правило власника «цілісність тримає база»): soft delete прибирає
-- фізичне видалення, але посилання на неіснуючий рядок база ловить ЛИШЕ зовнішнім ключем. У dev-базі
-- набралось понад три тисячі посилань у нікуди (calendar_slots.employeeId, price_history.batchId,
-- supplier_offers.matchedGoodId…) — їх лишав сирий DELETE в інтеграційних спеках.
-- Нове поле-посилання без FK тепер не пропускає гейт scripts/check-db-references.py.
--
-- Безпечно для оновлення на ПК клієнта:
--   1) посилання в нікуди прибираються ДО ключів: необов'язкові — у NULL; обов'язкові в рядках
--      без власника (налаштування провайдера неіснуючої філії, сповіщення неіснуючого працівника) —
--      рядок видаляється, бо він нічий і ніде не показується;
--   2) ключ ставиться NOT VALID (нові записи захищені одразу), потім VALIDATE. Якщо в базі клієнта
--      лишилась невідома аномалія, VALIDATE не зупиняє оновлення — пише WARNING, а ключ лишається
--      чинним для нових записів. Стан перевіряє schema-integrity.integration.spec.ts (convalidated).

-- 1. Прибирання посилань у нікуди
UPDATE "counterparties" x SET "marketingConsentById" = NULL WHERE "marketingConsentById" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "employees" p WHERE p."id" = x."marketingConsentById");
UPDATE "warranties" x SET "workOrderLineId" = NULL WHERE "workOrderLineId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "work_order_lines" p WHERE p."id" = x."workOrderLineId");
UPDATE "warranties" x SET "workOrderPartId" = NULL WHERE "workOrderPartId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "work_order_parts" p WHERE p."id" = x."workOrderPartId");
UPDATE "price_history" x SET "batchId" = NULL WHERE "batchId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "stock_batches" p WHERE p."id" = x."batchId");
UPDATE "purchase_list_items" x SET "offerConnectionId" = NULL WHERE "offerConnectionId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "supplier_connections" p WHERE p."id" = x."offerConnectionId");
UPDATE "purchase_list_items" x SET "originalGoodId" = NULL WHERE "originalGoodId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "goods" p WHERE p."id" = x."originalGoodId");
UPDATE "payments" x SET "onlinePaymentIntentId" = NULL WHERE "onlinePaymentIntentId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "online_payment_intents" p WHERE p."id" = x."onlinePaymentIntentId");
UPDATE "payments" x SET "reversalCashOperationId" = NULL WHERE "reversalCashOperationId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "cash_operations" p WHERE p."id" = x."reversalCashOperationId");
UPDATE "online_payment_intents" x SET "invoiceId" = NULL WHERE "invoiceId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "invoices" p WHERE p."id" = x."invoiceId");
UPDATE "online_payment_intents" x SET "workOrderId" = NULL WHERE "workOrderId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "work_orders" p WHERE p."id" = x."workOrderId");
UPDATE "online_payment_intents" x SET "paymentId" = NULL WHERE "paymentId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "payments" p WHERE p."id" = x."paymentId");
DELETE FROM "branch_provider_configs" x WHERE "branchId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "garage_branches" p WHERE p."id" = x."branchId"); -- рядок без власника
UPDATE "payroll_periods" x SET "branchId" = NULL WHERE "branchId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "garage_branches" p WHERE p."id" = x."branchId");
UPDATE "cash_operations" x SET "cashShiftId" = NULL WHERE "cashShiftId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "cash_shifts" p WHERE p."id" = x."cashShiftId");
UPDATE "cash_operations" x SET "counterpartyId" = NULL WHERE "counterpartyId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "counterparties" p WHERE p."id" = x."counterpartyId");
UPDATE "cash_operations" x SET "employeeId" = NULL WHERE "employeeId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "employees" p WHERE p."id" = x."employeeId");
UPDATE "cash_operations" x SET "reversalOfId" = NULL WHERE "reversalOfId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "cash_operations" p WHERE p."id" = x."reversalOfId");
UPDATE "cash_shifts" x SET "openedById" = NULL WHERE "openedById" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "employees" p WHERE p."id" = x."openedById");
UPDATE "organisation_settings" x SET "defaultVatRateId" = NULL WHERE "defaultVatRateId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "tax_rates" p WHERE p."id" = x."defaultVatRateId");
UPDATE "payment_method_configs" x SET "defaultBankAccountId" = NULL WHERE "defaultBankAccountId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "bank_accounts" p WHERE p."id" = x."defaultBankAccountId");
UPDATE "payment_method_configs" x SET "defaultCashRegisterId" = NULL WHERE "defaultCashRegisterId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "cash_registers" p WHERE p."id" = x."defaultCashRegisterId");
UPDATE "calendar_slots" x SET "employeeId" = NULL WHERE "employeeId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "employees" p WHERE p."id" = x."employeeId");
UPDATE "booking_requests" x SET "confirmedSlotId" = NULL WHERE "confirmedSlotId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "calendar_slots" p WHERE p."id" = x."confirmedSlotId");
UPDATE "booking_requests" x SET "liftId" = NULL WHERE "liftId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "lifts" p WHERE p."id" = x."liftId");
UPDATE "supplier_offer_requests" x SET "cacheOfId" = NULL WHERE "cacheOfId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "supplier_offer_requests" p WHERE p."id" = x."cacheOfId");
UPDATE "supplier_offer_requests" x SET "goodId" = NULL WHERE "goodId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "goods" p WHERE p."id" = x."goodId");
UPDATE "supplier_offer_requests" x SET "purchaseListItemId" = NULL WHERE "purchaseListItemId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "purchase_list_items" p WHERE p."id" = x."purchaseListItemId");
UPDATE "supplier_offers" x SET "matchedGoodId" = NULL WHERE "matchedGoodId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "goods" p WHERE p."id" = x."matchedGoodId");
UPDATE "tasks" x SET "automationRuleId" = NULL WHERE "automationRuleId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "automation_rules" p WHERE p."id" = x."automationRuleId");
UPDATE "automation_rules" x SET "createdById" = NULL WHERE "createdById" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "employees" p WHERE p."id" = x."createdById");
DELETE FROM "employee_notifications" x WHERE "employeeId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "employees" p WHERE p."id" = x."employeeId"); -- рядок без власника
UPDATE "employee_notifications" x SET "ruleId" = NULL WHERE "ruleId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "automation_rules" p WHERE p."id" = x."ruleId");
UPDATE "telegram_subscriptions" x SET "counterpartyId" = NULL WHERE "counterpartyId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "counterparties" p WHERE p."id" = x."counterpartyId");
UPDATE "telegram_subscriptions" x SET "employeeId" = NULL WHERE "employeeId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "employees" p WHERE p."id" = x."employeeId");
UPDATE "telegram_link_codes" x SET "counterpartyId" = NULL WHERE "counterpartyId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "counterparties" p WHERE p."id" = x."counterpartyId");
UPDATE "telegram_link_codes" x SET "createdById" = NULL WHERE "createdById" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "employees" p WHERE p."id" = x."createdById");
UPDATE "telegram_link_codes" x SET "employeeId" = NULL WHERE "employeeId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "employees" p WHERE p."id" = x."employeeId");

-- 2. Ключі: NOT VALID (діє одразу для нових записів) + VALIDATE, що не зупиняє оновлення
ALTER TABLE "counterparties" ADD CONSTRAINT "counterparties_marketingConsentById_fkey" FOREIGN KEY ("marketingConsentById") REFERENCES "employees"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "warranties" ADD CONSTRAINT "warranties_workOrderLineId_fkey" FOREIGN KEY ("workOrderLineId") REFERENCES "work_order_lines"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "warranties" ADD CONSTRAINT "warranties_workOrderPartId_fkey" FOREIGN KEY ("workOrderPartId") REFERENCES "work_order_parts"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "batch_consumptions" ADD CONSTRAINT "batch_consumptions_goodId_fkey" FOREIGN KEY ("goodId") REFERENCES "goods"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "price_history" ADD CONSTRAINT "price_history_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "stock_batches"("id") ON DELETE SET NULL ON UPDATE CASCADE NOT VALID;
ALTER TABLE "purchase_list_items" ADD CONSTRAINT "purchase_list_items_offerConnectionId_fkey" FOREIGN KEY ("offerConnectionId") REFERENCES "supplier_connections"("id") ON DELETE SET NULL ON UPDATE CASCADE NOT VALID;
ALTER TABLE "purchase_list_items" ADD CONSTRAINT "purchase_list_items_originalGoodId_fkey" FOREIGN KEY ("originalGoodId") REFERENCES "goods"("id") ON DELETE SET NULL ON UPDATE CASCADE NOT VALID;
ALTER TABLE "payments" ADD CONSTRAINT "payments_onlinePaymentIntentId_fkey" FOREIGN KEY ("onlinePaymentIntentId") REFERENCES "online_payment_intents"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "payments" ADD CONSTRAINT "payments_reversalCashOperationId_fkey" FOREIGN KEY ("reversalCashOperationId") REFERENCES "cash_operations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "online_payment_intents" ADD CONSTRAINT "online_payment_intents_counterpartyId_fkey" FOREIGN KEY ("counterpartyId") REFERENCES "counterparties"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "online_payment_intents" ADD CONSTRAINT "online_payment_intents_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "invoices"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "online_payment_intents" ADD CONSTRAINT "online_payment_intents_workOrderId_fkey" FOREIGN KEY ("workOrderId") REFERENCES "work_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "online_payment_intents" ADD CONSTRAINT "online_payment_intents_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "payments"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "branch_provider_configs" ADD CONSTRAINT "branch_provider_configs_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "garage_branches"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "payroll_periods" ADD CONSTRAINT "payroll_periods_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "garage_branches"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "cash_operations" ADD CONSTRAINT "cash_operations_cashShiftId_fkey" FOREIGN KEY ("cashShiftId") REFERENCES "cash_shifts"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "cash_operations" ADD CONSTRAINT "cash_operations_counterpartyId_fkey" FOREIGN KEY ("counterpartyId") REFERENCES "counterparties"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "cash_operations" ADD CONSTRAINT "cash_operations_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "employees"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "cash_operations" ADD CONSTRAINT "cash_operations_reversalOfId_fkey" FOREIGN KEY ("reversalOfId") REFERENCES "cash_operations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "cash_shifts" ADD CONSTRAINT "cash_shifts_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "garage_branches"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "cash_shifts" ADD CONSTRAINT "cash_shifts_openedById_fkey" FOREIGN KEY ("openedById") REFERENCES "employees"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "organisation_settings" ADD CONSTRAINT "organisation_settings_defaultVatRateId_fkey" FOREIGN KEY ("defaultVatRateId") REFERENCES "tax_rates"("id") ON DELETE SET NULL ON UPDATE CASCADE NOT VALID;
ALTER TABLE "payment_method_configs" ADD CONSTRAINT "payment_method_configs_defaultBankAccountId_fkey" FOREIGN KEY ("defaultBankAccountId") REFERENCES "bank_accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE NOT VALID;
ALTER TABLE "payment_method_configs" ADD CONSTRAINT "payment_method_configs_defaultCashRegisterId_fkey" FOREIGN KEY ("defaultCashRegisterId") REFERENCES "cash_registers"("id") ON DELETE SET NULL ON UPDATE CASCADE NOT VALID;
ALTER TABLE "calendar_slots" ADD CONSTRAINT "calendar_slots_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "employees"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "booking_requests" ADD CONSTRAINT "booking_requests_confirmedSlotId_fkey" FOREIGN KEY ("confirmedSlotId") REFERENCES "calendar_slots"("id") ON DELETE SET NULL ON UPDATE CASCADE NOT VALID;
ALTER TABLE "booking_requests" ADD CONSTRAINT "booking_requests_liftId_fkey" FOREIGN KEY ("liftId") REFERENCES "lifts"("id") ON DELETE SET NULL ON UPDATE CASCADE NOT VALID;
ALTER TABLE "supplier_offer_requests" ADD CONSTRAINT "supplier_offer_requests_cacheOfId_fkey" FOREIGN KEY ("cacheOfId") REFERENCES "supplier_offer_requests"("id") ON DELETE SET NULL ON UPDATE CASCADE NOT VALID;
ALTER TABLE "supplier_offer_requests" ADD CONSTRAINT "supplier_offer_requests_goodId_fkey" FOREIGN KEY ("goodId") REFERENCES "goods"("id") ON DELETE SET NULL ON UPDATE CASCADE NOT VALID;
ALTER TABLE "supplier_offer_requests" ADD CONSTRAINT "supplier_offer_requests_purchaseListItemId_fkey" FOREIGN KEY ("purchaseListItemId") REFERENCES "purchase_list_items"("id") ON DELETE SET NULL ON UPDATE CASCADE NOT VALID;
ALTER TABLE "supplier_offers" ADD CONSTRAINT "supplier_offers_matchedGoodId_fkey" FOREIGN KEY ("matchedGoodId") REFERENCES "goods"("id") ON DELETE SET NULL ON UPDATE CASCADE NOT VALID;
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_automationRuleId_fkey" FOREIGN KEY ("automationRuleId") REFERENCES "automation_rules"("id") ON DELETE SET NULL ON UPDATE CASCADE NOT VALID;
ALTER TABLE "automation_rules" ADD CONSTRAINT "automation_rules_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "employees"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "employee_notifications" ADD CONSTRAINT "employee_notifications_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "employees"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "employee_notifications" ADD CONSTRAINT "employee_notifications_ruleId_fkey" FOREIGN KEY ("ruleId") REFERENCES "automation_rules"("id") ON DELETE SET NULL ON UPDATE CASCADE NOT VALID;
ALTER TABLE "telegram_subscriptions" ADD CONSTRAINT "telegram_subscriptions_counterpartyId_fkey" FOREIGN KEY ("counterpartyId") REFERENCES "counterparties"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "telegram_subscriptions" ADD CONSTRAINT "telegram_subscriptions_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "employees"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "telegram_link_codes" ADD CONSTRAINT "telegram_link_codes_counterpartyId_fkey" FOREIGN KEY ("counterpartyId") REFERENCES "counterparties"("id") ON DELETE SET NULL ON UPDATE CASCADE NOT VALID;
ALTER TABLE "telegram_link_codes" ADD CONSTRAINT "telegram_link_codes_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "employees"("id") ON DELETE SET NULL ON UPDATE CASCADE NOT VALID;
ALTER TABLE "telegram_link_codes" ADD CONSTRAINT "telegram_link_codes_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "employees"("id") ON DELETE SET NULL ON UPDATE CASCADE NOT VALID;

DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT c.conrelid::regclass AS tbl, c.conname FROM pg_constraint c
           WHERE c.contype = 'f' AND NOT c.convalidated AND c.conname = ANY (ARRAY[
             'counterparties_marketingConsentById_fkey',
             'warranties_workOrderLineId_fkey',
             'warranties_workOrderPartId_fkey',
             'batch_consumptions_goodId_fkey',
             'price_history_batchId_fkey',
             'purchase_list_items_offerConnectionId_fkey',
             'purchase_list_items_originalGoodId_fkey',
             'payments_onlinePaymentIntentId_fkey',
             'payments_reversalCashOperationId_fkey',
             'online_payment_intents_counterpartyId_fkey',
             'online_payment_intents_invoiceId_fkey',
             'online_payment_intents_workOrderId_fkey',
             'online_payment_intents_paymentId_fkey',
             'branch_provider_configs_branchId_fkey',
             'payroll_periods_branchId_fkey',
             'cash_operations_cashShiftId_fkey',
             'cash_operations_counterpartyId_fkey',
             'cash_operations_employeeId_fkey',
             'cash_operations_reversalOfId_fkey',
             'cash_shifts_branchId_fkey',
             'cash_shifts_openedById_fkey',
             'organisation_settings_defaultVatRateId_fkey',
             'payment_method_configs_defaultBankAccountId_fkey',
             'payment_method_configs_defaultCashRegisterId_fkey',
             'calendar_slots_employeeId_fkey',
             'booking_requests_confirmedSlotId_fkey',
             'booking_requests_liftId_fkey',
             'supplier_offer_requests_cacheOfId_fkey',
             'supplier_offer_requests_goodId_fkey',
             'supplier_offer_requests_purchaseListItemId_fkey',
             'supplier_offers_matchedGoodId_fkey',
             'tasks_automationRuleId_fkey',
             'automation_rules_createdById_fkey',
             'employee_notifications_employeeId_fkey',
             'employee_notifications_ruleId_fkey',
             'telegram_subscriptions_counterpartyId_fkey',
             'telegram_subscriptions_employeeId_fkey',
             'telegram_link_codes_counterpartyId_fkey',
             'telegram_link_codes_createdById_fkey',
             'telegram_link_codes_employeeId_fkey'
           ])
  LOOP
    BEGIN
      EXECUTE format('ALTER TABLE %s VALIDATE CONSTRAINT %I', r.tbl, r.conname);
    EXCEPTION WHEN foreign_key_violation THEN
      RAISE WARNING 'FK % на % не пройшов перевірку наявних рядків — діє лише для нових записів', r.conname, r.tbl;
    END;
  END LOOP;
END $$;
