import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  buildUniversalValidationResult,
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

const SCRIPT_ID = "generate-release-manifest";
const ROUTE_ID = "generate_release_manifest";
const root = resolveConventionsRoot();
const issues: Issue[] = [];
const outputPath = ".ai/release/release-manifest.yaml";
const validationPath = ".ai/validation/generate-release-manifest.result.yaml";

type PortabilityClass = "portable" | "platform_bound" | "local_environment_bound" | "unknown";

interface ReleaseFileEntry {
  path: string;
  file_type: "file" | "symlink" | "other";
  size_bytes: number;
  sha256: string;
  declared: boolean;
  portability_class: PortabilityClass;
  integrity_findings?: string[];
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
  return sha256(JSON.stringify(canonicalize(value)));
}

function logicalPath(candidate: string, base: string): string {
  const relative = path.relative(base, candidate);
  if (!relative.startsWith("..") && !path.isAbsolute(relative)) return normalizeRelPath(relative) || ".";
  return path.basename(candidate);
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
  return [...findings].sort();
}

function portabilityClass(relativePath: string, fileType: ReleaseFileEntry["file_type"], symlinkTarget?: string): PortabilityClass {
  const normalized = normalizeRelPath(relativePath).toLowerCase();
  const extension = path.extname(normalized);
  const platformExtensions = new Set([".node", ".exe", ".dll", ".so", ".dylib"]);
  const platformSegments = ["/@esbuild/win32-", "/@esbuild/linux-", "/@esbuild/darwin-"];

  if (fileType === "symlink" && symlinkTarget && path.isAbsolute(symlinkTarget)) return "local_environment_bound";
  if (platformExtensions.has(extension) || platformSegments.some(segment => `/${normalized}`.includes(segment))) return "platform_bound";
  if (fileType === "other") return "unknown";
  return "portable";
}

function collectReleaseFiles(releaseRoot: string, declaredPaths: Set<string>): ReleaseFileEntry[] {
  const entries: ReleaseFileEntry[] = [];

  function walk(directory: string): void {
    let children: fs.Dirent[];
    try {
      children = fs.readdirSync(directory, { withFileTypes: true }).sort((left, right) => compareStrings(left.name, right.name));
    } catch (error) {
      issues.push(issue("error", "RELEASE_DIRECTORY_UNREADABLE", "Release directory could not be read.", logicalPath(directory, releaseRoot), String(error)));
      return;
    }

    for (const child of children) {
      const absolutePath = path.join(directory, child.name);
      const relativePath = normalizeRelPath(path.relative(releaseRoot, absolutePath));
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(absolutePath);
      } catch (error) {
        issues.push(issue("error", "RELEASE_ENTRY_UNREADABLE", "Release entry metadata could not be read.", relativePath, String(error)));
        continue;
      }

      if (stat.isDirectory()) {
        walk(absolutePath);
        continue;
      }

      const declared = declaredPaths.has(relativePath);
      const fileType: ReleaseFileEntry["file_type"] = stat.isFile() ? "file" : stat.isSymbolicLink() ? "symlink" : "other";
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
        issues.push(issue("error", "RELEASE_ENTRY_CONTENT_UNREADABLE", "Release entry content could not be read.", relativePath, String(error)));
        continue;
      }

      const findings = integrityFindings(relativePath, declared);
      entries.push({
        path: relativePath,
        file_type: fileType,
        size_bytes: content.byteLength,
        sha256: sha256(content),
        declared,
        portability_class: portabilityClass(relativePath, fileType, symlinkTarget),
        ...(findings.length ? { integrity_findings: findings } : {}),
      });
    }
  }

  walk(releaseRoot);
  return entries.sort((left, right) => compareStrings(left.path, right.path));
}

const releaseRootArg = getArg("release-root") ?? getArg("release_artifact_root");
if (!releaseRootArg) {
  issues.push(issue("error", "RELEASE_ROOT_MISSING", "Release manifest generation requires --release-root <directory>."));
  finish(SCRIPT_ID, issues, [validationPath], {
    generated: false,
    validation_result: buildUniversalValidationResult(SCRIPT_ID, issues, {
      route_id: ROUTE_ID,
      evidence: [],
    }),
  });
}

const releaseRoot = path.isAbsolute(releaseRootArg) ? path.resolve(releaseRootArg) : path.resolve(root, releaseRootArg);
if (!fs.existsSync(releaseRoot)) {
  issues.push(issue("error", "RELEASE_ROOT_NOT_FOUND", "Release artifact root does not exist.", releaseRootArg));
} else if (!fs.statSync(releaseRoot).isDirectory()) {
  issues.push(issue("error", "RELEASE_ROOT_NOT_DIRECTORY", "Release artifact root must be a directory.", releaseRootArg));
}

const packageManifestArg = getArg("package-manifest") ?? getArg("package_manifest") ?? "PACKAGE_MANIFEST.yaml";
const packageManifestPath = path.isAbsolute(packageManifestArg) ? path.resolve(packageManifestArg) : path.resolve(root, packageManifestArg);
if (!fs.existsSync(packageManifestPath)) {
  issues.push(issue("error", "PACKAGE_MANIFEST_NOT_FOUND", "Package manifest does not exist.", packageManifestArg));
}

let packageManifest: JsonMap = {};
let packageManifestBytes = Buffer.alloc(0);
if (issues.length === 0) {
  try {
    packageManifestBytes = fs.readFileSync(packageManifestPath);
    packageManifest = readYamlFile(packageManifestPath);
  } catch (error) {
    issues.push(issue("error", "PACKAGE_MANIFEST_UNREADABLE", "Package manifest could not be parsed.", packageManifestArg, String(error)));
  }
}

const declaredFiles = packageManifest?.package_manifest?.files;
if (issues.length === 0 && (!Array.isArray(declaredFiles) || declaredFiles.some(entry => typeof entry !== "string" || !entry.trim()))) {
  issues.push(issue("error", "PACKAGE_MANIFEST_FILES_MISSING", "Package manifest must declare package_manifest.files as a list of non-empty relative paths.", packageManifestArg));
}

if (issues.some(entry => entry.severity === "error" || entry.severity === "critical")) {
  finish(SCRIPT_ID, issues, [validationPath], {
    generated: false,
    validation_result: buildUniversalValidationResult(SCRIPT_ID, issues, {
      route_id: ROUTE_ID,
      evidence: [],
    }),
  });
}

const declaredPaths = new Set((declaredFiles as string[]).map(normalizeRelPath));
const files = collectReleaseFiles(releaseRoot, declaredPaths);
const countsByFileType = files.reduce<Record<string, number>>((counts, entry) => {
  counts[entry.file_type] = (counts[entry.file_type] ?? 0) + 1;
  return counts;
}, {});
const forbiddenContentCount = files.filter(entry => (entry.integrity_findings ?? []).some(finding => finding !== "undeclared_release_content")).length;
const portabilityFindingCount = files.filter(entry => entry.portability_class !== "portable").length;
const undeclaredFileCount = files.filter(entry => !entry.declared).length;

if (undeclaredFileCount > 0) {
  issues.push(issue("warning", "RELEASE_MANIFEST_UNDECLARED_CONTENT", "Release manifest contains files not declared by the package manifest.", undefined, { count: undeclaredFileCount }));
}
if (forbiddenContentCount > 0) {
  issues.push(issue("warning", "RELEASE_MANIFEST_FORBIDDEN_CONTENT_OBSERVED", "Release manifest contains content classified by package integrity rules.", undefined, { count: forbiddenContentCount }));
}
if (portabilityFindingCount > 0) {
  issues.push(issue("warning", "RELEASE_MANIFEST_PORTABILITY_FINDINGS", "Release manifest contains platform-bound or local-environment-bound entries.", undefined, { count: portabilityFindingCount }));
}

const manifestWithoutHash = {
  artifact: "release_manifest",
  schema_version: "1.0",
  generated_by: SCRIPT_ID,
  producer_route_id: ROUTE_ID,
  subject: {
    release_root: logicalPath(releaseRoot, root),
    logical_name: getArg("logical-name") ?? path.basename(releaseRoot),
    source_type: "directory",
  },
  package_manifest_path: logicalPath(packageManifestPath, root),
  package_manifest_sha256: sha256(packageManifestBytes),
  files,
  summary: {
    file_count: files.length,
    total_bytes: files.reduce((total, entry) => total + entry.size_bytes, 0),
    declared_file_count: files.length - undeclaredFileCount,
    undeclared_file_count: undeclaredFileCount,
    forbidden_content_count: forbiddenContentCount,
    portability_finding_count: portabilityFindingCount,
    counts_by_file_type: countsByFileType,
  },
};
const manifest = {
  ...manifestWithoutHash,
  manifest_sha256: canonicalHash(manifestWithoutHash),
};

writeYamlFile(path.join(root, outputPath), manifest);
finish(SCRIPT_ID, issues, [outputPath, validationPath], {
  manifest_sha256: manifest.manifest_sha256,
  file_count: files.length,
  declared_file_count: manifest.summary.declared_file_count,
  undeclared_file_count: undeclaredFileCount,
  forbidden_content_count: forbiddenContentCount,
  portability_finding_count: portabilityFindingCount,
  validation_result: buildUniversalValidationResult(SCRIPT_ID, issues, {
    route_id: ROUTE_ID,
    evidence: [
      { evidence_type: "release_manifest", path: outputPath, producer_route: ROUTE_ID, hash: manifest.manifest_sha256 },
      { evidence_type: "package_manifest", path: manifest.package_manifest_path, producer_route: ROUTE_ID, hash: manifest.package_manifest_sha256 },
    ],
    summary: {
      manifest_sha256: manifest.manifest_sha256,
      file_count: files.length,
      undeclared_file_count: undeclaredFileCount,
      forbidden_content_count: forbiddenContentCount,
      portability_finding_count: portabilityFindingCount,
    },
  }),
});
