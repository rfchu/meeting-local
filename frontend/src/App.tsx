import { onWorkspaceResume, watchWorkspaceBuild } from "./workspaceFreshness";
import { rememberCandidateTrack } from "./features/minutes/interviewTracks";
import type { InterviewTrackChoice } from "./types";
import ActionMenu from "./components/ActionMenu";
import MeetingLibrary from "./features/meeting/MeetingLibrary";
import RuntimeManagement from "./features/management/RuntimeManagement";
import OverviewArchiveButton from "./features/overview/OverviewArchiveButton";
import SampleMeetingDialog from "./features/onboarding/SampleMeetingDialog";
import { recordingRecoveryCount } from "./features/notes/recordingInventory";
import MinutesDeliveryPanel from "./features/minutes/MinutesDeliveryPanel";
import ReviewSourcePane, {
  type ReviewFocusTarget,
} from "./features/meeting/ReviewSourcePane";
import {
  browserMeetingStorage,
  readMeetingView,
  resolveMeetingView,
  saveMeetingView,
  lastMeeting,
  rememberMeeting,
  type MeetingView,
} from "./preferences/meetingView";
import { minutesAdoptionBlockReason } from "./features/minutes/presentation";
import {
  readMinutesOptions,
  meetingTemplate,
  persistMinutesOptions,
  type MinutesOptions,
} from "./features/minutes/composition";
import { useModelChoice } from "./preferences/useModelChoice";
import FollowupsDialog from "./features/meeting/FollowupsDialog";
import ChineseMeetingRecord from "./features/meeting/ChineseMeetingRecord";
import MeetingPreparation from "./features/meeting/MeetingPreparation";
import MeetingOutcomes from "./features/meeting/MeetingOutcomes";
import {
  transcriptionOptions,
  type CompletionMode,
} from "./features/notes/recordingPreferences";
import { useCallback, useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, APIError, cloudConfirmation, download } from "./api";
import type {
  Meeting,
  Artifact,
  ReviewStep,
  MeetingMinutes,
  MinutesTemplate,
  MinutesStyle,
  Segment,
  SourceTrack,
  Workspace,
  TranscriptionLanguage,
} from "./types";
import {
  clone,
  clock,
  currentAnalysis,
  engineLabel,
  isRunning,
  latestJob,
  latestMinutes,
  revisionLabel,
} from "./utils";
import Sidebar from "./components/Sidebar";
import Workflow from "./components/Workflow";
import { currentHandoff, handoffWorkspace } from "./components/handoff";
import Player from "./components/Player";
import { AppModals } from "./components/AppModals";
import Modal from "./components/Modal";
import { IconClipboard, IconLock, IconPin } from "./styles/icons";
import TranscriptConflict from "./features/transcript/TranscriptConflict";
import TranscriptView from "./features/transcript/TranscriptView";
import AnalysisView from "./features/analysis/AnalysisView";
import MinutesView from "./features/minutes/MinutesView";
import NotesView from "./features/notes/NotesView";
import { UnifiedTimeline } from "./features/copilot/UnifiedTimeline";
import RecordingDialog from "./features/notes/RecordingDialog";
import { homeRecordingAction } from "./features/notes/homeRecordingAction";
import { recoveryInventorySnapshot } from "./features/notes/recordingBuffer";
import type { SearchHit } from "./features/SearchDialog";
import { UNIFIED_MANAGEMENT_LABEL, useAppShell } from "./shell/useAppShell";

export default function App({
  browserWorkspace = false,
}: { browserWorkspace?: boolean } = {}) {
  const shell = useAppShell({ browserWorkspace });
  const searchOpen = shell.modal?.kind === "search";
  const renameOpen = shell.modal?.kind === "rename";
  const retranscribeOpen = shell.modal?.kind === "retranscribe";
  const prepareOpen = shell.modal?.kind === "prepare";
  const notesModalOpen = shell.modal?.kind === "notes";
  const previewOpen = shell.modal?.kind === "preview";
  const compareIds = shell.modal?.kind === "compare" ? shell.modal.ids : null;
  const companionId =
    shell.modal?.kind === "companion" ? shell.modal.id : undefined;
  const client = useQueryClient();
  const listQuery = useQuery({
    queryKey: ["meetings"],
    queryFn: api.meetings,
    refetchInterval: (query) => query.state.data?.some((m) => m.job && ["running", "queued"].includes(m.job.state)) ? 2500 : 15000,
  });
  const envQuery = useQuery({
    queryKey: ["environment"],
    queryFn: api.environment,
    refetchInterval: 15000,
  });
  const templatesQuery = useQuery({
    queryKey: ["minutes-templates"],
    queryFn: api.minutesTemplates,
  });
  const [meeting, setMeeting] = useState<Meeting | null>(null),
    [workspace, setWorkspace] = useState<Workspace>("minutes");
  const [sessionExpired, setSessionExpired] = useState(false);
  useEffect(() => {
    if (!browserWorkspace) return;
    const checkSession = async () => {
      try {
        const res = await fetch("/api/runtime/workspace-mode");
        if (res.ok) {
          const data = (await res.json()) as { mode: string };
          setSessionExpired(data.mode !== "browser");
        } else if (res.status === 403) {
          setSessionExpired(true);
        }
      } catch {
        /* network blip */
      }
    };
    const timer = window.setInterval(checkSession, 30_000);
    const unsubscribe = onWorkspaceResume(checkSession);
    return () => { window.clearInterval(timer); unsubscribe(); };
  }, [browserWorkspace]);
  const [actionsFocus, setActionsFocus] = useState(false);
  const [deliveryFocus, setDeliveryFocus] = useState(false);
  const [overviewFocus, setOverviewFocus] = useState(false);
  const [overviewSourceId, setOverviewSourceId] = useState<string>();
  const [noteSourceId, setNoteSourceId] = useState<string>();
  const [transcriptDirty, setTranscriptDirty] = useState(false),
    [savingTranscript, setSavingTranscript] = useState(false);
  const [minutesDraft, setMinutesDraft] = useState<MeetingMinutes | null>(null),
    [minutesDirty, setMinutesDirty] = useState(false),
    [savingMinutes, setSavingMinutes] = useState(false);
  const [minutesOptions, setMinutesOptions] =
    useState<MinutesOptions>(readMinutesOptions);
  useEffect(() => {
    const templates = templatesQuery.data;
    if (
      templates?.length &&
      !templates.some((t) => t.id === minutesOptions.template_id)
    ) {
      const next = { ...minutesOptions, template_id: templates[0].id };
      setMinutesOptions(next);
      persistMinutesOptions(next);
    }
  }, [templatesQuery.data, minutesOptions]);
  const [activeSegment, setActiveSegment] = useState<string>();
  const [playbackRestore, setPlaybackRestore] = useState<MeetingView>({});
  const restoredMeeting = useRef(false);
  const openingMeeting = useRef(0);
  const [restoredSegment, setRestoredSegment] = useState<string>();
  const [selectedMinutesId, setSelectedMinutesId] = useState<string | null>(
    null,
  );
  const selectedMinutesRef = useRef<string | null>(null);
  const minutesDraftRef = useRef<{
    draft: MeetingMinutes | null;
    dirty: boolean;
  }>({ draft: null, dirty: false });
  const minutesSaveTask = useRef<Promise<
    Artifact<MeetingMinutes> | undefined
  > | null>(null);
  const [showCitations, setShowCitations] = useState(false);
  const changeMinutesOptions = (value: MinutesOptions) => {
    setMinutesOptions(value);
    persistMinutesOptions(value, meeting?.id);
  };
  const displayMinutes = (artifact: Artifact<MeetingMinutes> | null) => {
    selectedMinutesRef.current = artifact?.id || null;
    setSelectedMinutesId(artifact?.id || null);
    minutesDraftRef.current = {
      draft: artifact ? clone(artifact.payload) : null,
      dirty: false,
    };
    setMinutesDraft(minutesDraftRef.current.draft);
    setMinutesDirty(false);
  };
  const [analysisModel] = useModelChoice("analysis", meeting?.id),
    [minutesModel, setMinutesModel] = useModelChoice("minutes", meeting?.id),
    [generating, setGenerating] = useState(false);
  const [uploading, setUploading] = useState(false),
    [toastText, setToastText] = useState("");
  const recoveryQuery = useQuery({
    queryKey: ["recording-recoveries"],
    queryFn: recoveryInventorySnapshot,
    refetchInterval: 30000,
    enabled: !browserWorkspace && !shell.recordingLocked,
  });
  const homeAction = homeRecordingAction(recoveryQuery.data);
  const openHomeRecording = () => {
    switch (homeAction.kind) {
      case "start": return shell.openRecording();
      case "resume": return shell.openModal({ kind: "companion", id: homeAction.id });
      case "recover": return shell.openManagement("recovery");
      case "inspect": return shell.openManagement("overview");
      case "loading": return;
    }
  };
  const [transcriptionLanguage, setTranscriptionLanguage] =
    useState<TranscriptionLanguage>("auto");
  const japaneseTranscription = transcriptionLanguage === "ja";
  useEffect(() => {
    if (meeting)
      setTranscriptionLanguage(
        meeting.flow?.brief.source_language ||
          (meeting.revision ? "zh" : "auto"),
      );
  }, [meeting?.id, meeting?.flow?.brief.source_language]);
  const [reviewFocus, setReviewFocus] = useState<ReviewFocusTarget | null>(
    null,
  );
  const [reviewFocusVersion, setReviewFocusVersion] = useState(0);
  const recordingLeaveGuardRef = useRef<(() => Promise<boolean>) | null>(null);
  const [reviewSourceOpen, setReviewSourceOpen] = useState(false);
  const [reviewBusy, setReviewBusy] = useState(false);
  const [searchTarget, setSearchTarget] = useState<SearchHit | null>(null);
  const [engine, setEngine] = useModelChoice("transcription", meeting?.id),
    [diarization, setDiarization] = useState(false),
    [numSpeakers, setNumSpeakers] = useState(0);
  const transcriptionEngine = japaneseTranscription ? "qwen" : engine;
  const pausePlaybackRef = useRef<(() => void) | null>(null);
  const seekRef = useRef<
      | ((time: number, track?: import("./types").SourceTrack | null) => void)
      | null
    >(null),
    toastTimer = useRef<number | undefined>(undefined),
    meetingRef = useRef<Meeting | null>(null);
  const editBase = useRef<Segment[] | null>(null);
  const saveInFlight = useRef<Promise<{ id: string; revision: number }> | null>(null);
  const [saveIssue, setSaveIssue] = useState<"conflict" | "retry" | null>(null);
  const [mergeTarget, setMergeTarget] = useState<Meeting | null>(null);
  const transcriptGeneration = useRef(0),
    minutesGeneration = useRef(0);
  meetingRef.current = meeting;
  const canSwitchBuild = shell.route.kind === "meeting" && !shell.modal && !shell.recordingLocked
    && !sessionExpired && !uploading && !generating && !reviewBusy && !saveIssue && !mergeTarget
    && !transcriptDirty && !minutesDirty && !savingTranscript && !savingMinutes;
  useEffect(() => {
    if (!canSwitchBuild) return;
    return watchWorkspaceBuild(() =>
      !editBase.current && !saveInFlight.current && !minutesDraftRef.current.dirty && !minutesSaveTask.current
      && !document.querySelector('dialog[open], [role="dialog"], [data-pending-edit="true"], [aria-modal="true"]')
      && !document.activeElement?.matches('input, textarea, select, [contenteditable="true"]')
      && !Array.from(document.querySelectorAll("audio, video")).some(el => !(el as HTMLMediaElement).paused)
    );
  }, [canSwitchBuild]);
  useEffect(() => onWorkspaceResume(() => {
    for (const key of ["meetings", "environment", "recording-recoveries"]) {
      void client.refetchQueries({ queryKey: [key], type: "active" }, { cancelRefetch: false });
    }
  }), [client]);
  const toast = useCallback((text: string) => {
    setToastText(text);
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToastText(""), 5000);
  }, []);

  useEffect(() => {
    const failed = (event: Event) =>
      toast(
        "本场模型选择已保留，但未同步到后端：" +
          (event as CustomEvent<string>).detail,
      );
    window.addEventListener("tingji-model-preference-error", failed);
    return () =>
      window.removeEventListener("tingji-model-preference-error", failed);
  }, [toast]);
  useEffect(() => {
    const env = envQuery.data;
    if (!env) return;
    if (env.diarization_ready && !meeting) setDiarization(true);
  }, [envQuery.data, meeting, analysisModel, minutesModel, engine]);
  useEffect(() => {
    const handler = (event: BeforeUnloadEvent) => {
      if (transcriptDirty || savingTranscript || minutesDirty || savingMinutes)
        event.preventDefault();
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [transcriptDirty, savingTranscript, minutesDirty, savingMinutes]);

  useEffect(() => {
    if (!searchTarget || meeting?.id !== searchTarget.meeting_id) return;
    setRestoredSegment(undefined);
    const timer = window.setTimeout(() => {
      const anchor = meetingRef.current?.segments.find(
        (segment) => segment.id === searchTarget.source_segment_ids[0],
      );
      const start = anchor?.start ?? searchTarget.start;
      if (start !== null) seekRef.current?.(start, anchor?.source_track);
      const row = anchor && document.querySelector<HTMLElement>(
        `.transcript-card[data-id="${CSS.escape(anchor.id)}"]`,
      );
      (row ?? document.getElementById("current-meeting-heading"))?.focus({ preventScroll: true });
      setSearchTarget(null);
    }, 100);
    return () => window.clearTimeout(timer);
  }, [searchTarget, meeting?.id]);

  useEffect(() => {
    if (!restoredSegment || workspace !== "transcript") return;
    const timer = window.setTimeout(() => setRestoredSegment(undefined), 400);
    return () => window.clearTimeout(timer);
  }, [restoredSegment, workspace]);

  const [qualityReviewRequest, setQualityReviewRequest] = useState<{
    id: string;
    nonce: number;
    view: "pending" | "all" | "gaps";
  }>({
    id: "",
    nonce: 0,
    view: "pending",
  });
  const navigateReview = (step: ReviewStep) => {
    if (step === "notes") {
      shell.openModal({ kind: "notes" });
      setWorkspace("minutes");
    } else {
      setWorkspace(step === "speakers" ? "transcript" : step);
    }
    window.requestAnimationFrame(() =>
      document
        .getElementById("meeting-workspace")
        ?.scrollIntoView({ behavior: "smooth", block: "start" }),
    );
    if (step === "speakers")
      toast("可在文字稿上方管理发言人，或运行 AI 校对后逐项确认");
  };
  const confirmReview = async (
    step: ReviewStep,
    decision: "confirmed" | "skipped" | "reset",
  ) => {
    const target = meetingRef.current;
    if (
      !target ||
      reviewBusy ||
      transcriptDirty ||
      (step === "minutes" && minutesDirty)
    )
      return;
    const checkpoint = target.review?.steps[step];
    if (!checkpoint) return;
    setReviewBusy(true);
    try {
      const review =
        decision === "reset"
          ? await api.resetReview(target.id, step)
          : await api.confirmReview(
              target.id,
              step,
              checkpoint.fingerprint,
              decision,
            );
      setMeeting((old) => (old?.id === target.id ? { ...old, review } : old));
      toast(decision === "reset" ? "已撤回核对记录" : "核对进度已保存");
    } catch (error) {
      toast((error as Error).message);
      const fresh = await api.meeting(target.id).catch(() => null);
      if (fresh)
        setMeeting((old) =>
          old?.id === target.id ? { ...old, review: fresh.review } : old,
        );
    } finally {
      setReviewBusy(false);
    }
  };
  const saveTranscript = useCallback(async () => {
    const target = meetingRef.current;
    if (!target) return;
    if (saveInFlight.current) return saveInFlight.current;
    if (!transcriptDirty) return { id: target.id, revision: target.revision };
    if (saveIssue === "conflict") throw new Error("请先对比并合并文字稿");
    const generation = transcriptGeneration.current;
    setSavingTranscript(true);
    const task = (async () => {
      let result;
      try {
        result = await api.saveTranscript(
          target.id,
          target.revision,
          clone(target.segments),
        );
      } catch (error) {
        setSaveIssue(error instanceof APIError && error.status === 409 ? "conflict" : "retry");
        toast(`保存失败：${(error as Error).message}`);
        throw error;
      }
      setMeeting((old) =>
        old?.id === target.id
          ? {
              ...old,
              revision: result.revision,
              revisions: [
                {
                  revision: result.revision,
                  created: new Date().toISOString(),
                  source: "manual",
                },
                ...old.revisions,
              ],
            }
          : old,
      );
      editBase.current = target.segments;
      setSaveIssue(null);
      if (transcriptGeneration.current !== generation) throw new Error("还有正在编辑的文字，请稍候再离开");
      editBase.current = null;
      setTranscriptDirty(false);
      return { id: target.id, revision: result.revision };
    })();
    saveInFlight.current = task;
    try {
      return await task;
    } finally {
      saveInFlight.current = null;
      setSavingTranscript(false);
    }
  }, [saveIssue, toast, transcriptDirty]);
  useEffect(() => {
    if (!transcriptDirty || savingTranscript || saveIssue) return;
    const timer = window.setTimeout(() => void saveTranscript().catch(() => {}), 700);
    return () => window.clearTimeout(timer);
  }, [transcriptDirty, savingTranscript, saveIssue, meeting?.segments, saveTranscript]);

  const saveMinutes = useCallback(
    async function persist(): Promise<Artifact<MeetingMinutes> | undefined> {
      if (minutesSaveTask.current) {
        const saved = await minutesSaveTask.current;
        return minutesDraftRef.current.dirty ? persist() : saved;
      }
      const target = meetingRef.current;
      const snapshot = minutesDraftRef.current;
      if (!target || !snapshot.draft || !snapshot.dirty) return;
      const document = snapshot.draft;
      const generation = minutesGeneration.current;
      setSavingMinutes(true);
      const task = (async () => {
        try {
          const baseId = selectedMinutesRef.current;
          const base = target.artifacts.find((a) => a.id === baseId);
          const source =
            base?.provenance?.source_analysis_id ||
            currentAnalysis(target)?.id ||
            null;
          const artifact = await api.saveMinutes(
            target.id,
            String(source || "") || null,
            clone(document),
            baseId || undefined,
          );
          setMeeting((old) =>
            old?.id === target.id
              ? {
                  ...old,
                  active_minutes_id:
                    old.active_minutes_id === baseId &&
                    !artifact.provenance.draft
                      ? artifact.id
                      : old.active_minutes_id,
                  artifacts: [
                    artifact,
                    ...old.artifacts.filter((a) => a.id !== artifact.id),
                  ],
                }
              : old,
          );
          if (
            meetingRef.current?.id === target.id &&
            selectedMinutesRef.current === baseId
          ) {
            selectedMinutesRef.current = artifact.id;
            setSelectedMinutesId(artifact.id);
          }
          if (minutesGeneration.current === generation) {
            minutesDraftRef.current = {
              ...minutesDraftRef.current,
              dirty: false,
            };
            setMinutesDirty(false);
          }
          return artifact;
        } catch (error) {
          toast(`纪要保存失败：${(error as Error).message}`);
          throw error;
        } finally {
          setSavingMinutes(false);
        }
      })();
      minutesSaveTask.current = task;
      let saved;
      try {
        saved = await task;
      } finally {
        minutesSaveTask.current = null;
      }
      return minutesDraftRef.current.dirty ? persist() : saved;
    },
    [toast],
  );
  useEffect(() => {
    if (!minutesDirty) return;
    const timer = window.setTimeout(
      () => void saveMinutes().catch(() => {}),
      900,
    );
    return () => window.clearTimeout(timer);
  }, [minutesDirty, minutesDraft, saveMinutes]);

  const locateReview = (
    time: number,
    segmentId?: string,
    track?: SourceTrack | null,
  ) => {
    setReviewFocus({ time, segmentId, track });
    setReviewFocusVersion((value) => value + 1);
  };

  const leaveRecordingIfAllowed = async () => {
    if (shell.route.kind !== "recording") return true;
    if (shell.recordingLocked) {
      toast("请先返回录音现场；结束录音后可离开。");
      return false;
    }
    if (!recordingLeaveGuardRef.current) return true;
    return await recordingLeaveGuardRef.current();
  };

  const openMeeting = async (
    id: string,
    { switchRoute = true }: { switchRoute?: boolean } = {},
  ) => {
    if (switchRoute && !(await leaveRecordingIfAllowed())) {
      return null;
    }
    setReviewFocus(null);
    const request = ++openingMeeting.current;
    try {
      await saveTranscript();
      await saveMinutes();
      const value = await api.meeting(id);
      if (request !== openingMeeting.current) return null;
      setMeeting(value);
      setMinutesOptions((old) => ({
        ...old,
        output_language:
          value.flow?.brief.output_language || old.output_language || "zh",
      }));
      setTranscriptionLanguage(
        value.flow?.brief.source_language || (value.revision ? "zh" : "auto"),
      );
      setTranscriptDirty(false);
      const restored = resolveMeetingView(
        value,
        readMeetingView(id, browserMeetingStorage()),
      );
      const artifact = restored.minutes;
      const prepared = value.flow?.brief.interview;
      setMinutesOptions(old => ({ ...old, template_id: meetingTemplate(id, artifact?.payload.template_id,
        !!(prepared?.role || prepared?.candidate || prepared?.speaker_roles || prepared?.questions || prepared?.job_description)) }));
      setPlaybackRestore(restored);
      setRestoredSegment(
        restored.position > 0
          ? value.segments.find(
              (segment) =>
                segment.start <= restored.position &&
                segment.end > restored.position,
            )?.id
          : undefined,
      );
      rememberMeeting(id, browserMeetingStorage());
      displayMinutes(artifact || null);
      if (!artifact && minutesOptions.method === "current")
        setMinutesOptions((old) => ({ ...old, method: "ai" }));
      setShowCitations(artifact?.payload.style === "internal");
      setWorkspace(restored.workspace);

      meetingRef.current = value;
      const job = latestJob(value, "transcription");
      try {
        const config = JSON.parse(job?.config || "{}");
        setDiarization(!!config.diarization);
        setNumSpeakers(config.num_speakers || 0);
      } catch {
        /* Historical jobs do not override the last selected model. */
      }
      if (switchRoute) shell.openMeeting();
      return value;
    } catch (error) {
      toast((error as Error).message);
      return null;
    }
  };

  useEffect(() => {
    if (!listQuery.data || restoredMeeting.current) return;
    restoredMeeting.current = true;
    const id = lastMeeting(browserMeetingStorage());
    if (!meetingRef.current && listQuery.data.some((row) => row.id === id))
      void openMeeting(id, { switchRoute: false });
  }, [listQuery.data]);
  useEffect(() => {
    if (meeting)
      saveMeetingView(
        meeting.id,
        { workspace, minutesId: selectedMinutesId },
        browserMeetingStorage(),
      );
  }, [meeting?.id, workspace, selectedMinutesId]);
  const goHome = async () => {
    if (!(await leaveRecordingIfAllowed())) {
      return;
    }
    if (savingTranscript) {
      toast("文字稿正在保存，请稍候再返回首页");
      return;
    }
    openingMeeting.current++;
    try {
      await saveTranscript();
      await saveMinutes();
      rememberMeeting("", browserMeetingStorage());
      setMeeting(null);
      displayMinutes(null);
      shell.openMeeting();
    } catch {
      /* Preserve unsaved content. */
    }
  };

  const busy = !!meeting?.jobs.some(j => ["running", "queued"].includes(j.state))
    || ["waiting", "running"].includes(meeting?.minutes_generation?.state ?? "");
  useEffect(() => {
    if (!meeting) return;
    let cancelled = false;
    let pending = false;
    let token = "";
    const controller = new AbortController();
    const poll = async () => {
      if (pending || document.hidden) return;
      pending = true;
      try {
        const fresh = await api.pollMeeting(meeting.id, busy ? "" : token, controller.signal);
        if ("unchanged" in fresh) return;
        token = fresh.poll_token;
        if (cancelled || meetingRef.current?.id !== fresh.id) return;
        const generated = latestMinutes(fresh),
          previous = latestMinutes(meetingRef.current);
        if (
          !minutesDraftRef.current.dirty &&
          !minutesSaveTask.current &&
          !minutesDirty &&
          !savingMinutes &&
          meetingRef.current?.id === fresh.id &&
          generated &&
          (!selectedMinutesRef.current ||
            (selectedMinutesRef.current === previous?.id &&
              generated.id !== previous?.id))
        )
          displayMinutes(generated);
        setMeeting((old) => {
          if (!old || old.id !== fresh.id) return old;
          if (fresh.revision < old.revision) return old;
          if (!editBase.current && !transcriptDirty) return fresh;
          return { ...fresh, segments: old.segments, revision: old.revision };
        });
      } catch {
        /* next poll retries */
      }
      finally { pending = false; }
    };
    const interval = window.setInterval(poll, busy ? 2500 : 15000);
    const unsubscribe = onWorkspaceResume(poll);
    return () => { cancelled = true; controller.abort(); window.clearInterval(interval); unsubscribe(); };
  }, [meeting?.id, busy, transcriptDirty, minutesDirty, savingMinutes]);

  const upload = async (file: File) => {
    if (!(await leaveRecordingIfAllowed())) return;
    setUploading(true);
    try {
      toast("正在将录音保存到本机…");
      const value = await api.upload(file);
      await client.invalidateQueries({ queryKey: ["meetings"] });
      if (await openMeeting(value.id)) {
        toast("录音已导入，可以开始转写");
      }
    } catch (error) {
      toast((error as Error).message);
    } finally {
      setUploading(false);
    }
  };
  const completeRecording = async (
    meetingId: string,
    options: {
      mode: CompletionMode;
      engine: "whisper" | "qwen";
      goal?: "transcript" | "minutes";
    },
  ) => {
    setUploading(true);
    let created: Meeting | null = null;
    let reusedHandoff = false;
    const followUpErrors: string[] = [];
    try {
      created = await api.meeting(meetingId);
      try {
        const plan = transcriptionOptions(
          options.mode,
          options.engine,
          engine,
          diarization,
          numSpeakers,
          created.flow?.brief.source_language ?? undefined,
        );
        if (plan) {
          const profile = envQuery.data?.analysis.profiles.find(
            (p) => p.id === minutesModel,
          );
          const requested = options.goal === "minutes";
          const consent =
            !requested ||
            profile?.provider_type !== "cloud" ||
            window.confirm(
              `转写完成后，将文字稿、会议准备及已确认关注点发送到 ${profile.name}（${profile.base_url}）生成纪要。是否同意本次自动处理？`,
            );
          if (requested && !consent)
            followUpErrors.push("未授权云端纪要，本次只生成文字稿");
          const task = await api.transcribe(created.id, {
            ...plan,
            source_language: created.flow?.brief.source_language || "zh",
            recording_handoff: true,
            ...(requested && consent
              ? {
                  minutes_followup: {
                    ...(envQuery.data?.analysis.profiles.length
                      ? { profile_id: minutesModel }
                      : { model: minutesModel }),
                    confirm_cloud: profile?.provider_type === "cloud",
                    expected_provider: profile
                      ? {
                          id: profile.id,
                          base_url: profile.base_url,
                          provider_type: profile.provider_type,
                          model: profile.model,
                        }
                      : undefined,
                    settings: {
                      ...minutesOptions,
                      output_language:
                        created.flow?.brief.output_language ||
                        minutesOptions.output_language ||
                        "zh",
                      method: "ai",
                    },
                  },
                }
              : {}),
          });
          reusedHandoff = !!task.reused;
        }
      } catch (error) {
        throw new Error(
          `会后任务尚未确认，可安全重试：${(error as Error).message}`,
        );
      }
      await client.invalidateQueries({ queryKey: ["meetings"] });
      const opened = await openMeeting(created.id, { switchRoute: false });
      if (!opened)
        throw new Error("本机会议已保存，打开暂未成功，请重试进入会后整理");
      shell.exitRecording();
      const handoffTarget = currentHandoff(opened)?.primary.target;
      if (options.mode === "none") {
        setWorkspace("transcript");
      } else {
        setWorkspace(handoffWorkspace(opened));
        if (handoffTarget === "notes") {
          shell.openModal({ kind: "notes" });
        } else if (handoffTarget === "overview") {
          setOverviewSourceId(undefined);
          setOverviewFocus(true);
        }
      }
      toast(
        reusedHandoff
          ? `已打开会议，沿用首次交接的任务。处理状态可在${UNIFIED_MANAGEMENT_LABEL}查看，失败或取消的任务可在那里重试。`
          : followUpErrors.length
            ? `录音已保存；${followUpErrors.join("；")}`
            : options.mode === "none"
              ? `录音和 ${created.notes.length} 条简记已保存，可稍后转写`
              : `录音和 ${created.notes.length} 条简记已保存，文字稿正在本机生成${options.goal === "minutes" ? "，完成后自动排队纪要" : ""}`,
      );
    } finally {
      setUploading(false);
    }
  };
  const updateSegments = (segments: Segment[]) => {
    editBase.current ??= meetingRef.current?.segments ?? [];
    transcriptGeneration.current++;
    setMeeting((old) => (old ? { ...old, segments } : old));
    setTranscriptDirty(true);
  };
  const startTranscription = async () => {
    if (!meeting) return;
    try {
      await saveTranscript();
      if (
        !japaneseTranscription &&
        meeting.revision &&
        !confirm(
          "重新转写会生成新的模型文稿版本。现有校对稿保留在历史版本中，继续吗？",
        )
      )
        return;
      await api.transcribe(meeting.id, {
        engine: transcriptionEngine,
        source_language: transcriptionLanguage,
        diarization: !japaneseTranscription && diarization,
        num_speakers: japaneseTranscription ? 0 : numSpeakers,
      });
      setMeeting(await api.meeting(meeting.id));
    } catch (error) {
      toast((error as Error).message);
    }
  };
  const jobAction = async (id: string, action: "cancel" | "retry") => {
    try {
      await api.jobAction(
        id,
        action,
        meeting?.jobs.find((job) => job.id === id)?.recorded_retries,
      );
      if (meeting) setMeeting(await api.meeting(meeting.id));
    } catch (error) {
      toast((error as Error).message);
    }
  };
  const generateAnalysis = async () => {
    if (!meeting || !analysisModel) return toast("请先配置分析模型");
    const profiles = envQuery.data?.analysis.profiles || [];
    const profile = profiles.find((item) => item.id === analysisModel);
    if (
      profile?.provider_type === "cloud" &&
      !window.confirm(
        `本场文字稿将发送至 ${profile.name}（${profile.base_url}）生成会议分析。是否继续？`,
      )
    )
      return;
    try {
      await saveTranscript();
      await api.analyze(
        meeting.id,
        profiles.length
          ? { profile_id: analysisModel, ...cloudConfirmation(profile) }
          : { model: analysisModel },
      );
      setWorkspace("analysis");
      setMeeting(await api.meeting(meeting.id));
    } catch (error) {
      toast((error as Error).message);
    }
  };
  const [chineseMinutes, setChineseMinutes] = useState<{
    id: string;
    revision: number;
    profileId: string;
  }>();
  const startMinutes = async (fromAnalysis = false, track?: InterviewTrackChoice) => {
    const target = meetingRef.current;
    if (!target || generating) return;
    const existingRecord = target.artifacts.find(
      (artifact) => artifact.id === selectedMinutesRef.current,
    )?.provenance.chinese_record as { profile_id?: string } | undefined;
    const recordProfile =
      chineseMinutes?.id === target.id &&
      chineseMinutes.revision === target.revision
        ? chineseMinutes.profileId
        : existingRecord?.profile_id;
    const options = {
      ...minutesOptions,
      ...(fromAnalysis
        ? {
            method: "analysis" as const,
            template_id: "general-meeting",
            audience: "internal" as const,
          }
        : {}),
      output_language: fromAnalysis
        ? undefined
        : minutesOptions.output_language ||
          target.flow?.brief.output_language ||
          "zh",
    };
    if (fromAnalysis && (!currentAnalysis(target) || transcriptDirty))
      return toast("请先生成当前文字稿的分析");
    if (
      !minutesModel &&
      !(options.method === "analysis" && currentAnalysis(target))
    )
      return toast("请先选择纪要模型配置");
    const profile = environment?.analysis.profiles.find(
      (p) => p.id === minutesModel,
    );
    if (
      profile?.provider_type === "cloud" &&
      (options.method !== "analysis" || !currentAnalysis(target)) &&
      !window.confirm(
        options.method === "current"
          ? "当前纪要及其原文依据将发送到所选云端模型，是否继续？"
          : "文字稿和本次整理资料将发送到所选云端模型，是否继续？",
      )
    )
      return;
    try {
      const saved = await saveTranscript();
      if (saved?.id !== target.id || meetingRef.current?.id !== target.id) return;
      await saveMinutes();
      if (meetingRef.current?.id !== target.id || editBase.current) return;
      setGenerating(true);
      const response = await api.composeMinutes(target.id, {
        ...options,
        ...(track ? { candidate_track: track, track_revision: saved.revision } : {}),
        expected_analysis_id: fromAnalysis
          ? currentAnalysis(target)?.id
          : undefined,
        chinese_record_profile_id:
          options.method === "ai" ? recordProfile : undefined,
        ...(profile?.provider_type === "cloud" && options.method !== "analysis"
          ? {
              confirm_cloud: true,
              expected_provider: {
                id: profile.id,
                base_url: profile.base_url,
                provider_type: profile.provider_type,
                model: profile.model,
              },
            }
          : {}),
        ...(environment?.analysis.profiles.length
          ? { profile_id: minutesModel }
          : { model: minutesModel }),
        source_minutes_id: selectedMinutesRef.current || undefined,
      });
      if (track) rememberCandidateTrack(track);
      const fresh = await api.meeting(target.id);
      if (meetingRef.current?.id === target.id) {
        setMeeting(fresh);
        if ((fromAnalysis || !selectedMinutesRef.current) && response.artifact)
          displayMinutes(response.artifact);
      }
      toast(
        response.job_id
          ? options.method === "analysis"
            ? "已排队分析，完成后保存纪要草稿"
            : "纪要任务已排队，完成后草稿会自动出现"
          : response.artifact?.id === fresh.active_minutes_id
            ? "会议纪要已生成，可核对编辑后导出"
            : "新草稿已保存；当前采用稿保持不变，可查看、对比后采用",
      );
      if (response.warning) toast(response.warning);
      if (fromAnalysis && meetingRef.current?.id === target.id)
        setWorkspace("minutes");
    } catch (error) {
      toast((error as Error).message);
    } finally {
      setGenerating(false);
    }
  };
  const selectMinutes = async (id: string) => {
    try {
      await saveMinutes();
      const target = meetingRef.current;
      if (!target) return;
      const artifact = target.artifacts.find((a) => a.id === id) as
        Artifact<MeetingMinutes> | undefined;
      if (artifact) displayMinutes(artifact);
    } catch {
      /* Keep the unsaved version visible. */
    }
  };
  const compareMinutes = async (left: string, right: string) => {
    try {
      const displayed = selectedMinutesRef.current;
      const saved = await saveMinutes();
      shell.openModal({
        kind: "compare",
        ids: [
          left === displayed && saved ? saved.id : left,
          right === displayed && saved ? saved.id : right,
        ],
      });
    } catch {
      /* Saving already reported the error. */
    }
  };
  const adoptMinutes = async (id = selectedMinutesRef.current) => {
    if (!meeting || !id) return;
    try {
      const displayed = selectedMinutesRef.current === id;
      const saved = await saveMinutes();
      const aid = displayed && saved ? saved.id : id;
      await api.adoptMinutes(meeting.id, aid);
      const fresh = await api.meeting(meeting.id);
      setMeeting(fresh);
      const adopted = fresh.artifacts.find((a) => a.id === aid);
      if (adopted) displayMinutes(adopted as Artifact<MeetingMinutes>);
      shell.closeModal();
      toast("已采用此版本，会议成果与跟进使用该版本；旧版本仍保留");
    } catch (error) {
      toast((error as Error).message);
    }
  };
  const exportMinutes = async (format: "docx" | "pdf" | "md") => {
    await saveMinutes();
    if (meeting && selectedMinutesRef.current)
      download(
        `/meetings/${meeting.id}/minutes/export/${format}?include_citations=${showCitations}&artifact_id=${encodeURIComponent(selectedMinutesRef.current)}`,
      );
  };
  const openMinutesPreview = async () => {
    await saveMinutes();
    shell.openModal({ kind: "preview" });
  };
  const environment = envQuery.data,
    transcriptionJob = latestJob(meeting, "transcription"),
    transcriptionRunning = isRunning(transcriptionJob),
    engineReady = !!environment?.engines.find(
      (item) => item.id === transcriptionEngine,
    )?.ready;
  const candidateArtifacts =
    meeting?.artifacts.filter((item) => item.kind === "transcript_candidate") ||
    [];
  const hasMeetingAudio = Boolean(
    meeting &&
    (meeting.duration > 0 || (meeting.audio_tracks?.length ?? 0) > 0),
  );
  return (
    <>
      <Sidebar
        activeRoute={shell.route.kind}
        recordingLocked={shell.recordingLocked}
        onHome={() => void goHome()}
        onLibrary={() =>
          void (async () => {
            if (await leaveRecordingIfAllowed()) shell.openLibrary();
          })()
        }
        meetings={listQuery.data || []}
        currentId={meeting?.id}
        uploading={uploading}
        onSelect={(id) => void openMeeting(id)}
        onUpload={(file) => void upload(file)}
        onRecord={browserWorkspace ? undefined : openHomeRecording}
        recordLabel={homeAction.label}
        recordPending={homeAction.kind === "loading"}
        onManage={
          browserWorkspace
            ? undefined
            : () =>
                void (async () => {
                  if (await leaveRecordingIfAllowed())
                    shell.openManagement("overview");
                })()
        }
        onSearch={() => shell.openModal({ kind: "search" })}
        browserWorkspace={browserWorkspace}
        onFollowups={() =>
          void (async () => {
            if (!(await leaveRecordingIfAllowed())) return;
            environment?.meeting_flow_ready
              ? shell.openFollowups()
              : toast(
                  "跨会议跟进需在录音和任务结束后更新服务，现有内容已保留。",
                );
          })()
        }
        recoveryCount={recordingRecoveryCount(recoveryQuery.data?.sessions || [])}
      />
      <main>
        {browserWorkspace && sessionExpired && (
          <div className="browser-session-expired-banner" role="alert">
            <div className="session-expired-content">
              <span className="session-expired-icon">
                <IconLock size={16} />
              </span>
              <div>
                <strong>浏览器访问授权已过期</strong>
                <p>
                  为保护会议隐私与安全，访问授权已结束。请在听记 App
                  菜单栏点击「打开浏览器工作台」重新授权，或直接唤醒桌面客户端。
                </p>
              </div>
            </div>
            <div className="session-expired-actions">
              <a href="tingji://open" className="primary-btn-link">
                唤醒听记 App ↗
              </a>
              <button onClick={() => window.location.reload()}>重新检查</button>
            </div>
          </div>
        )}
        {shell.route.kind === "library" && (
          <MeetingLibrary
            meetings={listQuery.data || []}
            currentMeetingId={meeting?.id}
            onDeletedActiveMeeting={() => {
              rememberMeeting("", browserMeetingStorage());
              setMeeting(null);
            }}
            onClose={shell.openMeeting}
            onPrepare={async (id) => {
              if (browserWorkspace)
                return toast("请在听记 App 中准备实时会议。");
              const current = await api.preparation();
              await api.savePreparation({
                ...current,
                previous_meeting_id: id,
              });
              shell.openRecording();
              toast("已关联系列中的最近会议");
            }}
            onOpen={async (id, segmentId) => {
              const opened = await openMeeting(id);
              const segment = opened?.segments.find(
                (item) => item.id === segmentId,
              );
              if (segment) {
                setWorkspace("minutes");
                setReviewSourceOpen(true);
                locateReview(segment.start, segment.id, segment.source_track);
              }
            }}
          />
        )}
        {shell.route.kind === "followups" && (
          <FollowupsDialog
            onClose={shell.openMeeting}
            onOpen={async (id) => {
              await openMeeting(id);
              setWorkspace("minutes");
            }}
          />
        )}
        {!browserWorkspace && shell.route.kind === "management" && (
          <RuntimeManagement
            recoveryCount={recordingRecoveryCount(recoveryQuery.data?.sessions || [])}
            recoveryEngine={engine === "qwen" ? "qwen" : "whisper"}
            onRecoveryComplete={async (id, options) => {
              await completeRecording(id, options);
              void client.invalidateQueries({
                queryKey: ["recording-recoveries"],
              });
            }}
            onRecording={() => shell.openRecording()}
            onSearch={() => {
              shell.closeManagement();
              shell.openModal({ kind: "search" });
            }}
            onOpenMeeting={(id) => {
              if (shell.recordingLocked) {
                toast("请先返回录音现场；结束录音后可打开其他会议。");
                return;
              }
              void openMeeting(id);
            }}
            page={shell.route.page}
            taskFocus={shell.route.taskFocus}
            onPage={(page) => shell.setManagementPage(page)}
            onClose={shell.closeManagement}
            onChanged={() =>
              void client.invalidateQueries({ queryKey: ["environment"] })
            }
            toast={toast}
          />
        )}
        {!browserWorkspace && shell.route.kind === "recording" && (
          <RecordingDialog
            targetRecordingId={shell.route.targetRecordingId}
            environment={environment}
            minutesModel={minutesModel}
            onMinutesModel={setMinutesModel}
            flowReady={environment?.meeting_flow_ready === true}
            meetings={listQuery.data || []}
            engineLabel={engineLabel(engine)}
            engines={environment?.engines || []}
            onPhaseChange={shell.setRecordingPhase}
            leaveGuardRef={recordingLeaveGuardRef}
            onClose={() => {
              shell.exitRecording();
              void client.invalidateQueries({
                queryKey: ["recording-recoveries"],
              });
            }}
            onComplete={completeRecording}
            onModels={() =>
              void (async () => {
                if (await leaveRecordingIfAllowed())
                  shell.openManagement("models");
              })()
            }
            toast={toast}
          />
        )}
        {shell.route.kind === "meeting" &&
          (!meeting ? (
            <Welcome
              onUpload={(file) => void upload(file)}
              onRecord={
                browserWorkspace ? undefined : openHomeRecording
              }
              recordingAction={homeAction}
              onNewRecording={() => shell.openRecording()}
            />
          ) : (
            <section id="detail">
              <header className="meeting-header">
                <div className="meeting-header-top">
                  <div className="meeting-title-group">
                    <h1 id="current-meeting-heading" tabIndex={-1}>{meeting.title}</h1>
                    {meeting.revision ? (
                      <span className="meeting-meta-pill">
                        v{meeting.revision}
                      </span>
                    ) : (
                      <span className="meeting-meta-pill pending">待转写</span>
                    )}
                    <span className="meeting-meta-pill offline">
                      <IconLock size={12} /> 本机离线
                    </span>
                  </div>
                  <div className="meeting-header-actions">
                    <button
                      className="btn-prepare-trigger"
                      onClick={() => shell.openModal({ kind: "prepare" })}
                      title="查看或完善会前议程、目标与参会人"
                    >
                      <IconClipboard size={14} /> 备会背景
                    </button>
                    <button onClick={() => shell.openModal({ kind: "rename" })}>
                      重命名
                    </button>
                    <OverviewArchiveButton
                      openRequested={overviewFocus}
                      focusItemId={overviewSourceId}
                      onOpened={() => setOverviewFocus(false)}
                      key={meeting.id}
                      meeting={meeting}
                      onSeek={(evidence) => {
                        const source = meeting.segments.find(
                          (segment) =>
                            (segment.source_track ?? null) ===
                              (evidence.source_track ?? null) &&
                            segment.start <= evidence.start &&
                            segment.end > evidence.start &&
                            segment.text.includes(evidence.quote),
                        );
                        if (
                          !source &&
                          evidence.source_track &&
                          evidence.range_id &&
                          evidence.segment_index != null
                        )
                          return false;
                        setWorkspace("transcript");
                        if (source) setRestoredSegment(source.id);
                        seekRef.current?.(
                          source?.start ?? evidence.start,
                          evidence.source_track,
                        );
                        return true;
                      }}
                    />
                    <ActionMenu
                      key={meeting.id + ":export"}
                      label="导出文字稿 ↓"
                      actions={(
                        [
                          ["txt", "纯文本 TXT"],
                          ["md", "Markdown"],
                          ["srt", "字幕 SRT"],
                          ["json", "结构化 JSON"],
                        ] as const
                      ).map(([format, label]) => ({
                        label,
                        run: async () => {
                          try {
                            await saveTranscript();
                          } catch {
                            return; // saveTranscript already reports the error.
                          }
                          download(`/meetings/${meeting.id}/export/${format}`);
                        },
                      }))}
                    />
                    <ActionMenu
                      key={meeting.id + ":more"}
                      label="···"
                      accessibleLabel="更多操作"
                      actions={[
                        ...(meeting.revision > 0
                          ? [
                              {
                                label: "重新转写设置…",
                                run: () =>
                                  shell.openModal({ kind: "retranscribe" }),
                              },
                            ]
                          : []),
                        {
                          label: "删除会议",
                          danger: true,
                          run: async () => {
                            if (
                              !confirm(
                                "删除此会议的录音、所有文稿版本和分析结果？此操作无法撤销。",
                              )
                            )
                              return;
                            try {
                              await api.remove(meeting.id);
                              rememberMeeting("", browserMeetingStorage());
                              setMeeting(null);
                              await client.invalidateQueries({
                                queryKey: ["meetings"],
                              });
                            } catch (error) {
                              toast((error as Error).message);
                            }
                          },
                        },
                      ]}
                    />
                  </div>
                </div>
                <div className="meeting-header-sub">
                  <div className="meeting-meta-strip">
                    <span>
                      {meeting.created.slice(0, 16).replace("T", " ")}
                    </span>
                    {meeting.duration ? (
                      <span>· 时长 {clock(meeting.duration)}</span>
                    ) : null}
                    <span>· {meeting.segments.length} 个片段</span>
                    {meeting.revision && transcriptionJob ? (
                      <span>
                        ·{" "}
                        {engineLabel(
                          JSON.parse(transcriptionJob.config || "{}").engine,
                        )}
                      </span>
                    ) : null}
                    <span
                      className="meeting-filename-hint"
                      title={`源音频文件：${meeting.filename}`}
                    >
                      源音频 ⓘ
                    </span>
                  </div>
                  <div className="meeting-workflow-slot">
                    <Workflow
                      meeting={meeting}
                      transcriptDirty={transcriptDirty}
                      minutesDirty={minutesDirty}
                      reviewBusy={reviewBusy}
                      onRecordingReview={() => {
                        setQualityReviewRequest((old) => ({
                          id: meeting.id,
                          nonce: old.nonce + 1,
                          view: meeting.recording_quality?.pending_count
                            ? "pending"
                            : meeting.recording_quality?.gap_count
                              ? "gaps"
                              : "all",
                        }));
                        navigateReview("transcript");
                      }}
                      onSourceLocate={(source) => {
                        if (source.target?.item_id) {
                          setOverviewSourceId(source.target.item_id);
                          setOverviewFocus(true);
                        } else if (source.target?.note_id) {
                          setNoteSourceId(source.target.note_id);
                          locateReview(source.target.start ?? 0);
                          setReviewSourceOpen(true);
                          navigateReview("notes");
                        } else {
                          navigateReview("transcript");
                          setRestoredSegment(source.target?.segment_id);
                        }
                      }}
                      onReview={navigateReview}
                      onConfirm={(step, decision) =>
                        void confirmReview(step, decision)
                      }
                      onTranscribe={() => void startTranscription()}
                      onSave={() => void saveTranscript()}
                      onTasks={(focus) => shell.openManagement("tasks", focus)}
                      onActions={() => {
                        setActionsFocus(true);
                        navigateReview("minutes");
                      }}
                      onOverview={() => {
                        setOverviewSourceId(undefined);
                        setOverviewFocus(true);
                      }}
                      onAnalysis={() => setWorkspace("analysis")}
                      onMinutes={() => navigateReview("minutes")}
                      onDelivery={() => {
                        setDeliveryFocus(true);
                        navigateReview("minutes");
                      }}
                      onPreview={() => void openMinutesPreview()}
                    />
                  </div>
                </div>
              </header>
              {!meeting.revision && (
                <div className="untranscribed-setup-card">
                  <div className="untranscribed-setup-header">
                    <strong>设置转写参数</strong>
                    <p>
                      本次录音尚未生成文字稿，请选择原文语言与识别引擎后开始。
                    </p>
                  </div>
                  <div className="transcription-options-body">
                    <label>
                      原文语言{" "}
                      <select
                        aria-label="转写原文语言"
                        value={transcriptionLanguage}
                        disabled={transcriptionRunning}
                        onChange={(event) =>
                          setTranscriptionLanguage(
                            event.target.value as typeof transcriptionLanguage,
                          )
                        }
                      >
                        <option value="auto">自动识别（中英）</option>
                        <option value="zh">中文</option>
                        <option value="en">英文</option>
                        <option value="ja">日语</option>
                      </select>
                    </label>
                    <label className="engine-field">
                      识别引擎{" "}
                      <select
                        value={transcriptionEngine}
                        disabled={
                          transcriptionRunning || japaneseTranscription
                        }
                        onChange={(e) => setEngine(e.target.value)}
                      >
                        {environment?.engines.map((item) => (
                          <option
                            value={item.id}
                            disabled={!item.ready}
                            key={item.id}
                          >
                            {item.label}
                            {item.ready ? "" : " · 待安装"}
                          </option>
                        )) || (
                          <>
                            <option value="whisper">
                              Whisper large-v3-turbo
                            </option>
                            <option value="qwen">千问 Qwen3-ASR-1.7B</option>
                          </>
                        )}
                      </select>
                    </label>
                    {japaneseTranscription ? (
                      <p className="muted">
                        日语原文按约 30 秒的音频片段定位，可逐段回听和校对。
                        {!engineReady && " 请先安装本机千问模型。"}
                      </p>
                    ) : (
                      <>
                        <label className="check">
                          <input
                            type="checkbox"
                            checked={diarization}
                            disabled={!environment?.diarization_ready}
                            onChange={(e) => setDiarization(e.target.checked)}
                          />{" "}
                          自动区分发言人
                        </label>
                        <select
                          value={numSpeakers}
                          onChange={(e) =>
                            setNumSpeakers(Number(e.target.value))
                          }
                        >
                          {[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((value) => (
                            <option value={value} key={value}>
                              {value ? `${value} 位发言人` : "人数自动估计"}
                            </option>
                          ))}
                        </select>
                      </>
                    )}
                    <button
                      className="primary"
                      disabled={transcriptionRunning || !engineReady}
                      onClick={() => void startTranscription()}
                    >
                      {japaneseTranscription
                        ? "转写日语原文"
                        : "开始转写"}
                    </button>
                  </div>
                </div>
              )}
              {retranscribeOpen && (
                <Modal
                  ariaLabel="重新转写与识别设置"
                  className="retranscribe-dialog"
                  onClose={shell.closeModal}
                >
                  <div className="retranscribe-header">
                    <h3>重新转写与识别设置</h3>
                    <p>
                      重新转写将生成新的文稿版本。当前校对稿将完整保留在历史版本中。
                    </p>
                  </div>
                  <div className="retranscribe-form">
                    <label>
                      原文语言
                      <select
                        aria-label="转写原文语言"
                        value={transcriptionLanguage}
                        disabled={transcriptionRunning}
                        onChange={(event) =>
                          setTranscriptionLanguage(
                            event.target.value as typeof transcriptionLanguage,
                          )
                        }
                      >
                        <option value="auto">自动识别（中英）</option>
                        <option value="zh">中文</option>
                        <option value="en">英文</option>
                        <option value="ja">日语</option>
                      </select>
                    </label>
                    <label className="engine-field">
                      识别引擎
                      <select
                        value={transcriptionEngine}
                        disabled={
                          transcriptionRunning || japaneseTranscription
                        }
                        onChange={(e) => setEngine(e.target.value)}
                      >
                        {environment?.engines.map((item) => (
                          <option
                            value={item.id}
                            disabled={!item.ready}
                            key={item.id}
                          >
                            {item.label}
                            {item.ready ? "" : " · 待安装"}
                          </option>
                        )) || (
                          <>
                            <option value="whisper">
                              Whisper large-v3-turbo
                            </option>
                            <option value="qwen">千问 Qwen3-ASR-1.7B</option>
                          </>
                        )}
                      </select>
                    </label>
                    {japaneseTranscription ? (
                      <p className="muted">
                        日语按音频片段定位。已有文字稿时，结果另存为候选稿。
                      </p>
                    ) : (
                      <div className="diarization-row">
                        <label className="check">
                          <input
                            type="checkbox"
                            checked={diarization}
                            disabled={!environment?.diarization_ready}
                            onChange={(e) => setDiarization(e.target.checked)}
                          />{" "}
                          自动区分发言人
                        </label>
                        <select
                          value={numSpeakers}
                          onChange={(e) =>
                            setNumSpeakers(Number(e.target.value))
                          }
                        >
                          {[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((value) => (
                            <option value={value} key={value}>
                              {value ? `${value} 位发言人` : "人数自动估计"}
                            </option>
                          ))}
                        </select>
                      </div>
                    )}
                  </div>
                  <div className="retranscribe-actions">
                    <button onClick={shell.closeModal}>取消</button>
                    <button
                      className="primary"
                      disabled={transcriptionRunning || !engineReady}
                      onClick={async () => {
                        shell.closeModal();
                        await startTranscription();
                      }}
                    >
                      {japaneseTranscription
                        ? "转写日语原文"
                        : "确认重新转写"}
                    </button>
                  </div>
                </Modal>
              )}
              {prepareOpen && (
                <Modal
                  ariaLabel="本次会议准备与背景"
                  className="preparation-dialog"
                  onClose={shell.closeModal}
                >
                  <div className="preparation-dialog-header">
                    <h3>
                      <IconClipboard size={16} /> 本次会议准备与背景
                    </h3>
                    <p>
                      核对会前目标、议程与参会人。修改后自动同步至会议资料。
                    </p>
                  </div>
                  <MeetingPreparation
                    key={meeting.id}
                    meeting={meeting}
                    meetings={listQuery.data || []}
                    onRefresh={async () => {
                      setMeeting(await api.meeting(meeting.id));
                    }}
                    onOpen={(id) => {
                      shell.closeModal();
                      void openMeeting(id);
                    }}
                    toast={toast}
                  />
                </Modal>
              )}
              {notesModalOpen && (
                <Modal
                  ariaLabel="会议关注点与会中速记"
                  className="preparation-dialog"
                  onClose={shell.closeModal}
                >
                  <div className="preparation-dialog-header">
                    <h3>
                      <IconPin size={16} /> 会议关注点与会中速记
                    </h3>
                    <p>
                      核对会中标记的重点、问题与待办，可关联至会议纪要与跟进项。
                    </p>
                  </div>
                  <NotesView
                    key={meeting.id}
                    inlineReview
                    onConfigureModel={() => shell.openManagement("models")}
                    focusNoteId={noteSourceId}
                    onNoteFocused={() => setNoteSourceId(undefined)}
                    onLocate={(time) => {
                      locateReview(time);
                      setReviewSourceOpen(true);
                    }}
                    meeting={meeting}
                    onRefresh={async () => {
                      const fresh = await api.meeting(meeting.id);
                      setMeeting(fresh);
                      if (!minutesDirty) {
                        const artifact = latestMinutes(fresh);
                        displayMinutes(artifact || null);
                      }
                    }}
                    minutesDirty={minutesDirty}
                    onMinutes={() => {
                      shell.closeModal();
                      setWorkspace("minutes");
                    }}
                    onPause={() => pausePlaybackRef.current?.()}
                    onSeek={(time) => {
                      locateReview(time);
                      seekRef.current?.(time);
                    }}
                    toast={toast}
                  />
                </Modal>
              )}
              {transcriptionJob &&
                (transcriptionRunning ||
                  ["failed", "cancelled"].includes(transcriptionJob.state)) && (
                  <div id="jobBox">
                    <div className="job-head">
                      <span>
                        {engineLabel(
                          JSON.parse(transcriptionJob.config || "{}").engine,
                        )}{" "}
                        · {transcriptionJob.stage}
                      </span>
                      <button
                        className="text-btn"
                        onClick={() =>
                          void jobAction(
                            transcriptionJob.id,
                            transcriptionRunning ? "cancel" : "retry",
                          )
                        }
                      >
                        {transcriptionRunning ? "取消任务" : "从检查点重试"}
                      </button>
                    </div>
                    {transcriptionRunning && (
                      <progress max={1} value={transcriptionJob.progress} />
                    )}
                    <pre id="jobError">{transcriptionJob.error}</pre>
                  </div>
                )}
              {candidateArtifacts.map((item) => (
                <section className="transcription-recovery" key={item.id}>
                  {item.provenance.experimental === true && (
                    <strong>多语种 · 实验性原文草稿</strong>
                  )}
                  {item.provenance.incomplete === true &&
                    item.provenance.experimental !== true && (
                      <strong>
                        {item.provenance.completion_mode === "quick"
                          ? "快速文字稿"
                          : "精细转写"}{" "}
                        · 未完成恢复稿
                      </strong>
                    )}
                  <p>
                    {item.provenance.incomplete
                      ? "转写未完成，已完成部分已保留为恢复稿，不会覆盖当前文稿。可从检查点重试。"
                      : item.provenance.experimental
                        ? "可按音频块回听核对，也可导出文本进行校对。"
                        : "重新转写期间文稿有修改，识别结果已作为候选稿保留。"}
                  </p>
                  {item.provenance.incomplete === true && (
                    <details>
                      <summary>查看已保留文字与缺段</summary>
                      <p>
                        以下为未完成稿，请勿视为整场完整文字稿。对齐异常的段落只保留块级时间。
                      </p>
                      {Array.isArray(item.provenance.missing_ranges) &&
                        item.provenance.missing_ranges.map(
                          (
                            range: { start: number; end: number },
                            i: number,
                          ) => (
                            <p key={i}>
                              待识别：{clock(range.start)}–{clock(range.end)}
                            </p>
                          ),
                        )}
                      <textarea
                        readOnly
                        aria-label="未完成文字恢复稿"
                        rows={12}
                        value={
                          Array.isArray(item.payload)
                            ? (item.payload as Segment[])
                                .map(
                                  (s) =>
                                    `[${clock(s.start)}–${clock(s.end)}]${s.alignment_warning ? "（时间待校准）" : ""} ${s.text}`,
                                )
                                .join("\n")
                            : ""
                        }
                      />
                    </details>
                  )}
                  {item.provenance.experimental === true &&
                    !item.provenance.incomplete && (
                      <ChineseMeetingRecord
                        id={meeting.id}
                        revision={item.revision}
                        draftId={item.id}
                        dirty={false}
                        profiles={
                          environment?.analysis.profiles.filter(
                            (profile) => profile.provider_type === "local",
                          ) || []
                        }
                        onSeek={(time) => seekRef.current?.(time)}
                      />
                    )}
                  <button
                    onClick={() => {
                      if (
                        item.provenance.experimental &&
                        Array.isArray(item.payload)
                      ) {
                        const text = (item.payload as Segment[])
                          .map(
                            (segment) =>
                              `[${clock(segment.start)}–${clock(segment.end)}] ${segment.text}`,
                          )
                          .join("\n\n");
                        const url = URL.createObjectURL(
                          new Blob(
                            ["多语种实验性原文草稿（按音频块定位）\n\n", text],
                            { type: "text/plain;charset=utf-8" },
                          ),
                        );
                        const link = document.createElement("a");
                        link.href = url;
                        link.download = "实验草稿.txt";
                        link.click();
                        window.setTimeout(
                          () => URL.revokeObjectURL(url),
                          30_000,
                        );
                        return;
                      }
                      const link = document.createElement("a");
                      link.href = URL.createObjectURL(
                        new Blob(
                          [
                            JSON.stringify(
                              item.provenance.incomplete ||
                                item.provenance.experimental
                                ? {
                                    segments: item.payload,
                                    provenance: item.provenance,
                                  }
                                : item.payload,
                              null,
                              2,
                            ),
                          ],
                          {
                            type: "application/json",
                          },
                        ),
                      );
                      link.download = item.provenance.incomplete
                        ? "未完成恢复稿.json"
                        : "候选转写.json";
                      link.click();
                    }}
                  >
                    {item.provenance.incomplete
                      ? "导出未完成恢复稿"
                      : item.provenance.experimental
                        ? "导出原文草稿"
                        : "查看候选稿"}
                  </button>
                </section>
              ))}
              <div className="workspace" id="meeting-workspace">
                <div className="transcript-panel">
                  <div className="panel-header">
                    <div className="tabs">
                      {(
                        [
                          ["minutes", "智能纪要"],
                          ["analysis", "会后复盘"],
                          ["transcript", "精细校对"],
                        ] as [Workspace, string][]
                      ).map(([key, label]) => (
                        <button
                          className={`tab${workspace === key ? " active" : ""}`}
                          key={key}
                          onClick={() => setWorkspace(key)}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                    {workspace === "transcript" && (
                      <button
                        className="text-btn"
                        onClick={async () => {
                          if (saveIssue === "conflict") {
                            try {
                              const latest = await api.meeting(meeting.id);
                              if (meetingRef.current?.id === latest.id) setMergeTarget(latest);
                            } catch (error) { toast((error as Error).message); }
                          } else await saveTranscript().catch(() => {});
                        }}
                      >
                        {saveIssue === "conflict" ? "版本冲突 · 对比并合并" :
                          saveIssue === "retry" ? "保存失败 · 重试" : savingTranscript
                          ? "保存中…"
                          : transcriptDirty
                            ? "正在编辑…"
                            : meeting.revision
                              ? `已保存 · v${meeting.revision}`
                              : "尚无文稿"}
                      </button>
                    )}
                  </div>
                  {workspace === "transcript" && (
                    <TranscriptView
                      activeSegment={activeSegment}
                      qualityReviewView={qualityReviewRequest.view}
                      qualityReviewRequest={
                        qualityReviewRequest.id === meeting.id
                          ? qualityReviewRequest.nonce
                          : 0
                      }
                      meeting={meeting}
                      jumpSegmentId={
                        searchTarget?.meeting_id === meeting.id
                          ? searchTarget.source_segment_ids[0]
                          : restoredSegment
                      }
                      onChange={updateSegments}
                      onSeek={(time, track) => seekRef.current?.(time, track)}
                      onSave={async () => { await saveTranscript(); }}
                      onRefresh={async () => {
                        const fresh = await api.meeting(meeting.id);
                        setMeeting(fresh);
                        setTranscriptDirty(false);
                        await client.invalidateQueries({
                          queryKey: ["meetings"],
                        });
                      }}
                      toast={toast}
                      transcriptDirty={transcriptDirty}
                      bilingualProfiles={
                        environment?.analysis.profiles.filter(
                          (item) => item.provider_type === "local",
                        ) || []
                      }
                      onContinueBilingualMinutes={(profileId) => {
                        setChineseMinutes({
                          id: meeting.id,
                          revision: meeting.revision,
                          profileId,
                        });
                        setMinutesOptions((old) => ({
                          ...old,
                          method: "ai",
                          output_language: "zh",
                        }));
                        setWorkspace("minutes");
                      }}
                    />
                  )}
                  {workspace === "analysis" && (
                    <AnalysisView
                      meeting={meeting}
                      environment={environment}
                      model={analysisModel}
                      onGenerate={() => void generateAnalysis()}
                      onKeepQuestion={async (aid,index) => {
                        try {
                          await api.keepReviewQuestion(meeting.id,aid,index);
                          const fresh = await api.meeting(meeting.id);
                          setMeeting(old => old?.id === fresh.id ? { ...old, notes: fresh.notes } : old);
                        } catch (error) { toast((error as Error).message); }
                      }}
                      onCompose={() => void startMinutes(true)}
                      composing={generating}
                      onConfigure={() => shell.openManagement("models")}
                      onJobAction={(id, action) => void jobAction(id, action)}
                      onSeek={(time, track) => seekRef.current?.(time, track)}
                      transcriptDirty={transcriptDirty}
                    />
                  )}
                  {workspace === "minutes" && (
                    <div
                      className={`meeting-review-workspace ${reviewSourceOpen ? "split" : ""}`}
                    >
                      {reviewSourceOpen && (
                        <ReviewSourcePane
                          activeSegment={activeSegment}
                          key={meeting.id}
                          meeting={meeting}
                          focus={reviewFocus}
                          focusVersion={reviewFocusVersion}
                          onSeek={(time, track) => {
                            seekRef.current?.(time, track);
                          }}
                          onEdit={() => setWorkspace("transcript")}
                        />
                      )}
                      <div className="review-notes-pane">
                        <MinutesView
                          meeting={meeting}
                          environment={environment}
                          draft={minutesDraft}
                          dirty={minutesDirty}
                          transcriptDirty={transcriptDirty}
                          options={minutesOptions}
                          selectedId={selectedMinutesId}
                          templates={
                            (templatesQuery.data || []) as MinutesTemplate[]
                          }
                          model={minutesModel}
                          referenceMode={reviewSourceOpen}
                          sourceOpen={reviewSourceOpen}
                          onToggleSource={() =>
                            setReviewSourceOpen((prev) => !prev)
                          }
                          showCitations={showCitations}
                          generating={generating}
                          onOptions={changeMinutesOptions}
                          onConfirmInterviewRoles={async (roles) => {
                            const target = meetingRef.current;
                            const brief = target?.flow?.brief;
                            if (
                              !target ||
                              !brief ||
                              transcriptDirty ||
                              (roles && target.revision !== roles.revision)
                            )
                              throw new Error("请先保存并刷新文字稿");
                            const flow = await api.saveBrief(target.id, {
                              ...brief,
                              interview: {
                                candidate: "",
                                role: "",
                                round: "",
                                interviewers: "",
                                focus: "",
                                questions: "",
                                job_description: "",
                                ...brief.interview,
                                speaker_roles: roles,
                              },
                            });
                            setMeeting((old) =>
                              old?.id === target.id ? { ...old, flow } : old,
                            );
                          }}
                          onPreparation={() =>
                            shell.openModal({ kind: "prepare" })
                          }
                          onSelect={(id) => void selectMinutes(id)}
                          onAdopt={() => void adoptMinutes()}
                          onCompare={(left, right) =>
                            void compareMinutes(left, right)
                          }
                          onExport={(format) => void exportMinutes(format)}
                          onConfigureModel={() =>
                            shell.openManagement("models")
                          }
                          onCitations={setShowCitations}
                          onGenerate={(track) => void startMinutes(false, track)}
                          onDraft={(value) => {
                            minutesGeneration.current++;
                            minutesDraftRef.current = {
                              draft: value,
                              dirty: true,
                            };
                            setMinutesDraft(value);
                            setMinutesDirty(true);
                          }}
                          onJobAction={(id, action) =>
                            void jobAction(id, action)
                          }
                          onSave={() => void saveMinutes()}
                          onPreview={() => void openMinutesPreview()}
                          onSeek={(time, track, segmentId) => {
                            locateReview(time, segmentId, track);
                            setReviewSourceOpen(true);
                            seekRef.current?.(time, track);
                          }}
                        />
                        <MeetingOutcomes
                          focusRequested={actionsFocus}
                          onFocused={() => setActionsFocus(false)}
                          onSeek={(time, track, segmentId) => {
                            locateReview(time, segmentId, track);
                            setReviewSourceOpen(true);
                            seekRef.current?.(time, track);
                          }}
                          minutesDirty={minutesDirty}
                          meeting={meeting}
                          onNotes={() => shell.openModal({ kind: "notes" })}
                          onRefresh={async () =>
                            setMeeting(await api.meeting(meeting.id))
                          }
                          toast={toast}
                        />
                        <MinutesDeliveryPanel
                          focusRequested={deliveryFocus}
                          onFocused={() => setDeliveryFocus(false)}
                          onNavigate={(target) => {
                            if (target === "actions") {
                              setActionsFocus(true);
                              navigateReview("minutes");
                            } else navigateReview(target);
                          }}
                          meeting={meeting}
                          selectedId={selectedMinutesId}
                          dirty={minutesDirty || transcriptDirty}
                          includeCitations={showCitations}
                          onRefresh={async () =>
                            setMeeting(await api.meeting(meeting.id))
                          }
                        />
                      </div>
                    </div>
                  )}
                </div>
              </div>
              {hasMeetingAudio && (
                <Player
                  onActiveSegment={setActiveSegment}
                  key={meeting.id}
                  initialView={playbackRestore}
                  onBookmark={(bookmark) =>
                    saveMeetingView(
                      meeting.id,
                      bookmark,
                      browserMeetingStorage(),
                    )
                  }
                  meetingId={meeting.id}
                  segments={meeting.segments}
                  seekRef={seekRef}
                  pauseRef={pausePlaybackRef}
                  audioTracks={meeting.audio_tracks}
                />
              )}
            </section>
          ))}
      </main>
      {mergeTarget && meeting?.id === mergeTarget.id && <TranscriptConflict
        key={mergeTarget.revision} base={editBase.current ?? []} local={meeting.segments} latest={mergeTarget}
        onClose={() => setMergeTarget(null)} onMerge={(segments) => {
          editBase.current = mergeTarget.segments;
          transcriptGeneration.current++;
          setMeeting({ ...mergeTarget, segments });
          setMergeTarget(null);
          setSaveIssue(null);
          setTranscriptDirty(true);
        }} />}
      <AppModals
        toastText={toastText}
        searchOpen={searchOpen}
        meetings={listQuery.data || []}
        onSearchClose={shell.closeModal}
        onSearchHit={async (hit, query) => {
          const current = await api.resolveSearch(hit);
          const opened = await openMeeting(current.meeting_id);
          if (!opened) throw new Error("会议未能打开，请重试");
          const verified = await api.resolveSearch(hit);
          const term = query?.trim().toLocaleLowerCase();
          const match = term && verified.kind === "transcript"
            ? meetingRef.current?.segments.find(s => verified.source_segment_ids.includes(s.id)
                && s.text.toLocaleLowerCase().includes(term))
            : undefined;
          if (current.source_segment_ids.length) setWorkspace("transcript");
          shell.closeModal();
          setSearchTarget(match ? { ...verified, source_segment_ids: [match.id] } : verified);
        }}
        onManageIndex={() =>
          void (async () => {
            if (await leaveRecordingIfAllowed()) shell.openManagement("index");
          })()
        }
        onConfigureSearch={() =>
          void (async () => {
            if (await leaveRecordingIfAllowed()) shell.openManagement("models");
          })()
        }
        renameOpen={renameOpen}
        meeting={meeting}
        onRenameClose={shell.closeModal}
        onRenameSave={async (title) => {
          await api.rename(meeting!.id, title);
          setMeeting((old) => (old ? { ...old, title } : old));
          shell.closeModal();
          await client.invalidateQueries({ queryKey: ["meetings"] });
          toast("会议名称已更新");
        }}
        compareIds={compareIds}
        onCompareClose={shell.closeModal}
        onSaveCompareSelection={
          compareIds && meeting
            ? (() => {
                const left = meeting.artifacts.find(
                  (a) => a.id === compareIds[0],
                ) as Artifact<MeetingMinutes> | undefined;
                const right = meeting.artifacts.find(
                  (a) => a.id === compareIds[1],
                ) as Artifact<MeetingMinutes> | undefined;
                if (
                  left &&
                  right &&
                  left.id === meeting.active_minutes_id &&
                  !left.stale &&
                  left.payload.template_id === right.payload.template_id &&
                  left.payload.template_version ===
                    right.payload.template_version &&
                  left.payload.template_version >= 2 &&
                  (left.payload.output_language || "zh") ===
                    (right.payload.output_language || "zh") &&
                  !left.payload.interview &&
                  !right.payload.interview
                ) {
                  return async (document: MeetingMinutes) => {
                    await saveMinutes();
                    const base = left.provenance.source_analysis_id;
                    const draft = await api.saveMinutes(
                      meeting.id,
                      typeof base === "string" ? base : null,
                      document,
                      left.id,
                      right.id,
                    );
                    const fresh = await api.meeting(meeting.id);
                    if (meetingRef.current?.id !== meeting.id) return;
                    setMeeting(fresh);
                    displayMinutes(draft);
                    shell.closeModal();
                    toast("已保存为待采用草稿");
                  };
                }
                return undefined;
              })()
            : undefined
        }
        onAdoptCompareMinutes={() => {
          if (compareIds) void adoptMinutes(compareIds[1]);
        }}
        compareBlockedReason={
          compareIds && meeting
            ? minutesAdoptionBlockReason(
                meeting,
                meeting.artifacts.find(
                  (a) => a.id === compareIds[1],
                ) as Artifact<MeetingMinutes>,
                transcriptDirty,
              )
            : undefined
        }
        previewOpen={previewOpen}
        minutesDraft={minutesDraft}
        selectedMinutesId={selectedMinutesId}
        showCitations={showCitations}
        onPreviewClose={shell.closeModal}
        onExportMinutes={(format) => void exportMinutes(format)}
        companionId={companionId}
        onCloseCompanion={shell.closeModal}
        onCompanionNativeRecording={
          !browserWorkspace &&
          !shell.recordingLocked &&
          shell.route.kind !== "management"
            ? (id) => {
                shell.closeModal();
                shell.openRecording(id);
              }
            : undefined
        }
        onCompanionMeeting={
          !shell.recordingLocked && shell.route.kind !== "management"
            ? (id) => {
                shell.closeModal();
                void openMeeting(id);
              }
            : undefined
        }
      />
    </>
  );
}

function Welcome({
  recordingAction, onNewRecording,
  onUpload,
  onRecord,
}: {
  recordingAction: ReturnType<typeof homeRecordingAction>;
  onNewRecording: () => void;
  onUpload: (file: File) => void;
  onRecord?: () => void;
}) {
  const [dragging, setDragging] = useState(false);
  const [sampleOpen, setSampleOpen] = useState(false);
  return (
    <section id="welcome">
      {sampleOpen && (
        <SampleMeetingDialog onClose={() => setSampleOpen(false)} />
      )}
      <h1>会议工作台</h1>
      {onRecord ? (
        <>
          <button className="welcome-record" onClick={onRecord} disabled={recordingAction.kind === "loading"}>
            <strong>{recordingAction.label}</strong>
          </button>
          {recordingAction.kind === "recover" && (
            <button className="text-btn" onClick={onNewRecording}>准备另一场会议</button>
          )}
        </>
      ) : (
        <p className="muted">如需录音，请<a href="tingji://open">打开听记 App</a>。</p>
      )}
      <button
        id="dropzone"
        className={dragging ? "drag" : ""}
        onClick={() => document.getElementById("file")?.click()}
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          const file = e.dataTransfer.files[0];
          if (file) onUpload(file);
        }}
      >
        <span className="upload-icon">↥</span>
        <strong>导入已有录音 · 拖放或点击选择</strong>
        <span>WAV / MP3 / M4A / MP4 等 · 最大 4GB</span>
      </button>
      <button className="text-btn" onClick={() => setSampleOpen(true)}>
        先体验样例会议 · 无需配置模型 →
      </button>
      <div className="features">
        <div>
          <b>01</b>
          <h3>本地转写</h3>
          <p>中文与英文，支持自动识别及长会议分段处理</p>
        </div>
        <div>
          <b>02</b>
          <h3>逐句校对</h3>
          <p>点击时间戳，回到原声确认细节</p>
        </div>
        <div>
          <b>03</b>
          <h3>随时导出</h3>
          <p>文字稿、字幕与结构化数据</p>
        </div>
      </div>
    </section>
  );
}
