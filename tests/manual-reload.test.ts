import { beforeEach, expect, it, vi } from "vitest";
import { handleReload } from "../src/host-handlers.js";

const mocks = vi.hoisted(() => ({
  serviceInfo: vi.fn(), restartService: vi.fn(), bbSessionsIdle: vi.fn(), releaseExclusive: vi.fn(),
}));
vi.mock("../src/process.js", () => ({ ...mocks, resolveOpenCodeBinary: () => "/fake/opencode" }));
vi.mock("../src/update.js", () => ({ bbSessionsIdle: mocks.bbSessionsIdle }));
vi.mock("../src/hold.js", () => ({
  holdBlockMessage: () => null, acquireExclusive: () => "test", releaseExclusive: mocks.releaseExclusive,
}));

const service = { pid: 19, url: "http://127.0.0.1:9" };
beforeEach(() => {
  vi.resetAllMocks();
  mocks.serviceInfo.mockResolvedValue(service);
  mocks.bbSessionsIdle.mockResolvedValue(true);
});

it.each([false, "unknown"])("keeps the service running if idle is %s", async idle => {
  mocks.bbSessionsIdle.mockResolvedValue(idle);
  expect(await handleReload("fake")).toMatchObject({ ok: false });
  expect(mocks.restartService).not.toHaveBeenCalled();
  expect(mocks.releaseExclusive).toHaveBeenCalledOnce();
});

it.each([null, { ...service, pid: 20 }, { ...service, url: "http://127.0.0.1:10" }])(
  "does not restart a replacement service after checking the previous one: %j", async replacement => {
    mocks.serviceInfo.mockResolvedValueOnce(service).mockResolvedValueOnce(replacement);
    expect(await handleReload("fake")).toMatchObject({ ok: false });
    expect(mocks.restartService).not.toHaveBeenCalled();
    expect(mocks.releaseExclusive).toHaveBeenCalledOnce();
  },
);

it("honors a manual reload of the same idle service", async () => {
  expect(await handleReload("fake")).toMatchObject({ ok: true });
  expect(mocks.restartService).toHaveBeenCalledExactlyOnceWith("/fake/opencode");
  expect(mocks.releaseExclusive).toHaveBeenCalledOnce();
});
