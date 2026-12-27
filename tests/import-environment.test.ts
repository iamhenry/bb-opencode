import { describe, expect, it } from "vitest";
import { resolveImportEnvironment, suggestImportProject } from "../src/import-environment.js";

const projects = [
  { id: "root", paths: ["/work/app"] },
  { id: "nested", paths: ["/work/app/pkg"] },
  { id: "personal", paths: [] },
];

describe("import project selection", () => {
  it("suggests the deepest directory with a path boundary", () => {
    expect(suggestImportProject("/work/app/pkg/src", projects)).toBe("nested");
    expect(suggestImportProject("/work/app-other", projects)).toBeNull();
    expect(suggestImportProject("/work/app/", projects)).toBe("root");
  });

  it("requires a choice for ties and absent matches", () => {
    expect(suggestImportProject("/work/app", [...projects, { id: "other", paths: ["/work/app/"] }])).toBeNull();
    expect(suggestImportProject("/other", projects)).toBeNull();
  });

  it("honors the chosen project and original directory", () => {
    expect(resolveImportEnvironment({ directory: "/work/app/pkg/", hostId: "h", currentProjectId: "personal", projects })).toEqual({
      projectId: "personal",
      environment: { type: "host", hostId: "h", workspace: { type: "unmanaged", path: "/work/app/pkg/" } },
    });
  });

  it("rejects missing directories and unknown projects", () => {
    expect(() => resolveImportEnvironment({ directory: "", hostId: "h", currentProjectId: "root", projects })).toThrow(/directory/);
    expect(() => resolveImportEnvironment({ directory: "/work/app", hostId: "h", currentProjectId: "unknown", projects })).toThrow(/existing project/);
  });
});
