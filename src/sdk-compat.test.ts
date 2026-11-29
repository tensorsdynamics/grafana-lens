import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

import { isExactMissingSdkImport, resolveDiagnosticHooks } from "./sdk-compat.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const openclawInstalled = existsSync(
  path.join(repoRoot, "node_modules", "openclaw", "package.json"),
);

// Shape contract — that resolveDiagnosticHooks returns a function — is asserted
// against installed openclaw in `src/contracts.test.ts`. Here we cover the two
// pieces of new value-add in v0.5.5: logger-on-success and logger-on-failure.

describe("resolveDiagnosticHooks logger plumbing", () => {
  it.skipIf(!openclawInstalled)(
    "logs resolved path at debug when a logger is passed",
    async () => {
      const logger = { warn: vi.fn(), debug: vi.fn() };
      await resolveDiagnosticHooks(logger);
      expect(logger.debug).toHaveBeenCalled();
      const firstCall = logger.debug.mock.calls[0]?.[0] as string | undefined;
      expect(firstCall).toMatch(/resolved onDiagnosticEvent from openclaw\/plugin-sdk/);
    },
  );

  it.skipIf(!openclawInstalled)(
    "resolves onInternalDiagnosticEvent against installed openclaw — required for model.usage delivery on 2026.5.7+",
    async () => {
      vi.resetModules();
      const mod = await import("./sdk-compat.js");
      const hooks = await mod.resolveDiagnosticHooks();
      expect(hooks.onInternalDiagnosticEvent).toBeTypeOf("function");
    },
  );

  it.skipIf(!openclawInstalled)(
    "warns when onInternalDiagnosticEvent is missing but onDiagnosticEvent resolved",
    async () => {
      vi.resetModules();
      // Patch only `onInternalDiagnosticEvent` to absence; keep `onDiagnosticEvent` real.
      vi.doMock("openclaw/plugin-sdk/diagnostic-runtime", async () => {
        const actual = await vi.importActual<Record<string, unknown>>(
          "openclaw/plugin-sdk/diagnostic-runtime",
        );
        const { onInternalDiagnosticEvent: _drop, ...rest } = actual;
        return { ...rest, onInternalDiagnosticEvent: undefined, registerLogTransport: undefined };
      });
      vi.doMock("openclaw/plugin-sdk", async () => {
        const actual = await vi.importActual<Record<string, unknown>>("openclaw/plugin-sdk");
        const { onInternalDiagnosticEvent: _drop2, ...rest } = actual;
        return { ...rest, onInternalDiagnosticEvent: undefined, registerLogTransport: undefined };
      });
      try {
        const mod = await import("./sdk-compat.js");
        const logger = { warn: vi.fn(), debug: vi.fn() };
        const hooks = await mod.resolveDiagnosticHooks(logger);

        expect(hooks.onDiagnosticEvent).toBeTypeOf("function");
        expect(hooks.onInternalDiagnosticEvent).toBeNull();
        const warned = logger.warn.mock.calls
          .map((c) => c[0] as string)
          .some((line) => line.includes("onInternalDiagnosticEvent not exported"));
        expect(warned).toBe(true);
      } finally {
        vi.doUnmock("openclaw/plugin-sdk/diagnostic-runtime");
        vi.doUnmock("openclaw/plugin-sdk");
        vi.resetModules();
      }
    },
  );

  it.skipIf(!openclawInstalled)(
    "rejects evaluation/transitive import failures without fallback",
    async () => {
      vi.resetModules();
      vi.doMock("openclaw/plugin-sdk/diagnostic-runtime", () => {
        const err = new Error("forced module load failure for test") as NodeJS.ErrnoException;
        err.code = "ERR_MODULE_NOT_FOUND";
        throw err;
      });
      try {
        const mod = await import("./sdk-compat.js");
        const logger = { warn: vi.fn(), debug: vi.fn() };
        await expect(mod.resolveDiagnosticHooks(logger)).rejects.toThrow();
      } finally {
        vi.doUnmock("openclaw/plugin-sdk/diagnostic-runtime");
        vi.resetModules();
      }
    },
  );
});


describe("exact SDK fallback boundary", () => {
  const entry = "openclaw/plugin-sdk/secret-input-runtime";
  it("allows only missing exact subpath or entry file", () => {
    expect(isExactMissingSdkImport({ code: "ERR_PACKAGE_PATH_NOT_EXPORTED", message: "Package subpath './plugin-sdk/secret-input-runtime' is not defined by exports" }, entry)).toBe(true);
    expect(isExactMissingSdkImport({ code: "ERR_MODULE_NOT_FOUND", url: "file:///app/node_modules/openclaw/dist/plugin-sdk/secret-input-runtime.js" }, entry)).toBe(true);
    expect(isExactMissingSdkImport({ code: "ERR_MODULE_NOT_FOUND", url: "file:///app/node_modules/openclaw/dist/transitive.js" }, entry)).toBe(false);
    expect(isExactMissingSdkImport({ code: "ERR_MODULE_NOT_FOUND", message: "Cannot find package missing-dependency" }, entry)).toBe(false);
    expect(isExactMissingSdkImport({ code: "ERR_PACKAGE_PATH_NOT_EXPORTED", message: "Package subpath './plugin-sdk/config-runtime' is not defined" }, entry)).toBe(false);
    expect(isExactMissingSdkImport(new Error("evaluation failed"), entry)).toBe(false);
  });
});
