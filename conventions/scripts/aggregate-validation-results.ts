import fs from "node:fs";
import path from "node:path";
import {
  canonicalHash,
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
  deriveDecision,
  highestSeverity,
  normalizeEnforcementLevel,
  validateValidationResultV2,
  type EnforcementLevel,
  type MachineDecision,
  type ValidationResultV2,
  type ValidationStatus,
} from "./validation-result-common.js";

const SCRIPT_ID = "aggregate-validation-results";
const root = resolveConventionsRoot();
const issues: Issue[] = [];
const inputArgs = (getArg("inputs") ?? "").split(",").map(value => value.trim()).filter(Boolean);
const decisionRank = new Map<MachineDecision, number>([
  ["not_applicable", 0],
  ["continue", 1],
  ["continue_with_warning", 2],
  ["observe_failure", 3],
  ["revise", 4],
  ["block", 5],
]);

if (inputArgs.length === 0) {
  issues.push(issue("error", "VALIDATION_AGGREGATE_INPUTS_MISSING", "Aggregation requires --inputs <comma-separated validation result paths>"));
}

const results: ValidationResultV2[] = [];
for (const input of inputArgs) {
  const candidate = path.isAbsolute(input) ? input : path.join(root, input);
  if (!fs.existsSync(candidate)) {
    issues.push(issue("error", "VALIDATION_AGGREGATE_INPUT_MISSING", `Validation result does not exist: ${input}`));
    continue;
  }
  let parsed: JsonMap;
  try {
    parsed = readYamlFile(candidate);
  } catch (error) {
    issues.push(issue("error", "VALIDATION_AGGREGATE_INPUT_UNREADABLE", `Validation result could not be parsed: ${input}`, input, String(error)));
    continue;
  }
  const validationIssues = validateValidationResultV2(root, parsed);
  if (validationIssues.length > 0) {
    issues.push(...validationIssues.map(entry => ({ ...entry, file: entry.file ?? input })));
    continue;
  }
  results.push(parsed as ValidationResultV2);
}

const requestedEnforcement = getArg("enforcement-level") ?? getArg("enforcement_level")
  ?? results.reduce<EnforcementLevel>((selected, result) => {
    const order: EnforcementLevel[] = ["observe", "warn", "enforce", "certify"];
    return order.indexOf(result.enforcement_level) > order.indexOf(selected) ? result.enforcement_level : selected;
  }, "observe");
const enforcementLevel = normalizeEnforcementLevel(root, requestedEnforcement, issues);

let outputPath: string | undefined;
let aggregate: JsonMap | undefined;
if (results.length > 0 && !issues.some(entry => entry.severity === "error" || entry.severity === "critical")) {
  const statuses = results.map(result => result.status);
  const status: ValidationStatus = statuses.includes("blocked")
    ? "blocked"
    : statuses.includes("failed")
      ? "failed"
      : statuses.includes("passed_with_warnings")
        ? "passed_with_warnings"
        : statuses.every(value => value === "not_applicable")
          ? "not_applicable"
          : "passed";
  const machineDecision = results.reduce<MachineDecision>((selected, result) =>
    (decisionRank.get(result.machine_decision) ?? 0) > (decisionRank.get(selected) ?? 0)
      ? result.machine_decision
      : selected, "not_applicable");
  const aggregateDecision = deriveDecision(status, enforcementLevel);
  const enforcedMachineDecision = (decisionRank.get(aggregateDecision.machineDecision) ?? 0) > (decisionRank.get(machineDecision) ?? 0)
    ? aggregateDecision.machineDecision
    : machineDecision;
  const blocking = results.some(result => result.blocking) || aggregateDecision.blocking;
  const failureCodes = [...new Set(results.flatMap(result => result.failure_codes))];
  const evidenceRefs = [...new Map(results.flatMap(result => result.evidence_refs).map(entry => [canonicalHash(entry), entry])).values()];
  const artifactRefs = [...new Map(results.flatMap(result => result.artifact_refs).map(entry => [canonicalHash(entry), entry])).values()];
  const aggregateId = getArg("aggregate-id") ?? getArg("aggregate_id") ?? `aggregate_${canonicalHash(results.map(result => result.output_hash)).slice(0, 24)}`;
  const timestamp = getArg("timestamp") ?? new Date().toISOString();
  const withoutHash: JsonMap = {
    artifact: "validation_result_aggregate_v2",
    schema_version: "2.0",
    aggregate_id: aggregateId,
    subject: {
      subject_type: "validation_aggregate",
      subject_id: aggregateId,
    },
    status,
    severity: highestSeverity(results.flatMap(result => result.issues)),
    blocking,
    enforcement_level: enforcementLevel,
    machine_decision: enforcedMachineDecision,
    result_count: results.length,
    result_refs: inputArgs.map((input, index) => ({
      path: input,
      validation_id: results[index]?.validation_id ?? null,
      output_hash: results[index]?.output_hash ?? null,
    })),
    failure_codes: failureCodes,
    evidence_refs: evidenceRefs,
    artifact_refs: artifactRefs,
    remediation_hint: failureCodes.length
      ? `Resolve aggregate validation failures: ${failureCodes.join(", ")}.`
      : "No remediation required.",
    timestamp,
    input_hash: canonicalHash(results.map(result => result.output_hash)),
    ...(getArg("mission-id") ? { mission_id: getArg("mission-id") } : {}),
    ...(getArg("phase-id") ? { phase_id: getArg("phase-id") } : {}),
  };
  aggregate = {
    ...withoutHash,
    output_hash: canonicalHash(withoutHash),
  };
  outputPath = ".ai/validation/validation-result-aggregate.yaml";
  writeYamlFile(path.join(root, outputPath), aggregate);
}

finish(SCRIPT_ID, issues, [
  ...(outputPath ? [outputPath] : []),
  ".ai/validation/aggregate-validation-results.result.yaml",
], {
  contract_version: "2.0",
  aggregate_path: outputPath ?? null,
  result_count: results.length,
  status: aggregate?.status ?? null,
  blocking: aggregate?.blocking ?? null,
  machine_decision: aggregate?.machine_decision ?? null,
  output_hash: aggregate?.output_hash ?? null,
});
