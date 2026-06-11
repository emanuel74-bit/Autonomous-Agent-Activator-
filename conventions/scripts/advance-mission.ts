import fs from "node:fs";
import path from "node:path";
import {
  finish,
  getArg,
  issue,
  readYamlFile,
  resolveConventionsRoot,
  writeYamlFile,
  type Issue,
  type JsonMap,
} from "./lib/common.js";
import {
  appendMissionEvent,
  evaluateTransitionLegality,
  hashValue,
  hasBlockingMissionStateIssue,
  missionCheckpointPath,
  missionIdFromArgs,
  nowIso,
  readMissionState,
  sanitizeMissionId,
  validateMissionCheckpoint,
  validateMissionJournal,
  validateMissionStateShape,
  writeMissionCheckpoint,
  writeMissionState,
} from "./mission-controller-common.js";

const SCRIPT_ID = "advance-mission";
const ROUTE_ID = "advance_mission";
const root = resolveConventionsRoot();
const issues: Issue[] = [];
const sha256Pattern = /^[a-f0-9]{64}$/;
const eventFileArg = getArg("event-file");
const directPhaseArg = getArg("to-phase") ?? getArg("to_phase") ?? getArg("phase");

function isRecord(value: unknown): value is JsonMap {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function add(severity: Issue["severity"], code: string, message: string, file?: string, detail?: JsonMap): void {
  issues.push(issue(severity, code, message, file, detail));
}

function eventOutputPath(missionId: string, eventId: string): string {
  return `.ai/missions/${missionId}/events/${eventId}.yaml`;
}

function writeAppliedEvent(event: JsonMap, missionId: string, eventId: string, updates: JsonMap): string {
  const withoutHash: JsonMap = {
    ...event,
    ...updates,
    artifact: "mission_event",
    schema_version: "1.0",
    event_id: eventId,
    event_stage: "applied",
    mission_id: missionId,
    route_id: ROUTE_ID,
  };
  delete withoutHash.event_hash;
  const applied = { ...withoutHash, event_hash: hashValue(withoutHash) };
  const relPath = eventOutputPath(missionId, eventId);
  writeYamlFile(path.join(root, relPath), applied);
  return relPath;
}

if (directPhaseArg) {
  add("critical", "MISSION_DIRECT_PHASE_ARGUMENT_FORBIDDEN", "advance_mission accepts a validated mission event file; direct phase arguments are forbidden.");
}
if (!eventFileArg) {
  add("error", "MISSION_EVENT_INPUT_REQUIRED", "advance_mission requires --event-file <mission event yaml>.");
}
if (hasBlockingMissionStateIssue(issues)) {
  finish(SCRIPT_ID, issues, [], { advanced: false });
}

const eventFilePath = path.isAbsolute(eventFileArg!) ? path.resolve(eventFileArg!) : path.resolve(root, eventFileArg!);
let event: JsonMap = {};
try {
  if (!fs.existsSync(eventFilePath)) add("error", "MISSION_EVENT_INPUT_NOT_FOUND", "Mission event input file does not exist.", eventFileArg);
  else event = readYamlFile(eventFilePath);
} catch (error) {
  add("error", "MISSION_EVENT_INPUT_UNREADABLE", "Mission event input file could not be parsed.", eventFileArg, { error: String(error) });
}

const eventMissionId = typeof event.mission_id === "string" ? sanitizeMissionId(event.mission_id) : "";
const missionId = missionIdFromArgs(eventMissionId);
if (!missionId) add("critical", "MISSION_ID_INVALID", "Mission event must contain a non-empty path-safe mission id.");
if (eventMissionId && missionId && eventMissionId !== missionId) {
  add("critical", "MISSION_EVENT_MISSION_ID_MISMATCH", "Mission event mission_id does not match the requested mission id.", eventFileArg);
}
const eventId = typeof event.event_id === "string" && /^[A-Za-z0-9._-]+$/.test(event.event_id) ? event.event_id : "";
if (!eventId) add("error", "MISSION_EVENT_ID_INVALID", "Mission event event_id must be a non-empty path-safe identifier.", eventFileArg);
if (event.artifact !== "mission_event" || event.schema_version !== "1.0" || event.event_stage !== "intake") {
  add("error", "MISSION_EVENT_INTAKE_INVALID", "advance_mission requires a mission_event schema 1.0 intake envelope.", eventFileArg);
}
if (event.route_id !== ROUTE_ID) add("error", "MISSION_EVENT_ROUTE_INVALID", "Mission event route_id must be advance_mission.", eventFileArg);
if (typeof event.event_type !== "string" || !event.event_type.trim()) add("error", "MISSION_EVENT_TYPE_INVALID", "Mission event event_type must be a non-empty string.", eventFileArg);
const actor = isRecord(event.actor) ? event.actor : {};
if (typeof actor.actor_type !== "string" || !actor.actor_type.trim() || typeof actor.actor_id !== "string" || !actor.actor_id.trim()) {
  add("error", "MISSION_EVENT_ACTOR_INVALID", "Mission event actor must contain actor_type and actor_id.", eventFileArg);
}
const intent = isRecord(event.transition_intent) ? event.transition_intent : {};
const targetPhase = typeof intent.target_phase === "string" ? intent.target_phase.trim() : "";
if (!targetPhase || typeof intent.reason !== "string" || !intent.reason.trim()) {
  add("error", "MISSION_EVENT_TRANSITION_INTENT_INVALID", "Mission event transition intent must contain target_phase and reason.", eventFileArg);
}
const legalityInput = isRecord(event.transition_legality_result) ? event.transition_legality_result : {};
const journalInput = isRecord(event.journal_append_result) ? event.journal_append_result : {};
if (legalityInput.status !== "pending" || legalityInput.allowed !== null) {
  add("error", "MISSION_EVENT_INTAKE_LEGALITY_NOT_PENDING", "Mission event intake legality result must be pending.", eventFileArg);
}
if (journalInput.status !== "pending" || journalInput.event_sequence !== null || journalInput.state_hash_after !== null || event.checkpoint_hash !== null) {
  add("error", "MISSION_EVENT_INTAKE_APPLICATION_NOT_PENDING", "Mission event intake journal and checkpoint results must be pending.", eventFileArg);
}
const { event_hash: suppliedEventHash, ...eventWithoutHash } = event;
if (!sha256Pattern.test(String(suppliedEventHash ?? "")) || suppliedEventHash !== hashValue(eventWithoutHash)) {
  add("error", "MISSION_EVENT_HASH_MISMATCH", "Mission event hash does not match canonical event content.", eventFileArg);
}
if (hasBlockingMissionStateIssue(issues) || !missionId || !eventId) {
  finish(SCRIPT_ID, issues, [], { advanced: false, mission_id: missionId || null, event_id: eventId || null });
}

const state = readMissionState(root, missionId);
issues.push(...validateMissionStateShape(state, missionId));
const preJournal = validateMissionJournal(root, missionId, Boolean(state));
issues.push(...preJournal.issues);
issues.push(...validateMissionCheckpoint(root, missionId, state, preJournal, Boolean(state)));
if (!state || hasBlockingMissionStateIssue(issues)) {
  finish(SCRIPT_ID, issues, [], { advanced: false, mission_id: missionId, event_id: eventId });
}

const currentStateHash = hashValue(state);
if (event.current_state_hash !== currentStateHash) {
  add("critical", "MISSION_EVENT_CURRENT_STATE_HASH_MISMATCH", "Mission event current_state_hash does not match current mission state.", eventFileArg, {
    expected: currentStateHash,
    actual: event.current_state_hash ?? null,
  });
  finish(SCRIPT_ID, issues, [], { advanced: false, mission_id: missionId, event_id: eventId });
}

const timestamp = nowIso();
const previousPhase = String(state.current_phase);
const eventType = String(event.event_type);
const legality = evaluateTransitionLegality(root, previousPhase, targetPhase, eventType);
issues.push(...legality.issues);
const preconditionResults = legality.preconditions.map(entry => ({
  precondition_id: entry.id,
  status: entry.satisfied ? "passed" : "missing",
  blocking: false,
  evidence_type: entry.evidence_type,
  evidence_path: entry.evidence_path,
  reason: entry.reason,
}));
const missingPreconditionCount = legality.preconditions.filter(entry => entry.required && !entry.satisfied).length;

if (hasBlockingMissionStateIssue(legality.issues)) {
  const blockedReason = legality.allowed ? "transition_precondition_provenance_invalid" : legality.reason;
  const appliedEventPath = writeAppliedEvent(event, missionId, eventId, {
    precondition_results: preconditionResults,
    transition_legality_result: {
      status: "failed",
      allowed: false,
      reason: blockedReason,
      expected_next_phase: legality.expected_next_phase,
    },
    journal_append_result: { status: "failed", event_sequence: null, state_hash_after: null },
    checkpoint_hash: null,
  });
  finish(SCRIPT_ID, issues, [appliedEventPath], {
    advanced: false,
    mission_id: missionId,
    event_id: eventId,
    event_path: appliedEventPath,
    previous_phase: previousPhase,
    target_phase: targetPhase,
    enforcement: "graph_illegal_blocked",
    transition_legality_allowed: false,
    transition_reason: blockedReason,
    expected_next_phase: legality.expected_next_phase,
    transition_preconditions: legality.preconditions,
    missing_precondition_count: missingPreconditionCount,
  });
}

const controllerEvent: JsonMap = {
  event_id: eventId,
  event_type: eventType,
  actor,
  route_id: ROUTE_ID,
  mission_id: missionId,
  timestamp,
  controller_mode: "observe",
  current_state_hash: currentStateHash,
  previous_phase: previousPhase,
  target_phase: targetPhase,
  transition_intent_reason: intent.reason,
  precondition_results: preconditionResults,
  transition_legality_result: {
    status: "passed",
    allowed: true,
    reason: legality.reason,
    expected_next_phase: legality.expected_next_phase,
  },
  enforcement: "warn_only",
};

state.controller_mode = "observe";
state.state_version = Number.isInteger(state.state_version) ? state.state_version : 1;
state.current_phase = targetPhase;
state.updated_at = timestamp;
state.last_event_id = eventId;
state.last_event_type = eventType;
state.controller_events = Array.isArray(state.controller_events) ? state.controller_events : [];
state.controller_events.push(controllerEvent);
writeMissionState(root, missionId, state);
const appended = appendMissionEvent(root, missionId, controllerEvent, state);
const postJournal = validateMissionJournal(root, missionId, true);
writeMissionCheckpoint(root, missionId, state, postJournal);
const checkpoint = readYamlFile(missionCheckpointPath(root, missionId));
const checkpointHash = hashValue(checkpoint);
const appliedEventPath = writeAppliedEvent(event, missionId, eventId, {
  precondition_results: preconditionResults,
  transition_legality_result: {
    status: "passed",
    allowed: true,
    reason: legality.reason,
    expected_next_phase: legality.expected_next_phase,
  },
  journal_append_result: {
    status: "appended",
    event_sequence: appended.event_sequence,
    state_hash_after: appended.state_hash_after,
  },
  checkpoint_hash: checkpointHash,
});

finish(SCRIPT_ID, issues, [
  `.ai/missions/${missionId}/mission-state.yaml`,
  `.ai/missions/${missionId}/mission-journal.ndjson`,
  `.ai/missions/${missionId}/mission-checkpoint.yaml`,
  appliedEventPath,
], {
  advanced: true,
  mission_id: missionId,
  event_id: eventId,
  event_path: appliedEventPath,
  event_sequence: appended.event_sequence,
  previous_phase: previousPhase,
  current_phase: targetPhase,
  current_state_hash: currentStateHash,
  state_hash_after: appended.state_hash_after,
  checkpoint_hash: checkpointHash,
  journal_event_count: postJournal.eventCount,
  controller_mode: "observe",
  enforcement: "warn_only",
  transition_legality_allowed: true,
  transition_reason: legality.reason,
  expected_next_phase: legality.expected_next_phase,
  transition_preconditions: legality.preconditions,
  missing_precondition_count: missingPreconditionCount,
});
