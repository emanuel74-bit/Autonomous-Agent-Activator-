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

const SCRIPT_ID = "validate-package-manager-state";
const ROUTE_ID = "validate_package_manager_state";
const root = resolveConventionsRoot();
const issues: Issue[] = [];
const outputPath = ".ai/runtime/package-manager-state-validation.yaml";
const validationPath = ".ai/validation/validate-package-manager-state.result.yaml";

function add(severity: Issue["severity"], code: string, message: string, file?: string, detail?: JsonMap): void {
  issues.push(issue(severity, code, message, file, detail));
}

function isObject(value: unknown): value is JsonMap {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function sortedMap(value: unknown): JsonMap {
  if (!isObject(value)) return {};
  return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)));
}

function mapsEqual(left: unknown, right: unknown): boolean {
  return JSON.stringify(sortedMap(left)) === JSON.stringify(sortedMap(right));
}

function readJson(filePath: string, missingCode: string, unreadableCode: string): JsonMap | undefined {
  if (!fs.existsSync(filePath)) {
    add("error", missingCode, "Required package-manager metadata is missing.", rel(root, filePath));
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!isObject(parsed)) {
      add("error", unreadableCode, "Package-manager metadata must contain a JSON object.", rel(root, filePath));
      return undefined;
    }
    return parsed;
  } catch (error) {
    add("error", unreadableCode, "Package-manager metadata could not be parsed.", rel(root, filePath), { error: String(error) });
    return undefined;
  }
}

function pathWithin(candidate: string, parent: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

let policy: JsonMap = {};
const policyPath = path.join(root, "runtime", "conventions.package-manager.yaml");
try {
  policy = readYamlFile(policyPath);
} catch (error) {
  add("error", "PACKAGE_MANAGER_POLICY_UNREADABLE", "Package-manager policy could not be parsed.", rel(root, policyPath), { error: String(error) });
}

const packageRootArg = getArg("package-root") ?? "scripts";
const packageRoot = path.isAbsolute(packageRootArg) ? path.resolve(packageRootArg) : path.resolve(root, packageRootArg);
if (!pathWithin(packageRoot, root)) {
  add("error", "PACKAGE_ROOT_OUTSIDE_RUNTIME", "Package root must remain inside the conventions runtime.", packageRootArg);
}

const packageJsonPath = path.join(packageRoot, "package.json");
const lockPath = path.join(packageRoot, "package-lock.json");
const npmrcPath = path.join(packageRoot, ".npmrc");
const packageJson = readJson(packageJsonPath, "PACKAGE_JSON_MISSING", "PACKAGE_JSON_UNREADABLE");
const lock = readJson(lockPath, "PACKAGE_LOCK_MISSING", "PACKAGE_LOCK_UNREADABLE");

let npmrc = "";
if (!fs.existsSync(npmrcPath)) {
  add("error", "NPMRC_MISSING", "Deterministic runtime bootstrap requires scripts/.npmrc.", rel(root, npmrcPath));
} else {
  try {
    npmrc = fs.readFileSync(npmrcPath, "utf8");
  } catch (error) {
    add("error", "NPMRC_UNREADABLE", "npm registry configuration could not be read.", rel(root, npmrcPath), { error: String(error) });
  }
}

const packagePolicy = policy?.sections?.package_manager ?? {};
const registryPolicy = policy?.sections?.registry_policy ?? {};
const dependencyPolicy = policy?.sections?.dependency_policy ?? {};
const supportedLockVersions = new Set(
  Array.isArray(packagePolicy.supported_lockfile_versions)
    ? packagePolicy.supported_lockfile_versions.filter((value: unknown) => Number.isInteger(value)).map(Number)
    : [2, 3],
);
const allowedOrigins = new Set(
  Array.isArray(registryPolicy.allowed_registry_origins)
    ? registryPolicy.allowed_registry_origins.map((value: unknown) => String(value).replace(/\/+$/, ""))
    : [],
);

if (packageJson) {
  if (typeof packageJson.name !== "string" || !packageJson.name.trim()) {
    add("error", "PACKAGE_NAME_INVALID", "package.json name must be a non-empty string.", rel(root, packageJsonPath));
  }
  if (!/^npm@\d+\.\d+\.\d+$/.test(String(packageJson.packageManager ?? ""))) {
    add("error", "PACKAGE_MANAGER_FIELD_INVALID", "package.json packageManager must pin an exact npm version.", rel(root, packageJsonPath));
  }
  if (!isObject(packageJson.engines) || typeof packageJson.engines.node !== "string" || typeof packageJson.engines.npm !== "string") {
    add("error", "PACKAGE_ENGINES_INVALID", "package.json must declare Node.js and npm engine ranges.", rel(root, packageJsonPath));
  }

  const requiredRuntime = Array.isArray(dependencyPolicy.required_runtime_dependencies)
    ? dependencyPolicy.required_runtime_dependencies.map(String)
    : [];
  const requiredDevelopment = Array.isArray(dependencyPolicy.required_development_dependencies)
    ? dependencyPolicy.required_development_dependencies.map(String)
    : [];
  for (const dependency of requiredRuntime) {
    if (!isObject(packageJson.dependencies) || typeof packageJson.dependencies[dependency] !== "string") {
      add("error", "PACKAGE_RUNTIME_DEPENDENCY_MISSING", `Required runtime dependency ${dependency} is not declared.`, rel(root, packageJsonPath), { dependency });
    }
  }
  for (const dependency of requiredDevelopment) {
    if (!isObject(packageJson.devDependencies) || typeof packageJson.devDependencies[dependency] !== "string") {
      add("error", "PACKAGE_DEVELOPMENT_DEPENDENCY_MISSING", `Required development dependency ${dependency} is not declared.`, rel(root, packageJsonPath), { dependency });
    }
  }
}

let resolvedUrlCount = 0;
const observedOrigins = new Set<string>();
if (lock) {
  if (!supportedLockVersions.has(Number(lock.lockfileVersion))) {
    add("error", "PACKAGE_LOCK_VERSION_UNSUPPORTED", "package-lock.json uses an unsupported lockfile version.", rel(root, lockPath), {
      actual: lock.lockfileVersion,
      supported: [...supportedLockVersions],
    });
  }
  if (!isObject(lock.packages) || !isObject(lock.packages[""])) {
    add("error", "PACKAGE_LOCK_ROOT_INVALID", "package-lock.json must contain a root packages entry.", rel(root, lockPath));
  } else if (packageJson) {
    const lockRoot = lock.packages[""];
    if (lockRoot.name !== packageJson.name) {
      add("error", "PACKAGE_LOCK_NAME_MISMATCH", "package.json and package-lock.json package names do not match.", rel(root, lockPath));
    }
    if (!mapsEqual(packageJson.dependencies, lockRoot.dependencies)) {
      add("error", "PACKAGE_LOCK_DEPENDENCIES_MISMATCH", "Runtime dependencies do not match the lockfile root entry.", rel(root, lockPath));
    }
    if (!mapsEqual(packageJson.devDependencies, lockRoot.devDependencies)) {
      add("error", "PACKAGE_LOCK_DEV_DEPENDENCIES_MISMATCH", "Development dependencies do not match the lockfile root entry.", rel(root, lockPath));
    }
    if (!mapsEqual(packageJson.engines, lockRoot.engines)) {
      add("error", "PACKAGE_LOCK_ENGINES_MISMATCH", "Engine constraints do not match the lockfile root entry.", rel(root, lockPath));
    }
  }

  if (isObject(lock.packages)) {
    for (const [packagePath, metadata] of Object.entries(lock.packages)) {
      if (!isObject(metadata) || typeof metadata.resolved !== "string") continue;
      resolvedUrlCount += 1;
      try {
        const resolved = new URL(metadata.resolved);
        const origin = resolved.origin.replace(/\/+$/, "");
        observedOrigins.add(origin);
        if (resolved.username || resolved.password) {
          add("critical", "PACKAGE_REGISTRY_CREDENTIALS_EMBEDDED", "Lockfile URL contains registry credentials.", rel(root, lockPath), { package_path: packagePath });
        }
        if (!allowedOrigins.has(origin)) {
          add("warning", "PACKAGE_REGISTRY_ORIGIN_DISALLOWED", "Lockfile package resolves from an origin outside the allowed registry set.", rel(root, lockPath), {
            package_path: packagePath,
            origin,
          });
        }
      } catch (error) {
        add("error", "PACKAGE_RESOLVED_URL_INVALID", "Lockfile resolved URL is malformed.", rel(root, lockPath), {
          package_path: packagePath,
          resolved: metadata.resolved,
          error: String(error),
        });
      }
    }
  }
}

const registryMatch = npmrc.match(/^\s*registry\s*=\s*(\S+)\s*$/im);
let configuredRegistryOrigin: string | null = null;
if (!registryMatch) {
  add("error", "NPM_REGISTRY_CONFIGURATION_MISSING", ".npmrc must declare a registry.", rel(root, npmrcPath));
} else {
  try {
    configuredRegistryOrigin = new URL(registryMatch[1]).origin.replace(/\/+$/, "");
    if (!allowedOrigins.has(configuredRegistryOrigin)) {
      add("warning", "NPM_REGISTRY_ORIGIN_DISALLOWED", ".npmrc registry is outside the allowed registry set.", rel(root, npmrcPath), {
        origin: configuredRegistryOrigin,
      });
    }
  } catch (error) {
    add("error", "NPM_REGISTRY_CONFIGURATION_INVALID", ".npmrc registry must be an absolute URL.", rel(root, npmrcPath), { error: String(error) });
  }
}

const credentialPattern = /(?:_auth(?:token)?|username|password)\s*=|\/\/[^:\s]+:_authToken/i;
for (const [label, filePath, content] of [
  ["package.json", packageJsonPath, packageJson ? JSON.stringify(packageJson) : ""],
  ["package-lock.json", lockPath, lock ? JSON.stringify(lock) : ""],
  [".npmrc", npmrcPath, npmrc],
] as const) {
  if (credentialPattern.test(content)) {
    add("critical", "PACKAGE_METADATA_CONTAINS_CREDENTIALS", `${label} contains registry credential material.`, rel(root, filePath));
  }
}

const validationResult = buildUniversalValidationResult(SCRIPT_ID, issues, {
  route_id: ROUTE_ID,
  evidence: [
    { evidence_type: "package_manifest", path: rel(root, packageJsonPath) },
    { evidence_type: "package_lock", path: rel(root, lockPath), resolved_url_count: resolvedUrlCount },
    { evidence_type: "npm_registry_configuration", path: rel(root, npmrcPath), registry_origin: configuredRegistryOrigin },
  ],
  summary: {
    rollout_mode: "observe",
    package_root: rel(root, packageRoot),
    lockfile_version: lock?.lockfileVersion ?? null,
    resolved_url_count: resolvedUrlCount,
    observed_registry_origins: [...observedOrigins].sort(),
  },
});

const report = {
  artifact: "package_manager_state_validation",
  schema_version: "1.0",
  generated_by: SCRIPT_ID,
  route_id: ROUTE_ID,
  status: validationResult.status,
  rollout_mode: "observe",
  blocking: validationResult.blocking,
  package_root: rel(root, packageRoot),
  package_manager: packageJson?.packageManager ?? null,
  lockfile_version: lock?.lockfileVersion ?? null,
  configured_registry_origin: configuredRegistryOrigin,
  observed_registry_origins: [...observedOrigins].sort(),
  resolved_url_count: resolvedUrlCount,
  validation_result: validationResult,
};

writeYamlFile(path.join(root, outputPath), report);
finish(SCRIPT_ID, issues, [outputPath, validationPath], {
  validation_result: validationResult,
  package_manager_state_validation: report,
});
