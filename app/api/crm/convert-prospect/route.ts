import { cleanText, coreDb, ensureCoreSchema } from "@/lib/core/db";
import { requireTenantAction } from "@/lib/core/tenantAuth";
import { ensureProspectingSchema } from "@/lib/prospecting/db";

type ProspectRow = Record<string, unknown> & { id: string; business_name: string };

function jsonList(value: unknown) {
  try { const parsed = JSON.parse(String(value || "[]")); return Array.isArray(parsed) ? parsed.map(String) : []; }
  catch { return []; }
}

type LeadIntel = { stage?: string; grade?: string; stageFit?: number; platform?: string | null; websiteKind?: string; emailInsights?: Array<{ email: string; guessed: boolean; mx: boolean | null }>; pitch?: { callOpener?: string; emailSubject?: string; emailBody?: string; sms?: string } };

/** Lead Finder intelligence stored on the prospect (signals_json.intel), if it was analyzed. */
function leadIntel(prospect: ProspectRow): LeadIntel | null {
  try { const parsed = JSON.parse(String(prospect.signals_json || "null")) as { intel?: LeadIntel } | null; return parsed?.intel || null; } catch { return null; }
}

/** Tags the CRM contact gets from the Lead Finder: stage, grade, website status and call priority. */
export function leadTags(prospect: ProspectRow): string[] {
  const intel = leadIntel(prospect);
  const slug = (value: unknown) => String(value || "").toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
  return [
    "prospecting",
    intel?.stage && slug(intel.stage),
    intel?.grade && `grade-${slug(intel.grade)}`,
    intel?.websiteKind === "none" && "no-website",
    intel?.websiteKind === "social" && "social-page-only",
    intel?.websiteKind === "directory" && "directory-page-only",
    intel?.platform && `site-${slug(intel.platform)}`,
    prospect.rank_label && `priority-${slug(prospect.rank_label)}`,
  ].filter((tag): tag is string => Boolean(tag));
}

async function applyLeadIntel(contactId: string, prospect: ProspectRow, now: string) {
  const db = coreDb();
  const row = await db.prepare("SELECT tags, custom_json FROM crm_contacts WHERE id=?").bind(contactId).first<{ tags: string | null; custom_json: string | null }>();
  const tags = new Set(jsonList(row?.tags));
  leadTags(prospect).forEach((tag) => tags.add(tag));
  let custom: Record<string, unknown> = {};
  try { custom = JSON.parse(String(row?.custom_json || "{}")) as Record<string, unknown>; } catch { custom = {}; }
  const intel = leadIntel(prospect);
  if (intel) {
    custom = {
      ...custom,
      lead_stage: intel.stage || "", lead_grade: intel.grade || "", lead_fit: intel.stageFit ?? "",
      website_type: intel.websiteKind || "", website_platform: intel.platform || "",
      pitch_call: intel.pitch?.callOpener || "", pitch_email_subject: intel.pitch?.emailSubject || "", pitch_email: intel.pitch?.emailBody || "", pitch_sms: intel.pitch?.sms || "",
      best_email: intel.emailInsights?.find((item) => !item.guessed && item.mx !== false)?.email || "",
    };
  }
  await db.prepare("UPDATE crm_contacts SET tags=?, custom_json=?, updated_at=? WHERE id=?").bind(JSON.stringify([...tags]), JSON.stringify(custom), now, contactId).run();
}

async function defaultPipeline(tenantId: string, now: string) {
  const db = coreDb();
  let pipeline = await db.prepare("SELECT id FROM crm_pipelines WHERE tenant_id=? AND active=1 ORDER BY is_default DESC, created_at LIMIT 1").bind(tenantId).first<{ id: string }>();
  if (pipeline) return pipeline.id;
  const id = crypto.randomUUID();
  await db.prepare("INSERT INTO crm_pipelines (id,name,description,is_default,active,tenant_id,created_at,updated_at) VALUES (?,'Sales Pipeline','Primary revenue pipeline',1,1,?,?,?)").bind(id, tenantId, now, now).run();
  const stages = [["NEW LEAD", "#6B7280", 10], ["QUALIFIED", "#8B5CF6", 25], ["DISCOVERY", "#3B82F6", 40], ["PROPOSAL", "#F59E0B", 65], ["CLOSED WON", "#10B981", 100], ["CLOSED LOST", "#374151", 0]] as const;
  await db.batch(stages.map((stage, position) => db.prepare(`INSERT INTO crm_pipeline_stages
    (id,pipeline_id,name,color,position,probability,is_won,is_lost,tenant_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .bind(crypto.randomUUID(), id, stage[0], stage[1], position, stage[2], stage[0] === "CLOSED WON" ? 1 : 0, stage[0] === "CLOSED LOST" ? 1 : 0, tenantId, now, now)));
  return id;
}

async function convertOne(prospectId: string, tenantId: string, assigneeFallback: string, pipelineId: string) {
  const db = coreDb();
  const prospect = await db.prepare("SELECT * FROM prospects WHERE id = ? AND tenant_id = ?").bind(prospectId, tenantId).first<ProspectRow>();
  if (!prospect) return { prospectId, error: "Prospect not found." };
  const now = new Date().toISOString();
  const assignedRep = String(prospect.assigned_rep || assigneeFallback);
  let account = await db.prepare("SELECT id FROM crm_accounts WHERE source_prospect_id = ? AND tenant_id = ? LIMIT 1").bind(prospectId, tenantId).first<{ id: string }>();
  const duplicate = Boolean(account);
  const accountId = account?.id || crypto.randomUUID();
  if (!account) {
    await db.prepare(`INSERT INTO crm_accounts
      (id,name,domain,phone,address,category,owner_email,account_manager,source,source_prospect_id,tenant_id,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?, 'PROSPECTING',?,?,?,?)`)
      .bind(accountId, prospect.business_name, prospect.domain, prospect.phone, prospect.address, prospect.category, assignedRep, assignedRep, prospectId, tenantId, now, now).run();
    account = { id: accountId };
  } else {
    await db.prepare(`UPDATE crm_accounts SET name=?,domain=COALESCE(?,domain),phone=COALESCE(?,phone),address=?,category=?,account_manager=COALESCE(account_manager,?),updated_at=? WHERE id=?`)
      .bind(prospect.business_name, prospect.domain, prospect.phone, prospect.address, prospect.category, assignedRep, now, accountId).run();
  }

  const emails = jsonList(prospect.emails_json);
  const leadership = jsonList(prospect.leadership_json);
  const primaryName = leadership[0]?.split(" — ")[0] || `${prospect.business_name} Primary Contact`;
  const primaryTitle = leadership[0]?.split(" — ").slice(1).join(" — ") || "Business Lead";
  let contact = await db.prepare("SELECT id FROM crm_contacts WHERE account_id=? ORDER BY created_at LIMIT 1").bind(accountId).first<{ id: string }>();
  const contactId = contact?.id || crypto.randomUUID();
  if (!contact) {
    await db.prepare(`INSERT INTO crm_contacts
      (id,account_id,full_name,email,phone,title,lifecycle,assigned_rep,source,notes,tenant_id,created_at,updated_at)
      VALUES (?,?,?,?,?,?,'LEAD',?,'PROSPECTING',?,?,?,?)`)
      .bind(contactId, accountId, primaryName, emails[0] || null, prospect.phone || null, primaryTitle, assignedRep, prospect.why_call || prospect.next_action || null, tenantId, now, now).run();
    contact = { id: contactId };
  } else {
    await db.prepare(`UPDATE crm_contacts SET email=COALESCE(?,email),phone=COALESCE(?,phone),assigned_rep=COALESCE(assigned_rep,?),notes=COALESCE(?,notes),updated_at=? WHERE id=?`)
      .bind(emails[0] || null, prospect.phone || null, assignedRep, prospect.why_call || prospect.next_action || null, now, contactId).run();
  }

  await applyLeadIntel(contactId, prospect, now);

  let opportunity = await db.prepare("SELECT id FROM crm_opportunities WHERE account_id=? AND source='PROSPECTING' LIMIT 1").bind(accountId).first<{ id: string }>();
  const opportunityId = opportunity?.id || crypto.randomUUID();
  if (!opportunity) {
    await db.prepare(`INSERT INTO crm_opportunities
      (id,account_id,primary_contact_id,pipeline_id,name,stage,value_cents,probability,assigned_rep,commission_rate_bps,commission_status,payment_status,collected_cents,residual_rate_bps,residual_months,source,notes,tenant_id,created_at,updated_at)
      VALUES (?,?,?,?,?,'NEW LEAD',0,?,?,2000,'PENDING','UNPAID',0,0,0,'PROSPECTING',?,?,?,?)`)
      .bind(opportunityId, accountId, contactId, pipelineId, `${prospect.business_name} · Cyncro opportunity`, Math.max(10, Math.min(100, Number(prospect.opportunity_score || 10))), assignedRep, prospect.next_action || null, tenantId, now, now).run();
    opportunity = { id: opportunityId };
  } else {
    await db.prepare(`UPDATE crm_opportunities SET probability=?,assigned_rep=COALESCE(assigned_rep,?),notes=COALESCE(?,notes),updated_at=? WHERE id=?`)
      .bind(Math.max(10, Math.min(100, Number(prospect.opportunity_score || 10))), assignedRep, prospect.next_action || null, now, opportunityId).run();
  }
  await db.prepare("UPDATE prospects SET status='ASSIGNED', assigned_rep=COALESCE(assigned_rep,?), updated_at=? WHERE id=?").bind(assignedRep, now, prospectId).run();
  return { prospectId, accountId, contactId, opportunityId, duplicate };
}

export async function POST(request: Request) {
  try {
    await Promise.all([ensureCoreSchema(), ensureProspectingSchema()]);
    const tenant = await requireTenantAction(request, "create");
    if (tenant instanceof Response) return tenant;
    const body = (await request.json()) as Record<string, unknown>;
    const single = cleanText(body.prospectId, 80);
    const requested = Array.isArray(body.prospectIds) ? body.prospectIds.map((item) => cleanText(item, 80)).filter(Boolean).slice(0, 250) : [];
    const prospectIds = [...new Set(single ? [single] : requested)];
    if (!prospectIds.length) return Response.json({ error: "At least one prospect is required." }, { status: 400 });
    const pipelineId = await defaultPipeline(tenant.tenantId, new Date().toISOString());
    const results = [];
    for (const prospectId of prospectIds) results.push(await convertOne(prospectId, tenant.tenantId, tenant.email, pipelineId));
    const successful = results.filter((item) => !item.error);
    if (single) {
      const item = successful[0];
      if (!item) return Response.json({ error: results[0]?.error || "Unable to convert this prospect." }, { status: 404 });
      return Response.json(item, { status: item.duplicate ? 200 : 201 });
    }
    return Response.json({ imported: successful.length, failed: results.length - successful.length, results }, { status: successful.length ? 201 : 422 });
  } catch (error) {
    console.error("crm.convert_prospect.failed", error);
    return Response.json({ error: "Unable to import prospect data into CRM." }, { status: 500 });
  }
}
