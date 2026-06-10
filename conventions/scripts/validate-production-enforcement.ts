import fs from "node:fs";
import path from "node:path";
import {
  buildUniversalValidationResult,
  ensureDir,
  finish,
  issue,
  readExecutorRoutes,
  readYamlFile,
  resolveConventionsRoot,
  writeYamlFile,
  type Issue,
  type JsonMap,
} from "./lib/common.js";

const SCRIPT_ID = "validate-production-enforcement";
const ROUTE_ID = "validate_production_enforcement";
const root = resolveConventionsRoot();
const issues: Issue[] = [];
const policyRelPath = "policy/conventions.production-enforcement-policy.yaml";
const reportRelPath = ".ai/reports/production-enforcement-policy-report.yaml";
const reportPath = path.join(root, reportRelPath);

const requiredRolloutStages = ["observe", "warn", "enforce"];
const requiredEarlyBlockingConditions = [
  "unknown_route_id",
  "malformed_route_output",
  "missing_mission_id",
  "manually_fabricated_transition_artifact",
  "corrupted_mission_state",
  "invalid_schema_shape",
];

function add(severity: Issue["severity"], code: string, message: string, file?: string, detail?: JsonMap): void {
  issues.push(issue(severity, code, message, file, detail));
}

function exists(relPath: string): boolean {
  return fs.existsSync(path.join(root, relPath));
}

function asStringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0).map(entry => entry.trim())
    : [];
}

for (const file of [
  policyRelPath,
  "executors/conventions.executor-routes.yaml",
  "runtime/conventions.runtime-bootstrap.yaml",
  "release/conventions.release-artifact-integrity.yaml",
]) {
  if (!exists(file)) {
    add("error", "PRODUCTION_ENFORCEMENT_REQUIRED_FILE_MISSING", "Production enforcement policy validation is missing a required file.", file, { file });
  }
}

let policy: JsonMap = {};
try {
  if (exists(policyRelPath)) policy = readYamlFile(path.join(root, policyRelPath));
} catch (error) {
  add("error", "PRODUCTION_ENFORCEMENT_POLICY_UNREADABLE", "Production enforcement policy could not be parsed.", policyRelPath, { error: String(error) });
}

const sections = policy.sections && typeof policy.sections === "object" ? policy.sections as JsonMap : {};
const rollout = sections.enforcement_rollout && typeof sections.enforcement_rollout === "object" ? sections.enforcement_rollout as JsonMap : {};
const earlyBlocking = sections.early_blocking_exceptions && typeof sections.early_blocking_exceptions === "object" ? sections.early_blocking_exceptions as JsonMap : {};
const routePolicy = sections.route_failure_behavior_policy && typeof sections.route_failure_behavior_policy === "object" ? sections.route_failure_behavior_policy as JsonMap : {};

if (!sections.enforcement_rollout) {
  add("error", "PRODUCTION_ENFORCEMENT_ROLLOUT_MISSING", "Production enforcement policy must define enforcement_rollout.", policyRelPath);
}
if (!sections.early_blocking_exceptions) {
  add("error", "PRODUCTION_ENFORCEMENT_EARLY_BLOCKING_MISSING", "Production enforcement policy must define early_blocking_exceptions.", policyRelPath);
}
if (!sections.route_failure_behavior_policy) {
  add("error", "PRODUCTION_ENFORCEMENT_ROUTE_POLICY_MISSING", "Production enforcement policy must define route_failure_behavior_policy.", policyRelPath);
}

const allowedStages = asStringList(rollout.allowed_stages);
for (const stage of requiredRolloutStages) {
  if (!allowedStages.includes(stage)) {
    add("error", "PRODUCTION_ENFORCEMENT_STAGE_MISSING", "Production enforcement rollout must include observe, warn, and enforce stages.", policyRelPath, { missing_stage: stage, allowed_stages: allowedStages });
  }
}

if (rollout.default_stage !== "observe") {
  add("error", "PRODUCTION_ENFORCEMENT_DEFAULT_STAGE_INVALID", "Production enforcement default stage must remain observe until an explicit hardening phase changes it.", policyRelPath, { default_stage: rollout.default_stage });
}

const stageBehavior = rollout.stage_behavior && typeof rollout.stage_behavior === "object" ? rollout.stage_behavior as JsonMap : {};
for (const stage of requiredRolloutStages) {
  const behavior = stageBehavior[stage] && typeof stageBehavior[stage] === "object" ? stageBehavior[stage] as JsonMap : undefined;
  if (!behavior) {
    add("error", "PRODUCTION_ENFORCEMENT_STAGE_BEHAVIOR_MISSING", "Each enforcement rollout stage must define explicit behavior.", policyRelPath, { stage });
  }
}
if ((stageBehavior.observe as JsonMap | undefined)?.may_block !== false) {
  add("error", "PRODUCTION_ENFORCEMENT_OBSERVE_BLOCKS", "Observe stage must not block workflow.", policyRelPath, { observe_behavior: stageBehavior.observe });
}
if ((stageBehavior.warn as JsonMap | undefined)?.may_block !== false) {
  add("error", "PRODUCTION_ENFORCEMENT_WARN_BLOCKS", "Warn stage must not block workflow.", policyRelPath, { warn_behavior: stageBehavior.warn });
}
if ((stageBehavior.enforce as JsonMap | undefined)?.may_block !== true) {
  add("error", "PRODUCTION_ENFORCEMENT_ENFORCE_NON_BLOCKING", "Enforce stage must be capable of blocking policy violations.", policyRelPath, { enforce_behavior: stageBehavior.enforce });
}

const earlyConditions = asStringList(earlyBlocking.enforced_fail_conditions);
for (const condition of requiredEarlyBlockingConditions) {
  if (!earlyConditions.includes(condition)) {
    add("error", "PRODUCTION_ENFORCEMENT_EARLY_BLOCKING_CONDITION_MISSING", "Early blocking exception policy is missing a required fail condition.", policyRelPath, { missing_condition: condition });
  }
}

let routeCount = 0;
const protectedRoutes = asStringList(routePolicy.protected_blocking_routes);
const warnAllowedRoutes = asStringList(routePolicy.warn_allowed_rollout_routes);
try {
  const routes = readExecutorRoutes(root);
  routeCount = routes.size;
  const validatorRoute = routes.get(ROUTE_ID);
  if (!validatorRoute) {
    add("error", "PRODUCTION_ENFORCEMENT_VALIDATOR_ROUTE_MISSING", "Production enforcement validator must be declared in the central executor route map.", "executors/conventions.executor-routes.yaml", { route_id: ROUTE_ID });
  } else {
    if (validatorRoute.script !== "scripts/validate-production-enforcement.ts") {
      add("error", "PRODUCTION_ENFORCEMENT_VALIDATOR_ROUTE_SCRIPT_INVALID", "Production enforcement validator route must point to scripts/validate-production-enforcement.ts.", "executors/conventions.executor-routes.yaml", { route_script: validatorRoute.script });
    }
    if (validatorRoute.failure_behavior !== "block") {
      add("error", "PRODUCTION_ENFORCEMENT_VALIDATOR_NOT_BLOCKING", "Production enforcement policy validator must block invalid enforcement policy shape.", "executors/conventions.executor-routes.yaml", { failure_behavior: validatorRoute.failure_behavior });
    }
  }

  for (const routeId of protectedRoutes) {
    const route = routes.get(routeId);
    if (!route) {
      add("error", "PRODUCTION_ENFORCEMENT_PROTECTED_ROUTE_MISSING", "Protected blocking route listed in production enforcement policy does not exist.", policyRelPath, { route_id: routeId });
      continue;
    }
    if (route.failure_behavior !== "block") {
      add("error", "PRODUCTION_ENFORCEMENT_PROTECTED_ROUTE_NOT_BLOCKING", "Protected blocking route must use block failure_behavior.", "executors/conventions.executor-routes.yaml", { route_id: routeId, failure_behavior: route.failure_behavior });
    }
  }

  for (const routeId of warnAllowedRoutes) {
    if (!routes.has(routeId)) {
      add("error", "PRODUCTION_ENFORCEMENT_WARN_ALLOWED_ROUTE_MISSING", "Warn-allowed rollout route listed in production enforcement policy does not exist.", policyRelPath, { route_id: routeId });
    }
  }
} catch (error) {
  add("error", "PRODUCTION_ENFORCEMENT_ROUTE_MAP_UNREADABLE", "Central executor route map could not be read during production enforcement policy validation.", "executors/conventions.executor-routes.yaml", { error: String(error) });
}

const validationResult = buildUniversalValidationResult(SCRIPT_ID, issues, {
  route_id: ROUTE_ID,
  evidence: [
    { evidence_type: "production_enforcement_policy", evidence_ref: policyRelPath, path: policyRelPath },
    { evidence_type: "executor_route_map", evidence_ref: "executors/conventions.executor-routes.yaml", path: "executors/conventions.executor-routes.yaml" },
  ],
  summary: {
    rollout_default_stage: rollout.default_stage ?? "missing",
    allowed_stages: allowedStages,
    protected_blocking_route_count: protectedRoutes.length,
    warn_allowed_rollout_route_count: warnAllowedRoutes.length,
    early_blocking_condition_count: earlyConditions.length,
    route_count: routeCount,
  },
});

ensureDir(path.dirname(reportPath));
writeYamlFile(reportPath, {
  artifact: "production_enforcement_policy_report",
  schema_version: "1.0",
  generated_by: SCRIPT_ID,
  route_id: ROUTE_ID,
  status: issues.some(item => item.severity === "error" || item.severity === "critical") ? "failed" : "passed",
  rollout_default_stage: rollout.default_stage ?? "missing",
  validation_result: validationResult,
  enforcement_summary: {
    allowed_stages: allowedStages,
    protected_blocking_routes: protectedRoutes,
    warn_allowed_rollout_routes: warnAllowedRoutes,
    early_blocking_conditions: earlyConditions,
  },
});

finish(SCRIPT_ID, issues, [reportRelPath], {
  rollout_default_stage: rollout.default_stage ?? "missing",
  production_enforcement_policy_report: reportRelPath,
  protected_blocking_route_count: protectedRoutes.length,
  warn_allowed_rollout_route_count: warnAllowedRoutes.length,
  early_blocking_condition_count: earlyConditions.length,
});
