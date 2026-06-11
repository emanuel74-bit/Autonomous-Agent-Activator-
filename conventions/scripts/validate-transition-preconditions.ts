import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  buildUniversalValidationResult,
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
  evaluateTransitionLegality,
  hashValue,
  hasBlockingMissionStateIssue,
  missionIdFromArgs,
  readMissionState,
  validateMissionCheckpoint,
  validateMissionJournal,
  validateMissionStateShape,
} from "./mission-controller-common.js";

const SCRIPT_ID = "validate-transition-preconditions";
const ROUTE_ID = "validate_transition_preconditions";
const root = resolveConventionsRoot();
const issues: Issue[] = [];
const outputPath = ".ai/validation/transition-preconditions.yaml";
const validationPath = ".ai/validation/validate-transition-preconditions.result.yaml";

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as JsonMap)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, canonicalize(child)]),
    );
  }
  return value;
}

function canonicalHash(value: unknown): string {
  return crypto.createHash("sha256").update(JSON.stringify(canonicalize(value))).digest("hex");
}

const eventFileArg = getArg("event-file");
let missionEvent: JsonMap = {};
if (eventFileArg) {
  const eventFilePath = path.isAbsolute(eventFileArg) ? path.resolve(eventFileArg) : path.resolve(root, eventFileArg);
  try {
    if (!fs.existsSync(eventFilePath)) issues.push(issue("error", "TRANSITION_PRECONDITION_EVENT_FILE_MISSING", "Mission event file does not exist.", eventFileArg));
    else missionEvent = readYamlFile(eventFilePath);
  } catch (error) {
    issues.push(issue("error", "TRANSITION_PRECONDITION_EVENT_FILE_UNREADABLE", "Mission event file could not be parsed.", eventFileArg, String(error)));
  }
}

const missionId = missionIdFromArgs(typeof missionEvent.mission_id === "string" ? missionEvent.mission_id : undefined);
const eventIntent = missionEvent.transition_intent && typeof missionEvent.transition_intent === "object"
  ? missionEvent.transition_intent as JsonMap
  : {};
const currentStateHash = getArg("current-state-hash") ?? getArg("current_state_hash")
  ?? (typeof missionEvent.current_state_hash === "string" ? missionEvent.current_state_hash : undefined);
const targetPhase = getArg("target-phase") ?? getArg("to-phase") ?? getArg("to_phase") ?? getArg("phase")
  ?? (typeof eventIntent.target_phase === "string" ? eventIntent.target_phase : undefined);
const eventType = getArg("event-type") ?? getArg("event")
  ?? (typeof missionEvent.event_type === "string" ? missionEvent.event_type : "advance_requested");

if (!missionId) issues.push(issue("error", "MISSION_ID_INVALID", "Mission id must be a non-empty path-safe identifier."));
if (!currentStateHash) issues.push(issue("critical", "TRANSITION_PRECONDITION_STATE_HASH_MISSING", "Transition precondition validation requires --current-state-hash."));
if (!targetPhase?.trim()) issues.push(issue("error", "TRANSITION_PRECONDITION_TARGET_MISSING", "Transition precondition validation requires --target-phase."));

const state = missionId ? readMissionState(root, missionId) : undefined;
if (missionId) {
  issues.push(...validateMissionStateShape(state, missionId));
  const journal = validateMissionJournal(root, missionId, Boolean(state));
  issues.push(...journal.issues);
  issues.push(...validateMissionCheckpoint(root, missionId, state, journal, Boolean(state)));
}
if (state && currentStateHash && currentStateHash !== hashValue(state)) {
  issues.push(issue("critical", "TRANSITION_PRECONDITION_STATE_HASH_MISMATCH", "Supplied current state hash does not match mission state.", `.ai/missions/${missionId}/mission-state.yaml`));
}

let evaluation = null;
if (state && targetPhase?.trim() && !hasBlockingMissionStateIssue(issues)) {
  evaluation = evaluateTransitionLegality(root, String(state.current_phase), targetPhase.trim(), eventType);
  issues.push(...evaluation.issues);
}

const missingPreconditionCount = evaluation?.preconditions.filter(entry => entry.required && !entry.satisfied).length ?? 0;
const hasErrors = issues.some(entry => entry.severity === "error" || entry.severity === "critical");
const hasWarnings = issues.some(entry => entry.severity === "warning");
const input = {
  mission_id: missionId || null,
  current_state_hash: currentStateHash ?? null,
  current_phase: state?.current_phase ?? null,
  target_phase: targetPhase ?? null,
  event_type: eventType,
};
const resultWithoutHash = {
  artifact: "transition_precondition_result",
  schema_version: "1.0",
  generated_by: SCRIPT_ID,
  route_id: ROUTE_ID,
  mission_id: missionId || null,
  current_state_hash: currentStateHash ?? null,
  current_phase: state?.current_phase ?? null,
  target_phase: targetPhase ?? null,
  event_type: eventType,
  transition_allowed: evaluation?.allowed ?? false,
  transition_reason: evaluation?.reason ?? "evaluation_not_run",
  preconditions: evaluation?.preconditions ?? [],
  missing_precondition_count: missingPreconditionCount,
  status: hasErrors ? "blocked" : hasWarnings ? "passed_with_warnings" : "passed",
  blocking: hasErrors,
  input_hash: canonicalHash(input),
};
const result = {
  ...resultWithoutHash,
  output_hash: canonicalHash(resultWithoutHash),
};
writeYamlFile(path.join(root, outputPath), result);

finish(SCRIPT_ID, issues, [outputPath, validationPath], {
  mission_id: missionId || null,
  current_phase: state?.current_phase ?? null,
  target_phase: targetPhase ?? null,
  transition_allowed: result.transition_allowed,
  transition_reason: result.transition_reason,
  missing_precondition_count: missingPreconditionCount,
  blocking: result.blocking,
  validation_result: buildUniversalValidationResult(SCRIPT_ID, issues, {
    route_id: ROUTE_ID,
    mission_id: missionId || undefined,
    evidence: [
      ...(missionId ? [{ evidence_type: "mission_state", path: `.ai/missions/${missionId}/mission-state.yaml`, producer_route: "initialize_mission", hash: currentStateHash ?? null }] : []),
      { evidence_type: "transition_precondition_result", path: outputPath, producer_route: ROUTE_ID, hash: result.output_hash },
    ],
    summary: {
      target_phase: targetPhase ?? null,
      transition_allowed: result.transition_allowed,
      missing_precondition_count: missingPreconditionCount,
      blocking: result.blocking,
    },
  }),
});
