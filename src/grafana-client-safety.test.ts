import { afterEach, describe, expect, test, vi } from "vitest";
import { DashboardV2ReadbackError, GrafanaClient } from "./grafana-client.js";
import { GrafanaClientRegistry } from "./grafana-client-registry.js";
import { createDashboardToolFactory } from "./tools/create-dashboard.js";
import { createGetDashboardToolFactory } from "./tools/get-dashboard.js";
import { createUpdateDashboardToolFactory } from "./tools/update-dashboard.js";
import type { ValidatedGrafanaLensConfig } from "./config.js";

const token = "synthetic-P1-active-credential-marker";
const diagnostic = `raw-response-marker Authorization: Bearer ${token}\n` + "x".repeat(4096);
const client = () => new GrafanaClient({ url: "https://fixture.invalid", apiKey: token });
const registry = () => new GrafanaClientRegistry({
  grafana: { instances: { default: { url: "https://fixture.invalid", apiKey: token } }, defaultInstance: "default" },
} as ValidatedGrafanaLensConfig);
const resource = () => ({
  apiVersion: "dashboard.grafana.app/v2beta1", kind: "Dashboard",
  metadata: { name: "existing", resourceVersion: "7", opaque: { keep: true } },
  spec: { title: "Existing Tabs", layout: { kind: "TabsLayout", spec: { tabs: [] } }, elements: {}, queries: { opaque: true } },
  status: { ready: true }, future: { keep: true },
});
function assertSafe(value: unknown) {
  const text = value instanceof Error ? `${value.message} ${JSON.stringify(value)} ${String(value.cause)}` : JSON.stringify(value);
  expect(text).not.toContain(token);
  expect(text).not.toMatch(/Authorization|Bearer|raw-response-marker/);
  expect(text.length).toBeLessThan(1200);
  if (value instanceof Error) expect(value.cause).toBeUndefined();
}
afterEach(() => vi.unstubAllGlobals());

describe("classic title-collision boundary", () => {
  test.each([undefined, "new-uid", "existing"])("disables title overwrite for UID %s (including stale ID)", async (uid) => {
    const fetch = vi.fn(async (_url, init) => {
      if (init.method === "GET") {
        if (uid === "existing") return { ok: true, json: async () => ({ metadata: { name: uid }, spec: { layout: { kind: "GridLayout" } } }) };
        return { ok: false, status: 404 };
      }
      const body = JSON.parse(init.body);
      expect(body.overwrite).toBe(false);
      expect(body.dashboard.id).toBeUndefined();
      // Model Grafana's same-title collision: only overwrite=true may redirect.
      return { ok: false, status: 412, text: async () => diagnostic };
    });
    vi.stubGlobal("fetch", fetch);
    const dashboard = { title: "Existing Tabs", ...(uid ? { uid, id: 123 } : {}) };
    await expect(client().createDashboard({ dashboard, overwrite: true })).rejects.toThrow("412");
    expect(fetch.mock.calls.filter(([, init]) => init.method === "POST")).toHaveLength(1);
    expect(dashboard).toEqual({ title: "Existing Tabs", ...(uid ? { uid, id: 123 } : {}) });
  });
  test.each([undefined, "new-uid"])("create tool cannot restore title overwrite after deleting ID, UID %s", async (uid) => {
    const fetch = vi.fn(async (_url, init) => {
      if (init.method === "GET") return { ok: false, status: 404 };
      const body = JSON.parse(init.body);
      expect(body.overwrite).toBe(false);
      expect(body.dashboard.id).toBeUndefined();
      return { ok: false, status: 412 };
    });
    vi.stubGlobal("fetch", fetch);
    const tool = createDashboardToolFactory(registry())({} as never)!;
    const result = await tool.execute("collision", { dashboard: { title: "Existing Tabs", id: 42, uid }, overwrite: true });
    expect(JSON.stringify(result)).toContain("412");
    expect(fetch.mock.calls.filter(([, init]) => init.method === "POST")).toHaveLength(1);
  });
  test("existing Tabs UID never reaches POST", async () => {
    const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => resource() });
    vi.stubGlobal("fetch", fetch);
    await expect(client().createDashboard({ dashboard: { uid: "existing", title: "Existing Tabs" }, overwrite: true })).rejects.toThrow("TabsLayout");
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe("safe error boundary", () => {
  for (const status of [422, 500]) {
    test.each(["rawV2", "classic", "render"])(`HTTP ${status} %s omits body and credentials`, async (operation) => {
      const readBody = vi.fn(async () => diagnostic);
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status, text: readBody }));
      const c = client();
      const error = await (operation === "rawV2" ? c.getDashboardV2("default", "existing") : operation === "render" ? c.renderPanel("existing", 1) : c.searchDashboards("existing")).catch(e => e);
      expect(error).toBeInstanceOf(Error);
      expect(error.message).toContain(String(status));
      assertSafe(error);
      expect(readBody).not.toHaveBeenCalled();
    });
    test(`HTTP ${status} raw V2 tool output is safe`, async () => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status, text: async () => diagnostic }));
      const result = await createGetDashboardToolFactory(registry())({} as never)!.execute("get", { rawV2: true, namespace: "default", name: "existing" });
      expect(JSON.stringify(result)).toContain(String(status));
      assertSafe(result);
    });
  }
  test.each(["get", "render", "json", "arrayBuffer"])("%s runtime errors omit original message and cause", async (operation) => {
    const fail = async () => { throw new Error(diagnostic, { cause: diagnostic }); };
    vi.stubGlobal("fetch", operation === "get" || operation === "render" ? fail : async () => ({ ok: true, status: 200, json: fail, arrayBuffer: fail }));
    const c = client();
    const error = await (operation === "render" || operation === "arrayBuffer" ? c.renderPanel("existing", 1) : c.getDashboardV2("default", "existing")).catch(e => e);
    expect(error).toBeInstanceOf(Error);
    assertSafe(error);
  });
  test("dynamic operation strings redact exact active key and Authorization before bounding", async () => {
    vi.stubGlobal("fetch", async () => ({ ok: false, status: 500 }));
    const error = await client().getDashboardV2(token, `Authorization: Bearer other-marker ${"x".repeat(4096)}`).catch(e => e);
    assertSafe(error);
    expect(error.message).not.toContain("other-marker");
    expect(error.message.length).toBeLessThanOrEqual(512);
  });
  test.each([422, 500, "transport", "json"])("readback %s preserves unknown outcome without raw cause", async (failure) => {
    const fetch = vi.fn().mockResolvedValueOnce({ ok: true });
    if (failure === "transport") fetch.mockRejectedValueOnce(new Error(diagnostic));
    else if (failure === "json") fetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => { throw new Error(diagnostic); } });
    else fetch.mockResolvedValueOnce({ ok: false, status: failure, text: async () => diagnostic });
    vi.stubGlobal("fetch", fetch);
    const error = await client().replaceDashboardV2("default", "existing", resource()).catch(e => e);
    expect(error).toBeInstanceOf(DashboardV2ReadbackError);
    expect(error.putSucceeded).toBe(true);
    expect(error.message).toContain("outcome is unknown");
    assertSafe(error);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  test("V2 update tool readback output cannot publish HTTP diagnostic credentials", async () => {
    const fetch = vi.fn().mockResolvedValueOnce({ ok: true, json: async () => resource() })
      .mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ ok: false, status: 500, text: async () => diagnostic });
    vi.stubGlobal("fetch", fetch);
    const result = await createUpdateDashboardToolFactory(registry())({} as never)!.execute("update", {
      operation: "update_layout_v2", namespace: "default", name: "existing", layout: { kind: "TabsLayout", spec: { tabs: [] } },
    });
    expect(JSON.stringify(result)).toContain("outcome is unknown");
    assertSafe(result);
    const put = JSON.parse(fetch.mock.calls[1][1].body);
    expect(put).toEqual(resource());
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});
