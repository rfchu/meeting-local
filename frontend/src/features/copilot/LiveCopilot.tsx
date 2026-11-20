import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../api";
import type { SpeculativeCandidate } from "../../types";
import { SpeculativeChips } from "./SpeculativeChips";
import "./copilot.css";

export function LiveCopilot({ recordingId }: { recordingId: string }) {
  const client = useQueryClient();
  const candidates = useQuery({
    queryKey: ["copilot-candidates", recordingId],
    queryFn: () => api.candidates(recordingId),
    refetchInterval: 4000,
    retry: false,
  });
  const [message, setMessage] = useState("");
  const refresh = () =>
    client.invalidateQueries({ queryKey: ["copilot-notes", recordingId] });

  async function resolve(candidate: SpeculativeCandidate, accept: boolean) {
    try {
      if (accept)
        await api.acceptCandidate(recordingId, candidate.candidate_id);
      else await api.rejectCandidate(recordingId, candidate.candidate_id);
      setMessage(accept ? "已采纳候选" : "已忽略候选");
      await Promise.all([refresh(), candidates.refetch()]);
    } catch {
      setMessage("操作失败，请重试");
    }
  }

  return (
    <div className="live-transcript-copilot">
      <SpeculativeChips
        candidates={candidates.data?.candidates || []}
        onAccept={(candidate) => resolve(candidate, true)}
        onDismiss={(candidate) => resolve(candidate, false)}
      />
      <small role="status">{message}</small>
    </div>
  );
}
