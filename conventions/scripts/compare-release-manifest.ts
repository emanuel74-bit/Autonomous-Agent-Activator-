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

const SCRIPT_ID = "compare-release-manifest";
const ROUTE_ID = "compare_release_manifest";
const root = resolveConventionsRoot();
const issues: Issue[] = [];
const outputPath = ".ai/release/release-manifest-comparison.yaml";
const validationPath = ".ai/validation/compare-release-manifest.result.yaml";
const sha256Pattern = /^[a-f0-9]{64}$/;

interface LoadedManifest {
  label: "current" | "prior";
  argument: string;
  path: string;
  bytes: Buffer;
  document: JsonMap;
  files: Map<string, JsonMap>;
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

function logicalPath(candidate: string): string {
  const relative = path.relative(root, candidate);
  if (!relative.startsWith("..") && !path.isAbsolute(relative)) return normalizeRelPath(relative) || ".";
  return path.basename(candidate);
}

function readManifest(label: LoadedManifest["label"], argument: string | undefined): LoadedManifest {
  const codePrefix = label === "current" ? "CURRENT_RELEASE_MANIFEST" : "PRIOR_RELEASE_MANIFEST";
  const fallback = label === "current" ? ".ai/release/release-manifest.yaml" : "";
  const manifestArg = argument ?? fallback;
  if (!manifestArg) {
    add("error", `${codePrefix}_MISSING`, `Release manifest comparison requires --${label}-manifest <file>.`);
    return { label, argument: "", path: root, bytes: Buffer.alloc(0), document: {}, files: new Map() };
  }

  const manifestPath = path.isAbsolute(manifestArg) ? path.resolve(manifestArg) : path.resolve(root, manifestArg);
  if (!fs.existsSync(manifestPath)) {
    add("error", `${codePrefix}_NOT_FOUND`, `${label} release manifest does not exist.`, manifestArg);
    return { label, argument: manifestArg, path: manifestPath, bytes: Buffer.alloc(0), document: {}, files: new Map() };
  }

  try {
    const bytes = fs.readFileSync(manifestPath);
    const document = readYamlFile(manifestPath);
    if (!isObject(document)) {
      add("error", `${codePrefix}_SHAPE_INVALID`, `${label} release manifest root must be an object.`, manifestArg);
      return { label, argument: manifestArg, path: manifestPath, bytes, document: {}, files: new Map() };
    }
    return { label, argument: manifestArg, path: manifestPath, bytes, document, files: new Map() };
  } catch (error) {
    add("error", `${codePrefix}_UNREADABLE`, `${label} release manifest could not be parsed.`, manifestArg, { error: String(error) });
    return { label, argument: manifestArg, path: manifestPath, bytes: Buffer.alloc(0), document: {}, files: new Map() };
  }
}

function validateManifest(manifest: LoadedManifest): void {
  const codePrefix = manifest.label === "current" ? "CURRENT_RELEASE_MANIFEST" : "PRIOR_RELEASE_MANIFEST";
  const document = manifest.document;
  const requiredFields = [
    "artifact", "schema_version", "generated_by", "producer_route_id", "subject",
    "package_manifest_path", "package_manifest_sha256", "files", "summary", "manifest_sha256",
  ];

  for (const field of requiredFields) {
    if (!(field in document)) {
      add("error", `${codePrefix}_REQUIRED_FIELD_MISSING`, `${manifest.label} release manifest is missing required field ${field}.`, manifest.argument, { field });
    }
  }
  if (document.artifact !== "release_manifest") add("error", `${codePrefix}_ARTIFACT_INVALID`, `${manifest.label} manifest artifact must be release_manifest.`, manifest.argument);
  if (document.schema_version !== "1.0") add("error", `${codePrefix}_SCHEMA_VERSION_INVALID`, `${manifest.label} manifest schema_version must be 1.0.`, manifest.argument);
  if (document.generated_by !== "generate-release-manifest" || document.producer_route_id !== "generate_release_manifest") {
    add("error", `${codePrefix}_PRODUCER_INVALID`, `${manifest.label} manifest must be generated by generate_release_manifest.`, manifest.argument);
  }
  if (!isObject(document.subject)) add("error", `${codePrefix}_SUBJECT_INVALID`, `${manifest.label} manifest subject must be an object.`, manifest.argument);
  if (!isObject(document.summary)) add("error", `${codePrefix}_SUMMARY_INVALID`, `${manifest.label} manifest summary must be an object.`, manifest.argument);
  if (!sha256Pattern.test(String(document.package_manifest_sha256 ?? ""))) {
    add("error", `${codePrefix}_PACKAGE_HASH_INVALID`, `${manifest.label} manifest package hash must be lowercase SHA-256.`, manifest.argument);
  }
  if (!sha256Pattern.test(String(document.manifest_sha256 ?? ""))) {
    add("error", `${codePrefix}_HASH_INVALID`, `${manifest.label} manifest hash must be lowercase SHA-256.`, manifest.argument);
  } else {
    const { manifest_sha256: _manifestHash, ...withoutHash } = document;
    const expectedHash = canonicalHash(withoutHash);
    if (document.manifest_sha256 !== expectedHash) {
      add("error", `${codePrefix}_HASH_MISMATCH`, `${manifest.label} manifest hash does not match its canonical content.`, manifest.argument, {
        expected: expectedHash,
        actual: document.manifest_sha256,
      });
    }
  }

  if (!Array.isArray(document.files)) {
    add("error", `${codePrefix}_FILES_INVALID`, `${manifest.label} manifest files must be an array.`, manifest.argument);
    return;
  }

  const orderedPaths: string[] = [];
  document.files.forEach((entry: unknown, index: number) => {
    if (!isObject(entry)) {
      add("error", `${codePrefix}_FILE_ENTRY_INVALID`, `${manifest.label} manifest file entry must be an object.`, manifest.argument, { index });
      return;
    }
    const requiredEntryFields = ["path", "file_type", "size_bytes", "sha256", "declared", "portability_class"];
    for (const field of requiredEntryFields) {
      if (!(field in entry)) {
        add("error", `${codePrefix}_FILE_FIELD_MISSING`, `${manifest.label} manifest file entry is missing ${field}.`, manifest.argument, { index, field });
      }
    }

    const entryPath = typeof entry.path === "string" ? normalizeRelPath(entry.path) : "";
    if (!entryPath || entryPath !== entry.path || path.isAbsolute(entryPath) || entryPath === ".." || entryPath.startsWith("../")) {
      add("error", `${codePrefix}_FILE_PATH_INVALID`, `${manifest.label} manifest file path must be normalized and relative.`, manifest.argument, { index, path: entry.path });
      return;
    }
    if (manifest.files.has(entryPath)) {
      add("error", `${codePrefix}_FILE_PATH_DUPLICATE`, `${manifest.label} manifest contains a duplicate file path.`, entryPath);
      return;
    }
    if (!sha256Pattern.test(String(entry.sha256 ?? ""))) {
      add("error", `${codePrefix}_FILE_HASH_INVALID`, `${manifest.label} manifest file hash must be lowercase SHA-256.`, entryPath);
    }
    manifest.files.set(entryPath, entry);
    orderedPaths.push(entryPath);
  });

  const sortedPaths = [...orderedPaths].sort(compareStrings);
  if (orderedPaths.some((entryPath, index) => entryPath !== sortedPaths[index])) {
    add("error", `${codePrefix}_FILES_NOT_SORTED`, `${manifest.label} manifest file entries must be sorted by path.`, manifest.argument);
  }
}

function changedFields(current: JsonMap, prior: JsonMap): string[] {
  return ["file_type", "size_bytes", "declared", "portability_class", "integrity_findings"]
    .filter(field => canonicalHash(current[field]) !== canonicalHash(prior[field]));
}

function comparisonIssue(code: string, message: string, paths: string[]): void {
  if (paths.length === 0) return;
  add("warning", code, message, undefined, { count: paths.length, paths });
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

function checkResult(checkId: string, matchingCodes: string[]): JsonMap {
  const findings = issues.filter(entry => matchingCodes.some(code => entry.code === code || entry.code.startsWith(code)));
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
  add("error", "RELEASE_COMPARISON_ENFORCEMENT_LEVEL_UNSUPPORTED", "Release manifest comparison currently supports observe and warn rollout levels only.", undefined, {
    enforcement_level: enforcementLevel,
  });
}

const current = readManifest("current", getArg("current-manifest") ?? getArg("current_manifest"));
const prior = readManifest("prior", getArg("prior-manifest") ?? getArg("prior_manifest"));
validateManifest(current);
validateManifest(prior);

const currentPaths = [...current.files.keys()].sort(compareStrings);
const priorPaths = [...prior.files.keys()].sort(compareStrings);
const added = currentPaths.filter(file => !prior.files.has(file));
const removed = priorPaths.filter(file => !current.files.has(file));
const common = currentPaths.filter(file => prior.files.has(file));
const contentChanged = common.filter(file => current.files.get(file)?.sha256 !== prior.files.get(file)?.sha256);
const metadataChanged = common
  .map(file => ({ path: file, changed_fields: changedFields(current.files.get(file)!, prior.files.get(file)!) }))
  .filter(entry => entry.changed_fields.length > 0);
const packageAuthorityChanged = current.document.package_manifest_sha256 !== prior.document.package_manifest_sha256;
const subjectChanged = canonicalHash(current.document.subject) !== canonicalHash(prior.document.subject);
const summaryChanged = canonicalHash(current.document.summary) !== canonicalHash(prior.document.summary);

comparisonIssue("RELEASE_MANIFEST_FILES_ADDED", "Current release manifest contains files absent from the prior manifest.", added);
comparisonIssue("RELEASE_MANIFEST_FILES_REMOVED", "Prior release manifest contains files absent from the current manifest.", removed);
comparisonIssue("RELEASE_MANIFEST_CONTENT_CHANGED", "Release file content hashes changed between manifests.", contentChanged);
if (metadataChanged.length > 0) {
  add("warning", "RELEASE_MANIFEST_METADATA_CHANGED", "Release file metadata changed between manifests.", undefined, {
    count: metadataChanged.length,
    files: metadataChanged,
  });
}
if (packageAuthorityChanged) {
  add("warning", "RELEASE_MANIFEST_PACKAGE_AUTHORITY_CHANGED", "Package manifest authority hash changed between release manifests.");
}
if (subjectChanged) add("warning", "RELEASE_MANIFEST_SUBJECT_CHANGED", "Release manifest subject metadata changed.");
if (summaryChanged) add("warning", "RELEASE_MANIFEST_SUMMARY_CHANGED", "Release manifest summary changed.");

const comparison = {
  identical: added.length === 0
    && removed.length === 0
    && contentChanged.length === 0
    && metadataChanged.length === 0
    && !packageAuthorityChanged
    && !subjectChanged
    && !summaryChanged,
  current_manifest_sha256: current.document.manifest_sha256 ?? null,
  prior_manifest_sha256: prior.document.manifest_sha256 ?? null,
  package_authority_changed: packageAuthorityChanged,
  subject_changed: subjectChanged,
  summary_changed: summaryChanged,
  added_files: added,
  removed_files: removed,
  content_changed_files: contentChanged,
  metadata_changed_files: metadataChanged,
  counts: {
    current_file_count: current.files.size,
    prior_file_count: prior.files.size,
    added_file_count: added.length,
    removed_file_count: removed.length,
    content_changed_file_count: contentChanged.length,
    metadata_changed_file_count: metadataChanged.length,
  },
};

const checks = [
  checkResult("RELEASE-COMPARISON-MANIFEST-CONTRACT", ["CURRENT_RELEASE_MANIFEST_", "PRIOR_RELEASE_MANIFEST_"]),
  checkResult("RELEASE-COMPARISON-FILE-SET", ["RELEASE_MANIFEST_FILES_ADDED", "RELEASE_MANIFEST_FILES_REMOVED"]),
  checkResult("RELEASE-COMPARISON-CONTENT", ["RELEASE_MANIFEST_CONTENT_CHANGED"]),
  checkResult("RELEASE-COMPARISON-METADATA", ["RELEASE_MANIFEST_METADATA_CHANGED", "RELEASE_MANIFEST_SUBJECT_CHANGED", "RELEASE_MANIFEST_SUMMARY_CHANGED"]),
  checkResult("RELEASE-COMPARISON-PACKAGE-AUTHORITY", ["RELEASE_MANIFEST_PACKAGE_AUTHORITY_CHANGED"]),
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
  current_manifest_file_sha256: current.bytes.length ? sha256(current.bytes) : null,
  prior_manifest_file_sha256: prior.bytes.length ? sha256(prior.bytes) : null,
});
const resultWithoutHash = {
  artifact: "release_validation_result",
  schema_version: "1.0",
  validation_id: `${SCRIPT_ID}:${inputHash.slice(0, 16)}`,
  validator_route_id: ROUTE_ID,
  route_id: ROUTE_ID,
  generated_by: SCRIPT_ID,
  source_script_id: SCRIPT_ID,
  source_status: hasError ? "fail" : "pass",
  subject: {
    logical_name: isObject(current.document.subject) ? current.document.subject.logical_name ?? "release-manifest-comparison" : "release-manifest-comparison",
    source_type: "release_manifest_comparison",
    current_manifest: current.argument,
    prior_manifest: prior.argument,
  },
  status: hasError ? "failed" : hasWarning ? "passed_with_warnings" : "passed",
  severity,
  blocking: hasError,
  enforcement_level: enforcementLevel,
  checks,
  issues: issues.map(releaseIssue),
  evidence: [
    { evidence_type: "current_release_manifest", path: current.argument || "unavailable", hash: current.document.manifest_sha256 ?? null },
    { evidence_type: "prior_release_manifest", path: prior.argument || "unavailable", hash: prior.document.manifest_sha256 ?? null },
  ],
  artifact_refs: [current.argument, prior.argument].filter(Boolean),
  manifest_ref: current.argument || null,
  comparison_manifest_ref: prior.argument || null,
  input_hash: inputHash,
  comparison,
};
const comparisonResult = {
  ...resultWithoutHash,
  output_hash: canonicalHash(resultWithoutHash),
};

writeYamlFile(path.join(root, outputPath), comparisonResult);
finish(SCRIPT_ID, issues, [outputPath, validationPath], {
  validation_result: comparisonResult,
  identical: comparison.identical,
  ...comparison.counts,
  enforcement_level: enforcementLevel,
});
