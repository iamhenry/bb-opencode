export interface ImportProject {
  id: string;
  paths: string[];
}

export interface ImportEnvironmentDecision {
  projectId: string;
  environment: {
    type: "host";
    hostId: string;
    workspace: { type: "unmanaged"; path: string };
  };
}

export function normalizePath(path: string): string {
  const windows = /^[a-zA-Z]:[\\/]|^\\\\/.test(path);
  const normalized = windows ? path.replace(/\\/g, "/").toLowerCase() : path;
  return normalized.replace(/\/+$/, "") || "/";
}

/** Projects passed here must contain only paths on the selected host. */
export function matchImportProject(directory: string, projects: readonly ImportProject[]):
  | { kind: "none" } | { kind: "ambiguous" } | { kind: "match"; projectId: string } {
  if (!directory.trim()) return { kind: "none" };
  const target = normalizePath(directory);
  let best = -1;
  const matches = new Set<string>();
  for (const project of projects) {
    for (const path of project.paths) {
      if (!path.trim()) continue;
      const root = normalizePath(path);
      const prefix = root === "/" ? root : `${root}/`;
      if (target !== root && !target.startsWith(prefix)) continue;
      if (root.length > best) {
        best = root.length;
        matches.clear();
      }
      if (root.length === best) matches.add(project.id);
    }
  }
  if (matches.size === 0) return { kind: "none" };
  if (matches.size > 1) return { kind: "ambiguous" };
  return { kind: "match", projectId: matches.values().next().value! };
}

/** The chosen project is authoritative; always retain the session directory. */
export function resolveImportEnvironment(args: {
  directory: string;
  hostId: string;
  currentProjectId: string;
}): ImportEnvironmentDecision {
  if (!args.directory.trim()) throw new Error("OpenCode session has no directory");
  if (!args.currentProjectId.trim()) throw new Error("Select an existing project");
  return {
    projectId: args.currentProjectId,
    environment: {
      type: "host",
      hostId: args.hostId,
      workspace: { type: "unmanaged", path: args.directory },
    },
  };
}
