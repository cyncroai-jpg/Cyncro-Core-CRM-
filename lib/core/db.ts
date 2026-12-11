import { env } from "cloudflare:workers";
import crypto from "crypto";

type Prepared = {
  bind: (...values: unknown[]) => Prepared;
  first: <T = Record<string, unknown>>() => Promise<T | null>;
  all: <T = Record<string, unknown>>() => Promise<{ results: T[] }>;
  run: () => Promise<{ meta?: { changes?: number } }>;
};

type D1 = {
  prepare: (query: string) => Prepared;
  batch: (statements: Prepared[]) => Promise<unknown>;
};

export function coreDb() {
  const db = (env as unknown as { DB?: D1 }).DB;
  if (!db) throw new Error("Cyncro database is not configured.");
  return db;
}

let initialized = false;

/** Multi-tenant context extracted from request */
export interface TenantContext {
  tenantId: string;
  userId: string;
  email: string;
  role: "OWNER" | "ADMIN" | "MANAGER" | "USER" | "VIEWER";
}

export async function ensureCoreSchema() {
  if (initialized) return;
  const db = coreDb();
  await db.batch([
    // ============ MULTI-TENANT CORE TABLES ============
    db.prepare(`CREATE TABLE IF NOT EXISTS tenants (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      stripe_customer_id TEXT,
      plan TEXT NOT NULL DEFAULT 'starter',
      seats INTEGER NOT NULL DEFAULT 3,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS tenants_slug_idx ON tenants(slug)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS tenant_members (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      email TEXT NOT NULL,
      display_name TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'USER',
      permissions TEXT DEFAULT '{}',
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(user_id) REFERENCES auth_users(id),
      UNIQUE(tenant_id, email)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS tenant_members_tenant_idx ON tenant_members(tenant_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS tenant_members_user_idx ON tenant_members(user_id)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS tenant_subscriptions (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      stripe_subscription_id TEXT,
      stripe_invoice_id TEXT,
      plan TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'ACTIVE',
      current_period_start TEXT,
      current_period_end TEXT,
      amount_cents INTEGER,
      currency TEXT DEFAULT 'USD',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS tenant_subscriptions_tenant_idx ON tenant_subscriptions(tenant_id)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS api_keys (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      key_hash TEXT NOT NULL,
      name TEXT NOT NULL,
      last_used_at TEXT,
      active INTEGER NOT NULL DEFAULT 1,
      created_by TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS api_keys_tenant_idx ON api_keys(tenant_id)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS audit_logs (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT,
      email TEXT,
      action TEXT NOT NULL,
      resource_type TEXT,
      resource_id TEXT,
      details TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS audit_logs_tenant_idx ON audit_logs(tenant_id, created_at DESC)"),
    db.prepare("CREATE INDEX IF NOT EXISTS audit_logs_user_idx ON audit_logs(tenant_id, user_id)"),
    // ============ UPDATED AUTH TABLES ============
    db.prepare(`CREATE TABLE IF NOT EXISTS auth_users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      display_name TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'MEMBER',
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`),
    db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS auth_users_email_unique ON auth_users(lower(email))"),
    db.prepare(`CREATE TABLE IF NOT EXISTS auth_sessions (
      token TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      email TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY(user_id) REFERENCES auth_users(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS auth_sessions_user_idx ON auth_sessions(user_id)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS workspace_members (
      email TEXT PRIMARY KEY, display_name TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'MEMBER', crm_access INTEGER NOT NULL DEFAULT 1,
      calendar_access INTEGER NOT NULL DEFAULT 0, prospecting_access INTEGER NOT NULL DEFAULT 0, manage_users INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS crm_accounts (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      domain TEXT,
      phone TEXT,
      address TEXT,
      category TEXT,
      owner_email TEXT,
      account_manager TEXT,
      sales_director TEXT,
      vp_sales TEXT,
      notes TEXT,
      source TEXT NOT NULL DEFAULT 'MANUAL',
      source_prospect_id TEXT,
      status TEXT NOT NULL DEFAULT 'ACTIVE',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`),
    db.prepare(
      "CREATE UNIQUE INDEX IF NOT EXISTS crm_accounts_prospect_unique ON crm_accounts(source_prospect_id) WHERE source_prospect_id IS NOT NULL",
    ),
    db.prepare(`CREATE TABLE IF NOT EXISTS crm_contacts (
      id TEXT PRIMARY KEY,
      account_id TEXT,
      full_name TEXT NOT NULL,
      email TEXT,
      phone TEXT,
      title TEXT,
      lifecycle TEXT NOT NULL DEFAULT 'LEAD',
      assigned_rep TEXT,
      source TEXT NOT NULL DEFAULT 'MANUAL',
      notes TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(account_id) REFERENCES crm_accounts(id)
    )`),
    db.prepare(
      "CREATE INDEX IF NOT EXISTS crm_contacts_account_idx ON crm_contacts(account_id)",
    ),
    db.prepare(`CREATE TABLE IF NOT EXISTS crm_activities (
      id TEXT PRIMARY KEY, contact_id TEXT NOT NULL, activity_type TEXT NOT NULL, title TEXT NOT NULL,
      details TEXT, due_at TEXT, status TEXT NOT NULL DEFAULT 'COMPLETED', created_by TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      FOREIGN KEY(contact_id) REFERENCES crm_contacts(id)
    )`),
    db.prepare(
      "CREATE INDEX IF NOT EXISTS crm_activities_contact_idx ON crm_activities(contact_id, created_at DESC)",
    ),
    db.prepare(
      "CREATE INDEX IF NOT EXISTS crm_activities_due_idx ON crm_activities(status, due_at)",
    ),
    db.prepare(`CREATE TABLE IF NOT EXISTS crm_opportunities (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      primary_contact_id TEXT,
      pipeline_id TEXT,
      name TEXT NOT NULL,
      stage TEXT NOT NULL DEFAULT 'NEW LEAD',
      value_cents INTEGER NOT NULL DEFAULT 0,
      cost_cents INTEGER NOT NULL DEFAULT 0,
      probability INTEGER NOT NULL DEFAULT 10,
      assigned_rep TEXT,
      commission_rate_bps INTEGER NOT NULL DEFAULT 0,
      commission_status TEXT NOT NULL DEFAULT 'PENDING',
      payment_status TEXT NOT NULL DEFAULT 'UNPAID',
      collected_cents INTEGER NOT NULL DEFAULT 0,
      residual_rate_bps INTEGER NOT NULL DEFAULT 0,
      residual_months INTEGER NOT NULL DEFAULT 0,
      paid_at TEXT,
      expected_close_date TEXT,
      source TEXT NOT NULL DEFAULT 'MANUAL',
      notes TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(account_id) REFERENCES crm_accounts(id),
      FOREIGN KEY(primary_contact_id) REFERENCES crm_contacts(id)
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS crm_pipelines (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT,
      is_default INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS crm_pipeline_stages (
      id TEXT PRIMARY KEY,
      pipeline_id TEXT NOT NULL,
      name TEXT NOT NULL,
      color TEXT NOT NULL DEFAULT '#B51F38',
      position INTEGER NOT NULL,
      probability INTEGER NOT NULL DEFAULT 10,
      is_won INTEGER NOT NULL DEFAULT 0,
      is_lost INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(pipeline_id) REFERENCES crm_pipelines(id)
    )`),
    db.prepare(
      "CREATE INDEX IF NOT EXISTS crm_opportunities_stage_idx ON crm_opportunities(stage)",
    ),
    db.prepare(
      "CREATE INDEX IF NOT EXISTS crm_opportunities_rep_idx ON crm_opportunities(assigned_rep)",
    ),
    db.prepare(`CREATE TABLE IF NOT EXISTS calendar_event_types (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      description TEXT,
      duration_minutes INTEGER NOT NULL,
      duration_options TEXT,
      buffer_before_minutes INTEGER NOT NULL DEFAULT 0,
      buffer_after_minutes INTEGER NOT NULL DEFAULT 0,
      capacity INTEGER NOT NULL DEFAULT 1,
      location_modes TEXT NOT NULL DEFAULT '["VIDEO"]',
      video_platforms TEXT NOT NULL DEFAULT '["GOOGLE_MEET","ZOOM","FACETIME"]',
      host_name TEXT,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS calendar_availability (
      id TEXT PRIMARY KEY,
      event_type_id TEXT,
      weekday INTEGER NOT NULL,
      start_time TEXT NOT NULL,
      end_time TEXT NOT NULL,
      timezone TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      FOREIGN KEY(event_type_id) REFERENCES calendar_event_types(id)
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS calendar_bookings (
      id TEXT PRIMARY KEY,
      event_type_id TEXT NOT NULL,
      account_id TEXT,
      contact_id TEXT,
      customer_name TEXT NOT NULL,
      customer_email TEXT NOT NULL,
      customer_phone TEXT,
      starts_at TEXT NOT NULL,
      ends_at TEXT NOT NULL,
      timezone TEXT NOT NULL,
      location_mode TEXT NOT NULL,
      meeting_address TEXT,
      video_platform TEXT,
      video_url TEXT,
      status TEXT NOT NULL DEFAULT 'CONFIRMED',
      notes TEXT,
      created_by TEXT,
      assigned_to TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(event_type_id) REFERENCES calendar_event_types(id),
      FOREIGN KEY(account_id) REFERENCES crm_accounts(id),
      FOREIGN KEY(contact_id) REFERENCES crm_contacts(id)
    )`),
    db.prepare(
      "CREATE INDEX IF NOT EXISTS calendar_bookings_time_idx ON calendar_bookings(starts_at, ends_at)",
    ),
    db.prepare(
      "CREATE INDEX IF NOT EXISTS calendar_bookings_contact_idx ON calendar_bookings(contact_id)",
    ),
    db.prepare(
      "CREATE INDEX IF NOT EXISTS calendar_bookings_assigned_idx ON calendar_bookings(assigned_to, starts_at)",
    ),
    db.prepare(`CREATE TABLE IF NOT EXISTS workspace_notifications (
      id TEXT PRIMARY KEY, recipient TEXT NOT NULL, title TEXT NOT NULL, body TEXT, entity_type TEXT, entity_id TEXT, read_at TEXT, created_at TEXT NOT NULL
    )`),
    db.prepare(
      "CREATE INDEX IF NOT EXISTS workspace_notifications_recipient_idx ON workspace_notifications(recipient, created_at DESC)",
    ),
    db.prepare(`CREATE TABLE IF NOT EXISTS calendar_feeds (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL UNIQUE, token TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS calendar_oauth_states (
      state TEXT PRIMARY KEY, owner TEXT NOT NULL, expires_at TEXT NOT NULL, created_at TEXT NOT NULL
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS calendar_oauth_connections (
      owner TEXT NOT NULL, provider TEXT NOT NULL, account_email TEXT, calendar_id TEXT,
      access_token TEXT NOT NULL, refresh_token TEXT, expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      PRIMARY KEY (owner, provider)
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS crm_social_flows (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, channel TEXT NOT NULL, trigger_word TEXT NOT NULL,
      reply_text TEXT NOT NULL, extra_keywords TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'DRAFT',
      reach_count INTEGER NOT NULL DEFAULT 0, lead_count INTEGER NOT NULL DEFAULT 0,
      created_by TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS crm_invoices (
      id TEXT PRIMARY KEY, invoice_number TEXT NOT NULL UNIQUE, client_name TEXT NOT NULL, client_email TEXT NOT NULL,
      description TEXT NOT NULL, amount_cents INTEGER NOT NULL, due_date TEXT, status TEXT NOT NULL DEFAULT 'DRAFT',
      stripe_url TEXT, paid_at TEXT, created_by TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS crm_contracts (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, client_name TEXT NOT NULL, client_email TEXT NOT NULL,
      body TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'DRAFT', signing_token TEXT NOT NULL UNIQUE,
      signer_name TEXT, signer_ip TEXT, signed_at TEXT, created_by TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS crm_contract_signers (
      id TEXT PRIMARY KEY, contract_id TEXT NOT NULL, signer_name TEXT NOT NULL, signer_email TEXT NOT NULL,
      signer_role TEXT NOT NULL DEFAULT 'CLIENT', signing_order INTEGER NOT NULL DEFAULT 1, signing_token TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'PENDING', signed_at TEXT, signer_ip TEXT, consent_text TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, FOREIGN KEY(contract_id) REFERENCES crm_contracts(id)
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS crm_contract_versions (
      id TEXT PRIMARY KEY, contract_id TEXT NOT NULL, version_number INTEGER NOT NULL, title TEXT NOT NULL,
      body TEXT NOT NULL, document_hash TEXT NOT NULL, created_by TEXT, created_at TEXT NOT NULL,
      FOREIGN KEY(contract_id) REFERENCES crm_contracts(id)
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS crm_contract_events (
      id TEXT PRIMARY KEY, contract_id TEXT NOT NULL, event_type TEXT NOT NULL, actor TEXT, details TEXT,
      ip_address TEXT, created_at TEXT NOT NULL, FOREIGN KEY(contract_id) REFERENCES crm_contracts(id)
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS crm_contract_attachments (
      id TEXT PRIMARY KEY, contract_id TEXT NOT NULL, filename TEXT NOT NULL, content_type TEXT NOT NULL,
      object_key TEXT NOT NULL, size_bytes INTEGER NOT NULL DEFAULT 0, created_by TEXT, created_at TEXT NOT NULL,
      FOREIGN KEY(contract_id) REFERENCES crm_contracts(id)
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS crm_sales_playbooks (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, channel TEXT NOT NULL, category TEXT NOT NULL,
      stage TEXT NOT NULL DEFAULT 'ANY', subject TEXT, content TEXT NOT NULL, objection TEXT,
      tags TEXT NOT NULL DEFAULT '[]', active INTEGER NOT NULL DEFAULT 1, usage_count INTEGER NOT NULL DEFAULT 0,
      success_count INTEGER NOT NULL DEFAULT 0, created_by TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS crm_playbook_activity (
      id TEXT PRIMARY KEY, playbook_id TEXT NOT NULL, contact_id TEXT, opportunity_id TEXT, channel TEXT NOT NULL,
      outcome TEXT NOT NULL DEFAULT 'USED', used_by TEXT, created_at TEXT NOT NULL,
      FOREIGN KEY(playbook_id) REFERENCES crm_sales_playbooks(id)
    )`),
    // ============ CRM AUTOMATIONS — a real rule engine, not a mockup ============
    db.prepare(`CREATE TABLE IF NOT EXISTS crm_automation_rules (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      trigger_event TEXT NOT NULL,
      trigger_filter TEXT NOT NULL DEFAULT '{}',
      action_type TEXT NOT NULL,
      action_config TEXT NOT NULL DEFAULT '{}',
      active INTEGER NOT NULL DEFAULT 1,
      run_count INTEGER NOT NULL DEFAULT 0,
      last_run_at TEXT,
      created_by TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS crm_automation_rules_trigger_idx ON crm_automation_rules(trigger_event, active)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS crm_automation_runs (
      id TEXT PRIMARY KEY,
      rule_id TEXT NOT NULL,
      trigger_event TEXT NOT NULL,
      context TEXT NOT NULL DEFAULT '{}',
      result TEXT NOT NULL,
      detail TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY(rule_id) REFERENCES crm_automation_rules(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS crm_automation_runs_rule_idx ON crm_automation_runs(rule_id, created_at DESC)"),
    // ============ CRM AGENT TEAM — real AI-powered actions, run through Anthropic ============
    db.prepare(`CREATE TABLE IF NOT EXISTS crm_agent_runs (
      id TEXT PRIMARY KEY,
      agent_type TEXT NOT NULL,
      contact_id TEXT,
      opportunity_id TEXT,
      input_summary TEXT,
      output TEXT,
      status TEXT NOT NULL DEFAULT 'PENDING',
      error TEXT,
      created_by TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY(contact_id) REFERENCES crm_contacts(id),
      FOREIGN KEY(opportunity_id) REFERENCES crm_opportunities(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS crm_agent_runs_contact_idx ON crm_agent_runs(contact_id, created_at DESC)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS attribution_touchpoints (
      id TEXT PRIMARY KEY, visitor_id TEXT, contact_id TEXT, opportunity_id TEXT, channel TEXT NOT NULL DEFAULT 'DIRECT',
      source TEXT NOT NULL DEFAULT 'Direct', medium TEXT, campaign TEXT, content TEXT, term TEXT, landing_page TEXT,
      referrer TEXT, click_id TEXT, event_type TEXT NOT NULL DEFAULT 'PAGE_VIEW', event_value_cents INTEGER NOT NULL DEFAULT 0,
      occurred_at TEXT NOT NULL, metadata TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_attribution_contact_time ON attribution_touchpoints(contact_id, occurred_at DESC)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_attribution_source_time ON attribution_touchpoints(source, occurred_at DESC)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS attribution_spend (
      id TEXT PRIMARY KEY, platform TEXT NOT NULL, account_name TEXT, campaign TEXT NOT NULL, spend_cents INTEGER NOT NULL DEFAULT 0,
      impressions INTEGER NOT NULL DEFAULT 0, clicks INTEGER NOT NULL DEFAULT 0, period_start TEXT NOT NULL, period_end TEXT NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_attribution_spend_period ON attribution_spend(period_start, period_end)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS attribution_settings (
      workspace_key TEXT PRIMARY KEY, model TEXT NOT NULL DEFAULT 'LAST_TOUCH', lookback_days INTEGER NOT NULL DEFAULT 90,
      currency TEXT NOT NULL DEFAULT 'USD', updated_at TEXT NOT NULL
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS attribution_print_campaigns (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, code TEXT NOT NULL UNIQUE, destination_url TEXT NOT NULL, channel TEXT NOT NULL DEFAULT 'PRINT',
      distribution_count INTEGER NOT NULL DEFAULT 0, scans INTEGER NOT NULL DEFAULT 0, conversions INTEGER NOT NULL DEFAULT 0,
      revenue_cents INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS attribution_reports (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, dimensions TEXT NOT NULL DEFAULT '[]', metrics TEXT NOT NULL DEFAULT '[]',
      filters TEXT NOT NULL DEFAULT '{}', date_range TEXT NOT NULL DEFAULT '90D', created_by TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS work_tasks (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, details TEXT, status TEXT NOT NULL DEFAULT 'TODO', priority TEXT NOT NULL DEFAULT 'MEDIUM',
      assignee TEXT, reporter TEXT, contact_id TEXT, opportunity_id TEXT, account_id TEXT, due_at TEXT, start_at TEXT,
      estimated_minutes INTEGER NOT NULL DEFAULT 30, recurrence TEXT, dependency_id TEXT, position INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, completed_at TEXT
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_work_tasks_assignee_status ON work_tasks(assignee, status)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_work_tasks_due ON work_tasks(status, due_at)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS work_subtasks (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL, title TEXT NOT NULL, completed INTEGER NOT NULL DEFAULT 0,
      position INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      FOREIGN KEY(task_id) REFERENCES work_tasks(id)
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS work_comments (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL, author TEXT, body TEXT NOT NULL, created_at TEXT NOT NULL,
      FOREIGN KEY(task_id) REFERENCES work_tasks(id)
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS calendar_blocked_times (
      id TEXT PRIMARY KEY,
      event_type_id TEXT,
      starts_at TEXT NOT NULL,
      ends_at TEXT NOT NULL,
      reason TEXT,
      all_day INTEGER NOT NULL DEFAULT 0,
      created_by TEXT,
      created_at TEXT NOT NULL
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_blocked_times_range ON calendar_blocked_times(starts_at, ends_at)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS calendar_booking_reminders (
      id TEXT PRIMARY KEY,
      booking_id TEXT NOT NULL,
      reminder_type TEXT NOT NULL,
      sent_at TEXT NOT NULL,
      FOREIGN KEY(booking_id) REFERENCES calendar_bookings(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_booking_reminders_booking ON calendar_booking_reminders(booking_id, reminder_type)"),
    // ── Universal Calendar™ Phase 2 ──────────────────────────────────────────
    db.prepare(`CREATE TABLE IF NOT EXISTS calendar_resources (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      resource_type TEXT NOT NULL DEFAULT 'ROOM',
      description TEXT,
      location TEXT,
      capacity INTEGER NOT NULL DEFAULT 1,
      color TEXT NOT NULL DEFAULT '#C1283E',
      active INTEGER NOT NULL DEFAULT 1,
      created_by TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS calendar_resource_bookings (
      id TEXT PRIMARY KEY,
      booking_id TEXT NOT NULL,
      resource_id TEXT NOT NULL,
      starts_at TEXT NOT NULL,
      ends_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY(booking_id) REFERENCES calendar_bookings(id),
      FOREIGN KEY(resource_id) REFERENCES calendar_resources(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_resource_bookings_range ON calendar_resource_bookings(resource_id, starts_at, ends_at)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS calendar_routing_rules (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      event_type_id TEXT,
      strategy TEXT NOT NULL DEFAULT 'ROUND_ROBIN',
      members TEXT NOT NULL DEFAULT '[]',
      weights TEXT NOT NULL DEFAULT '{}',
      skills_required TEXT NOT NULL DEFAULT '[]',
      territory_rules TEXT NOT NULL DEFAULT '[]',
      active INTEGER NOT NULL DEFAULT 1,
      created_by TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(event_type_id) REFERENCES calendar_event_types(id)
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS calendar_slot_holds (
      token TEXT PRIMARY KEY,
      event_type_id TEXT NOT NULL,
      starts_at TEXT NOT NULL,
      ends_at TEXT NOT NULL,
      customer_email TEXT,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY(event_type_id) REFERENCES calendar_event_types(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_slot_holds_expires ON calendar_slot_holds(expires_at)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_slot_holds_event_time ON calendar_slot_holds(event_type_id, starts_at)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS calendar_waitlist (
      id TEXT PRIMARY KEY,
      event_type_id TEXT NOT NULL,
      preferred_date TEXT,
      preferred_time_start TEXT,
      preferred_time_end TEXT,
      customer_name TEXT NOT NULL,
      customer_email TEXT NOT NULL,
      customer_phone TEXT,
      notes TEXT,
      status TEXT NOT NULL DEFAULT 'WAITING',
      notified_at TEXT,
      booking_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(event_type_id) REFERENCES calendar_event_types(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_waitlist_event ON calendar_waitlist(event_type_id, status)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS calendar_recurrence_rules (
      id TEXT PRIMARY KEY,
      event_type_id TEXT NOT NULL,
      contact_id TEXT,
      customer_name TEXT NOT NULL,
      customer_email TEXT NOT NULL,
      frequency TEXT NOT NULL DEFAULT 'WEEKLY',
      interval_count INTEGER NOT NULL DEFAULT 1,
      weekdays TEXT NOT NULL DEFAULT '[]',
      day_of_month INTEGER,
      starts_on TEXT NOT NULL,
      ends_on TEXT,
      max_occurrences INTEGER,
      occurrence_count INTEGER NOT NULL DEFAULT 0,
      timezone TEXT NOT NULL DEFAULT 'UTC',
      location_mode TEXT NOT NULL DEFAULT 'VIDEO',
      notes TEXT,
      status TEXT NOT NULL DEFAULT 'ACTIVE',
      created_by TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(event_type_id) REFERENCES calendar_event_types(id)
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS calendar_audit_log (
      id TEXT PRIMARY KEY,
      booking_id TEXT,
      entity_type TEXT NOT NULL DEFAULT 'BOOKING',
      entity_id TEXT NOT NULL,
      action TEXT NOT NULL,
      actor TEXT NOT NULL,
      before_state TEXT,
      after_state TEXT,
      ip_address TEXT,
      user_agent TEXT,
      created_at TEXT NOT NULL
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_audit_log_entity ON calendar_audit_log(entity_id, created_at DESC)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_audit_log_actor ON calendar_audit_log(actor, created_at DESC)"),
    // Phase 7: Automation webhook endpoints
    db.prepare(`CREATE TABLE IF NOT EXISTS calendar_webhook_endpoints (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      url TEXT NOT NULL,
      secret TEXT NOT NULL,
      events TEXT NOT NULL DEFAULT '[]',
      active INTEGER NOT NULL DEFAULT 1,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS calendar_webhook_deliveries (
      id TEXT PRIMARY KEY,
      endpoint_id TEXT NOT NULL,
      event TEXT NOT NULL,
      payload TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'PENDING',
      response_code INTEGER,
      response_body TEXT,
      attempt_count INTEGER NOT NULL DEFAULT 0,
      next_retry_at TEXT,
      delivered_at TEXT,
      created_at TEXT NOT NULL
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_endpoint ON calendar_webhook_deliveries(endpoint_id, created_at DESC)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_status ON calendar_webhook_deliveries(status, next_retry_at)"),
    // Phase 7: A/B slot experimentation
    db.prepare(`CREATE TABLE IF NOT EXISTS calendar_ab_experiments (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      event_type_id TEXT,
      variants TEXT NOT NULL DEFAULT '[]',
      traffic_split TEXT NOT NULL DEFAULT '{}',
      active INTEGER NOT NULL DEFAULT 1,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS calendar_ab_events (
      id TEXT PRIMARY KEY,
      experiment_id TEXT NOT NULL,
      variant TEXT NOT NULL,
      customer_email TEXT NOT NULL,
      event_type TEXT NOT NULL DEFAULT 'IMPRESSION',
      created_at TEXT NOT NULL
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_ab_events_experiment ON calendar_ab_events(experiment_id, event_type, created_at DESC)"),
    // ============ PHASE 8: EMAIL SEQUENCES ============
    db.prepare(`CREATE TABLE IF NOT EXISTS email_sequences (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      name TEXT NOT NULL,
      trigger TEXT NOT NULL,
      steps TEXT NOT NULL DEFAULT '[]',
      enabled INTEGER NOT NULL DEFAULT 1,
      auto_enroll INTEGER NOT NULL DEFAULT 0,
      created_by TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_sequences_tenant ON email_sequences(tenant_id, trigger)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS email_sequence_enrollments (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      sequence_id TEXT NOT NULL,
      contact_id TEXT,
      contact_email TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'ACTIVE',
      current_step INTEGER NOT NULL DEFAULT 0,
      enrolled_at TEXT NOT NULL,
      completed_at TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(sequence_id) REFERENCES email_sequences(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_enrollments_tenant ON email_sequence_enrollments(tenant_id, status)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_enrollments_sequence ON email_sequence_enrollments(sequence_id)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS email_sequence_events (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      enrollment_id TEXT NOT NULL,
      contact_email TEXT NOT NULL,
      event_type TEXT NOT NULL,
      step_order INTEGER,
      created_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(enrollment_id) REFERENCES email_sequence_enrollments(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_seq_events_enrollment ON email_sequence_events(enrollment_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_seq_events_tenant ON email_sequence_events(tenant_id, created_at DESC)"),
    // ============ PHASE 9: WORKFLOWS ============
    db.prepare(`CREATE TABLE IF NOT EXISTS workflows (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      name TEXT NOT NULL,
      trigger TEXT NOT NULL,
      nodes TEXT NOT NULL DEFAULT '[]',
      enabled INTEGER NOT NULL DEFAULT 1,
      created_by TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_workflows_tenant ON workflows(tenant_id, trigger)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS workflow_executions (
      id TEXT PRIMARY KEY,
      workflow_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      contact_id TEXT,
      deal_id TEXT,
      trigger_data TEXT,
      status TEXT NOT NULL DEFAULT 'RUNNING',
      current_node_id TEXT,
      completed_nodes TEXT DEFAULT '[]',
      errors TEXT DEFAULT '[]',
      started_at TEXT NOT NULL,
      completed_at TEXT,
      FOREIGN KEY(workflow_id) REFERENCES workflows(id),
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_executions_workflow ON workflow_executions(workflow_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_executions_tenant ON workflow_executions(tenant_id, started_at DESC)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_executions_status ON workflow_executions(status)"),
    // ============ PHASE 10: FORMS ============
    db.prepare(`CREATE TABLE IF NOT EXISTS forms (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      name TEXT NOT NULL,
      slug TEXT NOT NULL,
      fields TEXT NOT NULL DEFAULT '[]',
      title TEXT NOT NULL,
      description TEXT,
      success_message TEXT,
      redirect_url TEXT,
      notify_email TEXT,
      auto_enroll_sequence TEXT,
      trigger_workflow TEXT,
      active INTEGER NOT NULL DEFAULT 1,
      created_by TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      UNIQUE(tenant_id, slug)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_forms_tenant ON forms(tenant_id, active)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS form_submissions (
      id TEXT PRIMARY KEY,
      form_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      contact_id TEXT,
      email TEXT,
      name TEXT,
      data TEXT,
      submitted_at TEXT NOT NULL,
      ip_address TEXT,
      FOREIGN KEY(form_id) REFERENCES forms(id),
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(contact_id) REFERENCES crm_contacts(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_submissions_form ON form_submissions(form_id, submitted_at DESC)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_submissions_tenant ON form_submissions(tenant_id, submitted_at DESC)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_submissions_contact ON form_submissions(contact_id)"),
    // ============ PHASE 12: SMS SEQUENCES ============
    db.prepare(`CREATE TABLE IF NOT EXISTS sms_sequences (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      name TEXT NOT NULL,
      provider TEXT NOT NULL DEFAULT 'twilio',
      steps TEXT NOT NULL DEFAULT '[]',
      enabled INTEGER NOT NULL DEFAULT 1,
      auto_enroll INTEGER NOT NULL DEFAULT 0,
      created_by TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_sms_sequences_tenant ON sms_sequences(tenant_id)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS sms_sequence_enrollments (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      sequence_id TEXT NOT NULL,
      contact_id TEXT,
      phone TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'ACTIVE',
      current_step INTEGER NOT NULL DEFAULT 0,
      enrolled_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(sequence_id) REFERENCES sms_sequences(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_sms_enrollments_tenant ON sms_sequence_enrollments(tenant_id, status)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_sms_enrollments_sequence ON sms_sequence_enrollments(sequence_id)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS sms_sequence_events (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      enrollment_id TEXT,
      phone TEXT NOT NULL,
      event_type TEXT NOT NULL,
      step_order INTEGER,
      sms_sid TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(enrollment_id) REFERENCES sms_sequence_enrollments(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_sms_events_enrollment ON sms_sequence_events(enrollment_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_sms_events_tenant ON sms_sequence_events(tenant_id, created_at DESC)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS prime_missions (
      id TEXT PRIMARY KEY,
      created_by TEXT NOT NULL,
      query TEXT NOT NULL,
      plan TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_prime_missions_created ON prime_missions(created_at DESC)"),
    // Website Visitor Tracking (Phase 14)
    db.prepare(`CREATE TABLE IF NOT EXISTS website_visitors (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      contact_id TEXT,
      company_name TEXT,
      ip_address TEXT NOT NULL,
      country TEXT,
      city TEXT,
      state TEXT,
      user_agent TEXT,
      first_seen TEXT NOT NULL,
      last_seen TEXT NOT NULL,
      page_views INTEGER NOT NULL DEFAULT 0,
      lead_score INTEGER NOT NULL DEFAULT 0,
      identified INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(contact_id) REFERENCES crm_contacts(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_website_visitors_tenant ON website_visitors(tenant_id, last_seen DESC)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_website_visitors_ip ON website_visitors(ip_address)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_website_visitors_contact ON website_visitors(contact_id)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS website_visits (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      visitor_id TEXT NOT NULL,
      page_url TEXT NOT NULL,
      referrer TEXT,
      time_on_page INTEGER,
      visited_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(visitor_id) REFERENCES website_visitors(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_website_visits_visitor ON website_visits(visitor_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_website_visits_tenant ON website_visits(tenant_id, visited_at DESC)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS website_pixel_events (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      visitor_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      event_data TEXT,
      triggered_sequence BOOLEAN NOT NULL DEFAULT 0,
      triggered_workflow BOOLEAN NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(visitor_id) REFERENCES website_visitors(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_pixel_events_visitor ON website_pixel_events(visitor_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_pixel_events_tenant ON website_pixel_events(tenant_id, created_at DESC)"),
    // Call Recording + Transcription (Phase 15)
    db.prepare(`CREATE TABLE IF NOT EXISTS call_recordings (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      contact_id TEXT,
      deal_id TEXT,
      user_id TEXT,
      phone_number TEXT NOT NULL,
      duration_seconds INTEGER NOT NULL DEFAULT 0,
      recording_url TEXT,
      recording_sid TEXT,
      provider TEXT NOT NULL DEFAULT 'twilio',
      status TEXT NOT NULL DEFAULT 'PENDING',
      transcription_status TEXT NOT NULL DEFAULT 'PENDING',
      started_at TEXT NOT NULL,
      ended_at TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(contact_id) REFERENCES crm_contacts(id),
      FOREIGN KEY(deal_id) REFERENCES crm_opportunities(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_call_recordings_tenant ON call_recordings(tenant_id, started_at DESC)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_call_recordings_contact ON call_recordings(contact_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_call_recordings_deal ON call_recordings(deal_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_call_recordings_status ON call_recordings(status)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS call_transcripts (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      recording_id TEXT NOT NULL,
      transcript_text TEXT,
      word_count INTEGER NOT NULL DEFAULT 0,
      duration_seconds INTEGER NOT NULL DEFAULT 0,
      language TEXT NOT NULL DEFAULT 'en',
      transcribed_at TEXT,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(recording_id) REFERENCES call_recordings(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_call_transcripts_recording ON call_transcripts(recording_id)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS call_analytics (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      recording_id TEXT NOT NULL,
      sentiment TEXT,
      sentiment_score REAL,
      summary TEXT,
      action_items TEXT,
      topics TEXT,
      key_phrases TEXT,
      analyzed_at TEXT,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(recording_id) REFERENCES call_recordings(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_call_analytics_recording ON call_analytics(recording_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_call_analytics_sentiment ON call_analytics(sentiment)"),
    // Landing Pages (Phase 16)
    db.prepare(`CREATE TABLE IF NOT EXISTS landing_pages (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      title TEXT NOT NULL,
      slug TEXT NOT NULL,
      description TEXT,
      template TEXT NOT NULL DEFAULT 'blank',
      published INTEGER NOT NULL DEFAULT 0,
      content TEXT,
      form_id TEXT,
      primary_color TEXT,
      favicon_url TEXT,
      og_title TEXT,
      og_description TEXT,
      og_image TEXT,
      views INTEGER NOT NULL DEFAULT 0,
      conversions INTEGER NOT NULL DEFAULT 0,
      created_by TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(form_id) REFERENCES forms(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_landing_pages_tenant ON landing_pages(tenant_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_landing_pages_slug ON landing_pages(slug, tenant_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_landing_pages_published ON landing_pages(published)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS landing_page_analytics (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      page_id TEXT NOT NULL,
      visitor_ip TEXT,
      referrer TEXT,
      utm_source TEXT,
      utm_medium TEXT,
      utm_campaign TEXT,
      converted INTEGER NOT NULL DEFAULT 0,
      time_on_page INTEGER,
      viewed_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(page_id) REFERENCES landing_pages(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_page_analytics_page ON landing_page_analytics(page_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_page_analytics_tenant ON landing_page_analytics(tenant_id, viewed_at DESC)"),
    // Zapier Integration (Phase 17)
    db.prepare(`CREATE TABLE IF NOT EXISTS integrations (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      app_name TEXT NOT NULL,
      app_icon_url TEXT,
      status TEXT NOT NULL DEFAULT 'CONNECTED',
      auth_type TEXT NOT NULL DEFAULT 'oauth',
      access_token TEXT,
      refresh_token TEXT,
      scope TEXT,
      api_key TEXT,
      webhook_url TEXT,
      connected_by TEXT,
      connected_at TEXT NOT NULL,
      last_used_at TEXT,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_integrations_tenant ON integrations(tenant_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_integrations_status ON integrations(status)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS zaps (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      name TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      trigger_app TEXT NOT NULL,
      trigger_event TEXT NOT NULL,
      action_app TEXT NOT NULL,
      action_event TEXT NOT NULL,
      trigger_config TEXT,
      action_config TEXT,
      execution_count INTEGER NOT NULL DEFAULT 0,
      last_executed_at TEXT,
      created_by TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_zaps_tenant ON zaps(tenant_id, enabled)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_zaps_trigger ON zaps(trigger_app, trigger_event)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS zap_executions (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      zap_id TEXT NOT NULL,
      trigger_data TEXT,
      action_result TEXT,
      status TEXT NOT NULL DEFAULT 'PENDING',
      error_message TEXT,
      executed_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(zap_id) REFERENCES zaps(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_zap_executions_zap ON zap_executions(zap_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_zap_executions_status ON zap_executions(status)"),
    // Slack Integration (Phase 18)
    db.prepare(`CREATE TABLE IF NOT EXISTS slack_connections (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      workspace_name TEXT,
      bot_token TEXT,
      user_token TEXT,
      scope TEXT,
      installed_by TEXT,
      installed_at TEXT NOT NULL,
      last_used_at TEXT,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_slack_connections_tenant ON slack_connections(tenant_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_slack_connections_workspace ON slack_connections(workspace_id)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS slack_notifications (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      slack_workspace_id TEXT,
      channel_id TEXT,
      event_type TEXT NOT NULL,
      resource_type TEXT,
      resource_id TEXT,
      message_ts TEXT,
      sent_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_slack_notifications_tenant ON slack_notifications(tenant_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_slack_notifications_event ON slack_notifications(event_type)"),
    // Team Collaboration (Phase 20)
    db.prepare(`CREATE TABLE IF NOT EXISTS collaboration_threads (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      resource_type TEXT NOT NULL,
      resource_id TEXT NOT NULL,
      title TEXT,
      created_by TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      message_count INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_threads_tenant ON collaboration_threads(tenant_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_threads_resource ON collaboration_threads(resource_type, resource_id)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS collaboration_messages (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      author_id TEXT,
      author_email TEXT,
      content TEXT NOT NULL,
      mentions TEXT,
      attachments TEXT,
      edited_at TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(thread_id) REFERENCES collaboration_threads(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_messages_thread ON collaboration_messages(thread_id, created_at DESC)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_messages_author ON collaboration_messages(author_email)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS collaboration_mentions (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      mentioned_user TEXT,
      read INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(message_id) REFERENCES collaboration_messages(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_mentions_user ON collaboration_mentions(mentioned_user, read)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS shared_notes (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      title TEXT NOT NULL,
      content TEXT,
      owner_id TEXT,
      is_public INTEGER NOT NULL DEFAULT 0,
      shared_with TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_shared_notes_tenant ON shared_notes(tenant_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_shared_notes_owner ON shared_notes(owner_id)"),
    // Advanced Reporting (Phase 21). Named legacy_reporting_dashboards (not dashboards) —
    // a later phase (reporting.ts / app/api/reporting/route.ts) defines its own
    // "dashboards" table with a different shape (owner, is_public); a second
    // CREATE TABLE IF NOT EXISTS "dashboards" would silently no-op and this table's
    // columns (widgets, is_default, created_by) would never actually exist. Nothing
    // currently queries this table by name, so it's kept for compatibility only.
    db.prepare(`CREATE TABLE IF NOT EXISTS legacy_reporting_dashboards (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT,
      is_default INTEGER NOT NULL DEFAULT 0,
      widgets TEXT NOT NULL,
      created_by TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_legacy_reporting_dashboards_tenant ON legacy_reporting_dashboards(tenant_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_legacy_reporting_dashboards_default ON legacy_reporting_dashboards(tenant_id, is_default)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS reports (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      name TEXT NOT NULL,
      report_type TEXT NOT NULL,
      filters TEXT,
      columns TEXT,
      sort_by TEXT,
      created_by TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_reports_tenant ON reports(tenant_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_reports_type ON reports(report_type)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS scheduled_reports (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      report_id TEXT NOT NULL,
      recipients TEXT NOT NULL,
      frequency TEXT NOT NULL,
      format TEXT NOT NULL,
      next_run_at TEXT,
      last_run_at TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(report_id) REFERENCES reports(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_scheduled_reports_tenant ON scheduled_reports(tenant_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_scheduled_reports_next ON scheduled_reports(next_run_at)"),
    // ============ PHASE 22 - ROLE MANAGEMENT ============
    db.prepare(`CREATE TABLE IF NOT EXISTS tenant_roles (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT,
      permissions TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      UNIQUE(tenant_id, name)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_tenant_roles_tenant ON tenant_roles(tenant_id)"),
    // ============ PHASE 24 - API KEYS & RATE LIMITING ============
    db.prepare(`CREATE TABLE IF NOT EXISTS api_key_usage (
      id TEXT PRIMARY KEY,
      api_key_id TEXT NOT NULL,
      endpoint TEXT NOT NULL,
      method TEXT NOT NULL,
      status_code INTEGER NOT NULL,
      response_time_ms INTEGER NOT NULL,
      ip_address TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY(api_key_id) REFERENCES api_keys(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_api_key_usage_key ON api_key_usage(api_key_id, created_at DESC)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_api_key_usage_time ON api_key_usage(created_at DESC)"),
    // ============ PHASE 25 - ADVANCED PERMISSIONS ============
    db.prepare(`CREATE TABLE IF NOT EXISTS field_permissions (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      role TEXT NOT NULL,
      resource_type TEXT NOT NULL,
      field TEXT NOT NULL,
      rule_type TEXT NOT NULL,
      mask_type TEXT,
      condition TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      UNIQUE(tenant_id, role, resource_type, field)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_field_perms_role ON field_permissions(tenant_id, role, resource_type)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS dynamic_permissions (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT,
      resource_type TEXT NOT NULL,
      action TEXT NOT NULL,
      conditions TEXT NOT NULL,
      allow INTEGER NOT NULL DEFAULT 1,
      priority INTEGER NOT NULL DEFAULT 100,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_dynamic_perms_resource ON dynamic_permissions(tenant_id, resource_type, action, priority)"),
    // ============ PHASE 26 - DATA EXPORT & COMPLIANCE ============
    db.prepare(`CREATE TABLE IF NOT EXISTS data_exports (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      email TEXT NOT NULL,
      format TEXT NOT NULL DEFAULT 'json',
      status TEXT NOT NULL DEFAULT 'PENDING',
      categories TEXT NOT NULL,
      download_url TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      completed_at TEXT,
      error_message TEXT,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_data_exports_tenant ON data_exports(tenant_id, created_at DESC)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_data_exports_user ON data_exports(tenant_id, user_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_data_exports_status ON data_exports(status)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS data_deletions (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      email TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'PENDING',
      categories TEXT NOT NULL,
      created_at TEXT NOT NULL,
      completed_at TEXT,
      error_message TEXT,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_data_deletions_tenant ON data_deletions(tenant_id, created_at DESC)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_data_deletions_status ON data_deletions(status)"),
    // ============ PHASE 27 - WEBHOOK MANAGEMENT ============
    db.prepare(`CREATE TABLE IF NOT EXISTS webhooks (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      name TEXT NOT NULL,
      url TEXT NOT NULL,
      events TEXT NOT NULL,
      secret TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'ACTIVE',
      headers TEXT,
      filter TEXT,
      max_retries INTEGER NOT NULL DEFAULT 5,
      timeout INTEGER NOT NULL DEFAULT 30000,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_webhooks_tenant ON webhooks(tenant_id, active)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS webhook_deliveries (
      id TEXT PRIMARY KEY,
      webhook_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      payload TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'PENDING',
      status_code INTEGER,
      response_body TEXT,
      error TEXT,
      attempt INTEGER NOT NULL DEFAULT 1,
      next_retry_at TEXT,
      delivered_at TEXT,
      response_time_ms INTEGER,
      created_at TEXT NOT NULL,
      FOREIGN KEY(webhook_id) REFERENCES webhooks(id),
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_pending ON webhook_deliveries(status, next_retry_at) WHERE status IN ('PENDING', 'RETRYING')"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_webhook ON webhook_deliveries(webhook_id, created_at DESC)"),
    // ============ PHASE 28 - SEARCH & INDEXING ============
    db.prepare(`CREATE TABLE IF NOT EXISTS search_index (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      resource_type TEXT NOT NULL,
      resource_id TEXT NOT NULL,
      title TEXT NOT NULL,
      content TEXT,
      metadata TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      UNIQUE(tenant_id, resource_type, resource_id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_search_index_tenant ON search_index(tenant_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_search_index_resource ON search_index(tenant_id, resource_type)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_search_index_title ON search_index(title)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS search_logs (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      query TEXT NOT NULL,
      result_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_search_logs_tenant ON search_logs(tenant_id, created_at DESC)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_search_logs_query ON search_logs(tenant_id, query)"),
    // ============ PHASE 30 - NOTIFICATION SYSTEM ============
    db.prepare(`CREATE TABLE IF NOT EXISTS notifications (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      user_email TEXT NOT NULL,
      template_id TEXT,
      subject TEXT,
      body TEXT NOT NULL,
      channels TEXT NOT NULL DEFAULT '["IN_APP"]',
      priority TEXT NOT NULL DEFAULT 'NORMAL',
      variables TEXT,
      metadata TEXT,
      external_id TEXT,
      read_at TEXT,
      sent_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      UNIQUE(tenant_id, external_id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_notifications_tenant ON notifications(tenant_id, created_at DESC)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(tenant_id, user_id, read_at)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_notifications_unread ON notifications(tenant_id, user_id) WHERE read_at IS NULL"),
    db.prepare(`CREATE TABLE IF NOT EXISTS notification_deliveries (
      id TEXT PRIMARY KEY,
      notification_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      channel TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'PENDING',
      external_id TEXT,
      error TEXT,
      delivered_at TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      FOREIGN KEY(notification_id) REFERENCES notifications(id),
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_notification_deliveries_tenant ON notification_deliveries(tenant_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_notification_deliveries_status ON notification_deliveries(status, created_at DESC)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_notification_deliveries_channel ON notification_deliveries(channel, status)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS notification_preferences (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      channel TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      quiet_hours_start TEXT,
      quiet_hours_end TEXT,
      unsubscribe_token TEXT,
      opted_out_at TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      UNIQUE(tenant_id, user_id, channel)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_notification_preferences_user ON notification_preferences(tenant_id, user_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_notification_preferences_channel ON notification_preferences(channel, enabled)"),
    // ============ PHASE 31 - BACKGROUND JOB QUEUE ============
    db.prepare(`CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      type TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'PENDING',
      priority TEXT NOT NULL DEFAULT 'NORMAL',
      payload TEXT NOT NULL,
      result TEXT,
      error TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 5,
      next_retry_at TEXT,
      scheduled_at TEXT,
      started_at TEXT,
      completed_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_jobs_tenant ON jobs(tenant_id, status)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_jobs_pending ON jobs(status, priority, created_at) WHERE status IN ('PENDING', 'RETRY')"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_jobs_retry ON jobs(status, next_retry_at) WHERE status = 'RETRY'"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_jobs_type ON jobs(type, status)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS scheduled_jobs (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      name TEXT NOT NULL,
      type TEXT NOT NULL,
      cron_expression TEXT NOT NULL,
      payload TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      last_run_at TEXT,
      next_run_at TEXT,
      failure_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_scheduled_jobs_tenant ON scheduled_jobs(tenant_id, enabled)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_scheduled_jobs_next_run ON scheduled_jobs(next_run_at, enabled)"),
    // ============ PHASE 32 - ENTERPRISE SECURITY ============
    db.prepare(`CREATE TABLE IF NOT EXISTS sso_configurations (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 0,
      client_id TEXT NOT NULL,
      client_secret TEXT NOT NULL,
      redirect_uri TEXT NOT NULL,
      metadata TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_sso_tenant ON sso_configurations(tenant_id)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS ip_allowlist (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      ip_address TEXT NOT NULL,
      description TEXT,
      created_by TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      UNIQUE(tenant_id, ip_address)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_ip_allowlist_tenant ON ip_allowlist(tenant_id)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS two_factor_auth (
      user_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 0,
      method TEXT NOT NULL,
      secret TEXT,
      backup_codes TEXT,
      verified_at TEXT,
      created_at TEXT NOT NULL,
      PRIMARY KEY (user_id, tenant_id),
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_2fa_tenant ON two_factor_auth(tenant_id, enabled)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS trusted_devices (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      device_fingerprint TEXT NOT NULL,
      device_name TEXT NOT NULL,
      last_used_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      UNIQUE(user_id, tenant_id, device_fingerprint)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_trusted_devices_user ON trusted_devices(user_id, tenant_id)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS security_events (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT,
      event_type TEXT NOT NULL,
      severity TEXT NOT NULL,
      ip_address TEXT,
      user_agent TEXT,
      details TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_security_events_tenant ON security_events(tenant_id, created_at DESC)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_security_events_user ON security_events(tenant_id, user_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_security_events_severity ON security_events(severity)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS password_policies (
      tenant_id TEXT PRIMARY KEY,
      min_length INTEGER NOT NULL DEFAULT 12,
      require_uppercase INTEGER NOT NULL DEFAULT 1,
      require_numbers INTEGER NOT NULL DEFAULT 1,
      require_special_chars INTEGER NOT NULL DEFAULT 1,
      expiry_days INTEGER NOT NULL DEFAULT 90,
      created_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    // ============ PHASE 34: RATE LIMITING & THROTTLING ============
    db.prepare(`CREATE TABLE IF NOT EXISTS rate_limit_configs (
      tenant_id TEXT NOT NULL,
      endpoint TEXT NOT NULL,
      requests_per_second INTEGER,
      requests_per_minute INTEGER,
      requests_per_hour INTEGER,
      burst_allowance INTEGER,
      updated_at TEXT NOT NULL,
      PRIMARY KEY(tenant_id, endpoint),
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_rate_limit_configs_tenant ON rate_limit_configs(tenant_id)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS rate_limit_checks (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      endpoint TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_rate_limit_checks_tenant ON rate_limit_checks(tenant_id, created_at DESC)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_rate_limit_checks_user ON rate_limit_checks(tenant_id, user_id, endpoint)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS rate_limit_blocks (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      endpoint TEXT NOT NULL,
      window_type TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_rate_limit_blocks_tenant ON rate_limit_blocks(tenant_id, created_at DESC)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_rate_limit_blocks_user ON rate_limit_blocks(tenant_id, user_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_rate_limit_blocks_endpoint ON rate_limit_blocks(endpoint)"),
    // ============ PHASE 35: CUSTOM FIELDS & EXTENSIBILITY ============
    db.prepare(`CREATE TABLE IF NOT EXISTS custom_fields (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      resource_type TEXT NOT NULL,
      field_name TEXT NOT NULL,
      display_name TEXT NOT NULL,
      field_type TEXT NOT NULL,
      required INTEGER NOT NULL DEFAULT 0,
      "unique" INTEGER NOT NULL DEFAULT 0,
      description TEXT,
      default_value TEXT,
      options TEXT,
      validation_rules TEXT,
      group_name TEXT,
      display_order INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      UNIQUE(tenant_id, resource_type, field_name)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_custom_fields_tenant ON custom_fields(tenant_id, resource_type)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_custom_fields_active ON custom_fields(tenant_id, active)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS custom_field_values (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      resource_type TEXT NOT NULL,
      resource_id TEXT NOT NULL,
      field_id TEXT NOT NULL,
      value TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(field_id) REFERENCES custom_fields(id),
      UNIQUE(tenant_id, resource_type, resource_id, field_id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_custom_field_values_resource ON custom_field_values(tenant_id, resource_type, resource_id)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS custom_field_groups (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      resource_type TEXT NOT NULL,
      group_name TEXT NOT NULL,
      description TEXT,
      display_order INTEGER NOT NULL DEFAULT 0,
      collapsed INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      UNIQUE(tenant_id, resource_type, group_name)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_custom_field_groups_tenant ON custom_field_groups(tenant_id, resource_type)"),
    // ============ PHASE 36: ADVANCED WORKFLOW AUTOMATION ============
    db.prepare(`CREATE TABLE IF NOT EXISTS advanced_workflows (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT,
      trigger TEXT NOT NULL,
      steps TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_advanced_workflows_tenant ON advanced_workflows(tenant_id, enabled)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_advanced_workflows_created ON advanced_workflows(tenant_id, created_at DESC)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS workflow_executions (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      workflow_id TEXT NOT NULL,
      triggered_by TEXT NOT NULL,
      trigger_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'PENDING',
      current_step_id TEXT,
      step_results TEXT,
      error TEXT,
      started_at TEXT NOT NULL,
      completed_at TEXT,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(workflow_id) REFERENCES advanced_workflows(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_workflow_executions_tenant ON workflow_executions(tenant_id, started_at DESC)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_workflow_executions_workflow ON workflow_executions(workflow_id, status)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_workflow_executions_status ON workflow_executions(status)"),
    // ============ PHASE 38: BULK OPERATIONS API ============
    db.prepare(`CREATE TABLE IF NOT EXISTS bulk_operations (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      operation_type TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'PENDING',
      total_items INTEGER NOT NULL,
      processed_items INTEGER NOT NULL DEFAULT 0,
      successful_items INTEGER NOT NULL DEFAULT 0,
      failed_items INTEGER NOT NULL DEFAULT 0,
      data TEXT NOT NULL,
      errors TEXT,
      progress INTEGER NOT NULL DEFAULT 0,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      started_at TEXT,
      completed_at TEXT,
      estimated_time_remaining_seconds INTEGER,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_bulk_operations_tenant ON bulk_operations(tenant_id, created_at DESC)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_bulk_operations_status ON bulk_operations(tenant_id, status)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS bulk_operation_results (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      operation_id TEXT NOT NULL,
      item_index INTEGER NOT NULL,
      resource_id TEXT,
      success INTEGER NOT NULL,
      error TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(operation_id) REFERENCES bulk_operations(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_bulk_operation_results_operation ON bulk_operation_results(operation_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_bulk_operation_results_tenant ON bulk_operation_results(tenant_id, created_at DESC)"),
    // ============ PHASE 39: DATA RETENTION & ARCHIVAL POLICIES ============
    db.prepare(`CREATE TABLE IF NOT EXISTS retention_policies (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      resource_type TEXT NOT NULL,
      retention_days INTEGER NOT NULL,
      action TEXT NOT NULL,
      archive_storage TEXT,
      anonymize_fields TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      UNIQUE(tenant_id, resource_type)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_retention_policies_tenant ON retention_policies(tenant_id, enabled)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS archived_records (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      resource_type TEXT NOT NULL,
      resource_id TEXT NOT NULL,
      original_data TEXT NOT NULL,
      archived_at TEXT NOT NULL,
      expires_at TEXT,
      storage_location TEXT,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_archived_records_tenant ON archived_records(tenant_id, archived_at DESC)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_archived_records_resource ON archived_records(resource_type, resource_id)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS retention_cleanup_log (
      tenant_id TEXT PRIMARY KEY,
      last_cleanup_at TEXT,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    // ============ PHASE 40: REAL-TIME WEBSOCKET SUPPORT ============
    db.prepare(`CREATE TABLE IF NOT EXISTS user_presence (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'online',
      current_resource TEXT,
      last_seen_at TEXT NOT NULL,
      connected_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      UNIQUE(tenant_id, user_id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_user_presence_tenant ON user_presence(tenant_id, status)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS resource_locks (
      id TEXT PRIMARY KEY,
      resource_type TEXT NOT NULL,
      resource_id TEXT NOT NULL,
      locked_by TEXT NOT NULL,
      locked_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      UNIQUE(resource_type, resource_id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_resource_locks_expires ON resource_locks(expires_at)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS realtime_subscriptions (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      resource_type TEXT NOT NULL,
      resource_id TEXT,
      subscription_type TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_realtime_subscriptions_user ON realtime_subscriptions(tenant_id, user_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_realtime_subscriptions_resource ON realtime_subscriptions(resource_type, resource_id)"),
    // ============ PHASE 42: ADVANCED REPORTING & BUSINESS INTELLIGENCE ============
    db.prepare(`CREATE TABLE IF NOT EXISTS reports (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      name TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'CUSTOM',
      filters TEXT,
      columns TEXT,
      description TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      owner TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_reports_tenant ON reports(tenant_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_reports_type ON reports(type)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS report_executions (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      report_id TEXT NOT NULL,
      executed_by TEXT,
      data TEXT,
      summary TEXT,
      status TEXT NOT NULL DEFAULT 'PENDING',
      error TEXT,
      executed_at TEXT NOT NULL,
      completed_at TEXT,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(report_id) REFERENCES reports(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_report_executions_report ON report_executions(report_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_report_executions_status ON report_executions(status)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS dashboards (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT,
      owner TEXT,
      is_public INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_dashboards_tenant ON dashboards(tenant_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_dashboards_owner ON dashboards(owner)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS dashboard_widgets (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      dashboard_id TEXT NOT NULL,
      name TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'METRIC_CARD',
      report_id TEXT,
      metric TEXT,
      position INTEGER NOT NULL DEFAULT 0,
      width INTEGER NOT NULL DEFAULT 2,
      height INTEGER NOT NULL DEFAULT 3,
      config TEXT,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(dashboard_id) REFERENCES dashboards(id),
      FOREIGN KEY(report_id) REFERENCES reports(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_dashboard_widgets_dashboard ON dashboard_widgets(dashboard_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_dashboard_widgets_report ON dashboard_widgets(report_id)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS kpis (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      name TEXT NOT NULL,
      metric TEXT NOT NULL,
      target_value REAL NOT NULL DEFAULT 0,
      current_value REAL NOT NULL DEFAULT 0,
      unit TEXT NOT NULL,
      trend TEXT,
      trend_percentage REAL,
      alert_threshold REAL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      UNIQUE(tenant_id, metric)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_kpis_tenant ON kpis(tenant_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_kpis_metric ON kpis(metric)"),
    // ============ PHASE 43: MULTI-CURRENCY SUPPORT & LOCALIZATION ============
    db.prepare(`CREATE TABLE IF NOT EXISTS currency_config (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL UNIQUE,
      base_currency TEXT NOT NULL DEFAULT 'USD',
      supported_currencies TEXT NOT NULL DEFAULT '[]',
      auto_convert INTEGER NOT NULL DEFAULT 1,
      rate_update_frequency TEXT NOT NULL DEFAULT 'DAILY',
      last_updated TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_currency_config_tenant ON currency_config(tenant_id)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS exchange_rates (
      id TEXT PRIMARY KEY,
      from_currency TEXT NOT NULL,
      to_currency TEXT NOT NULL,
      rate REAL NOT NULL,
      timestamp TEXT NOT NULL,
      source TEXT,
      UNIQUE(from_currency, to_currency, timestamp)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_exchange_rates_pair ON exchange_rates(from_currency, to_currency)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_exchange_rates_timestamp ON exchange_rates(timestamp DESC)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS currency_conversions_log (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      original_amount REAL NOT NULL,
      original_currency TEXT NOT NULL,
      converted_amount REAL NOT NULL,
      converted_currency TEXT NOT NULL,
      rate REAL NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_conversions_log_tenant ON currency_conversions_log(tenant_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_conversions_log_entity ON currency_conversions_log(entity_type, entity_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_conversions_log_timestamp ON currency_conversions_log(created_at DESC)"),
    // ============ PHASE 44: DOCUMENT MANAGEMENT & FILE STORAGE ============
    db.prepare(`CREATE TABLE IF NOT EXISTS documents (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      name TEXT NOT NULL,
      file_name TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      file_size INTEGER NOT NULL,
      file_type TEXT NOT NULL DEFAULT 'DOCUMENT',
      storage_provider TEXT NOT NULL DEFAULT 'LOCAL',
      storage_path TEXT NOT NULL,
      description TEXT,
      tags TEXT,
      entity_type TEXT,
      entity_id TEXT,
      uploaded_by TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'ACTIVE',
      version INTEGER NOT NULL DEFAULT 1,
      checksum TEXT,
      metadata TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_documents_tenant ON documents(tenant_id, status)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_documents_entity ON documents(entity_type, entity_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_documents_uploaded ON documents(uploaded_by)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_documents_created ON documents(created_at DESC)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS document_versions (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      document_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      file_name TEXT NOT NULL,
      file_size INTEGER NOT NULL,
      mime_type TEXT NOT NULL,
      storage_path TEXT NOT NULL,
      uploaded_by TEXT NOT NULL,
      change_notes TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(document_id) REFERENCES documents(id),
      UNIQUE(document_id, version)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_document_versions_document ON document_versions(document_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_document_versions_uploaded ON document_versions(uploaded_by)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS document_sharing (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      document_id TEXT NOT NULL,
      shared_with TEXT NOT NULL,
      permission TEXT NOT NULL DEFAULT 'VIEW',
      shared_by TEXT NOT NULL,
      expires_at TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(document_id) REFERENCES documents(id),
      UNIQUE(document_id, shared_with)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_document_sharing_document ON document_sharing(document_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_document_sharing_user ON document_sharing(shared_with)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_document_sharing_expires ON document_sharing(expires_at)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS document_templates (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT,
      category TEXT NOT NULL,
      file_type TEXT NOT NULL DEFAULT 'DOCUMENT',
      storage_path TEXT NOT NULL,
      variables TEXT,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_document_templates_tenant ON document_templates(tenant_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_document_templates_category ON document_templates(category)"),
    // ============ PHASE 45: EMAIL TEMPLATES & CAMPAIGNS ============
    db.prepare(`CREATE TABLE IF NOT EXISTS email_templates (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      name TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'MARKETING',
      subject TEXT NOT NULL,
      preview_text TEXT,
      html_content TEXT NOT NULL,
      plain_text_content TEXT,
      variables TEXT,
      tags TEXT,
      category TEXT,
      created_by TEXT NOT NULL,
      last_modified_by TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_email_templates_tenant ON email_templates(tenant_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_email_templates_type ON email_templates(type)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_email_templates_category ON email_templates(category)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS email_campaigns (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      name TEXT NOT NULL,
      template_id TEXT NOT NULL,
      description TEXT,
      from_email TEXT NOT NULL,
      from_name TEXT,
      reply_to TEXT,
      subject TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'DRAFT',
      recipient_count INTEGER NOT NULL DEFAULT 0,
      sent_count INTEGER NOT NULL DEFAULT 0,
      bounce_count INTEGER NOT NULL DEFAULT 0,
      unsubscribe_count INTEGER NOT NULL DEFAULT 0,
      open_count INTEGER NOT NULL DEFAULT 0,
      click_count INTEGER NOT NULL DEFAULT 0,
      test_variant TEXT,
      scheduled_at TEXT,
      started_at TEXT,
      completed_at TEXT,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(template_id) REFERENCES email_templates(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_email_campaigns_tenant ON email_campaigns(tenant_id, status)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_email_campaigns_created ON email_campaigns(created_at DESC)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS campaign_recipients (
      id TEXT PRIMARY KEY,
      campaign_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      email TEXT NOT NULL,
      first_name TEXT,
      last_name TEXT,
      variables TEXT,
      status TEXT NOT NULL DEFAULT 'PENDING',
      sent_at TEXT,
      opened_at TEXT,
      clicked_at TEXT,
      bounce_type TEXT,
      failure_reason TEXT,
      FOREIGN KEY(campaign_id) REFERENCES email_campaigns(id),
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_campaign_recipients_campaign ON campaign_recipients(campaign_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_campaign_recipients_email ON campaign_recipients(email)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_campaign_recipients_status ON campaign_recipients(status)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS email_tracking (
      id TEXT PRIMARY KEY,
      campaign_id TEXT NOT NULL,
      recipient_id TEXT NOT NULL,
      tracking_type TEXT NOT NULL,
      clicked_url TEXT,
      timestamp TEXT NOT NULL,
      user_agent TEXT,
      ip_address TEXT,
      FOREIGN KEY(campaign_id) REFERENCES email_campaigns(id),
      FOREIGN KEY(recipient_id) REFERENCES campaign_recipients(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_email_tracking_campaign ON email_tracking(campaign_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_email_tracking_recipient ON email_tracking(recipient_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_email_tracking_type ON email_tracking(tracking_type)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_email_tracking_timestamp ON email_tracking(timestamp DESC)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS email_unsubscribes (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      email TEXT NOT NULL,
      reason TEXT,
      timestamp TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      UNIQUE(tenant_id, email)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_email_unsubscribes_tenant ON email_unsubscribes(tenant_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_email_unsubscribes_email ON email_unsubscribes(email)"),
    // ============ PHASE 46: LEAD SCORING & AI-POWERED INSIGHTS ============
    db.prepare(`CREATE TABLE IF NOT EXISTS lead_scores (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      contact_id TEXT NOT NULL,
      score INTEGER NOT NULL DEFAULT 0,
      grade TEXT NOT NULL DEFAULT 'C',
      conversion_probability REAL NOT NULL DEFAULT 0.0,
      engagement_score INTEGER NOT NULL DEFAULT 0,
      firmographic_score INTEGER NOT NULL DEFAULT 0,
      behavioral_score INTEGER NOT NULL DEFAULT 0,
      risk_score INTEGER NOT NULL DEFAULT 0,
      factors TEXT NOT NULL DEFAULT '{}',
      last_recalculated_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(contact_id) REFERENCES crm_contacts(id),
      UNIQUE(tenant_id, contact_id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_lead_scores_tenant ON lead_scores(tenant_id, score DESC)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_lead_scores_contact ON lead_scores(contact_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_lead_scores_grade ON lead_scores(grade)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_lead_scores_risk ON lead_scores(risk_score DESC)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS engagement_metrics (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      contact_id TEXT NOT NULL,
      email_opens INTEGER NOT NULL DEFAULT 0,
      email_clicks INTEGER NOT NULL DEFAULT 0,
      website_visits INTEGER NOT NULL DEFAULT 0,
      page_views INTEGER NOT NULL DEFAULT 0,
      form_submissions INTEGER NOT NULL DEFAULT 0,
      calls_received INTEGER NOT NULL DEFAULT 0,
      meetings_scheduled INTEGER NOT NULL DEFAULT 0,
      document_downloads INTEGER NOT NULL DEFAULT 0,
      time_since_last_engagement INTEGER NOT NULL DEFAULT 0,
      last_activity_date TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(contact_id) REFERENCES crm_contacts(id),
      UNIQUE(tenant_id, contact_id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_engagement_tenant ON engagement_metrics(tenant_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_engagement_contact ON engagement_metrics(contact_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_engagement_activity ON engagement_metrics(last_activity_date DESC)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS firmographic_data (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      contact_id TEXT NOT NULL,
      account_id TEXT,
      company_size TEXT,
      industry TEXT,
      revenue_range TEXT,
      company_age INTEGER,
      geographic_location TEXT,
      technology_stack TEXT,
      budget_alignment TEXT,
      solution_fit_score INTEGER NOT NULL DEFAULT 50,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(contact_id) REFERENCES crm_contacts(id),
      FOREIGN KEY(account_id) REFERENCES crm_accounts(id),
      UNIQUE(tenant_id, contact_id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_firmographic_tenant ON firmographic_data(tenant_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_firmographic_contact ON firmographic_data(contact_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_firmographic_industry ON firmographic_data(industry)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_firmographic_company_size ON firmographic_data(company_size)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS ai_recommendations (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      contact_id TEXT NOT NULL,
      recommendation_type TEXT NOT NULL,
      confidence_score REAL NOT NULL,
      action_description TEXT NOT NULL,
      priority TEXT NOT NULL DEFAULT 'MEDIUM',
      next_best_action TEXT,
      estimated_impact TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT,
      actioned_at TEXT,
      action_feedback TEXT,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(contact_id) REFERENCES crm_contacts(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_recommendations_tenant ON ai_recommendations(tenant_id, created_at DESC)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_recommendations_contact ON ai_recommendations(contact_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_recommendations_type ON ai_recommendations(recommendation_type)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_recommendations_priority ON ai_recommendations(priority)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS lead_insights (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      contact_id TEXT NOT NULL,
      insight_type TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      confidence_score REAL NOT NULL,
      suggested_actions TEXT NOT NULL DEFAULT '[]',
      insight_data TEXT NOT NULL DEFAULT '{}',
      read_at TEXT,
      dismissed_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(contact_id) REFERENCES crm_contacts(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_insights_tenant ON lead_insights(tenant_id, created_at DESC)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_insights_contact ON lead_insights(contact_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_insights_type ON lead_insights(insight_type)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_insights_confidence ON lead_insights(confidence_score DESC)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS conversion_predictions (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      contact_id TEXT NOT NULL,
      predicted_close_date TEXT,
      predicted_probability REAL NOT NULL,
      contributing_factors TEXT NOT NULL DEFAULT '{}',
      time_to_close_days INTEGER,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(contact_id) REFERENCES crm_contacts(id),
      UNIQUE(tenant_id, contact_id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_conversion_tenant ON conversion_predictions(tenant_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_conversion_contact ON conversion_predictions(contact_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_conversion_probability ON conversion_predictions(predicted_probability DESC)"),
    // ============ PHASE 47: CREDIT REPAIR & DISPUTE MANAGEMENT ============
    db.prepare(`CREATE TABLE IF NOT EXISTS credit_repair_clients (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      contact_id TEXT,
      email TEXT NOT NULL,
      first_name TEXT NOT NULL,
      last_name TEXT NOT NULL,
      date_of_birth TEXT,
      ssn TEXT,
      phone_number TEXT,
      address TEXT,
      access_level TEXT NOT NULL DEFAULT 'FREE',
      onboarding_status TEXT NOT NULL DEFAULT 'PENDING',
      credit_score_current INTEGER,
      credit_score_goal INTEGER,
      credit_score_starting INTEGER,
      disputes_remaining INTEGER NOT NULL DEFAULT 1,
      monthly_dispute_limit INTEGER NOT NULL DEFAULT 1,
      subscription_status TEXT NOT NULL DEFAULT 'TRIAL',
      subscription_start_date TEXT,
      subscription_end_date TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(contact_id) REFERENCES crm_contacts(id),
      UNIQUE(tenant_id, email)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_credit_clients_tenant ON credit_repair_clients(tenant_id, access_level)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_credit_clients_email ON credit_repair_clients(email)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_credit_clients_onboarding ON credit_repair_clients(onboarding_status)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS disputes (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      client_id TEXT NOT NULL,
      credit_bureau TEXT NOT NULL DEFAULT 'EQUIFAX',
      reason TEXT NOT NULL DEFAULT 'OTHER',
      description TEXT NOT NULL,
      account_info TEXT,
      status TEXT NOT NULL DEFAULT 'DRAFT',
      submitted_date TEXT,
      investigation_start_date TEXT,
      expected_resolution_date TEXT,
      actual_resolution_date TEXT,
      resolution TEXT,
      documents TEXT DEFAULT '[]',
      certificate_of_dispute TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(client_id) REFERENCES credit_repair_clients(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_disputes_tenant ON disputes(tenant_id, status)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_disputes_client ON disputes(client_id, status)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_disputes_bureau ON disputes(credit_bureau)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_disputes_reason ON disputes(reason)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_disputes_submitted ON disputes(submitted_date DESC)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS dispute_templates (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      name TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT 'OTHER',
      template_content TEXT NOT NULL,
      credit_bureau TEXT NOT NULL DEFAULT 'ALL',
      is_default INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_templates_tenant ON dispute_templates(tenant_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_templates_reason ON dispute_templates(reason)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_templates_bureau ON dispute_templates(credit_bureau)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS credit_score_records (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      client_id TEXT NOT NULL,
      equifax_score INTEGER,
      experian_score INTEGER,
      transunion_score INTEGER,
      average_score INTEGER NOT NULL,
      recorded_date TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'MANUAL',
      document_proof TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(client_id) REFERENCES credit_repair_clients(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_credit_scores_tenant ON credit_score_records(tenant_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_credit_scores_client ON credit_score_records(client_id, recorded_date DESC)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_credit_scores_average ON credit_score_records(average_score DESC)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS payment_records (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      client_id TEXT NOT NULL,
      payment_type TEXT NOT NULL DEFAULT 'SUBSCRIPTION',
      amount INTEGER NOT NULL,
      currency TEXT NOT NULL DEFAULT 'USD',
      payment_method TEXT NOT NULL,
      transaction_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'COMPLETED',
      unlocked_features TEXT DEFAULT '[]',
      recipient_email TEXT,
      invoice_url TEXT,
      paid_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(client_id) REFERENCES credit_repair_clients(id),
      UNIQUE(tenant_id, transaction_id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_payments_tenant ON payment_records(tenant_id, paid_at DESC)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_payments_client ON payment_records(client_id, created_at DESC)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_payments_type ON payment_records(payment_type)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_payments_status ON payment_records(status)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS onboarding_steps (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      client_id TEXT NOT NULL,
      step_number INTEGER NOT NULL,
      step_type TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'PENDING',
      data TEXT,
      completed_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(client_id) REFERENCES credit_repair_clients(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_onboarding_tenant ON onboarding_steps(tenant_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_onboarding_client ON onboarding_steps(client_id, step_number)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_onboarding_status ON onboarding_steps(status)"),
    // ============ PHASE 48: FCRA COMPLIANCE & DISPUTE LETTERS ============
    db.prepare(`CREATE TABLE IF NOT EXISTS dispute_letters (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      client_id TEXT NOT NULL,
      letter_type TEXT NOT NULL,
      credit_bureau TEXT NOT NULL,
      dispute_reason TEXT NOT NULL,
      account_number TEXT NOT NULL,
      account_name TEXT NOT NULL,
      reported_amount INTEGER,
      reported_status TEXT,
      narrative TEXT,
      legal_references TEXT DEFAULT '[]',
      letter_content TEXT NOT NULL,
      generated_date TEXT NOT NULL,
      sent_date TEXT,
      response_date TEXT,
      response_status TEXT,
      response_content TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(client_id) REFERENCES credit_repair_clients(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_letters_tenant ON dispute_letters(tenant_id, generated_date DESC)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_letters_client ON dispute_letters(client_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_letters_type ON dispute_letters(letter_type)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_letters_bureau ON dispute_letters(credit_bureau)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_letters_sent ON dispute_letters(sent_date)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS compliance_checklists (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      client_id TEXT NOT NULL,
      checklist_type TEXT NOT NULL,
      items TEXT NOT NULL DEFAULT '[]',
      overall_compliance INTEGER NOT NULL DEFAULT 0,
      completion_date TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(client_id) REFERENCES credit_repair_clients(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_checklists_tenant ON compliance_checklists(tenant_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_checklists_client ON compliance_checklists(client_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_checklists_type ON compliance_checklists(checklist_type)"),
    // ============ CYNCRO DISPUTE (standalone product) ============
    db.prepare(`CREATE TABLE IF NOT EXISTS dispute_rounds (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      client_id TEXT NOT NULL,
      round_number INTEGER NOT NULL,
      credit_bureau TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'OPEN',
      opened_at TEXT NOT NULL,
      closed_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(client_id) REFERENCES credit_repair_clients(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_dispute_rounds_client ON dispute_rounds(client_id, round_number)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_dispute_rounds_tenant ON dispute_rounds(tenant_id, status)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS dispute_tradelines (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      client_id TEXT NOT NULL,
      creditor_name TEXT NOT NULL,
      account_number TEXT,
      account_type TEXT,
      balance_cents INTEGER,
      reported_status TEXT,
      bureaus_reporting TEXT DEFAULT '[]',
      is_negative INTEGER NOT NULL DEFAULT 1,
      negative_reason TEXT,
      opened_date TEXT,
      source TEXT NOT NULL DEFAULT 'MANUAL',
      report_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(client_id) REFERENCES credit_repair_clients(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_tradelines_client ON dispute_tradelines(client_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_tradelines_tenant ON dispute_tradelines(tenant_id, is_negative)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS dispute_bureau_reports (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      client_id TEXT NOT NULL,
      credit_bureau TEXT NOT NULL,
      report_date TEXT NOT NULL,
      file_name TEXT,
      notes TEXT,
      uploaded_by TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(client_id) REFERENCES credit_repair_clients(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_bureau_reports_client ON dispute_bureau_reports(client_id, report_date DESC)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS dispute_items (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      client_id TEXT NOT NULL,
      round_id TEXT NOT NULL,
      tradeline_id TEXT NOT NULL,
      dispute_reason TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'PREPARING',
      letter_id TEXT,
      outcome TEXT,
      outcome_notes TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(client_id) REFERENCES credit_repair_clients(id),
      FOREIGN KEY(round_id) REFERENCES dispute_rounds(id),
      FOREIGN KEY(tradeline_id) REFERENCES dispute_tradelines(id),
      FOREIGN KEY(letter_id) REFERENCES dispute_letters(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_dispute_items_round ON dispute_items(round_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_dispute_items_client ON dispute_items(client_id, status)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_dispute_items_tenant ON dispute_items(tenant_id, status)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS dispute_documents (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      client_id TEXT NOT NULL,
      doc_type TEXT NOT NULL,
      file_name TEXT NOT NULL,
      notes TEXT,
      uploaded_by TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(client_id) REFERENCES credit_repair_clients(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_dispute_docs_client ON dispute_documents(client_id, doc_type)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS dispute_mail_tracking (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      letter_id TEXT NOT NULL,
      client_id TEXT NOT NULL,
      carrier TEXT NOT NULL DEFAULT 'USPS_CERTIFIED',
      tracking_number TEXT,
      status TEXT NOT NULL DEFAULT 'PREPARING',
      mailed_at TEXT,
      delivered_at TEXT,
      response_due_date TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(letter_id) REFERENCES dispute_letters(id),
      FOREIGN KEY(client_id) REFERENCES credit_repair_clients(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_mail_tracking_tenant ON dispute_mail_tracking(tenant_id, status)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_mail_tracking_letter ON dispute_mail_tracking(letter_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_mail_tracking_client ON dispute_mail_tracking(client_id)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS dispute_tasks (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      client_id TEXT,
      title TEXT NOT NULL,
      due_date TEXT,
      status TEXT NOT NULL DEFAULT 'OPEN',
      assigned_to TEXT,
      related_item_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(client_id) REFERENCES credit_repair_clients(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_dispute_tasks_tenant ON dispute_tasks(tenant_id, status, due_date)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_dispute_tasks_client ON dispute_tasks(client_id)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS dispute_notifications (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      client_id TEXT NOT NULL,
      channel TEXT NOT NULL DEFAULT 'EMAIL',
      subject TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(client_id) REFERENCES credit_repair_clients(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_dispute_notifications_client ON dispute_notifications(client_id, created_at DESC)"),
    // ============ APEX FUNDS (lending-broker fintech, standalone product) ============
    db.prepare(`CREATE TABLE IF NOT EXISTS apex_applicants (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      broker_email TEXT,
      manager_email TEXT,
      applicant_name TEXT NOT NULL,
      applicant_email TEXT,
      applicant_phone TEXT,
      business_name TEXT,
      business_ein TEXT,
      industry TEXT,
      time_in_business_months INTEGER,
      monthly_revenue_cents INTEGER,
      annual_revenue_cents INTEGER,
      credit_score_self_reported INTEGER,
      funding_amount_requested_cents INTEGER NOT NULL DEFAULT 0,
      funding_purpose TEXT,
      status TEXT NOT NULL DEFAULT 'NEW',
      ofac_checked INTEGER NOT NULL DEFAULT 0,
      ofac_clear INTEGER,
      funded_amount_cents INTEGER,
      funded_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_apex_applicants_tenant ON apex_applicants(tenant_id, status)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_apex_applicants_broker ON apex_applicants(broker_email)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS apex_owners (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      applicant_id TEXT NOT NULL,
      full_name TEXT NOT NULL,
      ownership_pct REAL,
      ssn_last4 TEXT,
      date_of_birth TEXT,
      home_address TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(applicant_id) REFERENCES apex_applicants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_apex_owners_applicant ON apex_owners(applicant_id)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS apex_documents (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      applicant_id TEXT NOT NULL,
      doc_type TEXT NOT NULL,
      file_name TEXT NOT NULL,
      notes TEXT,
      uploaded_by TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(applicant_id) REFERENCES apex_applicants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_apex_documents_applicant ON apex_documents(applicant_id, doc_type)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS apex_lenders (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      name TEXT NOT NULL,
      product_types TEXT DEFAULT '[]',
      min_credit_score INTEGER,
      min_time_in_business_months INTEGER,
      min_monthly_revenue_cents INTEGER,
      max_funding_amount_cents INTEGER,
      excluded_industries TEXT DEFAULT '[]',
      notes TEXT,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_apex_lenders_tenant ON apex_lenders(tenant_id, active)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS apex_submissions (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      applicant_id TEXT NOT NULL,
      lender_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'SUBMITTED',
      rate REAL,
      term_months INTEGER,
      payment_cents INTEGER,
      factor_rate REAL,
      approval_amount_cents INTEGER,
      decline_reason TEXT,
      stipulations TEXT DEFAULT '[]',
      submitted_at TEXT NOT NULL,
      responded_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(applicant_id) REFERENCES apex_applicants(id),
      FOREIGN KEY(lender_id) REFERENCES apex_lenders(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_apex_submissions_applicant ON apex_submissions(applicant_id, status)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_apex_submissions_lender ON apex_submissions(lender_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_apex_submissions_tenant ON apex_submissions(tenant_id, status)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS apex_submission_notes (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      submission_id TEXT NOT NULL,
      author TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(submission_id) REFERENCES apex_submissions(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_apex_notes_submission ON apex_submission_notes(submission_id, created_at DESC)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS apex_commissions (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      applicant_id TEXT NOT NULL,
      submission_id TEXT,
      broker_email TEXT,
      amount_cents INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'PENDING',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(applicant_id) REFERENCES apex_applicants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_apex_commissions_tenant ON apex_commissions(tenant_id, status)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_apex_commissions_broker ON apex_commissions(broker_email)"),
    // ============ CYNCRO AUTOMOTIVE (dealership finance & deal management, standalone product) ============
    db.prepare(`CREATE TABLE IF NOT EXISTS auto_customers (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      first_name TEXT NOT NULL,
      last_name TEXT NOT NULL,
      email TEXT,
      phone TEXT,
      address TEXT,
      date_of_birth TEXT,
      ssn_last4 TEXT,
      credit_score_pulled INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_auto_customers_tenant ON auto_customers(tenant_id)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS auto_inventory (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      stock_number TEXT NOT NULL,
      vin TEXT,
      year INTEGER,
      make TEXT,
      model TEXT,
      trim TEXT,
      mileage INTEGER,
      book_value_cents INTEGER,
      asking_price_cents INTEGER NOT NULL DEFAULT 0,
      acquisition_cost_cents INTEGER,
      status TEXT NOT NULL DEFAULT 'AVAILABLE',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_auto_inventory_tenant ON auto_inventory(tenant_id, status)"),
    db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS idx_auto_inventory_stock ON auto_inventory(tenant_id, stock_number)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS auto_deals (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      customer_id TEXT NOT NULL,
      vehicle_id TEXT NOT NULL,
      salesperson_email TEXT,
      finance_manager_email TEXT,
      sale_price_cents INTEGER NOT NULL DEFAULT 0,
      trade_description TEXT,
      trade_allowance_cents INTEGER NOT NULL DEFAULT 0,
      trade_payoff_cents INTEGER NOT NULL DEFAULT 0,
      down_payment_cents INTEGER NOT NULL DEFAULT 0,
      tax_cents INTEGER NOT NULL DEFAULT 0,
      fees_cents INTEGER NOT NULL DEFAULT 0,
      amount_financed_cents INTEGER NOT NULL DEFAULT 0,
      term_months INTEGER NOT NULL DEFAULT 72,
      interest_rate REAL NOT NULL DEFAULT 0,
      monthly_payment_cents INTEGER NOT NULL DEFAULT 0,
      front_gross_cents INTEGER NOT NULL DEFAULT 0,
      back_gross_cents INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'WORKING',
      contract_status TEXT NOT NULL DEFAULT 'NOT_STARTED',
      funding_status TEXT NOT NULL DEFAULT 'NOT_SUBMITTED',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(customer_id) REFERENCES auto_customers(id),
      FOREIGN KEY(vehicle_id) REFERENCES auto_inventory(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_auto_deals_tenant ON auto_deals(tenant_id, status)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_auto_deals_customer ON auto_deals(customer_id)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS auto_co_buyers (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      deal_id TEXT NOT NULL,
      full_name TEXT NOT NULL,
      relationship TEXT,
      ssn_last4 TEXT,
      date_of_birth TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(deal_id) REFERENCES auto_deals(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_auto_cobuyers_deal ON auto_co_buyers(deal_id)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS auto_credit_applications (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      deal_id TEXT NOT NULL,
      applicant_income_cents INTEGER,
      employer TEXT,
      time_at_job_months INTEGER,
      housing_payment_cents INTEGER,
      status TEXT NOT NULL DEFAULT 'DRAFT',
      submitted_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(deal_id) REFERENCES auto_deals(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_auto_credit_apps_deal ON auto_credit_applications(deal_id)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS auto_deal_products (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      deal_id TEXT NOT NULL,
      product_type TEXT NOT NULL,
      name TEXT NOT NULL,
      price_cents INTEGER NOT NULL DEFAULT 0,
      cost_cents INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(deal_id) REFERENCES auto_deals(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_auto_products_deal ON auto_deal_products(deal_id)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS auto_lenders (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      name TEXT NOT NULL,
      min_credit_score INTEGER,
      max_advance_pct REAL,
      buy_rate REAL,
      reserve_pct REAL,
      active INTEGER NOT NULL DEFAULT 1,
      notes TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_auto_lenders_tenant ON auto_lenders(tenant_id, active)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS auto_lender_submissions (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      deal_id TEXT NOT NULL,
      lender_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'SUBMITTED',
      approved_rate REAL,
      approved_term INTEGER,
      approved_amount_cents INTEGER,
      stipulations TEXT DEFAULT '[]',
      decline_reason TEXT,
      submitted_at TEXT NOT NULL,
      responded_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(deal_id) REFERENCES auto_deals(id),
      FOREIGN KEY(lender_id) REFERENCES auto_lenders(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_auto_submissions_deal ON auto_lender_submissions(deal_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_auto_submissions_tenant ON auto_lender_submissions(tenant_id, status)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS auto_documents (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      deal_id TEXT NOT NULL,
      doc_type TEXT NOT NULL,
      file_name TEXT,
      checked INTEGER NOT NULL DEFAULT 0,
      notes TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(deal_id) REFERENCES auto_deals(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_auto_documents_deal ON auto_documents(deal_id)"),
    // ============ CYNCRO AUTOMOTIVE — SERVICE DEPARTMENT ============
    db.prepare(`CREATE TABLE IF NOT EXISTS service_technicians (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      name TEXT NOT NULL,
      email TEXT,
      specialty TEXT,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_service_techs_tenant ON service_technicians(tenant_id, active)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS service_parts (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      part_number TEXT NOT NULL,
      description TEXT,
      quantity_on_hand INTEGER NOT NULL DEFAULT 0,
      reorder_threshold INTEGER NOT NULL DEFAULT 0,
      cost_cents INTEGER NOT NULL DEFAULT 0,
      price_cents INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_service_parts_tenant ON service_parts(tenant_id)"),
    db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS idx_service_parts_number ON service_parts(tenant_id, part_number)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS service_appointments (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      customer_id TEXT,
      customer_name TEXT NOT NULL,
      customer_phone TEXT,
      vehicle_description TEXT,
      vin TEXT,
      requested_service TEXT,
      scheduled_at TEXT NOT NULL,
      advisor_email TEXT,
      status TEXT NOT NULL DEFAULT 'SCHEDULED',
      notes TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_service_appts_tenant ON service_appointments(tenant_id, scheduled_at)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS service_repair_orders (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      ro_number TEXT NOT NULL,
      customer_id TEXT,
      customer_name TEXT NOT NULL,
      customer_phone TEXT,
      vin TEXT,
      year INTEGER,
      make TEXT,
      model TEXT,
      mileage_in INTEGER,
      advisor_email TEXT,
      technician_id TEXT,
      complaint TEXT,
      cause TEXT,
      correction TEXT,
      status TEXT NOT NULL DEFAULT 'OPEN',
      promised_at TEXT,
      opened_at TEXT NOT NULL,
      closed_at TEXT,
      labor_cents INTEGER NOT NULL DEFAULT 0,
      parts_cents INTEGER NOT NULL DEFAULT 0,
      sublet_cents INTEGER NOT NULL DEFAULT 0,
      tax_cents INTEGER NOT NULL DEFAULT 0,
      total_cents INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(technician_id) REFERENCES service_technicians(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_service_ro_tenant ON service_repair_orders(tenant_id, status)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_service_ro_tech ON service_repair_orders(technician_id)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS service_ro_lines (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      ro_id TEXT NOT NULL,
      line_type TEXT NOT NULL,
      description TEXT NOT NULL,
      part_id TEXT,
      quantity REAL NOT NULL DEFAULT 1,
      unit_price_cents INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(ro_id) REFERENCES service_repair_orders(id),
      FOREIGN KEY(part_id) REFERENCES service_parts(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_service_ro_lines_ro ON service_ro_lines(ro_id)"),
    // ============ CYNCRO AUTOMOTIVE — MULTI-STORE + ACCOUNTING BACKBONE ============
    db.prepare(`CREATE TABLE IF NOT EXISTS auto_stores (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      name TEXT NOT NULL,
      address TEXT,
      phone TEXT,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_auto_stores_tenant ON auto_stores(tenant_id, active)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS accounting_accounts (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      code TEXT NOT NULL,
      name TEXT NOT NULL,
      account_type TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS idx_accounting_accounts_code ON accounting_accounts(tenant_id, code)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS accounting_journal_entries (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      store_id TEXT,
      source_type TEXT NOT NULL,
      source_id TEXT NOT NULL,
      description TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_journal_entries_tenant ON accounting_journal_entries(tenant_id, created_at DESC)"),
    db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS idx_journal_entries_source ON accounting_journal_entries(tenant_id, source_type, source_id)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS accounting_journal_lines (
      id TEXT PRIMARY KEY,
      entry_id TEXT NOT NULL,
      account_id TEXT NOT NULL,
      debit_cents INTEGER NOT NULL DEFAULT 0,
      credit_cents INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY(entry_id) REFERENCES accounting_journal_entries(id),
      FOREIGN KEY(account_id) REFERENCES accounting_accounts(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_journal_lines_entry ON accounting_journal_lines(entry_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_journal_lines_account ON accounting_journal_lines(account_id)"),
    // ============ CYNCRO AUTOMOTIVE — COMPLIANCE (dealer-maintained watchlist) ============
    // Not a live OFAC/SDN feed — a local list the dealer maintains themselves.
    // Screening never claims to be an authoritative federal sanctions check.
    db.prepare(`CREATE TABLE IF NOT EXISTS auto_watchlist (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      full_name TEXT NOT NULL,
      reason TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_auto_watchlist_tenant ON auto_watchlist(tenant_id)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS auto_compliance_checks (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      deal_id TEXT NOT NULL,
      screened_name TEXT NOT NULL,
      match_found INTEGER NOT NULL DEFAULT 0,
      matched_entry TEXT,
      checked_by TEXT,
      checked_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(deal_id) REFERENCES auto_deals(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_auto_compliance_deal ON auto_compliance_checks(deal_id, checked_at DESC)"),
    // ============ PHASE 49: LENDING PLATFORM ============
    db.prepare(`CREATE TABLE IF NOT EXISTS loan_products (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      name TEXT NOT NULL,
      type TEXT NOT NULL,
      min_amount INTEGER NOT NULL,
      max_amount INTEGER NOT NULL,
      min_term INTEGER NOT NULL,
      max_term INTEGER NOT NULL,
      base_interest_rate REAL NOT NULL,
      description TEXT,
      features TEXT DEFAULT '[]',
      min_credit_score INTEGER NOT NULL,
      min_income INTEGER NOT NULL,
      max_dti REAL NOT NULL,
      residency_required INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_products_tenant ON loan_products(tenant_id, active)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_products_type ON loan_products(type)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS loan_applications (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      applicant_id TEXT NOT NULL,
      applicant_email TEXT NOT NULL,
      applicant_phone TEXT,
      product_id TEXT NOT NULL,
      requested_amount INTEGER NOT NULL,
      requested_term INTEGER NOT NULL,
      purpose TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'STARTED',
      submitted_at TEXT,
      reviewed_at TEXT,
      reviewed_by TEXT,
      decision TEXT,
      decision_notes TEXT,
      credit_score INTEGER,
      estimated_apr REAL,
      monthly_payment REAL,
      documents TEXT DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(product_id) REFERENCES loan_products(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_applications_tenant ON loan_applications(tenant_id, status)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_applications_email ON loan_applications(applicant_email)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_applications_submitted ON loan_applications(submitted_at DESC)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS loan_offers (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      application_id TEXT NOT NULL,
      product_id TEXT NOT NULL,
      loan_amount INTEGER NOT NULL,
      interest_rate REAL NOT NULL,
      term INTEGER NOT NULL,
      monthly_payment REAL NOT NULL,
      total_interest REAL NOT NULL,
      total_payment REAL NOT NULL,
      fees TEXT DEFAULT '{}',
      terms TEXT,
      valid_until TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'PENDING',
      accepted_at TEXT,
      declined_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(application_id) REFERENCES loan_applications(id),
      FOREIGN KEY(product_id) REFERENCES loan_products(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_offers_tenant ON loan_offers(tenant_id, status)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_offers_application ON loan_offers(application_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_offers_valid ON loan_offers(valid_until)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS loans (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      application_id TEXT NOT NULL,
      offer_id TEXT NOT NULL,
      borrower_id TEXT NOT NULL,
      product_id TEXT NOT NULL,
      loan_amount INTEGER NOT NULL,
      interest_rate REAL NOT NULL,
      term INTEGER NOT NULL,
      monthly_payment REAL NOT NULL,
      total_interest REAL NOT NULL,
      origination_date TEXT NOT NULL,
      funded_date TEXT,
      due_date TEXT,
      status TEXT NOT NULL DEFAULT 'ACTIVE',
      current_balance INTEGER NOT NULL,
      paid_amount INTEGER NOT NULL DEFAULT 0,
      days_delinquent INTEGER NOT NULL DEFAULT 0,
      last_payment_date TEXT,
      next_payment_due_date TEXT,
      documents TEXT DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(application_id) REFERENCES loan_applications(id),
      FOREIGN KEY(offer_id) REFERENCES loan_offers(id),
      FOREIGN KEY(product_id) REFERENCES loan_products(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_loans_tenant ON loans(tenant_id, status)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_loans_borrower ON loans(borrower_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_loans_delinquent ON loans(days_delinquent DESC)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS loan_payments (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      loan_id TEXT NOT NULL,
      amount INTEGER NOT NULL,
      payment_date TEXT NOT NULL,
      due_date TEXT,
      principal_amount INTEGER NOT NULL,
      interest_amount INTEGER NOT NULL,
      fee_amount INTEGER,
      payment_method TEXT NOT NULL,
      transaction_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'COMPLETED',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(loan_id) REFERENCES loans(id),
      UNIQUE(tenant_id, transaction_id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_payments_tenant ON loan_payments(tenant_id, payment_date DESC)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_payments_loan ON loan_payments(loan_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_payments_status ON loan_payments(status)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS risk_assessments (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      application_id TEXT NOT NULL,
      credit_score INTEGER NOT NULL,
      credit_score_tier TEXT NOT NULL,
      debt_to_income_ratio REAL NOT NULL,
      employment_history TEXT,
      collateral TEXT,
      risk_score INTEGER NOT NULL,
      risk_level TEXT NOT NULL,
      factors TEXT DEFAULT '{}',
      recommendations TEXT DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(application_id) REFERENCES loan_applications(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_assessments_tenant ON risk_assessments(tenant_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_assessments_application ON risk_assessments(application_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_assessments_risk ON risk_assessments(risk_level)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS disclosures (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      loan_id TEXT NOT NULL,
      disclosure_type TEXT NOT NULL,
      content TEXT NOT NULL,
      acknowledged_date TEXT,
      acknowledged_by TEXT,
      ip_address TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(loan_id) REFERENCES loans(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_disclosures_tenant ON disclosures(tenant_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_disclosures_loan ON disclosures(loan_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_disclosures_type ON disclosures(disclosure_type)"),
    // ============ PHASE 50: ADVANCED LENDING & CREDIT REPAIR ANALYTICS ============
    db.prepare(`CREATE TABLE IF NOT EXISTS portfolio_metrics (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      metric_date TEXT NOT NULL,
      total_loans_active INTEGER NOT NULL DEFAULT 0,
      total_loans_paid_off INTEGER NOT NULL DEFAULT 0,
      total_loans_defaulted INTEGER NOT NULL DEFAULT 0,
      total_originated INTEGER NOT NULL DEFAULT 0,
      default_rate REAL NOT NULL DEFAULT 0,
      portfolio_yield REAL NOT NULL DEFAULT 0,
      average_loan_amount REAL NOT NULL DEFAULT 0,
      average_interest_rate REAL NOT NULL DEFAULT 0,
      total_interest_collected INTEGER NOT NULL DEFAULT 0,
      total_revenue INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      UNIQUE(tenant_id, metric_date)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_portfolio_tenant ON portfolio_metrics(tenant_id, metric_date DESC)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS customer_metrics (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      customer_date TEXT NOT NULL,
      total_customers INTEGER NOT NULL DEFAULT 0,
      active_customers INTEGER NOT NULL DEFAULT 0,
      new_customers INTEGER NOT NULL DEFAULT 0,
      churn_rate REAL NOT NULL DEFAULT 0,
      customer_lifetime_value REAL NOT NULL DEFAULT 0,
      average_customer_value REAL NOT NULL DEFAULT 0,
      retention_rate REAL NOT NULL DEFAULT 0,
      nps_score REAL,
      satisfaction_score REAL,
      created_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      UNIQUE(tenant_id, customer_date)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_customer_tenant ON customer_metrics(tenant_id, customer_date DESC)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS credit_repair_metrics (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      metric_date TEXT NOT NULL,
      total_disputes_filed INTEGER NOT NULL DEFAULT 0,
      disputes_resolved INTEGER NOT NULL DEFAULT 0,
      disputes_successful INTEGER NOT NULL DEFAULT 0,
      dispute_success_rate REAL NOT NULL DEFAULT 0,
      average_resolution_days REAL NOT NULL DEFAULT 0,
      average_credit_score_improvement INTEGER NOT NULL DEFAULT 0,
      total_clients_active INTEGER NOT NULL DEFAULT 0,
      revenue_from_disputes INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      UNIQUE(tenant_id, metric_date)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_repair_tenant ON credit_repair_metrics(tenant_id, metric_date DESC)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS revenue_metrics (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      revenue_date TEXT NOT NULL,
      origination_fees INTEGER NOT NULL DEFAULT 0,
      interest_revenue INTEGER NOT NULL DEFAULT 0,
      late_fees INTEGER NOT NULL DEFAULT 0,
      prepayment_penalties INTEGER NOT NULL DEFAULT 0,
      subscription_revenue INTEGER NOT NULL DEFAULT 0,
      total_revenue INTEGER NOT NULL DEFAULT 0,
      cost_of_funds INTEGER NOT NULL DEFAULT 0,
      operating_expenses INTEGER NOT NULL DEFAULT 0,
      net_revenue INTEGER NOT NULL DEFAULT 0,
      profit_margin REAL NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      UNIQUE(tenant_id, revenue_date)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_revenue_tenant ON revenue_metrics(tenant_id, revenue_date DESC)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS risk_analytics (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      analytics_date TEXT NOT NULL,
      portfolio_risk_score INTEGER NOT NULL DEFAULT 50,
      delinquent_30days_count INTEGER NOT NULL DEFAULT 0,
      delinquent_60days_count INTEGER NOT NULL DEFAULT 0,
      delinquent_90plus_count INTEGER NOT NULL DEFAULT 0,
      delinquency_rate REAL NOT NULL DEFAULT 0,
      predictive_default_rate REAL NOT NULL DEFAULT 0,
      reserve_requirement INTEGER NOT NULL DEFAULT 0,
      concentration_risk_score INTEGER NOT NULL DEFAULT 0,
      interest_rate_risk_score INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      UNIQUE(tenant_id, analytics_date)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_risk_tenant ON risk_analytics(tenant_id, analytics_date DESC)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS analytics_dashboards (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      name TEXT NOT NULL,
      dashboard_type TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      is_default INTEGER NOT NULL DEFAULT 0,
      configuration TEXT NOT NULL DEFAULT '{}',
      filters TEXT DEFAULT '{}',
      refresh_interval_minutes INTEGER NOT NULL DEFAULT 60,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      UNIQUE(tenant_id, name)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_dashboards_tenant ON analytics_dashboards(tenant_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_dashboards_type ON analytics_dashboards(dashboard_type)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_dashboards_owner ON analytics_dashboards(owner_id)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS analytics_alerts (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      name TEXT NOT NULL,
      alert_type TEXT NOT NULL,
      metric_name TEXT NOT NULL,
      threshold_value REAL NOT NULL,
      comparison_operator TEXT NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 1,
      notify_via TEXT NOT NULL DEFAULT '[]',
      last_triggered_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_alerts_tenant ON analytics_alerts(tenant_id, is_active)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_alerts_metric ON analytics_alerts(metric_name)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_alerts_triggered ON analytics_alerts(last_triggered_at DESC)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS export_jobs (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      job_name TEXT NOT NULL,
      export_type TEXT NOT NULL,
      filters TEXT DEFAULT '{}',
      format TEXT NOT NULL DEFAULT 'CSV',
      status TEXT NOT NULL DEFAULT 'PENDING',
      file_path TEXT,
      file_size INTEGER,
      total_records INTEGER NOT NULL DEFAULT 0,
      processed_records INTEGER NOT NULL DEFAULT 0,
      error_message TEXT,
      requested_by TEXT NOT NULL,
      started_at TEXT,
      completed_at TEXT,
      expires_at TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_exports_tenant ON export_jobs(tenant_id, created_at DESC)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_exports_status ON export_jobs(status)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_exports_expires ON export_jobs(expires_at)"),
    // ============ PHASE 51: PAYMENT GATEWAY INTEGRATION ============
    db.prepare(`CREATE TABLE IF NOT EXISTS payment_methods (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      customer_id TEXT NOT NULL,
      method_type TEXT NOT NULL,
      provider TEXT NOT NULL,
      token_id TEXT NOT NULL,
      display_name TEXT NOT NULL,
      is_default INTEGER NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1,
      card_last_four TEXT,
      card_brand TEXT,
      card_expiry TEXT,
      bank_account_last_four TEXT,
      bank_routing_number TEXT,
      wallet_email TEXT,
      metadata TEXT DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      UNIQUE(tenant_id, token_id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_methods_tenant ON payment_methods(tenant_id, is_default)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_methods_customer ON payment_methods(customer_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_methods_active ON payment_methods(is_active)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS transactions (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      loan_id TEXT,
      customer_id TEXT NOT NULL,
      payment_method_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      provider_transaction_id TEXT NOT NULL,
      transaction_type TEXT NOT NULL,
      amount_cents INTEGER NOT NULL,
      processing_fee_cents INTEGER NOT NULL DEFAULT 0,
      net_amount_cents INTEGER NOT NULL,
      currency TEXT NOT NULL DEFAULT 'USD',
      status TEXT NOT NULL DEFAULT 'PENDING',
      metadata TEXT DEFAULT '{}',
      created_at TEXT NOT NULL,
      processed_at TEXT,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(payment_method_id) REFERENCES payment_methods(id),
      UNIQUE(tenant_id, provider_transaction_id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_transactions_tenant ON transactions(tenant_id, created_at DESC)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_transactions_customer ON transactions(customer_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_transactions_loan ON transactions(loan_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_transactions_status ON transactions(status)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS invoices (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      customer_id TEXT NOT NULL,
      loan_id TEXT,
      invoice_number TEXT NOT NULL,
      amount_cents INTEGER NOT NULL,
      paid_amount_cents INTEGER NOT NULL DEFAULT 0,
      paid_with_transaction_id TEXT,
      status TEXT NOT NULL DEFAULT 'PENDING',
      description TEXT,
      due_date TEXT NOT NULL,
      issued_date TEXT NOT NULL,
      paid_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      UNIQUE(tenant_id, invoice_number)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_invoices_tenant ON invoices(tenant_id, created_at DESC)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_invoices_customer ON invoices(customer_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_invoices_status ON invoices(status)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_invoices_due ON invoices(due_date)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS subscription_plans (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT,
      billing_cycle TEXT NOT NULL DEFAULT 'MONTHLY',
      amount_cents INTEGER NOT NULL,
      trial_days INTEGER NOT NULL DEFAULT 0,
      features TEXT NOT NULL DEFAULT '[]',
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      UNIQUE(tenant_id, name)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_plans_tenant ON subscription_plans(tenant_id, is_active)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS subscriptions (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      customer_id TEXT NOT NULL,
      plan_id TEXT NOT NULL,
      payment_method_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'ACTIVE',
      current_period_start TEXT NOT NULL,
      current_period_end TEXT NOT NULL,
      next_billing_date TEXT NOT NULL,
      trial_end_date TEXT,
      cancelled_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(plan_id) REFERENCES subscription_plans(id),
      FOREIGN KEY(payment_method_id) REFERENCES payment_methods(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_subs_tenant ON subscriptions(tenant_id, status)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_subs_customer ON subscriptions(customer_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_subs_billing ON subscriptions(next_billing_date)"),
    // Named payment_disputes (not disputes) — "disputes" is already used by the
    // credit-repair module (client_id, credit_bureau, reason) for a different entity;
    // a second CREATE TABLE IF NOT EXISTS with that name would silently no-op and this
    // table's columns (customer_id, response_deadline, ...) would never actually exist.
    db.prepare(`CREATE TABLE IF NOT EXISTS payment_disputes (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      transaction_id TEXT NOT NULL,
      customer_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      provider_dispute_id TEXT NOT NULL,
      dispute_type TEXT NOT NULL,
      amount_cents INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'OPEN',
      reason TEXT,
      evidence TEXT DEFAULT '[]',
      submitted_at TEXT,
      response_deadline TEXT,
      resolved_at TEXT,
      resolution TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id) REFERENCES tenants(id),
      FOREIGN KEY(transaction_id) REFERENCES transactions(id),
      UNIQUE(tenant_id, provider_dispute_id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_payment_disputes_tenant ON payment_disputes(tenant_id, status)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_payment_disputes_customer ON payment_disputes(customer_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_payment_disputes_deadline ON payment_disputes(response_deadline)"),
    // ============ TEAM CHAT ============
    db.prepare(`CREATE TABLE IF NOT EXISTS team_chat_channels (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'PUBLIC',
      description TEXT,
      created_by TEXT NOT NULL,
      archived INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_chat_channels_type ON team_chat_channels(type, archived)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS team_chat_channel_members (
      id TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL,
      member_email TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'MEMBER',
      joined_at TEXT NOT NULL,
      FOREIGN KEY(channel_id) REFERENCES team_chat_channels(id)
    )`),
    db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_channel_members_unique ON team_chat_channel_members(channel_id, member_email)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_chat_channel_members_email ON team_chat_channel_members(member_email)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS team_chat_messages (
      id TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL,
      author_email TEXT NOT NULL,
      author_name TEXT NOT NULL,
      body TEXT NOT NULL,
      thread_parent_id TEXT,
      attachments_json TEXT NOT NULL DEFAULT '[]',
      crm_link_type TEXT,
      crm_link_id TEXT,
      edited_at TEXT,
      deleted_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(channel_id) REFERENCES team_chat_channels(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_chat_messages_channel_time ON team_chat_messages(channel_id, created_at)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_chat_messages_thread ON team_chat_messages(thread_parent_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_chat_messages_author ON team_chat_messages(author_email, created_at)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS team_chat_reads (
      channel_id TEXT NOT NULL,
      member_email TEXT NOT NULL,
      last_read_at TEXT NOT NULL,
      PRIMARY KEY(channel_id, member_email)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_chat_reads_email ON team_chat_reads(member_email)"),
    // ============ CRM FORMS ============
    db.prepare(`CREATE TABLE IF NOT EXISTS crm_forms (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT,
      status TEXT NOT NULL DEFAULT 'DRAFT',
      public_token TEXT NOT NULL,
      fields_json TEXT NOT NULL DEFAULT '[]',
      requires_signature INTEGER NOT NULL DEFAULT 0,
      created_by TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`),
    db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS idx_crm_forms_token ON crm_forms(public_token)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS crm_form_submissions (
      id TEXT PRIMARY KEY,
      form_id TEXT NOT NULL,
      contact_id TEXT,
      respondent_name TEXT NOT NULL,
      respondent_email TEXT NOT NULL,
      answers_json TEXT NOT NULL DEFAULT '{}',
      signature_name TEXT,
      consent_text TEXT,
      signer_ip TEXT,
      status TEXT NOT NULL DEFAULT 'SUBMITTED',
      submitted_at TEXT NOT NULL,
      FOREIGN KEY(form_id) REFERENCES crm_forms(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_crm_form_submissions_form ON crm_form_submissions(form_id, submitted_at DESC)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS crm_form_files (
      id TEXT PRIMARY KEY,
      submission_id TEXT NOT NULL,
      question_id TEXT,
      filename TEXT NOT NULL,
      content_type TEXT NOT NULL,
      object_key TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY(submission_id) REFERENCES crm_form_submissions(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_crm_form_files_submission ON crm_form_files(submission_id)"),
    // ============ COMMISSION RULES ============
    db.prepare(`CREATE TABLE IF NOT EXISTS crm_commission_rules (
      id TEXT PRIMARY KEY,
      service_name TEXT NOT NULL,
      applies_to TEXT NOT NULL,
      percentage_bps INTEGER NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_commission_rules_sort ON crm_commission_rules(sort_order)"),
    // ============ CALENDAR EXTERNAL SYNC ============
    db.prepare(`CREATE TABLE IF NOT EXISTS calendar_external_events (
      booking_id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      external_event_id TEXT NOT NULL,
      owner TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`),
    // ============ CYNCRO DISPATCH ============
    db.prepare(`CREATE TABLE IF NOT EXISTS dispatch_customers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      phone TEXT,
      email TEXT,
      notes TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS dispatch_properties (
      id TEXT PRIMARY KEY,
      customer_id TEXT NOT NULL,
      address TEXT NOT NULL,
      city TEXT,
      state TEXT,
      zip TEXT,
      notes TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(customer_id) REFERENCES dispatch_customers(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_dispatch_properties_customer ON dispatch_properties(customer_id)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS dispatch_equipment (
      id TEXT PRIMARY KEY,
      property_id TEXT NOT NULL,
      name TEXT NOT NULL,
      model TEXT,
      serial_number TEXT,
      installed_at TEXT,
      warranty_expires_at TEXT,
      notes TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(property_id) REFERENCES dispatch_properties(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_dispatch_equipment_property ON dispatch_equipment(property_id)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS dispatch_technicians (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT,
      phone TEXT,
      role TEXT NOT NULL DEFAULT 'TECHNICIAN',
      hourly_rate_cents INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS dispatch_jobs (
      id TEXT PRIMARY KEY,
      customer_id TEXT NOT NULL,
      property_id TEXT,
      service_type TEXT NOT NULL,
      description TEXT,
      address TEXT NOT NULL,
      scheduled_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'BOOKED',
      assigned_tech_id TEXT,
      revenue_cents INTEGER NOT NULL DEFAULT 0,
      estimated_minutes INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(customer_id) REFERENCES dispatch_customers(id),
      FOREIGN KEY(property_id) REFERENCES dispatch_properties(id),
      FOREIGN KEY(assigned_tech_id) REFERENCES dispatch_technicians(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_dispatch_jobs_status ON dispatch_jobs(status, scheduled_at)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_dispatch_jobs_tech ON dispatch_jobs(assigned_tech_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_dispatch_jobs_customer ON dispatch_jobs(customer_id)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS dispatch_job_notes (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL,
      author TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY(job_id) REFERENCES dispatch_jobs(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_dispatch_job_notes_job ON dispatch_job_notes(job_id, created_at)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS dispatch_job_time_entries (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL,
      tech_id TEXT,
      clock_in_at TEXT NOT NULL,
      clock_out_at TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY(job_id) REFERENCES dispatch_jobs(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_dispatch_time_job ON dispatch_job_time_entries(job_id)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS dispatch_job_materials (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL,
      name TEXT NOT NULL,
      quantity REAL NOT NULL DEFAULT 1,
      unit_cost_cents INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      FOREIGN KEY(job_id) REFERENCES dispatch_jobs(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_dispatch_materials_job ON dispatch_job_materials(job_id)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS dispatch_inventory (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      category TEXT,
      brand TEXT,
      size TEXT,
      sku TEXT,
      quantity REAL NOT NULL DEFAULT 0,
      unit TEXT,
      min_quantity REAL,
      unit_cost_cents INTEGER,
      location TEXT,
      condition TEXT,
      notes TEXT,
      source TEXT NOT NULL DEFAULT 'MANUAL',
      scan_confidence TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_dispatch_inventory_name ON dispatch_inventory(name)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS automation_workflows (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT,
      trigger TEXT NOT NULL,
      trigger_filter TEXT NOT NULL DEFAULT '{}',
      steps TEXT NOT NULL DEFAULT '[]',
      active INTEGER NOT NULL DEFAULT 1,
      enrolled_count INTEGER NOT NULL DEFAULT 0,
      completed_count INTEGER NOT NULL DEFAULT 0,
      last_run_at TEXT,
      created_by TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_automation_workflows_tenant ON automation_workflows(tenant_id, trigger, active)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS automation_enrollments (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      workflow_id TEXT NOT NULL,
      contact_id TEXT,
      context TEXT NOT NULL DEFAULT '{}',
      step_index INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'ACTIVE',
      next_run_at TEXT,
      last_error TEXT,
      started_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_automation_enrollments_due ON automation_enrollments(status, next_run_at)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_automation_enrollments_wf ON automation_enrollments(workflow_id, status)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS automation_events (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      workflow_id TEXT NOT NULL,
      enrollment_id TEXT,
      contact_id TEXT,
      step_index INTEGER,
      kind TEXT NOT NULL,
      detail TEXT,
      created_at TEXT NOT NULL
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_automation_events_wf ON automation_events(workflow_id, created_at DESC)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS dispatch_google_events (
      job_id TEXT NOT NULL,
      owner TEXT NOT NULL,
      external_event_id TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (job_id, owner)
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS dispatch_invoices (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL,
      customer_id TEXT NOT NULL,
      amount_cents INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'DRAFT',
      issued_at TEXT,
      paid_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(job_id) REFERENCES dispatch_jobs(id),
      FOREIGN KEY(customer_id) REFERENCES dispatch_customers(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_dispatch_invoices_job ON dispatch_invoices(job_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_dispatch_invoices_customer ON dispatch_invoices(customer_id)"),
    // ============ CYNCRO STUDIO ============
    db.prepare(`CREATE TABLE IF NOT EXISTS studio_pages (
      id TEXT PRIMARY KEY,
      tenant_id TEXT,
      slug TEXT NOT NULL,
      title TEXT NOT NULL,
      sections_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'DRAFT',
      seo_title TEXT,
      seo_description TEXT,
      submission_count INTEGER NOT NULL DEFAULT 0,
      created_by TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`),
    db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS idx_studio_pages_slug ON studio_pages(slug)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_studio_pages_status ON studio_pages(status)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS studio_submissions (
      id TEXT PRIMARY KEY,
      page_id TEXT NOT NULL,
      tenant_id TEXT,
      contact_id TEXT,
      answers_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      FOREIGN KEY(page_id) REFERENCES studio_pages(id)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_studio_submissions_page ON studio_submissions(page_id, created_at DESC)"),
  ]);
  // Migration: add tenant_id columns to tables that predate multi-tenancy, then their
  // indexes. Run sequentially with try/catch (not inside the batch above) because
  // ADD COLUMN has no IF NOT EXISTS guard in SQLite — once a column exists, re-running
  // it throws "duplicate column", and since db.batch() is transactional, that failure
  // would silently roll back every CREATE TABLE in the batch on every later restart.
  for (const statement of [
    "ALTER TABLE auth_users ADD COLUMN default_tenant_id TEXT",
    "ALTER TABLE crm_accounts ADD COLUMN tenant_id TEXT",
    "CREATE INDEX IF NOT EXISTS crm_accounts_tenant_idx ON crm_accounts(tenant_id)",
    "ALTER TABLE crm_contacts ADD COLUMN tenant_id TEXT",
    "ALTER TABLE crm_contacts ADD COLUMN tags TEXT",
    "UPDATE crm_contacts SET tenant_id=(SELECT id FROM tenants ORDER BY created_at ASC LIMIT 1) WHERE tenant_id IS NULL",
    "UPDATE crm_accounts SET tenant_id=(SELECT id FROM tenants ORDER BY created_at ASC LIMIT 1) WHERE tenant_id IS NULL",
    "CREATE INDEX IF NOT EXISTS crm_contacts_tenant_idx ON crm_contacts(tenant_id)",
    "ALTER TABLE crm_opportunities ADD COLUMN tenant_id TEXT",
    "CREATE INDEX IF NOT EXISTS crm_opportunities_tenant_idx ON crm_opportunities(tenant_id)",
    "ALTER TABLE crm_activities ADD COLUMN tenant_id TEXT",
    "CREATE INDEX IF NOT EXISTS crm_activities_tenant_idx ON crm_activities(tenant_id)",
    "ALTER TABLE crm_pipelines ADD COLUMN tenant_id TEXT",
    "CREATE INDEX IF NOT EXISTS crm_pipelines_tenant_idx ON crm_pipelines(tenant_id)",
    "ALTER TABLE crm_pipeline_stages ADD COLUMN tenant_id TEXT",
    "CREATE INDEX IF NOT EXISTS crm_pipeline_stages_tenant_idx ON crm_pipeline_stages(tenant_id)",
    "ALTER TABLE work_tasks ADD COLUMN tenant_id TEXT",
    "CREATE INDEX IF NOT EXISTS work_tasks_tenant_idx ON work_tasks(tenant_id)",
    "ALTER TABLE calendar_event_types ADD COLUMN tenant_id TEXT",
    "CREATE INDEX IF NOT EXISTS calendar_event_types_tenant_idx ON calendar_event_types(tenant_id)",
    "ALTER TABLE calendar_bookings ADD COLUMN tenant_id TEXT",
    "CREATE INDEX IF NOT EXISTS calendar_bookings_tenant_idx ON calendar_bookings(tenant_id)",
    "ALTER TABLE calendar_availability ADD COLUMN tenant_id TEXT",
    "ALTER TABLE calendar_feeds ADD COLUMN tenant_id TEXT",
    "ALTER TABLE calendar_webhook_endpoints ADD COLUMN tenant_id TEXT",
    "CREATE INDEX IF NOT EXISTS idx_webhook_endpoints_tenant ON calendar_webhook_endpoints(tenant_id)",
    "ALTER TABLE calendar_webhook_deliveries ADD COLUMN tenant_id TEXT",
    "ALTER TABLE calendar_ab_experiments ADD COLUMN tenant_id TEXT",
    "CREATE INDEX IF NOT EXISTS idx_ab_experiments_tenant ON calendar_ab_experiments(tenant_id)",
    "ALTER TABLE calendar_ab_events ADD COLUMN tenant_id TEXT",
    "ALTER TABLE crm_agent_runs ADD COLUMN tenant_id TEXT",
    "CREATE INDEX IF NOT EXISTS crm_agent_runs_tenant_idx ON crm_agent_runs(tenant_id)",
    "ALTER TABLE attribution_touchpoints ADD COLUMN tenant_id TEXT",
    "CREATE INDEX IF NOT EXISTS attribution_touchpoints_tenant_idx ON attribution_touchpoints(tenant_id)",
    "ALTER TABLE attribution_spend ADD COLUMN tenant_id TEXT",
    "CREATE INDEX IF NOT EXISTS attribution_spend_tenant_idx ON attribution_spend(tenant_id)",
    "ALTER TABLE attribution_print_campaigns ADD COLUMN tenant_id TEXT",
    "ALTER TABLE attribution_reports ADD COLUMN tenant_id TEXT",
    "ALTER TABLE crm_automation_rules ADD COLUMN tenant_id TEXT",
    "CREATE INDEX IF NOT EXISTS crm_automation_rules_tenant_idx ON crm_automation_rules(tenant_id)",
    "ALTER TABLE crm_automation_runs ADD COLUMN tenant_id TEXT",
    "ALTER TABLE crm_commission_rules ADD COLUMN tenant_id TEXT",
    "CREATE INDEX IF NOT EXISTS crm_commission_rules_tenant_idx ON crm_commission_rules(tenant_id)",
    "ALTER TABLE crm_social_flows ADD COLUMN tenant_id TEXT",
    "CREATE INDEX IF NOT EXISTS crm_social_flows_tenant_idx ON crm_social_flows(tenant_id)",
    "ALTER TABLE crm_invoices ADD COLUMN tenant_id TEXT",
    "CREATE INDEX IF NOT EXISTS crm_invoices_tenant_idx ON crm_invoices(tenant_id)",
    "ALTER TABLE crm_contracts ADD COLUMN tenant_id TEXT",
    "CREATE INDEX IF NOT EXISTS crm_contracts_tenant_idx ON crm_contracts(tenant_id)",
    "ALTER TABLE crm_forms ADD COLUMN tenant_id TEXT",
    "ALTER TABLE crm_forms ADD COLUMN settings_json TEXT",
    "ALTER TABLE dispatch_jobs ADD COLUMN booking_id TEXT",
    "ALTER TABLE dispatch_jobs ADD COLUMN invoice_id TEXT",
    "ALTER TABLE auto_deals ADD COLUMN invoice_id TEXT",
    "ALTER TABLE service_repair_orders ADD COLUMN invoice_id TEXT",
    "ALTER TABLE service_repair_orders ADD COLUMN contact_id TEXT",
    "CREATE TABLE IF NOT EXISTS msg_channels (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, kind TEXT NOT NULL, external_id TEXT NOT NULL, display_name TEXT NOT NULL, access_token TEXT, meta_user_id TEXT, status TEXT NOT NULL DEFAULT 'ACTIVE', created_at TEXT NOT NULL, updated_at TEXT NOT NULL)",
    "CREATE INDEX IF NOT EXISTS idx_msg_channels_ext ON msg_channels(kind, external_id, status)",
    "CREATE INDEX IF NOT EXISTS idx_msg_channels_tenant ON msg_channels(tenant_id, status)",
    "CREATE TABLE IF NOT EXISTS msg_threads (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, kind TEXT NOT NULL, channel_id TEXT, contact_id TEXT, external_user_id TEXT NOT NULL, display_name TEXT NOT NULL, handle TEXT, subject TEXT, status TEXT NOT NULL DEFAULT 'OPEN', unread INTEGER NOT NULL DEFAULT 0, assigned_to TEXT, intent TEXT, draft TEXT, draft_at TEXT, needs_human INTEGER NOT NULL DEFAULT 0, auto_reply_day TEXT, auto_replies_today INTEGER NOT NULL DEFAULT 0, opted_out INTEGER NOT NULL DEFAULT 0, last_message_at TEXT, last_inbound_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)",
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_msg_threads_person ON msg_threads(tenant_id, kind, external_user_id)",
    "CREATE INDEX IF NOT EXISTS idx_msg_threads_list ON msg_threads(tenant_id, status, last_message_at)",
    "CREATE TABLE IF NOT EXISTS msg_messages (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, thread_id TEXT NOT NULL, direction TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'MESSAGE', body TEXT NOT NULL, external_id TEXT, external_ref TEXT, sent_by TEXT, status TEXT NOT NULL, error TEXT, created_at TEXT NOT NULL)",
    "CREATE INDEX IF NOT EXISTS idx_msg_messages_thread ON msg_messages(thread_id, created_at)",
    "CREATE INDEX IF NOT EXISTS idx_msg_messages_ext ON msg_messages(tenant_id, external_id)",
    "CREATE TABLE IF NOT EXISTS msg_settings (tenant_id TEXT PRIMARY KEY, settings_json TEXT NOT NULL, updated_at TEXT NOT NULL)",
    "ALTER TABLE crm_contacts ADD COLUMN email_opt_out INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE crm_contacts ADD COLUMN sms_opt_out INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE crm_contacts ADD COLUMN unsub_token TEXT",
    "ALTER TABLE crm_contacts ADD COLUMN custom_json TEXT",
    "CREATE INDEX IF NOT EXISTS idx_crm_contacts_unsub ON crm_contacts(unsub_token)",
    "CREATE TABLE IF NOT EXISTS crm_campaigns (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT NOT NULL, channel TEXT NOT NULL, subject TEXT, body TEXT NOT NULL, audience_json TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'DRAFT', scheduled_at TEXT, created_by TEXT, total INTEGER NOT NULL DEFAULT 0, sent INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0, skipped INTEGER NOT NULL DEFAULT 0, started_at TEXT, finished_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)",
    "CREATE INDEX IF NOT EXISTS idx_crm_campaigns_due ON crm_campaigns(status, scheduled_at)",
    "CREATE TABLE IF NOT EXISTS crm_campaign_recipients (id TEXT PRIMARY KEY, campaign_id TEXT NOT NULL, tenant_id TEXT NOT NULL, contact_id TEXT NOT NULL, status TEXT NOT NULL, detail TEXT, sent_at TEXT, created_at TEXT NOT NULL)",
    "CREATE INDEX IF NOT EXISTS idx_crm_campaign_recipients ON crm_campaign_recipients(campaign_id, status)",
    "CREATE TABLE IF NOT EXISTS crm_field_defs (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, key TEXT NOT NULL, label TEXT NOT NULL, type TEXT NOT NULL DEFAULT 'text', options_json TEXT, position INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL)",
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_crm_field_defs_key ON crm_field_defs(tenant_id, key)",
    "CREATE TABLE IF NOT EXISTS tenant_addons (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, addon TEXT NOT NULL, stripe_subscription_id TEXT, status TEXT NOT NULL, current_period_end TEXT, cancel_at_period_end INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)",
    "CREATE INDEX IF NOT EXISTS idx_tenant_addons_tenant ON tenant_addons(tenant_id, status)",
    "CREATE TABLE IF NOT EXISTS cyncro_agents (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL, instructions TEXT NOT NULL, tools_json TEXT NOT NULL DEFAULT '[]', schedule TEXT NOT NULL DEFAULT 'MANUAL', run_hour INTEGER NOT NULL DEFAULT 8, auto_act INTEGER NOT NULL DEFAULT 0, daily_cap INTEGER NOT NULL DEFAULT 10, run_as TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, template_key TEXT, last_run_at TEXT, created_by TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)",
    "CREATE INDEX IF NOT EXISTS cyncro_agents_tenant_idx ON cyncro_agents(tenant_id, active)",
    "CREATE TABLE IF NOT EXISTS cyncro_agent_runs (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, agent_id TEXT NOT NULL, trigger TEXT NOT NULL, contact_id TEXT, input TEXT, reply TEXT, tool_calls_json TEXT, acted_json TEXT, pending_json TEXT, status TEXT NOT NULL DEFAULT 'DONE', error TEXT, started_at TEXT NOT NULL, finished_at TEXT)",
    "CREATE INDEX IF NOT EXISTS cyncro_agent_runs_idx ON cyncro_agent_runs(tenant_id, agent_id, started_at)",
    "ALTER TABLE dispatch_customers ADD COLUMN contact_id TEXT",
    "ALTER TABLE auto_customers ADD COLUMN contact_id TEXT",
    "CREATE INDEX IF NOT EXISTS dispatch_customers_contact_idx ON dispatch_customers(contact_id)",
    "CREATE INDEX IF NOT EXISTS auto_customers_contact_idx ON auto_customers(contact_id)",
    "CREATE TABLE IF NOT EXISTS background_agents (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, kind TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0, settings_json TEXT, last_run_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)",
    "CREATE UNIQUE INDEX IF NOT EXISTS background_agents_kind_idx ON background_agents(tenant_id, kind)",
    "CREATE TABLE IF NOT EXISTS background_agent_runs (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, kind TEXT NOT NULL, trigger TEXT, started_at TEXT NOT NULL, finished_at TEXT, actions INTEGER NOT NULL DEFAULT 0, summary TEXT, details_json TEXT)",
    "CREATE INDEX IF NOT EXISTS background_agent_runs_idx ON background_agent_runs(tenant_id, kind, started_at)",
    "ALTER TABLE crm_invoices ADD COLUMN reminder_count INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE crm_invoices ADD COLUMN last_reminded_at TEXT",
    "ALTER TABLE auth_users ADD COLUMN phone TEXT",
    "ALTER TABLE tenants ADD COLUMN parent_tenant_id TEXT",
    "CREATE INDEX IF NOT EXISTS tenants_parent_idx ON tenants(parent_tenant_id)",
    "ALTER TABLE crm_opportunities ADD COLUMN service_kind TEXT",
    "CREATE TABLE IF NOT EXISTS crm_commission_plans (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, member_email TEXT NOT NULL, default_rate_bps INTEGER NOT NULL DEFAULT 2000, basis TEXT NOT NULL DEFAULT 'PROFIT', residual_flat_cents INTEGER NOT NULL DEFAULT 0, notes TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)",
    "CREATE UNIQUE INDEX IF NOT EXISTS crm_commission_plans_member_idx ON crm_commission_plans(tenant_id, member_email)",
    "CREATE TABLE IF NOT EXISTS crm_commission_entries (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, month TEXT NOT NULL, member_email TEXT NOT NULL, label TEXT NOT NULL, deal_id TEXT, revenue_cents INTEGER NOT NULL DEFAULT 0, cost_cents INTEGER NOT NULL DEFAULT 0, rate_bps INTEGER NOT NULL DEFAULT 0, basis TEXT NOT NULL DEFAULT 'PROFIT', payout_cents INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'PENDING', paid_at TEXT, notes TEXT, created_by TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)",
    "CREATE INDEX IF NOT EXISTS crm_commission_entries_month_idx ON crm_commission_entries(tenant_id, month, member_email)",
    "ALTER TABLE tenants ADD COLUMN trial_ends_at TEXT",
    "ALTER TABLE tenant_subscriptions ADD COLUMN cancel_at_period_end INTEGER DEFAULT 0",
    "CREATE TABLE IF NOT EXISTS stripe_events (id TEXT PRIMARY KEY, type TEXT NOT NULL, outcome TEXT, created_at TEXT NOT NULL)",
    "CREATE TABLE IF NOT EXISTS ai_conversations (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, user_email TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL)",
    "CREATE INDEX IF NOT EXISTS idx_ai_conversations_user ON ai_conversations(tenant_id, user_email, created_at)",
    "CREATE TABLE IF NOT EXISTS ai_pending_actions (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, user_email TEXT NOT NULL, tool TEXT NOT NULL, input TEXT NOT NULL, summary TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'PENDING', result TEXT, created_at TEXT NOT NULL, resolved_at TEXT)",
    "CREATE INDEX IF NOT EXISTS idx_ai_pending_user ON ai_pending_actions(tenant_id, user_email, status)",
    "ALTER TABLE ai_pending_actions ADD COLUMN auto INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE ai_pending_actions ADD COLUMN via TEXT",
    "CREATE TABLE IF NOT EXISTS ai_usage (tenant_id TEXT NOT NULL, month TEXT NOT NULL, calls INTEGER NOT NULL DEFAULT 0, input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (tenant_id, month))",
    "CREATE TABLE IF NOT EXISTS mcp_connections (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT NOT NULL, url TEXT NOT NULL, auth_token TEXT, created_by TEXT, active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)",
    "CREATE INDEX IF NOT EXISTS idx_mcp_connections_tenant ON mcp_connections(tenant_id, active)",
    "ALTER TABLE api_keys ADD COLUMN member_email TEXT",
    "CREATE TABLE IF NOT EXISTS rate_limits (key TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0, window_start INTEGER NOT NULL)",
    "CREATE TABLE IF NOT EXISTS auth_attempts (key TEXT PRIMARY KEY, failures INTEGER NOT NULL DEFAULT 0, first_at TEXT NOT NULL, locked_until TEXT, updated_at TEXT NOT NULL)",
    "CREATE TABLE IF NOT EXISTS auth_totp (user_id TEXT PRIMARY KEY, secret TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0, backup_codes TEXT NOT NULL DEFAULT '[]', enabled_at TEXT, created_at TEXT NOT NULL)",
    "CREATE TABLE IF NOT EXISTS auth_2fa_challenges (token TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at TEXT NOT NULL, created_at TEXT NOT NULL)",
    "ALTER TABLE auth_sessions ADD COLUMN device TEXT",
    "ALTER TABLE auth_sessions ADD COLUMN ip TEXT",
    "ALTER TABLE auth_sessions ADD COLUMN last_seen_at TEXT",
    "ALTER TABLE api_keys ADD COLUMN updated_at TEXT",
    "ALTER TABLE prime_missions ADD COLUMN tenant_id TEXT",
    "ALTER TABLE automation_workflows ADD COLUMN exit_trigger TEXT",
    "ALTER TABLE automation_workflows ADD COLUMN settings_json TEXT",
    "ALTER TABLE automation_workflows ADD COLUMN hook_token TEXT",
    "ALTER TABLE automation_workflows ADD COLUMN hook_last_payload TEXT",
    "ALTER TABLE automation_workflows ADD COLUMN hook_last_at TEXT",
    "ALTER TABLE automation_workflows ADD COLUMN hook_hits INTEGER NOT NULL DEFAULT 0",
    "CREATE INDEX IF NOT EXISTS idx_automation_workflows_hook ON automation_workflows(hook_token)",
    "ALTER TABLE automation_enrollments ADD COLUMN cursor TEXT",
    "ALTER TABLE automation_enrollments ADD COLUMN wait_for TEXT",
    "CREATE INDEX IF NOT EXISTS idx_automation_enrollments_wait ON automation_enrollments(status, wait_for, contact_id)",
    "ALTER TABLE crm_contacts ADD COLUMN lead_score INTEGER NOT NULL DEFAULT 0",
    "CREATE TABLE IF NOT EXISTS automation_scan_marks (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, workflow_id TEXT NOT NULL, mark_key TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(workflow_id, mark_key))",
    "ALTER TABLE tenants ADD COLUMN settings_json TEXT",
    "CREATE TABLE IF NOT EXISTS auth_password_resets (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, token TEXT NOT NULL UNIQUE, expires_at TEXT NOT NULL, used_at TEXT, created_at TEXT NOT NULL)",
    "CREATE INDEX IF NOT EXISTS idx_auth_password_resets_user ON auth_password_resets(user_id)",
    "ALTER TABLE team_chat_channels ADD COLUMN tenant_id TEXT",
    "CREATE INDEX IF NOT EXISTS idx_chat_channels_tenant ON team_chat_channels(tenant_id, archived)",
    "UPDATE team_chat_channels SET tenant_id=(SELECT id FROM tenants ORDER BY created_at ASC LIMIT 1) WHERE tenant_id IS NULL",
    "CREATE TABLE IF NOT EXISTS studio_page_views (id TEXT PRIMARY KEY, tenant_id TEXT, page_id TEXT NOT NULL, referrer TEXT, user_agent TEXT, created_at TEXT NOT NULL)",
    "CREATE INDEX IF NOT EXISTS idx_studio_page_views_page ON studio_page_views(page_id, created_at)",
    "CREATE INDEX IF NOT EXISTS idx_studio_page_views_tenant ON studio_page_views(tenant_id, created_at)",
    "UPDATE crm_forms SET tenant_id=(SELECT id FROM tenants ORDER BY created_at ASC LIMIT 1) WHERE tenant_id IS NULL",
    "UPDATE studio_pages SET tenant_id=(SELECT id FROM tenants ORDER BY created_at ASC LIMIT 1) WHERE tenant_id IS NULL",
    "UPDATE studio_submissions SET tenant_id=(SELECT p.tenant_id FROM studio_pages p WHERE p.id=studio_submissions.page_id) WHERE tenant_id IS NULL",
    "CREATE INDEX IF NOT EXISTS crm_forms_tenant_idx ON crm_forms(tenant_id)",
    "ALTER TABLE crm_sales_playbooks ADD COLUMN tenant_id TEXT",
    "CREATE INDEX IF NOT EXISTS crm_sales_playbooks_tenant_idx ON crm_sales_playbooks(tenant_id)",
    "ALTER TABLE calendar_blocked_times ADD COLUMN tenant_id TEXT",
    "CREATE INDEX IF NOT EXISTS calendar_blocked_times_tenant_idx ON calendar_blocked_times(tenant_id)",
    "ALTER TABLE calendar_resources ADD COLUMN tenant_id TEXT",
    "CREATE INDEX IF NOT EXISTS calendar_resources_tenant_idx ON calendar_resources(tenant_id)",
    "ALTER TABLE calendar_resource_bookings ADD COLUMN tenant_id TEXT",
    "ALTER TABLE calendar_routing_rules ADD COLUMN tenant_id TEXT",
    "CREATE INDEX IF NOT EXISTS calendar_routing_rules_tenant_idx ON calendar_routing_rules(tenant_id)",
    "ALTER TABLE calendar_recurrence_rules ADD COLUMN tenant_id TEXT",
    "CREATE INDEX IF NOT EXISTS calendar_recurrence_rules_tenant_idx ON calendar_recurrence_rules(tenant_id)",
    "ALTER TABLE calendar_slot_holds ADD COLUMN tenant_id TEXT",
    "ALTER TABLE calendar_waitlist ADD COLUMN tenant_id TEXT",
    "CREATE INDEX IF NOT EXISTS calendar_waitlist_tenant_idx ON calendar_waitlist(tenant_id)",
    "ALTER TABLE calendar_feeds ADD COLUMN tenant_id TEXT",
    "ALTER TABLE calendar_audit_log ADD COLUMN tenant_id TEXT",
    "DROP INDEX IF EXISTS crm_accounts_domain_unique",
    "DROP INDEX IF EXISTS crm_contacts_email_unique",
    "CREATE UNIQUE INDEX IF NOT EXISTS crm_accounts_tenant_domain_unique ON crm_accounts(tenant_id, domain) WHERE domain IS NOT NULL",
    "CREATE UNIQUE INDEX IF NOT EXISTS crm_contacts_tenant_email_unique ON crm_contacts(tenant_id, lower(email)) WHERE email IS NOT NULL",
    "ALTER TABLE dispatch_jobs ADD COLUMN lat REAL",
    "ALTER TABLE dispatch_jobs ADD COLUMN lng REAL",
    "ALTER TABLE dispatch_customers ADD COLUMN tenant_id TEXT",
    "CREATE INDEX IF NOT EXISTS idx_dispatch_customers_tenant ON dispatch_customers(tenant_id)",
    "ALTER TABLE dispatch_properties ADD COLUMN tenant_id TEXT",
    "CREATE INDEX IF NOT EXISTS idx_dispatch_properties_tenant ON dispatch_properties(tenant_id)",
    "ALTER TABLE dispatch_equipment ADD COLUMN tenant_id TEXT",
    "CREATE INDEX IF NOT EXISTS idx_dispatch_equipment_tenant ON dispatch_equipment(tenant_id)",
    "ALTER TABLE dispatch_technicians ADD COLUMN tenant_id TEXT",
    "CREATE INDEX IF NOT EXISTS idx_dispatch_technicians_tenant ON dispatch_technicians(tenant_id)",
    "ALTER TABLE dispatch_jobs ADD COLUMN tenant_id TEXT",
    "CREATE INDEX IF NOT EXISTS idx_dispatch_jobs_tenant ON dispatch_jobs(tenant_id)",
    "ALTER TABLE dispatch_job_notes ADD COLUMN tenant_id TEXT",
    "CREATE INDEX IF NOT EXISTS idx_dispatch_job_notes_tenant ON dispatch_job_notes(tenant_id)",
    "ALTER TABLE dispatch_job_time_entries ADD COLUMN tenant_id TEXT",
    "CREATE INDEX IF NOT EXISTS idx_dispatch_job_time_entries_tenant ON dispatch_job_time_entries(tenant_id)",
    "ALTER TABLE dispatch_job_materials ADD COLUMN tenant_id TEXT",
    "CREATE INDEX IF NOT EXISTS idx_dispatch_job_materials_tenant ON dispatch_job_materials(tenant_id)",
    "ALTER TABLE dispatch_invoices ADD COLUMN tenant_id TEXT",
    "CREATE INDEX IF NOT EXISTS idx_dispatch_invoices_tenant ON dispatch_invoices(tenant_id)",
    "ALTER TABLE dispatch_inventory ADD COLUMN tenant_id TEXT",
    "CREATE INDEX IF NOT EXISTS idx_dispatch_inventory_tenant ON dispatch_inventory(tenant_id)",
    "UPDATE dispatch_customers SET tenant_id=(SELECT id FROM tenants ORDER BY created_at ASC LIMIT 1) WHERE tenant_id IS NULL",
    "UPDATE dispatch_technicians SET tenant_id=(SELECT id FROM tenants ORDER BY created_at ASC LIMIT 1) WHERE tenant_id IS NULL",
    "UPDATE dispatch_jobs SET tenant_id=(SELECT id FROM tenants ORDER BY created_at ASC LIMIT 1) WHERE tenant_id IS NULL",
    "UPDATE dispatch_inventory SET tenant_id=(SELECT id FROM tenants ORDER BY created_at ASC LIMIT 1) WHERE tenant_id IS NULL",
    "UPDATE dispatch_properties SET tenant_id=(SELECT c.tenant_id FROM dispatch_customers c WHERE c.id=dispatch_properties.customer_id) WHERE tenant_id IS NULL",
    "UPDATE dispatch_equipment SET tenant_id=(SELECT p.tenant_id FROM dispatch_properties p WHERE p.id=dispatch_equipment.property_id) WHERE tenant_id IS NULL",
    "UPDATE dispatch_job_notes SET tenant_id=(SELECT j.tenant_id FROM dispatch_jobs j WHERE j.id=dispatch_job_notes.job_id) WHERE tenant_id IS NULL",
    "UPDATE dispatch_job_time_entries SET tenant_id=(SELECT j.tenant_id FROM dispatch_jobs j WHERE j.id=dispatch_job_time_entries.job_id) WHERE tenant_id IS NULL",
    "UPDATE dispatch_job_materials SET tenant_id=(SELECT j.tenant_id FROM dispatch_jobs j WHERE j.id=dispatch_job_materials.job_id) WHERE tenant_id IS NULL",
    "UPDATE dispatch_invoices SET tenant_id=(SELECT j.tenant_id FROM dispatch_jobs j WHERE j.id=dispatch_invoices.job_id) WHERE tenant_id IS NULL",
    "ALTER TABLE calendar_oauth_connections ADD COLUMN scopes TEXT",
    "CREATE INDEX IF NOT EXISTS calendar_audit_log_tenant_idx ON calendar_audit_log(tenant_id)",
    "ALTER TABLE loan_applications ADD COLUMN annual_income_cents INTEGER",
    "ALTER TABLE loan_applications ADD COLUMN monthly_debt_payments_cents INTEGER",
    "ALTER TABLE loan_applications ADD COLUMN employment_status TEXT",
    "ALTER TABLE loan_applications ADD COLUMN self_reported_credit_score INTEGER",
    "ALTER TABLE loan_applications ADD COLUMN ai_recommendation TEXT",
    "ALTER TABLE credit_repair_clients ADD COLUMN assigned_rep TEXT",
    "ALTER TABLE credit_repair_clients ADD COLUMN portal_token TEXT",
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_credit_clients_portal_token ON credit_repair_clients(portal_token)",
    "ALTER TABLE auto_inventory ADD COLUMN store_id TEXT",
    "ALTER TABLE auto_inventory ADD COLUMN color TEXT",
    "ALTER TABLE auto_inventory ADD COLUMN body_style TEXT",
    "ALTER TABLE auto_inventory ADD COLUMN drivetrain TEXT",
    "ALTER TABLE auto_inventory ADD COLUMN recon_cost_cents INTEGER",
    "ALTER TABLE auto_inventory ADD COLUMN kbb_value_cents INTEGER",
    "ALTER TABLE auto_inventory ADD COLUMN jdpower_value_cents INTEGER",
    "ALTER TABLE auto_inventory ADD COLUMN mmr_value_cents INTEGER",
    "ALTER TABLE auto_inventory ADD COLUMN acquired_at TEXT",
    "ALTER TABLE auto_inventory ADD COLUMN notes TEXT",
    "ALTER TABLE auto_lenders ADD COLUMN lender_type TEXT",
    "ALTER TABLE auto_lenders ADD COLUMN region TEXT",
    "ALTER TABLE auto_lenders ADD COLUMN website TEXT",
    "ALTER TABLE auto_lenders ADD COLUMN phone TEXT",
    "CREATE INDEX IF NOT EXISTS idx_auto_inventory_store ON auto_inventory(store_id)",
    "ALTER TABLE auto_deals ADD COLUMN store_id TEXT",
    "CREATE INDEX IF NOT EXISTS idx_auto_deals_store ON auto_deals(store_id)",
    "ALTER TABLE service_repair_orders ADD COLUMN store_id TEXT",
    "CREATE INDEX IF NOT EXISTS idx_service_ro_store ON service_repair_orders(store_id)",
    "ALTER TABLE auto_deals ADD COLUMN contract_sent_at TEXT",
    "ALTER TABLE auto_deals ADD COLUMN contract_signed_at TEXT",
    "ALTER TABLE auto_deals ADD COLUMN signer_name TEXT",
    "ALTER TABLE auto_deals ADD COLUMN signature_data TEXT",
  ]) {
    try { await db.prepare(statement).run(); } catch { /* already migrated */ }
  }
  try {
    await db
      .prepare("ALTER TABLE calendar_event_types ADD COLUMN host_name TEXT")
      .run();
  } catch {
    /* already migrated */
  }
  try {
    await db
      .prepare(
        "ALTER TABLE calendar_event_types ADD COLUMN duration_options TEXT",
      )
      .run();
  } catch {
    /* already migrated */
  }
  try {
    await db
      .prepare(
        "ALTER TABLE crm_opportunities ADD COLUMN residual_flat_cents INTEGER NOT NULL DEFAULT 2500",
      )
      .run();
  } catch {
    /* already migrated */
  }
  try {
    await db
      .prepare(
        "ALTER TABLE crm_opportunities ADD COLUMN cost_cents INTEGER NOT NULL DEFAULT 0",
      )
      .run();
  } catch {
    /* already migrated */
  }
  // Premium calendar columns
  for (const statement of [
    "ALTER TABLE calendar_event_types ADD COLUMN color TEXT NOT NULL DEFAULT '#C1283E'",
    "ALTER TABLE calendar_event_types ADD COLUMN price_cents INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE calendar_event_types ADD COLUMN min_notice_hours INTEGER NOT NULL DEFAULT 1",
    "ALTER TABLE calendar_event_types ADD COLUMN max_advance_days INTEGER NOT NULL DEFAULT 60",
    "ALTER TABLE calendar_event_types ADD COLUMN cancellation_hours INTEGER NOT NULL DEFAULT 24",
    "ALTER TABLE calendar_event_types ADD COLUMN custom_questions TEXT NOT NULL DEFAULT '[]'",
    "ALTER TABLE calendar_event_types ADD COLUMN max_bookings_per_day INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE calendar_event_types ADD COLUMN slot_interval_minutes INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE calendar_bookings ADD COLUMN price_cents INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE calendar_bookings ADD COLUMN custom_answers TEXT NOT NULL DEFAULT '{}'",
    "ALTER TABLE calendar_bookings ADD COLUMN reminder_24h_sent INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE calendar_bookings ADD COLUMN reminder_1h_sent INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE calendar_bookings ADD COLUMN cancellation_reason TEXT",
    "ALTER TABLE calendar_bookings ADD COLUMN event_name TEXT",
  ]) {
    try { await db.prepare(statement).run(); } catch { /* already migrated */ }
  }
  // Invite columns on auth_users
  for (const statement of [
    "ALTER TABLE auth_users ADD COLUMN invite_token TEXT",
    "ALTER TABLE auth_users ADD COLUMN invite_expires_at TEXT",
  ]) {
    try { await db.prepare(statement).run(); } catch { /* already migrated */ }
  }
  for (const statement of [
    "ALTER TABLE workspace_members ADD COLUMN can_create INTEGER NOT NULL DEFAULT 1",
    "ALTER TABLE workspace_members ADD COLUMN can_edit INTEGER NOT NULL DEFAULT 1",
    "ALTER TABLE workspace_members ADD COLUMN can_delete INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE workspace_members ADD COLUMN can_export INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE workspace_members ADD COLUMN compensation_access INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE workspace_members ADD COLUMN invoice_access INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE workspace_members ADD COLUMN contract_access INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE workspace_members ADD COLUMN attribution_access INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE workspace_members ADD COLUMN work_access INTEGER NOT NULL DEFAULT 1",
    "ALTER TABLE crm_contracts ADD COLUMN opportunity_id TEXT",
    "ALTER TABLE crm_contracts ADD COLUMN invoice_id TEXT",
    "ALTER TABLE crm_contracts ADD COLUMN template_key TEXT",
    "ALTER TABLE crm_contracts ADD COLUMN expires_at TEXT",
    "ALTER TABLE crm_contracts ADD COLUMN revoked_at TEXT",
    "ALTER TABLE crm_contracts ADD COLUMN locked_at TEXT",
    "ALTER TABLE crm_contracts ADD COLUMN document_hash TEXT",
    "ALTER TABLE crm_contracts ADD COLUMN owner_signer_name TEXT",
    "ALTER TABLE crm_contracts ADD COLUMN owner_signed_at TEXT",
    "ALTER TABLE crm_contracts ADD COLUMN owner_signer_ip TEXT",
    "ALTER TABLE crm_contracts ADD COLUMN reminder_count INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE crm_contracts ADD COLUMN last_reminded_at TEXT",
  ]) {
    try {
      await db.prepare(statement).run();
    } catch {
      /* already migrated */
    }
  }
  await db
    .prepare(
      "UPDATE calendar_event_types SET duration_options=json_array(15,30,45,60) WHERE id='cyncro-default-consultation' AND (duration_options IS NULL OR duration_options='')",
    )
    .run();
  // Phase 23 - Audit Logging columns
  for (const statement of [
    "ALTER TABLE audit_logs ADD COLUMN resource_name TEXT",
    "ALTER TABLE audit_logs ADD COLUMN changes TEXT",
    "ALTER TABLE audit_logs ADD COLUMN ip_address TEXT",
    "ALTER TABLE audit_logs ADD COLUMN user_agent TEXT",
    "ALTER TABLE audit_logs ADD COLUMN status TEXT NOT NULL DEFAULT 'SUCCESS'",
    "ALTER TABLE audit_logs ADD COLUMN error_message TEXT",
  ]) {
    try { await db.prepare(statement).run(); } catch { /* already migrated */ }
  }
  db.prepare("CREATE INDEX IF NOT EXISTS audit_logs_action_idx ON audit_logs(tenant_id, action)").run().catch(() => {});
  db.prepare("CREATE INDEX IF NOT EXISTS audit_logs_resource_idx ON audit_logs(tenant_id, resource_type, resource_id)").run().catch(() => {});
  // Phase 24 - API Keys columns
  for (const statement of [
    "ALTER TABLE api_keys ADD COLUMN scopes TEXT NOT NULL DEFAULT '[]'",
    "ALTER TABLE api_keys ADD COLUMN rate_limit INTEGER NOT NULL DEFAULT 100",
    "ALTER TABLE api_keys ADD COLUMN expires_at TEXT",
  ]) {
    try { await db.prepare(statement).run(); } catch { /* already migrated */ }
  }
  // Phase 29 - Webhook Processor columns
  try { await db.prepare("ALTER TABLE webhook_deliveries ADD COLUMN response_time_ms INTEGER").run(); } catch { /* already migrated */ }
  // Add commission_notes column for custom commission overrides/splits
  try { await db.prepare("ALTER TABLE crm_opportunities ADD COLUMN commission_notes TEXT").run(); } catch { /* already migrated */ }
  // Universal Calendar™ Phase 2 — new columns
  for (const statement of [
    "ALTER TABLE calendar_bookings ADD COLUMN opportunity_id TEXT",
    "ALTER TABLE calendar_bookings ADD COLUMN lead_score INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE calendar_bookings ADD COLUMN hold_token TEXT",
    "ALTER TABLE calendar_bookings ADD COLUMN recurrence_rule_id TEXT",
    "ALTER TABLE calendar_bookings ADD COLUMN routing_rule_id TEXT",
    "ALTER TABLE calendar_bookings ADD COLUMN revenue_context TEXT",
    "ALTER TABLE calendar_bookings ADD COLUMN no_show_reason TEXT",
    "ALTER TABLE calendar_event_types ADD COLUMN routing_rule_id TEXT",
    "ALTER TABLE calendar_event_types ADD COLUMN require_hold INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE calendar_event_types ADD COLUMN buffer_strategy TEXT NOT NULL DEFAULT 'FIXED'",
    "ALTER TABLE calendar_event_types ADD COLUMN smartslot_enabled INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE calendar_event_types ADD COLUMN booking_page_title TEXT",
    "ALTER TABLE calendar_event_types ADD COLUMN booking_page_description TEXT",
  ]) {
    try { await db.prepare(statement).run(); } catch { /* already migrated */ }
  }
  const now = new Date().toISOString();
  await db.batch([
    db
      .prepare(
        `INSERT OR IGNORE INTO calendar_event_types
      (id,name,slug,description,duration_minutes,buffer_before_minutes,buffer_after_minutes,capacity,location_modes,video_platforms,active,created_at,updated_at)
      VALUES ('cyncro-default-consultation','Consultation','consultation','Standard appointment',30,0,0,1,'["VIDEO","PHONE","IN_PERSON"]','["GOOGLE_MEET","ZOOM","FACETIME"]',1,?,?)`,
      )
      .bind(now, now),
    ...[1, 2, 3, 4, 5].map((weekday) =>
      db
        .prepare(
          `INSERT INTO calendar_availability
      (id,event_type_id,weekday,start_time,end_time,timezone,active)
      SELECT ?, 'cyncro-default-consultation', ?, '09:00', '17:00', 'America/New_York', 1
      WHERE NOT EXISTS (SELECT 1 FROM calendar_availability WHERE event_type_id='cyncro-default-consultation' AND weekday=?)`,
        )
        .bind(`cyncro-default-availability-${weekday}`, weekday, weekday),
    ),
    db
      .prepare(
        `INSERT OR IGNORE INTO crm_sales_playbooks (id,name,channel,category,stage,subject,content,objection,tags,created_by,created_at,updated_at)
      VALUES ('cyncro-call-discovery','Executive Discovery Call','CALL','Discovery','QUALIFIED',NULL,
      'OPEN\nHi {{first_name}}, this is {{rep_name}} with {{company_name}}. I noticed {{personalized_reason}}. Did I catch you with 30 seconds?\n\nDISCOVER\nHow are you currently handling {{problem_area}}?\nWhat happens when a lead is not answered immediately?\nWhat is that costing the team in missed appointments or revenue?\n\nPOSITION\nBased on what you shared, Cyncro can connect the lead, follow-up, calendar, team, and revenue record instead of adding another disconnected tool.\n\nCLOSE\nThe next step is a {{meeting_length}}-minute strategy session. Is {{option_one}} or {{option_two}} better?',
      'Diagnose before answering; never argue.','["discovery","high-ticket"]','system',?,?)`,
      )
      .bind(now, now),
    db
      .prepare(
        `INSERT OR IGNORE INTO crm_sales_playbooks (id,name,channel,category,stage,subject,content,objection,tags,created_by,created_at,updated_at)
      VALUES ('cyncro-sms-fast-followup','New Lead — 60 Second Follow-Up','SMS','Speed to Lead','NEW',NULL,
      'Hi {{first_name}}, this is {{rep_name}} with {{company_name}}. I just received your request about {{interest}}. I can help you map the best next step—would you prefer a quick call now or this afternoon? Reply STOP to opt out.',
      'If unavailable, offer {{booking_link}}.','["speed-to-lead","consent"]','system',?,?)`,
      )
      .bind(now, now),
    db
      .prepare(
        `INSERT OR IGNORE INTO crm_sales_playbooks (id,name,channel,category,stage,subject,content,objection,tags,created_by,created_at,updated_at)
      VALUES ('cyncro-email-proposal','Proposal Follow-Up','EMAIL','Closing','PROPOSAL','Your Cyncro plan + next step',
      'Hi {{first_name}},\n\nI wanted to make the decision simple. Your team needs {{desired_outcome}}, and the biggest gap we identified is {{problem_area}}.\n\nThe recommended plan is {{recommended_solution}} at {{investment}}. It connects the workflow from lead capture through follow-up, booking, operations, and revenue tracking.\n\nReview the proposal: {{proposal_link}}\nBook the decision call: {{booking_link}}\n\nBest,\n{{rep_name}}',
      'If there is no response, move to the value-recap sequence.','["proposal","closing"]','system',?,?)`,
      )
      .bind(now, now),
  ]);
  initialized = true;
}

export function requestUser(request: Request) {
  const email = request.headers
    .get("oai-authenticated-user-email")
    ?.trim()
    .toLowerCase();
  return email || "platform-owner";
}

/**
 * Resolves the authenticated email for a request.
 * Checks the Cyncro session cookie first (real auth), then falls back to
 * the platform-injected header (legacy / platform-level auth).
 * Returns null if neither is present and users exist in the database.
 */
export async function resolveRequestEmail(request: Request): Promise<string | null> {
  // 1. Check session cookie
  const cookieHeader = request.headers.get("cookie") || "";
  let sessionToken = "";
  for (const part of cookieHeader.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name.trim() === "cyncro_session" && rest.length) {
      sessionToken = decodeURIComponent(rest.join("=").trim());
      break;
    }
  }
  if (sessionToken) {
    try {
      const session = await coreDb()
        .prepare(
          "SELECT s.email, s.expires_at, u.active FROM auth_sessions s JOIN auth_users u ON u.id = s.user_id WHERE s.token=?",
        )
        .bind(sessionToken)
        .first<{ email: string; expires_at: string; active: number }>();
      if (session && session.active && new Date(session.expires_at) >= new Date()) {
        return session.email;
      }
    } catch {
      // DB not yet ready — fall through
    }
  }
  // 2. Check platform-injected header
  const headerEmail = request.headers.get("oai-authenticated-user-email")?.trim().toLowerCase();
  if (headerEmail) return headerEmail;
  // 3. If no users exist yet (first run before setup), allow as platform-owner
  try {
    const count = await coreDb()
      .prepare("SELECT COUNT(*) AS total FROM auth_users")
      .first<{ total: number }>();
    if (Number(count?.total || 0) === 0) return "platform-owner";
  } catch {
    return "platform-owner";
  }
  return null; // unauthenticated
}

/**
 * Team membership bridge.
 *
 * The Team access screen stores per-module checkboxes in the legacy
 * workspace_members table (one row per email), while every CRM / Calendar /
 * Prospecting route resolves the caller's company through tenant_members.
 * These helpers keep the two in step so an invited teammate lands in the
 * inviter's company (never in a fresh empty workspace of their own) and the
 * checkboxes an owner sets actually govern what that teammate can do.
 */
export type WorkspacePerms = {
  role?: string | null; manage_users?: number | boolean | null; can_delete?: number | boolean | null;
  can_create?: number | boolean | null; can_edit?: number | boolean | null; active?: number | boolean | null;
};

/** Map the legacy workspace role + checkboxes onto a tenant role. */
export function tenantRoleFromWorkspace(perms: WorkspacePerms): "OWNER" | "ADMIN" | "MANAGER" | "USER" | "VIEWER" {
  const role = String(perms.role || "").toUpperCase();
  if (role === "OWNER") return "OWNER";
  if (role === "ADMIN" || perms.manage_users) return "ADMIN";
  if (perms.can_delete || role === "SALES_DIRECTOR" || role === "VP_SALES") return "MANAGER";
  if (perms.can_create || perms.can_edit) return "USER";
  return "VIEWER";
}

/** Upsert a tenant_members row so `email` belongs to `tenantId` with the given role. */
export async function syncTenantMembership(
  tenantId: string,
  email: string,
  displayName: string,
  role: string,
  active = true,
): Promise<void> {
  const db = coreDb();
  const now = new Date().toISOString();
  const lower = email.toLowerCase();
  let user = await db.prepare("SELECT id FROM auth_users WHERE lower(email)=?").bind(lower).first<{ id: string }>();
  if (!user) {
    const id = crypto.randomUUID();
    const unusable = crypto.randomUUID(); // no usable password until they accept an invite
    await db.prepare(
      `INSERT INTO auth_users (id, email, password_hash, display_name, role, active, default_tenant_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'MEMBER', 0, ?, ?, ?)`,
    ).bind(id, lower, unusable, displayName || lower, tenantId, now, now).run();
    user = { id };
  } else {
    await db.prepare("UPDATE auth_users SET default_tenant_id=COALESCE(default_tenant_id, ?) WHERE id=?").bind(tenantId, user.id).run();
  }
  // Never demote a company OWNER through the team screen.
  const existing = await db.prepare("SELECT role FROM tenant_members WHERE tenant_id=? AND lower(email)=?").bind(tenantId, lower).first<{ role: string }>();
  const finalRole = existing?.role === "OWNER" ? "OWNER" : role;
  await db.prepare(
    `INSERT INTO tenant_members (id, tenant_id, user_id, email, display_name, role, active, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(tenant_id, email) DO UPDATE SET display_name=excluded.display_name, role=excluded.role, active=excluded.active, updated_at=excluded.updated_at`,
  ).bind(crypto.randomUUID(), tenantId, user.id, lower, displayName || lower, finalRole, active ? 1 : 0, now, now).run();
}

/** True when the signed-in caller is OWNER or ADMIN of their company. */
export async function isTenantAdmin(request: Request): Promise<TenantContext | null> {
  const tenant = await getTenantContext(request);
  if (!tenant) return null;
  return tenant.role === "OWNER" || tenant.role === "ADMIN" ? tenant : null;
}

export async function hasModuleAccess(
  request: Request,
  module: "crm" | "calendar" | "prospecting",
) {
  const email = (await resolveRequestEmail(request)) || requestUser(request);
  if (email === "platform-owner" || email === "vividpyvette@gmail.com") return true;
  const member = await coreDb()
    .prepare(
      `SELECT role, active, ${module}_access AS allowed FROM workspace_members WHERE lower(email)=lower(?)`,
    )
    .bind(email)
    .first<{ role: string; active: number; allowed: number }>();
  if (!member) {
    const count = await coreDb()
      .prepare("SELECT COUNT(*) AS total FROM workspace_members")
      .first<{ total: number }>();
    if (!Number(count?.total || 0)) return true;
    // No team row: fall back to the company role (owners/admins of their own company always get in).
    const tenant = await getTenantContext(request);
    return Boolean(tenant && (tenant.role === "OWNER" || tenant.role === "ADMIN"));
  }
  return Boolean(member?.active && (member.role === "OWNER" || member.allowed));
}

export async function isWorkspaceOwner(request: Request) {
  const email = requestUser(request);
  if (email === "platform-owner") return true;
  const member = await coreDb()
    .prepare(
      "SELECT role,active,display_name FROM workspace_members WHERE email=?",
    )
    .bind(email)
    .first<{ role: string; active: number; display_name: string }>();
  const protectedOwners = new Set(["yvette lomeli", "christopher sydoriak"]);
  const protectedOwnerEmails = new Set(["vividpyvette@gmail.com"]);
  return Boolean(
    protectedOwnerEmails.has(email) ||
      (member?.active &&
        (member.role === "OWNER" ||
          protectedOwners.has(
            String(member.display_name || "")
              .trim()
              .toLowerCase(),
          ))),
  );
}

export async function hasCrmAction(request: Request, action: "create"|"edit"|"delete"|"export") {
  const email=(await resolveRequestEmail(request))||requestUser(request); if(email==="platform-owner"||email==="vividpyvette@gmail.com") return true;
  const member=await coreDb().prepare(`SELECT role,active,crm_access,can_${action} allowed FROM workspace_members WHERE lower(email)=lower(?)`).bind(email).first<{role:string;active:number;crm_access:number;allowed:number}>();
  if(!member){
    const count=await coreDb().prepare("SELECT COUNT(*) total FROM workspace_members").first<{total:number}>();if(!Number(count?.total||0))return true;
    const tenant=await getTenantContext(request);
    return Boolean(tenant&&(tenant.role==="OWNER"||tenant.role==="ADMIN"));
  }
  return Boolean(member?.active&&member.crm_access&&(member.role==="OWNER"||member.allowed));
}

/**
 * Multi-tenant helper: Extract tenant_id from Authorization header (JWT token)
 * or from query params ?tenantId=X for legacy support
 */
export function requestTenantId(request: Request): string | null {
  // Try query param first (for API calls)
  const url = new URL(request.url);
  const param = url.searchParams.get("tenantId");
  if (param) return cleanText(param, 80) || null;

  // Try header (future: extract from JWT if present)
  return null; // Will be set by auth middleware
}

/**
 * Get full tenant context for a request.
 * Used by API routes that need tenant isolation.
 */
/**
 * Get or create a default tenant for backward compatibility.
 * Single-tenant users get migrated to a "default" tenant automatically.
 */
export async function ensureUserDefaultTenant(email: string): Promise<string> {
  if (email === "platform-owner") {
    throw new Error("ensureUserDefaultTenant called with the platform-owner sentinel identity, not a real user email.");
  }
  const db = coreDb();
  const now = new Date().toISOString();

  // Prefer the company the user was invited into / chose as default.
  const preferred = await db.prepare(
    `SELECT tm.tenant_id FROM auth_users au JOIN tenant_members tm ON tm.tenant_id = au.default_tenant_id AND lower(tm.email) = lower(au.email) AND tm.active = 1
     WHERE lower(au.email) = lower(?) LIMIT 1`
  ).bind(email).first<{ tenant_id: string }>();
  if (preferred) return preferred.tenant_id;

  // Otherwise any company they belong to (earliest membership first).
  const existing = await db.prepare(
    "SELECT tenant_id FROM tenant_members WHERE lower(email) = lower(?) AND active = 1 ORDER BY created_at ASC LIMIT 1"
  ).bind(email).first<{ tenant_id: string }>();

  if (existing) return existing.tenant_id;

  // Get the user to find their display name
  const user = await db.prepare(
    "SELECT id, display_name FROM auth_users WHERE lower(email) = ?"
  ).bind(email).first<{ id: string; display_name: string }>();

  if (!user) {
    // User doesn't exist, create them first
    const userId = crypto.randomUUID();
    await db.prepare(
      `INSERT INTO auth_users (id, email, password_hash, display_name, role, active, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'MEMBER', 1, ?, ?)`
    ).bind(userId, email, "", email.split("@")[0], now, now).run();
  }

  // Create default tenant
  const tenantId = crypto.randomUUID();
  const tenantName = `${email.split("@")[0]}'s Workspace`;
  const tenantSlug = `default-${email.split("@")[0].toLowerCase().replace(/[^a-z0-9]/g, "")}`;

  await db.prepare(
    `INSERT INTO tenants (id, name, slug, plan, seats, active, created_at, updated_at)
     VALUES (?, ?, ?, 'starter', 3, 1, ?, ?)`
  ).bind(tenantId, tenantName, tenantSlug, now, now).run();

  // Add user as OWNER
  await db.prepare(
    `INSERT INTO tenant_members (id, tenant_id, user_id, email, display_name, role, active, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'OWNER', 1, ?, ?)`
  ).bind(crypto.randomUUID(), tenantId, user?.id || crypto.randomUUID(), email, user?.display_name || email, now, now).run();

  return tenantId;
}

export async function getTenantContext(request: Request): Promise<TenantContext | null> {
  const email = await resolveRequestEmail(request);
  // "platform-owner" is a bootstrap-only sentinel for pre-setup access; it has no
  // real account to own a tenant, so never persist a tenant/user for it.
  if (!email || email === "platform-owner") return null;

  let tenantId = requestTenantId(request);

  // If no tenantId provided, use user's default tenant
  if (!tenantId) {
    tenantId = await ensureUserDefaultTenant(email);
  }

  const db = coreDb();
  const member = await db.prepare(
    `SELECT tm.id, tm.tenant_id, tm.user_id, tm.email, tm.display_name, tm.role
     FROM tenant_members tm
     WHERE tm.tenant_id = ? AND tm.email = ? AND tm.active = 1`
  ).bind(tenantId, email).first<{
    id: string; tenant_id: string; user_id: string; email: string;
    display_name: string; role: string
  }>();

  if (!member) return null;

  return {
    tenantId: member.tenant_id,
    userId: member.user_id,
    email: member.email,
    role: member.role as any
  };
}

export function cleanText(value: unknown, max = 500) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

export function normalizeEmail(value: unknown) {
  const email = cleanText(value, 254).toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
}

/** Strip formatting characters and return digits-only E.164-ish phone for deduplication.
 *  Returns null when the input has fewer than 7 digits (too short to be a real number). */
export function normalizePhone(value: unknown): string | null {
  const raw = cleanText(value, 40);
  if (!raw) return null;
  const digits = raw.replace(/\D/g, "");
  // Drop leading country code 1 for North American numbers to allow "+1 (800) 555-1234" == "800-555-1234"
  const canonical = digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
  return canonical.length >= 7 ? canonical : null;
}
