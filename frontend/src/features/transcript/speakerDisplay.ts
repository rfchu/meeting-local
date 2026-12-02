import type { InterviewSpeakerRoles, Meeting, Segment } from "../../types";
import { trackLabel } from "../../utils";
import { trackRole } from "../minutes/interviewTracks";

export function meetingRoles(meeting: Meeting) {
  const interview = meeting.flow?.brief.interview;
  const roles = interview?.speaker_roles;
  return !interview?.track_roles_disabled && roles?.revision === meeting.revision ? roles : undefined;
}

export function speakerDisplay(segment: Segment, roles?: InterviewSpeakerRoles | null) {
  const name = segment.speaker?.trim() || "";
  const track = segment.source_track;
  const source = track ? trackLabel(track) : "";
  const fallback = track === "system" ? "线上发言" : track === "microphone" ? "现场发言" : "";
  const named = !!name && name !== "未分配" && name !== fallback;
  const speaker = named || segment.speaker_locked ? name : fallback;
  let role = "";
  if (roles?.candidate_track) {
    const assignment = trackRole(segment, roles.candidate_track);
    role = assignment === "candidate" ? "候选人" : assignment === "interviewer" ? "面试官" : "";
  } else if (roles && speaker) {
    role = roles.candidate === speaker ? "候选人" : roles.interviewers.includes(speaker) ? "面试官" : "";
  }
  const primary = named ? name : role || source || "未指定发言人";
  return { primary, role: role === primary ? "" : role, source: source === primary ? "" : source, named };
}

export function matchesSpeaker(segment: Segment, query: string, roles?: InterviewSpeakerRoles | null) {
  const {primary, role, source} = speakerDisplay(segment, roles);
  const term = query.toLowerCase();
  return [segment.speaker, primary, role, source].some(label => label?.toLowerCase().includes(term));
}
