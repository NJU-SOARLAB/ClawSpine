/**
 * Backward-compatible export. The provider-neutral Mission facade lives with
 * the in-process domain tools so remote and in-process compositions share the
 * exact same CAS and terminal parsing rules.
 */
export {
  MissionStoreFacade,
  missionRecordJson,
  parseMissionTerminal,
  type MissionRequestState,
  type MissionTerminalCommit,
} from "@clawspine/dsh-domain-tools/mission-store";
