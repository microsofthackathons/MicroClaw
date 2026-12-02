import fs from "node:fs";
import path from "node:path";
import { prepareTodoRuntime, TODO_PLUGIN_ID } from "./todos/runtime";

export const INSTALLER_BUNDLED_PLUGINS_ARGUMENT = "--prepare-installer-bundled-plugins";
export const INSTALLER_BUNDLED_PLUGINS_RECEIPT = "MICROCLAW_INSTALLER_BUNDLED_PLUGINS ";

const TODO_DIRECTORY_PATTERN = new RegExp(`^${TODO_PLUGIN_ID}-([a-f0-9]{64})$`);

export interface PreparedBundledPluginReceipt {
  id: string;
  runtimeRoot: string;
  fingerprint: string;
  hostVersion: string;
}

export interface InstallerBundledPluginsReceipt {
  microclawTodos: PreparedBundledPluginReceipt;
}

export interface PrepareInstallerBundledPluginsOptions {
  todoPluginSource: string;
  stateDir: string;
  hostPackageDir: string;
}

function readHostVersion(hostPackageDir: string): string {
  const pkg = JSON.parse(fs.readFileSync(path.join(hostPackageDir, "package.json"), "utf8"));
  if (!pkg || typeof pkg.version !== "string" || !pkg.version) {
    throw new Error("OpenClaw host package version is unavailable");
  }
  return pkg.version;
}

export function prepareInstallerBundledPlugins(
  options: PrepareInstallerBundledPluginsOptions,
): InstallerBundledPluginsReceipt {
  const hostVersion = readHostVersion(options.hostPackageDir);
  const todoRuntimeRoot = prepareTodoRuntime(
    options.todoPluginSource,
    options.stateDir,
    options.hostPackageDir,
  );
  const todoMatch = TODO_DIRECTORY_PATTERN.exec(path.basename(todoRuntimeRoot));
  if (!todoMatch) {
    throw new Error("Prepared Todo plugin directory name is invalid");
  }

  return {
    microclawTodos: {
      id: TODO_PLUGIN_ID,
      runtimeRoot: todoRuntimeRoot,
      fingerprint: todoMatch[1],
      hostVersion,
    },
  };
}
