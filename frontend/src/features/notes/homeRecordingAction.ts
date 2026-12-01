import { recordingActive } from "./recordingStatus";
import { recordingRecoveryCount } from "./recordingInventory";
import type { readRecoveryInventory } from "./recoveryInventory";

type Inventory = Awaited<ReturnType<typeof readRecoveryInventory>>;

export function homeRecordingAction(inventory?: Inventory) {
  if (!inventory) return { kind: "loading", label: "正在核对录音状态" } as const;
  const active = inventory.sessions.filter(s => recordingActive(s.health));
  if (active.length === 1 && inventory.serverAvailable &&
      (active[0].source === "macos" || active[0].health?.source === "native")) {
    return { kind: "resume", label: "返回当前录音", id: active[0].id } as const;
  }
  if (active.length || !inventory.serverAvailable || !inventory.localAvailable || inventory.unverifiedCount) {
    return { kind: "inspect", label: "检查录音状态" } as const;
  }
  if (recordingRecoveryCount(inventory.sessions)) {
    return { kind: "recover", label: "查看待恢复录音" } as const;
  }
  return { kind: "start", label: "开始实时记录" } as const;
}
