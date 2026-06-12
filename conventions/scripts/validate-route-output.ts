import fs from "node:fs";
import path from "node:path";
import {
  asArray,
  canonicalHash,
  expectedScriptIdFromRoute,
  finish,
  getArg,
  globMatches,
  isJsonMap,
  issue,
  parseStructuredOutput,
  readExecutorRoutes,
  readYamlFile,
  resolveConventionsRoot,
  writeYamlFile,
  type Issue,
  type JsonMap,
} from "./lib/common.js";

const SCRIPT_ID = "validate-route-output";
const root = resolveConventionsRoot();
const routeId = getArg("route") ?? getArg("route-id") ?? getArg("route_id") ?? "";
const outputFile = getArg("output-file") ?? getArg("output_file");
const invocationFile = getArg("invocation-file") ?? getArg("invocation_file");
const issues: Issue[] = [];
const routes = readExecutorRoutes(root);
const route = routeId ? routes.get(routeId) : undefined;
const sha256Pattern = /^[a-f0-9]{64}$/;

function resolveInputPath(value: string): string {
  return path.isAbsolute(value) ? path.resolve(value) : path.resolve(root, value);
}

function readOutputText(): string {
  if (outputFile) {
    const candidate = resolveInputPath(outputFile);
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

function validateIssueList(key: "errors" | "warnings" | "info", value: unknown): void {
  if (!Array.isArray(value)) {
    issues.push(issue("error", `ROUTE_OUTPUT_${key.toUpperCase()}_INVALID`, `Route output ${key} must be a list`));
    return;
  }

  value.forEach((entry, index) => {
    if (!isJsonMap(entry)) {
      issues.push(issue("error", "ROUTE_OUTPUT_ISSUE_ENTRY_INVALID", `Route output ${key}[${index}] must be an issue object`, undefined, { field: key, index }));
      return;
    }
    if (!["info", "warning", "error", "critical"].includes(String(entry.severity))) {
      issues.push(issue("error", "ROUTE_OUTPUT_ISSUE_SEVERITY_INVALID", `Route output ${key}[${index}].severity must be info, warning, error, or critical`, undefined, { field: key, index }));
    }
    if (typeof entry.code !== "string" || !entry.code.trim()) {
      issues.push(issue("error", "ROUTE_OUTPUT_ISSUE_CODE_INVALID", `Route output ${key}[${index}].code must be a non-empty string`, undefined, { field: key, index }));
    }
    if (typeof entry.message !== "string" || !entry.message.trim()) {
      issues.push(issue("error", "ROUTE_OUTPUT_ISSUE_MESSAGE_INVALID", `Route output ${key}[${index}].message must be a non-empty string`, undefined, { field: key, index }));
    }
  });
}

function outputPaths(value: unknown): string[] {
  if (!Array.isArray(value)) {
    issues.push(issue("error", "ROUTE_OUTPUT_OUTPUTS_INVALID", "Route output outputs must be a list"));
    return [];
  }
  const values: string[] = [];
  value.forEach((entry, index) => {
    if (typeof entry !== "string" || !entry.trim()) {
      issues.push(issue("error", "ROUTE_OUTPUT_OUTPUT_ENTRY_INVALID", `Route output outputs[${index}] must be a non-empty string`, undefined, { index }));
    } else {
      values.push(entry.trim().replace(/\\/g, "/"));
    }
  });
  return values;
}

function inferSideEffects(paths: string[]): string[] {
  const observed = new Set<string>();
  for (const outputPath of paths) {
    if (outputPath.startsWith(".ai/validation/")) observed.add("write_validation_artifact");
    else if (outputPath.startsWith(".ai/reports/")) observed.add("write_report_artifact");
    else if (outputPath.startsWith(".ai/release/")) observed.add("create_release_artifact");
    else if (outputPath.startsWith(".ai/")) observed.add("write_runtime_artifact");
  }
  return [...observed];
}

function evidenceRefs(parsed: JsonMap): JsonMap[] {
  const candidates = [
    parsed.evidence_refs,
    parsed.summary?.evidence,
    parsed.summary?.validation_result?.evidence,
  ];
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) return candidate.filter(isJsonMap);
  }
  return [];
}

function validateInvocation(value: JsonMap, expectedRouteId: string): void {
  const requiredFields = ["contract_version", "invocation_id", "route_id", "route_version", "caller_id", "enforcement_level", "supplied_inputs", "input_hash"];
  for (const field of requiredFields) {
    if (!(field in value)) issues.push(issue("error", "ROUTE_INVOCATION_FIELD_MISSING", `Invocation record is missing required field ${field}`, invocationFile));
  }
  if (value.contract_version !== "2.0" || value.route_id !== expectedRouteId || value.route_version !== route?.route_version) {
    issues.push(issue("error", "ROUTE_INVOCATION_IDENTITY_MISMATCH", "Invocation record does not match the resolved route contract", invocationFile));
  }
  const { input_hash: suppliedHash, ...withoutHash } = value;
  const expectedHash = canonicalHash(withoutHash);
  if (!sha256Pattern.test(String(suppliedHash ?? "")) || suppliedHash !== expectedHash) {
    issues.push(issue("error", "ROUTE_INVOCATION_HASH_MISMATCH", "Invocation input hash does not match canonical invocation content", invocationFile));
  }
}

if (!routeId) {
  issues.push(issue("error", "ROUTE_ID_MISSING", "Route output validation requires --route <route_id>"));
} else if (!route) {
  issues.push(issue("error", "UNKNOWN_EXECUTOR_ROUTE", `Unknown executor route: ${routeId}`));
}

let invocation: JsonMap | undefined;
if (invocationFile) {
  const candidate = resolveInputPath(invocationFile);
  try {
    if (!fs.existsSync(candidate)) {
      issues.push(issue("error", "ROUTE_INVOCATION_FILE_MISSING", `Route invocation file does not exist: ${invocationFile}`));
    } else {
      invocation = readYamlFile(candidate);
      if (route) validateInvocation(invocation, routeId);
    }
  } catch (error) {
    issues.push(issue("error", "ROUTE_INVOCATION_FILE_UNREADABLE", `Route invocation file could not be parsed: ${invocationFile}`, invocationFile, String(error)));
  }
}

const text = readOutputText();
const parsed = parseStructuredOutput(text);
if (!parsed) {
  issues.push(issue("error", "ROUTE_OUTPUT_UNPARSEABLE", "Route output must be a YAML or JSON object"));
}

const syntheticInvocationWithoutHash: JsonMap = {
  contract_version: "2.0",
  invocation_id: `inv_${canonicalHash({ route_id: routeId, output: parsed ?? null }).slice(0, 24)}`,
  route_id: routeId,
  route_version: route?.route_version ?? "2.0",
  caller_id: "central_executor",
  enforcement_level: getArg("enforcement-level") ?? getArg("enforcement_level") ?? "observe",
  supplied_inputs: {},
};
if (!invocation) {
  invocation = {
    ...syntheticInvocationWithoutHash,
    input_hash: canonicalHash(syntheticInvocationWithoutHash),
  };
}

const enforcementLevel = String(invocation.enforcement_level ?? "observe");
const isV2Output = parsed?.contract_version === "2.0";
if (parsed && !isV2Output) {
  if (enforcementLevel === "certify") {
    issues.push(issue("error", "ROUTE_OUTPUT_LEGACY_FORBIDDEN", `Certification rejects legacy-only output from route ${routeId}`));
  } else {
    issues.push(issue("warning", "ROUTE_OUTPUT_LEGACY_NORMALIZED", `Legacy route output was normalized to contract v2 for route ${routeId}`, undefined, {
      route_id: routeId,
      enforcement_level: enforcementLevel,
      legacy_normalization_expiration: route?.legacy_normalization_expiration ?? null,
    }));
  }
}

if (parsed) {
  if (typeof parsed.script_id !== "string" || !parsed.script_id.trim()) {
    issues.push(issue("error", "ROUTE_OUTPUT_SCRIPT_ID_INVALID", "Route output script_id must be a non-empty string"));
  } else if (route && parsed.script_id !== expectedScriptIdFromRoute(route)) {
    issues.push(issue("error", "ROUTE_OUTPUT_SCRIPT_ID_UNEXPECTED", `Route output script_id ${parsed.script_id} does not match expected script id ${expectedScriptIdFromRoute(route)}`, undefined, { route_id: routeId }));
  }
  if (parsed.status !== "pass" && parsed.status !== "fail") {
    issues.push(issue("error", "ROUTE_OUTPUT_STATUS_INVALID", "Route output status must be pass or fail"));
  }

  validateIssueList("errors", parsed.errors);
  validateIssueList("warnings", parsed.warnings);
  validateIssueList("info", parsed.info);
  if (parsed.status === "pass" && Array.isArray(parsed.errors) && parsed.errors.length > 0) {
    issues.push(issue("error", "ROUTE_OUTPUT_STATUS_ISSUES_INCONSISTENT", "Route output cannot pass while errors are present"));
  }
  if (parsed.status === "fail" && Array.isArray(parsed.errors) && parsed.errors.length === 0) {
    issues.push(issue("error", "ROUTE_OUTPUT_STATUS_ISSUES_INCONSISTENT", "Route output cannot fail without at least one error or critical issue"));
  }
  if ("summary" in parsed && !isJsonMap(parsed.summary)) {
    issues.push(issue("error", "ROUTE_OUTPUT_SUMMARY_INVALID", "Route output summary must be an object when present"));
  }
}

const outputs = parsed ? outputPaths(parsed.outputs ?? []) : [];
if (route) {
  const allowedWritePaths = asArray(route.allowed_write_paths);
  for (const output of outputs) {
    if (output.startsWith(".ai/") && !allowedWritePaths.some(allowed => globMatches(allowed, output))) {
      issues.push(issue("error", "ROUTE_OUTPUT_WRITE_PATH_UNDECLARED", `Route ${routeId} output path is not allowed by its contract: ${output}`, undefined, {
        route_id: routeId,
        output,
        allowed_write_paths: allowedWritePaths,
      }));
    }
  }
}

const inferredSideEffects = inferSideEffects(outputs);
const declaredSideEffects = new Set(asArray(route?.side_effects));
for (const sideEffect of inferredSideEffects) {
  if (!declaredSideEffects.has(sideEffect)) {
    issues.push(issue("error", "ROUTE_OUTPUT_SIDE_EFFECT_UNDECLARED", `Route ${routeId} output implies undeclared side effect ${sideEffect}`));
  }
}

let normalizedOutput: JsonMap | undefined;
let normalizedOutputPath: string | undefined;
const hasBlockingIssues = issues.some(entry => entry.severity === "error" || entry.severity === "critical");
if (parsed && route && invocation && !hasBlockingIssues) {
  if (isV2Output) {
    const requiredFields = [
      "contract_version",
      "invocation_id",
      "route_id",
      "route_version",
      "script_id",
      "status",
      "errors",
      "warnings",
      "info",
      "outputs",
      "artifact_refs",
      "evidence_refs",
      "side_effects",
      "input_hash",
      "output_hash",
    ];
    for (const field of requiredFields) {
      if (!(field in parsed)) issues.push(issue("error", "ROUTE_OUTPUT_V2_FIELD_MISSING", `Route output v2 is missing required field ${field}`));
    }
    if (parsed.invocation_id !== invocation.invocation_id || parsed.route_id !== routeId || parsed.route_version !== route.route_version || parsed.input_hash !== invocation.input_hash) {
      issues.push(issue("error", "ROUTE_OUTPUT_IDENTITY_MISMATCH", "Route output identity does not match the validated invocation"));
    }
    const { output_hash: suppliedHash, ...withoutHash } = parsed;
    const expectedHash = canonicalHash(withoutHash);
    if (!sha256Pattern.test(String(suppliedHash ?? "")) || suppliedHash !== expectedHash) {
      issues.push(issue("error", "ROUTE_OUTPUT_HASH_MISMATCH", "Route output hash does not match canonical output content"));
    }
    normalizedOutput = parsed;
  } else {
    const withoutHash: JsonMap = {
      contract_version: "2.0",
      invocation_id: invocation.invocation_id,
      route_id: routeId,
      route_version: route.route_version,
      script_id: parsed.script_id,
      status: parsed.status,
      errors: parsed.errors,
      warnings: parsed.warnings,
      info: parsed.info,
      outputs,
      artifact_refs: outputs.filter(output => output.startsWith(".ai/")).map(output => ({ path: output })),
      evidence_refs: evidenceRefs(parsed),
      side_effects: inferredSideEffects,
      input_hash: invocation.input_hash,
      ...(isJsonMap(parsed.summary) ? { summary: parsed.summary } : {}),
    };
    normalizedOutput = {
      ...withoutHash,
      output_hash: canonicalHash(withoutHash),
    };
  }
}

if (normalizedOutput && !issues.some(entry => entry.severity === "error" || entry.severity === "critical")) {
  normalizedOutputPath = `.ai/invocations/${invocation.invocation_id}/route-output.yaml`;
  writeYamlFile(path.join(root, normalizedOutputPath), normalizedOutput);
}

finish(SCRIPT_ID, issues, [
  ...(normalizedOutputPath ? [normalizedOutputPath] : []),
  ".ai/validation/validate-route-output.result.yaml",
], {
  route_id: routeId || null,
  parsed_output: Boolean(parsed),
  output_contract_version: "2.0",
  enforcement_level: enforcementLevel,
  invocation_id: invocation.invocation_id,
  normalized_output_path: normalizedOutputPath ?? null,
  output_hash: normalizedOutput?.output_hash ?? null,
  legacy_normalized: Boolean(parsed && !isV2Output && normalizedOutputPath),
});
