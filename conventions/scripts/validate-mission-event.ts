import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  buildUniversalValidationResult,
  finish,
  getArg,
  issue,
  readExecutorRoutes,
  readYamlFile,
  resolveConventionsRoot,
  type Issue,
  type JsonMap,
} from "./lib/common.js";
import {
  hashValue,
  missionCheckpointPath,
  readMissionState,
  validateMissionCheckpoint,
  validateMissionJournal,
  validateMissionStateShape,
} from "./mission-controller-common.js";

const SCRIPT_ID = "validate-mission-event";
const ROUTE_ID = "validate_mission_event";
const root = resolveConventionsRoot();
const issues: Issue[] = [];
const validationPath = ".ai/validation/validate-mission-event.result.yaml";
const inputArg = getArg("input-file");
const sha256Pattern = /^[a-f0-9]{64}$/;

function isRecord(value: unknown): value is JsonMap {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, canonicalize(child)]),
    );
  }
  return value;
}

function canonicalHash(value: unknown): string {
  return crypto.createHash("sha256").update(JSON.stringify(canonicalize(value))).digest("hex");
}

function add(severity: Issue["severity"], code: string, message: string, file?: string, detail?: JsonMap): void {
  issues.push(issue(severity, code, message, file, detail));
}

if (!inputArg) {
  add("error", "MISSION_EVENT_INPUT_MISSING", "Mission event validation requires --input-file <mission event yaml>.");
  finish(SCRIPT_ID, issues, [validationPath], {
    validation_result: buildUniversalValidationResult(SCRIPT_ID, issues, { route_id: ROUTE_ID }),
  });
}

const inputPath = path.isAbsolute(inputArg) ? path.resolve(inputArg) : path.resolve(root, inputArg);
let event: JsonMap = {};
try {
  if (!fs.existsSync(inputPath)) add("error", "MISSION_EVENT_INPUT_NOT_FOUND", "Mission event input file does not exist.", inputArg);
  else event = readYamlFile(inputPath);
} catch (error) {
  add("error", "MISSION_EVENT_INPUT_UNREADABLE", "Mission event input file could not be parsed.", inputArg, { error: String(error) });
}

const requiredFields = [
  "artifact", "schema_version", "event_id", "event_stage", "mission_id", "current_state_hash",
  "event_type", "actor", "route_id", "transition_intent", "precondition_results",
  "transition_legality_result", "journal_append_result", "checkpoint_hash", "event_hash",
];
for (const field of requiredFields) {
  if (!(field in event)) add("error", "MISSION_EVENT_REQUIRED_FIELD_MISSING", `Mission event is missing required field ${field}.`, inputArg, { field });
}
if (event.artifact !== "mission_event" || event.schema_version !== "1.0") {
  add("error", "MISSION_EVENT_IDENTITY_INVALID", "Mission event artifact identity or schema version is invalid.", inputArg);
}
if (!["intake", "applied"].includes(String(event.event_stage))) {
  add("error", "MISSION_EVENT_STAGE_INVALID", "Mission event stage must be intake or applied.", inputArg);
}
for (const field of ["event_id", "mission_id", "event_type", "route_id"]) {
  if (typeof event[field] !== "string" || !event[field].trim()) add("error", "MISSION_EVENT_STRING_FIELD_INVALID", `Mission event ${field} must be a non-empty string.`, inputArg, { field });
}
if (!sha256Pattern.test(String(event.current_state_hash ?? ""))) {
  add("error", "MISSION_EVENT_CURRENT_STATE_HASH_INVALID", "Mission event current_state_hash must be lowercase SHA-256.", inputArg);
}

const actor = isRecord(event.actor) ? event.actor : {};
if (typeof actor.actor_type !== "string" || !actor.actor_type.trim() || typeof actor.actor_id !== "string" || !actor.actor_id.trim()) {
  add("error", "MISSION_EVENT_ACTOR_INVALID", "Mission event actor must contain non-empty actor_type and actor_id.", inputArg);
}
const transitionIntent = isRecord(event.transition_intent) ? event.transition_intent : {};
if (typeof transitionIntent.target_phase !== "string" || !transitionIntent.target_phase.trim() || typeof transitionIntent.reason !== "string" || !transitionIntent.reason.trim()) {
  add("error", "MISSION_EVENT_TRANSITION_INTENT_INVALID", "Mission event transition_intent must contain target_phase and reason.", inputArg);
}
if (!Array.isArray(event.precondition_results)) {
  add("error", "MISSION_EVENT_PRECONDITION_RESULTS_INVALID", "Mission event precondition_results must be a list.", inputArg);
} else {
  event.precondition_results.forEach((entry: unknown, index: number) => {
    if (!isRecord(entry) || typeof entry.precondition_id !== "string" || typeof entry.status !== "string" || typeof entry.blocking !== "boolean") {
      add("error", "MISSION_EVENT_PRECONDITION_RESULT_INVALID", "Mission event precondition result is malformed.", inputArg, { index });
    }
  });
}

const legality = isRecord(event.transition_legality_result) ? event.transition_legality_result : {};
if (!["pending", "passed", "failed"].includes(String(legality.status)) || !(typeof legality.allowed === "boolean" || legality.allowed === null)) {
  add("error", "MISSION_EVENT_LEGALITY_RESULT_INVALID", "Mission event transition_legality_result is malformed.", inputArg);
}
const journal = isRecord(event.journal_append_result) ? event.journal_append_result : {};
if (!["pending", "appended", "failed"].includes(String(journal.status))) {
  add("error", "MISSION_EVENT_JOURNAL_RESULT_INVALID", "Mission event journal_append_result status is invalid.", inputArg);
}

const routes = readExecutorRoutes(root);
const route = typeof event.route_id === "string" ? routes.get(event.route_id) : undefined;
if (!route || route.executor_type !== "mission_controller") {
  add("error", "MISSION_EVENT_ROUTE_INVALID", "Mission event route_id must reference a declared mission-controller route.", inputArg);
}

if (event.event_stage === "intake") {
  if (legality.status !== "pending" || legality.allowed !== null) {
    add("error", "MISSION_EVENT_INTAKE_LEGALITY_NOT_PENDING", "Intake event legality result must remain pending with allowed null.", inputArg);
  }
  if (journal.status !== "pending" || journal.event_sequence !== null || journal.state_hash_after !== null) {
    add("error", "MISSION_EVENT_INTAKE_JOURNAL_NOT_PENDING", "Intake event journal result must remain pending.", inputArg);
  }
  if (event.checkpoint_hash !== null) {
    add("error", "MISSION_EVENT_INTAKE_CHECKPOINT_PRESENT", "Intake event checkpoint_hash must be null.", inputArg);
  }
  if (typeof event.mission_id === "string") {
    const state = readMissionState(root, event.mission_id);
    if (!state) add("critical", "MISSION_EVENT_STATE_MISSING", "Mission event mission state does not exist.", inputArg);
    else if (event.current_state_hash !== hashValue(state)) {
      add("critical", "MISSION_EVENT_CURRENT_STATE_HASH_MISMATCH", "Mission event current_state_hash does not match current mission state.", inputArg);
    }
  }
}

if (event.event_stage === "applied") {
  if (legality.status === "pending") add("error", "MISSION_EVENT_APPLIED_LEGALITY_PENDING", "Applied event legality result cannot remain pending.", inputArg);
  if (journal.status === "appended") {
    if (!Number.isInteger(journal.event_sequence) || !sha256Pattern.test(String(journal.state_hash_after ?? ""))) {
      add("error", "MISSION_EVENT_APPLIED_JOURNAL_INVALID", "Applied appended event requires event_sequence and state_hash_after.", inputArg);
    }
    if (!sha256Pattern.test(String(event.checkpoint_hash ?? ""))) {
      add("error", "MISSION_EVENT_APPLIED_CHECKPOINT_HASH_INVALID", "Applied appended event requires checkpoint_hash.", inputArg);
    }
    if (typeof event.mission_id === "string") {
      const state = readMissionState(root, event.mission_id);
      issues.push(...validateMissionStateShape(state, event.mission_id));
      const missionJournal = validateMissionJournal(root, event.mission_id, true);
      issues.push(...missionJournal.issues);
      issues.push(...validateMissionCheckpoint(root, event.mission_id, state, missionJournal, true));
      const checkpointPath = missionCheckpointPath(root, event.mission_id);
      const checkpoint = fs.existsSync(checkpointPath) ? readYamlFile(checkpointPath) : undefined;
      if (missionJournal.lastEvent?.event_id !== event.event_id
        || missionJournal.lastEvent?.event_sequence !== journal.event_sequence
        || missionJournal.lastEvent?.state_hash_after !== journal.state_hash_after) {
        add("error", "MISSION_EVENT_APPLIED_JOURNAL_MISMATCH", "Applied mission event does not match the latest journal event.", inputArg);
      }
      if (!state || journal.state_hash_after !== hashValue(state)) {
        add("error", "MISSION_EVENT_APPLIED_STATE_HASH_MISMATCH", "Applied mission event state_hash_after does not match current mission state.", inputArg);
      }
      if (!checkpoint || event.checkpoint_hash !== hashValue(checkpoint)) {
        add("error", "MISSION_EVENT_APPLIED_CHECKPOINT_MISMATCH", "Applied mission event checkpoint_hash does not match the mission checkpoint.", inputArg);
      }
    }
  }
}

const { event_hash: suppliedHash, ...eventWithoutHash } = event;
const expectedHash = canonicalHash(eventWithoutHash);
if (!sha256Pattern.test(String(suppliedHash ?? "")) || suppliedHash !== expectedHash) {
  add("error", "MISSION_EVENT_HASH_MISMATCH", "Mission event hash does not match canonical event content.", inputArg, {
    expected: expectedHash,
    actual: suppliedHash,
  });
}

finish(SCRIPT_ID, issues, [validationPath], {
  valid_event: !issues.some(entry => entry.severity === "error" || entry.severity === "critical"),
  mission_id: event.mission_id ?? null,
  event_id: event.event_id ?? null,
  event_stage: event.event_stage ?? null,
  event_type: event.event_type ?? null,
  validation_result: buildUniversalValidationResult(SCRIPT_ID, issues, {
    route_id: ROUTE_ID,
    mission_id: typeof event.mission_id === "string" ? event.mission_id : undefined,
    evidence: inputArg ? [{ evidence_type: "mission_event", path: inputArg, producer_route: String(event.route_id ?? "unknown"), hash: suppliedHash ?? null }] : [],
    summary: {
      event_id: event.event_id ?? null,
      event_stage: event.event_stage ?? null,
      event_type: event.event_type ?? null,
    },
  }),
});
