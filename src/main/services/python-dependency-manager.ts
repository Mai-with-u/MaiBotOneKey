import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { cp, lstat, mkdir, readFile, readdir, readlink, rename, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parse as parseToml } from "smol-toml";
import { isWindowsLongPathError } from "../../shared/windows-long-path";
import type {
  ManagedPythonPackage,
  ManagedSourceEntry,
  ManagedPythonPackageName,
  PythonEnvironmentState,
  PythonPackageSourceOption,
  PythonPackageSourcePreset,
  PythonPackageInstallRequest,
  PythonPackageInstallResult,
  PythonPackageVersion,
  PythonPackageVersionList,
  RuntimePaths,
} from "../../shared/contracts";
import { SourceSettingsManager } from "./source-settings-manager";
import { activePythonEnvironmentRoot, isMaiBotPackageMode, readMaiBotDeployment } from "./maibot-deployment-state";

const PYPI_SIMPLE_INDEX = "https://pypi.org/simple";
const RESOURCE_PATHS_FILE = "resource-paths.json";
const MANAGED_PACKAGES: ManagedPythonPackage[] = [
  { name: "maibot-dashboard", label: "MaiBot Dashboard" },
  { name: "maim-message", label: "Maim Message" },
];
const REQUEST_TIMEOUT_MS = 60_000;
const PIP_TIMEOUT_MS = 10 * 60 * 1000;
const STARTUP_UPGRADE_IDLE_TIMEOUT_MS = 10_000;
const SIMPLE_ACCEPT = "application/vnd.pypi.simple.v1+json, application/json;q=0.9, text/html;q=0.8";
const PYTHON_RUNTIME_DIR = "python";
const PYTHON_ENV_MANIFEST = "maibot-python-env.json";
const STARTUP_DEPENDENCIES_RECEIPT = "maibot-startup-dependencies-v1";
const UNIX_PYTHON_LINKS = ["python", "python3"] as const;

interface SimpleProjectFile {
  filename?: unknown;
  "upload-time"?: unknown;
  yanked?: unknown;
  "requires-python"?: unknown;
}

interface SimpleProjectJson {
  files?: SimpleProjectFile[];
  versions?: unknown;
}

interface FetchTextResult {
  contentType: string;
  text: string;
}

interface StartupDependencyUpgradeResult {
  sourceFile: string;
  sourceUrl?: string;
  targetDir: string;
  output: string[];
  installedAt: number;
}

type PythonOutputHandler = (line: string) => void;

interface UnsatisfiedDependency {
  requirement: string;
  reason: string;
}

interface PipInstallAttemptResult {
  output: string[];
  sourceUrl: string;
}

function splitOutput(output: string): string[] {
  return output
    .replace(/\r\n/gu, "\n")
    .replace(/\r/gu, "\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0);
}

function toDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function assertManagedPackage(packageName: ManagedPythonPackageName): void {
  if (!MANAGED_PACKAGES.some((item) => item.name === packageName)) {
    throw new Error(`Updating this Python dependency is not supported: ${packageName}`);
  }
}

function isDevVersion(version: string): boolean {
  return /(?:^|[._+-])dev\d*/iu.test(version);
}

function isPrereleaseVersion(version: string): boolean {
  return isDevVersion(version) || /(?:^|[._+-])(?:a|alpha|b|beta|rc|pre|preview)\d*/iu.test(version);
}

function isYanked(value: unknown): boolean {
  return value === true || typeof value === "string";
}

function uploadTime(raw: unknown): { uploadedAt?: string; uploadedAtMs?: number } {
  if (typeof raw !== "string" || raw.length === 0) {
    return {};
  }

  const timestamp = Date.parse(raw);
  if (!Number.isFinite(timestamp)) {
    return {};
  }

  return {
    uploadedAt: raw,
    uploadedAtMs: timestamp,
  };
}

function sortVersions(versions: PythonPackageVersion[]): PythonPackageVersion[] {
  return versions.sort((left, right) => {
    const byTime = (right.uploadedAtMs ?? 0) - (left.uploadedAtMs ?? 0);
    if (byTime !== 0) {
      return byTime;
    }

    return right.version.localeCompare(left.version, "en-US", { numeric: true, sensitivity: "base" });
  });
}

function pythonSourceToPipIndex(source: ManagedSourceEntry): PythonPackageSourceOption & { trustedHost?: string } {
  return {
    preset: source.id,
    label: source.label,
    url: source.url.replace(/\/+$/u, ""),
    trustedHost: source.trustedHost,
  };
}

function versionEntry(version: string, upload?: { uploadedAt?: string; uploadedAtMs?: number }): PythonPackageVersion {
  return {
    version,
    isPrerelease: isPrereleaseVersion(version),
    isDev: isDevVersion(version),
    ...upload,
  };
}

function normalizeProjectName(name: string): string {
  return name.toLowerCase().replace(/[-_.]+/gu, "-");
}

function isSameOrChildPath(parent: string, child: string): boolean {
  const relativePath = relative(resolve(parent), resolve(child));
  return relativePath === "" || (!relativePath.startsWith("..") && !isAbsolute(relativePath));
}

function isSamePath(left: string, right: string): boolean {
  return resolve(left) === resolve(right);
}

function packageNameFromRequirement(requirement: string): string | undefined {
  return requirement.trim().match(/^([A-Za-z0-9][A-Za-z0-9._-]*)/u)?.[1];
}

async function readRequirementsFile(path: string): Promise<string[]> {
  const text = await readFile(path, "utf8");
  return text
    .replace(/\r\n/gu, "\n")
    .replace(/\r/gu, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"))
    .map((line) => line.replace(/\s+#.*$/u, "").trim())
    .filter((line) => line.length > 0 && !line.startsWith("-") && !/^git\+|^https?:\/\//iu.test(line));
}

function stripArchiveExtension(filename: string): string {
  return filename
    .replace(/\.tar\.gz$/iu, "")
    .replace(/\.tar\.bz2$/iu, "")
    .replace(/\.tar\.xz$/iu, "")
    .replace(/\.zip$/iu, "")
    .replace(/\.whl$/iu, "");
}

function projectPrefixes(packageName: ManagedPythonPackageName): string[] {
  return Array.from(new Set([
    packageName,
    packageName.replace(/[-.]+/gu, "_"),
    normalizeProjectName(packageName),
  ])).sort((left, right) => right.length - left.length);
}

function versionFromFilename(packageName: ManagedPythonPackageName, filename: string): string | undefined {
  const basename = stripArchiveExtension(filename);
  const lowerBasename = basename.toLowerCase();

  for (const prefix of projectPrefixes(packageName)) {
    const marker = `${prefix.toLowerCase()}-`;
    if (!lowerBasename.startsWith(marker)) {
      continue;
    }

    const remainder = basename.slice(marker.length);
    return filename.toLowerCase().endsWith(".whl") ? remainder.split("-")[0] : remainder;
  }

  return undefined;
}

function mergeUploadTime(
  current: PythonPackageVersion | undefined,
  version: string,
  upload?: { uploadedAt?: string; uploadedAtMs?: number },
): PythonPackageVersion {
  if (!current) {
    return versionEntry(version, upload);
  }

  if (upload?.uploadedAtMs !== undefined && (current.uploadedAtMs === undefined || upload.uploadedAtMs > current.uploadedAtMs)) {
    return {
      ...current,
      uploadedAt: upload.uploadedAt,
      uploadedAtMs: upload.uploadedAtMs,
    };
  }

  return current;
}

function buildVersionListFromMap(versions: Map<string, PythonPackageVersion>): PythonPackageVersion[] {
  return sortVersions(Array.from(versions.values()));
}

function parseSimpleJson(packageName: ManagedPythonPackageName, data: SimpleProjectJson): PythonPackageVersion[] {
  const versions = new Map<string, PythonPackageVersion>();

  if (packageName !== "maibot" && Array.isArray(data.versions)) {
    for (const version of data.versions) {
      if (typeof version === "string" && version.length > 0) {
        versions.set(version, versionEntry(version));
      }
    }
  }

  for (const file of data.files ?? []) {
    if (isYanked(file.yanked) || typeof file.filename !== "string") {
      continue;
    }

    const version = versionFromFilename(packageName, file.filename);
    if (!version) {
      continue;
    }

    const current = versions.get(version);
    const entry = mergeUploadTime(current, version, uploadTime(file["upload-time"]));
    entry.requiresPython = [...(current?.requiresPython ?? []), typeof file["requires-python"] === "string" ? file["requires-python"] : ""];
    versions.set(version, entry);
  }

  return buildVersionListFromMap(versions);
}

function decodeHtml(value: string): string {
  return value
    .replace(/&amp;/gu, "&")
    .replace(/&quot;/gu, "\"")
    .replace(/&#39;/gu, "'")
    .replace(/&lt;/gu, "<")
    .replace(/&gt;/gu, ">");
}

function attributeValue(attrs: string, name: string): string | undefined {
  const pattern = new RegExp(`${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "iu");
  const match = pattern.exec(attrs);
  return match ? decodeHtml(match[1] ?? match[2] ?? match[3] ?? "") : undefined;
}

function filenameFromUrl(rawUrl: string): string | undefined {
  const withoutFragment = rawUrl.split("#")[0]?.split("?")[0];
  const rawName = withoutFragment?.split("/").filter(Boolean).pop();
  if (!rawName) {
    return undefined;
  }

  try {
    return decodeURIComponent(rawName);
  } catch {
    return rawName;
  }
}

function parseSimpleHtml(packageName: ManagedPythonPackageName, html: string): PythonPackageVersion[] {
  const versions = new Map<string, PythonPackageVersion>();
  const anchorPattern = /<a\b([^>]*)>([\s\S]*?)<\/a>/giu;
  let match: RegExpExecArray | null;

  while ((match = anchorPattern.exec(html)) !== null) {
    if (/\bdata-yanked(?:\s|=|$)/iu.test(match[1] ?? "")) continue;
    const href = attributeValue(match[1] ?? "", "href");
    const filename = href ? filenameFromUrl(href) : decodeHtml((match[2] ?? "").replace(/<[^>]*>/gu, "").trim());
    if (!filename) {
      continue;
    }

    const version = versionFromFilename(packageName, filename);
    if (!version) {
      continue;
    }

    const current = versions.get(version);
    versions.set(version, { ...mergeUploadTime(current, version), requiresPython: [...(current?.requiresPython ?? []), attributeValue(match[1] ?? "", "data-requires-python") ?? ""] });
  }

  return buildVersionListFromMap(versions);
}

function mergeVersionLists(primary: PythonPackageVersion[], supplemental: PythonPackageVersion[]): PythonPackageVersion[] {
  const supplementalByVersion = new Map(supplemental.map((version) => [version.version, version]));

  return sortVersions(
    primary.map((version) => {
      const extra = supplementalByVersion.get(version.version);
      if (!extra?.uploadedAtMs || version.uploadedAtMs) {
        return version;
      }

      return {
        ...version,
        uploadedAt: extra.uploadedAt,
        uploadedAtMs: extra.uploadedAtMs,
      };
    }),
  );
}

async function fetchText(url: string): Promise<FetchTextResult> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(url, {
      cache: "no-store",
      headers: { Accept: SIMPLE_ACCEPT },
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ${response.statusText}`);
    }

    return {
      contentType: response.headers.get("content-type") ?? "",
      text: await response.text(),
    };
  } finally {
    clearTimeout(timeout);
  }
}

export function parseSimpleResponse(
  packageName: ManagedPythonPackageName,
  response: FetchTextResult,
): PythonPackageVersion[] {
  if (response.contentType.toLowerCase().includes("json")) {
    return parseSimpleJson(packageName, JSON.parse(response.text) as SimpleProjectJson);
  }

  return parseSimpleHtml(packageName, response.text);
}

async function fetchSimpleVersions(packageName: ManagedPythonPackageName, indexUrl: string): Promise<PythonPackageVersion[]> {
  const response = await fetchText(`${indexUrl}/${packageName}/`);
  return parseSimpleResponse(packageName, response);
}

function hasMissingUploadTimes(versions: PythonPackageVersion[]): boolean {
  return versions.some((version) => version.uploadedAtMs === undefined);
}

export class PythonDependencyManager {
  private startupUpgradePromise?: Promise<StartupDependencyUpgradeResult>;
  private startupUpgradeAbort?: AbortController;
  private startupUpgradeChild?: ChildProcessWithoutNullStreams;

  constructor(
    private readonly paths: RuntimePaths,
    private readonly sourceSettingsManager?: SourceSettingsManager,
    private readonly fixedEnvironment = false,
  ) {}

  getPythonPackagesRoot(): string {
    return this.getExistingPythonSitePackagesRoot() ?? this.getPythonEnvRoot();
  }

  getPythonEnvRoot(): string {
    return this.fixedEnvironment ? this.paths.pythonEnvRoot : activePythonEnvironmentRoot(this.paths);
  }

  async execute(args: string[], onOutput?: PythonOutputHandler, signal?: AbortSignal): Promise<string[]> {
    return this.runPython(args, signal, onOutput ?? (() => {}));
  }

  async listMaiBotVersions(): Promise<PythonPackageVersionList> {
    const bootstrap = new PythonDependencyManager({ ...this.paths, pythonEnvRoot: this.getBundledPythonRoot() }, this.sourceSettingsManager, true);
    const failures: string[] = [];
    for (const index of this.getPipIndexes()) {
      try {
        const versions = await fetchSimpleVersions("maibot", index.url);
        // Python packaging is the authority for PEP 440 ordering (rc/dev/post/epochs).
        const output = await bootstrap.execute(["-I", "-c", "import json,sys,platform; from packaging.version import Version,InvalidVersion; from packaging.specifiers import SpecifierSet,InvalidSpecifier; rows=json.loads(sys.argv[1]); valid=[]\nfor row in rows:\n try:\n  v=Version(row['version'])\n  if not any(SpecifierSet(s).contains(platform.python_version()) for s in row.get('requiresPython',[''])): continue\n  row['isPrerelease']=v.is_prerelease; row['isDev']=v.is_devrelease; valid.append(row)\n except (InvalidVersion,InvalidSpecifier): pass\nprint(json.dumps(sorted(valid,key=lambda r:Version(r['version']),reverse=True)))", JSON.stringify(versions)]);
        const sorted = JSON.parse(output.join("\n")) as PythonPackageVersion[];
        if (!sorted.length) throw new Error("没有可安装的 MaiBot 版本");
        return { packageName: "maibot", sourceUrl: index.url, versions: sorted, output: failures.map((failure) => `版本查询源失败，已切换到下一个源：${failure}`), fetchedAt: Date.now() };
      } catch (error) { failures.push(`${index.label}: ${toDetail(error)}`); }
    }
    throw new Error(`读取 MaiBot PyPI 版本失败：\n${failures.join("\n")}`);
  }

  async installMaiBot(version: string, onOutput?: PythonOutputHandler, signal?: AbortSignal, constraints?: string, onPhase?: (phase: "core" | "dependencies") => void): Promise<PipInstallAttemptResult> {
    if (!/^[0-9][a-zA-Z0-9.!+_-]*$/u.test(version)) throw new Error("无效的 MaiBot 包版本");
    const args = ["-I", "-m", "pip", "install", "--disable-pip-version-check", "--no-warn-script-location", "--no-compile", "--timeout", "120", "--retries", "3", "--progress-bar", onOutput ? "raw" : "off"];
    onPhase?.("core");
    const core = await this.installRequirementsIntoEnvironment(
      [...args, "--no-deps"], [`maibot==${version}`], signal, onOutput,
    );
    signal?.throwIfAborted();
    onPhase?.("dependencies");
    // Install only Core dependencies; Core manages plugin dependencies for all Bots.
    const dependencies = await this.installRequirementsIntoEnvironment(
      args,
      [`maibot==${version}`, ...(constraints ? ["--constraint", constraints] : [])], signal, onOutput,
    );
    return { sourceUrl: core.sourceUrl, output: [...core.output, ...dependencies.output] };
  }

  getPythonPath(): string {
    return this.getExistingPythonEnvPath() ?? this.getPythonEnvCandidates()[0];
  }

  private getBundledPythonRoot(): string {
    return join(this.paths.runtimeRoot, PYTHON_RUNTIME_DIR);
  }

  private getPythonEnvCandidates(root = this.getPythonEnvRoot()): string[] {
    const binRoot = join(root, "bin");
    let versionedUnixPythons: string[] = [];
    try {
      versionedUnixPythons = readdirSync(binRoot, { withFileTypes: true })
        .filter((entry) => entry.isFile() || entry.isSymbolicLink())
        .map((entry) => entry.name)
        .filter((name) => /^python\d+\.\d+(?:\.exe)?$/iu.test(name))
        .sort((left, right) => right.localeCompare(left, "en-US", { numeric: true }))
        .map((name) => join(binRoot, name));
    } catch {
      // Windows embeddable Python usually keeps python.exe at the root instead.
    }

    return [
      join(root, "python.exe"),
      join(root, "Scripts", "python.exe"),
      join(root, "bin", "python.exe"),
      ...versionedUnixPythons,
      join(root, "python"),
      join(root, "bin", "python3"),
      join(root, "bin", "python"),
    ];
  }

  private getExistingPythonEnvPath(): string | undefined {
    return this.getPythonEnvCandidates().find((candidate) => existsSync(candidate));
  }

  private getPythonSitePackageCandidates(root = this.getPythonEnvRoot()): string[] {
    const candidates = [
      join(root, "Lib", "site-packages"),
      join(root, "lib", "site-packages"),
    ];
    const libRoot = join(root, "lib");
    try {
      for (const entry of readdirSync(libRoot, { withFileTypes: true })) {
        if (entry.isDirectory() && /^python\d+(?:\.\d+)?$/iu.test(entry.name)) {
          candidates.push(join(libRoot, entry.name, "site-packages"));
        }
      }
    } catch {
      // The Windows portable runtime usually does not have a Unix-style lib tree.
    }
    return Array.from(new Set(candidates));
  }

  private getExistingPythonSitePackagesRoot(): string | undefined {
    return this.getPythonSitePackageCandidates().find((candidate) => existsSync(candidate));
  }

  async ensurePythonEnvironment(onOutput?: PythonOutputHandler): Promise<string[]> {
    if (this.getExistingPythonEnvPath()) {
      await this.repairPythonEnvironmentLinks(onOutput);
      await this.cleanupLegacyPythonDependencyRoot(onOutput);
      return [];
    }

    const sourceRoot = this.getBundledPythonRoot();
    if (!existsSync(sourceRoot)) {
      throw new Error(`内置 Python 缺失，无法创建便携环境: ${sourceRoot}`);
    }

    const targetRoot = this.getPythonEnvRoot();
    const tempRoot = `${targetRoot}.tmp-${process.pid}-${Date.now().toString(36)}`;
    await rm(tempRoot, { recursive: true, force: true });
    await mkdir(dirname(targetRoot), { recursive: true });
    onOutput?.(`copying bundled Python runtime to writable environment: ${targetRoot}`);

    try {
      await cp(sourceRoot, tempRoot, { recursive: true, force: true, errorOnExist: false });
      await writeFile(
        join(tempRoot, PYTHON_ENV_MANIFEST),
        `${JSON.stringify({
          version: 1,
          source: sourceRoot,
          createdAt: Date.now(),
          platform: process.platform,
          arch: process.arch,
        }, null, 2)}\n`,
        "utf8",
      );
      await rm(targetRoot, { recursive: true, force: true });
      await rename(tempRoot, targetRoot);
    } catch (error) {
      const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
      if (code !== "EXDEV") {
        await rm(tempRoot, { recursive: true, force: true });
        throw error;
      }
      await rm(targetRoot, { recursive: true, force: true });
      await cp(tempRoot, targetRoot, { recursive: true, force: true, errorOnExist: false });
      await rm(tempRoot, { recursive: true, force: true });
    }

    const python = this.getExistingPythonEnvPath();
    if (!python) {
      throw new Error(`便携 Python 环境创建失败，未找到 Python 可执行文件: ${targetRoot}`);
    }

    onOutput?.(`portable Python ready: ${python}`);
    await this.repairPythonEnvironmentLinks(onOutput);
    await this.cleanupLegacyPythonDependencyRoot(onOutput);
    return [targetRoot];
  }

  getSourcePreset(): PythonPackageSourcePreset {
    // The ordered list is the single authority; ignore legacy standalone presets.
    return this.getConfiguredPipIndexes()[0].preset;
  }

  async saveSourcePreset(preset: PythonPackageSourcePreset): Promise<PythonEnvironmentState> {
    const nextPreset = this.normalizeSourcePreset(preset);
    const manager = this.sourceSettingsManager ?? new SourceSettingsManager(this.paths);
    const sources = manager.getPythonSources();
    const selected = sources.find((source) => source.id === nextPreset)!;
    await manager.saveSettings({ python: [selected, ...sources.filter((source) => source.id !== nextPreset)] });
    return this.getState();
  }

  getState(): PythonEnvironmentState {
    const sourcePreset = this.getSourcePreset();
    return {
      root: this.getPythonPackagesRoot(),
      sourcePreset,
      sourceUrl: this.getPrimaryIndex().url,
      sourceOptions: this.getPipIndexes().map(({ preset, label, url }) => ({ preset, label, url })),
      packages: MANAGED_PACKAGES,
    };
  }

  async listVersions(packageName: ManagedPythonPackageName): Promise<PythonPackageVersionList> {
    assertManagedPackage(packageName);
    const primaryIndex = this.getPrimaryIndex();
    const primaryUrl = `${primaryIndex.url}/${packageName}/`;
    const output = [`GET ${primaryUrl}`];

    try {
      let versions = await fetchSimpleVersions(packageName, primaryIndex.url);
      output.push(`从 ${primaryIndex.label} Simple 索引解析到 ${versions.length} 个版本`);
      if (versions.length === 0) {
        throw new Error(`${primaryIndex.label} Simple 索引没有返回可解析的版本`);
      }

      if (hasMissingUploadTimes(versions)) {
        output.push(`${primaryIndex.label} Simple 索引缺少部分发布时间，尝试从 ${PYPI_SIMPLE_INDEX}/${packageName}/ 补齐排序信息`);
        try {
          const supplemental = await fetchSimpleVersions(packageName, PYPI_SIMPLE_INDEX);
          versions = mergeVersionLists(versions, supplemental);
          output.push(`发布时间补齐完成，仍以 ${primaryIndex.label} 作为安装源`);
        } catch (metadataError) {
          output.push(`Release time backfill failed; sorting by available time and version: ${toDetail(metadataError)}`);
        }
      }

      output.push(
        hasMissingUploadTimes(versions)
          ? `Found ${versions.length} versions, sorted by available release time descending; versions without release time use version number as fallback`
          : `Found ${versions.length} versions, sorted by available release time descending`,
      );
      return {
        packageName,
        sourceUrl: primaryIndex.url,
        versions,
        output,
        fetchedAt: Date.now(),
      };
    } catch (error) {
      output.push(`读取版本列表失败: ${toDetail(error)}`);
      throw new Error(output.join("\n"));
    }
  }

  async installVersion(request: PythonPackageInstallRequest): Promise<PythonPackageInstallResult> {
    if (isMaiBotPackageMode(this.paths)) throw new Error("PyPI 实例的依赖由 MaiBot 包统一管理，请通过 MaiBot 版本更新或修复环境");
    assertManagedPackage(request.packageName);
    if (!request.version.trim()) {
      throw new Error("Please select a version to install");
    }

    await this.ensurePythonEnvironment();

    const requirement = `${request.packageName}==${request.version.trim()}`;
    const baseArgs = [
      "-m",
      "pip",
      "install",
      "--pre",
      "--upgrade",
      "--timeout",
      "120",
      "--retries",
      "5",
      "--no-deps",
      "--no-compile",
      "--no-warn-script-location",
    ];
    const result = await this.installRequirementsIntoEnvironment(baseArgs, [requirement]);
    await this.cleanupLegacyPythonDependencyRoot();

    return {
      packageName: request.packageName,
      version: request.version.trim(),
      sourceUrl: result.sourceUrl,
      targetDir: this.getPythonPackagesRoot(),
      output: result.output,
      installedAt: Date.now(),
    };
  }

  async upgradeStartupDependencies(onOutput?: PythonOutputHandler, onPreparing?: () => void): Promise<StartupDependencyUpgradeResult> {
    if (!this.startupUpgradePromise) {
      const controller = new AbortController();
      this.startupUpgradeAbort = controller;
      this.startupUpgradePromise = this.installProjectDeclaredDependencies(controller.signal, onOutput, onPreparing).finally(() => {
        if (this.startupUpgradeAbort === controller) {
          this.startupUpgradeAbort = undefined;
        }
        this.startupUpgradePromise = undefined;
      });
    }
    return this.startupUpgradePromise;
  }

  cancelStartupUpgrade(): boolean {
    if (!this.startupUpgradeAbort || this.startupUpgradeAbort.signal.aborted) {
      return false;
    }

    const child = this.startupUpgradeChild;
    this.startupUpgradeAbort.abort();
    if (child?.pid) {
      if (process.platform === "win32") {
        execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }, () => undefined);
      } else {
        child.kill("SIGKILL");
      }
    }
    return true;
  }

  async waitForStartupUpgradeIdle(timeoutMs = STARTUP_UPGRADE_IDLE_TIMEOUT_MS): Promise<void> {
    const currentUpgrade = this.startupUpgradePromise;
    if (!currentUpgrade) {
      return;
    }

    let timeout: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        currentUpgrade.catch(() => undefined).then(() => undefined),
        new Promise<void>((_resolve, reject) => {
          timeout = setTimeout(() => {
            reject(new Error("Timed out waiting for Python dependency install to stop"));
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timeout) {
        clearTimeout(timeout);
      }
    }
  }

  private async installProjectDeclaredDependencies(
    signal?: AbortSignal,
    onOutput?: PythonOutputHandler,
    onPreparing?: () => void,
  ): Promise<StartupDependencyUpgradeResult> {
    if (!this.fixedEnvironment && isMaiBotPackageMode(this.paths)) {
      const deployment = readMaiBotDeployment(this.paths.maibotRoot);
      if (!deployment) throw new Error("请先安装 MaiBot PyPI 环境");
      const output = await this.runPython(["-I", "-c", "from importlib.metadata import version; import sys; actual=version('maibot'); assert actual == sys.argv[1], f'MaiBot version mismatch: {actual}'; import src.cli.tool; print(actual)", deployment.packageVersion], signal, onOutput);
      return { sourceFile: "MaiBot package metadata", sourceUrl: deployment.sourceUrl, targetDir: this.getPythonPackagesRoot(), output, installedAt: Date.now() };
    }
    const maibotRoot = this.paths.maibotRoot;
    const requirementsPath = join(maibotRoot, "requirements.txt");
    const pyprojectPath = join(maibotRoot, "pyproject.toml");
    const pyprojectDependencies = existsSync(pyprojectPath)
      ? await this.readPyprojectDependencies(pyprojectPath).catch(() => [])
      : [];
    const sourceFile = pyprojectDependencies.length > 0
      ? pyprojectPath
      : existsSync(requirementsPath)
        ? requirementsPath
        : existsSync(pyprojectPath)
          ? pyprojectPath
          : undefined;

    if (!sourceFile) {
      throw new Error(`MaiBot dependency declaration not found: ${requirementsPath} or ${pyprojectPath}`);
    }
    if (sourceFile === pyprojectPath && pyprojectDependencies.length === 0) {
      throw new Error(`MaiBot pyproject.toml has no usable [project.dependencies]: ${pyprojectPath}`);
    }

    const sourceDependencies = pyprojectDependencies.length > 0
      ? pyprojectDependencies
      : await readRequirementsFile(requirementsPath);
    const receiptPath = join(this.getPythonEnvRoot(), STARTUP_DEPENDENCIES_RECEIPT);
    const fingerprint = await this.startupDependencyFingerprint(sourceFile, sourceDependencies);
    const previous = fingerprint ? await readFile(receiptPath, "utf8").catch(() => undefined) : undefined;
    signal?.throwIfAborted();
    if (fingerprint && previous === fingerprint) {
      return { sourceFile, targetDir: this.getPythonPackagesRoot(), output: [], installedAt: Date.now() };
    }

    onPreparing?.();
    await this.ensurePythonEnvironment(onOutput);
    const remember = async (): Promise<void> => {
      const current = await this.startupDependencyFingerprint(sourceFile, sourceDependencies);
      signal?.throwIfAborted();
      if (current) await writeFile(receiptPath, current, "utf8").catch(() => undefined);
    };

    if (pyprojectDependencies.length > 0) {
      onOutput?.(`using pyproject dependencies (${pyprojectDependencies.length} entries)`);
    }

    let unsatisfied: UnsatisfiedDependency[];
    try {
      unsatisfied = pyprojectDependencies.length > 0
        ? await this.getUnsatisfiedDependencySpecifiers(pyprojectDependencies)
        : await this.getUnsatisfiedRequirements(requirementsPath);
    } catch (error) {
      onOutput?.(`dependency probe failed; installing declared dependencies: ${toDetail(error)}`);
      unsatisfied = sourceDependencies.map((requirement) => ({
        requirement,
        reason: "probe failed; install declared dependency",
      }));
    }

    const corruptInstalled = await this.getCorruptInstalledDependencySpecifiers(sourceDependencies);
    if (corruptInstalled.length > 0) {
      const existingPackageNames = new Set(
        unsatisfied
          .map((item) => packageNameFromRequirement(item.requirement))
          .filter((name): name is string => Boolean(name))
          .map(normalizeProjectName),
      );
      for (const corrupt of corruptInstalled) {
        const packageName = packageNameFromRequirement(corrupt.requirement);
        if (!packageName || existingPackageNames.has(normalizeProjectName(packageName))) {
          continue;
        }
        unsatisfied.push(corrupt);
        existingPackageNames.add(normalizeProjectName(packageName));
      }
    }

    if (unsatisfied.length === 0) {
      await remember();
      const output = ["all declared requirements are already satisfied in portable Python environment"];
      for (const line of output) {
        onOutput?.(line);
      }
      return {
        sourceFile,
        sourceUrl: this.getPrimaryIndex().url,
        targetDir: this.getPythonPackagesRoot(),
        output,
        installedAt: Date.now(),
      };
    }
    for (const item of unsatisfied) {
      onOutput?.(`dependency needs install: ${item.reason}`);
    }

    const sourceArgs = unsatisfied.map((item) => item.requirement);

    const baseArgs = [
      "-m",
      "pip",
      "install",
      "--upgrade",
      "--upgrade-strategy",
      "only-if-needed",
      "--timeout",
      "120",
      "--retries",
      "5",
      "--disable-pip-version-check",
      "--no-compile",
      "--no-warn-script-location",
      "--progress-bar",
      onOutput ? "raw" : "off",
    ];
    const result = await this.installRequirementsIntoEnvironment(
      baseArgs,
      sourceArgs,
      signal,
      onOutput,
    );
    await this.cleanupLegacyPythonDependencyRoot(onOutput);
    if (corruptInstalled.length === 0) await remember();

    return {
      sourceFile,
      sourceUrl: result.sourceUrl,
      targetDir: this.getPythonPackagesRoot(),
      output: result.output,
      installedAt: Date.now(),
    };
  }

  async invalidateStartupDependencies(): Promise<void> {
    await unlink(join(this.getPythonEnvRoot(), STARTUP_DEPENDENCIES_RECEIPT)).catch(() => undefined);
  }

  private async startupDependencyFingerprint(sourceFile: string, requirements: string[]): Promise<string | undefined> {
    const python = this.getExistingPythonEnvPath();
    const packages = this.getExistingPythonSitePackagesRoot();
    if (!python || !packages) return undefined;
    const identity = async (path: string) => {
      const info = await stat(path);
      return [info.size, info.mtimeMs, info.ctimeMs];
    };
    try {
      const files = (await readdir(packages)).filter((name) => name !== "__pycache__").sort();
      const distributions = files.filter((name) => /\.(?:dist-info|egg-info|egg-link|pth)$/iu.test(name));
      const metadata = await Promise.all(distributions.map(async (name) => {
        const path = join(packages, name);
        const entries = name.endsWith(".dist-info") ? ["METADATA", "RECORD"] : [];
        return [name, await identity(path), await Promise.all(entries.map((file) => identity(join(path, file)).catch(() => null)))];
      }));
      return createHash("sha256").update(JSON.stringify([
        sourceFile, requirements, python, await identity(python), packages, files, metadata,
      ])).digest("hex");
    } catch {
      return undefined;
    }
  }

  private async installRequirementsIntoEnvironment(
    baseArgs: string[],
    requirements: string[],
    signal?: AbortSignal,
    onOutput?: PythonOutputHandler,
  ): Promise<PipInstallAttemptResult> {
    await this.ensurePythonEnvironment(onOutput);
    const result = await this.runPipInstallWithFallback(
      baseArgs,
      requirements,
      signal,
      onOutput,
    );
    return result;
  }

  private async cleanupLegacyPythonDependencyRoot(onOutput?: PythonOutputHandler): Promise<void> {
    if (this.fixedEnvironment) return;
    for (const root of this.getLegacyPythonDependencyRoots()) {
      if (!existsSync(root)) {
        continue;
      }
      await rm(root, { recursive: true, force: true });
      onOutput?.(`removed legacy Python dependency directory: ${root}`);
    }
  }

  private getLegacyPythonDependencyRoots(): string[] {
    const roots = new Set<string>([join(this.paths.defaultResourceRoot, "python-overrides")]);
    try {
      const raw = JSON.parse(readFileSync(join(this.paths.userDataRoot, RESOURCE_PATHS_FILE), "utf8")) as {
        paths?: { pythonOverrides?: unknown };
      };
      if (typeof raw.paths?.pythonOverrides === "string" && raw.paths.pythonOverrides.trim()) {
        roots.add(resolve(raw.paths.pythonOverrides));
      }
    } catch {
      // Older installs may not have a resource path settings file.
    }

    return Array.from(roots)
      .filter((root) => !isSamePath(root, this.getPythonEnvRoot()))
      .filter((root) => /(^|[/\\])python-overrides$/iu.test(root))
      .filter((root) => isSameOrChildPath(this.paths.userDataRoot, root) || isSameOrChildPath(this.paths.defaultResourceRoot, root));
  }

  private async repairPythonEnvironmentLinks(onOutput?: PythonOutputHandler): Promise<void> {
    if (process.platform === "win32") {
      return;
    }

    const root = this.getPythonEnvRoot();
    const binRoot = join(root, "bin");
    const versionedPython = this.getVersionedUnixPythonPath(root);
    const versionedName = versionedPython?.split(/[\\/]/u).pop();
    if (!versionedName) {
      return;
    }

    for (const linkName of UNIX_PYTHON_LINKS) {
      const linkPath = join(binRoot, linkName);
      let info;
      try {
        info = await lstat(linkPath);
      } catch {
        continue;
      }
      if (!info.isSymbolicLink()) {
        continue;
      }

      let currentTarget;
      try {
        currentTarget = await readlink(linkPath);
      } catch {
        continue;
      }
      if (currentTarget === versionedName || currentTarget === `./${versionedName}`) {
        continue;
      }
      if (!isAbsolute(currentTarget)) {
        continue;
      }

      await unlink(linkPath);
      await symlink(versionedName, linkPath);
      onOutput?.(`repaired portable Python link: ${linkPath} -> ${versionedName}`);
    }
  }

  private getVersionedUnixPythonPath(root = this.getPythonEnvRoot()): string | undefined {
    const binRoot = join(root, "bin");
    try {
      return readdirSync(binRoot, { withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => entry.name)
        .filter((name) => /^python\d+\.\d+$/iu.test(name))
        .sort((left, right) => right.localeCompare(left, "en-US", { numeric: true }))
        .map((name) => join(binRoot, name))[0];
    } catch {
      return undefined;
    }
  }

  private async getUnsatisfiedRequirements(requirementsPath: string): Promise<UnsatisfiedDependency[]> {
    const script = String.raw`
import importlib.metadata as metadata
import json
import pathlib
import re
import sys
from packaging.requirements import Requirement

path = pathlib.Path(sys.argv[1])
missing = []
for raw_line in path.read_text(encoding="utf-8").splitlines():
    line = raw_line.strip()
    if not line or line.startswith("#") or line.startswith(("-", "git+", "http://", "https://")):
        continue
    line = re.sub(r"\s+#.*$", "", line)
    try:
        requirement = Requirement(line)
    except Exception:
        missing.append({"requirement": line, "reason": f"unparsed requirement: {line}"})
        continue
    if requirement.marker is not None and not requirement.marker.evaluate():
        continue
    try:
        version = metadata.version(requirement.name)
    except metadata.PackageNotFoundError:
        missing.append({"requirement": line, "reason": f"missing: {requirement.name}"})
        continue
    if requirement.specifier and not requirement.specifier.contains(version, prereleases=True):
        missing.append({"requirement": line, "reason": f"version mismatch: {requirement.name} {version} not in {requirement.specifier}"})

print(json.dumps(missing, ensure_ascii=False))
`;

    try {
      const output = await this.runPython(["-c", script, requirementsPath]);
      return this.parseUnsatisfiedDependencies(output);
    } catch (error) {
      throw new Error(`检查 MaiBot requirements.txt 失败: ${toDetail(error)}`);
    }
  }

  private async readPyprojectDependencies(pyprojectPath: string): Promise<string[]> {
    const manifest = parseToml(await readFile(pyprojectPath, "utf8")) as { project?: { dependencies?: unknown } };
    const dependencies = manifest.project?.dependencies;
    return Array.isArray(dependencies)
      ? dependencies.filter((item): item is string => typeof item === "string" && Boolean(item.trim()))
      : [];
  }

  private async getUnsatisfiedDependencySpecifiers(dependencies: string[]): Promise<UnsatisfiedDependency[]> {
    const script = String.raw`
import importlib.metadata as metadata
import json
import sys
from packaging.requirements import Requirement

missing = []
for line in json.loads(sys.argv[1]):
    try:
        requirement = Requirement(line)
    except Exception:
        missing.append({"requirement": line, "reason": f"unparsed requirement: {line}"})
        continue
    if requirement.marker is not None and not requirement.marker.evaluate():
        continue
    try:
        version = metadata.version(requirement.name)
    except metadata.PackageNotFoundError:
        missing.append({"requirement": line, "reason": f"missing: {requirement.name}"})
        continue
    if requirement.specifier and not requirement.specifier.contains(version, prereleases=True):
        missing.append({"requirement": line, "reason": f"version mismatch: {requirement.name} {version} not in {requirement.specifier}"})

print(json.dumps(missing, ensure_ascii=False))
`;

    try {
      const output = await this.runPython(["-c", script, JSON.stringify(dependencies)]);
      return this.parseUnsatisfiedDependencies(output);
    } catch (error) {
      throw new Error(`检查 MaiBot pyproject.toml 依赖失败: ${toDetail(error)}`);
    }
  }

  private async getCorruptInstalledDependencySpecifiers(dependencies: string[]): Promise<UnsatisfiedDependency[]> {
    const script = String.raw`
import csv
import importlib.metadata as metadata
import io
import json
import pathlib
import sys
from packaging.requirements import Requirement

dependencies = json.loads(sys.argv[1])
env_root = pathlib.Path(sys.argv[2]).resolve()
corrupt = []

def is_inside(root, path):
    try:
        path.resolve().relative_to(root)
        return True
    except ValueError:
        return False

for line in dependencies:
    try:
        requirement = Requirement(line)
    except Exception:
        continue
    if requirement.marker is not None and not requirement.marker.evaluate():
        continue
    try:
        distribution = metadata.distribution(requirement.name)
    except metadata.PackageNotFoundError:
        continue

    metadata_path = pathlib.Path(str(getattr(distribution, "_path", "")))
    if not metadata_path or not is_inside(env_root, metadata_path):
        continue

    record_text = distribution.read_text("RECORD")
    if not record_text:
        continue

    missing = []
    for row in csv.reader(io.StringIO(record_text)):
        if not row:
            continue
        file = row[0]
        if not file:
            continue
        path = pathlib.Path(distribution.locate_file(file))
        if is_inside(env_root, path) and not path.exists():
            missing.append(file)
            if len(missing) >= 3:
                break
    if missing:
        corrupt.append({
            "requirement": line,
            "reason": f"corrupt install: {requirement.name} RECORD references missing file(s): {', '.join(missing)}",
        })

print(json.dumps(corrupt, ensure_ascii=False))
`;

    const output = await this.runPython(
      ["-c", script, JSON.stringify(dependencies), this.getPythonPackagesRoot()],
    );
    const raw = output.find((line) => line.trim().startsWith("[")) ?? "[]";
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      return [];
    }

    return parsed.flatMap((item): UnsatisfiedDependency[] => {
      if (
        typeof item === "object"
        && item !== null
        && "requirement" in item
        && "reason" in item
        && typeof item.requirement === "string"
        && typeof item.reason === "string"
        && item.requirement.trim()
      ) {
        return [{ requirement: item.requirement, reason: item.reason }];
      }

      return [];
    });
  }

  private parseUnsatisfiedDependencies(output: string[]): UnsatisfiedDependency[] {
    const raw = output.find((line) => line.trim().startsWith("[")) ?? "[]";
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      return [];
    }

    return parsed.flatMap((item): UnsatisfiedDependency[] => {
      if (
        typeof item === "object"
        && item !== null
        && "requirement" in item
        && "reason" in item
        && typeof item.requirement === "string"
        && typeof item.reason === "string"
        && item.requirement.trim()
      ) {
        return [{ requirement: item.requirement, reason: item.reason }];
      }

      return [];
    });
  }

  private async runPipInstallWithFallback(
    baseArgs: string[],
    requirements: string[],
    signal?: AbortSignal,
    onOutput?: PythonOutputHandler,
    extraEnv?: Record<string, string>,
  ): Promise<PipInstallAttemptResult> {
    const failures: string[] = [];

    for (const index of this.getPipIndexes()) {
      if (signal?.aborted) {
        throw new Error("Python dependency install was cancelled");
      }

      const args = [
        ...baseArgs,
        "--index-url",
        index.url,
        ...(index.trustedHost ? ["--trusted-host", index.trustedHost] : []),
        ...requirements,
      ];
      onOutput?.(`pip install using ${index.label}: ${index.url}`);

      try {
        const output = await this.runPython(args, signal, onOutput, extraEnv);
        return {
          output,
          sourceUrl: index.url,
        };
      } catch (error) {
        if (signal?.aborted) throw error;
        const detail = toDetail(error);
        if (process.platform === "win32" && isWindowsLongPathError(detail)) throw error;
        failures.push(`[${index.label}] ${detail}`);
        onOutput?.(`失败原因：${detail}`);
        onOutput?.(`pip install failed with ${index.label}; ${this.nextIndexHint(index.url)}`);
      }
    }

    throw new Error(`All Python package indexes failed:\n${failures.join("\n\n")}`);
  }

  private nextIndexHint(failedUrl: string): string {
    const indexes = this.getPipIndexes();
    const currentIndex = indexes.findIndex((item) => item.url === failedUrl);
    const next = indexes[currentIndex + 1];
    return next ? `retrying with ${next.label}` : "no fallback index remains";
  }

  private normalizeSourcePreset(value: unknown): PythonPackageSourcePreset {
    const text = typeof value === "string" ? value : "";
    const indexes = this.getConfiguredPipIndexes();
    return indexes.some((index) => index.preset === text) ? text : indexes[0]?.preset ?? "tuna";
  }

  private getPrimaryIndex(): Array<PythonPackageSourceOption & { trustedHost?: string }>[number] {
    const indexes = this.getConfiguredPipIndexes();
    const preset = this.getSourcePreset();
    return indexes.find((index) => index.preset === preset) ?? indexes[0];
  }

  private getConfiguredPipIndexes(): Array<PythonPackageSourceOption & { trustedHost?: string }> {
    const indexes = (this.sourceSettingsManager ?? new SourceSettingsManager(this.paths)).getPythonSources().map(pythonSourceToPipIndex);
    if (indexes.length === 0) {
      return [{ preset: "pypi", label: "官方 PyPI", url: "https://pypi.org/simple" }];
    }
    return indexes;
  }

  private getPipIndexes(): Array<PythonPackageSourceOption & { trustedHost?: string }> {
    const indexes = this.getConfiguredPipIndexes();
    const primary = this.getPrimaryIndex();
    return [primary, ...indexes.filter((index) => index.preset !== primary.preset)];
  }

  private runPython(
    args: string[],
    signal?: AbortSignal,
    onOutput?: PythonOutputHandler,
    extraEnv?: Record<string, string>,
  ): Promise<string[]> {
    if (args.includes("-I")) args = ["-X", "utf8", ...args];
    if (onOutput) {
      return this.runPythonStreaming(args, signal, onOutput, extraEnv);
    }

    return new Promise((resolve, reject) => {
      execFile(
        this.getPythonPath(),
        args,
        {
          cwd: this.paths.installRoot,
          timeout: PIP_TIMEOUT_MS,
          windowsHide: true,
          maxBuffer: 8 * 1024 * 1024,
          signal,
          env: this.buildPythonProcessEnv(extraEnv),
        },
        (error, stdout, stderr) => {
          const output = splitOutput(`${stdout}${stderr}`);
          if (error) {
            reject(new Error(output.join("\n") || toDetail(error)));
            return;
          }

          resolve(output);
        },
      );
    });
  }

  private runPythonStreaming(
    args: string[],
    signal: AbortSignal | undefined,
    onOutput: PythonOutputHandler,
    extraEnv?: Record<string, string>,
    timeoutMs = PIP_TIMEOUT_MS,
  ): Promise<string[]> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(new Error("Python dependency install was cancelled")); return; }
      const output: string[] = [];
      const child = spawn(this.getPythonPath(), args, {
        cwd: this.paths.installRoot,
        windowsHide: true,
        env: this.buildPythonProcessEnv(extraEnv),
      });
      let termination: Promise<void> | undefined;
      const stopChild = (): void => {
        if (termination) return;
        if (process.platform === "win32" && child.pid) {
          termination = new Promise((resolve) => {
            execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }, (error) => {
              if (error && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
              resolve();
            });
          });
        } else child.kill("SIGKILL");
      };
      signal?.addEventListener("abort", stopChild, { once: true });
      this.startupUpgradeChild = child;
      let settled = false;
      let processError: Error | undefined;
      let timeoutError: Error | undefined;
      let stdoutBuffer = "";
      let stderrBuffer = "";
      let lastDownloadProgressAt = 0;
      const timeout = setTimeout(() => {
        timeoutError = new Error(`Python command timed out after ${Math.round(timeoutMs / 1000)}s`);
        stopChild();
        // Wait for close before rejecting so fallback/cleanup cannot race Python.
      }, timeoutMs);

      const emitLine = (line: string): void => {
        let normalized = line.trimEnd();
        if (!normalized) {
          return;
        }
        // pip's raw progress reports bytes and uses zero for an unknown total.
        const progress = /^Progress (\d+) of (\d+)$/u.exec(normalized.trimStart());
        if (progress) {
          const received = Number(progress[1]);
          const total = Number(progress[2]);
          const now = Date.now();
          if (received !== 0 && received !== total && now - lastDownloadProgressAt < 3000) return;
          lastDownloadProgressAt = now;
          const formatSize = (bytes: number) => bytes < 1_000_000
            ? `${(bytes / 1000).toFixed(1)} kB`
            : `${(bytes / 1_000_000).toFixed(1)} MB`;
          normalized = total > 0
            ? `下载进度 ${formatSize(received)} / ${formatSize(total)}（${Math.min(100, Math.floor(received / total * 100))}%）`
            : `已下载 ${formatSize(received)}`;
        }
        output.push(normalized);
        onOutput(normalized);
      };

      const collect = (chunk: Buffer, stream: "stdout" | "stderr"): void => {
        const current = stream === "stdout" ? stdoutBuffer : stderrBuffer;
        const parts = `${current}${chunk.toString("utf8")}`.replace(/\r(?!\n)/gu, "\n").split(/\n/u);
        const nextBuffer = parts.pop() ?? "";
        for (const part of parts) {
          emitLine(part);
          if (/Installing collected packages/iu.test(part)) {
            emitLine("pip 正在写入包文件，这一步可能暂时没有输出。 / pip is writing package files; this step can be quiet for a while");
          }
        }
        if (stream === "stdout") {
          stdoutBuffer = nextBuffer;
        } else {
          stderrBuffer = nextBuffer;
        }
      };

      const flush = (): void => {
        emitLine(stdoutBuffer);
        emitLine(stderrBuffer);
        stdoutBuffer = "";
        stderrBuffer = "";
      };

      const finish = (error?: Error): void => {
        if (settled) {
          return;
        }
        settled = true;
        signal?.removeEventListener("abort", stopChild);
        if (this.startupUpgradeChild === child) {
          this.startupUpgradeChild = undefined;
        }
        clearTimeout(timeout);
        flush();
        if (error) {
          reject(error);
          return;
        }
        resolve(output);
      };

      child.stdout?.on("data", (chunk: Buffer) => collect(chunk, "stdout"));
      child.stderr?.on("data", (chunk: Buffer) => collect(chunk, "stderr"));
      child.on("error", (error) => {
        processError = error;
        if (!child.pid) finish(error);
      });
      child.on("close", async (code, signalName) => {
        // taskkill /T must also finish terminating installer subprocesses.
        clearTimeout(timeout);
        await termination;
        flush();
        if (signal?.aborted) { finish(new Error("Python dependency install was cancelled")); return; }
        if (timeoutError) { finish(new Error([timeoutError.message, ...output].join("\n"))); return; }
        if (processError) { finish(processError); return; }
        if (code === 0) {
          finish();
          return;
        }

        const detail = output.join("\n") || `Python command exited with code ${code ?? "null"} signal ${signalName ?? "null"}`;
        finish(new Error(detail));
      });
    });
  }

  private buildPythonProcessEnv(extraEnv?: Record<string, string>): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...extraEnv,
      PYTHONIOENCODING: "utf-8",
      PYTHONUTF8: "1",
      PYTHONNOUSERSITE: "1",
    };
    delete env.PYTHONHOME;
    delete env.PYTHONPATH;
    return env;
  }
}
