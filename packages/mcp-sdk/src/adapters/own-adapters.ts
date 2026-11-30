import type { MCPServerAdapter } from "../types";

/**
 * Phase 6.4 — L2M's own in-process tool adapters (built-in tools, workflow
 * tools). The write gate trusts what they declare only for these instances:
 * another adapter registered under the same id is not one of them. Wrappers
 * (runtime limits, recording) keep the adapter's definition object, so the
 * mark is that object.
 */
const OWN_DEFINITIONS = new WeakSet<object>();

export function markL2mOwnToolAdapter(definition: object): void {
  OWN_DEFINITIONS.add(definition);
}

export function isL2mOwnToolAdapter(adapter: Pick<MCPServerAdapter, "definition"> | undefined): boolean {
  return adapter !== undefined && OWN_DEFINITIONS.has(adapter.definition);
}

/**
 * L2M's in-process demo adapter (`mock-mcp`): L2M wrote its tools, so the ones it lists here count as read-only in
 * L2M (they also carry `readOnlyHint`). Only the built-in Echo test model's demo tool call relies on this; the
 * write gate does not. Like the mark above, it holds only for the instances L2M creates, never for another adapter
 * registered under the same id.
 */
const DEMO_READ_ONLY_TOOLS = new WeakMap<object, ReadonlySet<string>>();

export function markL2mDemoToolAdapter(definition: object, readOnlyTools: readonly string[]): void {
  DEMO_READ_ONLY_TOOLS.set(definition, new Set(readOnlyTools));
}

export function isL2mDemoReadOnlyTool(adapter: Pick<MCPServerAdapter, "definition"> | undefined, toolName: string): boolean {
  return adapter !== undefined && DEMO_READ_ONLY_TOOLS.get(adapter.definition)?.has(toolName) === true;
}
