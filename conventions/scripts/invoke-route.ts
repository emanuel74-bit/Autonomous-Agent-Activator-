import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import {
  canonicalHash,
  finish,
  getArg,
  issue,
  readExecutorRoutes,
  readYamlFile,
  resolveConventionsRoot,
  type Issue,
} from "./lib/common.js";

const SCRIPT_ID = "invoke-route";
const root = resolveConventionsRoot();
const routeId = getArg("route") ?? getArg("route-id") ?? getArg("route_id") ?? "";
const enforcementLevel = getArg("enforcement-level") ?? getArg("enforcement_level") ?? "observe";
const issues: Issue[] = [];
const currentScriptDir = path.dirname(fileURLToPath(import.meta.url));

function readStdin(): string {
  try {
    if (process.stdin.isTTY) return "";
    return fs.readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function runnableFor(scriptRel: string): { command: string; args: string[] } {
  const compiledCandidate = path.join(currentScriptDir, path.basename(scriptRel).replace(/\.ts$/, ".js"));
  if (fs.existsSync(compiledCandidate)) return { command: process.execPath, args: [compiledCandidate] };
  return { command: process.platform === "win32" ? "npx.cmd" : "npx", args: ["tsx", path.join(root, scriptRel)] };
}

function spawnScript(scriptRel: string, args: string[], stdin: string, envOverrides: Record<string, string> = {}) {
  const runnable = runnableFor(scriptRel);
  return spawnSync(runnable.command, [...runnable.args, "--root", root, ...args], {
    cwd: path.join(root, "scripts"),
    encoding: "utf8",
    input: stdin,
    env: { ...process.env, ...envOverrides },
  });
}

function removeWrapperArgs(args: string[]): string[] {
  const output: string[] = [];
  const wrapperOnly = new Set(["route", "route-id", "route_id", "caller", "caller-id", "caller_id", "invocation-id", "invocation_id"]);
  for (let index = 0; index < args.length; index += 1) {
    const current = args[index];
    if (!current.startsWith("--")) {
      output.push(current);
      continue;
    }
    const equalsIndex = current.indexOf("=");
    const name = (equalsIndex >= 0 ? current.slice(2, equalsIndex) : current.slice(2)).replace(/-/g, "_");
    if (!wrapperOnly.has(name)) {
      output.push(current);
      continue;
    }
    if (equalsIndex < 0 && args[index + 1] && !args[index + 1].startsWith("--")) index += 1;
  }
  return output;
}

if (!routeId) {
  issues.push(issue("error", "ROUTE_ID_MISSING", "Route invocation requires --route <route_id>"));
  finish(SCRIPT_ID, issues, [], { invoked: false });
}

const stdin = readStdin();
const routes = readExecutorRoutes(root);
const route = routes.get(routeId);
if (!route) {
  issues.push(issue("error", "UNKNOWN_EXECUTOR_ROUTE", `Unknown executor route: ${routeId}`));
  finish(SCRIPT_ID, issues, [], { invoked: false, route_id: routeId });
}
if (typeof route.script !== "string" || !route.script.startsWith("scripts/")) {
  issues.push(issue("error", "ROUTE_SCRIPT_MAPPING_INVALID", `Route ${routeId} must resolve to a centralized scripts/ implementation`));
  finish(SCRIPT_ID, issues, [], { invoked: false, route_id: routeId });
}

const forwardedArgs = removeWrapperArgs(process.argv.slice(2));
const requestedInvocationId = getArg("invocation-id") ?? getArg("invocation_id");
const invocationId = requestedInvocationId ?? `inv_${canonicalHash({
  route_id: routeId,
  route_version: route.route_version,
  enforcement_level: enforcementLevel,
  forwarded_args: forwardedArgs,
  stdin,
}).slice(0, 24)}`;
const invocationPath = `.ai/invocations/${invocationId}/route-invocation.yaml`;
const normalizedOutputPath = `.ai/invocations/${invocationId}/route-output.yaml`;

const validation = spawnScript("scripts/validate-route-invocation.ts", [
  "--route",
  routeId,
  "--caller",
  "invoke_route",
  "--enforcement-level",
  enforcementLevel,
  "--invocation-id",
  invocationId,
  ...forwardedArgs,
], stdin, { SCRIPT_RESULT_STDOUT: "suppress" });
if (validation.status !== 0) {
  issues.push(issue("error", "ROUTE_INVOCATION_CONTRACT_FAILED", `Route invocation contract failed for ${routeId}`, undefined, {
    invocation_id: invocationId,
    stdout: validation.stdout,
    stderr: validation.stderr,
  }));
  finish(SCRIPT_ID, issues, [".ai/validation/invoke-route.result.yaml"], {
    invoked: false,
    route_id: routeId,
    invocation_id: invocationId,
  });
}

const result = spawnScript(route.script, forwardedArgs, stdin, { SCRIPT_RESULT_STDOUT: "" });
if (result.stderr) process.stderr.write(result.stderr);
if (result.error) {
  issues.push(issue("error", "ROUTE_PROCESS_FAILED", `Route process could not be started for ${routeId}`, undefined, {
    invocation_id: invocationId,
    error: result.error.message,
  }));
  finish(SCRIPT_ID, issues, [invocationPath, ".ai/validation/invoke-route.result.yaml"], {
    invoked: false,
    route_id: routeId,
    invocation_id: invocationId,
  });
}

const outputValidation = spawnScript("scripts/validate-route-output.ts", [
  "--route",
  routeId,
  "--invocation-file",
  invocationPath,
], result.stdout, { SCRIPT_RESULT_STDOUT: "suppress" });
if (outputValidation.status !== 0) {
  issues.push(issue("error", "ROUTE_OUTPUT_CONTRACT_FAILED", `Route output contract failed for ${routeId}`, undefined, {
    invocation_id: invocationId,
    route_exit_code: result.status,
    stdout: outputValidation.stdout,
    stderr: outputValidation.stderr,
  }));
  finish(SCRIPT_ID, issues, [invocationPath, ".ai/validation/invoke-route.result.yaml"], {
    invoked: true,
    route_id: routeId,
    invocation_id: invocationId,
    route_exit_code: result.status,
  });
}

const normalizedOutput = readYamlFile(path.join(root, normalizedOutputPath));
process.stdout.write(YAML.stringify(normalizedOutput));
process.exit(typeof result.status === "number" ? result.status : 3);
