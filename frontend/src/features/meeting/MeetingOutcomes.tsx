import { meetingRoles, speakerDisplay } from "../transcript/speakerDisplay";
import type { InterviewSpeakerRoles } from "../../types";
import { currentMinutes } from "../../utils";
import { useState, useRef, useEffect } from "react";
import { api } from "../../api";
import type { Meeting } from "../../types";
import { TodoCard } from "../notes/NotesView";
export default function MeetingOutcomes({
  meeting,
  onRefresh,
  onNotes,
  onSeek,
  toast,
  minutesDirty = false,
  focusRequested = false,
  onFocused,
}: {
  meeting: Meeting;
  focusRequested?: boolean;
  onFocused?: () => void;
  minutesDirty?: boolean;
  onRefresh: () => Promise<void>;
  onNotes: () => void;
  onSeek: (
    time: number,
    track?: import("../../types").Segment["source_track"],
    segmentId?: string,
  ) => void;
  toast: (text: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const details = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (focusRequested && details.current) {
      details.current.open = true;
      details.current.scrollIntoView({ block: "nearest" });
      onFocused?.();
    }
  }, [focusRequested, onFocused]);
  const counts = meeting.flow?.counts;
  const minutes = currentMinutes(meeting);
  return (
    <section className="meeting-outcomes">
      <details ref={details} className="outcomes-panel">
        <summary>
          行动与跟进 ·{" "}
          {meeting.note_todos.filter((t) => t.status === "pending").length}{" "}
          项待完成
        </summary>
        <div className="attention-summary">
          <span>会议关注点 {counts?.meeting || 0} 项已核对</span>
          <button onClick={onNotes}>核对关注点</button>
        </div>
        {meeting.flow?.brief.questions && (
          <details>
            <summary>会前希望确认的问题</summary>
            <p style={{ whiteSpace: "pre-wrap" }}>
              {meeting.flow.brief.questions}
            </p>
            <small>
              请结合纪要和原文核对是否得到回答；不会自动标记为已解决。
            </small>
          </details>
        )}
        {meeting.notes.some(
          (n) =>
            n.note_type === "question" &&
            ["pending", "stale", "deferred"].includes(
              meeting.flow?.attention.find((a) => a.note_id === n.id)?.state ||
                "pending",
            ),
        ) && (
          <details>
            <summary>尚待处理的问题线索</summary>
            {meeting.notes
              .filter(
                (n) =>
                  n.note_type === "question" &&
                  ["pending", "stale", "deferred"].includes(
                    meeting.flow?.attention.find((a) => a.note_id === n.id)
                      ?.state || "pending",
                  ),
              )
              .map((n) => (
                <p key={n.id}>{n.raw_text || "标记了问题时间，待补充"}</p>
              ))}
            <button onClick={onNotes}>核对问题与原声</button>
          </details>
        )}
        {minutes && (
          <section>
            <h4>核对纪要行动项 · {minutes.payload.action_items.length} 项</h4>
            <p>
              这是纪要中的候选内容，核对原文后再加入跟进。已有同内容事项会提示去重。
            </p>
            <fieldset disabled={minutesDirty}>
              {minutesDirty && <p>请先保存纪要，再核对行动项。</p>}
              {minutes.payload.action_items.map(
                (item: import("../../types").MinutesItem, index: number) =>
                  meeting.action_tasks?.[minutes.id]?.[String(index)] ? (
                    <p key={index}>{item.content} · 已关联下方跟进清单</p>
                  ) : (
                    <details
                      key={`${minutes.id}-${index}`}
                      className="candidate-fold"
                    >
                      <summary>{item.content}</summary>
                      <ActionCandidate
                        key={`${minutes.id}-${index}`}
                        meetingId={meeting.id}
                        roles={meetingRoles(meeting)}
                        artifactId={minutes.id}
                        index={index}
                        item={item}
                        sources={meeting.segments.filter((s) =>
                          item.source_segment_ids.includes(s.id),
                        )}
                        onSeek={onSeek}
                        alreadyTracked={meeting.note_todos.some(
                          (t) =>
                            (t.source_artifact_id === minutes.id &&
                              t.source_index === index) ||
                            (t.note_scope === "meeting" &&
                              t.content.trim() === item.content.trim()),
                        )}
                        onRefresh={onRefresh}
                        toast={toast}
                      />
                    </details>
                  ),
              )}
            </fieldset>
          </section>
        )}
        <details open>
          <summary>
            跟进事项 ·{" "}
            {
              (meeting.note_todos || []).filter((t) => t.status === "pending")
                .length
            }{" "}
            项待完成
          </summary>
          {!meeting.note_todos?.length && (
            <p>
              暂无已确认的跟进事项。可在关注点核对后“转为待办”；AI
              纪要中的行动项仍需人工核对。
            </p>
          )}
          <fieldset disabled={busy}>
            {(meeting.note_todos || []).map((todo) => (
              <div key={todo.id}>
                <TodoCard
                  todo={todo}
                  onSave={async (value) => {
                    setBusy(true);
                    try {
                      await api.updateNoteTodo(meeting.id, todo.id, value);
                      await onRefresh();
                    } catch (e) {
                      toast((e as Error).message);
                    } finally {
                      setBusy(false);
                    }
                  }}
                />
                {todo.carried && (
                  <button
                    disabled={busy}
                    onClick={async () => {
                      setBusy(true);
                      try {
                        await api.unlinkTask(meeting.id, todo.id);
                        await onRefresh();
                      } catch (e) {
                        toast((e as Error).message);
                      } finally {
                        setBusy(false);
                      }
                    }}
                  >
                    移出本次会议
                  </button>
                )}
              </div>
            ))}
          </fieldset>
        </details>
      </details>
    </section>
  );
}

function ActionCandidate({
  roles,
  meetingId,
  artifactId,
  index,
  item,
  sources,
  onSeek,
  alreadyTracked,
  onRefresh,
  toast,
}: {
  roles?: InterviewSpeakerRoles | null;
  meetingId: string;
  artifactId: string;
  index: number;
  item: import("../../types").MinutesItem;
  sources: import("../../types").Segment[];
  onSeek: (
    time: number,
    track?: import("../../types").Segment["source_track"],
    segmentId?: string,
  ) => void;
  alreadyTracked: boolean;
  onRefresh: () => Promise<void>;
  toast: (text: string) => void;
}) {
  const [content, setContent] = useState(item.content),
    [owner, setOwner] = useState(item.owner || ""),
    [due, setDue] = useState(item.due_date || ""),
    [confirmed, setConfirmed] = useState(false),
    [busy, setBusy] = useState(false);
  return (
    <article className="action-candidate">
      <h4>行动项 {index + 1} · 核对后加入跟进</h4>
      <details>
        <summary>核对原文依据 · {sources.length} 条</summary>
        {sources.map((source) => (
          <article key={source.id}>
            <button
              onClick={() =>
                onSeek(
                  source.start,
                  source.source_track ?? undefined,
                  source.id,
                )
              }
            >
              回听 {source.start.toFixed(0)} 秒
            </button>
            <p>
              {speakerDisplay(source, roles).primary}：{source.text}
            </p>
          </article>
        ))}
      </details>
      <label>
        事项
        <textarea
          aria-label={`跟进事项 ${index + 1}`}
          value={content}
          maxLength={2000}
          onChange={(e) => {
            setContent(e.target.value);
            setConfirmed(false);
          }}
        />
      </label>
      <label>
        负责人
        <input
          value={owner}
          maxLength={200}
          placeholder="未明确可留空"
          onChange={(e) => {
            setOwner(e.target.value);
            setConfirmed(false);
          }}
        />
      </label>
      <label>
        期限
        <input
          value={due}
          maxLength={200}
          placeholder="未明确可留空"
          onChange={(e) => {
            setDue(e.target.value);
            setConfirmed(false);
          }}
        />
      </label>
      <label>
        <input
          type="checkbox"
          checked={confirmed}
          onChange={(e) => setConfirmed(e.target.checked)}
        />
        我已核对行动项及原文，确认负责人和期限的填写。
      </label>
      <button
        disabled={busy || !confirmed || !content.trim()}
        onClick={() => {
          setBusy(true);
          void api
            .trackMinutesAction(meetingId, artifactId, index, {
              content,
              owner,
              due_date: due,
              confirmed,
            })
            .then(async (result) => {
              await onRefresh();
              toast(
                result.reused
                  ? "已有同内容的跟进项，未重复添加。"
                  : "已加入本次会议跟进，不会自动通知任何人。",
              );
            })
            .catch((e) => toast(e.message))
            .finally(() => setBusy(false));
        }}
      >
        {alreadyTracked ? "关联已有跟进" : "加入跟进"}
      </button>
    </article>
  );
}
