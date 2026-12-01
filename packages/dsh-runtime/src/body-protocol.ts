import type { JsonObject } from "@clawspine/core";

/** Operating profile for ClawSpine v2. Default is `operate` (out-of-the-box robot harness). */
export type RuntimeProfile = "operate" | "develop" | "benchmark";

export type SupervisionMode = "attended" | "unattended";

/** Four model-visible body modes replacing legacy 5-state machines + implicit booleans. */
export type BodyMode = "READY" | "HOLD" | "PAUSED" | "FAULT";

export type GoalStatus =
  | "accepted"
  | "running"
  | "succeeded"
  | "failed"
  | "preempted"
  | "held";

export type EventLevel = "ambient" | "wake" | "interrupt";

export type SupersededByRule = "goal_end" | "newer_same_key" | "never";

export type OnAttentionPolicy = "continue" | "slow";

export type PreemptiblePolicy = "anytime" | "at_safe_point";

export interface SignalSpec {
  readonly name: string;
  readonly unit: string;
  readonly hz: number;
}

export interface SkillSpec {
  readonly name: string;
  readonly description: string;
  readonly params: Record<string, unknown>;
  readonly resources: readonly string[];
  /** Bounded wait window before auto-promoting to background handle (floor 2000ms). */
  readonly defaultWaitMs: number;
  /** Behavior when user attention unblocks the tool wait; never `hold` so casual speech does not freeze motion. */
  readonly onAttention: OnAttentionPolicy;
  readonly preemptible: PreemptiblePolicy;
  readonly stage: "stable" | "experimental";
}

export interface BodyManifest {
  readonly robotId: string;
  readonly embodiment: string;
  readonly frames: readonly string[];
  readonly cameras: readonly string[];
  readonly signals: readonly SignalSpec[];
  readonly resources: readonly string[];
  readonly skills: readonly SkillSpec[];
  readonly envelope: Readonly<JsonObject>;
  readonly supervision: SupervisionMode;
}

export interface BodyGoal {
  readonly id: string;
  readonly skill: string;
  readonly params: JsonObject;
  readonly resources: readonly string[];
  readonly epoch: number;
  readonly deadlineMs?: number;
  readonly status: GoalStatus;
  readonly result?: JsonObject;
  readonly error?: string;
}

export interface BodyFaultInfo {
  readonly clearable: boolean;
  readonly reason: string;
  readonly needs?: string;
}

export interface BodyState {
  readonly mode: BodyMode;
  readonly fault?: BodyFaultInfo;
  readonly activeGoals?: readonly Pick<BodyGoal, "id" | "skill" | "resources" | "epoch" | "status">[];
  readonly digest: JsonObject;
}

export interface BodyImageFrame {
  readonly camera: string;
  readonly mediaType: "image/jpeg" | "image/png" | "image/webp";
  readonly bytes: Buffer;
  readonly width?: number;
  readonly height?: number;
  readonly capturedAtMs?: number;
  readonly metadata?: JsonObject;
}

export interface BodyEvent {
  readonly type: string;
  readonly goalId?: string;
  readonly epoch: number;
  readonly seq: number;
  readonly t: number;
  readonly level: EventLevel;
  readonly supersededBy: SupersededByRule;
  readonly coalesceKey?: string;
  readonly facts: JsonObject;
  readonly state: BodyState;
  readonly image?: BodyImageFrame;
}

export interface WatchSpec {
  readonly id: string;
  readonly when: string;
  readonly forMs?: number;
  readonly once?: boolean;
  readonly ttlMs?: number;
  readonly do?: "hold" | "slow";
}

export interface CheckPlanResult {
  readonly reachable: boolean;
  readonly minClearanceM?: number;
  readonly tableClearanceM?: number;
  readonly estimatedDurationS?: number;
  readonly violations: readonly string[];
  readonly details?: JsonObject;
}

export interface LookResult {
  readonly state: BodyState;
  readonly images?: readonly BodyImageFrame[];
  readonly targetPointBase?: readonly [number, number, number];
  readonly details?: JsonObject;
}

export interface GoalWaitResult {
  readonly goal: BodyGoal;
  readonly state: BodyState;
  readonly waitEndedBy: "completed" | "timeout" | "attention" | "cancelled";
  readonly attentionReason?: string;
  readonly image?: BodyImageFrame;
}

/** Transport-neutral client for any persistent Body Daemon (PiPER, G1, RoboDojo). */
export interface BodyClient {
  manifest(): Promise<BodyManifest>;
  state(): Promise<BodyState>;
  look(args: { camera?: string; find?: string }): Promise<LookResult>;
  check(plan: JsonObject): Promise<CheckPlanResult>;
  startGoal(skill: string, params: JsonObject, options?: { deadlineMs?: number }): Promise<BodyGoal>;
  awaitGoal(goalId: string, waitMs: number, signal?: AbortSignal): Promise<GoalWaitResult>;
  cancelGoal(goalId: string): Promise<BodyState>;
  attention(goalId: string, policy: OnAttentionPolicy): Promise<BodyState>;
  /** Soft stop (`hard=false` -> HOLD) or human pause/stop (`hard=true` -> PAUSED / hard stop). */
  stop(options?: { scope?: readonly string[]; reason?: string; hard?: boolean; source?: "agent" | "human" }): Promise<BodyState>;
  /** Clear HOLD, PAUSED, or predicate-verified CLEARABLE_FAULT. Never bypasses HARD_FAULT. */
  resume(options?: { authorizedByHuman?: boolean; reason?: string }): Promise<BodyState>;
  watch(spec: WatchSpec): Promise<{ id: string }>;
  unwatch(id: string): Promise<{ removed: boolean }>;
  subscribe(onEvent: (event: BodyEvent) => void): () => void;
  dispose?(): Promise<void> | void;
}

/** Concise <=200-word fact card for `operate` mode (no adversarial benchmark paranoia). */
export function buildOperateFactCard(manifest: BodyManifest, extraNotes?: string): string {
  const lines = [
    `# Robot Harness (${manifest.robotId} · ${manifest.embodiment})`,
    `Supervision: ${manifest.supervision}. Resources: ${manifest.resources.join(", ")}. Cameras: ${manifest.cameras.join(", ") || "none"}.`,
    `Deterministic L1 safety envelope (enforced at >=100 Hz before actuators): ${JSON.stringify(manifest.envelope)}.`,
    "Standing authorization: any physical task requested by the user is authorized end-to-end inside the L1 envelope. Execute directly without asking repetitive confirmations.",
    "Use `check(plan)` to verify reachability and clearance instead of asking the human. Every action result and event already includes a live `state` digest; avoid polling loops.",
    "Modes: READY (normal), HOLD (soft-held; auto-clears on your next motion command), PAUSED / clearable FAULT (call `resume()` after the user asks to continue), hard FAULT (requires physical hardware resolution).",
    "Actions run as bounded-wait Goals: short actions return synchronously; long actions promote to background and wake you on completion or events. Use `watch` for reactive conditions and `stop` for a non-latching soft hold.",
  ];
  if (extraNotes?.trim()) lines.push(extraNotes.trim());
  return lines.join("\n");
}
