// Canvas power features: problems before save, per-step stats, dry run with path highlighting, live preview, Write it for me (mock model), undo/redo.
// Needs the mock .dev.vars (ANTHROPIC_BASE_URL=http://127.0.0.1:5199).
import http from "node:http";
import { chromium } from "playwright-core";
const BASE="http://127.0.0.1:5177"; const stamp=Date.now(); const OUT=process.env.OUT||".";
let pass=0, fail=0; const check=(n,ok,x="")=>{(ok?pass++:fail++);console.log(`${ok?"PASS":"FAIL"} ${n}${x?" — "+x:""}`)};
async function api(p,init={},cookie=""){const r=await fetch(BASE+p,{...init,headers:{"Content-Type":"application/json",...(cookie?{Cookie:cookie}:{})}});let b=null;try{b=await r.json()}catch{}return{r,b,cookie:(r.headers.get("set-cookie")||"").split(";")[0]}}
const model=http.createServer((req,res)=>{let body="";req.on("data",c=>body+=c);req.on("end",()=>{const b=JSON.parse(body); const sms=/text messages/.test(b.system||""); const out=sms?{body:"Hi {{contact.first_name}}, {{company.name}} here. Still want to grab a time? {{booking.link}}"}:{subject:"Quick question, {{contact.first_name}}",body:"Hi {{contact.first_name}},\n\nStill thinking it over? Grab a time here: {{booking.link}}\n\n{{company.name}}"}; res.writeHead(200,{"content-type":"application/json"}); res.end(JSON.stringify({content:[{type:"text",text:JSON.stringify(out)}],stop_reason:"end_turn",usage:{input_tokens:30,output_tokens:40}}));});});
await new Promise(r=>model.listen(5199,"127.0.0.1",r));
const su=await api("/api/tenants/signup",{method:"POST",body:JSON.stringify({tenantName:`Power Co ${stamp}`,displayName:"Pat",email:`pat+${stamp}@example.com`,password:"Password123!"})}); const A=su.cookie;
const c1=(await api("/api/crm/contacts",{method:"POST",body:JSON.stringify({fullName:`Vera Vip ${stamp}`,email:`vera+${stamp}@example.com`,phone:"5550101111"})},A)).b.contact;
await api("/api/crm/contacts/bulk",{method:"POST",body:JSON.stringify({ids:[c1.id],action:"tag",value:"vip"})},A);
const c2=(await api("/api/crm/contacts",{method:"POST",body:JSON.stringify({fullName:`Ned Normal ${stamp}`,email:`ned+${stamp}@example.com`})},A)).b.contact;
// API: simulate takes the right lane per contact, renders merge fields, flags missing phone
const steps=[{type:"ADD_TAG",tag:"seen"},{type:"IF_ELSE",field:"tags",op:"contains",value:"vip",then:[{type:"SEND_SMS",body:"VIP text for {{contact.first_name}}"}],else:[{type:"ADD_NOTE",text:"Regular lead {{contact.name}}"}]},{type:"SEND_EMAIL",subject:"Hi {{contact.first_name}}",body:"From {{company.name}}"}];
const simV=(await api("/api/crm/automations?action=simulate",{method:"POST",body:JSON.stringify({steps,contactId:c1.id,trigger:"CONTACT_CREATED"})},A)).b;
check("dry run: VIP takes the Yes lane and the text is rendered", simV.lines.map(l=>l.path).join(",")==="1,2,2.1,3" && simV.lines[2].lane==="Yes" && simV.lines[2].preview.body===`VIP text for Vera` && simV.lines[3].preview.subject==="Hi Vera", JSON.stringify(simV.lines.map(l=>[l.path,l.lane])));
const simN=(await api("/api/crm/automations?action=simulate",{method:"POST",body:JSON.stringify({steps,contactId:c2.id,trigger:"CONTACT_CREATED"})},A)).b;
check("dry run: non-VIP takes the No lane; nothing was sent", simN.lines[2].lane==="No" && simN.lines[2].type==="ADD_NOTE" && simN.lines[2].preview.body===`Regular lead Ned Normal ${stamp}` && (await api(`/api/crm/activities?contactId=${c2.id}`,{},A)).b.activities.length===0, JSON.stringify(simN.lines[2]));
check("dry run flags a text to someone with no phone", (await api("/api/crm/automations?action=simulate",{method:"POST",body:JSON.stringify({steps:[{type:"SEND_SMS",body:"x"}],contactId:c2.id})},A)).b.lines[0].outcome==="fail");
check("dry run stops at a false IF", (await api("/api/crm/automations?action=simulate",{method:"POST",body:JSON.stringify({steps:[{type:"IF",field:"lifecycle",op:"equals",value:"CUSTOMER"},{type:"ADD_TAG",tag:"x"}],contactId:c2.id})},A)).b.stops===true);
// API: render + compose
const rend=(await api("/api/crm/automations?action=render",{method:"POST",body:JSON.stringify({contactId:c1.id,text:"Hey {{contact.first_name}} from {{company.name}}",subject:"Re {{contact.name}}"})},A)).b;
check("render fills merge fields for a contact", rend.text===`Hey Vera from Power Co ${stamp}` && rend.subject===`Re Vera Vip ${stamp}`, JSON.stringify(rend));
const comp=(await api("/api/crm/automations?action=compose",{method:"POST",body:JSON.stringify({kind:"email",goal:"remind them to book",workflowName:"Book or chase",trigger:"New contact"})},A)).b;
check("Write it for me returns subject + body with merge fields", /{{contact.first_name}}/.test(comp.subject) && /{{booking.link}}/.test(comp.body), JSON.stringify(comp));
// UI
const browser=await chromium.launch({executablePath:"/opt/pw-browsers/chromium",headless:true,args:["--no-sandbox"]}); const errors=[];
const ctx=await browser.newContext({viewport:{width:1500,height:950}}); await ctx.addCookies([{name:"cyncro_session",value:A.split("=")[1],domain:"127.0.0.1",path:"/"}]);
const page=await ctx.newPage(); page.on("pageerror",e=>errors.push(e.message)); page.on("dialog",d=>d.accept());
await page.goto(`${BASE}/#crm/automations`,{waitUntil:"load"}); await page.waitForTimeout(2500); await page.locator(".wlActions .cyAiMini").click({timeout:1500}).catch(()=>{});
await page.locator("button",{hasText:"+ New workflow"}).click(); await page.waitForTimeout(600);
await page.locator("input[placeholder='New lead nurture']").fill(`Power flow ${stamp}`);
// default email step has subject+body but no sender → problem flagged honestly
check("problems counter flags the default email (no sender connected)", /1 thing to fix/.test(await page.locator(".wcProblems").textContent()) && (await page.locator(".wcNode.bad").count())===1);
await page.locator(".wcPlus button").nth(1).click(); await page.locator(".wcGroups button",{hasText:"Add tag"}).click(); await page.waitForTimeout(300);
check("empty tag is flagged on the node and in the drawer", (await page.locator(".wcNode").nth(1).textContent()).includes("Needs a tag") && (await page.locator(".wcDrawerWarn").count())===1);
await page.locator(".wcDrawer input[placeholder='tag, e.g. hot']").fill("power"); await page.waitForTimeout(200);
check("fixing it clears the flag", !(await page.locator(".wcNode").nth(1).textContent()).includes("Needs a tag"));
// undo / redo
await page.locator(".auBuilderBar button",{hasText:"Undo"}).click(); await page.waitForTimeout(200);
check("undo removes the last change", (await page.locator(".wcNode").nth(1).textContent()).includes("Needs a tag") || (await page.locator(".wcNode").count())===1);
await page.locator(".auBuilderBar button",{hasText:"Redo"}).click(); await page.waitForTimeout(200);
check("redo puts it back", (await page.locator(".wcNode").nth(1).textContent()).includes("power"));
// Write it for me on the email step, then preview as Vera
await page.locator(".wcNode").nth(0).click(); await page.waitForTimeout(300);
await page.locator(".wcCompose input").fill("remind them to book"); await page.locator(".wcCompose button").click(); await page.waitForTimeout(1200);
check("Write it for me filled subject and body", (await page.locator(".wcDrawer input[placeholder='Subject']").inputValue())==="Quick question, {{contact.first_name}}" && /booking.link/.test(await page.locator(".wcDrawer textarea").first().inputValue()));
await page.locator(".wcPreviewRow select").selectOption({label:`Vera Vip ${stamp}`}); await page.locator(".wcPreviewRow button").click(); await page.waitForTimeout(900);
check("live preview renders the email as Vera would get it", /Quick question, Vera/.test(await page.locator(".wcPreview").textContent()) && /http/.test(await page.locator(".wcPreview").textContent()), (await page.locator(".wcPreview").textContent().catch(()=>"(no preview)")).slice(0,120));
// dry run from the toolbar highlights the path
await page.locator(".wcDry select").selectOption({label:`Ned Normal ${stamp}`}); await page.locator(".wcDry button",{hasText:"Dry run"}).click(); await page.waitForTimeout(1200);
check("dry run panel lists the steps and says nothing was sent", (await page.locator(".wcTrace li").count())===2 && /NOTHING WAS SENT/.test(await page.locator(".wcDryPanel").textContent()) && (await page.locator(".wcNode.onPath").count())===2);
await page.screenshot({path:`${OUT}/workflow-power.png`});
await page.locator(".wcDryPanel .fxCCMini",{hasText:"Close"}).click();
await page.locator(".auBuilderBar .fxCCPrimary").click(); await page.waitForTimeout(1500);
// run it for real on Vera, reopen: stats badges
const wf=(await api("/api/crm/automations",{},A)).b.workflows.find(w=>w.name===`Power flow ${stamp}`);
await api("/api/crm/automations?action=enroll",{method:"POST",body:JSON.stringify({workflowId:wf.id,contactId:c1.id})},A); await new Promise(r=>setTimeout(r,1000));
const det=(await api(`/api/crm/automations?id=${wf.id}`,{},A)).b;
check("step stats come back per step (email failed: no sender)", det.stepStats && det.stepStats[0] && det.stepStats[0].failed===1, JSON.stringify(det.stepStats));
await page.goto(`${BASE}/#crm/automations`,{waitUntil:"load"}); await page.reload({waitUntil:"load"}); await page.waitForTimeout(2500); await page.locator(".wlActions .cyAiMini").click({timeout:1500}).catch(()=>{});
await page.locator(".fxLendChips button",{hasText:"Workflows"}).click(); await page.waitForTimeout(600);
await page.locator(".auCards article",{hasText:`Power flow ${stamp}`}).click(); await page.waitForTimeout(800); await page.locator(".auDetail .fxCCMini",{hasText:"Edit"}).click(); await page.waitForTimeout(900);
check("stats badge shows on the node", (await page.locator(".wcStat").count())>=1 && /✕/.test(await page.locator(".wcStat").first().textContent()));
check("no page errors", errors.length===0, errors.join(" | ").slice(0,200));
await browser.close(); model.close(); console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail?1:0);
