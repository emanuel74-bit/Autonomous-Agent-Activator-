import fs from "node:fs";
import path from "node:path";
import {
  buildUniversalValidationResult,
  ensureDir,
  finish,
  issue,
  readExecutorRoutes,
  rel,
  resolveConventionsRoot,
  writeYamlFile,
  type Issue,
  type JsonMap,
} from "./lib/common.js";

const SCRIPT_ID = "validate-release-artifact";
const ROUTE_ID = "validate_release_artifact";
const root = resolveConventionsRoot();
const issues: Issue[] = [];
const reportRelPath = ".ai/reports/release-artifact-integrity-report.yaml";
const reportPath = path.join(root, reportRelPath);

const requiredDirectories = [
  "executors",
  "scripts",
  "missions",
  "validation",
  "reports",
];

const requiredFiles = [
  "executors/conventions.executor-routes.yaml",
  "scripts/package.json",
  "scripts/tsconfig.json",
  "release/conventions.release-package-manifest.yaml",
];

function add(severity: Issue["severity"], code: string, message: string, file?: string, detail?: JsonMap): void {
  issues.push(issue(severity, code, message, file, detail));
}

function exists(relPath: string): boolean {
  return fs.existsSync(path.join(root, relPath));
}

function walk(dir: string, visitor: (fullPath: string, entry: fs.Dirent) => void): void {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    visitor(fullPath, entry);
    if (entry.isDirectory()) walk(fullPath, visitor);
  }
}

for (const directory of requiredDirectories) {
  if (!exists(directory) || !fs.statSync(path.join(root, directory)).isDirectory()) {
    add("error", "RELEASE_REQUIRED_DIRECTORY_MISSING", "Release artifact is missing a required convention directory.", directory, { directory });
  }
}

for (const file of requiredFiles) {
  if (!exists(file) || !fs.statSync(path.join(root, file)).isFile()) {
    add("error", "RELEASE_REQUIRED_FILE_MISSING", "Release artifact is missing a required convention file.", file, { file });
  }
}

try {
  const routes = readExecutorRoutes(root);
  if (!routes.has(ROUTE_ID)) {
    add("error", "RELEASE_VALIDATOR_ROUTE_MISSING", "Release artifact validator route must be declared in the central executor route map.", "executors/conventions.executor-routes.yaml", { route_id: ROUTE_ID });
  } else {
    const route = routes.get(ROUTE_ID)!;
    if (route.script !== "scripts/validate-release-artifact.ts") {
      add("error", "RELEASE_VALIDATOR_ROUTE_SCRIPT_INVALID", "Release artifact validator route must point to scripts/validate-release-artifact.ts.", "executors/conventions.executor-routes.yaml", { route_script: route.script });
    }
    if (route.executor_type !== "validation") {
      add("error", "RELEASE_VALIDATOR_ROUTE_TYPE_INVALID", "Release artifact validator route must be a validation executor route.", "executors/conventions.executor-routes.yaml", { executor_type: route.executor_type });
    }
  }

  const packageRoute = routes.get("validate_release_package");
  if (!packageRoute) {
    add("error", "RELEASE_PACKAGE_VALIDATOR_ROUTE_MISSING", "Release package manifest validator route must be declared before release certification can trust package contents.", "executors/conventions.executor-routes.yaml", { route_id: "validate_release_package" });
  } else {
    if (packageRoute.script !== "scripts/validate-release-package.ts") {
      add("error", "RELEASE_PACKAGE_VALIDATOR_ROUTE_SCRIPT_INVALID", "Release package manifest validator route must point to scripts/validate-release-package.ts.", "executors/conventions.executor-routes.yaml", { route_script: packageRoute.script });
    }
    if (packageRoute.executor_type !== "validation") {
      add("error", "RELEASE_PACKAGE_VALIDATOR_ROUTE_TYPE_INVALID", "Release package manifest validator route must be a validation executor route.", "executors/conventions.executor-routes.yaml", { executor_type: packageRoute.executor_type });
    }
  }
} catch (error) {
  add("error", "RELEASE_ROUTE_MAP_UNREADABLE", "Central executor route map could not be read while validating release artifact integrity.", "executors/conventions.executor-routes.yaml", { error: String(error) });
}

const warningMatches: JsonMap[] = [];
walk(root, (fullPath, entry) => {
  const relative = rel(root, fullPath);
  if (!entry.isDirectory()) return;

  if (entry.name === "node_modules") {
    warningMatches.push({ type: "embedded_dependency_directory", path: relative });
    add("warning", "RELEASE_EMBEDDED_DEPENDENCIES_PRESENT", "Release artifact contains installed dependency directories; target runtimes should bootstrap dependencies locally.", relative, { rollout_mode: "observe" });
    return;
  }

  if (entry.name.startsWith(".tmp-") || entry.name.includes("tmp-conventions-script-build")) {
    warningMatches.push({ type: "temporary_build_directory", path: relative });
    add("warning", "RELEASE_TEMPORARY_BUILD_DIRECTORY_PRESENT", "Release artifact contains temporary build output that should not be treated as source truth.", relative, { rollout_mode: "observe" });
  }

  if (relative === ".ai" || relative.startsWith(".ai/")) {
    warningMatches.push({ type: "runtime_output_directory", path: relative });
    add("warning", "RELEASE_RUNTIME_OUTPUT_PRESENT", "Release artifact contains runtime output directories that should be regenerated by route execution.", relative, { rollout_mode: "observe" });
  }
});

const validationResult = buildUniversalValidationResult(SCRIPT_ID, issues, {
  route_id: ROUTE_ID,
  evidence: [
    { evidence_type: "release_artifact_tree", evidence_ref: ".", path: "." },
    { evidence_type: "executor_route_map", evidence_ref: "executors/conventions.executor-routes.yaml", path: "executors/conventions.executor-routes.yaml" },
  ],
  summary: {
    rollout_mode: "observe",
    enforcement_mode: "warn_only_for_portability_findings",
    required_directory_count: requiredDirectories.length,
    required_file_count: requiredFiles.length,
    release_package_validator_required: true,
    portability_warning_count: warningMatches.length,
  },
});

ensureDir(path.dirname(reportPath));
writeYamlFile(reportPath, {
  artifact: "release_artifact_integrity_report",
  schema_version: "1.0",
  generated_by: SCRIPT_ID,
  route_id: ROUTE_ID,
  status: issues.some(item => item.severity === "error" || item.severity === "critical") ? "failed" : "passed_with_observations",
  rollout_mode: "observe",
  enforcement_mode: "warn_only_for_portability_findings",
  validation_result: validationResult,
  findings: warningMatches,
});

finish(SCRIPT_ID, issues, [reportRelPath], {
  rollout_mode: "observe",
  release_artifact_integrity_report: reportRelPath,
  portability_warning_count: warningMatches.length,
});
