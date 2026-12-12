/**
 * CLI Update Registry — tracks update status for external CLI tools.
 *
 * Covers Claude Code, Codex, MiMo, and CC-Switch. The registry exposes a
 * `installOrUpdate` action that hands the heavy lifting off to the backend
 * (`run_cli_update`), which runs the canonical installer/upgrade command per
 * tool (npm global install for npm-distributed tools, `brew upgrade --cask`
 * for Homebrew-cask tools on macOS). Fallback strategies (`official_installer`,
 * `repo_guided`) remain for platforms / tools without a one-click path.
 */
import { dbg, dbgWarn } from "$lib/utils/debug";
import * as api from "$lib/api";
import { compareCliVersions, normalizeCliVersion } from "$lib/utils/cli-version";
import { t } from "$lib/i18n/index.svelte";
import { loadCliInfo } from "./cli-info.svelte";

export type CliUpdateStrategy =
  | "npm_global" // backend runs `npm install -g <pkg>` — Claude Code / Codex / MiMo
  | "homebrew_cask" // backend runs `brew upgrade --cask <cask>` on macOS — CC-Switch
  | "native_update" // legacy: tool exposes its own `update` subcommand
  | "official_installer" // user downloads from official site (no auto path)
  | "repo_guided"; // repo-specific install steps (no auto path)

export type CliUpdateStatus =
  | "unknown"
  | "not_installed"
  | "checking"
  | "installed"
  | "up_to_date"
  | "update_available"
  | "installing"
  | "install_done"
  | "install_failed"
  | "error";

export interface CliToolEntry {
  id: string;
  name: string;
  strategy: CliUpdateStrategy;
  installedVersion: string | null;
  latestVersion: string | null;
  status: CliUpdateStatus;
  error: string | null;
  found?: boolean;
  checkedAt?: number;
  docsUrl: string;
  updateCommand?: string; // shown in UI when no auto-update path is available
  /** How the tool is currently installed (e.g. "brew_cask", "dmg", "npm",
   *  "unknown"). Populated by the multi-source detect backend. Surfaced
   *  in the UI as a small "via Spotlight" / "via Homebrew" label so users
   *  can see why we picked the update method we did. */
  installMethod?: string;
  installPath?: string;
}

const STORAGE_KEY = "ocv:cli-update-registry";

const CLI_TOOLS: Omit<CliToolEntry, "installedVersion" | "latestVersion" | "status" | "error">[] = [
  {
    id: "claude-code",
    name: "Claude Code",
    strategy: "npm_global",
    docsUrl: "https://docs.anthropic.com/en/docs/claude-code",
  },
  {
    id: "codex",
    name: "Codex CLI",
    strategy: "npm_global",
    docsUrl: "https://github.com/openai/codex",
  },
  {
    id: "mimo",
    name: "MiMo Code",
    strategy: "npm_global",
    docsUrl: "https://github.com/XiaomiMiMo/MiMo-Code",
  },
  {
    id: "ccswitch",
    name: "CC Switch",
    strategy: "homebrew_cask",
    docsUrl: "https://github.com/farion1231/cc-switch",
  },
];

function createDefaultEntries(): CliToolEntry[] {
  return CLI_TOOLS.map((t) => ({
    ...t,
    installedVersion: null,
    latestVersion: null,
    status: "unknown" as CliUpdateStatus,
    error: null,
  }));
}

export class CliUpdateRegistry {
  private _entries = $state<CliToolEntry[]>(createDefaultEntries());
  private checks = new Map<string, Promise<void>>();
  private installs = new Map<string, Promise<api.UpdateCliResult>>();
  private cacheLoaded = false;
  private updating = $state(false);
  private generation = 0;

  get entries(): CliToolEntry[] {
    return this._entries;
  }
  get isChecking(): boolean {
    return this._entries.some((e) => e.status === "checking");
  }
  get isInstalling(): boolean {
    return this.updating;
  }
  getEntry(id: string): CliToolEntry | undefined {
    return this._entries.find((e) => e.id === id);
  }

  loadCache(): void {
    if (this.cacheLoaded) return;
    this.cacheLoaded = true;
    try {
      const cached: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null");
      if (!Array.isArray(cached)) return;
      this._entries = this._entries.map((entry) => {
        const saved = cached.find((c) => c && c.id === entry.id);
        if (!saved) return entry;
        // Cached versions are hints, never evidence that a check/update is still running.
        const installedVersion = normalizeCliVersion(saved.installedVersion);
        return { ...entry, installedVersion, status: installedVersion ? "installed" : "unknown" };
      });
    } catch {
      /* optional cache */
    }
  }

  private save(): void {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this._entries));
    } catch {
      /* optional cache */
    }
  }

  async checkTool(id: string): Promise<void> {
    const install = this.installs.get(id);
    if (install) {
      await install.catch(() => undefined);
      return;
    }
    const existing = this.checks.get(id);
    if (existing) return existing;
    const promise = this.check(id, this.generation);
    this.checks.set(id, promise);
    try {
      await promise;
    } finally {
      if (this.checks.get(id) === promise) this.checks.delete(id);
    }
  }

  private async check(id: string, generation: number): Promise<void> {
    const idx = this._entries.findIndex((e) => e.id === id);
    if (idx < 0) return;
    this._entries[idx] = { ...this._entries[idx], status: "checking", error: null };
    try {
      const info = await api.detectCliTool(id);
      if (generation !== this.generation) return;
      const installedVersion = normalizeCliVersion(info.version);
      const latestVersion = normalizeCliVersion(info.latest_version);
      const comparison = compareCliVersions(installedVersion, latestVersion);
      const strategy =
        info.install_method === "native"
          ? "native_update"
          : info.install_method === "brew_cask"
            ? "homebrew_cask"
            : info.install_method === "npm" || !info.found
              ? "npm_global"
              : id === "ccswitch"
                ? "homebrew_cask"
                : "official_installer";
      this._entries[idx] = {
        ...this._entries[idx],
        found: info.found,
        installedVersion,
        latestVersion,
        installMethod: info.install_method,
        installPath: info.install_path ?? undefined,
        strategy,
        checkedAt: Date.now(),
        error: info.check_error || null,
        status: !info.found
          ? "not_installed"
          : !installedVersion
            ? "error"
            : comparison === null
              ? "installed"
              : comparison < 0
                ? "update_available"
                : "up_to_date",
      };
      if (info.found && !installedVersion && !info.check_error)
        this._entries[idx].error = t("updateCenter_versionUnreadable");
    } catch (error) {
      if (generation !== this.generation) return;
      this._entries[idx] = {
        ...this._entries[idx],
        status: "error",
        error: String(error),
        checkedAt: Date.now(),
      };
      dbgWarn("cli-update-registry", "check failed", { id, error });
    }
    this.save();
  }

  installOrUpdate(id: string): Promise<api.UpdateCliResult> {
    const existing = this.installs.get(id);
    if (existing) return existing;
    if (this.isInstalling) return Promise.reject(new Error(t("updateCenter_otherUpdateRunning")));
    this.updating = true;
    const generation = this.generation;
    const promise = this.install(id, generation);
    this.installs.set(id, promise);
    void promise
      .finally(() => {
        if (this.installs.get(id) === promise) {
          this.installs.delete(id);
          this.updating = false;
        }
      })
      .catch(() => {});
    return promise;
  }

  private async install(id: string, generation: number): Promise<api.UpdateCliResult> {
    await this.checks.get(id);
    if (generation !== this.generation) throw new Error("CLI registry reset");
    const idx = this._entries.findIndex((e) => e.id === id);
    if (idx < 0) throw new Error(`Unknown tool: ${id}`);
    if (!this.canAutoUpdate(id)) throw new Error(t("updateCenter_guidanceInstaller"));
    const previousVersion = this._entries[idx].installedVersion;
    this._entries[idx] = { ...this._entries[idx], status: "installing", error: null };
    try {
      let result = await api.runCliUpdate(id);
      if (generation !== this.generation) return result;
      if (result.success) {
        // Await a fresh probe; a stale pre-update check cannot overwrite this result.
        await this.check(id, generation);
        if (generation !== this.generation) return result;
        const current = this._entries[idx];
        if (
          !current.found ||
          !current.installedVersion ||
          current.status === "error" ||
          (current.status === "update_available" && current.installedVersion === previousVersion)
        ) {
          result = { ...result, success: false, stderr: t("updateCenter_updateNotVerified") };
        }
      }
      if (result.success && (id === "codex" || id === "claude-code")) {
        void loadCliInfo(true, id === "codex" ? "codex" : "claude");
      }
      if (!result.success)
        this._entries[idx] = {
          ...this._entries[idx],
          status: "install_failed",
          error: result.stderr || result.stdout || t("updateCenter_installFailed"),
        };
      this.save();
      dbg("cli-update-registry", "updated", { id, success: result.success });
      return result;
    } catch (error) {
      if (generation === this.generation) {
        this._entries[idx] = {
          ...this._entries[idx],
          status: "install_failed",
          error: String(error),
        };
        this.save();
      }
      throw error;
    }
  }

  canAutoUpdate(id: string): boolean {
    const entry = this.getEntry(id);
    return !!entry && ["npm_global", "homebrew_cask", "native_update"].includes(entry.strategy);
  }

  async checkAll(onlyStale = false): Promise<void> {
    await Promise.allSettled(
      this._entries
        .filter((e) => !onlyStale || !e.checkedAt || Date.now() - e.checkedAt >= 15 * 60_000)
        .map((e) => this.checkTool(e.id)),
    );
  }

  reset(): void {
    this.generation++;
    this._entries = createDefaultEntries();
    this.checks.clear();
    this.installs.clear();
    this.cacheLoaded = false;
    this.updating = false;
  }
}

export function createCliUpdateRegistry(): CliUpdateRegistry {
  return new CliUpdateRegistry();
}

export const cliUpdateRegistry = new CliUpdateRegistry();
