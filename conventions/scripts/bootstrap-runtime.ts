import childProcess from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildUniversalValidationResult,
  finish,
  getArg,
  issue,
  readYamlFile,
  rel,
  resolveConventionsRoot,
  writeYamlFile,
  type Issue,
  type JsonMap,
} from "./lib/common.js";

const SCRIPT_ID = "bootstrap-runtime";
const ROUTE_ID = "bootstrap_runtime";
const root = resolveConventionsRoot();
const issues: Issue[] = [];
const outputPath = ".ai/runtime/runtime-bootstrap-result.yaml";
const validationPath = ".ai/validation/bootstrap-runtime.result.yaml";
const currentScriptDir = path.dirname(fileURLToPath(import.meta.url));
const npmCommand = process.platform === "win32" ? "npm.cmd" : "npm";

interface CommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

interface SnapshotEntry {
  path: string;
  type: "file" | "symlink";
  size_bytes: number;
  sha256: string;
}

function add(severity: Issue["severity"], code: string, message: string, file?: string, detail?: JsonMap): void {
  issues.push(issue(severity, code, message, file, detail));
}

function sha256(content: Buffer | string): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as JsonMap)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, canonicalize(child)]),
    );
  }
  return value;
}

function canonicalHash(value: unknown): string {
  return sha256(JSON.stringify(canonicalize(value)) ?? "undefined");
}

function isExcluded(relativePath: string): boolean {
  if (!relativePath) return false;
  const segments = relativePath.replace(/\\/g, "/").split("/");
  return segments.some(segment => segment === ".ai" || segment === ".git" || segment === "node_modules" || segment.startsWith(".tmp-"));
}

function sourceSnapshot(base: string): { hash: string; entries: SnapshotEntry[] } {
  const entries: SnapshotEntry[] = [];

  function walk(directory: string): void {
    for (const child of fs.readdirSync(directory, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name))) {
      const absolutePath = path.join(directory, child.name);
      const relativePath = path.relative(base, absolutePath).replace(/\\/g, "/");
      if (isExcluded(relativePath)) continue;
      const stat = fs.lstatSync(absolutePath);
      if (stat.isDirectory()) {
        walk(absolutePath);
      } else if (stat.isFile()) {
        const content = fs.readFileSync(absolutePath);
        entries.push({ path: relativePath, type: "file", size_bytes: content.byteLength, sha256: sha256(content) });
      } else if (stat.isSymbolicLink()) {
        const target = fs.readlinkSync(absolutePath);
        entries.push({ path: relativePath, type: "symlink", size_bytes: Buffer.byteLength(target), sha256: sha256(target) });
      }
    }
  }

  walk(base);
  entries.sort((left, right) => left.path.localeCompare(right.path));
  return { hash: canonicalHash(entries), entries };
}

function commandResult(command: string, args: string[], cwd: string, timeout: number): CommandResult {
  const result = childProcess.spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    timeout,
    maxBuffer: 1024 * 1024 * 8,
    env: {
      ...process.env,
      npm_config_registry: "https://registry.npmjs.org/",
      npm_config_audit: "false",
      npm_config_fund: "false",
    },
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error,
  };
}

function invokePrerequisiteRoute(routeId: string): CommandResult {
  const compiledWrapper = path.join(currentScriptDir, "invoke-route.js");
  if (fs.existsSync(compiledWrapper)) {
    return commandResult(process.execPath, [compiledWrapper, "--root", root, "--route", routeId], path.join(root, "scripts"), 120000);
  }
  return commandResult(npmCommand, ["run", "invoke:route", "--", "--route", routeId], path.join(root, "scripts"), 120000);
}

function readValidationArtifact(relativePath: string): JsonMap | undefined {
  const absolutePath = path.join(root, relativePath);
  if (!fs.existsSync(absolutePath)) return undefined;
  try {
    return readYamlFile(absolutePath);
  } catch {
    return undefined;
  }
}

function copyRuntimeSource(source: string, target: string): void {
  fs.cpSync(source, target, {
    recursive: true,
    force: true,
    filter: sourcePath => {
      const relativePath = path.relative(source, sourcePath);
      return !isExcluded(relativePath);
    },
  });
}

let sourceBefore: { hash: string; entries: SnapshotEntry[] };
try {
  sourceBefore = sourceSnapshot(root);
} catch (error) {
  add("critical", "BOOTSTRAP_SOURCE_SNAPSHOT_FAILED", "Canonical runtime source could not be hashed before bootstrap.", undefined, { error: String(error) });
  sourceBefore = { hash: "", entries: [] };
}

const packageLockPath = path.join(root, "scripts", "package-lock.json");
const packageLockHash = fs.existsSync(packageLockPath) ? sha256(fs.readFileSync(packageLockPath)) : null;

const prerequisiteResults: Record<string, JsonMap> = {};
const prerequisiteDefinitions = [
  {
    routeId: "validate_runtime_environment",
    artifactPath: ".ai/runtime/runtime-environment-validation.yaml",
    failureCode: "BOOTSTRAP_RUNTIME_ENVIRONMENT_VALIDATION_FAILED",
  },
  {
    routeId: "validate_package_manager_state",
    artifactPath: ".ai/runtime/package-manager-state-validation.yaml",
    failureCode: "BOOTSTRAP_PACKAGE_MANAGER_STATE_VALIDATION_FAILED",
  },
];

for (const prerequisite of prerequisiteDefinitions) {
  const result = invokePrerequisiteRoute(prerequisite.routeId);
  const artifact = readValidationArtifact(prerequisite.artifactPath);
  prerequisiteResults[prerequisite.routeId] = {
    route_id: prerequisite.routeId,
    exit_code: result.status,
    artifact_path: prerequisite.artifactPath,
    artifact_status: artifact?.status ?? null,
    blocking: artifact?.blocking ?? null,
    stdout_sha256: sha256(result.stdout),
    stderr_sha256: sha256(result.stderr),
  };
  if (result.status !== 0 || artifact?.blocking !== false) {
    add("error", prerequisite.failureCode, `Runtime bootstrap prerequisite route ${prerequisite.routeId} did not produce a non-blocking result.`, prerequisite.artifactPath, {
      exit_code: result.status,
      artifact_status: artifact?.status ?? null,
      blocking: artifact?.blocking ?? null,
      process_error: result.error ? String(result.error) : undefined,
    });
  }
}

const prerequisiteBlocked = issues.some(entry => entry.code.startsWith("BOOTSTRAP_RUNTIME_ENVIRONMENT_") || entry.code.startsWith("BOOTSTRAP_PACKAGE_MANAGER_STATE_"));
const workspaceParentArg = getArg("workspace-parent");
const workspaceParent = workspaceParentArg ? path.resolve(workspaceParentArg) : os.tmpdir();
let isolatedRoot: string | undefined;
let cleanupSucceeded = true;
let installAttempted = false;
let installResult: CommandResult | undefined;
let smokeAttempted = false;
let smokeResult: CommandResult | undefined;
let isolatedLockHashBefore: string | null = null;
let isolatedLockHashAfter: string | null = null;

if (!prerequisiteBlocked && !issues.some(entry => entry.severity === "critical")) {
  try {
    fs.mkdirSync(workspaceParent, { recursive: true });
    isolatedRoot = fs.mkdtempSync(path.join(workspaceParent, "conventions-runtime-bootstrap-"));
    copyRuntimeSource(root, isolatedRoot);

    const isolatedScripts = path.join(isolatedRoot, "scripts");
    const isolatedLockPath = path.join(isolatedScripts, "package-lock.json");
    if (!fs.existsSync(isolatedLockPath)) {
      add("error", "BOOTSTRAP_PACKAGE_LOCK_MISSING", "Isolated runtime copy does not contain scripts/package-lock.json.");
    } else {
      isolatedLockHashBefore = sha256(fs.readFileSync(isolatedLockPath));
      if (packageLockHash !== isolatedLockHashBefore) {
        add("error", "BOOTSTRAP_PACKAGE_LOCK_COPY_MISMATCH", "Isolated package lock does not match canonical source.");
      }

      installAttempted = true;
      installResult = commandResult(
        npmCommand,
        ["ci", "--no-audit", "--no-fund", "--registry=https://registry.npmjs.org/"],
        isolatedScripts,
        300000,
      );
      isolatedLockHashAfter = fs.existsSync(isolatedLockPath) ? sha256(fs.readFileSync(isolatedLockPath)) : null;
      if (installResult.status !== 0) {
        add("error", "BOOTSTRAP_CLEAN_INSTALL_FAILED", "npm ci failed in the isolated runtime workspace.", undefined, {
          exit_code: installResult.status,
          process_error: installResult.error ? String(installResult.error) : undefined,
          stdout_sha256: sha256(installResult.stdout),
          stderr_sha256: sha256(installResult.stderr),
        });
      }
      if (isolatedLockHashBefore !== isolatedLockHashAfter) {
        add("error", "BOOTSTRAP_PACKAGE_LOCK_MUTATED", "npm ci modified the isolated package lock.");
      }

      if (installResult.status === 0) {
        smokeAttempted = true;
        smokeResult = commandResult(
          npmCommand,
          ["run", "invoke:route", "--", "--route", "validate_executor_routes"],
          isolatedScripts,
          180000,
        );
        if (smokeResult.status !== 0) {
          add("error", "BOOTSTRAP_FRESH_ROUTE_SMOKE_FAILED", "Fresh validate_executor_routes invocation failed after clean install.", undefined, {
            exit_code: smokeResult.status,
            process_error: smokeResult.error ? String(smokeResult.error) : undefined,
            stdout_sha256: sha256(smokeResult.stdout),
            stderr_sha256: sha256(smokeResult.stderr),
          });
        }
      }
    }
  } catch (error) {
    add("error", "BOOTSTRAP_ISOLATED_WORKSPACE_FAILED", "Runtime source could not be bootstrapped in an isolated workspace.", undefined, { error: String(error) });
  } finally {
    if (isolatedRoot && fs.existsSync(isolatedRoot)) {
      try {
        fs.rmSync(isolatedRoot, { recursive: true, force: true });
      } catch (error) {
        cleanupSucceeded = false;
        add("error", "BOOTSTRAP_WORKSPACE_CLEANUP_FAILED", "Isolated runtime workspace could not be removed.", undefined, { error: String(error) });
      }
    }
  }
}

let sourceAfter: { hash: string; entries: SnapshotEntry[] };
try {
  sourceAfter = sourceSnapshot(root);
} catch (error) {
  add("critical", "BOOTSTRAP_SOURCE_RESNAPSHOT_FAILED", "Canonical runtime source could not be hashed after bootstrap.", undefined, { error: String(error) });
  sourceAfter = { hash: "", entries: [] };
}
if (sourceBefore.hash !== sourceAfter.hash) {
  add("critical", "BOOTSTRAP_CANONICAL_SOURCE_MUTATED", "Runtime bootstrap modified canonical source content.", undefined, {
    before_hash: sourceBefore.hash,
    after_hash: sourceAfter.hash,
  });
}

const hasBlockingIssue = issues.some(entry => entry.severity === "error" || entry.severity === "critical");
const status = prerequisiteBlocked ? "blocked" : hasBlockingIssue ? "failed" : "passed";
const validationResult = buildUniversalValidationResult(SCRIPT_ID, issues, {
  route_id: ROUTE_ID,
  status_override: status === "blocked" ? "blocked" : status === "failed" ? "failed" : undefined,
  evidence: [
    { evidence_type: "runtime_source_snapshot", path: ".", hash: sourceBefore.hash, file_count: sourceBefore.entries.length },
    { evidence_type: "package_lock", path: "scripts/package-lock.json", hash: packageLockHash },
    { evidence_type: "runtime_environment_validation", path: ".ai/runtime/runtime-environment-validation.yaml" },
    { evidence_type: "package_manager_state_validation", path: ".ai/runtime/package-manager-state-validation.yaml" },
  ],
  summary: {
    isolated_clean_install: installResult?.status === 0,
    fresh_route_smoke: smokeResult?.status === 0,
    canonical_source_unchanged: sourceBefore.hash === sourceAfter.hash,
    isolated_workspace_cleaned: cleanupSucceeded,
  },
});

const resultWithoutHash = {
  artifact: "runtime_bootstrap_result",
  schema_version: "1.0",
  generated_by: SCRIPT_ID,
  route_id: ROUTE_ID,
  status,
  blocking: validationResult.blocking,
  source_hash: sourceBefore.hash,
  source_hash_after: sourceAfter.hash,
  source_file_count: sourceBefore.entries.length,
  package_lock_hash: packageLockHash,
  prerequisites: prerequisiteResults,
  install: {
    attempted: installAttempted,
    command: "npm ci --no-audit --no-fund --registry=https://registry.npmjs.org/",
    exit_code: installResult?.status ?? null,
    stdout_sha256: installResult ? sha256(installResult.stdout) : null,
    stderr_sha256: installResult ? sha256(installResult.stderr) : null,
    lockfile_hash_before: isolatedLockHashBefore,
    lockfile_hash_after: isolatedLockHashAfter,
    lockfile_unchanged: isolatedLockHashBefore !== null && isolatedLockHashBefore === isolatedLockHashAfter,
  },
  smoke: {
    attempted: smokeAttempted,
    route_id: "validate_executor_routes",
    invocation_wrapper: "invoke_route",
    exit_code: smokeResult?.status ?? null,
    stdout_sha256: smokeResult ? sha256(smokeResult.stdout) : null,
    stderr_sha256: smokeResult ? sha256(smokeResult.stderr) : null,
  },
  mutation_boundary: {
    canonical_source_unchanged: sourceBefore.hash === sourceAfter.hash,
    isolated_workspace_cleaned: cleanupSucceeded,
  },
  evidence: validationResult.evidence,
  validation_result: validationResult,
};
const bootstrapResult = {
  ...resultWithoutHash,
  output_hash: canonicalHash(resultWithoutHash),
};

writeYamlFile(path.join(root, outputPath), bootstrapResult);
finish(SCRIPT_ID, issues, [outputPath, validationPath], {
  validation_result: validationResult,
  runtime_bootstrap_result: bootstrapResult,
});
