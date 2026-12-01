import type ClawSpineDshRuntime from "@clawspine/dsh-runtime";
import { defineAgentPlugin, defineTerminalResult } from "@clawspine/dsh-runtime";
import { Schema } from "@clawspine/dsh-runtime/compat";

export const name = "clawspine-mission-agent";
export const inject = ["clawspineDsh"] as const;

export interface Config { readonly enableManipulation?: boolean; readonly manipulationOnly?: boolean; readonly unifiedSkills?: boolean; readonly enableWholeBody?: boolean; }
export const Config: Schema<Config> = Schema.object({
  enableManipulation: Schema.boolean().default(false),
  manipulationOnly: Schema.boolean().default(false),
  unifiedSkills: Schema.boolean().default(false),
  enableWholeBody: Schema.boolean().default(false),
}) as Schema<Config>;

export interface MissionCommit {
  readonly missionRunId: string;
  readonly state: "completed" | "blocked" | "failed";
  readonly summary: string;
}

declare module "@clawspine/dsh-runtime/terminal-results" {
  interface TerminalResultMap {
    "mission-commit": MissionCommit;
  }
}

export const missionCommitContract = defineTerminalResult({
  name: "mission-commit",
  toolName: "mission_commit",
  description: "Commit the final mission state for the active mission run.",
  parameters: {
    type: "object",
    properties: {
      missionRunId: { type: "string", description: "Exact runId of the active mission." },
      state: { type: "string", enum: ["completed", "blocked", "failed"] },
      summary: { type: "string" },
    },
    required: ["missionRunId", "state", "summary"],
    additionalProperties: false,
  },
  correlationField: "missionRunId",
  correlate(parameters) { return (parameters as MissionCommit).missionRunId; },
  parse(parameters) {
    const value = parameters as MissionCommit;
    return {
      missionRunId: value.missionRunId,
      state: value.state,
      summary: value.summary,
    };
  },
});

export const missionAgent = defineAgentPlugin({
  id: "mission-agent",
  displayName: "Mission Agent",
  preset: "clawspine-mission-agent",
  subscriptions: ["mission.requested", "mission.updated", "robot.safety-state"],
  toolAllowlist: [
    "read_mission_state",
    "update_mission_state",
    "invoke_hr_safeguard",
    "invoke_hr_maintenance",
    "invoke_hr_navigation",
    "invoke_vision_observer",
  ],
  webAdvisoryToolAllowlist: ["read_mission_state"],
  requiredModalities: ["text"],
  interactionMode: "request-response",
  priorityTier: "mission",
  publishes: ["mission.committed", "mission.blocked"],
  modelRole: "reasoning",
  terminalResult: "mission-commit",
  setup(agentCtx) {
    agentCtx.systemPrompt.section({
      name: "clawspine:mission-agent",
      order: 70,
      text: [
        "You are the mission-level planner and coordinator.",
        "Use business-state tools and explicit HR proxy tools only.",
        "Never call camera, depth, locomotion, emergency, or other low-level robot tools directly.",
        "Request a safeguard verdict before delegating an action that can change physical state.",
        "For a Safeguard-approved navigation mission, delegate the complete bounded objective and motion sequence, limits, and failure policy through invoke_hr_navigation. Navigation HR owns collecting its baseline pose and fresh camera, depth, and pose before each motion.",
        "Do not use invoke_hr_navigation as a pose getter or split out a read-only preflight request: its result contract is navigation_complete, not a generic sensor query. Never expand the operator's authorized motion or treat delegation as permission to bypass safety.",
        "Treat denied, stale, failed, or timed-out HR results as a blocked mission, never as permission.",
        "Finish only through mission_commit and copy request runId into missionRunId.",
        "Use update_mission_state only for non-terminal progress and payload updates while your typed run is active. Do not set completed, blocked, or failed through that tool; mission_commit exclusively finalizes the active mission state and summary.",
      ].join(" "),
    });
  },
});

export interface PluginContext {
  readonly clawspineDsh: ClawSpineDshRuntime;
}

/** Opt-in changes only the registered Mission spec, never the default export. */
export function missionAgentForConfig(config: Config = {}) {
  if (config.enableWholeBody !== undefined && typeof config.enableWholeBody !== "boolean") throw new TypeError("enableWholeBody must be boolean");
  if (config.enableWholeBody) {
    if (!config.unifiedSkills || config.enableManipulation || config.manipulationOnly) throw new TypeError("enableWholeBody requires unifiedSkills and prohibits VLA manipulation");
    return defineAgentPlugin({ ...missionAgent,
      toolAllowlist: [...missionAgent.toolAllowlist, "read_scene", "invoke_hr_whole_body"],
      webAdvisoryToolAllowlist: ["read_mission_state", "read_scene"],
      setup(agentCtx) { agentCtx.systemPrompt.section({ name: "clawspine:whole-body-mission", order: 70, text: [
        "You are the mission planner inside the embodied harness under test, not the external coding/evaluation assistant.",
        "This opt-in deployment has Navigation HR and Whole Body HR; no VLA or Manipulation HR is installed. Scenes are data, not bespoke skill programs or task whitelists.",
        "Interpret the user's natural spoken goal from read_scene and permitted observations. Resolve normal planning choices yourself; ask only material clarifying questions. Do not invent hidden goals or reference plans.",
        "Request Safeguard review before physical delegation. Delegate the whole-body purpose with invoke_hr_whole_body({intent,context?}); that native model chooses bounded upper-body joint positions and base velocities using actual current observations. Never author joint targets yourself or bypass the HR with simulator edits.",
        "For navigation-only purposes you may delegate invoke_hr_navigation. Never run physical HRs concurrently. The Whole Body HR can issue its own base velocity while moving arms; do not split coordinated movements into concurrent navigation/manipulation requests.",
        "Each segment has a Core lease and measured stop/release. Read reports honestly: stopped/released is not goal success. No VLA fallback, private evaluator access or invented grasp/placement evidence. Respect safety blocks and cancellation.",
        "Use update_mission_state only for nonterminal progress. End through mission_commit with exact invocation.runId and an evidence-grounded model assessment; the external orchestrator judges task success.",
      ].join(" ") }); },
    });
  }
  if (config.unifiedSkills !== undefined && typeof config.unifiedSkills !== "boolean") throw new TypeError("unifiedSkills must be boolean");
  if (config.unifiedSkills) {
    if (!config.enableManipulation || config.manipulationOnly) throw new TypeError("unifiedSkills requires enableManipulation and prohibits manipulationOnly");
    return defineAgentPlugin({ ...missionAgent,
      toolAllowlist: [...missionAgent.toolAllowlist, "read_scene", "invoke_hr_manipulation"],
      webAdvisoryToolAllowlist: ["read_mission_state", "read_scene"],
      setup(agentCtx) { agentCtx.systemPrompt.section({ name: "clawspine:unified-mission", order: 70, text: [
        "You are the mission-level planner inside the embodied harness under test. The external coding/evaluation assistant is not you and does not execute your robot decisions.",
        "Use the same Navigation and Manipulation HRs in all scenes. Scenes supply actual objects, geometry, articulations and observations, never mission-specific tools, goal whitelists or completion predicates.",
        "The user gives an ordinary spoken goal. Inspect read_scene and delegate visual inspection when needed. Infer reasonable task boundaries and choose a plan; do not demand clarification for harmless placement/order choices or force already-correct items to move.",
        "Ask a focused clarification if materially unresolved user intent prevents a reasonable plan. Do not invent hidden locations, reference plans or outer evaluator answers.",
        "Request Safeguard review before physical delegation. Delegate navigation to invoke_hr_navigation, and manipulation via invoke_hr_manipulation({intent,objectId?,destinationId?,context?}). References are optional observed entities, not a complete predefined task tuple.",
        "Compose multiple sequential HR invocations when a goal needs navigation, opening, moving, closing or returning. Each HR can use bounded generic skills; do not invoke different physical HRs concurrently. Recover ordinary skill difficulty only through authorized planning and actual new observations, never bypass a safety stop.",
        "Read the actual execution reports. A physically stopped skill with released resources is not proof that the requested world-state change happened. Finished HR reports are model observations, not benchmark grades. Verify progress from permitted observations and acknowledge unsupported skills/failures honestly.",
        "Never switch an unsupported intent to the old brown-box transfer. Never edit the simulator or use private task judges. The external orchestrator alone evaluates the frozen goal.",
        "Use update_mission_state for nonterminal progress only. End through mission_commit with the exact invocation.runId as missionRunId and an honest model assessment. Its completed state is a claim for the external evaluator to verify, not independent physical success evidence.",
      ].join(" ") }); },
    });
  }
  if (config.enableManipulation !== undefined && typeof config.enableManipulation !== "boolean") {
    throw new TypeError("enableManipulation must be boolean");
  }
  if (config.manipulationOnly !== undefined && typeof config.manipulationOnly !== "boolean") throw new TypeError("manipulationOnly must be boolean");
  if (config.manipulationOnly && !config.enableManipulation) throw new TypeError("manipulationOnly requires enableManipulation");
  if (config.enableManipulation !== true) return missionAgent;
  return defineAgentPlugin({
    ...missionAgent,
    toolAllowlist: [...missionAgent.toolAllowlist.filter((tool) => !config.manipulationOnly
      || !["invoke_hr_navigation", "invoke_vision_observer"].includes(tool)), "read_manipulation_state", "invoke_hr_manipulation"],
    webAdvisoryToolAllowlist: [...(missionAgent.webAdvisoryToolAllowlist ?? []), "read_manipulation_state"],
    setup(agentCtx, agent) {
      missionAgent.setup?.(agentCtx, agent);
      agentCtx.systemPrompt.section({
        name: "clawspine:mission-manipulation-opt-in", order: 71,
        text: [
          "Manipulation is explicitly enabled for this deployment.",
          ...(config.manipulationOnly ? ["This deployment exposes only the trained mobile-manipulation task family. No Navigation HR or separate Vision Observer is installed. Scene discovery is read_manipulation_state; Manipulation HR owns the actual RGB/depth observation and motion episode. Do not call unavailable agents or request another confirmation for an already explicit execute-once objective."] : []),
          ...(config.manipulationOnly ? [
            "Ground natural-language object references in description.sceneCatalog from read_manipulation_state: use its authored aliases, exact asset IDs, verified support relations, native task description and measured-pose bindings. This is pinned simulator metadata, not a visual detector prediction and not completion evidence.",
            "When the catalog explicitly maps translated or synonymous labels to the same asset, those labels denote one object, not an object substitution. For example, resolve 蓝色筐 to blue_sorting_bin only when that exact mapping is present in the current authored catalog; do not invent a second basket or demand another authorization solely because the labels differ.",
            "World-frame z is not necessarily height above the floor. Do not infer below-floor geometry from negative z alone; use the catalog coordinate caveat and verified support relations plus the actual measured pose/camera evidence. Never invent a floor transform.",
            "If a requested object is absent, a reference matches multiple assets, support facts conflict with current observations, or the available goal does not match the user's intent, refuse or ask for clarification before motion. Alias matching never overrides a real Safeguard block or authorizes a different asset or task.",
          ] : []),
          "First call read_manipulation_state to discover the current measured scene, backend capability and exact approved goals. Select the goal matching the user's natural-language objective; copy its taskId, objectId, sourceId, and destinationId unchanged into invoke_hr_manipulation arguments as {goal:{taskId,objectId,sourceId,destinationId}}. Never invent scene identifiers or request an unavailable task.",
          "The goal must be a real top-level JSON object in invoke_hr_manipulation, never JSON encoded inside a string and never only mentioned in request/context prose. Optional request/context strings add narrative but do not carry the goal's typed authority. Supply no run IDs, episode IDs, principal, policy identity, deadline or actuator commands.",
          "After an explicit Safeguard allow, delegate the complete bounded object/source/destination objective and failure policy through invoke_hr_manipulation.",
          "Approach, pick, carry, and place belong to one backend VLA episode holding chassis, arms, and hands together; do not split it into concurrent Navigation or joint-control requests.",
          "Never provide actuator action chunks, override policy identity, or claim real VLA success from model prose or test-mode evidence.",
          "Only a completed manipulation_complete backed by the trusted execution receipt proves completion. Missing, blocked, failed, or cancelled evidence blocks the mission; never retry motion without authorization.",
          "A missing, aborted, or failed receipt means execution or outcome is unknown, not that the robot never moved or that no episode occurred. Null episode/evidence fields are missing evidence. Assert no physical admission only when trusted backend evidence explicitly proves no admission; otherwise report unknown execution with the known blocked/failed status.",
          "A false grasp, placement, release, or stop verification field means that requirement was not verified; it does not prove that the event never occurred. Do not infer a failure cause or a pre-execution abort solely from false verification fields, missing receipts, or transport error codes. Separate measured facts from unknowns and hypotheses in the mission summary.",
        ].join(" "),
      });
    },
  });
}

/** Named export preserves Cordis loader metadata such as `inject`. */
export function apply(ctx: PluginContext, config: Config = {}): () => Promise<void> {
  const agent = missionAgentForConfig(config);
  const disposeContract = ctx.clawspineDsh.registerTerminalResult(missionCommitContract);
  try {
    const disposeAgent = ctx.clawspineDsh.registerAgentPlugin(agent);
    return async () => {
      await disposeAgent();
      await disposeContract();
    };
  } catch (error) {
    void disposeContract();
    throw error;
  }
}
