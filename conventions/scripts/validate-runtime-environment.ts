import childProcess from "node:child_process";
import fs from "node:fs";
import path from "node:path";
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

const SCRIPT_ID = "validate-runtime-environment";
const ROUTE_ID = "validate_runtime_environment";
const root = resolveConventionsRoot();
const issues: Issue[] = [];
const outputPath = ".ai/runtime/runtime-environment-validation.yaml";
const validationPath = ".ai/validation/validate-runtime-environment.result.yaml";

function add(severity: Issue["severity"], code: string, message: string, file?: string, detail?: JsonMap): void {
  issues.push(issue(severity, code, message, file, detail));
}

function isObject(value: unknown): value is JsonMap {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseVersion(value: string): { major: number; minor: number; patch: number } | undefined {
  const match = value.trim().match(/^v?(\d+)\.(\d+)\.(\d+)/);
  if (!match) return undefined;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

function readJson(filePath: string, code: string): JsonMap | undefined {
  if (!fs.existsSync(filePath)) {
    add("error", `${code}_MISSING`, "Required runtime package metadata is missing.", rel(root, filePath));
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!isObject(parsed)) {
      add("error", `${code}_INVALID`, "Runtime package metadata must contain a JSON object.", rel(root, filePath));
      return undefined;
    }
    return parsed;
  } catch (error) {
    add("error", `${code}_UNREADABLE`, "Runtime package metadata could not be parsed.", rel(root, filePath), { error: String(error) });
    return undefined;
  }
}

function pathWithin(candidate: string, parent: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function majorSatisfiesRange(major: number, range: string): boolean {
  const minimum = range.match(/>=\s*(\d+)/);
  const maximum = range.match(/<\s*(\d+)/);
  return (!minimum || major >= Number(minimum[1])) && (!maximum || major < Number(maximum[1]));
}

let policy: JsonMap = {};
const policyPath = path.join(root, "runtime", "conventions.runtime-environment.yaml");
try {
  policy = readYamlFile(policyPath);
} catch (error) {
  add("error", "RUNTIME_ENVIRONMENT_POLICY_UNREADABLE", "Runtime environment policy could not be parsed.", rel(root, policyPath), { error: String(error) });
}

const packageRootArg = getArg("package-root") ?? "scripts";
const packageRoot = path.isAbsolute(packageRootArg) ? path.resolve(packageRootArg) : path.resolve(root, packageRootArg);
if (!pathWithin(packageRoot, root)) {
  add("error", "RUNTIME_PACKAGE_ROOT_OUTSIDE_RUNTIME", "Runtime package root must remain inside the conventions runtime.", packageRootArg);
}

const packageJsonPath = path.join(packageRoot, "package.json");
const lockPath = path.join(packageRoot, "package-lock.json");
const packageJson = readJson(packageJsonPath, "RUNTIME_PACKAGE_JSON");
const lock = readJson(lockPath, "RUNTIME_PACKAGE_LOCK");

const nodeVersionText = getArg("node-version") ?? process.versions.node;
let npmVersionText = getArg("npm-version");
if (!npmVersionText) {
  const npmCommand = process.platform === "win32" ? "npm.cmd" : "npm";
  const detected = childProcess.spawnSync(npmCommand, ["--version"], {
    cwd: packageRoot,
    encoding: "utf8",
    timeout: 10000,
  });
  if (detected.status === 0) npmVersionText = String(detected.stdout).trim();
  else add("error", "NPM_RUNTIME_UNAVAILABLE", "npm version could not be detected.", rel(root, packageRoot), { stderr: detected.stderr, error: detected.error ? String(detected.error) : undefined });
}
const platform = getArg("platform") ?? process.platform;
const architecture = getArg("architecture") ?? process.arch;

const nodeVersion = parseVersion(nodeVersionText);
const npmVersion = npmVersionText ? parseVersion(npmVersionText) : undefined;
const nodePolicy = policy?.sections?.node_runtime ?? {};
const npmPolicy = policy?.sections?.npm_runtime ?? {};
const platformPolicy = policy?.sections?.platform_matrix ?? {};
const platformBinaryPolicy = policy?.sections?.platform_binary ?? {};
const supportedNodeMajors = new Set(
  Array.isArray(nodePolicy.supported_major_versions)
    ? nodePolicy.supported_major_versions.filter((value: unknown) => Number.isInteger(value)).map(Number)
    : [],
);
const supportedPlatforms = new Set(Array.isArray(platformPolicy.operating_systems) ? platformPolicy.operating_systems.map(String) : []);
const supportedArchitectures = new Set(Array.isArray(platformPolicy.architectures) ? platformPolicy.architectures.map(String) : []);
const platformPackages = isObject(platformBinaryPolicy.required_resolution) ? platformBinaryPolicy.required_resolution : {};

if (!nodeVersion) {
  add("error", "NODE_VERSION_INVALID", "Node.js version must use semantic version syntax.", undefined, { version: nodeVersionText });
} else {
  if (!supportedNodeMajors.has(nodeVersion.major)) {
    add("error", "NODE_VERSION_UNSUPPORTED", "Node.js major version is not supported by the runtime policy.", undefined, {
      version: nodeVersionText,
      supported_major_versions: [...supportedNodeMajors],
    });
  }
  const nodeEngine = packageJson?.engines?.node;
  if (typeof nodeEngine !== "string" || !majorSatisfiesRange(nodeVersion.major, nodeEngine)) {
    add("error", "NODE_ENGINE_INCOMPATIBLE", "Node.js version does not satisfy package.json engines.node.", rel(root, packageJsonPath), {
      version: nodeVersionText,
      engine: nodeEngine ?? null,
    });
  }
}

if (!npmVersion) {
  if (npmVersionText) add("error", "NPM_VERSION_INVALID", "npm version must use semantic version syntax.", undefined, { version: npmVersionText });
} else {
  const minimumNpmMajor = Number(npmPolicy.minimum_major_version ?? 0);
  if (npmVersion.major < minimumNpmMajor) {
    add("error", "NPM_VERSION_UNSUPPORTED", "npm major version is below the runtime minimum.", undefined, {
      version: npmVersionText,
      minimum_major_version: minimumNpmMajor,
    });
  }
  const npmEngine = packageJson?.engines?.npm;
  if (typeof npmEngine !== "string" || !majorSatisfiesRange(npmVersion.major, npmEngine)) {
    add("error", "NPM_ENGINE_INCOMPATIBLE", "npm version does not satisfy package.json engines.npm.", rel(root, packageJsonPath), {
      version: npmVersionText,
      engine: npmEngine ?? null,
    });
  }
}

if (!supportedPlatforms.has(platform)) {
  add("error", "RUNTIME_PLATFORM_UNSUPPORTED", "Operating system is not supported by the runtime policy.", undefined, { platform });
}
if (!supportedArchitectures.has(architecture)) {
  add("error", "RUNTIME_ARCHITECTURE_UNSUPPORTED", "Architecture is not supported by the runtime policy.", undefined, { architecture });
}

const platformKey = `${platform}-${architecture}`;
const requiredPlatformPackage = typeof platformPackages[platformKey] === "string" ? platformPackages[platformKey] : undefined;
if (!requiredPlatformPackage) {
  add("error", "RUNTIME_PLATFORM_PAIR_UNSUPPORTED", "Operating-system and architecture pair has no declared esbuild package.", undefined, {
    platform,
    architecture,
  });
}

const lockPackages = isObject(lock?.packages) ? lock.packages : {};
const tsxMetadata = isObject(lockPackages["node_modules/tsx"]) ? lockPackages["node_modules/tsx"] : undefined;
const esbuildMetadata = isObject(lockPackages["node_modules/esbuild"]) ? lockPackages["node_modules/esbuild"] : undefined;
const platformPackagePath = requiredPlatformPackage ? `node_modules/${requiredPlatformPackage}` : undefined;
const platformMetadata = platformPackagePath && isObject(lockPackages[platformPackagePath]) ? lockPackages[platformPackagePath] : undefined;

if (!tsxMetadata || typeof tsxMetadata.version !== "string") {
  add("error", "TSX_LOCK_RESOLUTION_MISSING", "package-lock.json does not resolve tsx.", rel(root, lockPath));
}
if (!esbuildMetadata || typeof esbuildMetadata.version !== "string") {
  add("error", "ESBUILD_LOCK_RESOLUTION_MISSING", "package-lock.json does not resolve esbuild.", rel(root, lockPath));
}
if (requiredPlatformPackage && (!platformMetadata || typeof platformMetadata.version !== "string")) {
  add("error", "ESBUILD_PLATFORM_PACKAGE_MISSING", "package-lock.json does not resolve the required esbuild platform package.", rel(root, lockPath), {
    platform_package: requiredPlatformPackage,
  });
}
if (esbuildMetadata?.version && platformMetadata?.version && esbuildMetadata.version !== platformMetadata.version) {
  add("error", "ESBUILD_PLATFORM_VERSION_MISMATCH", "esbuild and its platform package versions do not match.", rel(root, lockPath), {
    esbuild_version: esbuildMetadata.version,
    platform_package_version: platformMetadata.version,
  });
}

const installedChecks: Array<[string, string, string | undefined]> = [
  ["tsx", path.join(packageRoot, "node_modules", "tsx", "package.json"), tsxMetadata?.version],
  ["esbuild", path.join(packageRoot, "node_modules", "esbuild", "package.json"), esbuildMetadata?.version],
  ...(requiredPlatformPackage
    ? [[requiredPlatformPackage, path.join(packageRoot, "node_modules", ...requiredPlatformPackage.split("/"), "package.json"), platformMetadata?.version] as [string, string, string | undefined]]
    : []),
];
for (const [packageName, installedPath, lockedVersion] of installedChecks) {
  if (!fs.existsSync(installedPath)) continue;
  const installed = readJson(installedPath, "INSTALLED_RUNTIME_PACKAGE");
  if (installed?.version !== lockedVersion) {
    add("warning", "INSTALLED_RUNTIME_PACKAGE_VERSION_MISMATCH", "Installed runtime package version does not match package-lock.json; clean bootstrap will replace local dependency state.", rel(root, installedPath), {
      package: packageName,
      installed_version: installed?.version ?? null,
      locked_version: lockedVersion ?? null,
    });
  }
}

const validationResult = buildUniversalValidationResult(SCRIPT_ID, issues, {
  route_id: ROUTE_ID,
  evidence: [
    { evidence_type: "runtime_environment_policy", path: rel(root, policyPath) },
    { evidence_type: "package_manifest", path: rel(root, packageJsonPath) },
    { evidence_type: "package_lock", path: rel(root, lockPath) },
  ],
  summary: {
    rollout_mode: "observe",
    node_version: nodeVersionText,
    npm_version: npmVersionText ?? null,
    platform,
    architecture,
    platform_package: requiredPlatformPackage ?? null,
  },
});

const report = {
  artifact: "runtime_environment_validation",
  schema_version: "1.0",
  generated_by: SCRIPT_ID,
  route_id: ROUTE_ID,
  status: validationResult.status,
  rollout_mode: "observe",
  blocking: validationResult.blocking,
  runtime: {
    node_version: nodeVersionText,
    npm_version: npmVersionText ?? null,
    platform,
    architecture,
  },
  package_resolution: {
    tsx_version: tsxMetadata?.version ?? null,
    esbuild_version: esbuildMetadata?.version ?? null,
    platform_package: requiredPlatformPackage ?? null,
    platform_package_version: platformMetadata?.version ?? null,
  },
  validation_result: validationResult,
};

writeYamlFile(path.join(root, outputPath), report);
finish(SCRIPT_ID, issues, [outputPath, validationPath], {
  validation_result: validationResult,
  runtime_environment_validation: report,
});
