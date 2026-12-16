/**
 * Bounded perf labels for POST /api/mcp/bridge/call (loop-block attribution and
 * the per-tool latency histogram).
 *
 * The tool name comes from the request body, so it is untrusted and unbounded.
 * Labels are therefore drawn from a fixed pool:
 * - builtin tools: the name only when it is a registered builtin tool, else
 *   `unknown`;
 * - external tools: `<runtime>/<tool>` for the first `externalCap` distinct
 *   names seen by this process, every later one goes to `ext:other`;
 * - anything unparseable: `unknown`.
 * A flood of unique names can never push real rows out of the histogram.
 */
import { decodeMcpToolName, resolveMcpBuiltinToolName } from './mcp-tool-names.js';

export const BRIDGE_LABEL_UNKNOWN = 'unknown';
export const BRIDGE_LABEL_EXTERNAL_OVERFLOW = 'ext:other';
export const DEFAULT_EXTERNAL_LABEL_CAP = 32;

/**
 * @param {unknown} value
 * @returns {string}
 */
function sanitizePart(value) {
  return String(value || '').replace(/[^\w.@-]+/g, '_').slice(0, 48);
}

/**
 * @param {{ builtinRuntimeName: string, builtinNames: () => Iterable<string>, externalCap?: number }} options
 *   `builtinNames` is read lazily (once) so the catalog is loaded on first use, not at import.
 * @returns {{ label: (rawName: unknown) => string, externalLabelCount: () => number }}
 */
export function createBridgeToolLabeler({ builtinRuntimeName, builtinNames, externalCap = DEFAULT_EXTERNAL_LABEL_CAP }) {
  /** @type {Set<string> | null} */
  let builtin = null;
  /** @type {Set<string>} */
  const external = new Set();
  const isBuiltin = (name) => {
    builtin ||= new Set(builtinNames());
    return builtin.has(name);
  };
  /** @param {string} name */
  const builtinLabel = (name) => {
    const canonical = resolveMcpBuiltinToolName(name);
    return isBuiltin(canonical) ? canonical : BRIDGE_LABEL_UNKNOWN;
  };
  /** @param {string} runtime @param {string} tool */
  const externalLabel = (runtime, tool) => {
    const label = `${sanitizePart(runtime)}/${sanitizePart(tool)}`;
    if (external.has(label)) return label;
    if (external.size >= externalCap) return BRIDGE_LABEL_EXTERNAL_OVERFLOW;
    external.add(label);
    return label;
  };
  return {
    label(rawName) {
      const encoded = String(rawName || '').trim();
      if (!encoded) return '';
      const decoded = decodeMcpToolName(encoded.startsWith('mcp__') ? encoded : `mcp__${encoded}`);
      if (decoded?.toolName) {
        return decoded.runtimeName === builtinRuntimeName
          ? builtinLabel(decoded.toolName)
          : externalLabel(decoded.runtimeName, decoded.toolName);
      }
      // A bare name (no server part) can only be a builtin tool.
      return builtinLabel(encoded);
    },
    externalLabelCount: () => external.size,
  };
}
