import fs from "node:fs";
import path from "node:path";
import {
  buildUniversalValidationResult,
  collectLocalRequiredRoutes,
  finish,
  issue,
  readExecutorRoutes,
  readYamlFile,
  resolveConventionsRoot,
  routeIdLooksValid,
  type Issue,
} from "./lib/common.js";

const SCRIPT_ID = "validate-executor-routes";
const root = resolveConventionsRoot();
const routes = readExecutorRoutes(root);
const issues: Issue[] = [];
const requiredFields = [
  "route_version",
  "executor_type",
  "description",
  "script",
  "allowed_callers",
  "required_inputs",
  "optional_inputs",
  "forbidden_inputs",
  "output_schema",
  "produced_outputs",
  "allowed_write_paths",
  "side_effects",
  "required_artifacts",
  "required_evidence",
  "enforcement_policy_dimension",
  "legacy_normalization_expiration",
  "production_readiness",
  "lifecycle_hooks",
  "failure_behavior",
  "consumers",
];
const allowedTypes = new Set(["validation", "compiler", "generator", "gate", "handoff", "revision", "report", "bundle", "mission_controller", "invocation"]);
const allowedFailure = new Set(["block", "warn", "retry", "revise", "report_only"]);
const allowedHooks = new Set([
  "before_mission_start",
  "before_phase_start",
  "before_file_change",
  "after_file_change",
  "after_phase_output",
  "before_handoff",
  "after_handoff",
  "on_gate_check",
  "on_validation_failure",
  "before_mission_complete",
]);
const listFields = new Set([
  "allowed_callers",
  "required_inputs",
  "optional_inputs",
  "forbidden_inputs",
  "produced_outputs",
  "allowed_write_paths",
  "side_effects",
  "required_artifacts",
  "required_evidence",
  "lifecycle_hooks",
  "consumers",
]);
const allowedProductionReadiness = new Set(["v2_wrapper_ready", "v2_required", "production_ready"]);
const criticalMigrationRoutes = new Set([
  "initialize_mission",
  "advance_mission",
  "invoke_route",
  "validate_route_output",
  "validate_validation_result",
  "collect_evidence",
  "generate_final_mission_report",
]);
const enforcementPolicy = readYamlFile(path.join(root, "policy", "conventions.enforcement-policy.yaml"));
const allowedEnforcementDimensions = new Set(Object.keys(enforcementPolicy?.sections?.enforcement_subject_registry ?? {}));
const sideEffectContract = readYamlFile(path.join(root, "executors", "conventions.route-side-effects.yaml"));
const allowedSideEffects = new Set(Object.keys(sideEffectContract?.sections?.side_effect_vocabulary ?? {}));
const writeRequirements = new Map<string, string>([
  ["write_validation_artifact", ".ai/validation/"],
  ["write_report_artifact", ".ai/reports/"],
  ["mutate_mission_state", ".ai/missions/"],
  ["append_mission_journal", ".ai/missions/"],
  ["create_checkpoint", ".ai/missions/"],
  ["create_release_artifact", ".ai/release/"],
]);

for (const [routeId, route] of routes.entries()) {
  if (!routeIdLooksValid(routeId)) {
    issues.push(issue("error", "INVALID_ROUTE_ID", `Route id must use verb_noun format: ${routeId}`));
  }
  for (const field of requiredFields) {
    if (!(field in route)) {
      issues.push(issue("error", "ROUTE_MISSING_FIELD", `Route ${routeId} is missing required field ${field}`));
    }
  }
  for (const field of listFields) {
    if (field in route && !Array.isArray(route[field])) {
      issues.push(issue("error", "ROUTE_FIELD_NOT_LIST", `Route ${routeId} field ${field} must be a list`));
    } else if (Array.isArray(route[field])) {
      route[field].forEach((entry: unknown, index: number) => {
        if (typeof entry !== "string" || !entry.trim()) {
          issues.push(issue("error", "ROUTE_LIST_ENTRY_INVALID", `Route ${routeId} field ${field}[${index}] must be a non-empty string`));
        }
      });
    }
  }
  if (route.route_version !== "2.0") {
    issues.push(issue("error", "ROUTE_VERSION_INVALID", `Route ${routeId} route_version must be 2.0`));
  }
  if (!Array.isArray(route.allowed_callers) || route.allowed_callers.length === 0) {
    issues.push(issue("error", "ROUTE_ALLOWED_CALLERS_INVALID", `Route ${routeId} must declare at least one allowed caller`));
  }
  if (!Array.isArray(route.side_effects) || route.side_effects.length === 0) {
    issues.push(issue("error", "ROUTE_SIDE_EFFECTS_EMPTY", `Route ${routeId} must declare at least one side effect`));
  }
  const inputOwners = new Map<string, string>();
  for (const field of ["required_inputs", "optional_inputs", "forbidden_inputs"]) {
    if (!Array.isArray(route[field])) continue;
    for (const rawInput of route[field]) {
      const input = String(rawInput).replace(/-/g, "_");
      const previous = inputOwners.get(input);
      if (previous) {
        issues.push(issue("error", "ROUTE_INPUT_SET_OVERLAP", `Route ${routeId} input ${rawInput} is declared in both ${previous} and ${field}`));
      } else {
        inputOwners.set(input, field);
      }
    }
  }
  if (typeof route.output_schema !== "string" || !route.output_schema.trim()) {
    issues.push(issue("error", "ROUTE_OUTPUT_SCHEMA_INVALID", `Route ${routeId} output_schema must be a non-empty path`));
  } else if (!fs.existsSync(path.join(root, route.output_schema))) {
    issues.push(issue("error", "ROUTE_OUTPUT_SCHEMA_MISSING", `Route ${routeId} output schema does not exist: ${route.output_schema}`));
  }
  if (Array.isArray(route.side_effects)) {
    for (const sideEffect of route.side_effects) {
      if (!allowedSideEffects.has(String(sideEffect))) {
        issues.push(issue("error", "UNKNOWN_ROUTE_SIDE_EFFECT", `Route ${routeId} declares unknown side effect ${sideEffect}`));
      }
      const requiredPrefix = writeRequirements.get(String(sideEffect));
      if (requiredPrefix && (!Array.isArray(route.allowed_write_paths) || !route.allowed_write_paths.some((entry: unknown) => String(entry).startsWith(requiredPrefix)))) {
        issues.push(issue("error", "ROUTE_SIDE_EFFECT_WRITE_PATH_MISSING", `Route ${routeId} side effect ${sideEffect} requires an allowed write path under ${requiredPrefix}`));
      }
    }
  }
  if (!allowedEnforcementDimensions.has(String(route.enforcement_policy_dimension))) {
    issues.push(issue("error", "UNKNOWN_ROUTE_ENFORCEMENT_DIMENSION", `Route ${routeId} declares unknown enforcement policy dimension ${route.enforcement_policy_dimension}`));
  }
  if (route.legacy_normalization_expiration !== "before_production_certification") {
    issues.push(issue("error", "ROUTE_LEGACY_EXPIRATION_INVALID", `Route ${routeId} must expire legacy normalization before production certification`));
  }
  if (!allowedProductionReadiness.has(String(route.production_readiness))) {
    issues.push(issue("error", "ROUTE_PRODUCTION_READINESS_INVALID", `Route ${routeId} has invalid production_readiness ${route.production_readiness}`));
  }
  if (criticalMigrationRoutes.has(routeId) && route.production_readiness !== "v2_required") {
    issues.push(issue("error", "CRITICAL_ROUTE_NOT_V2_REQUIRED", `Critical migration route ${routeId} must declare production_readiness v2_required`));
  }
  if ("blocking" in route) issues.push(issue("error", "FORBIDDEN_BLOCKING_FIELD", `Route ${routeId} uses forbidden blocking field`));
  if ("failure_policy" in route) issues.push(issue("error", "FORBIDDEN_FAILURE_POLICY", `Route ${routeId} uses forbidden failure_policy field`));
  if (!allowedTypes.has(route.executor_type)) {
    issues.push(issue("error", "UNKNOWN_EXECUTOR_TYPE", `Route ${routeId} has unknown executor_type ${route.executor_type}`));
  }
  if (route.route_group && route.executor_type && route.route_group !== route.executor_type) {
    issues.push(issue("error", "ROUTE_GROUP_TYPE_MISMATCH", `Route ${routeId} is under ${route.route_group} but declares ${route.executor_type}`));
  }
  if (!allowedFailure.has(route.failure_behavior)) {
    issues.push(issue("error", "UNKNOWN_FAILURE_BEHAVIOR", `Route ${routeId} has unknown failure_behavior ${route.failure_behavior}`));
  }
  if (Array.isArray(route.lifecycle_hooks)) {
    for (const hook of route.lifecycle_hooks) {
      if (!allowedHooks.has(String(hook))) {
        issues.push(issue("error", "UNKNOWN_LIFECYCLE_HOOK", `Route ${routeId} has unknown lifecycle hook ${hook}`));
      }
    }
  }
  if (typeof route.script !== "string" || !route.script.startsWith("scripts/")) {
    issues.push(issue("error", "INVALID_SCRIPT_PATH", `Route ${routeId} must point to centralized scripts/ path`));
  } else {
    const scriptPath = path.join(root, route.script);
    if (!fs.existsSync(scriptPath)) {
      issues.push(issue("error", "MISSING_SCRIPT_IMPLEMENTATION", `Route ${routeId} script does not exist: ${route.script}`));
    }
  }
}

for (const local of collectLocalRequiredRoutes(root)) {
  for (const routeId of local.routes) {
    if (routeId.startsWith("scripts/") || routeId.endsWith(".ts")) {
      issues.push(issue("error", "DIRECT_SCRIPT_REFERENCE", `Local required_executor_routes must use route ids, not script paths: ${routeId}`, local.file));
      continue;
    }
    if (!routes.has(routeId)) {
      issues.push(issue("error", "UNKNOWN_LOCAL_ROUTE", `Unknown local executor route reference: ${routeId}`, local.file, { hook: local.hookPath }));
    }
  }
}

const outputPath = ".ai/validation/validate-executor-routes.result.yaml";
finish(SCRIPT_ID, issues, [outputPath], {
  route_count: routes.size,
  local_requirement_blocks: collectLocalRequiredRoutes(root).length,
  validation_result: buildUniversalValidationResult(SCRIPT_ID, issues, {
    route_id: "validate_executor_routes",
    evidence: [{ evidence_type: "validation_artifact", path: outputPath, producer_route: "validate_executor_routes" }],
    summary: { route_count: routes.size, local_requirement_blocks: collectLocalRequiredRoutes(root).length },
  }),
});
