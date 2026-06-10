import fs from "node:fs";
import path from "node:path";
import {
  buildUniversalValidationResult,
  ensureDir,
  finish,
  globMatches,
  issue,
  normalizeRelPath,
  readExecutorRoutes,
  readYamlFile,
  rel,
  resolveConventionsRoot,
  writeYamlFile,
  type Issue,
  type JsonMap,
} from "./lib/common.js";

const SCRIPT_ID = "validate-release-package";
const ROUTE_ID = "validate_release_package";
const root = resolveConventionsRoot();
const issues: Issue[] = [];
const policyRelPath = "release/conventions.release-package-manifest.yaml";
const manifestRelPath = "PACKAGE_MANIFEST.yaml";
const reportRelPath = ".ai/reports/release-package-report.yaml";
const reportPath = path.join(root, reportRelPath);

const fallbackExcludedPatterns = [
  ".ai",
  ".ai/**",
  "scripts/node_modules",
  "scripts/node_modules/**",
  "scripts/.tmp-*",
  "scripts/.tmp-*/**",
  "scripts/package-lock.json",
  "scripts/npm-debug.log",
  "scripts/yarn-error.log",
];

function add(severity: Issue["severity"], code: string, message: string, file?: string, detail?: JsonMap): void {
  issues.push(issue(severity, code, message, file, detail));
}

function exists(relPath: string): boolean {
  return fs.existsSync(path.join(root, relPath));
}

function isFile(relPath: string): boolean {
  const fullPath = path.join(root, relPath);
  return fs.existsSync(fullPath) && fs.statSync(fullPath).isFile();
}

function asStringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0).map(entry => normalizeRelPath(entry.trim()))
    : [];
}

function walkAll(dir: string, visitor: (fullPath: string, entry: fs.Dirent) => void): void {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    visitor(fullPath, entry);
    if (entry.isDirectory()) walkAll(fullPath, visitor);
  }
}

function sourceFileList(): string[] {
  const files: string[] = [];
  walkAll(root, (fullPath, entry) => {
    if (!entry.isFile()) return;
    const relative = rel(root, fullPath);
    if (isExcludedPath(relative)) return;
    files.push(relative);
  });
  return files.sort();
}

let policy: JsonMap = {};
try {
  if (!exists(policyRelPath)) {
    add("error", "RELEASE_PACKAGE_POLICY_MISSING", "Release package manifest policy is missing.", policyRelPath, { file: policyRelPath });
  } else {
    policy = readYamlFile(path.join(root, policyRelPath));
  }
} catch (error) {
  add("error", "RELEASE_PACKAGE_POLICY_UNREADABLE", "Release package manifest policy could not be parsed.", policyRelPath, { error: String(error) });
}

const excludedPatterns = asStringList(policy?.sections?.excluded_release_paths?.path_patterns).length > 0
  ? asStringList(policy.sections.excluded_release_paths.path_patterns)
  : fallbackExcludedPatterns;

function isExcludedPath(candidate: string): boolean {
  const normalized = normalizeRelPath(candidate);
  return excludedPatterns.some(pattern => globMatches(pattern, normalized) || normalizeRelPath(pattern) === normalized);
}

for (const file of [
  manifestRelPath,
  policyRelPath,
  "release/conventions.release-artifact-integrity.yaml",
  "executors/conventions.executor-routes.yaml",
  "scripts/package.json",
]) {
  if (!exists(file)) {
    add("error", "RELEASE_PACKAGE_REQUIRED_FILE_MISSING", "Release package validation is missing a required file.", file, { file });
  }
}

try {
  const routes = readExecutorRoutes(root);
  const route = routes.get(ROUTE_ID);
  if (!route) {
    add("error", "RELEASE_PACKAGE_ROUTE_MISSING", "Release package validator route must be declared in the central executor route map.", "executors/conventions.executor-routes.yaml", { route_id: ROUTE_ID });
  } else {
    if (route.script !== "scripts/validate-release-package.ts") {
      add("error", "RELEASE_PACKAGE_ROUTE_SCRIPT_INVALID", "Release package validator route must point to scripts/validate-release-package.ts.", "executors/conventions.executor-routes.yaml", { route_script: route.script });
    }
    if (route.executor_type !== "validation") {
      add("error", "RELEASE_PACKAGE_ROUTE_TYPE_INVALID", "Release package validator route must be a validation executor route.", "executors/conventions.executor-routes.yaml", { executor_type: route.executor_type });
    }
  }
} catch (error) {
  add("error", "RELEASE_PACKAGE_ROUTE_MAP_UNREADABLE", "Central executor route map could not be read while validating release package manifest.", "executors/conventions.executor-routes.yaml", { error: String(error) });
}

let manifest: JsonMap = {};
try {
  if (exists(manifestRelPath)) manifest = readYamlFile(path.join(root, manifestRelPath));
} catch (error) {
  add("error", "RELEASE_PACKAGE_MANIFEST_UNREADABLE", "PACKAGE_MANIFEST.yaml could not be parsed.", manifestRelPath, { error: String(error) });
}

const packageManifest = manifest.package_manifest && typeof manifest.package_manifest === "object" ? manifest.package_manifest as JsonMap : undefined;
if (!packageManifest) {
  add("error", "RELEASE_PACKAGE_MANIFEST_ROOT_MISSING", "PACKAGE_MANIFEST.yaml must contain a package_manifest root object.", manifestRelPath);
}

const manifestFiles = asStringList(packageManifest?.files);
const manifestFileSet = new Set(manifestFiles);
if (packageManifest) {
  for (const field of ["generated_for", "milestone", "root_folder", "files"]) {
    if (!(field in packageManifest)) {
      add("error", "RELEASE_PACKAGE_MANIFEST_FIELD_MISSING", "PACKAGE_MANIFEST.yaml is missing a required manifest field.", manifestRelPath, { field });
    }
  }
  if (!Array.isArray(packageManifest.files)) {
    add("error", "RELEASE_PACKAGE_MANIFEST_FILES_NOT_LIST", "PACKAGE_MANIFEST.yaml package_manifest.files must be a list.", manifestRelPath);
  }
}

const forbiddenManifestEntries = manifestFiles.filter(isExcludedPath);
for (const entry of forbiddenManifestEntries) {
  add("error", "RELEASE_PACKAGE_MANIFEST_FORBIDDEN_PATH", "PACKAGE_MANIFEST.yaml lists a path that is excluded from clean release packages.", manifestRelPath, { path: entry });
}

for (const entry of manifestFiles) {
  if (path.isAbsolute(entry) || entry.includes("..")) {
    add("error", "RELEASE_PACKAGE_MANIFEST_NON_PORTABLE_PATH", "PACKAGE_MANIFEST.yaml file entries must be normalized relative paths inside the package root.", manifestRelPath, { path: entry });
    continue;
  }
  if (!isExcludedPath(entry) && !isFile(entry)) {
    add("warning", "RELEASE_PACKAGE_MANIFEST_LISTS_MISSING_FILE", "PACKAGE_MANIFEST.yaml lists a file that is not present in the candidate tree.", manifestRelPath, { path: entry, rollout_mode: "warn" });
  }
}

const candidateForbiddenPaths: JsonMap[] = [];
walkAll(root, (fullPath, entry) => {
  const relative = rel(root, fullPath);
  if (!isExcludedPath(relative)) return;
  candidateForbiddenPaths.push({ path: relative, entry_type: entry.isDirectory() ? "directory" : entry.isFile() ? "file" : "other" });
});

const currentSourceFiles = sourceFileList();
const manifestMissingCurrentSourceFiles = currentSourceFiles.filter(file => !manifestFileSet.has(file));
for (const file of manifestMissingCurrentSourceFiles.slice(0, 50)) {
  add("warning", "RELEASE_PACKAGE_MANIFEST_MISSING_CURRENT_SOURCE_FILE", "PACKAGE_MANIFEST.yaml does not list a current clean source file; manifest should be regenerated before certification.", file, { rollout_mode: "warn" });
}
if (manifestMissingCurrentSourceFiles.length > 50) {
  add("warning", "RELEASE_PACKAGE_MANIFEST_MISSING_SOURCE_FILE_LIMIT", "PACKAGE_MANIFEST.yaml is missing additional clean source files beyond the first 50 reported entries.", manifestRelPath, { missing_count: manifestMissingCurrentSourceFiles.length, reported_count: 50, rollout_mode: "warn" });
}

for (const match of candidateForbiddenPaths.slice(0, 100)) {
  add("warning", "RELEASE_PACKAGE_FORBIDDEN_PATH_PRESENT_IN_CANDIDATE", "Release candidate tree contains a path excluded from clean release packages; remove it before certification enforcement.", String(match.path), { ...match, rollout_mode: "warn" });
}
if (candidateForbiddenPaths.length > 100) {
  add("warning", "RELEASE_PACKAGE_FORBIDDEN_PATH_LIMIT", "Release candidate tree contains additional excluded paths beyond the first 100 reported entries.", manifestRelPath, { forbidden_path_count: candidateForbiddenPaths.length, reported_count: 100, rollout_mode: "warn" });
}

const validationResult = buildUniversalValidationResult(SCRIPT_ID, issues, {
  route_id: ROUTE_ID,
  evidence: [
    { evidence_type: "release_package_policy", evidence_ref: policyRelPath, path: policyRelPath },
    { evidence_type: "package_manifest", evidence_ref: manifestRelPath, path: manifestRelPath },
    { evidence_type: "candidate_tree_scan", evidence_ref: ".", path: "." },
  ],
  summary: {
    rollout_mode: "warn",
    manifest_file_count: manifestFiles.length,
    current_clean_source_file_count: currentSourceFiles.length,
    manifest_missing_current_source_file_count: manifestMissingCurrentSourceFiles.length,
    forbidden_manifest_entry_count: forbiddenManifestEntries.length,
    forbidden_candidate_path_count: candidateForbiddenPaths.length,
    excluded_pattern_count: excludedPatterns.length,
  },
});

ensureDir(path.dirname(reportPath));
writeYamlFile(reportPath, {
  artifact: "release_package_report",
  schema_version: "1.0",
  generated_by: SCRIPT_ID,
  route_id: ROUTE_ID,
  status: issues.some(item => item.severity === "error" || item.severity === "critical") ? "failed" : "passed_with_warnings",
  rollout_mode: "warn",
  validation_result: validationResult,
  manifest_summary: {
    manifest_file_count: manifestFiles.length,
    current_clean_source_file_count: currentSourceFiles.length,
    manifest_missing_current_source_file_count: manifestMissingCurrentSourceFiles.length,
    forbidden_manifest_entry_count: forbiddenManifestEntries.length,
    forbidden_candidate_path_count: candidateForbiddenPaths.length,
  },
  forbidden_candidate_paths_sample: candidateForbiddenPaths.slice(0, 100),
  forbidden_candidate_path_count: candidateForbiddenPaths.length,
  manifest_missing_current_source_files: manifestMissingCurrentSourceFiles,
});

finish(SCRIPT_ID, issues, [reportRelPath], {
  rollout_mode: "warn",
  release_package_report: reportRelPath,
  manifest_file_count: manifestFiles.length,
  current_clean_source_file_count: currentSourceFiles.length,
  manifest_missing_current_source_file_count: manifestMissingCurrentSourceFiles.length,
  forbidden_manifest_entry_count: forbiddenManifestEntries.length,
  forbidden_candidate_path_count: candidateForbiddenPaths.length,
});
