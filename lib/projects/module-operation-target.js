/** Capture the target once when an operation starts; view preferences never enter it. */
/**
 * @returns {{ ok: true, workspaceId: string, moduleId: string, path: string, deviceId: string, deviceIds: readonly string[] } | { ok: false, error: string }}
 */
export function snapshotModuleOperationTarget(context, deviceId = '', deviceIds = []) {
  if (!context?.ok || !context.module || !context.identity || !context.resolvedPath) {
    return { ok: false, error: context?.source === 'ambiguous' ? 'module-selection-required' : 'module-target-unavailable' };
  }
  return Object.freeze({
    ok: true,
    workspaceId: context.identity.workspaceId,
    moduleId: context.identity.moduleId,
    path: context.resolvedPath,
    deviceId: String(deviceId || ''),
    deviceIds: Object.freeze((Array.isArray(deviceIds) ? deviceIds : [deviceId])
      .map((id) => String(id || '').trim()).filter(Boolean)),
  });
}

export function isSameOperationTarget(a, b) {
  return Boolean(a && b)
    && String(a.workspaceId || '') === String(b.workspaceId || '')
    && String(a.moduleId || '') === String(b.moduleId || '')
    && String(a.path || '') === String(b.path || '')
    && String(a.deviceId || '') === String(b.deviceId || '')
    && JSON.stringify(a.deviceIds || []) === JSON.stringify(b.deviceIds || []);
}

export function selectOperationDevice(devices, selectedId = '') {
  const candidates = Array.isArray(devices) ? devices.filter((device) => device?.id) : [];
  if (selectedId) {
    const selected = candidates.find((device) => device.id === selectedId);
    return selected ? { ok: true, device: selected } : { ok: false, error: 'device-not-found' };
  }
  if (candidates.length === 1) return { ok: true, device: candidates[0] };
  return { ok: false, error: candidates.length ? 'device-selection-required' : 'device-unavailable', candidates };
}

/** Resolve the immutable execution target from the authoritative chat row. */
export function resolveChatOperationTarget(moduleService, chat, deviceId = '', deviceIds = []) {
  const context = moduleService.resolveForChat({ chat });
  if (!context.module) return { ok: false, error: context.source === 'ambiguous' ? 'module-selection-required' : 'module-target-unavailable', context };
  const target = snapshotModuleOperationTarget(context, deviceId, deviceIds);
  return target.ok ? { ...target, context } : { ...target, context };
}
