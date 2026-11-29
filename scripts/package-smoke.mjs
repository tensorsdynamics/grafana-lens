import assert from "node:assert/strict";
import { isBuiltin } from "node:module";
import { mkdirSync, readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";

const dir = resolve(".package-smoke");
mkdirSync(dir, { recursive: true });
function run(bin, args, options = {}) {
  const result = spawnSync(bin, args, { encoding: "utf8", ...options });
  if (result.status !== 0) throw new Error(result.stderr || result.stdout);
  return result.stdout;
}
const packed = JSON.parse(run("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", dir]))[0];
run("tar", ["-xzf", resolve(dir, packed.filename), "-C", dir]);
const pkgDir = resolve(dir, "package");
const pkg = JSON.parse(readFileSync(resolve(pkgDir, "package.json"), "utf8"));
assert.deepEqual(pkg.openclaw.extensions, ["./dist/index.js"]);
assert.equal(Object.keys(pkg.dependencies ?? {}).length, 0);
assert.equal(existsSync(resolve(pkgDir, "node_modules")), false);
const meta = JSON.parse(readFileSync(resolve(pkgDir, "dist/build-meta.json"), "utf8"));
for (const output of Object.values(meta.outputs)) {
  for (const item of output.imports) {
    assert.ok(isBuiltin(item.path) || item.path === "openclaw" || item.path.startsWith("openclaw/"), item.path);
  }
}
const code = `
import assert from "node:assert/strict";
import { isBuiltin, registerHooks } from "node:module";
// Reject ambient packages even if an ancestor node_modules happens to exist.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (!isBuiltin(specifier) && !specifier.startsWith(".") && !specifier.startsWith("/") && !specifier.startsWith("file:")) {
      throw new Error("Unexpected runtime package dependency: " + specifier);
    }
    return nextResolve(specifier, context);
  },
});
globalThis.fetch = async () => ({ ok: true, json: async () => ({ database: "ok" }) });
const plugin = (await import("./dist/index.js")).default;
assert.equal(plugin.id, "openclaw-grafana-lens");
const tools = [], services = [], hooks = [];
const api = {
  pluginConfig: { grafana: { url: "http://fixture.invalid", apiKey: "synthetic-package-smoke" }, metrics: { enabled: false }, alloy: { enabled: false }, proactive: { enabled: false } },
  logger: { warn() {}, info() {}, debug() {}, error() {} },
  registerTool(factory) { tools.push(factory({})); },
  registerService(s) { services.push(s); },
  registerHttpRoute() {},
  on(name) { hooks.push(name); },
};
await plugin.register(api);
assert.equal(tools.length, 17);
assert.equal(tools.some(t => t.name === "alloy_pipeline"), false);
assert.deepEqual(hooks, ["before_agent_start"]);
const raw = tools.find(t => t.name === "grafana_get_dashboard");
globalThis.fetch = async () => ({ ok: true, json: async () => ({ spec: { layout: { kind: "TabsLayout" } } }) });
const reply = await raw.execute("smoke", { rawV2: true, namespace: "default", name: "fixture" });
assert.equal(reply.details.resource.spec.layout.kind, "TabsLayout");
console.log(JSON.stringify({ node: process.version, tools: tools.length, hooks, selfContained: true }));
`;
const stdout = run(process.env.NODE_BINARY || process.execPath, ["--input-type=module", "-e", code], { cwd: pkgDir });
console.log(stdout.trim());
console.log(JSON.stringify({ tarball: resolve(dir, packed.filename), integrity: packed.integrity, files: packed.files.length }));
