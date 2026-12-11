// Workflow canvas: insert steps with "+", categorised picker with search, drawer editing, branches side by side, reorder, duplicate, save round-trips.
import { chromium } from "playwright-core";
const BASE="http://127.0.0.1:5177"; const stamp=Date.now(); const OUT=process.env.OUT||".";
let pass=0, fail=0; const check=(n,ok,x="")=>{(ok?pass++:fail++);console.log(`${ok?"PASS":"FAIL"} ${n}${x?" — "+x:""}`)};
async function api(p,init={},cookie=""){const r=await fetch(BASE+p,{...init,headers:{"Content-Type":"application/json",...(cookie?{Cookie:cookie}:{})}});let b=null;try{b=await r.json()}catch{}return{r,b,cookie:(r.headers.get("set-cookie")||"").split(";")[0]}}
const su=await api("/api/tenants/signup",{method:"POST",body:JSON.stringify({tenantName:`Flow Co ${stamp}`,displayName:"Flo",email:`flo+${stamp}@example.com`,password:"Password123!"})}); const A=su.cookie;
const browser=await chromium.launch({executablePath:"/opt/pw-browsers/chromium",headless:true,args:["--no-sandbox"]}); const errors=[];
const ctx=await browser.newContext({viewport:{width:1500,height:1000}}); await ctx.addCookies([{name:"cyncro_session",value:A.split("=")[1],domain:"127.0.0.1",path:"/"}]);
const page=await ctx.newPage(); page.on("pageerror",e=>errors.push(e.message)); page.on("dialog",d=>d.accept());
await page.goto(`${BASE}/#crm/automations`,{waitUntil:"load"}); await page.waitForTimeout(2500); await page.locator(".wlActions .cyAiMini").click({timeout:1500}).catch(()=>{});
await page.locator("button",{hasText:"+ New workflow"}).click(); await page.waitForTimeout(600);
check("builder opens in Canvas mode with the trigger and the default email step", (await page.locator(".wcTrigger").count())===1 && (await page.locator(".wcNode").count())===1 && (await page.locator(".wcViewToggle button.on").textContent())==="Canvas");
await page.locator("input[placeholder='New lead nurture']").fill(`Canvas flow ${stamp}`);
// drop the default email step (no sender in this test env), then build with "+"
await page.locator(".wcNode").nth(0).click(); await page.locator(".wcDrawer footer button",{hasText:"Delete"}).click(); await page.waitForTimeout(200);
check("deleting the only step leaves an empty canvas with one +", (await page.locator(".wcNode").count())===0 && (await page.locator(".wcPlus button").count())===1);
await page.locator(".wcPlus button").nth(0).click(); await page.waitForTimeout(300);
check("picker shows categories", (await page.locator(".wcGroups section").count())>=5 && /CONTACT/.test(await page.locator(".wcGroups").textContent()));
await page.locator(".wcPicker input").fill("tag"); await page.waitForTimeout(200);
check("search narrows to tag actions", (await page.locator(".wcGroups button").count())>=2 && (await page.locator(".wcGroups button").allTextContents()).every(t=>/tag/i.test(t)));
await page.locator(".wcGroups button",{hasText:"Add tag"}).click(); await page.waitForTimeout(300);
check("tag step inserted first and selected, drawer open", (await page.locator(".wcNode").nth(0).textContent()).includes("Add tag") && (await page.locator(".wcDrawer").count())===1);
await page.locator(".wcDrawer input[placeholder='tag, e.g. hot']").fill("canvas-lead"); await page.waitForTimeout(200);
check("drawer edit updates the node summary", (await page.locator(".wcNode").nth(0).textContent()).includes("canvas-lead"));
// add a pipeline move after the tag, then an if/else with a note in Yes and a task in No
await page.locator(".wcPlus button").nth(1).click(); await page.locator(".wcGroups button",{hasText:"Move deal to stage"}).click(); await page.waitForTimeout(300);
await page.locator(".wcDrawer select").first().selectOption("PROPOSAL");
await page.locator(".wcPlus button").nth(2).click(); await page.locator(".wcGroups button",{hasText:"If / else branch"}).click(); await page.waitForTimeout(300);
check("branch renders Yes / No lanes side by side", (await page.locator(".wcBranches").count())===1 && /Yes/.test(await page.locator(".wcLaneTag.yes").textContent()) && /No/.test(await page.locator(".wcLaneTag.no").textContent()));
await page.locator(".wcBranch").nth(0).locator(".wcPlus button").first().click(); await page.locator(".wcGroups button",{hasText:"Add note"}).click(); await page.waitForTimeout(200);
await page.locator(".wcDrawer textarea").first().fill("Hot lead, call today");
await page.locator(".wcBranch").nth(1).locator(".wcPlus button").first().click(); await page.locator(".wcGroups button",{hasText:"Create task"}).click(); await page.waitForTimeout(200);
check("steps live inside the lanes", (await page.locator(".wcBranch").nth(0).locator(".wcNode").count())===1 && (await page.locator(".wcBranch").nth(1).locator(".wcNode").count())===1);
// duplicate the tag step, then move the duplicate down
await page.locator(".wcLane > .wcNodeWrap > .wcNode").nth(0).click(); await page.locator(".wcDrawer footer button",{hasText:"Duplicate"}).click(); await page.waitForTimeout(200);
check("duplicate adds a copy right after", (await page.locator(".wcLane > .wcNodeWrap > .wcNode").nth(1).textContent()).includes("canvas-lead"));
await page.locator(".wcLane > .wcNodeWrap > .wcNode").nth(1).click(); await page.locator(".wcDrawer footer button",{hasText:"Delete"}).click(); await page.waitForTimeout(200);
await page.screenshot({path:`${OUT}/workflow-canvas.png`,fullPage:true});
// switch to list view: same steps
await page.locator(".wcViewToggle button",{hasText:"List"}).click(); await page.waitForTimeout(300);
check("list view shows the same steps", (await page.locator(".auSteps .auStepHead").count())>=4);
await page.locator(".wcViewToggle button",{hasText:"Canvas"}).click(); await page.waitForTimeout(300);
await page.locator("button",{hasText:"Create and switch on"}).click(); await page.waitForTimeout(1500);
const wf=(await api("/api/crm/automations",{},A)).b.workflows.find(w=>w.name===`Canvas flow ${stamp}`);
const steps=JSON.parse(wf?.steps||"[]");
check("saved order: tag → move stage → if/else(note | task)", steps.map(s=>s.type).join(",")==="ADD_TAG,MOVE_STAGE,IF_ELSE" && steps[0].tag==="canvas-lead" && steps[1].stage==="PROPOSAL" && steps[2].then[0].type==="ADD_NOTE" && steps[2].then[0].text==="Hot lead, call today" && steps[2].else[0].type==="CREATE_TASK", steps.map(s=>s.type).join(","));
// run it on a contact and confirm the tag + stage landed
const c=await api("/api/crm/contacts",{method:"POST",body:JSON.stringify({fullName:`Cara Canvas ${stamp}`,email:`cara+${stamp}@example.com`})},A);
await api("/api/crm/automations?action=enroll",{method:"POST",body:JSON.stringify({workflowId:wf.id,contactId:c.b.contact.id})},A); await new Promise(r=>setTimeout(r,1200));
const after=(await api(`/api/crm/contacts?q=cara%2B${stamp}`,{},A)).b.contacts[0];
check("running the saved flow tagged the contact and moved the deal", JSON.parse(after.tags||"[]").includes("canvas-lead") && (await api("/api/crm/opportunities",{},A)).b.opportunities.some(o=>o.primary_contact_id===c.b.contact.id && o.stage==="PROPOSAL"), after.tags);
check("no page errors", errors.length===0, errors.join(" | ").slice(0,200));
await browser.close(); console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail?1:0);
