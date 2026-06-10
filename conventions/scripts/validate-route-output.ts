import fs from "node:fs";
import { expectedScriptIdFromRoute, finish, getArg, issue, parseStructuredOutput, readExecutorRoutes, resolveConventionsRoot, type Issue, type JsonMap } from "./lib/common.js";

const SCRIPT_ID = "validate-route-output";
const root = resolveConventionsRoot();
const routeId = getArg("route") ?? getArg("route-id") ?? getArg("route_id") ?? "";
const outputFile = getArg("output-file") ?? getArg("output_file");
const issues: Issue[] = [];
const routes = readExecutorRoutes(root);
const route = routeId ? routes.get(routeId) : undefined;

function readOutputText(): string {
  if (outputFile) {
    const candidate = outputFile.startsWith("/") ? outputFile : `${root}/${outputFile}`;
    if (!fs.existsSync(candidate)) {
      issues.push(issue("error", "ROUTE_OUTPUT_FILE_MISSING", `Route output file does not exist: ${outputFile}`));
      return "";
    }
    return fs.readFileSync(candidate, "utf8");
  }
  try {
    if (process.stdin.isTTY) return "";
    return fs.readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}


const universalValidationStatuses = new Set(["passed", "passed_with_warnings", "failed", "blocked", "not_applicable"]);
const validationSeverities = new Set(["info", "warning", "error", "critical"]);

function validateValidationIssueEntry(entry: unknown, index: number): void {
  if (!isPlainObject(entry)) {
    issues.push(issue("error", "ROUTE_OUTPUT_VALIDATION_RESULT_ISSUE_INVALID", `summary.validation_result.issues[${index}] must be an issue object`, undefined, { index }));
    return;
  }
  if (!validationSeverities.has(String(entry.severity))) {
    issues.push(issue("error", "ROUTE_OUTPUT_VALIDATION_RESULT_ISSUE_SEVERITY_INVALID", `summary.validation_result.issues[${index}].severity must be info, warning, error, or critical`, undefined, { index }));
  }
  if (typeof entry.code !== "string" || !entry.code.trim()) {
    issues.push(issue("error", "ROUTE_OUTPUT_VALIDATION_RESULT_ISSUE_CODE_INVALID", `summary.validation_result.issues[${index}].code must be a non-empty string`, undefined, { index }));
  }
  if (typeof entry.message !== "string" || !entry.message.trim()) {
    issues.push(issue("error", "ROUTE_OUTPUT_VALIDATION_RESULT_ISSUE_MESSAGE_INVALID", `summary.validation_result.issues[${index}].message must be a non-empty string`, undefined, { index }));
  }
}

function validateValidationEvidenceEntry(entry: unknown, index: number): void {
  if (!isPlainObject(entry)) {
    issues.push(issue("error", "ROUTE_OUTPUT_VALIDATION_RESULT_EVIDENCE_INVALID", `summary.validation_result.evidence[${index}] must be an evidence object`, undefined, { index }));
    return;
  }
  if (typeof entry.evidence_type !== "string" || !entry.evidence_type.trim()) {
    issues.push(issue("error", "ROUTE_OUTPUT_VALIDATION_RESULT_EVIDENCE_TYPE_INVALID", `summary.validation_result.evidence[${index}].evidence_type must be a non-empty string`, undefined, { index }));
  }
  if (typeof entry.path !== "string" || !entry.path.trim()) {
    issues.push(issue("error", "ROUTE_OUTPUT_VALIDATION_RESULT_EVIDENCE_PATH_INVALID", `summary.validation_result.evidence[${index}].path must be a non-empty string`, undefined, { index }));
  }
}

function validateEmbeddedValidationResult(parsed: JsonMap, validationResult: unknown): void {
  if (!isPlainObject(validationResult)) {
    issues.push(issue("error", "ROUTE_OUTPUT_VALIDATION_RESULT_INVALID", "summary.validation_result must be a universal validation result object"));
    return;
  }

  if (typeof validationResult.validation_id !== "string" || !validationResult.validation_id.trim()) {
    issues.push(issue("error", "ROUTE_OUTPUT_VALIDATION_RESULT_ID_INVALID", "summary.validation_result.validation_id must be a non-empty string"));
  }
  if (!universalValidationStatuses.has(String(validationResult.status))) {
    issues.push(issue("error", "ROUTE_OUTPUT_VALIDATION_RESULT_STATUS_INVALID", "summary.validation_result.status is not allowed"));
  }
  if (!validationSeverities.has(String(validationResult.severity))) {
    issues.push(issue("error", "ROUTE_OUTPUT_VALIDATION_RESULT_SEVERITY_INVALID", "summary.validation_result.severity must be info, warning, error, or critical"));
  }
  if (typeof validationResult.blocking !== "boolean") {
    issues.push(issue("error", "ROUTE_OUTPUT_VALIDATION_RESULT_BLOCKING_INVALID", "summary.validation_result.blocking must be boolean"));
  }

  if (!Array.isArray(validationResult.issues)) {
    issues.push(issue("error", "ROUTE_OUTPUT_VALIDATION_RESULT_ISSUES_INVALID", "summary.validation_result.issues must be a list"));
  } else {
    validationResult.issues.forEach((entry, index) => validateValidationIssueEntry(entry, index));
  }

  if (!Array.isArray(validationResult.evidence)) {
    issues.push(issue("error", "ROUTE_OUTPUT_VALIDATION_RESULT_EVIDENCE_INVALID", "summary.validation_result.evidence must be a list"));
  } else {
    validationResult.evidence.forEach((entry, index) => validateValidationEvidenceEntry(entry, index));
  }

  if (typeof validationResult.source_status === "string" && validationResult.source_status !== parsed.status) {
    issues.push(issue("error", "ROUTE_OUTPUT_VALIDATION_RESULT_SOURCE_STATUS_MISMATCH", "summary.validation_result.source_status must match route output status", undefined, { route_status: parsed.status, source_status: validationResult.source_status }));
  }
  if (typeof validationResult.source_script_id === "string" && typeof parsed.script_id === "string" && validationResult.source_script_id !== parsed.script_id) {
    issues.push(issue("error", "ROUTE_OUTPUT_VALIDATION_RESULT_SOURCE_ID_MISMATCH", "summary.validation_result.source_script_id must match route output script_id", undefined, { route_script_id: parsed.script_id, source_script_id: validationResult.source_script_id }));
  }
  if (typeof validationResult.route_id === "string" && routeId && validationResult.route_id !== routeId) {
    issues.push(issue("error", "ROUTE_OUTPUT_VALIDATION_RESULT_ROUTE_ID_MISMATCH", "summary.validation_result.route_id must match invoked route when present", undefined, { route_id: routeId, validation_result_route_id: validationResult.route_id }));
  }

  const legacyFailed = parsed.status === "fail";
  const validationFailed = validationResult.blocking === true || validationResult.status === "failed" || validationResult.status === "blocked";
  if (legacyFailed !== validationFailed) {
    issues.push(issue("error", "ROUTE_OUTPUT_VALIDATION_RESULT_POLICY_MISMATCH", "summary.validation_result must preserve the legacy route output pass/fail policy"));
  }
}

function validateIssueList(key: "errors" | "warnings" | "info", value: unknown): void {
  if (!Array.isArray(value)) {
    issues.push(issue("error", `ROUTE_OUTPUT_${key.toUpperCase()}_INVALID`, `Route output ${key} must be a list`));
    return;
  }

  value.forEach((entry, index) => {
    if (!isPlainObject(entry)) {
      issues.push(issue("error", "ROUTE_OUTPUT_ISSUE_ENTRY_INVALID", `Route output ${key}[${index}] must be an issue object`, undefined, { field: key, index }));
      return;
    }

    const severity = entry.severity;
    const code = entry.code;
    const message = entry.message;
    if (severity !== "info" && severity !== "warning" && severity !== "error" && severity !== "critical") {
      issues.push(issue("error", "ROUTE_OUTPUT_ISSUE_SEVERITY_INVALID", `Route output ${key}[${index}].severity must be info, warning, error, or critical`, undefined, { field: key, index }));
    }
    if (typeof code !== "string" || !code.trim()) {
      issues.push(issue("error", "ROUTE_OUTPUT_ISSUE_CODE_INVALID", `Route output ${key}[${index}].code must be a non-empty string`, undefined, { field: key, index }));
    }
    if (typeof message !== "string" || !message.trim()) {
      issues.push(issue("error", "ROUTE_OUTPUT_ISSUE_MESSAGE_INVALID", `Route output ${key}[${index}].message must be a non-empty string`, undefined, { field: key, index }));
    }
  });
}

if (!routeId) {
  issues.push(issue("error", "ROUTE_ID_MISSING", "Route output validation requires --route <route_id>"));
} else if (!route) {
  issues.push(issue("error", "UNKNOWN_EXECUTOR_ROUTE", `Unknown executor route: ${routeId}`));
}

const text = readOutputText();
const parsed = parseStructuredOutput(text);
if (!parsed) {
  issues.push(issue("error", "ROUTE_OUTPUT_UNPARSEABLE", "Route output must be YAML or JSON object using the standard script result shape"));
} else {
  if (typeof parsed.script_id !== "string" || !parsed.script_id.trim()) {
    issues.push(issue("error", "ROUTE_OUTPUT_SCRIPT_ID_INVALID", "Route output script_id must be a non-empty string"));
  } else if (route && parsed.script_id !== expectedScriptIdFromRoute(route)) {
    issues.push(issue("warning", "ROUTE_OUTPUT_SCRIPT_ID_UNEXPECTED", `Route output script_id ${parsed.script_id} does not match expected script id ${expectedScriptIdFromRoute(route)}`, undefined, { route_id: routeId }));
  }
  if (parsed.status !== "pass" && parsed.status !== "fail") {
    issues.push(issue("error", "ROUTE_OUTPUT_STATUS_INVALID", "Route output status must be pass or fail"));
  }

  validateIssueList("errors", parsed.errors);
  validateIssueList("warnings", parsed.warnings);
  validateIssueList("info", parsed.info);

  if ("outputs" in parsed) {
    if (!Array.isArray(parsed.outputs)) {
      issues.push(issue("error", "ROUTE_OUTPUT_OUTPUTS_INVALID", "Route output outputs must be a list when present"));
    } else {
      parsed.outputs.forEach((entry: unknown, index: number) => {
        if (typeof entry !== "string" || !entry.trim()) {
          issues.push(issue("error", "ROUTE_OUTPUT_OUTPUT_ENTRY_INVALID", `Route output outputs[${index}] must be a non-empty string`, undefined, { index }));
        }
      });
    }
  }
  if ("summary" in parsed && !isPlainObject(parsed.summary)) {
    issues.push(issue("error", "ROUTE_OUTPUT_SUMMARY_INVALID", "Route output summary must be an object when present"));
  }

  const routeIsValidation = route?.executor_type === "validation";
  if (isPlainObject(parsed.summary) && "validation_result" in parsed.summary) {
    validateEmbeddedValidationResult(parsed, parsed.summary.validation_result);
  } else if (routeIsValidation) {
    issues.push(issue("error", "ROUTE_OUTPUT_VALIDATION_RESULT_MISSING", "Validation route outputs must include summary.validation_result for normalized downstream consumption", undefined, { route_id: routeId }));
  }
}

finish(SCRIPT_ID, issues, [".ai/validation/validate-route-output.result.yaml"], {
  route_id: routeId || null,
  parsed_output: Boolean(parsed),
  output_contract_version: "1.0",
  controller_mode: "observe",
});
