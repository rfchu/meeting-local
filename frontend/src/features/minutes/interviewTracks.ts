import type { InterviewTrackChoice, Segment } from "../../types";

const preferenceKey = "tingji.interview.candidateTrack.v1";

export function lastCandidateTrack() {
  try {
    const track = localStorage.getItem(preferenceKey);
    if (track === "system" || track === "microphone") return track;
  } catch { /* Storage can be unavailable in private windows. */ }
  return undefined;
}

export function rememberCandidateTrack(track: InterviewTrackChoice) {
  if (track === "none") return;
  try { localStorage.setItem(preferenceKey, track); } catch { /* The meeting still stores its selection. */ }
}

export function trackRole(segment: Segment, candidateTrack: "system" | "microphone") {
  const speaker = segment.speaker?.trim();
  if (speaker === "候选人") return "candidate";
  if (speaker === "面试官") return "interviewer";
  if (!segment.source_track || (segment.speaker_locked && (!speaker || speaker === "未分配"))) return undefined;
  return segment.source_track === candidateTrack ? "candidate" : "interviewer";
}
