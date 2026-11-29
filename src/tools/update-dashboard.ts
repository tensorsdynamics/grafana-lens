/**
 * grafana_update_dashboard tool
 *
 * Eight operations in one tool:
 *   - add_panel: Add a new panel with auto-layout + query validation
 *   - remove_panel: Remove a panel by ID or title
 *   - update_panel: Merge updates into an existing panel + query validation
 *   - update_metadata: Change title, description, tags, time range, refresh
 *   - update_layout_v2: Replace only spec.layout on a Grafana Dashboard API V2 resource
 *   - upsert_elements: Create or replace spec.elements entries on a Grafana Dashboard API V2 resource
 *   - update_variables_v2: Replace only spec.variables on a Grafana Dashboard API V2 resource
 *   - delete: Permanently remove a dashboard
 *
 * Uses the same POST /api/dashboards/db endpoint as create-dashboard,
 * but preserves dashboard.id and version for update semantics.
 *
 * Query validation: When adding or updating panel targets, PromQL expressions
 * are dry-run against Grafana. The panel is always saved regardless — validation
 * is informational, included as a queryValidation object in the response.
 */

import { isDeepStrictEqual } from "node:util";
import { jsonResult, readStringParam, readNumberParam } from "../sdk-compat.js";
import { GrafanaClientRegistry } from "../grafana-client-registry.js";
import { DashboardV2ReadbackError } from "../grafana-client.js";
import type { GrafanaClient } from "../grafana-client.js";
import { validateDashboardV2Layout } from "../grafana-dashboard-v2-layout.js";
import { instanceProperties } from "./instance-param.js";

type Panel = Record<string, unknown>;
type GridPos = { x: number; y: number; w: number; h: number };
type Target = { refId?: string; expr?: string; datasource?: { uid?: string; type?: string } };

/** Per-query validation result. */
export type QueryValidationEntry = {
  refId: string;
  expr: string;
  valid: boolean;
  error?: string;
  sampleValue?: number;
};

/** Aggregate validation result for all targets in a panel. */
export type QueryValidation = {
  validated: boolean;
  results: QueryValidationEntry[];
  datasourceUid?: string;
  skippedReason?: string;
};

export function createUpdateDashboardToolFactory(registry: GrafanaClientRegistry) {
  return (_ctx: unknown) => ({
    name: "grafana_update_dashboard",
    label: "Update Dashboard",
    description: [
      "Modify or delete an existing Grafana dashboard — add panels, remove panels, update panel queries, change metadata, or delete the dashboard entirely.",
      "WORKFLOW: Always call grafana_get_dashboard first to get panel IDs and current structure.",
      "Use operation 'add_panel' to append a panel (auto-layouts below existing panels).",
      "Use 'remove_panel' to delete a panel by ID or title. Use 'update_panel' to merge changes into a panel.",
      "Use 'update_metadata' to change title, description, tags, time range, or auto-refresh.",
      "Use 'update_layout_v2' to replace only spec.layout on a Grafana Dashboard API V2 resource by namespace/name, with tab slug and ElementReference validation.",
      "Use 'upsert_elements' to create or replace spec.elements entries on a Grafana Dashboard API V2 resource by namespace/name, preserving opaque fields and validating the current layout against the merged elements.",
      "Use 'update_variables_v2' to replace only spec.variables on a Grafana Dashboard API V2 resource by namespace/name, validating variable kind/spec/name fields while preserving all other resource fields.",
      "Use 'delete' to permanently remove a dashboard (cannot be undone — confirm with user first).",
      "Returns the updated dashboard URL and a summary of changes for classic updates, or the raw V2 readback plus compact audit metadata for V2 operations.",
      "For add_panel and update_panel (when targets change), PromQL queries are dry-run and a queryValidation object is included: {valid, error?, sampleValue?} per target. The panel is always saved — validation is informational.",
      "For update_layout_v2, pass namespace, name, and layout; audit defaults to true and returns compact tab slug / ElementReference checks.",
      "For upsert_elements, pass namespace, name, and a non-empty elements object keyed by element name; the tool validates the current V2 layout against the merged elements before PUT.",
      "For update_variables_v2, pass namespace, name, and a non-empty variables array of opaque objects with string kind and object spec.name; audit defaults to true and returns variable names, kinds, and count.",
    ].join(" "),
    parameters: {
      type: "object" as const,
      properties: {
        ...instanceProperties(registry),
        uid: {
          type: "string",
          description: "Dashboard UID (from grafana_get_dashboard or grafana_search)",
        },
        operation: {
          type: "string",
          enum: ["add_panel", "remove_panel", "update_panel", "update_metadata", "update_layout_v2", "upsert_elements", "update_variables_v2", "delete"],
          description: "Operation to perform on the dashboard",
        },
        namespace: {
          type: "string",
          description: "Grafana Dashboard API V2 namespace for update_layout_v2",
        },
        name: {
          type: "string",
          description: "Grafana Dashboard API V2 resource name for update_layout_v2",
        },
        layout: {
          type: "object",
          additionalProperties: true,
          description: "Grafana Dashboard API V2 layout object for update_layout_v2. Replaces only spec.layout.",
        },
        elements: {
          type: "object",
          additionalProperties: {
            type: "object",
            additionalProperties: true,
          },
          description:
            "Grafana Dashboard API V2 spec.elements entries to create or replace for upsert_elements. Keys are element names; each value is the opaque element definition object.",
        },
        variables: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            additionalProperties: true,
            required: ["kind", "spec"],
            properties: {
              kind: { type: "string", pattern: "^\\S(?:.*\\S)?$" },
              spec: {
                type: "object",
                additionalProperties: true,
                required: ["name"],
                properties: {
                  name: { type: "string", pattern: "^\\S(?:.*\\S)?$" },
                },
              },
            },
          },
          description:
            "Non-empty Grafana Dashboard API V2 spec.variables array. Each opaque variable object must have a string kind and object spec with a non-empty unique name.",
        },
        audit: {
          type: "boolean",
          description: "Include compact V2 operation audit in the response. Default: true.",
        },
        panel: {
          type: "object",
          description:
            "Panel definition for add_panel. Must include title, type, and targets. Example: { title: 'Error Rate', type: 'timeseries', targets: [{ refId: 'A', expr: 'rate(errors[5m])' }] }",
        },
        panelId: {
          type: "number",
          description: "Panel ID for remove_panel or update_panel (from grafana_get_dashboard)",
        },
        panelTitle: {
          type: "string",
          description:
            "Panel title fallback for remove/update — case-insensitive substring match. Use panelId when possible.",
        },
        updates: {
          type: "object",
          description:
            "Fields to merge into the panel for update_panel. Example: { title: 'New Title', targets: [...] }. targets replaces entirely if provided.",
        },
        title: { type: "string", description: "New dashboard title (update_metadata)" },
        description: { type: "string", description: "New dashboard description (update_metadata)" },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "New dashboard tags (update_metadata)",
        },
        time: {
          type: "object",
          description:
            'Dashboard time range (update_metadata). Example: { "from": "now-7d", "to": "now" }',
        },
        refresh: {
          type: "string",
          description: 'Auto-refresh interval (update_metadata). Example: "1m", "5m", "30s"',
        },
      },
      required: ["operation"],
    },
    async execute(_toolCallId: string, params: Record<string, unknown>) {
      const client = registry.get(readStringParam(params, "instance"));
      const operation = readStringParam(params, "operation", { required: true, label: "Operation" });

      if (operation === "update_layout_v2") {
        return handleUpdateLayoutV2(client, params);
      }

      if (operation === "upsert_elements") {
        return handleUpsertElementsV2(client, params);
      }

      if (operation === "update_variables_v2") {
        return handleUpdateVariablesV2(client, params);
      }

      const uid = readStringParam(params, "uid", { required: true, label: "Dashboard UID" });

      // Fetch existing dashboard — preserves id and version for update
      let data: Record<string, unknown>;
      try {
        data = await client.getDashboard(uid);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        return jsonResult({ error: `Failed to get dashboard: ${reason}` });
      }

      const dashboard = data.dashboard as Record<string, unknown>;
      const meta = data.meta as Record<string, unknown> | undefined;

      // Safety: provisioned dashboards reject API updates
      if (meta?.provisioned === true && operation !== "delete") {
        return jsonResult({
          error:
            "Dashboard is provisioned and cannot be modified via API. Create a new dashboard with grafana_create_dashboard instead, or ask the user to modify the provisioning source file.",
        });
      }

      const panels = ((dashboard.panels as Panel[]) ?? []);

      switch (operation) {
        case "add_panel":
          return handleAddPanel(client, dashboard, meta, panels, params);
        case "remove_panel":
          return handleRemovePanel(client, dashboard, meta, panels, params);
        case "update_panel":
          return handleUpdatePanel(client, dashboard, meta, panels, params);
        case "update_metadata":
          return handleUpdateMetadata(client, dashboard, meta, params);
        case "update_layout_v2":
          return jsonResult({
            error: "update_layout_v2 should be handled before classic dashboard fetch.",
          });
        case "upsert_elements":
          return jsonResult({
            error: "upsert_elements should be handled before classic dashboard fetch.",
          });
        case "update_variables_v2":
          return jsonResult({
            error: "update_variables_v2 should be handled before classic dashboard fetch.",
          });
        case "delete":
          return handleDelete(client, uid, dashboard);
        default:
          return jsonResult({
          error: `Unknown operation '${operation}'. Use: add_panel, remove_panel, update_panel, update_metadata, update_layout_v2, upsert_elements, update_variables_v2, delete`,
          });
      }
    },
  });
}

// ── Query validation ─────────────────────────────────────────────────

/** Grafana template variables (e.g., `${DS_PROMETHEUS}`) can't be used for API queries. */
function isTemplateVariable(uid: string): boolean {
  return uid.startsWith("${") && uid.endsWith("}");
}

/** Extract the first concrete datasource UID from a panel's targets or panel-level datasource. */
function firstUidFromPanel(panel: Panel): string | undefined {
  const targets = panel.targets as Target[] | undefined;
  if (targets) {
    for (const t of targets) {
      if (t.datasource?.uid && !isTemplateVariable(t.datasource.uid)) return t.datasource.uid;
    }
  }
  const ds = panel.datasource as { uid?: string } | undefined;
  if (ds?.uid && !isTemplateVariable(ds.uid)) return ds.uid;
  return undefined;
}

/**
 * Resolve a Prometheus datasource UID for query validation.
 * Checks: panel targets → panel datasource → existing panels → undefined.
 */
function resolveDatasourceUid(panel: Panel, existingPanels: Panel[]): string | undefined {
  return firstUidFromPanel(panel)
    ?? existingPanels.reduce<string | undefined>((found, p) => found ?? firstUidFromPanel(p), undefined);
}

const VALIDATION_SKIP_REASON = "No datasource UID found on panel or existing panels — set datasource.uid on targets to enable validation";

/**
 * Dry-run PromQL expressions from panel targets to validate them.
 * Returns a QueryValidation object — never throws.
 */
export async function validateTargetQueries(
  client: GrafanaClient,
  targets: Target[],
  datasourceUid: string,
): Promise<QueryValidation> {
  const exprs = targets.filter((t) => t.expr);
  if (exprs.length === 0) {
    return { validated: false, results: [], skippedReason: "No PromQL expressions in targets" };
  }

  const results = await Promise.all(
    exprs.map(async (t): Promise<QueryValidationEntry> => {
      const refId = t.refId ?? "?";
      const expr = t.expr!;
      try {
        const result = await client.queryPrometheus(datasourceUid, expr);
        const first = result.data.result[0];
        return {
          refId,
          expr,
          valid: true,
          ...(first ? { sampleValue: Number(first.value[1]) } : {}),
        };
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        return { refId, expr, valid: false, error: reason };
      }
    }),
  );

  return { validated: true, results, datasourceUid };
}

/**
 * Resolve datasource + validate targets in one call. Returns undefined when
 * there are no targets to validate (e.g., text panels, title-only updates).
 */
async function maybeValidateQueries(
  client: GrafanaClient,
  targets: Target[] | undefined,
  panel: Panel,
  allPanels: Panel[],
): Promise<QueryValidation | undefined> {
  if (!targets || targets.length === 0) return undefined;
  const dsUid = resolveDatasourceUid(panel, allPanels);
  if (!dsUid) {
    return { validated: false, results: [], skippedReason: VALIDATION_SKIP_REASON };
  }
  return validateTargetQueries(client, targets, dsUid);
}

// ── Operation handlers ──────────────────────────────────────────────

async function handleAddPanel(
  client: GrafanaClient,
  dashboard: Record<string, unknown>,
  meta: Record<string, unknown> | undefined,
  panels: Panel[],
  params: Record<string, unknown>,
) {
  const panel = params.panel as Panel | undefined;
  if (!panel || !panel.title || !panel.type) {
    return jsonResult({
      error:
        "add_panel requires a 'panel' object with at least 'title' and 'type'. Example: { panel: { title: 'Error Rate', type: 'timeseries', targets: [...] } }",
    });
  }

  // Auto-assign panel ID
  const maxId = panels.reduce((max, p) => Math.max(max, (p.id as number) ?? 0), 0);
  panel.id = maxId + 1;

  // Auto-layout: place below existing panels unless explicit gridPos
  if (!panel.gridPos) {
    panel.gridPos = computeNextGridPos(panels);
  }

  panels.push(panel);
  dashboard.panels = panels;

  const queryValidation = await maybeValidateQueries(
    client, panel.targets as Target[] | undefined, panel, panels,
  );

  return saveDashboard(client, dashboard, meta, "add_panel", {
    id: panel.id as number,
    title: panel.title as string,
  }, undefined, queryValidation);
}

function handleRemovePanel(
  client: GrafanaClient,
  dashboard: Record<string, unknown>,
  meta: Record<string, unknown> | undefined,
  panels: Panel[],
  params: Record<string, unknown>,
) {
  const panelId = readNumberParam(params, "panelId");
  const panelTitle = readStringParam(params, "panelTitle");

  const target = findPanel(panels, panelId, panelTitle);
  if (!target) {
    const available = panels.map((p) => `id=${p.id} "${p.title}"`).join(", ");
    return jsonResult({
      error: `Panel not found. Available panels: ${available || "(none)"}`,
    });
  }

  const removed = { id: target.id as number, title: target.title as string };
  dashboard.panels = panels.filter((p) => p !== target);

  return saveDashboard(client, dashboard, meta, "remove_panel", removed);
}

async function handleUpdatePanel(
  client: GrafanaClient,
  dashboard: Record<string, unknown>,
  meta: Record<string, unknown> | undefined,
  panels: Panel[],
  params: Record<string, unknown>,
) {
  const panelId = readNumberParam(params, "panelId");
  const panelTitle = readStringParam(params, "panelTitle");
  const updates = params.updates as Record<string, unknown> | undefined;

  const target = findPanel(panels, panelId, panelTitle);
  if (!target) {
    const available = panels.map((p) => `id=${p.id} "${p.title}"`).join(", ");
    return jsonResult({
      error: `Panel not found. Available panels: ${available || "(none)"}`,
    });
  }

  if (!updates || Object.keys(updates).length === 0) {
    return jsonResult({ error: "update_panel requires a non-empty 'updates' object" });
  }

  Object.assign(target, updates);

  const queryValidation = await maybeValidateQueries(
    client, updates.targets as Target[] | undefined, target, panels,
  );

  return saveDashboard(client, dashboard, meta, "update_panel", {
    id: target.id as number,
    title: target.title as string,
  }, undefined, queryValidation);
}

function handleUpdateMetadata(
  client: GrafanaClient,
  dashboard: Record<string, unknown>,
  meta: Record<string, unknown> | undefined,
  params: Record<string, unknown>,
) {
  const title = readStringParam(params, "title");
  const description = readStringParam(params, "description");
  const tags = params.tags as string[] | undefined;
  const time = params.time as Record<string, unknown> | undefined;
  const refresh = readStringParam(params, "refresh");

  const changed: string[] = [];

  if (title !== undefined) {
    dashboard.title = title;
    changed.push("title");
  }
  if (description !== undefined) {
    dashboard.description = description;
    changed.push("description");
  }
  if (tags !== undefined) {
    dashboard.tags = tags;
    changed.push("tags");
  }
  if (time !== undefined) {
    dashboard.time = time;
    changed.push("time");
  }
  if (refresh !== undefined) {
    dashboard.refresh = refresh;
    changed.push("refresh");
  }

  if (changed.length === 0) {
    return jsonResult({
      error:
        "update_metadata requires at least one field: title, description, tags, time, or refresh",
    });
  }

  return saveDashboard(client, dashboard, meta, "update_metadata", undefined, changed);
}

async function handleDelete(
  client: GrafanaClient,
  uid: string,
  dashboard: Record<string, unknown>,
) {
  try {
    const result = await client.deleteDashboard(uid);
    return jsonResult({
      status: "deleted",
      uid,
      title: result.title ?? (dashboard.title as string),
      message: `Dashboard "${result.title ?? dashboard.title}" has been permanently deleted.`,
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return jsonResult({ error: `Failed to delete dashboard: ${reason}` });
  }
}

async function handleUpdateLayoutV2(
  client: GrafanaClient,
  params: Record<string, unknown>,
) {
  let namespace: string;
  let name: string;
  let layout: unknown;
  let includeAudit: boolean;

  try {
    namespace = readStringParam(params, "namespace", { required: true, label: "Namespace" });
    name = readStringParam(params, "name", { required: true, label: "Name" });
    layout = params.layout;
    includeAudit = readBooleanParam(params, "audit", true);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return jsonResult({ error: `Invalid update_layout_v2 parameters: ${reason}` });
  }

  if (!isRecord(layout)) {
    return jsonResult({
      error: "update_layout_v2 requires a 'layout' object.",
    });
  }

  let current: Awaited<ReturnType<GrafanaClient["getDashboardV2"]>>;
  try {
    current = await client.getDashboardV2(namespace, name);
    assertFullDashboardV2Resource(current, namespace, name);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return jsonResult({ error: `Failed to get V2 dashboard: ${reason}` });
  }

  let validation;
  try {
    validation = validateDashboardV2Layout(layout, current.spec.elements);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return jsonResult({ error: `Invalid V2 dashboard layout: ${reason}` });
  }

  const next = deepClone(current);
  next.spec.layout = deepClone(layout);

  try {
    const readback = await client.replaceDashboardV2(namespace, name, next);
    return jsonResult({
      status: "updated",
      operation: "update_layout_v2",
      namespace,
      name,
      beforeResourceVersion: current.metadata.resourceVersion,
      afterResourceVersion: readback.metadata.resourceVersion,
      ...(includeAudit ? { audit: validation.audit } : {}),
      resource: readback,
    });
  } catch (err) {
    if (err instanceof DashboardV2ReadbackError) {
      return jsonResult({ error: err.message });
    }
    const reason = err instanceof Error ? err.message : String(err);
    return jsonResult({ error: `Failed to update V2 dashboard layout: ${reason}` });
  }
}

async function handleUpsertElementsV2(
  client: GrafanaClient,
  params: Record<string, unknown>,
) {
  let namespace: string;
  let name: string;
  let rawElements: unknown;
  let includeAudit: boolean;

  try {
    namespace = readStringParam(params, "namespace", { required: true, label: "Namespace" });
    name = readStringParam(params, "name", { required: true, label: "Name" });
    rawElements = params.elements;
    includeAudit = readBooleanParam(params, "audit", true);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return jsonResult({ error: `Invalid upsert_elements parameters: ${reason}` });
  }

  let requestedElements: Record<string, Record<string, unknown>>;
  try {
    requestedElements = normalizeDashboardV2ElementUpserts(rawElements);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return jsonResult({ error: `Invalid upsert_elements parameters: ${reason}` });
  }

  let current: Awaited<ReturnType<GrafanaClient["getDashboardV2"]>>;
  try {
    current = await client.getDashboardV2(namespace, name);
    assertFullDashboardV2Resource(current, namespace, name);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return jsonResult({ error: `Failed to get V2 dashboard: ${reason}` });
  }

  let currentElements: Record<string, unknown>;
  try {
    currentElements = readDashboardV2ElementMapForUpsert(current, namespace, name);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return jsonResult({ error: `Invalid V2 dashboard elements: ${reason}` });
  }

  const nextElements = mergeDashboardV2Elements(currentElements, requestedElements);

  let validation;
  try {
    validation = validateDashboardV2Layout(current.spec.layout, nextElements);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return jsonResult({ error: `Invalid V2 dashboard layout for upsert_elements: ${reason}` });
  }

  const next = deepClone(current);
  next.spec.elements = nextElements;

  try {
    const readback = await client.replaceDashboardV2(namespace, name, next);
    return jsonResult({
      status: "updated",
      operation: "upsert_elements",
      namespace,
      name,
      beforeResourceVersion: current.metadata.resourceVersion,
      afterResourceVersion: readback.metadata.resourceVersion,
      elementChanges: summarizeDashboardV2ElementChanges(currentElements, nextElements, requestedElements),
      ...(includeAudit ? { audit: validation.audit } : {}),
      resource: readback,
    });
  } catch (err) {
    if (err instanceof DashboardV2ReadbackError) {
      return jsonResult({ error: err.message });
    }
    const reason = err instanceof Error ? err.message : String(err);
    return jsonResult({ error: `Failed to update V2 dashboard elements: ${reason}` });
  }
}

async function handleUpdateVariablesV2(
  client: GrafanaClient,
  params: Record<string, unknown>,
) {
  let namespace: string;
  let name: string;
  let requestedVariables: Array<Record<string, unknown>>;
  let includeAudit: boolean;

  try {
    namespace = readStringParam(params, "namespace", { required: true, label: "Namespace" });
    name = readStringParam(params, "name", { required: true, label: "Name" });
    requestedVariables = normalizeDashboardV2Variables(params.variables);
    includeAudit = readBooleanParam(params, "audit", true);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return jsonResult({ error: `Invalid update_variables_v2 parameters: ${reason}` });
  }

  let current: Awaited<ReturnType<GrafanaClient["getDashboardV2"]>>;
  try {
    current = await client.getDashboardV2(namespace, name);
    assertFullDashboardV2Resource(current, namespace, name);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return jsonResult({ error: `Failed to get V2 dashboard: ${reason}` });
  }

  // Clone the complete resource and replace exactly one spec field. This
  // preserves opaque top-level/spec fields, including layout and elements.
  const next = deepClone(current);
  next.spec.variables = requestedVariables;

  try {
    const readback = await client.replaceDashboardV2(namespace, name, next);
    return jsonResult({
      status: "updated",
      operation: "update_variables_v2",
      namespace,
      name,
      beforeResourceVersion: current.metadata.resourceVersion,
      afterResourceVersion: readback.metadata.resourceVersion,
      ...(includeAudit ? { audit: summarizeDashboardV2Variables(requestedVariables) } : {}),
      resource: readback,
    });
  } catch (err) {
    if (err instanceof DashboardV2ReadbackError) {
      return jsonResult({ error: err.message });
    }
    const reason = err instanceof Error ? err.message : String(err);
    return jsonResult({ error: `Failed to update V2 dashboard variables: ${reason}` });
  }
}

// ── Helpers ──────────────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readBooleanParam(
  params: Record<string, unknown>,
  key: string,
  defaultValue: boolean,
): boolean {
  const value = params[key];
  if (value === undefined) return defaultValue;
  if (typeof value === "boolean") return value;
  throw new Error(`${key} must be a boolean`);
}

function deepClone<T>(value: T): T {
  if (typeof structuredClone === "function") return structuredClone(value);
  return JSON.parse(JSON.stringify(value)) as T;
}

function normalizeDashboardV2Variables(
  rawVariables: unknown,
): Array<Record<string, unknown>> {
  if (!Array.isArray(rawVariables) || rawVariables.length === 0) {
    throw new Error("update_variables_v2 requires a non-empty 'variables' array.");
  }

  const names = new Set<string>();
  return rawVariables.map((rawVariable, index) => {
    if (!isRecord(rawVariable)) {
      throw new Error(`variables[${index}] must be an object.`);
    }

    if (typeof rawVariable.kind !== "string" || rawVariable.kind.trim() === "") {
      throw new Error(`variables[${index}].kind must be a non-empty string.`);
    }

    if (!isRecord(rawVariable.spec)) {
      throw new Error(`variables[${index}].spec must be an object.`);
    }

    const variableName = rawVariable.spec.name;
    if (
      typeof variableName !== "string" ||
      variableName.trim() === "" ||
      variableName !== variableName.trim()
    ) {
      throw new Error(
        `variables[${index}].spec.name must be a non-empty canonical string without leading/trailing whitespace.`,
      );
    }
    const canonicalName = variableName.trim();
    if (names.has(canonicalName)) {
      throw new Error(`variables contains duplicate canonical spec.name ${JSON.stringify(canonicalName)}.`);
    }
    names.add(canonicalName);

    return deepClone(rawVariable);
  });
}

function summarizeDashboardV2Variables(
  variables: Array<Record<string, unknown>>,
): { names: string[]; kinds: string[]; count: number } {
  return {
    names: variables.map((variable) => (variable.spec as Record<string, unknown>).name as string),
    kinds: variables.map((variable) => variable.kind as string),
    count: variables.length,
  };
}

function normalizeDashboardV2ElementUpserts(
  rawElements: unknown,
): Record<string, Record<string, unknown>> {
  if (!isRecord(rawElements)) {
    throw new Error("upsert_elements requires a non-empty 'elements' object keyed by element name.");
  }

  const entries = Object.entries(rawElements);
  if (entries.length === 0) {
    throw new Error("upsert_elements requires at least one element entry.");
  }

  const normalized: Record<string, Record<string, unknown>> = {};
  const normalizedNames = new Map<string, string>();

  for (const [rawName] of entries) {
    const name = rawName.trim();
    const firstRawName = normalizedNames.get(name);
    if (firstRawName !== undefined) {
      throw new Error(
        `elements contains duplicate normalized key ${JSON.stringify(name)} ` +
        `(from keys ${JSON.stringify(firstRawName)} and ${JSON.stringify(rawName)}).`,
      );
    }
    normalizedNames.set(name, rawName);
  }

  for (const [rawName, value] of entries) {
    const name = rawName.trim();
    if (!name) {
      throw new Error("elements contains an empty element name; use non-empty object keys.");
    }
    if (rawName !== name) {
      throw new Error(
        `elements key ${JSON.stringify(rawName)} is not canonical; leading or trailing whitespace is not allowed.`,
      );
    }
    if (!isRecord(value)) {
      throw new Error(`elements.${name} must be an object element definition.`);
    }

    if ("name" in value) {
      const nestedName = value.name;
      if (
        typeof nestedName !== "string" ||
        nestedName === "" ||
        nestedName !== nestedName.trim() ||
        nestedName !== name
      ) {
        throw new Error(
          `elements.${name}.name must match the object key "${name}"; it must be a non-empty canonical string without leading/trailing whitespace.`,
        );
      }
    }

    if ("kind" in value && typeof value.kind !== "string") {
      throw new Error(`elements.${name}.kind must be a string when provided.`);
    }

    if ("spec" in value && !isRecord(value.spec)) {
      throw new Error(`elements.${name}.spec must be an object when provided.`);
    }

    normalized[name] = deepClone(value);
  }

  return normalized;
}

function readDashboardV2ElementMapForUpsert(
  resource: { spec: Record<string, unknown> },
  namespace: string,
  name: string,
): Record<string, unknown> {
  const currentElements = resource.spec.elements;
  if (currentElements === undefined) return {};
  if (!isRecord(currentElements)) {
    throw new Error(
      `Grafana V2 dashboard ${namespace}/${name} has unsupported spec.elements shape for upsert_elements; expected an object map or undefined.`,
    );
  }

  const normalizedNames = new Map<string, string>();
  for (const [rawKey] of Object.entries(currentElements)) {
    const normalizedKey = rawKey.trim();
    const firstRawKey = normalizedNames.get(normalizedKey);
    if (firstRawKey !== undefined) {
      throw new Error(
        `Grafana V2 dashboard ${namespace}/${name} spec.elements contains duplicate normalized key ` +
        `${JSON.stringify(normalizedKey)} (from keys ${JSON.stringify(firstRawKey)} and ${JSON.stringify(rawKey)}).`,
      );
    }
    normalizedNames.set(normalizedKey, rawKey);
    if (rawKey === "" || rawKey !== normalizedKey) {
      throw new Error(
        `Grafana V2 dashboard ${namespace}/${name} spec.elements key ${JSON.stringify(rawKey)} is not canonical.`,
      );
    }

    const value = currentElements[rawKey];
    if (!isRecord(value)) {
      throw new Error(`Grafana V2 dashboard ${namespace}/${name} spec.elements.${rawKey} must be an object element definition.`);
    }
    if ("name" in value) {
      const nestedName = value.name;
      if (
        typeof nestedName !== "string" ||
        nestedName === "" ||
        nestedName !== nestedName.trim() ||
        nestedName !== rawKey
      ) {
        throw new Error(
          `Grafana V2 dashboard ${namespace}/${name} spec.elements.${rawKey}.name must match the object key "${rawKey}"; it must be a non-empty canonical string without leading/trailing whitespace.`,
        );
      }
    }
  }
  return currentElements;
}

function mergeDashboardV2Elements(
  currentElements: Record<string, unknown>,
  requestedElements: Record<string, Record<string, unknown>>,
): Record<string, unknown> {
  const nextElements = deepClone(currentElements);
  for (const [name, element] of Object.entries(requestedElements)) {
    nextElements[name] = deepClone(element);
  }
  return nextElements;
}

function summarizeDashboardV2ElementChanges(
  beforeElements: Record<string, unknown>,
  afterElements: Record<string, unknown>,
  requestedElements: Record<string, Record<string, unknown>>,
) {
  const added: string[] = [];
  const replaced: string[] = [];
  const unchanged: string[] = [];

  for (const [name, requested] of Object.entries(requestedElements)) {
    if (!Object.hasOwn(beforeElements, name)) {
      added.push(name);
      continue;
    }

    if (isDeepStrictEqual(beforeElements[name], requested)) {
      unchanged.push(name);
      continue;
    }

    replaced.push(name);
  }

  return {
    requested: Object.keys(requestedElements),
    added,
    replaced,
    unchanged,
    totalAfter: Object.keys(afterElements).length,
  };
}

function assertFullDashboardV2Resource(
  resource: unknown,
  namespace: string,
  name: string,
): asserts resource is {
  metadata: { name: string; resourceVersion: string };
  spec: Record<string, unknown>;
  status: unknown;
} & Record<string, unknown> {
  if (!isRecord(resource)) {
    throw new Error(`Grafana V2 dashboard ${namespace}/${name} did not return an object resource.`);
  }

  const metadata = isRecord(resource.metadata) ? resource.metadata : undefined;
  const spec = isRecord(resource.spec) ? resource.spec : undefined;
  const resourceVersion = metadata?.resourceVersion;

  if (!metadata || typeof metadata.name !== "string" || metadata.name !== name) {
    throw new Error(`Grafana V2 dashboard ${namespace}/${name} is missing metadata.name=${JSON.stringify(name)}.`);
  }
  if (typeof resourceVersion !== "string" || resourceVersion.trim() === "") {
    throw new Error(`Grafana V2 dashboard ${namespace}/${name} is missing metadata.resourceVersion.`);
  }
  if (!spec) {
    throw new Error(`Grafana V2 dashboard ${namespace}/${name} is missing spec.`);
  }
  if (!("status" in resource) || resource.status === undefined) {
    throw new Error(`Grafana V2 dashboard ${namespace}/${name} is missing status.`);
  }
}

function findPanel(
  panels: Panel[],
  panelId: number | undefined,
  panelTitle: string | undefined,
): Panel | undefined {
  if (panelId !== undefined) {
    return panels.find((p) => p.id === panelId);
  }
  if (panelTitle !== undefined) {
    const lower = panelTitle.toLowerCase();
    return panels.find((p) =>
      ((p.title as string) ?? "").toLowerCase().includes(lower),
    );
  }
  return undefined;
}

function computeNextGridPos(panels: Panel[]): GridPos {
  if (panels.length === 0) {
    return { x: 0, y: 0, w: 12, h: 8 };
  }

  let maxBottom = 0;
  for (const p of panels) {
    const gp = p.gridPos as GridPos | undefined;
    if (gp) {
      const bottom = gp.y + gp.h;
      if (bottom > maxBottom) maxBottom = bottom;
    }
  }

  return { x: 0, y: maxBottom, w: 12, h: 8 };
}

async function saveDashboard(
  client: GrafanaClient,
  dashboard: Record<string, unknown>,
  meta: Record<string, unknown> | undefined,
  operation: string,
  affectedPanel?: { id: number; title: string },
  changedFields?: string[],
  queryValidation?: QueryValidation,
) {
  try {
    const result = await client.createDashboard({
      dashboard,
      folderUid: (meta?.folderUid as string) ?? undefined,
      message: `Updated by Grafana Lens agent (${operation})`,
      overwrite: true,
    });

    const response: Record<string, unknown> = {
      status: "updated",
      uid: result.uid,
      url: client.dashboardUrl(result.uid),
      version: result.version,
      operation,
      panelCount: ((dashboard.panels as Panel[]) ?? []).length,
      message: `Dashboard updated successfully (${operation}).`,
    };

    if (affectedPanel) {
      response.affectedPanel = affectedPanel;
    }
    if (changedFields) {
      response.changedFields = changedFields;
    }
    if (queryValidation) {
      response.queryValidation = queryValidation;
    }

    return jsonResult(response);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return jsonResult({ error: `Failed to update dashboard: ${reason}` });
  }
}
