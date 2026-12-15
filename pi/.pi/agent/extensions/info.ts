import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, relative, resolve } from "node:path";

type PackageManifest = {
  name?: string;
  pi?: { extensions?: string[] };
};

type PackageEntry = string | { source: string; autoload?: boolean; extensions?: string[] };

type Settings = {
  packages?: PackageEntry[];
  extensions?: string[];
};

function resolveAgentDirectory(): string {
  const configured = process.env.PI_CODING_AGENT_DIR?.trim();
  if (!configured) return join(homedir(), ".pi", "agent");
  if (configured === "~") return homedir();
  if (configured.startsWith("~/")) return join(homedir(), configured.slice(2));
  return resolve(configured);
}

const agentDirectory = resolveAgentDirectory();

function displayPath(path: string): string {
  const home = homedir();
  if (path === home) return "~";
  return path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

function readJson<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}

function files(directory: string, suffix: string): string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(suffix))
    .map((entry) => join(directory, entry.name));
}

function contextFiles(cwd: string): string[] {
  const paths: string[] = [];
  const global = join(agentDirectory, "AGENTS.md");
  if (existsSync(global)) paths.push(displayPath(global));

  for (let directory = resolve(cwd); ; directory = resolve(directory, "..")) {
    for (const name of ["AGENTS.md", "CLAUDE.md"]) {
      const path = join(directory, name);
      if (existsSync(path)) paths.push(relative(cwd, path) || name);
    }
    if (directory === resolve(directory, "..")) break;
  }

  return paths.sort();
}

function extensionNames(): string[] {
  const settings = readJson<Settings>(join(agentDirectory, "settings.json"));
  const excluded = new Set(
    (settings?.extensions ?? [])
      .filter((entry) => entry.startsWith("-"))
      .map((entry) => resolve(agentDirectory, entry.slice(1))),
  );

  const names: string[] = [];
  const extensionsDir = join(agentDirectory, "extensions");
  if (existsSync(extensionsDir)) {
    for (const entry of readdirSync(extensionsDir, { withFileTypes: true })) {
      const fullPath = join(extensionsDir, entry.name);
      if (entry.isFile() && entry.name.endsWith(".ts")) {
        if (!excluded.has(resolve(fullPath))) names.push(entry.name);
        continue;
      }
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const manifest = readJson<PackageManifest>(join(fullPath, "package.json"));
      if (manifest?.pi?.extensions?.length) {
        for (const ext of manifest.pi.extensions) {
          const resolved = resolve(fullPath, ext);
          if (!excluded.has(resolved)) {
            names.push(`${entry.name}/${ext.replace(/^\.\//, "")}`);
          }
        }
      } else {
        const indexTs = join(fullPath, "index.ts");
        if (existsSync(indexTs) && !excluded.has(resolve(indexTs))) {
          names.push(`${entry.name}/index.ts`);
        }
      }
    }
  }

  for (const pkg of settings?.packages ?? []) {
    const source = typeof pkg === "string" ? pkg : pkg.source;
    const packageDirectory = source.startsWith("npm:")
      ? join(agentDirectory, "npm", "node_modules", source.slice(4))
      : resolve(agentDirectory, source);
    const manifest = readJson<PackageManifest>(join(packageDirectory, "package.json"));
    if (!manifest?.name) continue;

    for (const extension of manifest.pi?.extensions ?? []) {
      const name = extension.replace(/^\.\//, "");
      if (excluded.has(resolve(packageDirectory, extension))) continue;
      names.push(source.startsWith("npm:") ? `${manifest.name}:${basename(name)}` : `${manifest.name}/${name}`);
    }
  }

  return names.sort();
}

function themeNames(): string[] {
  return files(join(agentDirectory, "themes"), ".json")
    .map((path) => readJson<{ name?: string }>(path)?.name)
    .filter((name): name is string => Boolean(name))
    .sort();
}

export default function (pi: ExtensionAPI) {
  pi.registerCommand("info", {
    description: "Show loaded Pi resources",
    handler: async (_args, ctx) => {
      const commands = pi.getCommands();
      const prompts = commands
        .filter((command) => command.source === "prompt")
        .map((command) => `/${command.name}`)
        .sort();
      const skills = commands
        .filter((command) => command.source === "skill")
        .map((command) => `/${command.name}`)
        .sort();
      const resources: Array<[string, string[]]> = [
        ["Context", contextFiles(ctx.cwd)],
        ["Prompts", prompts],
        ["Skills", skills],
        ["Extensions", extensionNames()],
        ["Themes", themeNames()],
      ];
      const sections = resources
        .filter(([, entries]) => entries.length > 0)
        .map(([name, entries]) => `[${name}]\n${entries.map((entry) => `    ${entry}`).join("\n")}`);

      ctx.ui.notify(sections.join("\n\n"), "info");
    },
  });
}
