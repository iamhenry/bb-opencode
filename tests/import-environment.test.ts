import { describe, expect, it } from "vitest";
import { matchImportProject, resolveImportEnvironment } from "../src/import-environment.js";

const projects = [
  { id: "root", paths: ["/work/app"] },
  { id: "nested", paths: ["/work/app/pkg"] },
  { id: "personal", paths: [] },
];

describe("import project selection", () => {
  it("suggests the deepest directory with a path boundary", () => {
    expect(matchImportProject("/work/app/pkg/src", projects)).toEqual({ kind: "match", projectId: "nested" });
    expect(matchImportProject("/work/app-other", projects)).toEqual({ kind: "none" });
    expect(matchImportProject("/work/app/", projects)).toEqual({ kind: "match", projectId: "root" });
  });

  it("requires a choice for ties and absent matches", () => {
    expect(matchImportProject("/other", projects)).toEqual({ kind: "none" });
    expect(matchImportProject("/work/app", [...projects, { id: "other", paths: ["/work/app/"] }])).toEqual({ kind: "ambiguous" });
    expect(matchImportProject("C:\\Work\\App\\sub", [{ id: "win", paths: ["c:/work/app/"] }])).toEqual({ kind: "match", projectId: "win" });
  });

  it("honors the chosen project and original directory", () => {
    expect(resolveImportEnvironment({ directory: "/work/app/pkg/", hostId: "h", currentProjectId: "personal" })).toEqual({
      projectId: "personal",
      environment: { type: "host", hostId: "h", workspace: { type: "unmanaged", path: "/work/app/pkg/" } },
    });
  });

  it("rejects missing directories and project selections", () => {
    expect(() => resolveImportEnvironment({ directory: "", hostId: "h", currentProjectId: "root" })).toThrow(/directory/);
    expect(() => resolveImportEnvironment({ directory: "/work/app", hostId: "h", currentProjectId: "" })).toThrow(/existing project/);
  });
});
