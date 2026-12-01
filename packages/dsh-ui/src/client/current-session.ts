import type { SessionListState } from "@clawspine/dsh-runtime/compat/ui-client";

/** The workspace navigator retains the displayed Session with the mainView source. */
export function currentSession(list: SessionListState) {
  return Object.values(list.byId).find(row => (row.retainedBy.mainView ?? 0) > 0)?.id;
}
