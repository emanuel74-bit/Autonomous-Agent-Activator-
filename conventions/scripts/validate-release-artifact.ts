import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  finish,
  getArg,
  issue,
  normalizeRelPath,
  readYamlFile,
  resolveConventionsRoot,
  writeYamlFile,
  type Issue,
  type JsonMap,
} from "./lib/common.js";

const SCRIPT_ID = "validate-release-artifact";
const ROUTE_ID = "validate_release_artifact";
const root = resolveConventionsRoot();
const issues: Issue[] = [];
const outputPath = ".ai/release/release-validation-result.yaml";
const validationPath = ".ai/validation/validate-release-artifact.result.yaml";
const sha256Pattern = /^[a-f0-9]{64}$/;

type FileType = "file" | "symlink" | "other";
type PortabilityClass = "portable" | "platform_bound" | "local_environment_bound" | "unknown";

interface FileSnapshot {
  path: string;
  file_type: FileType;
  size_bytes: number;
  sha256: string;
  declared: boolean;
  portability_class: PortabilityClass;
  integrity_findings: string[];
  local_path_signal: boolean;
}

function sha256(content: Buffer | string): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as JsonMap)
        .sort(([left], [right]) => compareStrings(left, right))
        .map(([key, child]) => [key, canonicalize(child)]),
    );
  }
  return value;
}

function canonicalHash(value: unknown): string {
  return sha256(JSON.stringify(canonicalize(value)) ?? "undefined");
}

function isObject(value: unknown): value is JsonMap {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function add(severity: Issue["severity"], code: string, message: string, file?: string, detail?: JsonMap): void {
  issues.push(issue(severity, code, message, file, detail));
}

function logicalPath(candidate: string, base: string): string {
  const relative = path.relative(base, candidate);
  if (!relative.startsWith("..") && !path.isAbsolute(relative)) return normalizeRelPath(relative) || ".";
  return path.basename(candidate);
}

function localPathSignal(text: string): boolean {
  return [
    /\b[A-Za-z]:[\\/][^\s"'<>|]+/,
    /\/Users\/[^/\s]+/,
    /\/home\/[^/\s]+/,
    /\/tmp\//,
  ].some(pattern => pattern.test(text));
}

function isLikelyText(relativePath: string, content: Buffer): boolean {
  if (content.byteLength > 2 * 1024 * 1024 || content.includes(0)) return false;
  const textExtensions = new Set([
    ".bat", ".cjs", ".cmd", ".css", ".env", ".html", ".ini", ".js", ".json", ".jsx",
    ".md", ".mjs", ".ps1", ".sh", ".toml", ".ts", ".tsx", ".txt", ".xml", ".yaml", ".yml",
  ]);
  return textExtensions.has(path.extname(relativePath).toLowerCase()) || content.byteLength < 64 * 1024;
}

function integrityFindings(relativePath: string, declared: boolean): string[] {
  const normalized = normalizeRelPath(relativePath);
  const lower = normalized.toLowerCase();
  const segments = lower.split("/");
  const findings = new Set<string>();
  const lockNames = new Set(["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock"]);

  if (segments.includes("node_modules")) findings.add("bundled_node_modules");
  if (segments.includes(".git")) findings.add("version_control_metadata");
  if (segments.includes(".ai")) findings.add("generated_runtime_artifact");
  if (segments.includes(".cache") || segments.some(segment => segment.startsWith(".tmp-")) || lower.endsWith(".tsbuildinfo")) {
    findings.add("generated_cache");
  }
  if (lockNames.has(path.basename(lower)) && !declared) findings.add("undeclared_package_lock");
  if (lower.startsWith(".claude/") && !declared) findings.add("undeclared_claude_project_file");
  if (!declared) findings.add("undeclared_release_content");
  return [...findings].sort(compareStrings);
}

function portabilityClass(relativePath: string, fileType: FileType, symlinkTarget?: string): PortabilityClass {
  const normalized = normalizeRelPath(relativePath).toLowerCase();
  const extension = path.extname(normalized);
  const platformExtensions = new Set([".node", ".exe", ".dll", ".so", ".dylib"]);
  const platformSegments = ["/@esbuild/win32-", "/@esbuild/linux-", "/@esbuild/darwin-"];

  if (fileType === "symlink" && symlinkTarget && path.isAbsolute(symlinkTarget)) return "local_environment_bound";
  if (platformExtensions.has(extension) || platformSegments.some(segment => `/${normalized}`.includes(segment))) return "platform_bound";
  if (fileType === "other") return "unknown";
  return "portable";
}

function collectReleaseFiles(releaseRoot: string, declaredPaths: Set<string>): FileSnapshot[] {
  const entries: FileSnapshot[] = [];

  function walk(directory: string): void {
    let children: fs.Dirent[];
    try {
      children = fs.readdirSync(directory, { withFileTypes: true }).sort((left, right) => compareStrings(left.name, right.name));
    } catch (error) {
      add("error", "RELEASE_DIRECTORY_UNREADABLE", "Release directory could not be read.", logicalPath(directory, releaseRoot), { error: String(error) });
      return;
    }

    for (const child of children) {
      const absolutePath = path.join(directory, child.name);
      const relativePath = normalizeRelPath(path.relative(releaseRoot, absolutePath));
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(absolutePath);
      } catch (error) {
        add("error", "RELEASE_ENTRY_UNREADABLE", "Release entry metadata could not be read.", relativePath, { error: String(error) });
        continue;
      }

      if (stat.isDirectory()) {
        walk(absolutePath);
        continue;
      }

      const fileType: FileType = stat.isFile() ? "file" : stat.isSymbolicLink() ? "symlink" : "other";
      let content: Buffer;
      let symlinkTarget: string | undefined;
      try {
        if (fileType === "symlink") {
          symlinkTarget = fs.readlinkSync(absolutePath);
          content = Buffer.from(symlinkTarget, "utf8");
        } else {
          content = fs.readFileSync(absolutePath);
        }
      } catch (error) {
        add("error", "RELEASE_ENTRY_CONTENT_UNREADABLE", "Release entry content could not be read.", relativePath, { error: String(error) });
        continue;
      }

      const declared = declaredPaths.has(relativePath);
      entries.push({
        path: relativePath,
        file_type: fileType,
        size_bytes: content.byteLength,
        sha256: sha256(content),
        declared,
        portability_class: portabilityClass(relativePath, fileType, symlinkTarget),
        integrity_findings: integrityFindings(relativePath, declared),
        local_path_signal: isLikelyText(relativePath, content) && localPathSignal(content.toString("utf8")),
      });
    }
  }

  walk(releaseRoot);
  return entries.sort((left, right) => compareStrings(left.path, right.path));
}

function validateManifestShape(manifest: JsonMap): Map<string, JsonMap> {
  const requiredFields = [
    "artifact", "schema_version", "generated_by", "producer_route_id", "subject",
    "package_manifest_path", "package_manifest_sha256", "files", "summary", "manifest_sha256",
  ];
  for (const field of requiredFields) {
    if (!(field in manifest)) add("error", "RELEASE_MANIFEST_REQUIRED_FIELD_MISSING", `Release manifest is missing required field ${field}.`, undefined, { field });
  }
  if (manifest.artifact !== "release_manifest") add("error", "RELEASE_MANIFEST_ARTIFACT_INVALID", "Release manifest artifact must be release_manifest.");
  if (manifest.schema_version !== "1.0") add("error", "RELEASE_MANIFEST_SCHEMA_VERSION_INVALID", "Release manifest schema_version must be 1.0.");
  if (manifest.generated_by !== "generate-release-manifest" || manifest.producer_route_id !== "generate_release_manifest") {
    add("error", "RELEASE_MANIFEST_PRODUCER_INVALID", "Release manifest must be produced by the declared release manifest generator route.");
  }
  if (!isObject(manifest.subject)) add("error", "RELEASE_MANIFEST_SUBJECT_INVALID", "Release manifest subject must be an object.");
  if (!isObject(manifest.summary)) add("error", "RELEASE_MANIFEST_SUMMARY_INVALID", "Release manifest summary must be an object.");
  if (!sha256Pattern.test(String(manifest.package_manifest_sha256 ?? ""))) {
    add("error", "RELEASE_MANIFEST_PACKAGE_HASH_INVALID", "Release manifest package_manifest_sha256 must be lowercase SHA-256.");
  }
  if (!sha256Pattern.test(String(manifest.manifest_sha256 ?? ""))) {
    add("error", "RELEASE_MANIFEST_HASH_INVALID", "Release manifest manifest_sha256 must be lowercase SHA-256.");
  } else {
    const { manifest_sha256: _manifestHash, ...manifestWithoutHash } = manifest;
    const expectedHash = canonicalHash(manifestWithoutHash);
    if (manifest.manifest_sha256 !== expectedHash) {
      add("error", "RELEASE_MANIFEST_HASH_MISMATCH", "Release manifest hash does not match its canonical content.", undefined, {
        expected: expectedHash,
        actual: manifest.manifest_sha256,
      });
    }
  }

  const entries = new Map<string, JsonMap>();
  if (!Array.isArray(manifest.files)) {
    add("error", "RELEASE_MANIFEST_FILES_INVALID", "Release manifest files must be an array.");
    return entries;
  }

  const orderedPaths: string[] = [];
  manifest.files.forEach((entry: unknown, index: number) => {
    if (!isObject(entry)) {
      add("error", "RELEASE_MANIFEST_FILE_ENTRY_INVALID", "Release manifest file entry must be an object.", undefined, { index });
      return;
    }
    const requiredEntryFields = ["path", "file_type", "size_bytes", "sha256", "declared", "portability_class"];
    for (const field of requiredEntryFields) {
      if (!(field in entry)) add("error", "RELEASE_MANIFEST_FILE_FIELD_MISSING", `Release manifest file entry is missing ${field}.`, undefined, { index, field });
    }
    const entryPath = typeof entry.path === "string" ? normalizeRelPath(entry.path) : "";
    if (!entryPath || entryPath !== entry.path || path.isAbsolute(entryPath) || entryPath === ".." || entryPath.startsWith("../")) {
      add("error", "RELEASE_MANIFEST_FILE_PATH_INVALID", "Release manifest file path must be a normalized relative path.", undefined, { index, path: entry.path });
      return;
    }
    if (entries.has(entryPath)) {
      add("error", "RELEASE_MANIFEST_FILE_PATH_DUPLICATE", "Release manifest contains a duplicate file path.", entryPath);
      return;
    }
    if (!["file", "symlink", "other"].includes(String(entry.file_type))) add("error", "RELEASE_MANIFEST_FILE_TYPE_INVALID", "Release manifest file_type is invalid.", entryPath);
    if (!Number.isInteger(entry.size_bytes) || entry.size_bytes < 0) add("error", "RELEASE_MANIFEST_FILE_SIZE_INVALID", "Release manifest size_bytes must be a non-negative integer.", entryPath);
    if (!sha256Pattern.test(String(entry.sha256 ?? ""))) add("error", "RELEASE_MANIFEST_FILE_HASH_INVALID", "Release manifest file sha256 must be lowercase SHA-256.", entryPath);
    if (typeof entry.declared !== "boolean") add("error", "RELEASE_MANIFEST_FILE_DECLARED_INVALID", "Release manifest declared must be boolean.", entryPath);
    if (!["portable", "platform_bound", "local_environment_bound", "unknown"].includes(String(entry.portability_class))) {
      add("error", "RELEASE_MANIFEST_PORTABILITY_CLASS_INVALID", "Release manifest portability_class is invalid.", entryPath);
    }
    if ("integrity_findings" in entry && (!Array.isArray(entry.integrity_findings) || entry.integrity_findings.some((finding: unknown) => typeof finding !== "string"))) {
      add("error", "RELEASE_MANIFEST_INTEGRITY_FINDINGS_INVALID", "Release manifest integrity_findings must be a string array.", entryPath);
    }
    entries.set(entryPath, entry);
    orderedPaths.push(entryPath);
  });

  const sortedPaths = [...orderedPaths].sort(compareStrings);
  if (orderedPaths.some((entryPath, index) => entryPath !== sortedPaths[index])) {
    add("error", "RELEASE_MANIFEST_FILES_NOT_SORTED", "Release manifest file entries must be sorted by path.");
  }
  return entries;
}

function validateManifestSummary(manifest: JsonMap, entries: Map<string, JsonMap>): void {
  if (!isObject(manifest.summary) || !Array.isArray(manifest.files)) return;
  const values = [...entries.values()];
  const expectedCounts = values.reduce<Record<string, number>>((counts, entry) => {
    const fileType = String(entry.file_type ?? "");
    counts[fileType] = (counts[fileType] ?? 0) + 1;
    return counts;
  }, {});
  const expected = {
    file_count: values.length,
    total_bytes: values.reduce((total, entry) => total + (Number.isInteger(entry.size_bytes) ? entry.size_bytes : 0), 0),
    declared_file_count: values.filter(entry => entry.declared === true).length,
    undeclared_file_count: values.filter(entry => entry.declared === false).length,
    forbidden_content_count: values.filter(entry => Array.isArray(entry.integrity_findings) && entry.integrity_findings.some((finding: string) => finding !== "undeclared_release_content")).length,
    portability_finding_count: values.filter(entry => entry.portability_class !== "portable").length,
    counts_by_file_type: expectedCounts,
  };
  for (const [field, expectedValue] of Object.entries(expected)) {
    if (canonicalHash(manifest.summary[field]) !== canonicalHash(expectedValue)) {
      add("error", "RELEASE_MANIFEST_SUMMARY_MISMATCH", `Release manifest summary ${field} does not match file entries.`, undefined, {
        field,
        expected: expectedValue,
        actual: manifest.summary[field],
      });
    }
  }
}

function emitFindingWarnings(files: FileSnapshot[]): void {
  const findingDefinitions: Record<string, { code: string; message: string }> = {
    bundled_node_modules: { code: "RELEASE_BUNDLED_NODE_MODULES", message: "Release contains a bundled node_modules dependency tree." },
    undeclared_claude_project_file: { code: "RELEASE_UNDECLARED_CLAUDE_FILE", message: "Release contains an undeclared Claude project file." },
    undeclared_package_lock: { code: "RELEASE_UNDECLARED_PACKAGE_LOCK", message: "Release contains an undeclared package lock." },
    generated_runtime_artifact: { code: "RELEASE_GENERATED_RUNTIME_ARTIFACT", message: "Release contains generated runtime artifacts." },
    generated_cache: { code: "RELEASE_GENERATED_CACHE", message: "Release contains generated cache content." },
    version_control_metadata: { code: "RELEASE_VERSION_CONTROL_METADATA", message: "Release contains version-control metadata." },
    undeclared_release_content: { code: "RELEASE_UNDECLARED_CONTENT", message: "Release contains content not declared by the package manifest." },
  };

  for (const file of files) {
    for (const finding of file.integrity_findings) {
      const definition = findingDefinitions[finding];
      if (definition) add("warning", definition.code, definition.message, file.path);
    }
    if (file.portability_class === "platform_bound") add("warning", "RELEASE_PLATFORM_BINARY", "Release contains a platform-specific binary or payload.", file.path);
    if (file.portability_class === "local_environment_bound") add("warning", "RELEASE_LOCAL_ENVIRONMENT_LINK", "Release contains a local-environment-bound symlink.", file.path);
    if (file.local_path_signal) add("warning", "RELEASE_LOCAL_MACHINE_PATH", "Release text content contains a local machine path.", file.path);
  }
}

function validateClaims(report: JsonMap | undefined, manifest: JsonMap, actualFiles: FileSnapshot[]): void {
  if (!report) return;
  const manifestPaths = new Set(actualFiles.map(entry => entry.path));
  const findingSet = new Set(actualFiles.flatMap(entry => entry.integrity_findings));
  const summary = isObject(report.validation_report?.summary) ? report.validation_report.summary : isObject(report.summary) ? report.summary : undefined;

  if (summary) {
    const booleanClaims: Array<[string, string, boolean]> = [
      ["node_modules_packaged", "bundled_node_modules", false],
      ["package_lock_packaged", "undeclared_package_lock", false],
      ["generated_runtime_artifacts_packaged", "generated_runtime_artifact", false],
    ];
    for (const [claim, finding, absentValue] of booleanClaims) {
      if (summary[claim] === absentValue && findingSet.has(finding)) {
        add("warning", "RELEASE_VALIDATION_CLAIM_MISMATCH", `Validation report claim ${claim} is not supported by the release manifest.`, undefined, { claim });
      }
    }
    if (Number.isInteger(summary.total_packaged_files) && summary.total_packaged_files !== actualFiles.length) {
      add("warning", "RELEASE_VALIDATION_CLAIM_MISMATCH", "Validation report total_packaged_files does not match the release manifest.", undefined, {
        claim: "total_packaged_files",
        expected: actualFiles.length,
        actual: summary.total_packaged_files,
      });
    }
  }

  function visit(node: unknown, key?: string): void {
    if (Array.isArray(node)) {
      if (["release_files", "packaged_files", "artifact_files"].includes(String(key)) && node.every(entry => typeof entry === "string")) {
        for (const claimedPath of node as string[]) {
          const normalized = normalizeRelPath(claimedPath);
          if (!manifestPaths.has(normalized)) {
            add("warning", "RELEASE_VALIDATION_CLAIM_MISMATCH", "Validation report claims a file not present in the release manifest.", normalized);
          }
        }
      }
      node.forEach(entry => visit(entry));
      return;
    }
    if (!isObject(node)) return;
    for (const [childKey, child] of Object.entries(node)) {
      if (["release_manifest_sha256", "validated_release_manifest_sha256"].includes(childKey) && child !== manifest.manifest_sha256) {
        add("warning", "RELEASE_VALIDATION_CLAIM_MISMATCH", "Validation report release manifest hash does not match the validated manifest.", undefined, {
          claim: childKey,
          expected: manifest.manifest_sha256,
          actual: child,
        });
      }
      visit(child, childKey);
    }
  }
  visit(report);
  if (localPathSignal(JSON.stringify(report))) add("warning", "RELEASE_VALIDATION_CLAIM_LOCAL_PATH", "Validation report contains a local machine path.");
}

function releaseIssue(entry: Issue): JsonMap {
  return {
    severity: entry.severity,
    code: entry.code,
    message: entry.message,
    ...(entry.file ? { path: entry.file } : {}),
    ...(entry.detail !== undefined ? { detail: entry.detail } : {}),
  };
}

function checkResult(checkId: string, prefixes: string[]): JsonMap {
  const findings = issues.filter(entry => prefixes.some(prefix => entry.code.startsWith(prefix)));
  const failed = findings.some(entry => entry.severity === "error" || entry.severity === "critical");
  const warned = findings.some(entry => entry.severity === "warning");
  return {
    check_id: checkId,
    status: failed ? "failed" : warned ? "warning" : "passed",
    finding_count: findings.length,
    evidence_refs: findings.map(entry => entry.file).filter((value): value is string => Boolean(value)),
  };
}

const enforcementLevel = getArg("enforcement-level") ?? getArg("enforcement_level") ?? "observe";
if (!["observe", "warn"].includes(enforcementLevel)) {
  add("error", "RELEASE_ENFORCEMENT_LEVEL_UNSUPPORTED", "Release artifact validation currently supports observe and warn rollout levels only.", undefined, {
    enforcement_level: enforcementLevel,
  });
}

const releaseRootArg = getArg("release-root") ?? getArg("release_artifact_root");
if (!releaseRootArg) add("error", "RELEASE_ROOT_MISSING", "Release artifact validation requires --release-root <directory>.");
const releaseRoot = releaseRootArg
  ? (path.isAbsolute(releaseRootArg) ? path.resolve(releaseRootArg) : path.resolve(root, releaseRootArg))
  : root;
let releaseRootIsDirectory = false;
if (releaseRootArg) {
  try {
    if (!fs.existsSync(releaseRoot)) add("error", "RELEASE_ROOT_NOT_FOUND", "Release artifact root does not exist.", releaseRootArg);
    else if (!fs.statSync(releaseRoot).isDirectory()) add("error", "RELEASE_ROOT_NOT_DIRECTORY", "Release artifact root must be a directory.", releaseRootArg);
    else releaseRootIsDirectory = true;
  } catch (error) {
    add("error", "RELEASE_ROOT_UNREADABLE", "Release artifact root could not be inspected.", releaseRootArg, { error: String(error) });
  }
}

const manifestArg = getArg("release-manifest") ?? getArg("release_manifest") ?? ".ai/release/release-manifest.yaml";
const manifestPath = path.isAbsolute(manifestArg) ? path.resolve(manifestArg) : path.resolve(root, manifestArg);
let manifest: JsonMap = {};
let manifestBytes = Buffer.alloc(0);
try {
  if (!fs.existsSync(manifestPath)) add("error", "RELEASE_MANIFEST_NOT_FOUND", "Release manifest does not exist.", manifestArg);
  else {
    manifestBytes = fs.readFileSync(manifestPath);
    manifest = readYamlFile(manifestPath);
    if (!isObject(manifest)) {
      add("error", "RELEASE_MANIFEST_SHAPE_INVALID", "Release manifest root must be an object.", manifestArg);
      manifest = {};
    }
  }
} catch (error) {
  add("error", "RELEASE_MANIFEST_UNREADABLE", "Release manifest could not be parsed.", manifestArg, { error: String(error) });
}

const packageManifestArg = getArg("package-manifest") ?? getArg("package_manifest") ?? "PACKAGE_MANIFEST.yaml";
const packageManifestPath = path.isAbsolute(packageManifestArg) ? path.resolve(packageManifestArg) : path.resolve(root, packageManifestArg);
let packageManifest: JsonMap = {};
let packageManifestBytes = Buffer.alloc(0);
try {
  if (!fs.existsSync(packageManifestPath)) add("error", "PACKAGE_MANIFEST_NOT_FOUND", "Package manifest does not exist.", packageManifestArg);
  else {
    packageManifestBytes = fs.readFileSync(packageManifestPath);
    packageManifest = readYamlFile(packageManifestPath);
    if (!isObject(packageManifest)) {
      add("error", "PACKAGE_MANIFEST_SHAPE_INVALID", "Package manifest root must be an object.", packageManifestArg);
      packageManifest = {};
    }
  }
} catch (error) {
  add("error", "PACKAGE_MANIFEST_UNREADABLE", "Package manifest could not be parsed.", packageManifestArg, { error: String(error) });
}

const declaredFiles = packageManifest?.package_manifest?.files;
if (!Array.isArray(declaredFiles) || declaredFiles.some(entry => typeof entry !== "string" || !entry.trim())) {
  add("error", "PACKAGE_MANIFEST_FILES_MISSING", "Package manifest must declare package_manifest.files as a list of non-empty relative paths.", packageManifestArg);
}
const declaredPaths = new Set(
  Array.isArray(declaredFiles)
    ? declaredFiles.filter((entry): entry is string => typeof entry === "string").map(normalizeRelPath)
    : [],
);

const manifestEntries = validateManifestShape(manifest);
validateManifestSummary(manifest, manifestEntries);
if (manifest.package_manifest_sha256 && packageManifestBytes.length && manifest.package_manifest_sha256 !== sha256(packageManifestBytes)) {
  add("warning", "RELEASE_PACKAGE_MANIFEST_HASH_MISMATCH", "Release manifest package hash does not match the supplied package manifest.", manifestArg);
}
if (isObject(manifest.subject) && localPathSignal(JSON.stringify(manifest.subject))) {
  add("warning", "RELEASE_MANIFEST_LOCAL_MACHINE_PATH", "Release manifest subject contains a local machine path.", manifestArg);
}

const actualFiles = releaseRootArg && releaseRootIsDirectory
  ? collectReleaseFiles(releaseRoot, declaredPaths)
  : [];
const actualByPath = new Map(actualFiles.map(entry => [entry.path, entry]));

for (const declaredPath of [...declaredPaths].sort(compareStrings)) {
  if (!actualByPath.has(declaredPath)) add("warning", "RELEASE_DECLARED_FILE_MISSING", "Package manifest declares a file missing from the release artifact.", declaredPath);
}
for (const [manifestFilePath, manifestEntry] of manifestEntries) {
  const actual = actualByPath.get(manifestFilePath);
  if (!actual) {
    add("warning", "RELEASE_MANIFEST_FILE_MISSING", "Release manifest references a file missing from the release artifact.", manifestFilePath);
    continue;
  }
  if (manifestEntry.file_type !== actual.file_type) add("warning", "RELEASE_MANIFEST_FILE_TYPE_MISMATCH", "Release file type does not match the manifest.", manifestFilePath);
  if (manifestEntry.size_bytes !== actual.size_bytes) add("warning", "RELEASE_MANIFEST_FILE_SIZE_MISMATCH", "Release file size does not match the manifest.", manifestFilePath);
  if (manifestEntry.sha256 !== actual.sha256) add("warning", "RELEASE_MANIFEST_FILE_HASH_MISMATCH", "Release file hash does not match the manifest.", manifestFilePath);
  if (manifestEntry.declared !== actual.declared) add("warning", "RELEASE_MANIFEST_DECLARATION_MISMATCH", "Release manifest declaration flag does not match package authority.", manifestFilePath);
  if (manifestEntry.portability_class !== actual.portability_class) add("warning", "RELEASE_MANIFEST_PORTABILITY_MISMATCH", "Release manifest portability classification does not match the artifact.", manifestFilePath);
  const manifestFindings = Array.isArray(manifestEntry.integrity_findings) ? [...manifestEntry.integrity_findings].sort(compareStrings) : [];
  if (canonicalHash(manifestFindings) !== canonicalHash(actual.integrity_findings)) {
    add("warning", "RELEASE_MANIFEST_INTEGRITY_FINDINGS_MISMATCH", "Release manifest integrity findings do not match the artifact.", manifestFilePath);
  }
}
for (const actual of actualFiles) {
  if (!manifestEntries.has(actual.path)) add("warning", "RELEASE_ARTIFACT_FILE_UNMANIFESTED", "Release artifact contains a file missing from the release manifest.", actual.path);
}
emitFindingWarnings(actualFiles);

const validationReportArg = getArg("validation-report") ?? getArg("validation_report");
let validationReport: JsonMap | undefined;
let validationReportBytes = Buffer.alloc(0);
if (validationReportArg) {
  const validationReportPath = path.isAbsolute(validationReportArg) ? path.resolve(validationReportArg) : path.resolve(root, validationReportArg);
  try {
    if (!fs.existsSync(validationReportPath)) add("error", "RELEASE_VALIDATION_REPORT_NOT_FOUND", "Supplied validation report does not exist.", validationReportArg);
    else {
      validationReportBytes = fs.readFileSync(validationReportPath);
      validationReport = readYamlFile(validationReportPath);
      if (!isObject(validationReport)) {
        add("error", "RELEASE_VALIDATION_REPORT_SHAPE_INVALID", "Supplied validation report root must be an object.", validationReportArg);
        validationReport = undefined;
      }
    }
  } catch (error) {
    add("error", "RELEASE_VALIDATION_REPORT_UNREADABLE", "Supplied validation report could not be parsed.", validationReportArg, { error: String(error) });
  }
}
validateClaims(validationReport, manifest, actualFiles);

const checks = [
  checkResult("RELEASE-MANIFEST-CONTRACT", ["RELEASE_MANIFEST_REQUIRED_", "RELEASE_MANIFEST_ARTIFACT_", "RELEASE_MANIFEST_SCHEMA_", "RELEASE_MANIFEST_PRODUCER_", "RELEASE_MANIFEST_SUBJECT_", "RELEASE_MANIFEST_SUMMARY_", "RELEASE_MANIFEST_HASH_", "RELEASE_MANIFEST_FILES_", "RELEASE_MANIFEST_FILE_PATH_", "RELEASE_MANIFEST_FILE_FIELD_", "RELEASE_MANIFEST_FILE_ENTRY_", "RELEASE_MANIFEST_PACKAGE_HASH_", "RELEASE_MANIFEST_INTEGRITY_FINDINGS_INVALID"]),
  checkResult("RELEASE-PACKAGE-INVENTORY", ["PACKAGE_MANIFEST_", "RELEASE_DECLARED_", "RELEASE_UNDECLARED_", "RELEASE_ARTIFACT_FILE_"]),
  checkResult("RELEASE-ARTIFACT-SNAPSHOT", ["RELEASE_ROOT_", "RELEASE_DIRECTORY_", "RELEASE_ENTRY_", "RELEASE_MANIFEST_FILE_MISSING", "RELEASE_MANIFEST_FILE_TYPE_MISMATCH", "RELEASE_MANIFEST_FILE_SIZE_MISMATCH", "RELEASE_MANIFEST_FILE_HASH_MISMATCH"]),
  checkResult("RELEASE-FORBIDDEN-CONTENT", ["RELEASE_BUNDLED_", "RELEASE_UNDECLARED_CLAUDE_", "RELEASE_UNDECLARED_PACKAGE_", "RELEASE_GENERATED_", "RELEASE_VERSION_CONTROL_"]),
  checkResult("RELEASE-PORTABILITY", ["RELEASE_PLATFORM_", "RELEASE_LOCAL_", "RELEASE_MANIFEST_LOCAL_", "RELEASE_MANIFEST_PORTABILITY_"]),
  checkResult("RELEASE-CLAIM-CONSISTENCY", ["RELEASE_PACKAGE_MANIFEST_HASH_", "RELEASE_VALIDATION_CLAIM_"]),
];
const hasError = issues.some(entry => entry.severity === "error" || entry.severity === "critical");
const hasWarning = issues.some(entry => entry.severity === "warning");
const severity: Issue["severity"] = issues.some(entry => entry.severity === "critical")
  ? "critical"
  : hasError
    ? "error"
    : hasWarning
      ? "warning"
      : "info";
const inputHash = canonicalHash({
  enforcement_level: enforcementLevel,
  release_root: releaseRootArg ? logicalPath(releaseRoot, root) : null,
  release_manifest_sha256: manifestBytes.length ? sha256(manifestBytes) : null,
  package_manifest_sha256: packageManifestBytes.length ? sha256(packageManifestBytes) : null,
  validation_report_sha256: validationReportBytes.length ? sha256(validationReportBytes) : null,
  files: actualFiles.map(({ local_path_signal: _localPathSignal, ...entry }) => entry),
});
const evidence: JsonMap[] = [
  { evidence_type: "release_manifest", path: logicalPath(manifestPath, root), hash: manifest.manifest_sha256 ?? null },
  { evidence_type: "package_manifest", path: logicalPath(packageManifestPath, root), hash: packageManifestBytes.length ? sha256(packageManifestBytes) : null },
  { evidence_type: "release_artifact_snapshot", path: releaseRootArg ? logicalPath(releaseRoot, root) : ".", hash: inputHash, file_count: actualFiles.length },
];
if (validationReportArg) evidence.push({ evidence_type: "validation_report", path: validationReportArg, hash: validationReportBytes.length ? sha256(validationReportBytes) : null });

const resultWithoutHash = {
  artifact: "release_validation_result",
  schema_version: "1.0",
  validation_id: `${SCRIPT_ID}:${String(manifest.manifest_sha256 ?? inputHash).slice(0, 16)}`,
  validator_route_id: ROUTE_ID,
  route_id: ROUTE_ID,
  generated_by: SCRIPT_ID,
  source_script_id: SCRIPT_ID,
  source_status: hasError ? "fail" : "pass",
  subject: isObject(manifest.subject)
    ? manifest.subject
    : { release_root: releaseRootArg ? logicalPath(releaseRoot, root) : ".", logical_name: path.basename(releaseRoot), source_type: "directory" },
  status: hasError ? "failed" : hasWarning ? "passed_with_warnings" : "passed",
  severity,
  blocking: hasError,
  enforcement_level: enforcementLevel,
  checks,
  issues: issues.map(releaseIssue),
  evidence,
  artifact_refs: [logicalPath(manifestPath, root), logicalPath(packageManifestPath, root), ...(validationReportArg ? [validationReportArg] : [])],
  manifest_ref: logicalPath(manifestPath, root),
  input_hash: inputHash,
};
const releaseValidationResult = {
  ...resultWithoutHash,
  output_hash: canonicalHash(resultWithoutHash),
};

writeYamlFile(path.join(root, outputPath), releaseValidationResult);
finish(SCRIPT_ID, issues, [outputPath, validationPath], {
  validation_result: releaseValidationResult,
  file_count: actualFiles.length,
  manifest_file_count: manifestEntries.size,
  declared_file_count: actualFiles.filter(entry => entry.declared).length,
  integrity_finding_count: issues.filter(entry => entry.severity === "warning").length,
  enforcement_level: enforcementLevel,
});
