import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getArg, readExecutorRoutes, removeRouteArgs, resolveConventionsRoot, type JsonMap } from "./lib/common.js";

const SCRIPT_ID = "run-executor-route";
const routeId = getArg("route");
const root = resolveConventionsRoot();
const currentScriptDir = path.dirname(fileURLToPath(import.meta.url));

function readStdin(): string {
  try {
    if (process.stdin.isTTY) return "";
    return fs.readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function parseHookInput(stdin: string): JsonMap {
  if (!stdin.trim()) return {};
  try {
    const parsed = JSON.parse(stdin);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as JsonMap : {};
  } catch {
    return {};
  }
}

function collectChangedFiles(hookInput: JsonMap): string[] {
  const files = new Set<string>();
  const candidates = [
    hookInput?.tool_input?.file_path,
    hookInput?.tool_input?.path,
    hookInput?.tool_input?.notebook_path,
    hookInput?.tool_response?.filePath,
    hookInput?.tool_response?.path,
  ];
  for (const value of candidates) {
    if (typeof value === "string" && value.trim()) files.add(value.trim());
  }
  return [...files];
}

function writeHookOutput(ok: boolean, message: string, details: JsonMap = {}): void {
  const hookEventName = typeof details.hook_event_name === "string" ? details.hook_event_name : undefined;
  const output: JsonMap = {
    ok,
    route: routeId,
    message,
    details,
  };
  if (hookEventName) {
    output.hookSpecificOutput = {
      hookEventName,
      additionalContext: message,
    };
    if (!ok && (hookEventName === "PostToolUse" || hookEventName === "PreToolUse")) {
      output.hookSpecificOutput.decision = "block";
      output.hookSpecificOutput.reason = message;
    }
  }
  console.log(JSON.stringify(output, null, 2));
}

function invokeRouteRunnable(): { command: string; args: string[] } {
  const compiledCandidate = path.join(currentScriptDir, "invoke-route.js");
  if (fs.existsSync(compiledCandidate)) return { command: process.execPath, args: [compiledCandidate] };

  const sourceCandidate = path.join(root, "scripts", "invoke-route.ts");
  const localBin = process.platform === "win32"
    ? path.join(root, "scripts", "node_modules", ".bin", "tsx.cmd")
    : path.join(root, "scripts", "node_modules", ".bin", "tsx");

  if (fs.existsSync(localBin)) return { command: localBin, args: [sourceCandidate] };
  return { command: process.platform === "win32" ? "npx.cmd" : "npx", args: ["tsx", sourceCandidate] };
}

if (!routeId) {
  writeHookOutput(false, "Missing --route argument", { script_id: SCRIPT_ID });
  process.exit(2);
}

if (routeId === "invoke_route") {
  writeHookOutput(false, "run-executor-route cannot invoke invoke_route recursively; call invoke-route.ts directly for wrapper diagnostics", { script_id: SCRIPT_ID, route: routeId });
  process.exit(2);
}

const routes = readExecutorRoutes(root);
const route = routes.get(routeId);
if (!route) {
  writeHookOutput(false, `Unknown executor route: ${routeId}`, { script_id: SCRIPT_ID });
  process.exit(2);
}

if (typeof route.script !== "string" || !route.script.startsWith("scripts/")) {
  writeHookOutput(false, `Route ${routeId} does not resolve to a centralized scripts/ implementation`, { script_id: SCRIPT_ID });
  process.exit(2);
}

const scriptPath = path.join(root, route.script);
if (!fs.existsSync(scriptPath)) {
  writeHookOutput(false, `Route ${routeId} script path does not exist: ${route.script}`, { script_id: SCRIPT_ID });
  process.exit(2);
}

const stdin = readStdin();
const hookInput = parseHookInput(stdin);
function removeRootArgs(args: string[]): string[] {
  const out: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const current = args[index];
    if (current === "--root") {
      index += 1;
      continue;
    }
    if (current.startsWith("--root=")) continue;
    out.push(current);
  }
  return out;
}

const forwardedArgs = removeRootArgs(removeRouteArgs(process.argv.slice(2)));
const extraArgs: string[] = [];
const changedFiles = collectChangedFiles(hookInput);
if (routeId === "validate_changed_files" && changedFiles.length) {
  extraArgs.push("--changed", changedFiles.join(","));
}

const runnable = invokeRouteRunnable();
const result = spawnSync(runnable.command, [...runnable.args, "--root", root, "--route", routeId, ...forwardedArgs, ...extraArgs], {
  cwd: path.join(root, "scripts"),
  encoding: "utf8",
  env: { ...process.env },
  input: stdin,
});

if (result.stdout) process.stdout.write(result.stdout);
if (result.stderr) process.stderr.write(result.stderr);

if (result.error) {
  writeHookOutput(false, `Executor route wrapper process failed: ${result.error.message}`, {
    script_id: SCRIPT_ID,
    route: routeId,
    wrapper: "invoke_route",
  });
  process.exit(3);
}

process.exit(typeof result.status === "number" ? result.status : 3);
