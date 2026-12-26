/**
 * Autonomy / Permission-Mode Validation & Remote Full-Auto Gate (BOFF-25846)
 *
 * Centralizes:
 *  1. Strict validation of `permissionMode` values against the provider's
 *     declared `supportedPermissionModes` (never silently downgrading `plan`
 *     to unrestricted execution).
 *  2. Remote `fullAuto` enforcement via `HostServices.denyNonLocalMutation`
 *     (fail-closed when absent on older agents unless explicitly opted in).
 */

import type {
  AIProviderCapabilities,
  PermissionMode,
  ProviderMode,
} from "../provider.js";

export const VALID_PERMISSION_MODES: readonly PermissionMode[] = [
  "plan",
  "acceptEdits",
  "fullAuto",
];

/** Primary operator opt-in env var for remote Full Auto execution. */
export const REMOTE_FULL_AUTO_ENV = "VIBE_ALLOW_REMOTE_FULL_AUTO";

/** Compatibility env var matching vibecontrols-agent Phase 1 naming. */
export const REMOTE_FULL_AUTO_COMPAT_ENV =
  "VIBECONTROLS_ALLOW_REMOTE_AI_FULL_AUTO";

export interface PermissionAwareProvider {
  getMode?: () => ProviderMode;
  getSupportedModes?: () => ProviderMode[];
  getCapabilities?: () => AIProviderCapabilities;
  getSupportedPermissionModes?: (mode?: ProviderMode) => PermissionMode[];
}

export interface RemoteGateHostServices {
  denyNonLocalMutation?: (envOverride: string) => Promise<string | null>;
  getConfig?: (key: string) => Promise<string | undefined>;
  audit?: { emit(event: string, payload?: Record<string, unknown>): void };
}

function isTruthy(value: string | undefined): boolean {
  if (!value) return false;
  return ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
}

export function isValidPermissionMode(value: unknown): value is PermissionMode {
  return (
    typeof value === "string" &&
    (VALID_PERMISSION_MODES as readonly string[]).includes(value)
  );
}

export function normalizeSupportedPermissionModes(
  modes: unknown,
): PermissionMode[] {
  if (!Array.isArray(modes)) return [];
  const unique = new Set<PermissionMode>();
  for (const m of modes) {
    if (isValidPermissionMode(m)) unique.add(m);
  }
  return [...unique];
}

/**
 * Resolve the list of permission modes genuinely enforced by `provider` in
 * `execMode`. Fail-closed: if a provider does not declare any supported
 * permission modes, returns `[]` so callers cannot assume read-only `plan`
 * enforcement on an outdated or chat-only plugin.
 */
export function resolveProviderSupportedPermissionModes(
  provider: PermissionAwareProvider | undefined,
  execMode?: ProviderMode,
): PermissionMode[] {
  if (!provider) return [];

  if (typeof provider.getSupportedPermissionModes === "function") {
    return normalizeSupportedPermissionModes(
      provider.getSupportedPermissionModes(execMode),
    );
  }

  if (typeof provider.getCapabilities === "function") {
    const activeMode = provider.getMode?.();
    if (!execMode || !activeMode || execMode === activeMode) {
      const caps = provider.getCapabilities();
      if (caps && Array.isArray(caps.supportedPermissionModes)) {
        return normalizeSupportedPermissionModes(caps.supportedPermissionModes);
      }
    }
  }

  return [];
}

/**
 * Validate `permissionMode` against the provider's declared enforcement set.
 * Never silently downgrades `plan` or accepts unknown mode values.
 */
export function validatePermissionModeForProvider(opts: {
  permissionMode: unknown;
  provider: PermissionAwareProvider | undefined;
  agentType: string;
  execMode: ProviderMode;
  /**
   * When true (POST /sessions creation), tolerates the legacy default
   * `permissionMode: "acceptEdits"` sent by NewSessionDialog when creating a
   * chat-only SDK session (stripping it so the session does not claim
   * enforcement). `plan` and `fullAuto` are NEVER tolerated when unsupported.
   */
  allowSdkDefaultAcceptEdits?: boolean;
}):
  | { ok: true; mode?: PermissionMode }
  | {
      ok: false;
      status: 400;
      error: string;
      supportedPermissionModes: PermissionMode[];
    } {
  const {
    permissionMode,
    provider,
    agentType,
    execMode,
    allowSdkDefaultAcceptEdits,
  } = opts;

  if (permissionMode === undefined) {
    return { ok: true };
  }

  const supported = resolveProviderSupportedPermissionModes(provider, execMode);

  if (!isValidPermissionMode(permissionMode)) {
    return {
      ok: false,
      status: 400,
      error: `Invalid permissionMode '${String(permissionMode)}'. Must be one of: ${VALID_PERMISSION_MODES.join(", ")}.`,
      supportedPermissionModes: supported,
    };
  }

  if (supported.includes(permissionMode)) {
    return { ok: true, mode: permissionMode };
  }

  if (
    allowSdkDefaultAcceptEdits &&
    permissionMode === "acceptEdits" &&
    execMode === "sdk" &&
    supported.length === 0
  ) {
    return { ok: true, mode: undefined };
  }

  const supportedDesc =
    supported.length > 0 ? supported.join(", ") : "none (chat-only)";
  return {
    ok: false,
    status: 400,
    error: `Provider '${agentType}' does not support permissionMode '${permissionMode}' in '${execMode}' mode. Supported permission modes: ${supportedDesc}.`,
    supportedPermissionModes: supported,
  };
}

/**
 * Enforce the host-evaluated local-only mutation gate for `fullAuto`.
 *
 * Returns `null` when allowed (local loopback request, or operator explicitly
 * enabled `VIBE_ALLOW_REMOTE_FULL_AUTO=true` / `VIBECONTROLS_ALLOW_REMOTE_AI_FULL_AUTO=true`
 * via env or persisted agent security config), or a human-readable denial
 * reason string otherwise (caller must return HTTP 403).
 *
 * Fail-closed when `hostServices.denyNonLocalMutation` is absent (older agent)
 * or throws an error — never trusts spoofable request headers.
 */
export async function checkRemoteFullAutoGate(
  hostServices?: RemoteGateHostServices | null,
): Promise<string | null> {
  if (typeof hostServices?.denyNonLocalMutation === "function") {
    try {
      const primaryDenied =
        await hostServices.denyNonLocalMutation(REMOTE_FULL_AUTO_ENV);
      if (primaryDenied === null) return null;

      const compatDenied = await hostServices.denyNonLocalMutation(
        REMOTE_FULL_AUTO_COMPAT_ENV,
      );
      if (compatDenied === null) return null;

      return primaryDenied;
    } catch {
      return `Full Auto mode is local-only by default (host locality check failed). Set ${REMOTE_FULL_AUTO_ENV}=true to allow remote Full Auto.`;
    }
  }

  // Older agent without HostServices.denyNonLocalMutation — fail closed unless
  // operator explicitly opted in via env var or persisted security config.
  if (
    isTruthy(process.env[REMOTE_FULL_AUTO_ENV]) ||
    isTruthy(process.env[REMOTE_FULL_AUTO_COMPAT_ENV])
  ) {
    return null;
  }

  if (typeof hostServices?.getConfig === "function") {
    try {
      const primaryCfg = await hostServices.getConfig(
        `security:${REMOTE_FULL_AUTO_ENV.toLowerCase()}`,
      );
      if (isTruthy(primaryCfg)) return null;
      const compatCfg = await hostServices.getConfig(
        `security:${REMOTE_FULL_AUTO_COMPAT_ENV.toLowerCase()}`,
      );
      if (isTruthy(compatCfg)) return null;
    } catch {
      // Fail closed on config read errors.
    }
  }

  return `Full Auto mode is local-only by default and this agent does not expose host locality verification. Set ${REMOTE_FULL_AUTO_ENV}=true to allow remote Full Auto, or upgrade vibecontrols-agent.`;
}

/** Opt-in for `run` steps of `.vibe-worktree-setup` from a remote caller. */
export const LANE_SETUP_COMMANDS_ENV = "VIBE_ALLOW_LANE_SETUP_COMMANDS";

/**
 * Whether the `run` steps of a repository's `.vibe-worktree-setup` may run
 * for the current request (BOFF-23750). Commands are code execution on the
 * agent machine, so they follow the same rule as Full Auto: allowed for a
 * local caller, where the operator set `VIBE_ALLOW_LANE_SETUP_COMMANDS=1`
 * (env or persisted security config), or where remote Full Auto is allowed.
 * Fails closed on any error. Links and copies are not affected.
 */
export async function laneSetupCommandsAllowed(
  hostServices?: RemoteGateHostServices | null,
): Promise<boolean> {
  if (typeof hostServices?.denyNonLocalMutation === "function") {
    try {
      const denied = await hostServices.denyNonLocalMutation(
        LANE_SETUP_COMMANDS_ENV,
      );
      if (denied === null) return true;
    } catch {
      // Fall through to the explicit opt-ins below.
    }
  }
  if (isTruthy(process.env[LANE_SETUP_COMMANDS_ENV])) return true;
  if (typeof hostServices?.getConfig === "function") {
    try {
      const cfg = await hostServices.getConfig(
        `security:${LANE_SETUP_COMMANDS_ENV.toLowerCase()}`,
      );
      if (isTruthy(cfg)) return true;
    } catch {
      return false;
    }
  }
  return (await checkRemoteFullAutoGate(hostServices)) === null;
}
