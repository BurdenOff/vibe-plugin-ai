/**
 * Make `--json` and `--plain` work in every position for `vibe ai ...`
 * (BOFF-35902).
 *
 * The agent's root `vibe` command declares global `--json` and `--plain`
 * options. Commander recognises program options before and after a
 * subcommand, so in `vibe ai list --json` the root command takes the flag
 * and the subcommand's own `--json` option stays unset. The subcommand then
 * printed its human text. This hook copies a global output flag that is set
 * on an ancestor command onto the command that runs, when that command
 * declares the same option and the user did not set it there.
 */

import type { Command } from "commander";

/** The output flags shared by the agent's root command and our commands. */
export const GLOBAL_OUTPUT_FLAGS = ["json", "plain"] as const;

function declaresOption(command: Command, key: string): boolean {
  return command.options.some((option) => option.attributeName() === key);
}

function inheritedFlag(command: Command, key: string): boolean {
  for (let parent = command.parent; parent; parent = parent.parent) {
    if (parent.getOptionValue(key) === true) return true;
  }
  return false;
}

/**
 * Copy a global `--json` / `--plain` flag onto `command`. Returns the names
 * of the flags that were copied (for tests and debugging).
 */
export function applyGlobalOutputFlags(command: Command): string[] {
  const applied: string[] = [];
  for (const key of GLOBAL_OUTPUT_FLAGS) {
    if (!declaresOption(command, key)) continue;
    if (command.getOptionValue(key) !== undefined) continue;
    if (!inheritedFlag(command, key)) continue;
    command.setOptionValueWithSource(key, true, "cli");
    applied.push(key);
  }
  return applied;
}

/**
 * Register the copy as a `preAction` hook on a command group. Commander runs
 * the hooks of every ancestor before a subcommand's action, so one hook on
 * `vibe ai` covers all of its subcommands, nested ones included.
 */
export function inheritGlobalOutputFlags(group: Command): void {
  group.hook("preAction", (_hookedCommand, actionCommand) => {
    applyGlobalOutputFlags(actionCommand);
  });
}
