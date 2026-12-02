import { meetingRoles, speakerDisplay } from "../transcript/speakerDisplay";
import type { Environment, Meeting } from "../../types";
import { download } from "../../api";
import { resolveAnalysisStaleNotice } from "../minutes/presentation";
import {
  clock,
  currentAnalysis,
  isRunning,
  latestAnalysis,
  latestJob,
} from "../../utils";

const labels = {
  summary: "会议概述",
  key_points: "关键讨论",
  decisions: "已定事项",
  action_items: "待办事项",
  open_questions: "待确认问题",
} as const;

interface Props {
  meeting: Meeting;
  environment?: Environment;
  model: string;
  onGenerate: () => void;
  onCompose: () => void;
  onKeepQuestion: (artifact: string, index: number) => void;
  composing: boolean;
  onConfigure: () => void;
  onJobAction: (id: string, action: "cancel" | "retry") => void;
  onSeek: (
    time: number,
    track?: import("../../types").Segment["source_track"],
  ) => void;
  transcriptDirty: boolean;
}

export default function AnalysisView({
  meeting,
  environment,
  model,
  onGenerate,
  onCompose,
  onKeepQuestion,
  composing,
  onConfigure,
  onJobAction,
  onSeek,
  transcriptDirty,
}: Props) {
  const job = latestJob(meeting, "analysis"),
    running = isRunning(job),
    current = currentAnalysis(meeting),
    artifact = current || latestAnalysis(meeting);
  const profile = environment?.analysis.profiles.find(
    (item) => item.id === model,
  );
  const staleNotice = resolveAnalysisStaleNotice({
    artifact,
    meetingRevision: meeting.revision,
    transcriptDirty,
  });
  const canGenerateAnalysis = Boolean(
    meeting.revision && model && environment?.analysis.ready && !running,
  );
  const byId = new Map(meeting.segments.map((item) => [item.id, item]));
  const showJobCard =
    !!job && (running || ["failed", "cancelled"].includes(job.state));
  const review = artifact?.payload.decision_review;
  return (
    <div id="analysisView">
      <div className="analysis-top">
        <p className="analysis-subtitle muted">
          核对决定的成立条件、尚未解决的分歧，以及下一步值得追问的问题。
        </p>
        <div className="analysis-toolbar">
          <button
            className="primary"
            disabled={!canGenerateAnalysis || transcriptDirty}
            onClick={onGenerate}
          >
            {running ? "正在复盘…" : current ? "重新复盘" : "开始复盘"}
          </button>
          <button
            disabled={!current || transcriptDirty || composing || running}
            onClick={onCompose}
          >
            用这份分析生成纪要草稿
          </button>
          <button className="text-btn" onClick={onConfigure}>
            {profile?.name || model || "配置分析模型"} · 运行与模型管理
          </button>
          <select
            disabled={!current || transcriptDirty}
            id="analysisExport"
            aria-label="导出会议分析"
            value=""
            onChange={(e) => {
              if (e.target.value)
                download(
                  `/meetings/${meeting.id}/analysis/export/${e.target.value}`,
                );
            }}
          >
            <option value="">导出分析 ↓</option>
            <option value="md">Markdown</option>
            <option value="json">结构化 JSON</option>
          </select>
        </div>
      </div>
      {showJobCard && job && (
        <div id="analysisJob">
          <div className="job-head">
            <span>{job.stage}</span>
            <button
              className="text-btn"
              onClick={() => onJobAction(job.id, running ? "cancel" : "retry")}
            >
              {running ? "取消任务" : "从检查点重试"}
            </button>
          </div>
          <progress max={1} value={job.progress} />
          {job.error ? <pre id="analysisError">{job.error}</pre> : null}
        </div>
      )}
      {staleNotice && (
        <div className="analysis-notice stale-compact-notice" role="status">
          <span className="stale-notice-text">{staleNotice.message}</span>
          <button
            type="button"
            className="notice-action-btn stale-regen-btn"
            disabled={!canGenerateAnalysis || transcriptDirty}
            onClick={onGenerate}
          >
            {running ? "正在生成…" : staleNotice.actionLabel}
          </button>
        </div>
      )}
      {!artifact ? (
        <div className="analysis-empty-dashboard">
          <div className="analysis-empty-card">
            <h3>哪些事项还差一次确认？</h3>
            <p>{!meeting.revision ? "完成转写后即可复盘。" : !environment?.analysis.ready ? "请先在运行管理中配置分析模型。" : "按需检查本场文字稿；发现影响执行的问题时，列出依据、可能影响和建议追问。"}</p>
          </div>
        </div>
      ) : (
        <div className="analysis-sections">
          <div className="analysis-meta">
            基于文字稿 v{artifact.revision} ·{" "}
            {String(artifact.provenance?.model || "本地模型")}
          </div>
          {review && <section aria-label="决策与执行复盘">
            <p className="muted">原文复核 {review.source_count} / {review.total_segments} 段{review.source_count < review.total_segments && " · 按讨论线索选段核查"}</p>
            {!review.findings.length && <p>{review.unverified ? "模型提出的问题未能核实原话，本次没有可展示的发现。" : "在已复核的原文中，没有发现需要追问的执行缺口。"}</p>}
            {review.findings.map((item, index) => <article className="analysis-section" key={index}>
              <h3>{item.question}</h3>
              <details><summary>为什么值得追问</summary>
                <p><strong>AI 判断 · 待核对　</strong>{item.issue}</p>
                <p><strong>可能影响　</strong>{item.implication}</p>
              </details>
              <button className="text-btn" disabled={!current || transcriptDirty || meeting.notes.some(note => note.client_id === `review-${artifact.id}-${index}`)}
                onClick={() => onKeepQuestion(artifact.id,index)}>
                {meeting.notes.some(note => note.client_id === `review-${artifact.id}-${index}`) ? "已存入我的简记" : "将追问存入我的简记"}
              </button>
              {item.evidence.map((ref, n) => {
                const segment = byId.get(ref.segment_id);
                return <p key={n}>{segment && current && !transcriptDirty &&
                  <button className="citation" onClick={() => onSeek(segment.start, segment.source_track)}>{clock(segment.start)}</button>} 「{ref.quote}」</p>;
              })}
            </article>)}
            {!!review.findings.length && !!review.unverified && <p className="muted">{review.unverified} 条发现未通过原话核验。</p>}
          </section>}
          <details open={review ? undefined : true}>
            <summary>{review ? "查看会议摘要与事项" : "已保存的会议分析"}</summary>
          {Object.entries(labels).map(([key, label]) => (
            <section className="analysis-section" key={key}>
              <h3>{label}</h3>
              {(artifact.payload[key as keyof typeof labels] || []).length ===
                0 && <p className="analysis-empty">无明确内容</p>}
              {(artifact.payload[key as keyof typeof labels] || []).map(
                (item, index) => (
                  <article className="analysis-item" key={index}>
                    <p>{item.content}</p>
                    {(item.owner || item.due_date) && (
                      <div className="analysis-meta">
                        {item.owner && `负责人：${item.owner}`}
                        {item.owner && item.due_date && " · "}
                        {item.due_date && `截止：${item.due_date}`}
                      </div>
                    )}
                    <div className="citations">
                      {item.source_segment_ids
                        .map((id) => byId.get(id))
                        .filter(Boolean)
                        .map((segment) => (
                          <button
                            key={segment!.id}
                            className="citation"
                            disabled={!current || transcriptDirty}
                            title={`${speakerDisplay(segment!, meetingRoles(meeting)).primary}：${segment!.text}`}
                            onClick={() =>
                              onSeek(segment!.start, segment!.source_track)
                            }
                          >
                            {clock(segment!.start)}
                          </button>
                        ))}
                    </div>
                  </article>
                ),
              )}
            </section>
          ))}
          </details>
        </div>
      )}
    </div>
  );
}
