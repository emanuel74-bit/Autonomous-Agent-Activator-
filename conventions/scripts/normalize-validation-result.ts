import fs from "node:fs";
import path from "node:path";
import {
  finish,
  getArg,
  issue,
  parseStructuredOutput,
  resolveConventionsRoot,
  writeYamlFile,
  type Issue,
  type JsonMap,
} from "./lib/common.js";
import { normalizeValidationResult } from "./validation-result-common.js";

const SCRIPT_ID = "normalize-validation-result";
const root = resolveConventionsRoot();
const inputFile = getArg("input-file") ?? getArg("input_file");
const issues: Issue[] = [];

function readInput(): JsonMap | undefined {
  let text = "";
  if (inputFile) {
    const candidate = path.isAbsolute(inputFile) ? inputFile : path.join(root, inputFile);
    if (!fs.existsSync(candidate)) {
      issues.push(issue("error", "VALIDATION_RESULT_FILE_MISSING", `Validation result file does not exist: ${inputFile}`));
      return undefined;
    }
    text = fs.readFileSync(candidate, "utf8");
  } else {
    try {
      if (!process.stdin.isTTY) text = fs.readFileSync(0, "utf8");
    } catch {
      text = "";
    }
  }
  const parsed = parseStructuredOutput(text);
  if (!parsed) issues.push(issue("error", "VALIDATION_RESULT_UNPARSEABLE", "Validation result must be a YAML or JSON object"));
  return parsed;
}

const parsed = readInput();
const normalized = parsed
  ? normalizeValidationResult(root, parsed, {
    validatorRouteId: getArg("route") ?? getArg("validator-route-id") ?? getArg("validator_route_id"),
    subject: getArg("subject-id")
      ? { subject_type: getArg("subject-type") ?? "validation_subject", subject_id: getArg("subject-id") }
      : undefined,
    enforcementLevel: getArg("enforcement-level") ?? getArg("enforcement_level"),
    missionId: getArg("mission-id") ?? getArg("mission_id"),
    phaseId: getArg("phase-id") ?? getArg("phase_id"),
    timestamp: getArg("timestamp"),
  })
  : { issues: [], legacy: false };
issues.push(...normalized.issues);
if (normalized.legacy && !issues.some(entry => entry.severity === "error" || entry.severity === "critical")) {
  issues.push(issue("warning", "VALIDATION_RESULT_LEGACY_NORMALIZED", "Legacy validation result was normalized to contract v2"));
}

let outputPath: string | undefined;
if (normalized.result && !issues.some(entry => entry.severity === "error" || entry.severity === "critical")) {
  outputPath = `.ai/validation/normalized/${normalized.result.validation_id}.yaml`;
  writeYamlFile(path.join(root, outputPath), normalized.result);
}

finish(SCRIPT_ID, issues, [
  ...(outputPath ? [outputPath] : []),
  ".ai/validation/normalize-validation-result.result.yaml",
], {
  contract_version: "2.0",
  normalized: Boolean(outputPath),
  legacy_source: normalized.legacy,
  normalized_result_path: outputPath ?? null,
  output_hash: normalized.result?.output_hash ?? null,
});
