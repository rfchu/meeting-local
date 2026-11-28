import { useState } from "react";
import Modal from "../../components/Modal";
import type { Meeting, Segment } from "../../types";
import { clock } from "../../utils";

type Choice = "local" | "latest";

function same(a?: Segment, b?: Segment) {
  if (!a || !b) return a === b;
  return (Object.keys({ ...a, ...b }) as (keyof Segment)[]).every(
    (key) => a[key] === b[key],
  );
}

export default function TranscriptConflict({ base, local, latest, onClose, onMerge }: {
  base: Segment[];
  local: Segment[];
  latest: Meeting;
  onClose: () => void;
  onMerge: (segments: Segment[]) => void;
}) {
  const [choices, setChoices] = useState<Record<string, Choice>>({});
  const [before, mine, theirs] = [base, local, latest.segments].map(
    (segments) => new Map(segments.map((s) => [s.id, s])),
  );
  const ids = new Set([...theirs.keys(), ...mine.keys(), ...before.keys()]);
  const conflicts: string[] = [];
  const merged: Segment[] = [];
  for (const id of ids) {
    const a = mine.get(id), b = theirs.get(id), original = before.get(id);
    let next = b;
    if (same(b, original) || same(a, b)) next = a;
    else if (!same(a, original)) {
      conflicts.push(id);
      next = choices[id] === "local" ? a : b;
    }
    if (next) merged.push(next);
  }
  const describe = (s?: Segment) => s
    ? [clock(s.start), s.source_track === "microphone" ? "现场" : s.source_track === "system" ? "线上" : "", s.speaker, s.text].filter(Boolean).join(" · ")
    : "已删除此段";

  return <Modal ariaLabel="对比并合并文字稿" onClose={onClose}>
    <h2>对比并合并文字稿</h2>
    <p>已读取最新版本 v{latest.revision}。仅一方修改的片段将自动合并。</p>
    {conflicts.map((id) => <fieldset key={id}>
      <legend>选择保留的片段</legend>
      {(["local", "latest"] as const).map((side) => <label key={side}>
        <input type="radio" name={id} checked={choices[id] === side}
          onChange={() => setChoices({ ...choices, [id]: side })} />
        {side === "local" ? "本页" : "最新稿"} · {describe((side === "local" ? mine : theirs).get(id))}
      </label>)}
    </fieldset>)}
    <div className="config-actions">
      <button onClick={onClose}>返回草稿</button>
      <button className="primary" disabled={conflicts.some(id => !choices[id])}
        onClick={() => onMerge(merged.sort((a,b) => a.start - b.start))}>应用合并</button>
    </div>
  </Modal>;
}
