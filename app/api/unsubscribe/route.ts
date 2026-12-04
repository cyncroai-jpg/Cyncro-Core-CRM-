/** One-click email unsubscribe link used in campaign footers. GET ?t=<contact token> → marks email_opt_out and shows a plain confirmation. */
import { coreDb, ensureCoreSchema } from "@/lib/core/db";

const page = (title: string, body: string, status = 200) => new Response(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>body{margin:0;background:#f4f4f5;font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;color:#111;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:24px}main{background:#fff;border:1px solid #e5e5e7;border-radius:14px;padding:28px;max-width:420px}h1{font-size:20px;margin:0 0 8px}p{margin:0;color:#444;line-height:1.5}</style></head><body><main><h1>${title}</h1><p>${body}</p></main></body></html>`, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });

export async function GET(request: Request) {
  try {
    await ensureCoreSchema();
    const t = String(new URL(request.url).searchParams.get("t") || "").replace(/[^a-f0-9]/gi, "").slice(0, 64);
    if (!t || t === "test") return page("Unsubscribe", "This was a test link, nothing changed.", 200);
    const r = await coreDb().prepare("UPDATE crm_contacts SET email_opt_out=1, updated_at=? WHERE unsub_token=?").bind(new Date().toISOString(), t).run();
    if (!(r.meta?.changes ?? 0)) return page("Link not recognised", "This unsubscribe link isn't valid. Reply to the email instead and we'll remove you by hand.", 404);
    return page("You're unsubscribed", "You won't get marketing emails from us anymore. Booking confirmations and receipts for things you asked for still arrive.");
  } catch (error) { console.error("unsubscribe_failed", error); return page("Something went wrong", "Please reply to the email and we'll remove you by hand.", 500); }
}
