import fs from "node:fs";
import path from "node:path";
import {
  asArray,
  canonicalHash,
  finish,
  getArg,
  isJsonMap,
  issue,
  readExecutorRoutes,
  readYamlFile,
  resolveConventionsRoot,
  routeIdLooksValid,
  writeYamlFile,
  type Issue,
  type JsonMap,
} from "./lib/common.js";

const SCRIPT_ID = "validate-route-invocation";
const root = resolveConventionsRoot();
const routeId = getArg("route") ?? getArg("route-id") ?? getArg("route_id") ?? "";
const callerId = getArg("caller") ?? getArg("caller-id") ?? getArg("caller_id") ?? "central_executor";
const requestedEnforcement = getArg("enforcement-level") ?? getArg("enforcement_level") ?? "observe";
const issues: Issue[] = [];
const internalArgs = new Set([
  "root",
  "route",
  "route_id",
  "caller",
  "caller_id",
  "enforcement_level",
  "invocation_id",
]);
const systemResolvedInputs = new Set(["central_executor_route_map", "executor_routes"]);

function readStdinJson(): JsonMap {
  let text = "";
  try {
    if (process.stdin.isTTY) return {};
    text = fs.readFileSync(0, "utf8").trim();
  } catch {
    return {};
  }
  if (!text) return {};
  try {
    const parsed = JSON.parse(text.replace(/^\uFEFF/, ""));
    if (isJsonMap(parsed)) return parsed;
    issues.push(issue("error", "INVOCATION_STDIN_SHAPE_INVALID", "Invocation stdin JSON must be an object"));
    return {};
  } catch {
    issues.push(issue("error", "INVOCATION_STDIN_NOT_JSON", "Invocation stdin must be parseable JSON"));
    return {};
  }
}

function collectArgInputs(args: string[]): JsonMap {
  const supplied: JsonMap = {};
  for (let index = 0; index < args.length; index += 1) {
    const current = args[index];
    if (!current.startsWith("--")) continue;
    const equalsIndex = current.indexOf("=");
    const rawName = (equalsIndex >= 0 ? current.slice(2, equalsIndex) : current.slice(2)).replace(/-/g, "_");
    if (internalArgs.has(rawName)) {
      if (equalsIndex < 0 && args[index + 1] && !args[index + 1].startsWith("--")) index += 1;
      continue;
    }
    if (equalsIndex >= 0) {
      supplied[rawName] = current.slice(equalsIndex + 1);
      continue;
    }
    const next = args[index + 1];
    if (next && !next.startsWith("--")) {
      supplied[rawName] = next;
      index += 1;
    } else {
      supplied[rawName] = true;
    }
  }
  return supplied;
}

function normalizeEnforcementLevel(value: string): string {
  const policy = readYamlFile(path.join(root, "policy", "conventions.enforcement-policy.yaml"));
  const order = asArray(policy?.sections?.enforcement_level_vocabulary?.order);
  if (order.includes(value)) return value;
  const mapped = policy?.sections?.compatibility_input_normalization?.mappings?.[value];
  if (typeof mapped === "string" && order.includes(mapped)) return mapped;
  issues.push(issue("error", "ROUTE_ENFORCEMENT_LEVEL_INVALID", `Unknown route enforcement level: ${value}`));
  return value;
}

const payload = readStdinJson();
const suppliedInputs = {
  ...Object.fromEntries(Object.entries(payload).map(([key, value]) => [key.replace(/-/g, "_"), value])),
  ...collectArgInputs(process.argv.slice(2)),
};
const enforcementLevel = normalizeEnforcementLevel(requestedEnforcement);
const routes = readExecutorRoutes(root);
const route = routeId ? routes.get(routeId) : undefined;

if (!routeId) {
  issues.push(issue("error", "ROUTE_ID_MISSING", "Route invocation requires --route <route_id>"));
} else if (routeId.startsWith("scripts/") || routeId.endsWith(".ts")) {
  issues.push(issue("error", "DIRECT_SCRIPT_INVOCATION_FORBIDDEN", `Route invocation must use route id, not script path: ${routeId}`));
} else if (!routeIdLooksValid(routeId)) {
  issues.push(issue("error", "ROUTE_ID_INVALID", `Route id does not match route naming policy: ${routeId}`));
} else if (!route) {
  issues.push(issue("error", "UNKNOWN_EXECUTOR_ROUTE", `Unknown executor route: ${routeId}`));
}

if (route) {
  if (route.route_version !== "2.0") {
    issues.push(issue("error", "ROUTE_CONTRACT_VERSION_INVALID", `Route ${routeId} must resolve to route contract version 2.0`));
  }
  if (typeof route.script !== "string" || !route.script.startsWith("scripts/")) {
    issues.push(issue("error", "ROUTE_SCRIPT_MAPPING_INVALID", `Route ${routeId} must resolve to a centralized scripts/ implementation`));
  } else if (!fs.existsSync(path.join(root, route.script))) {
    issues.push(issue("error", "ROUTE_SCRIPT_MISSING", `Route ${routeId} script is missing: ${route.script}`));
  }

  const allowedCallers = new Set(asArray(route.allowed_callers));
  if (!allowedCallers.has(callerId)) {
    issues.push(issue("error", "ROUTE_CALLER_UNAUTHORIZED", `Caller ${callerId} is not allowed to invoke route ${routeId}`, undefined, {
      route_id: routeId,
      caller_id: callerId,
      allowed_callers: [...allowedCallers],
    }));
  }

  const requiredInputs = asArray(route.required_inputs).map(input => input.replace(/-/g, "_"));
  const optionalInputs = asArray(route.optional_inputs).map(input => input.replace(/-/g, "_"));
  const forbiddenInputs = new Set(asArray(route.forbidden_inputs).map(input => input.replace(/-/g, "_")));
  const declaredInputs = new Set([...requiredInputs, ...optionalInputs]);

  for (const forbidden of forbiddenInputs) {
    if (Object.prototype.hasOwnProperty.call(suppliedInputs, forbidden)) {
      issues.push(issue("error", "ROUTE_FORBIDDEN_INPUT_SUPPLIED", `Route ${routeId} forbids input ${forbidden}`, undefined, {
        route_id: routeId,
        forbidden_input: forbidden,
      }));
    }
  }

  for (const required of requiredInputs) {
    if (systemResolvedInputs.has(required)) continue;
    if (!Object.prototype.hasOwnProperty.call(suppliedInputs, required)) {
      const severity = enforcementLevel === "enforce" || enforcementLevel === "certify" ? "error" : "warning";
      issues.push(issue(severity, "ROUTE_REQUIRED_INPUT_NOT_OBSERVED", `Route ${routeId} declares required input ${required}, but it was not observed`, undefined, {
        route_id: routeId,
        required_input: required,
        enforcement_level: enforcementLevel,
      }));
    }
  }

  for (const supplied of Object.keys(suppliedInputs)) {
    if (forbiddenInputs.has(supplied)) continue;
    if (declaredInputs.has(supplied)) continue;
    const severity = enforcementLevel === "enforce" || enforcementLevel === "certify" ? "error" : enforcementLevel === "warn" ? "warning" : "info";
    issues.push(issue(severity, "ROUTE_INPUT_UNDECLARED", `Route ${routeId} received undeclared input ${supplied}`, undefined, {
      route_id: routeId,
      supplied_input: supplied,
      enforcement_level: enforcementLevel,
    }));
  }
}

const seed = {
  route_id: routeId || null,
  route_version: route?.route_version ?? null,
  caller_id: callerId,
  enforcement_level: enforcementLevel,
  supplied_inputs: suppliedInputs,
};
const requestedInvocationId = getArg("invocation-id") ?? getArg("invocation_id");
const invocationId = requestedInvocationId ?? `inv_${canonicalHash(seed).slice(0, 24)}`;
if (!/^[A-Za-z0-9][A-Za-z0-9._-]{2,127}$/.test(invocationId)) {
  issues.push(issue("error", "ROUTE_INVOCATION_ID_INVALID", "Invocation id must be a stable 3-128 character identifier"));
}

const hasBlockingIssues = issues.some(entry => entry.severity === "error" || entry.severity === "critical");
let invocationPath: string | undefined;
let invocation: JsonMap | undefined;
if (route && !hasBlockingIssues) {
  const invocationWithoutHash: JsonMap = {
    contract_version: "2.0",
    invocation_id: invocationId,
    route_id: routeId,
    route_version: route.route_version,
    caller_id: callerId,
    enforcement_level: enforcementLevel,
    supplied_inputs: suppliedInputs,
    ...(typeof suppliedInputs.mission_id === "string" ? { mission_id: suppliedInputs.mission_id } : {}),
    ...(typeof suppliedInputs.phase_id === "string" ? { phase_id: suppliedInputs.phase_id } : {}),
  };
  invocation = {
    ...invocationWithoutHash,
    input_hash: canonicalHash(invocationWithoutHash),
  };
  invocationPath = `.ai/invocations/${invocationId}/route-invocation.yaml`;
  writeYamlFile(path.join(root, invocationPath), invocation);
}

finish(SCRIPT_ID, issues, [
  ...(invocationPath ? [invocationPath] : []),
  ".ai/validation/validate-route-invocation.result.yaml",
], {
  route_id: routeId || null,
  known_route: Boolean(route),
  caller_id: callerId,
  enforcement_level: enforcementLevel,
  invocation_contract_version: "2.0",
  invocation_id: invocationId,
  invocation_path: invocationPath ?? null,
  input_hash: invocation?.input_hash ?? null,
});
