import { apkService } from '../../apk/service.js';
import { remoteOrigins } from '../../apk/remote-origins.js';
import { getNetEnvReport, getPortExposureService } from '../../port-exposure/runtime.js';
import { getLanHost } from '../../lan-host.js';
import { getBuiltinMcpRuntimeDeps } from './runtime-deps.js';
import { resolveCretliToolContext } from './tool-context.js';
import { mcpToolResult } from './result.js';

const schema = (properties, required = []) => ({ type: 'object', properties, required });
const defaultDeps = { service: apkService, netReport: getNetEnvReport, exposure: getPortExposureService, lanHost: getLanHost, origins: remoteOrigins };
let deps = { ...defaultDeps };
export function setApkToolsDeps(overrides = {}) { deps = { ...defaultDeps, ...overrides }; }
/** Origin built from the configured LAN host, or null when the server does not look reachable there. */
async function guessLanOrigin(network) {
  const report = await deps.netReport({ refresh: true }).catch(() => null); const host = report?.cretli?.lanHost || deps.lanHost();
  const exposure = await deps.exposure().list({ refresh: true }).catch(() => null);
  const entry = exposure?.exposures?.find((row) => row.port === network.port && row.state === 'active');
  const listeners = (report?.listeners || []).filter((row) => row.port === network.port);
  const hostReachable = entry || (listeners.some((row) => row.address !== '127.0.0.1' && row.address !== '::1') && report?.platform !== 'wsl2');
  const blockedNetwork = report?.platform === 'wsl2' && report?.lanProfile?.category === 'Public';
  const probeFailed = entry?.reachability?.state === 'unreachable';
  if (!host || !report?.cretli?.lanExposed || !hostReachable || blockedNetwork || probeFailed) return null;
  const urlHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `${network.useHttps ? 'https' : 'http'}://${urlHost}:${network.port}`;
}

export const APK_MCP_TOOLS = [
  { name: 'apk_publish', readOnly: false, description: 'Validate, snapshot and publish an APK from the calling chat\'s project. Returns the private network feed and download links.', inputSchema: schema({ path: { type: 'string' }, app_id: { type: 'string' }, label: { type: 'string' } }, ['path']), async handler(args, { session }) {
    const ctx = resolveCretliToolContext(session); const { release, token } = await deps.service.publish({ workspaceFolder: ctx.workspaceFolder, path: args.path, appId: args.app_id, label: args.label });
    const network = getBuiltinMcpRuntimeDeps().apkNetwork || { port: 3011, useHttps: false };
    // An address a signed-in device already used (LAN or VPN) beats guessing from port and firewall state.
    let origins = deps.origins.list(network);
    if (!origins.length) {
      const guessed = await guessLanOrigin(network);
      if (!guessed) return mcpToolResult('APK published, but Cretli is not reachable on the LAN. Check port_status and net_env.', { release, error: 'lan-not-exposed', hint: 'port_status / net_env' });
      origins = [guessed];
    }
    const [feedUrl, ...others] = origins.map((origin) => `${origin}/apk/${token}/`);
    return mcpToolResult(`Published ${release.packageName} ${release.versionName}: ${feedUrl}`, { release, feed_url: feedUrl, download_url: `${feedUrl}${release.releaseId}.apk`, ...(others.length ? { other_feed_urls: others } : {}) });
  } },
  { name: 'apk_list', readOnly: true, description: 'List APK releases published from the calling chat\'s project.', inputSchema: schema({}), handler(_args, { session }) { const ctx = resolveCretliToolContext(session); const releases = deps.service.list(ctx.workspaceFolder); return mcpToolResult(`${releases.length} APK releases`, { releases }); } },
  { name: 'apk_unpublish', readOnly: false, description: 'Remove one APK release published from the calling chat\'s project.', inputSchema: schema({ release_id: { type: 'string' } }, ['release_id']), async handler(args, { session }) { const ctx = resolveCretliToolContext(session); await deps.service.unpublish(args.release_id, ctx.workspaceFolder); return mcpToolResult(`Unpublished ${args.release_id}`, { removed: true }); } },
  { name: 'apk_feed_rotate', readOnly: false, description: 'Rotate the private APK feed token for the calling chat\'s project. Existing links stop working.', inputSchema: schema({}), async handler(_args, { session }) { const ctx = resolveCretliToolContext(session); const token = await deps.service.rotateFeed(ctx.workspaceFolder); return mcpToolResult('Rotated APK feed token', { token }); } },
];
