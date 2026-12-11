"use client";
import { useEffect, useState } from "react";
import { STEP_GROUPS, StepFields, defaultStep, stepIcon, summary, type Step, type StepCtx } from "./AutomationSteps";

/**
 * Visual workflow canvas: trigger at the top, one node per step, a "+" between
 * every pair of nodes to insert a step right there, branches as side-by-side
 * lanes, and a drawer on the right to set up the selected node. Same step
 * data as the list builder, so the two views are interchangeable.
 *
 * On top of that: problems flagged on nodes before you save, run/fail counts
 * per step, a dry run that highlights the path one contact would take, a live
 * preview of any message as that contact would get it, and "Write it for me".
 */
const BRANCHING = new Set(["IF_ELSE", "SPLIT_TEST", "WAIT_FOR"]);
type Path = (number | "then" | "else")[];
export type TraceLine = { path: string; type: string; label: string; detail: string; preview?: { subject?: string; body: string }; warn?: string; lane?: string; outcome?: "ok" | "stop" | "fail" | "skip" };
type Contact = { id: string; name: string };

function getAt(steps: Step[], path: Path): Step | null {
  let cur: Step[] = steps; let node: Step | null = null;
  for (const p of path) { if (typeof p === "number") { node = cur[p] || null; if (!node) return null; } else { cur = ((node?.[p] as Step[]) || []); } }
  return node;
}
function updateAt(steps: Step[], path: Path, fn: (list: Step[]) => Step[]): Step[] {
  if (!path.length) return fn(steps);
  const [idx, lane, ...rest] = path as [number, "then" | "else", ...Path];
  if (lane === undefined) return fn(steps);
  return steps.map((s, i) => (i === idx ? { ...s, [lane]: updateAt(((s[lane] as Step[]) || []), rest, fn) } : s));
}
const laneNames = (t: string): [string, string] => (t === "IF_ELSE" ? ["Yes", "No"] : t === "SPLIT_TEST" ? ["Variant A", "Variant B"] : ["Happened", "Timed out"]);
const pathKey = (p: Path) => p.filter((x) => typeof x === "number").map((x) => Number(x) + 1).join(".");

/** What's wrong with a step, if anything. Mirrors what the engine would fail on. */
export function problemFor(step: Step, ctx: StepCtx): string | null {
  const s = (k: string) => String(step[k] ?? "").trim();
  switch (step.type) {
    case "SEND_EMAIL": return !s("subject") ? "Needs a subject" : !s("body") ? "Needs a body" : !ctx.channels.email ? "No email sender connected yet" : null;
    case "SEND_SMS": return !s("body") ? "Needs the text" : !ctx.channels.sms ? "Texting not connected (will log only)" : null;
    case "REPLY_IN_THREAD": return !s("body") ? "Needs the reply text" : null;
    case "ADD_TAG": case "REMOVE_TAG": return !s("tag") ? "Needs a tag" : null;
    case "ADD_NOTE": return !s("text") ? "Needs the note" : null;
    case "CREATE_TASK": return !s("title") ? "Needs a title" : null;
    case "ASSIGN_REP": return !s("rep") ? "Pick a teammate" : null;
    case "ROUND_ROBIN": return !s("reps") ? "List the teammates" : null;
    case "MOVE_STAGE": return !s("stage") ? "Pick a stage" : null;
    case "ENROLL_WORKFLOW": return !s("workflowId") ? "Pick a workflow" : null;
    case "WEBHOOK": return !/^https?:\/\//.test(s("url")) ? "Needs a full URL" : null;
    case "RUN_AGENT": return !s("agent") ? "Name the agent" : null;
    case "WAIT": return Number(step.amount) > 0 ? null : "Wait needs a duration";
    case "IF": case "IF_ELSE": return !s("field") ? "Pick a field" : (["empty", "not_empty"].includes(s("op")) || s("value")) ? null : "Needs a value to compare";
    case "IF_ELSE_EMPTY": return null;
    default: return null;
  }
}
export function allProblems(steps: Step[], ctx: StepCtx, prefix = ""): { path: string; type: string; problem: string }[] {
  const out: { path: string; type: string; problem: string }[] = [];
  steps.forEach((st, i) => { const p = prefix ? `${prefix}.${i + 1}` : String(i + 1); const pr = problemFor(st, ctx); if (pr) out.push({ path: p, type: st.type, problem: pr }); if (BRANCHING.has(st.type)) { out.push(...allProblems((st.then as Step[]) || [], ctx, p), ...allProblems((st.else as Step[]) || [], ctx, p)); } });
  return out;
}

const MESSAGE_STEPS = new Set(["SEND_EMAIL", "SEND_SMS", "SEND_BOOKING_LINK", "REPLY_IN_THREAD", "NOTIFY_TEAM", "POST_TO_CHAT", "ADD_NOTE", "CREATE_TASK", "SEND_REVIEW_REQUEST"]);

export function WorkflowCanvas({ steps, onChange, ctx, triggerLabel, triggerFilter, trigger, workflowName, stats, contacts, onFlash }: {
  steps: Step[]; onChange: (steps: Step[]) => void; ctx: StepCtx; triggerLabel: string; triggerFilter: string; trigger?: string; workflowName?: string;
  stats?: Record<number, { ran: number; failed: number }>; contacts?: Contact[]; onFlash?: (m: string) => void;
}) {
  const [selected, setSelected] = useState<Path | null>(null);
  const [picker, setPicker] = useState<{ path: Path; index: number } | null>(null);
  const [q, setQ] = useState("");
  const [drag, setDrag] = useState<{ path: Path; index: number } | null>(null);
  const [dry, setDry] = useState<{ contactId: string; lines: TraceLine[]; contact: string; stops: boolean } | null>(null);
  const [dryContact, setDryContact] = useState("");
  const [previewContact, setPreviewContact] = useState("");
  const [preview, setPreview] = useState<{ subject: string; text: string } | null>(null);
  const [goal, setGoal] = useState("");
  const [hookResult, setHookResult] = useState<{ ok: boolean; status: number; body: string; url: string } | null>(null);
  const testHook = async () => {
    if (!selectedStep) return; setBusy("hook"); setHookResult(null);
    const r = await fetch("/api/crm/automations?action=test_webhook", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ step: selectedStep, contactId: previewContact }) });
    const d = (await r.json().catch(() => ({}))) as { ok?: boolean; status?: number; body?: string; url?: string; error?: string };
    setBusy("");
    if (!r.ok) return onFlash?.(d.error || "Test failed");
    setHookResult({ ok: Boolean(d.ok), status: Number(d.status || 0), body: String(d.body || ""), url: String(d.url || "") });
  };
  const [busy, setBusy] = useState("");
  const label = (t: string) => ctx.stepTypes.find((x) => x[0] === t)?.[1] || t;
  const laneOf = (path: Path): Path => path.slice(0, -1);
  const insert = (path: Path, index: number, type: string) => { onChange(updateAt(steps, path, (list) => [...list.slice(0, index), defaultStep(type), ...list.slice(index)])); setSelected([...path, index]); setPicker(null); setQ(""); };
  const remove = (path: Path) => { const idx = path[path.length - 1] as number; onChange(updateAt(steps, laneOf(path), (list) => list.filter((_, i) => i !== idx))); setSelected(null); };
  const duplicate = (path: Path) => { const idx = path[path.length - 1] as number; onChange(updateAt(steps, laneOf(path), (list) => [...list.slice(0, idx + 1), JSON.parse(JSON.stringify(list[idx])) as Step, ...list.slice(idx + 1)])); };
  const move = (path: Path, d: number) => { const idx = path[path.length - 1] as number; onChange(updateAt(steps, laneOf(path), (list) => { const j = idx + d; if (j < 0 || j >= list.length) return list; const n = [...list]; [n[idx], n[j]] = [n[j], n[idx]]; return n; })); setSelected([...laneOf(path), Math.max(0, idx + d)]); };
  const patch = (path: Path, p: Partial<Step>) => { const idx = path[path.length - 1] as number; onChange(updateAt(steps, laneOf(path), (list) => list.map((s, i) => (i === idx ? { ...s, ...p } : s)))); };
  const dropAt = (path: Path, index: number) => { if (!drag) return; if (JSON.stringify(drag.path) !== JSON.stringify(path)) { setDrag(null); return; } onChange(updateAt(steps, path, (list) => { const n = [...list]; const [item] = n.splice(drag.index, 1); n.splice(index > drag.index ? index - 1 : index, 0, item); return n; })); setDrag(null); setSelected(null); };
  const selectedStep = selected ? getAt(steps, selected) : null;
  const problems = allProblems(steps, ctx);
  const onPath = new Set((dry?.lines || []).map((l) => l.path));
  useEffect(() => { setPreview(null); setHookResult(null); }, [selected]);
  useEffect(() => { if (picker) { const k = (e: KeyboardEvent) => { if (e.key === "Escape") setPicker(null); }; window.addEventListener("keydown", k); return () => window.removeEventListener("keydown", k); } }, [picker]);

  const runDry = async () => {
    if (!dryContact) return onFlash?.("Pick a contact to dry-run");
    setBusy("dry");
    const r = await fetch("/api/crm/automations?action=simulate", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ steps, contactId: dryContact, trigger }) });
    const d = (await r.json().catch(() => ({}))) as { lines?: TraceLine[]; contact?: string; stops?: boolean; error?: string };
    setBusy("");
    if (!r.ok) return onFlash?.(d.error || "Dry run failed");
    setDry({ contactId: dryContact, lines: d.lines || [], contact: d.contact || "", stops: Boolean(d.stops) }); setSelected(null);
  };
  const doPreview = async () => {
    if (!selectedStep || !previewContact) return;
    const bodyKey = selectedStep.type === "ADD_NOTE" ? "text" : selectedStep.type === "CREATE_TASK" ? "title" : selectedStep.type === "NOTIFY_TEAM" || selectedStep.type === "POST_TO_CHAT" ? "message" : "body";
    setBusy("preview");
    const r = await fetch("/api/crm/automations?action=render", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ contactId: previewContact, text: String(selectedStep[bodyKey] || ""), subject: String(selectedStep.subject || "") }) });
    const d = (await r.json().catch(() => ({}))) as { text?: string; subject?: string; error?: string };
    setBusy("");
    if (!r.ok) return onFlash?.(d.error || "Preview failed");
    setPreview({ subject: d.subject || "", text: d.text || "" });
  };
  const compose = async () => {
    if (!selected || !selectedStep) return;
    const kind = selectedStep.type === "SEND_SMS" || selectedStep.type === "REPLY_IN_THREAD" ? "sms" : "email";
    setBusy("compose");
    const r = await fetch("/api/crm/automations?action=compose", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ kind, goal: goal || `${label(selectedStep.type)} for a contact in this workflow`, workflowName, trigger: triggerLabel }) });
    const d = (await r.json().catch(() => ({}))) as { subject?: string; body?: string; error?: string };
    setBusy("");
    if (!r.ok) return onFlash?.(d.error || "Could not write it");
    patch(selected, kind === "email" ? { subject: d.subject || selectedStep.subject, body: d.body } : { body: d.body });
    onFlash?.("Draft written. Edit anything you like.");
  };

  const Plus = ({ path, index }: { path: Path; index: number }) => (
    <div className={`wcPlus ${drag ? "dropzone" : ""}`} onDragOver={(e) => { if (drag) e.preventDefault(); }} onDrop={(e) => { e.preventDefault(); dropAt(path, index); }}>
      <button type="button" aria-label="Add a step here" onClick={() => { setPicker({ path, index }); setQ(""); }}>+</button>
    </div>
  );
  const Lane = ({ list, path }: { list: Step[]; path: Path }) => (
    <div className="wcLane">
      <Plus path={path} index={0} />
      {list.map((st, i) => {
        const p: Path = [...path, i]; const isSel = selected && JSON.stringify(selected) === JSON.stringify(p);
        const pr = problemFor(st, ctx); const key = pathKey(p); const st8 = path.length === 0 ? stats?.[i] : undefined;
        const dim = dry && !onPath.has(key);
        return (
          <div key={i} className="wcNodeWrap">
            <div className={`wcNode ${isSel ? "sel" : ""} ${st.type.startsWith("WAIT") ? "wait" : ""} ${BRANCHING.has(st.type) ? "branch" : ""} ${st.type === "END" ? "end" : ""} ${pr ? "bad" : ""} ${dim ? "dim" : ""} ${dry && onPath.has(key) ? "onPath" : ""}`} draggable onDragStart={() => setDrag({ path, index: i })} onDragEnd={() => setDrag(null)} onClick={() => setSelected(p)} title={pr || undefined}>
              <i>{stepIcon(st.type)}</i>
              <div><b>{label(st.type)}</b><small>{summary(st) || "click to set up"}</small>{pr && <span className="wcProblem">⚠ {pr}</span>}</div>
              <div className="wcNodeRight"><em>{key}</em>{st8 && (st8.ran > 0 || st8.failed > 0) && <span className={`wcStat ${st8.failed ? "bad" : ""}`} title={`${st8.ran} ran · ${st8.failed} failed`}>{st8.ran}{st8.failed ? ` · ${st8.failed}✕` : ""}</span>}</div>
            </div>
            {BRANCHING.has(st.type) && (
              <div className="wcBranches">
                <div className="wcBranch"><span className="wcLaneTag yes">{laneNames(st.type)[0]}</span><Lane list={(st.then as Step[]) || []} path={[...p, "then"]} /></div>
                <div className="wcBranch"><span className="wcLaneTag no">{laneNames(st.type)[1]}</span><Lane list={(st.else as Step[]) || []} path={[...p, "else"]} /></div>
              </div>
            )}
            <Plus path={path} index={i + 1} />
          </div>
        );
      })}
    </div>
  );

  const groups = STEP_GROUPS.map(([g, types]) => [g, types.filter((t) => ctx.stepTypes.some((x) => x[0] === t) && (!q || label(t).toLowerCase().includes(q.toLowerCase())))] as [string, string[]]).filter(([, t]) => t.length);
  const listed = new Set(STEP_GROUPS.flatMap(([, t]) => t));
  const more = ctx.stepTypes.map((x) => x[0]).filter((t) => !listed.has(t) && (!q || label(t).toLowerCase().includes(q.toLowerCase())));
  const dryLine = selected ? dry?.lines.find((l) => l.path === pathKey(selected)) : undefined;

  return (
    <div className={`wcShell ${selectedStep || dry ? "withDrawer" : ""}`}>
      <div className="wcCanvas">
        <div className="wcToolbar">
          <span className={`wcProblems ${problems.length ? "bad" : "ok"}`}>{problems.length ? `⚠ ${problems.length} thing${problems.length === 1 ? "" : "s"} to fix` : "✓ Every step is set up"}</span>
          <span className="wcDry">
            <select value={dryContact} onChange={(e) => setDryContact(e.target.value)}><option value="">Dry run as…</option>{(contacts || []).slice(0, 300).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select>
            <button type="button" className="fxCCMini" disabled={!dryContact || busy === "dry"} onClick={() => void runDry()}>{busy === "dry" ? "Running…" : "Dry run"}</button>
            {dry && <button type="button" className="fxCCMini" onClick={() => setDry(null)}>Clear</button>}
          </span>
        </div>
        <div className="wcTrigger"><i>⚡</i><div><small>WHEN</small><b>{triggerLabel}</b><span>{triggerFilter || "no filter"}</span></div></div>
        <Lane list={steps} path={[]} />
        <div className="wcEndCap">End of workflow</div>
      </div>
      {(selectedStep && selected) ? (
        <aside className="wcDrawer">
          <header><i>{stepIcon(selectedStep.type)}</i><div><small>STEP {pathKey(selected)}</small><b>{label(selectedStep.type)}</b></div><button className="fxCCMini" onClick={() => setSelected(null)}>Close</button></header>
          <div className="auStepBody wcFields">
            {problemFor(selectedStep, ctx) && <div className="wcDrawerWarn">⚠ {problemFor(selectedStep, ctx)}</div>}
            {dryLine && <div className={`wcDrawerDry ${dryLine.outcome || "ok"}`}><small>DRY RUN · {dry?.contact}</small><b>{dryLine.detail}</b>{dryLine.warn && <span>{dryLine.warn}</span>}</div>}
            <StepFields step={selectedStep} ctx={ctx} onChange={(p) => patch(selected, p)} />
            {selectedStep.type === "WEBHOOK" && (
              <div className="wcTools">
                <div className="wcPreviewRow"><select value={previewContact} onChange={(e) => setPreviewContact(e.target.value)}><option value="">Send test with… (optional contact)</option>{(contacts || []).slice(0, 300).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select><button type="button" className="fxCCMini" disabled={busy === "hook"} onClick={() => void testHook()}>{busy === "hook" ? "Sending…" : "Send test"}</button></div>
                {hookResult && <div className={`wcHookResult ${hookResult.ok ? "ok" : "bad"}`}><b>{hookResult.ok ? "✓" : "✕"} {hookResult.status || "no response"} · {hookResult.url}</b>{hookResult.body && <pre>{hookResult.body}</pre>}</div>}
              </div>
            )}
            {MESSAGE_STEPS.has(selectedStep.type) && (
              <div className="wcTools">
                {(selectedStep.type === "SEND_EMAIL" || selectedStep.type === "SEND_SMS" || selectedStep.type === "REPLY_IN_THREAD") && <div className="wcCompose"><input value={goal} onChange={(e) => setGoal(e.target.value)} placeholder="What should this say? e.g. remind them to book, friendly" /><button type="button" className="fxCCMini" disabled={busy === "compose"} onClick={() => void compose()}>{busy === "compose" ? "Writing…" : "✦ Write it for me"}</button></div>}
                <div className="wcPreviewRow"><select value={previewContact} onChange={(e) => setPreviewContact(e.target.value)}><option value="">Preview as…</option>{(contacts || []).slice(0, 300).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select><button type="button" className="fxCCMini" disabled={!previewContact || busy === "preview"} onClick={() => void doPreview()}>{busy === "preview" ? "…" : "Preview"}</button></div>
                {preview && <div className="wcPreview">{preview.subject && <b>{preview.subject}</b>}<p>{preview.text}</p></div>}
              </div>
            )}
          </div>
          <footer><button className="fxCCMini" onClick={() => move(selected, -1)}>↑ Up</button><button className="fxCCMini" onClick={() => move(selected, 1)}>↓ Down</button><button className="fxCCMini" onClick={() => duplicate(selected)}>Duplicate</button><button className="fxCCMini danger" onClick={() => remove(selected)}>Delete</button></footer>
        </aside>
      ) : dry ? (
        <aside className="wcDrawer wcDryPanel">
          <header><i>▶</i><div><small>DRY RUN · NOTHING WAS SENT</small><b>{dry.contact}</b></div><button className="fxCCMini" onClick={() => setDry(null)}>Close</button></header>
          <div className="wcFields">
            <ol className="wcTrace">
              {dry.lines.map((l, i) => <li key={i} className={l.outcome || "ok"}><i>{stepIcon(l.type)}</i><div><b>{l.path} · {l.label}{l.lane ? <em> {l.lane}</em> : null}</b><span>{l.detail}</span>{l.preview && <p>{l.preview.subject && <b>{l.preview.subject}</b>}{l.preview.body}</p>}{l.warn && <span className="warn">⚠ {l.warn}</span>}</div></li>)}
              {!dry.lines.length && <li className="ok"><div><span>No steps yet.</span></div></li>}
            </ol>
            <p className="wcTraceFoot">{dry.stops ? "This contact would stop before the end." : "This contact would reach the end of the workflow."} Highlighted nodes are the path they'd take.</p>
          </div>
        </aside>
      ) : null}
      {picker && (
        <div className="wcPickerBack" onClick={() => setPicker(null)}>
          <div className="wcPicker" onClick={(e) => e.stopPropagation()}>
            <header><b>Add a step</b><input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search actions… tag, note, pipeline, wait" /><button className="fxCCMini" onClick={() => setPicker(null)}>Close</button></header>
            <div className="wcGroups">
              {groups.map(([g, types]) => <section key={g}><small>{g.toUpperCase()}</small><div>{types.map((t) => <button key={t} type="button" onClick={() => insert(picker.path, picker.index, t)}><i>{stepIcon(t)}</i><span>{label(t)}</span></button>)}</div></section>)}
              {more.length > 0 && <section><small>MORE</small><div>{more.map((t) => <button key={t} type="button" onClick={() => insert(picker.path, picker.index, t)}><i>{stepIcon(t)}</i><span>{label(t)}</span></button>)}</div></section>}
              {!groups.length && !more.length && <p className="wcNone">No action matches "{q}".</p>}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
