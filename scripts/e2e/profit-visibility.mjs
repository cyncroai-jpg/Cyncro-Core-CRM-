// Profit visibility: owners/admins see revenue, cost and profit; everyone else sees only their own commission and counts.
import { chromium } from "playwright-core";
import { unlockDispatch } from "./_unlock.mjs";
const BASE="http://127.0.0.1:5177"; const stamp=Date.now(); const OUT=process.env.OUT||".";
let pass=0, fail=0; const check=(n,ok,x="")=>{(ok?pass++:fail++);console.log(`${ok?"PASS":"FAIL"} ${n}${x?" — "+x:""}`)};
async function api(p,init={},cookie=""){const r=await fetch(BASE+p,{...init,headers:{"Content-Type":"application/json",...(cookie?{Cookie:cookie}:{})}});let b=null;try{b=await r.json()}catch{}return{r,b,cookie:(r.headers.get("set-cookie")||"").split(";")[0]}}
const su=await api("/api/tenants/signup",{method:"POST",body:JSON.stringify({tenantName:`Margin Co ${stamp}`,displayName:"Olive Owner",email:`olive+${stamp}@example.com`,password:"Password123!"})}); const A=su.cookie; const tenantId=su.b.tenantId;
await unlockDispatch(BASE, tenantId);
// invite a rep (USER role with compensation access) and sign them in
const repEmail=`rex+${stamp}@example.com`;
const add=await api("/api/access",{method:"POST",body:JSON.stringify({email:repEmail,displayName:"Rex Rep",role:"MEMBER",crmAccess:true,calendarAccess:true,canCreate:true,canEdit:true,compensationAccess:true})},A);
const inv=await api("/api/auth/invite",{method:"POST",body:JSON.stringify({email:repEmail,displayName:"Rex Rep"})},A);
check("rep added with commission access and invited", add.r.ok && inv.r.ok && inv.b.inviteUrl, JSON.stringify(inv.b).slice(0,120));
const token=new URL(inv.b.inviteUrl).searchParams.get("invite");
const acc=await api("/api/auth/invite",{method:"PATCH",body:JSON.stringify({token,password:"Password123!"})});
const li=await api("/api/auth/login",{method:"POST",body:JSON.stringify({email:repEmail,password:"Password123!"})}); const R=li.cookie;
check("rep signed in as a non-admin", acc.r.ok && li.r.ok && (await api("/api/access",{},R)).b.member.role!=="OWNER", JSON.stringify((await api("/api/access",{},R)).b.member).slice(0,120));
// owner logs commission entries for both
const ownerEmail=`olive+${stamp}@example.com`;
for (const [who,label,rev,cost] of [[repEmail,"Rex deal",5000,2000],[ownerEmail,"Olive deal",9000,1000]]) await api("/api/crm/commissions",{method:"POST",body:JSON.stringify({action:"entry",memberEmail:who,label,revenue:rev,cost})},A);
const own=(await api("/api/crm/commissions",{},A)).b;
check("owner sees everyone with revenue, cost and profit", own.canManage===true && own.canSeeProfit===true && own.people.length===2 && own.entries.every(e=>"revenue_cents" in e && "cost_cents" in e) && own.people.find(p=>p.email===repEmail).month.profit_cents===300000, JSON.stringify(own.people.map(p=>p.month)));
const rep=(await api("/api/crm/commissions",{},R)).b;
check("rep sees only themselves", rep.canManage===false && rep.canSeeProfit===false && rep.people.length===1 && rep.people[0].email===repEmail, JSON.stringify(rep.people?.map(p=>p.email)));
check("rep's entries carry commission but no revenue or cost", rep.entries.length===1 && rep.entries[0].payout_cents===60000 && !("revenue_cents" in rep.entries[0]) && !("cost_cents" in rep.entries[0]), JSON.stringify(rep.entries[0]));
check("rep's month totals carry no revenue/cost/profit", !("profit_cents" in rep.people[0].month) && !("revenue_cents" in rep.people[0].month) && rep.people[0].month.payout_cents===60000, JSON.stringify(rep.people[0].month));
check("rep's history has no profit column", rep.history.every(h=>!("profit_cents" in h) && !("revenue_cents" in h)));
check("rep can't log or pay", (await api("/api/crm/commissions",{method:"POST",body:JSON.stringify({action:"entry",memberEmail:repEmail,label:"x",revenue:1,cost:0})},R)).r.status===403 && (await api("/api/crm/commissions",{method:"PATCH",body:JSON.stringify({action:"payMonth",month:own.month,memberEmail:repEmail})},R)).r.status===403);
// dispatch profit
const oa=(await api("/api/dispatch/analytics",{},A)).b; const ra=(await api("/api/dispatch/analytics",{},R)).b;
check("dispatch analytics: owner gets profitability, rep gets null + flag", oa.profitability && oa.canSeeProfit===true && ra.profitability===null && ra.canSeeProfit===false, JSON.stringify({o:!!oa.profitability,r:ra.profitability}));
const cust=await api("/api/dispatch/customers",{method:"POST",body:JSON.stringify({name:`Pat ${stamp}`,email:`pat+${stamp}@example.com`,address:"1 Main St"})},A);
const job=await api("/api/dispatch/jobs",{method:"POST",body:JSON.stringify({customerId:cust.b.id,serviceType:"Tune-up",address:"1 Main St",scheduledAt:new Date(Date.now()+86400000).toISOString(),revenue:400})},A);
const jid=job.b.id||job.b.job?.id;
check("per-job profit hidden from the rep", (await api(`/api/dispatch/invoices?jobId=${jid}`,{},A)).b.profitability!==null && (await api(`/api/dispatch/invoices?jobId=${jid}`,{},R)).b.profitability===null);
// UI: rep's overview has no money tiles, commissions page has no profit column
const browser=await chromium.launch({executablePath:"/opt/pw-browsers/chromium",headless:true,args:["--no-sandbox"]}); const errors=[];
const ctx=await browser.newContext({viewport:{width:1440,height:960}}); await ctx.addCookies([{name:"cyncro_session",value:R.split("=")[1],domain:"127.0.0.1",path:"/"}]);
const page=await ctx.newPage(); page.on("pageerror",e=>errors.push(e.message)); page.on("dialog",d=>d.accept());
await page.goto(`${BASE}/#crm`,{waitUntil:"load"}); await page.waitForTimeout(2500); await page.locator(".wlActions .cyAiMini").click({timeout:1500}).catch(()=>{});
const kpis=await page.locator(".ccKpis").first().textContent().catch(()=>"");
check("rep overview shows counts, not dollars, and no weighted forecast", !/\$/.test(kpis) && !/WEIGHTED/.test(kpis), kpis.slice(0,160));
await page.locator(".crmNav button",{hasText:"Commissions"}).first().click({timeout:3000}).catch(()=>{}); await page.waitForTimeout(1200);
const cm=await page.locator(".cmDesk").textContent().catch(()=>"");
check("rep commissions page: MY COMMISSIONS, no PROFIT, no Revenue/Cost columns", /MY COMMISSIONS/.test(cm) && !/PROFIT/.test(cm) && !/Revenue/.test(cm) && /\$600/.test(cm), cm.slice(0,200));
await page.screenshot({path:`${OUT}/rep-commissions.png`});
const ctx2=await browser.newContext({viewport:{width:1440,height:960}}); await ctx2.addCookies([{name:"cyncro_session",value:A.split("=")[1],domain:"127.0.0.1",path:"/"}]);
const p2=await ctx2.newPage(); p2.on("pageerror",e=>errors.push(e.message)); await p2.goto(`${BASE}/#crm/commissions`,{waitUntil:"load"}); await p2.waitForTimeout(2500); await p2.locator(".wlActions .cyAiMini").click({timeout:1500}).catch(()=>{});
const cm2=await p2.locator(".cmDesk").textContent().catch(()=>"");
check("owner still sees profit and both people", /PROFIT/.test(cm2) && /Rex Rep/.test(cm2) && /Olive Owner/.test(cm2));
check("no page errors", errors.length===0, errors.join(" | ").slice(0,200));
await browser.close(); console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail?1:0);
