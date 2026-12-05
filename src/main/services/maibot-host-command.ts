import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { MaiBotInstanceStatus, RuntimePaths } from "../../shared/contracts";
import { isMaiBotPackageMode, readMaiBotDeployment } from "./maibot-deployment-state";

const execute = promisify(execFile);
type LaunchMode = "host" | "legacy";
type BotAction = "start" | "stop" | "restart";

function parseInstance(value: unknown): MaiBotInstanceStatus {
  const row = value as { bot_id?: unknown; name?: unknown; status?: unknown; started_at?: unknown; error?: unknown };
  if (typeof row?.bot_id !== "string" || typeof row.name !== "string" || typeof row.status !== "string") {
    throw new Error("MaiBot 宿主返回了无效的实例状态");
  }
  const status = row.status === "migrating" ? "starting" : row.status === "exited" ? "stopped"
    : row.status === "failed" || row.status === "crash_loop" ? "error" : row.status;
  if (status !== "stopped" && status !== "starting" && status !== "running" && status !== "stopping" && status !== "error") {
    throw new Error(`MaiBot 宿主返回了未知的实例状态：${status}`);
  }
  const startedAt = typeof row.started_at === "string" ? Date.parse(row.started_at) : NaN;
  return {
    id: row.bot_id, name: row.name, status,
    startedAt: Number.isFinite(startedAt) ? startedAt : undefined,
    error: typeof row.error === "string" ? row.error : undefined,
  };
}

export class MaiBotHostCommand {
  private probe?: { key: string; result: Promise<LaunchMode> };

  constructor(private readonly paths: RuntimePaths, private readonly python: () => string) {}

  async detect(): Promise<LaunchMode | undefined> {
    const packaged = isMaiBotPackageMode(this.paths);
    const deployment = packaged ? readMaiBotDeployment(this.paths.maibotRoot) : undefined;
    if (packaged && !deployment) return undefined;
    const source = packaged ? undefined : statSync(join(this.paths.maibotRoot, "src", "cli", "tool.py"), { throwIfNoEntry: false });
    if (!packaged && !source?.isFile()) return "legacy";
    const python = this.python();
    const key = JSON.stringify([python, this.paths.maibotRoot, deployment?.generation, deployment?.packageVersion, source?.mtimeMs]);
    if (this.probe?.key === key) return this.probe.result;
    const result = this.run(["run", "--help"], 10_000).then((help): LaunchMode =>
      /(?:^|[\s\[])--host-only(?=\s|\]|,|$)/mu.test(help) ? "host" : "legacy",
    ).catch((error: NodeJS.ErrnoException & { stderr?: string }): LaunchMode => {
      const diagnostic = error.stderr ?? "";
      if (Number(error.code) === 2 && /(?:invalid choice: ['"]run['"]|no such command ['"]run['"]|unrecognized arguments: run\b)/iu.test(diagnostic)) {
        return "legacy";
      }
      throw error;
    });
    this.probe = { key, result };
    void result.catch(() => {
      if (this.probe?.result === result) this.probe = undefined;
    });
    return result;
  }

  launchCommand(): string[] {
    return [this.python(), ...this.cliArgs(), "run", "--host-only", "--directory", this.paths.maibotRoot];
  }

  async status(): Promise<MaiBotInstanceStatus[]> {
    const result: unknown = JSON.parse(await this.run(["host", "status", "--directory", this.paths.maibotRoot], 10_000));
    if (!Array.isArray(result)) throw new Error("MaiBot 宿主返回了无效的实例列表");
    return result.map(parseInstance);
  }

  async control(action: BotAction, botId: string): Promise<MaiBotInstanceStatus> {
    return parseInstance(JSON.parse(await this.run(
      ["host", action, "--directory", this.paths.maibotRoot, "--bot-id", botId],
      action === "stop" ? 125_000 : 1_805_000,
    )));
  }

  private cliArgs(): string[] {
    return [...(isMaiBotPackageMode(this.paths) ? ["-I"] : []), "-X", "utf8", "-m", "src.cli.tool"];
  }

  private async run(args: string[], timeout: number): Promise<string> {
    const { stdout } = await execute(this.python(), [...this.cliArgs(), ...args], {
      cwd: this.paths.maibotRoot, windowsHide: true, timeout,
    });
    return stdout;
  }
}
