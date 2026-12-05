import type { DesktopSnapshot } from "../../shared/contracts";

interface LoginItemApp {
  isPackaged: boolean;
  getLoginItemSettings(options: { path: string }): { openAtLogin: boolean; executableWillLaunchAtLogin?: boolean };
  setLoginItemSettings(options: { openAtLogin: boolean; path: string }): void;
}

export function readOpenAtLogin(app: LoginItemApp, platform = process.platform): boolean | undefined {
  if (!app.isPackaged || !["win32", "darwin"].includes(platform)) return undefined;
  const state = app.getLoginItemSettings({ path: process.execPath });
  return state.openAtLogin && state.executableWillLaunchAtLogin !== false;
}

export function saveOpenAtLogin(app: LoginItemApp, enabled: boolean, platform = process.platform): void {
  if (readOpenAtLogin(app, platform) === undefined) {
    if (enabled) throw new Error("登录后自动启动仅支持 Windows 和 macOS 正式安装版");
    return;
  }
  app.setLoginItemSettings({ openAtLogin: enabled, path: process.execPath });
  if (readOpenAtLogin(app, platform) !== enabled) throw new Error("系统未应用登录启动设置，请检查系统启动项是否被禁用");
}

type StartupSnapshot = Pick<DesktopSnapshot, "initState" | "services" | "runtimeOperation" | "serviceStartupSettings">;
type HostStartupSnapshot = StartupSnapshot & Pick<DesktopSnapshot, "startupAgreement">;

/** One attempt per launcher session. A manual service operation takes precedence. */
export class LauncherAutoStart {
  private pending: boolean;

  constructor(enabledAtLaunch: boolean, private readonly start: () => Promise<unknown>, private readonly onError: (error: unknown) => void) {
    this.pending = enabledAtLaunch;
  }

  cancel(): void { this.pending = false; }

  consider(snapshot: StartupSnapshot): void {
    if (!this.pending) return;
    if (!snapshot.serviceStartupSettings.autoStartServices || snapshot.services.some((service) =>
      service.managed || ["starting", "running", "stopping"].includes(service.status))) {
      this.cancel();
      return;
    }
    const init = snapshot.initState;
    const configured = init.qqProtocol === "official" ? init.qqOfficialConfigured : init.messagePlatformConfigured;
    if (snapshot.runtimeOperation || !init.isReady || !configured) return;
    this.cancel();
    void Promise.resolve().then(this.start).catch(this.onError);
  }
}

/** Choose how to launch only after probing the installed Core. */
export class LauncherStartupCoordinator {
  private pending = true;
  private checking = false;
  private latest?: HostStartupSnapshot;
  private lastError?: string;

  constructor(
    private readonly legacy: Pick<LauncherAutoStart, "cancel" | "consider">,
    private readonly detect: () => Promise<"host" | "legacy" | undefined>,
    private readonly startHost: () => Promise<unknown>,
    private readonly onError: (message: string) => void,
  ) {}

  cancel(): void {
    this.pending = false;
    this.legacy.cancel();
  }

  consider(snapshot: HostStartupSnapshot): void {
    this.latest = snapshot;
    if (!this.pending || this.checking || !this.isReady(snapshot)) return;
    this.checking = true;
    void Promise.resolve().then(this.detect).then(async (mode) => {
      if (!this.pending || !this.latest || !this.isReady(this.latest)) return;
      this.lastError = undefined;
      if (mode === "legacy") {
        this.legacy.consider(this.latest);
      } else if (mode === "host") {
        this.cancel();
        const host = this.latest.services.find((service) => service.id === "maibot");
        if (!host?.managed && host?.status !== "starting") await this.startHost();
      }
    }).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      if (this.lastError === message) return;
      this.lastError = message;
      this.onError(message);
    }).finally(() => { this.checking = false; });
  }

  private isReady(snapshot: HostStartupSnapshot): boolean {
    return snapshot.startupAgreement.isDismissed && !snapshot.runtimeOperation &&
      !snapshot.initState.checks.some((check) => check.status === "error" &&
        !check.id.startsWith("napcat-") && check.id !== "snowluma-entry");
  }
}
