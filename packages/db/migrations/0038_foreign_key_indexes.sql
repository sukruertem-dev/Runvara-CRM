-- P13b (docs/p13-plan.md §11): indexes for the foreign keys of tables that grow with use (records, events, lines,
-- deliveries). Without them a delete or merge of the referenced row, and every join along the key, scans the whole
-- referencing table. Optional keys index only the rows that have one. The foreign-key-indexes test keeps this
-- complete; its rules name the keys that need none (people, configuration, the tenant alone).

-- Records: workflow and status (a status or workflow removed or checked), merges, the primary contact, queues.
CREATE INDEX tasks_workflow ON tasks (tenant_id, workflow_id);
CREATE INDEX leads_workflow ON leads (tenant_id, workflow_id);
CREATE INDEX leads_queue ON leads (tenant_id, queue_id) WHERE queue_id IS NOT NULL;
CREATE INDEX opportunities_workflow ON opportunities (tenant_id, workflow_id);
CREATE INDEX opportunities_status ON opportunities (tenant_id, status_id);
CREATE INDEX opportunities_primary_contact ON opportunities (tenant_id, primary_contact_id) WHERE primary_contact_id IS NOT NULL;
CREATE INDEX cases_workflow ON cases (tenant_id, workflow_id);
CREATE INDEX cases_status ON cases (tenant_id, status_id);
CREATE INDEX accounts_merged_into ON accounts (tenant_id, merged_into) WHERE merged_into IS NOT NULL;
CREATE INDEX contacts_merged_into ON contacts (tenant_id, merged_into) WHERE merged_into IS NOT NULL;
CREATE INDEX lead_conversions_account ON lead_conversions (tenant_id, account_id) WHERE account_id IS NOT NULL;
CREATE INDEX lead_conversions_contact ON lead_conversions (tenant_id, contact_id) WHERE contact_id IS NOT NULL;
CREATE INDEX lead_conversions_opportunity ON lead_conversions (tenant_id, opportunity_id) WHERE opportunity_id IS NOT NULL;

-- Calls: a call's events and callbacks, callbacks by queue and record.
CREATE INDEX call_events_call_id ON call_events (tenant_id, call_id) WHERE call_id IS NOT NULL;
CREATE INDEX callbacks_call ON callbacks (tenant_id, call_id) WHERE call_id IS NOT NULL;
CREATE INDEX callbacks_queue ON callbacks (tenant_id, queue_id) WHERE queue_id IS NOT NULL;
CREATE INDEX callbacks_related ON callbacks (tenant_id, related_type, related_id) WHERE related_id IS NOT NULL;
CREATE INDEX dialer_entries_contact ON dialer_entries (tenant_id, contact_id) WHERE contact_id IS NOT NULL;
CREATE INDEX qa_evaluations_form ON qa_evaluations (tenant_id, form_id, form_version);

-- Sales: lines by product and price list, orders by campaign, coupon and contract, approvals and their steps.
CREATE INDEX order_lines_product ON order_lines (tenant_id, product_id) WHERE product_id IS NOT NULL;
CREATE INDEX quote_lines_product ON quote_lines (tenant_id, product_id) WHERE product_id IS NOT NULL;
CREATE INDEX quote_lines_price_list ON quote_lines (tenant_id, price_list_id) WHERE price_list_id IS NOT NULL;
CREATE INDEX orders_campaign ON orders (tenant_id, campaign_id) WHERE campaign_id IS NOT NULL;
CREATE INDEX orders_coupon ON orders (tenant_id, coupon_id) WHERE coupon_id IS NOT NULL;
CREATE INDEX orders_contract ON orders (tenant_id, contract_id) WHERE contract_id IS NOT NULL;
CREATE INDEX contracts_quote ON contracts (tenant_id, quote_id) WHERE quote_id IS NOT NULL;
CREATE INDEX approval_requests_quote ON approval_requests (tenant_id, quote_id) WHERE quote_id IS NOT NULL;
CREATE INDEX approval_requests_subject ON approval_requests (tenant_id, subject_type, subject_id);
CREATE INDEX approval_requests_level_team ON approval_requests (tenant_id, level_team_id) WHERE level_team_id IS NOT NULL;
CREATE INDEX approval_steps_request_id ON approval_steps (request_id);

-- B2C: a customer's campaign deliveries and automation runs (customer erasure and the customer 360 view).
CREATE INDEX campaign_deliveries_customer ON campaign_deliveries (tenant_id, customer_id);
CREATE INDEX b2c_automation_runs_customer ON b2c_automation_runs (tenant_id, customer_id);

-- SLA timers of a policy, Data Service imports of a client or provider, refresh tokens of a session (sign-out).
CREATE INDEX sla_timers_policy ON sla_timers (tenant_id, policy_id);
CREATE INDEX data_service_imports_client ON data_service_imports (tenant_id, client_id) WHERE client_id IS NOT NULL;
CREATE INDEX data_service_imports_provider ON data_service_imports (tenant_id, provider_id) WHERE provider_id IS NOT NULL;
CREATE INDEX refresh_tokens_session ON refresh_tokens (session_id);
