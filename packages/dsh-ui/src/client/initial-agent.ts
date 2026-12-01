/** One-shot presentation preference, never a command, authority, or router. */
export interface InitialAgentTarget {
  readonly robotId: string;
  readonly pluginId: string;
}

const ROBOT_KEY = "clawspine-robot";
const AGENT_KEY = "clawspine-agent";
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/**
 * undefined: no preference, retain existing first-Mission behavior.
 * null: malformed explicit preference; fail closed instead of choosing a
 * different robot/Agent. Only the fragment is read; auth query/cookies are not.
 */
export function parseInitialAgentFragment(fragment: string): InitialAgentTarget | undefined | null {
  if (typeof fragment !== "string" || fragment.length > 2_048) return null;
  const params = new URLSearchParams(fragment.startsWith("#") ? fragment.slice(1) : fragment);
  if (!params.has(ROBOT_KEY) && !params.has(AGENT_KEY)) return undefined;
  if (params.getAll(ROBOT_KEY).length !== 1 || params.getAll(AGENT_KEY).length !== 1) return null;
  const robotId = params.get(ROBOT_KEY)!;
  const pluginId = params.get(AGENT_KEY)!;
  if (!ID.test(robotId) || !ID.test(pluginId)) return null;
  return Object.freeze({ robotId, pluginId });
}

/** Preserve the authenticated URL's query verbatim; do not log its result. */
export function withInitialAgentFragment(url: string, target: InitialAgentTarget): string {
  if (!ID.test(target.robotId) || !ID.test(target.pluginId)) throw new Error("Invalid initial robot/Agent target");
  const parsed = new URL(url);
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username !== "" || parsed.password !== "") {
    throw new Error("Initial Agent link requires an HTTP(S) URL without userinfo");
  }
  const params = new URLSearchParams(parsed.hash.slice(1));
  params.set(ROBOT_KEY, target.robotId);
  params.set(AGENT_KEY, target.pluginId);
  parsed.hash = params.toString();
  return parsed.href;
}
