// Per-company app switches at launch: CRM + Dispatch for everyone, other products locked until the platform owner unlocks them.
import { chromium } from "playwright-core";
const BASE="http://127.0.0.1:5177"; const stamp=Date.now(); const OUT=process.env.OUT||".";
let pass=0, fail=0; const check=(n,ok,x="")=>{(ok?pass++:fail++);console.log(`${ok?"PASS":"FAIL"} ${n}${x?" — "+x:""}`)};
async function api(p,init={},cookie=""){const r=await fetch(BASE+p,{...init,headers:{"Content-Type":"application/json",...(cookie?{Cookie:cookie}:{})}});let b=null;try{b=await r.json()}catch{}return{r,b,cookie:(r.headers.get("set-cookie")||"").split(";")[0]}}
const su=await api("/api/tenants/signup",{method:"POST",body:JSON.stringify({tenantName:`HVAC Co ${stamp}`,displayName:"Hal",email:`hal+${stamp}@example.com`,password:"Password123!"})}); const A=su.cookie;
const s0=(await api("/api/tenants/settings",{},A)).b;
check("new company starts with CRM + Dispatch (messages + growth inside the CRM), nothing else", JSON.stringify([...s0.settings.apps].sort())===JSON.stringify(["dispatch","growth","messages"]) && JSON.stringify([...s0.settings.appsAvailable].sort())===JSON.stringify(["dispatch","growth","messages"]) && s0.platformOwner===false, JSON.stringify(s0.settings.apps));
const st=await api("/api/tenants/settings",{method:"PATCH",body:JSON.stringify({settings:{apps:["dispatch","dispute","automotive","bogus"],appsAvailable:["dispatch","dispute","automotive","apex"]}})},A);
check("company owner can't unlock Dispute/Automotive or widen availability", JSON.stringify(st.b.settings.apps)===JSON.stringify(["dispatch"]) && JSON.stringify([...st.b.settings.appsAvailable].sort())===JSON.stringify(["dispatch","growth","messages"]), JSON.stringify(st.b.settings));
check("owner can switch Dispatch off and on", JSON.stringify((await api("/api/tenants/settings",{method:"PATCH",body:JSON.stringify({settings:{apps:["growth"]}})},A)).b.settings.apps)===JSON.stringify(["growth"]) && (await api("/api/tenants/settings",{method:"PATCH",body:JSON.stringify({settings:{apps:["dispatch","growth","messages"]}})},A)).b.settings.apps.includes("dispatch"));
const browser=await chromium.launch({executablePath:"/opt/pw-browsers/chromium",headless:true,args:["--no-sandbox"]}); const errors=[];
const ctx=await browser.newContext({viewport:{width:1500,height:1000}}); await ctx.addCookies([{name:"cyncro_session",value:A.split("=")[1],domain:"127.0.0.1",path:"/"}]);
const page=await ctx.newPage(); page.on("pageerror",e=>errors.push(e.message)); page.on("dialog",d=>d.accept());
await page.goto(`${BASE}/#products`,{waitUntil:"load"}); await page.waitForTimeout(1800);
const body=await page.textContent("body");
check("switcher page renders", body.includes("Cyncro Dispatch") && body.includes("Cyncro Dispute"));
await page.goto(`${BASE}/#dispute`,{waitUntil:"load"}); await page.waitForTimeout(1800);
check("dispute is gated with the 'not on your plan yet' message", await page.locator(".productGateShell").count()===1 && (await page.textContent(".productGateLock")).includes("Not on this company's plan yet"));
await page.screenshot({path:`${OUT}/apps-gate.png`});
await page.goto(`${BASE}/#dispatch`,{waitUntil:"load"}); await page.waitForTimeout(2000);
check("dispatch opens", await page.locator(".productGateShell").count()===0);
await page.goto(`${BASE}/#crm/team-access`,{waitUntil:"load"}); await page.waitForTimeout(2000);
check("settings show only the 3 available app toggles plus the rollout note", await page.locator(".coApp").count()===3 && await page.locator(".coAppsNote").count()===1);
check("no page errors", errors.length===0, errors.join(" | "));
await browser.close(); console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail?1:0);
