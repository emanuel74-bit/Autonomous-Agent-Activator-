import fs from "node:fs";
import path from "node:path";
import os from "node:os";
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

const SCRIPT_ID = "validate-runtime-bootstrap";
const ROUTE_ID = "validate_runtime_bootstrap";
const root = resolveConventionsRoot();
const issues: Issue[] = [];
const reportRelPath = ".ai/reports/runtime-bootstrap-report.yaml";
const reportPath = path.join(root, reportRelPath);
const policyRelPath = "runtime/conventions.runtime-bootstrap.yaml";

function add(severity: Issue["severity"], code: string, message: string, file?: string, detail?: JsonMap): void {
  issues.push(issue(severity, code, message, file, detail));
}

function exists(relPath: string): boolean {
  return fs.existsSync(path.join(root, relPath));
}

function readJson(relPath: string): JsonMap | undefined {
  const fullPath = path.join(root, relPath);
  if (!fs.existsSync(fullPath)) return undefined;
  try {
    return JSON.parse(fs.readFileSync(fullPath, "utf8")) as JsonMap;
  } catch (error) {
    add("error", "RUNTIME_JSON_UNREADABLE", "Runtime bootstrap JSON file could not be parsed.", relPath, { error: String(error) });
    return undefined;
  }
}

function parseVersion(version: string): number[] {
  return version.replace(/^v/, "").split(".").map(part => Number.parseInt(part, 10)).map(value => Number.isFinite(value) ? value : 0);
}

function compareVersions(a: string, b: string): number {
  const left = parseVersion(a);
  const right = parseVersion(b);
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

function listDirectories(relPath: string): string[] {
  const fullPath = path.join(root, relPath);
  if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isDirectory()) return [];
  return fs.readdirSync(fullPath, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .sort();
}

const requiredFiles = [
  "scripts/package.json",
  "scripts/tsconfig.json",
  "scripts/lib/common.ts",
  "executors/conventions.executor-routes.yaml",
  policyRelPath,
];

for (const file of requiredFiles) {
  if (!exists(file) || !fs.statSync(path.join(root, file)).isFile()) {
    add("error", "RUNTIME_REQUIRED_FILE_MISSING", "Runtime bootstrap is missing a required file.", file, { file });
  }
}

let policy: JsonMap | undefined;
try {
  policy = exists(policyRelPath) ? readYamlFile(path.join(root, policyRelPath)) : undefined;
} catch (error) {
  add("error", "RUNTIME_BOOTSTRAP_POLICY_UNREADABLE", "Runtime bootstrap policy could not be parsed.", policyRelPath, { error: String(error) });
}

try {
  const routes = readExecutorRoutes(root);
  const route = routes.get(ROUTE_ID);
  if (!route) {
    add("error", "RUNTIME_BOOTSTRAP_ROUTE_MISSING", "Runtime bootstrap validator route must be declared in the central executor route map.", "executors/conventions.executor-routes.yaml", { route_id: ROUTE_ID });
  } else {
    if (route.script !== "scripts/validate-runtime-bootstrap.ts") {
      add("error", "RUNTIME_BOOTSTRAP_ROUTE_SCRIPT_INVALID", "Runtime bootstrap route must point to scripts/validate-runtime-bootstrap.ts.", "executors/conventions.executor-routes.yaml", { route_script: route.script });
    }
    if (route.executor_type !== "validation") {
      add("error", "RUNTIME_BOOTSTRAP_ROUTE_TYPE_INVALID", "Runtime bootstrap route must be a validation executor route.", "executors/conventions.executor-routes.yaml", { executor_type: route.executor_type });
    }
  }
} catch (error) {
  add("error", "RUNTIME_ROUTE_MAP_UNREADABLE", "Central executor route map could not be read during runtime bootstrap validation.", "executors/conventions.executor-routes.yaml", { error: String(error) });
}

const packageJson = readJson("scripts/package.json");
const tsconfig = readJson("scripts/tsconfig.json");

const nodeVersion = process.version.replace(/^v/, "");
const minimumNodeVersion = String(policy?.sections?.runtime_requirements?.node?.minimum_version ?? "18.8.0");
const acceptedMajorVersions = Array.isArray(policy?.sections?.runtime_requirements?.node?.accepted_major_versions)
  ? policy.sections.runtime_requirements.node.accepted_major_versions.map((value: unknown) => Number(value))
  : [18, 20, 22];
const nodeMajor = parseVersion(nodeVersion)[0] ?? 0;

if (compareVersions(nodeVersion, minimumNodeVersion) < 0) {
  add("error", "RUNTIME_NODE_VERSION_TOO_LOW", "Current Node.js version is below the minimum supported runtime bootstrap version.", undefined, { current: nodeVersion, minimum: minimumNodeVersion });
} else if (!acceptedMajorVersions.includes(nodeMajor)) {
  add("warning", "RUNTIME_NODE_MAJOR_UNLISTED", "Current Node.js major version is not in the accepted major-version list; validate before production certification.", undefined, { current: nodeVersion, accepted_major_versions: acceptedMajorVersions, rollout_mode: "observe" });
}

if (packageJson) {
  if (packageJson.type !== "module") {
    add("error", "RUNTIME_PACKAGE_TYPE_INVALID", "Scripts package must remain ESM for NodeNext route execution.", "scripts/package.json", { type: packageJson.type });
  }
  if (!packageJson.scripts || typeof packageJson.scripts !== "object") {
    add("error", "RUNTIME_PACKAGE_SCRIPTS_MISSING", "Scripts package must declare executable npm scripts.", "scripts/package.json");
  } else if (!("validate:runtime-bootstrap" in packageJson.scripts)) {
    add("error", "RUNTIME_BOOTSTRAP_NPM_SCRIPT_MISSING", "Scripts package must expose validate:runtime-bootstrap.", "scripts/package.json");
  }
  const dependencies = packageJson.dependencies && typeof packageJson.dependencies === "object" ? packageJson.dependencies as JsonMap : {};
  if (!("yaml" in dependencies)) {
    add("error", "RUNTIME_YAML_DEPENDENCY_MISSING", "Scripts package must declare yaml dependency used by shared runtime utilities.", "scripts/package.json");
  }
}

if (tsconfig) {
  if (tsconfig.compilerOptions?.module !== "NodeNext" || tsconfig.compilerOptions?.moduleResolution !== "NodeNext") {
    add("error", "RUNTIME_TSCONFIG_NODENEXT_REQUIRED", "Scripts TypeScript config must use NodeNext module and moduleResolution.", "scripts/tsconfig.json", { module: tsconfig.compilerOptions?.module, moduleResolution: tsconfig.compilerOptions?.moduleResolution });
  }
  if (tsconfig.compilerOptions?.strict !== true) {
    add("warning", "RUNTIME_TSCONFIG_STRICT_DISABLED", "Scripts TypeScript config should remain strict for deterministic validation behavior.", "scripts/tsconfig.json", { rollout_mode: "observe" });
  }
}

const packageLockPresent = exists("scripts/package-lock.json");
if (!packageLockPresent) {
  add("warning", "RUNTIME_PACKAGE_LOCK_MISSING", "Scripts runtime has no npm lockfile; dependency resolution may vary across bootstrap environments.", "scripts/package-lock.json", { rollout_mode: "observe" });
}

const nodeModulesPresent = exists("scripts/node_modules") && fs.statSync(path.join(root, "scripts/node_modules")).isDirectory();
if (nodeModulesPresent) {
  add("warning", "RUNTIME_EMBEDDED_NODE_MODULES_PRESENT", "Scripts runtime contains embedded node_modules; target hosts should bootstrap dependencies locally.", "scripts/node_modules", { rollout_mode: "observe" });
}

const esbuildPackages = listDirectories("scripts/node_modules/@esbuild");
const expectedEsbuildPackage = `${os.platform()}-${os.arch()}`;
if (esbuildPackages.length > 0 && !esbuildPackages.some(name => name.includes(expectedEsbuildPackage))) {
  add("warning", "RUNTIME_ESBUILD_PLATFORM_MISMATCH", "Bundled esbuild native dependency does not appear to match this execution host; use compiled JavaScript fallback or local bootstrap.", "scripts/node_modules/@esbuild", { installed_packages: esbuildPackages, expected_platform_fragment: expectedEsbuildPackage, rollout_mode: "observe" });
}

const validationResult = buildUniversalValidationResult(SCRIPT_ID, issues, {
  route_id: ROUTE_ID,
  evidence: [
    { evidence_type: "runtime_bootstrap_policy", evidence_ref: policyRelPath, path: policyRelPath },
    { evidence_type: "scripts_package_manifest", evidence_ref: "scripts/package.json", path: "scripts/package.json" },
    { evidence_type: "scripts_tsconfig", evidence_ref: "scripts/tsconfig.json", path: "scripts/tsconfig.json" },
  ],
  summary: {
    rollout_mode: "observe",
    current_node_version: nodeVersion,
    minimum_node_version: minimumNodeVersion,
    accepted_major_versions: acceptedMajorVersions,
    package_lock_present: packageLockPresent,
    embedded_node_modules_present: nodeModulesPresent,
    esbuild_packages: esbuildPackages,
    compiled_javascript_fallback_supported: true,
  },
});

ensureDir(path.dirname(reportPath));
writeYamlFile(reportPath, {
  artifact: "runtime_bootstrap_report",
  schema_version: "1.0",
  generated_by: SCRIPT_ID,
  route_id: ROUTE_ID,
  status: issues.some(item => item.severity === "error" || item.severity === "critical") ? "failed" : "passed_with_observations",
  rollout_mode: "observe",
  validation_result: validationResult,
  runtime: {
    node_version: nodeVersion,
    platform: os.platform(),
    architecture: os.arch(),
    package_lock_present: packageLockPresent,
    embedded_node_modules_present: nodeModulesPresent,
    esbuild_packages: esbuildPackages,
  },
});

finish(SCRIPT_ID, issues, [reportRelPath], {
  rollout_mode: "observe",
  runtime_bootstrap_report: reportRelPath,
  current_node_version: nodeVersion,
  package_lock_present: packageLockPresent,
  embedded_node_modules_present: nodeModulesPresent,
  esbuild_platform_warning_count: esbuildPackages.length > 0 && !esbuildPackages.some(name => name.includes(expectedEsbuildPackage)) ? 1 : 0,
});
