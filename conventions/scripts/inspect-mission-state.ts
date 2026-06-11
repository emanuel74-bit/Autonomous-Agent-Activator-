import fs from "node:fs";
import path from "node:path";
import {
  finish,
  issue,
  readYamlFile,
  resolveConventionsRoot,
  writeYamlFile,
  type Issue,
  type JsonMap,
} from "./lib/common.js";
import {
  hashValue,
  missionCheckpointPath,
  missionIdFromArgs,
  missionJournalPath,
  missionStatePath,
  readMissionState,
  validateMissionCheckpoint,
  validateMissionJournal,
  validateMissionStateShape,
} from "./mission-controller-common.js";

const SCRIPT_ID = "inspect-mission-state";
const ROUTE_ID = "inspect_mission_state";
const root = resolveConventionsRoot();
const issues: Issue[] = [];
const outputPath = ".ai/validation/mission-state-inspection.yaml";
const validationPath = ".ai/validation/inspect-mission-state.result.yaml";
const missionId = missionIdFromArgs();

function add(severity: Issue["severity"], code: string, message: string, file?: string, detail?: JsonMap): void {
  issues.push(issue(severity, code, message, file, detail));
}

if (!missionId) {
  add("error", "MISSION_ID_INVALID", "Mission id must be a non-empty path-safe identifier.");
}

const state = missionId ? readMissionState(root, missionId) : undefined;
if (missionId) issues.push(...validateMissionStateShape(state, missionId));
const journal = missionId ? validateMissionJournal(root, missionId, Boolean(state)) : { issues: [], eventCount: 0 };
issues.push(...journal.issues);
if (missionId) issues.push(...validateMissionCheckpoint(root, missionId, state, journal, Boolean(state)));

const checkpointPath = missionId ? missionCheckpointPath(root, missionId) : "";
const checkpoint = checkpointPath && fs.existsSync(checkpointPath) ? readYamlFile(checkpointPath) : undefined;
const stateHash = state ? hashValue(state) : null;
const checkpointHash = checkpoint ? hashValue(checkpoint) : null;
let appliedEventPath: string | null = null;
let appliedEventValid: boolean | null = null;
const lastEvent = journal.lastEvent;

if (missionId && lastEvent?.route_id === "advance_mission" && typeof lastEvent.event_id === "string") {
  appliedEventPath = `.ai/missions/${missionId}/events/${lastEvent.event_id}.yaml`;
  const absoluteEventPath = path.join(root, appliedEventPath);
  if (!fs.existsSync(absoluteEventPath)) {
    appliedEventValid = false;
    add("error", "MISSION_APPLIED_EVENT_MISSING", "Latest advance journal event has no applied mission event artifact.", appliedEventPath);
  } else {
    const applied = readYamlFile(absoluteEventPath);
    const { event_hash: suppliedHash, ...withoutHash } = applied;
    appliedEventValid = applied.artifact === "mission_event"
      && applied.event_stage === "applied"
      && suppliedHash === hashValue(withoutHash)
      && applied.journal_append_result?.event_sequence === lastEvent.event_sequence
      && applied.journal_append_result?.state_hash_after === lastEvent.state_hash_after
      && applied.checkpoint_hash === checkpointHash;
    if (!appliedEventValid) {
      add("error", "MISSION_APPLIED_EVENT_INCONSISTENT", "Applied mission event does not match the latest journal and checkpoint.", appliedEventPath);
    }
  }
}

const hasErrors = issues.some(entry => entry.severity === "error" || entry.severity === "critical");
const inspectionWithoutHash = {
  artifact: "mission_state_inspection",
  schema_version: "1.0",
  generated_by: SCRIPT_ID,
  route_id: ROUTE_ID,
  mission_id: missionId || null,
  status: hasErrors ? "failed" : "passed",
  blocking: hasErrors,
  state_path: missionId ? `.ai/missions/${missionId}/mission-state.yaml` : null,
  state_hash: stateHash,
  journal_path: missionId ? `.ai/missions/${missionId}/mission-journal.ndjson` : null,
  journal_event_count: journal.eventCount,
  last_event_id: lastEvent?.event_id ?? null,
  last_event_type: lastEvent?.event_type ?? null,
  last_event_sequence: lastEvent?.event_sequence ?? null,
  checkpoint_path: missionId ? `.ai/missions/${missionId}/mission-checkpoint.yaml` : null,
  checkpoint_hash: checkpointHash,
  current_phase: state?.current_phase ?? null,
  state_version: state?.state_version ?? null,
  applied_event_path: appliedEventPath,
  applied_event_valid: appliedEventValid,
  mutation_performed: false,
};
const inspection = {
  ...inspectionWithoutHash,
  output_hash: hashValue(inspectionWithoutHash),
};
writeYamlFile(path.join(root, outputPath), inspection);

finish(SCRIPT_ID, issues, [outputPath, validationPath], {
  inspected: Boolean(state),
  mission_id: missionId || null,
  state_path: inspection.state_path,
  state_path_exists: missionId ? fs.existsSync(missionStatePath(root, missionId)) : false,
  journal_path_exists: missionId ? fs.existsSync(missionJournalPath(root, missionId)) : false,
  checkpoint_path_exists: Boolean(checkpoint),
  state_hash: stateHash,
  checkpoint_hash: checkpointHash,
  journal_event_count: journal.eventCount,
  current_phase: state?.current_phase ?? null,
  controller_mode: state?.controller_mode ?? null,
  applied_event_valid: appliedEventValid,
  inspection_output_hash: inspection.output_hash,
});
