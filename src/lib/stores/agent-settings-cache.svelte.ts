/**
 * Lightweight cache of per-agent settings needed by sidebar components.
 * Avoids threading agentSettings through 3+ component layers.
 * Loaded on startup; updated with the result of each updateAgentSettings call.
 */
import type { AgentSettings } from "$lib/types";
import * as api from "$lib/api";
import { dbgWarn } from "$lib/utils/debug";

type AgentPreferences = Pick<AgentSettings, "model" | "effort" | "no_session_persistence">;
const _cache = $state<Record<string, AgentPreferences>>({});
let _loaded = $state(false);
let _loading = false;

export function getNoSessionPersistence(agent: string): boolean {
  return !_loaded || (_cache[agent]?.no_session_persistence ?? false);
}

export function getAgentPreferences(agent: string): AgentPreferences | undefined {
  return _cache[agent];
}

export function cacheAgentSettings(agent: string, settings: AgentSettings): void {
  const { model, effort, no_session_persistence } = settings;
  _cache[agent] = { model, effort, no_session_persistence };
}

/** Whether the cache has been loaded at least once. */
export function isAgentSettingsCacheLoaded(): boolean {
  return _loaded;
}

/** Load/refresh agent settings cache for known agents. */
export async function loadAgentSettingsCache(): Promise<void> {
  if (_loading) return;
  _loading = true;
  try {
    await Promise.all(
      ["claude", "codex"].map(async (agent) => {
        const previous = _cache[agent];
        const settings = await api.getAgentSettings(agent).catch(() => null);
        if (settings && _cache[agent] === previous) cacheAgentSettings(agent, settings);
      }),
    );
    _loaded = true;
  } catch (e) {
    dbgWarn("agent-settings-cache", "load failed", e);
  } finally {
    _loading = false;
  }
}
