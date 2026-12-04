/**
 * Custom fields on contacts, per company. Definitions live in crm_field_defs; values in crm_contacts.custom_json.
 *   GET            → {fields:[...]}
 *   POST {label, type, options?}   create (key derived from the label)   |  POST {id, label?, options?, position?} edit
 *   DELETE ?id=
 * Values: PATCH /api/crm/contacts with updates.custom = {key: value}. Merge fields: {{custom.<key>}}.
 */
import { cleanText, coreDb, ensureCoreSchema } from "@/lib/core/db";
import { requireTenant, requireTenantAction } from "@/lib/core/tenantAuth";

export const FIELD_TYPES = ["text", "number", "date", "select", "checkbox", "url"] as const;
export type FieldDef = { id: string; tenant_id: string; key: string; label: string; type: string; options_json: string | null; position: number; created_at: string };

export async function GET(request: Request) {
  try {
    await ensureCoreSchema();
    const t = await requireTenant(request); if (t instanceof Response) return t;
    const { results } = await coreDb().prepare("SELECT * FROM crm_field_defs WHERE tenant_id=? ORDER BY position, created_at").bind(t.tenantId).all<FieldDef>();
    return Response.json({ fields: results.map((f) => ({ ...f, options: f.options_json ? JSON.parse(f.options_json) : [] })), types: FIELD_TYPES });
  } catch (error) { console.error("fields.get_failed", error); return Response.json({ error: "Unable to load fields." }, { status: 500 }); }
}

export async function POST(request: Request) {
  try {
    await ensureCoreSchema();
    const t = await requireTenantAction(request, "edit"); if (t instanceof Response) return t;
    if (t.role !== "OWNER" && t.role !== "ADMIN" && t.role !== "MANAGER") return Response.json({ error: "Managers and up can change fields." }, { status: 403 });
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const db = coreDb(); const now = new Date().toISOString(); const id = cleanText(body.id, 80);
    const options = Array.isArray(body.options) ? body.options.map((o) => cleanText(o, 80)).filter(Boolean).slice(0, 50) : null;
    if (id) {
      const cur = await db.prepare("SELECT id FROM crm_field_defs WHERE id=? AND tenant_id=?").bind(id, t.tenantId).first(); if (!cur) return Response.json({ error: "Field not found." }, { status: 404 });
      const sets: string[] = []; const vals: unknown[] = [];
      if (body.label !== undefined) { const label = cleanText(body.label, 60); if (!label) return Response.json({ error: "Label is required." }, { status: 400 }); sets.push("label=?"); vals.push(label); }
      if (options) { sets.push("options_json=?"); vals.push(JSON.stringify(options)); }
      if (body.position !== undefined) { sets.push("position=?"); vals.push(Math.max(0, Number(body.position) || 0)); }
      if (!sets.length) return Response.json({ updated: false });
      vals.push(id); await db.prepare(`UPDATE crm_field_defs SET ${sets.join(",")} WHERE id=?`).bind(...vals).run();
      return Response.json({ updated: true });
    }
    const label = cleanText(body.label, 60); if (!label) return Response.json({ error: "Label is required." }, { status: 400 });
    const type = (FIELD_TYPES as readonly string[]).includes(String(body.type)) ? String(body.type) : "text";
    let key = label.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40) || "field";
    if (await db.prepare("SELECT id FROM crm_field_defs WHERE tenant_id=? AND key=?").bind(t.tenantId, key).first()) key = `${key}_${Date.now().toString(36).slice(-4)}`;
    const count = Number((await db.prepare("SELECT COUNT(*) n FROM crm_field_defs WHERE tenant_id=?").bind(t.tenantId).first<{ n: number }>())?.n || 0);
    if (count >= 60) return Response.json({ error: "That's the limit of 60 custom fields." }, { status: 400 });
    const fid = crypto.randomUUID();
    await db.prepare("INSERT INTO crm_field_defs (id, tenant_id, key, label, type, options_json, position, created_at) VALUES (?,?,?,?,?,?,?,?)").bind(fid, t.tenantId, key, label, type, type === "select" ? JSON.stringify(options || []) : null, count, now).run();
    return Response.json({ field: { id: fid, key, label, type, options: options || [], position: count } }, { status: 201 });
  } catch (error) { console.error("fields.post_failed", error); return Response.json({ error: "Unable to save the field." }, { status: 500 }); }
}

export async function DELETE(request: Request) {
  try {
    await ensureCoreSchema();
    const t = await requireTenantAction(request, "delete"); if (t instanceof Response) return t;
    if (t.role !== "OWNER" && t.role !== "ADMIN") return Response.json({ error: "Owners and admins only." }, { status: 403 });
    const id = cleanText(new URL(request.url).searchParams.get("id"), 80);
    const r = await coreDb().prepare("DELETE FROM crm_field_defs WHERE id=? AND tenant_id=?").bind(id, t.tenantId).run();
    return Response.json({ deleted: (r.meta?.changes ?? 0) > 0 });
  } catch (error) { console.error("fields.delete_failed", error); return Response.json({ error: "Unable to delete the field." }, { status: 500 }); }
}
