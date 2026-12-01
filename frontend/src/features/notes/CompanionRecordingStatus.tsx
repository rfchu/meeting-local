import { useQuery } from "@tanstack/react-query";
import { api } from "../../api";
import { clock } from "../../utils";
import Modal from "../../components/Modal";
import { recordingStatus } from "./recordingStatus";

export const companionRecording = (hash: string) =>
  /^#companion-recording=([0-9a-f]{32})$/.exec(hash)?.[1];

export default function CompanionRecordingStatus({
  id,
  onClose,
  onMeeting,
  onNativeRecording,
}: {
  id: string;
  onClose: () => void;
  onNativeRecording?: (id: string) => void;
  onMeeting?: (id: string) => void;
}) {
  const query = useQuery({
    queryKey: ["companion-recording", id],
    queryFn: ({ signal }) => api.recordingHealth(id, signal),
    retry: false,
    refetchInterval: 3000,
    gcTime: 0,
  });
  const runtime = query.data?.runtime;
  const verified = !query.isError && runtime?.identity?.recording_id === id;
  const view = verified ? recordingStatus(runtime, "", false) : undefined;
  const meeting = verified ? runtime?.identity?.meeting_id : undefined;
  const nativeActive =
    verified &&
    !meeting &&
    query.data?.source === "native" &&
    ["recording", "paused", "starting"].includes(runtime?.phase || "");
  const caption = useQuery({
    queryKey: ["companion-caption", id],
    queryFn: ({ signal }) => api.recordingCaption(id, signal),
    enabled: nativeActive,
    retry: false,
    refetchInterval: 3000,
    gcTime: 0,
  });
  const live = nativeActive && !caption.isError && caption.data?.snapshot.recording_id === id
    ? caption.data.snapshot : undefined;
  const canRecover = live?.can_recover_control;
  return (
    <Modal className="small-dialog" ariaLabel="本场录音状态" onClose={onClose}>
      <h2>本场录音状态</h2>
      <p>会话 {id.slice(0, 8)}</p>
      {view ? (
        <>
          <p role="status">
            <strong>{view.label}</strong>
          </p>
          <p>
            {[view.input, view.storage, view.asr].filter(Boolean).join(" · ")}
          </p>
          {view.savedPosition && <p>{view.savedPosition}</p>}
          {!meeting && query.data?.source === "browser" && (
            <p>如需操作浏览器录音，请回到开始录音的原标签页。</p>
          )}
        </>
      ) : (
        <p role="status">
          {query.isPending
            ? "正在核对本场录音…"
            : "暂时无法核对本场录音，未切换到其他会话。"}
        </p>
      )}
      {live && (
        <section aria-label="当前录音字幕">
          <h3>实时文字 {live.duration_seconds != null && clock(live.duration_seconds)}</h3>
          {live.lines.map((line, index) => <p key={index}>{line}</p>)}
          {live.drafts?.map((draft, index) => <p key={index}>{draft.text}</p>)}
          {!live.lines.length && !live.drafts?.length && <p>暂无实时文字</p>}
        </section>
      )}
      {nativeActive && caption.isError && <p role="status">实时文字暂时无法读取，正在重试。</p>}
      {canRecover && onNativeRecording && (
        <button onClick={() => onNativeRecording(id)}>恢复本场录音控制</button>
      )}
      {meeting && onMeeting && (
        <button onClick={() => onMeeting(meeting)}>打开本场会议</button>
      )}
      {query.isError && (
        <button onClick={() => void query.refetch()}>重新核对</button>
      )}
      <button onClick={onClose}>关闭</button>
    </Modal>
  );
}
