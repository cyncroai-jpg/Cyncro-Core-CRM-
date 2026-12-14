import { ensureCoreSchema, hasModuleAccess } from "@/lib/core/db";
import { ensureProspectingSchema, getProspectingDb, hydrateProspect, type ProspectRecord } from "@/lib/prospecting/db";

// Push saved prospects into GoHighLevel as contacts (upsert, tagged by stage + grade).
// Needs env: GHL_API_KEY (Private Integration token) and GHL_LOCATION_ID.

export async function GET(request: Request) {
  await ensureCoreSchema();
  if (!(await hasModuleAccess(request, "prospecting"))) return Response.json({ error: "Prospecting access is required." }, { status: 403 });
  return Response.json({ configured: Boolean(process.env.GHL_API_KEY && process.env.GHL_LOCATION_ID) });
}

export async function POST(request: Request) {
  try {
    await ensureCoreSchema();
    if (!(await hasModuleAccess(request, "prospecting"))) return Response.json({ error: "Prospecting access is required." }, { status: 403 });
    const token = process.env.GHL_API_KEY;
    const locationId = process.env.GHL_LOCATION_ID;
    if (!token || !locationId)
      return Response.json({ error: "HighLevel isn't connected yet. Add GHL_API_KEY and GHL_LOCATION_ID to the app settings." }, { status: 400 });
    await ensureProspectingSchema();
    const body = (await request.json()) as { prospectIds?: unknown };
    const ids = Array.isArray(body.prospectIds) ? body.prospectIds.filter((id): id is string => typeof id === "string").slice(0, 200) : [];
    if (!ids.length) return Response.json({ error: "Pick at least one prospect." }, { status: 400 });
    const db = getProspectingDb();
    let pushed = 0;
    const failed: string[] = [];
    for (const id of ids) {
      const row = await db.prepare("SELECT * FROM prospects WHERE id = ?").bind(id).first<ProspectRecord>();
      if (!row) continue;
      const prospect = hydrateProspect(row);
      const intel = (prospect.signals as { intel?: { stage?: string; grade?: string; platform?: string | null; websiteKind?: string; pitch?: { sms?: string } } } | null)?.intel;
      const tags = [
        "cyncro-prospect",
        intel?.stage && `stage-${intel.stage.toLowerCase().replace(/\s+/g, "-")}`,
        intel?.grade && `grade-${intel.grade.toLowerCase()}`,
        intel?.websiteKind === "none" && "no-website",
        intel?.websiteKind === "social" && "social-only-website",
        prospect.rankLabel && `priority-${prospect.rankLabel.toLowerCase().replace(/\s+/g, "-")}`,
      ].filter(Boolean) as string[];
      const response = await fetch("https://services.leadconnectorhq.com/contacts/upsert", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, Version: "2021-07-28", "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          locationId,
          name: prospect.businessName,
          companyName: prospect.businessName,
          phone: prospect.phone || undefined,
          email: prospect.emails?.[0] || undefined,
          website: prospect.website || undefined,
          address1: prospect.address,
          source: "Cyncro Prospecting",
          tags,
        }),
      });
      if (response.ok) pushed += 1;
      else {
        failed.push(prospect.businessName);
        console.error("prospecting.highlevel.failed", response.status, await response.text().catch(() => ""));
      }
    }
    return Response.json({ pushed, failed });
  } catch (error) {
    console.error("prospecting.highlevel.error", error);
    return Response.json({ error: "HighLevel push failed." }, { status: 500 });
  }
}
