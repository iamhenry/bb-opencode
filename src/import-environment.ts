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
  return path.replace(/\/+$/, "") || "/";
}

/** Projects passed here must contain only paths on the selected host. */
export function suggestImportProject(
  directory: string,
  projects: readonly ImportProject[],
): string | null {
  if (!directory.trim()) return null;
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
  return matches.size === 1 ? matches.values().next().value ?? null : null;
}

/** The chosen project is authoritative; always retain the session directory. */
export function resolveImportEnvironment(args: {
  directory: string;
  hostId: string;
  currentProjectId: string;
  projects: readonly ImportProject[];
}): ImportEnvironmentDecision {
  if (!args.directory.trim()) throw new Error("OpenCode session has no directory");
  if (!args.projects.some((project) => project.id === args.currentProjectId)) {
    throw new Error("Select an existing project");
  }
  return {
    projectId: args.currentProjectId,
    environment: {
      type: "host",
      hostId: args.hostId,
      workspace: { type: "unmanaged", path: args.directory },
    },
  };
}
