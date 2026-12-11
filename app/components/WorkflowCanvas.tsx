"use client";
import { useState } from "react";
import { STEP_GROUPS, StepFields, defaultStep, stepIcon, summary, type Step, type StepCtx } from "./AutomationSteps";

/**
 * Visual workflow canvas: trigger at the top, one node per step, a "+" between
 * every pair of nodes to insert a step right there, branches as side-by-side
 * lanes, and a drawer on the right to set up the selected node. Same step
 * data as the list builder, so the two views are interchangeable.
 */
const BRANCHING = new Set(["IF_ELSE", "SPLIT_TEST", "WAIT_FOR"]);
type Path = (number | "then" | "else")[];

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

export function WorkflowCanvas({ steps, onChange, ctx, triggerLabel, triggerFilter }: { steps: Step[]; onChange: (steps: Step[]) => void; ctx: StepCtx; triggerLabel: string; triggerFilter: string }) {
  const [selected, setSelected] = useState<Path | null>(null);
  const [picker, setPicker] = useState<{ path: Path; index: number } | null>(null);
  const [q, setQ] = useState("");
  const [drag, setDrag] = useState<{ path: Path; index: number } | null>(null);
  const label = (t: string) => ctx.stepTypes.find((x) => x[0] === t)?.[1] || t;
  const laneOf = (path: Path): Path => path.slice(0, -1);
  const insert = (path: Path, index: number, type: string) => { onChange(updateAt(steps, path, (list) => [...list.slice(0, index), defaultStep(type), ...list.slice(index)])); setSelected([...path, index]); setPicker(null); setQ(""); };
  const remove = (path: Path) => { const idx = path[path.length - 1] as number; onChange(updateAt(steps, laneOf(path), (list) => list.filter((_, i) => i !== idx))); setSelected(null); };
  const duplicate = (path: Path) => { const idx = path[path.length - 1] as number; onChange(updateAt(steps, laneOf(path), (list) => [...list.slice(0, idx + 1), JSON.parse(JSON.stringify(list[idx])) as Step, ...list.slice(idx + 1)])); };
  const move = (path: Path, d: number) => { const idx = path[path.length - 1] as number; onChange(updateAt(steps, laneOf(path), (list) => { const j = idx + d; if (j < 0 || j >= list.length) return list; const n = [...list]; [n[idx], n[j]] = [n[j], n[idx]]; return n; })); setSelected([...laneOf(path), Math.max(0, Math.min((idx + d), 9999))]); };
  const patch = (path: Path, p: Partial<Step>) => { const idx = path[path.length - 1] as number; onChange(updateAt(steps, laneOf(path), (list) => list.map((s, i) => (i === idx ? { ...s, ...p } : s)))); };
  const dropAt = (path: Path, index: number) => { if (!drag) return; if (JSON.stringify(drag.path) !== JSON.stringify(path)) { setDrag(null); return; } onChange(updateAt(steps, path, (list) => { const n = [...list]; const [item] = n.splice(drag.index, 1); n.splice(index > drag.index ? index - 1 : index, 0, item); return n; })); setDrag(null); setSelected(null); };
  const selectedStep = selected ? getAt(steps, selected) : null;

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
        return (
          <div key={i} className="wcNodeWrap">
            <div className={`wcNode ${isSel ? "sel" : ""} ${st.type.startsWith("WAIT") ? "wait" : ""} ${BRANCHING.has(st.type) ? "branch" : ""} ${st.type === "END" ? "end" : ""}`} draggable onDragStart={() => setDrag({ path, index: i })} onDragEnd={() => setDrag(null)} onClick={() => setSelected(p)}>
              <i>{stepIcon(st.type)}</i>
              <div><b>{label(st.type)}</b><small>{summary(st) || "click to set up"}</small></div>
              <em>{i + 1}</em>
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

  return (
    <div className={`wcShell ${selectedStep ? "withDrawer" : ""}`}>
      <div className="wcCanvas">
        <div className="wcTrigger"><i>⚡</i><div><small>WHEN</small><b>{triggerLabel}</b><span>{triggerFilter || "no filter"}</span></div></div>
        <Lane list={steps} path={[]} />
        <div className="wcEndCap">End of workflow</div>
      </div>
      {selectedStep && selected && (
        <aside className="wcDrawer">
          <header><i>{stepIcon(selectedStep.type)}</i><div><small>STEP {selected.filter((x) => typeof x === "number").map((x) => Number(x) + 1).join(".")}</small><b>{label(selectedStep.type)}</b></div><button className="fxCCMini" onClick={() => setSelected(null)}>Close</button></header>
          <div className="auStepBody wcFields"><StepFields step={selectedStep} ctx={ctx} onChange={(p) => patch(selected, p)} /></div>
          <footer><button className="fxCCMini" onClick={() => move(selected, -1)}>↑ Up</button><button className="fxCCMini" onClick={() => move(selected, 1)}>↓ Down</button><button className="fxCCMini" onClick={() => duplicate(selected)}>Duplicate</button><button className="fxCCMini danger" onClick={() => remove(selected)}>Delete</button></footer>
        </aside>
      )}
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
