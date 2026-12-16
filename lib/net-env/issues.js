import { isIP } from 'node:net';

export const DEBUG_PORTS = [9222, 9229, 9230, 5858, 6006];

/** Linux command that re-registers the WSL2 Windows binary handler and persists it across binfmt reloads. */
export const WSL_INTEROP_REPAIR_COMMAND = "sudo sh -c 'echo :WSLInterop:M::MZ::/init:PF > /proc/sys/fs/binfmt_misc/register && mkdir -p /etc/binfmt.d && echo :WSLInterop:M::MZ::/init:PF > /etc/binfmt.d/WSLInterop.conf'";

/** Elevated PowerShell command that marks a Windows network as Private. */
/** `ss` prints a dual-stack wildcard listener as `*`; it accepts IPv4 like `0.0.0.0`. */
const isWildcard = (address) => address === '0.0.0.0' || address === '::' || address === '*';

export function lanProfileCommand(interfaceAlias) {
  return `Set-NetConnectionProfile -InterfaceAlias '${String(interfaceAlias).replace(/'/g, "''")}' -NetworkCategory Private`;
}

/** Elevated PowerShell that prints WSL's own startup errors (e.g. a failed mirrored network setup). */
export const WSL_NETWORK_EVENTS_COMMAND = "Get-WinEvent -LogName Application -MaxEvents 200 | Where-Object ProviderName -eq 'WSL' | Select-Object -First 10 TimeCreated, Message";

const isLoopbackAddress = (address) => ['127.0.0.1', '::1'].includes(address);

export function classifyIssues({ platform, networkingMode, listeners, portproxy, wslAddresses, availability, wslConfig = null, lanProfile = null, reasons = [], interopBinfmt = null }) {
  const issues = [];
  const add = (code, level, description, command = null, needsAdmin = false, needsWslRestart = false) =>
    issues.push({ code, level, description, command, needsAdmin, needsWslRestart });
  for (const listener of listeners) {
    if (['127.0.0.1', '::1'].includes(listener.address)) {
      add('loopback-only', 'info', `Port ${listener.port} listens only on loopback.`, `ss -ltnp 'sport = :${listener.port}'`);
    }
  }
  if (platform !== 'wsl2') return issues;
  const interopReason = reasons.find((r) => r.source === 'interop');
  const interopBroken = availability && availability.interop === false
    && (interopReason?.code === 'WSL_INTEROP_BROKEN' || interopReason?.code === 'ENOEXEC' || interopBinfmt === false);
  if (interopBroken) {
    add(
      'wsl-interop-broken',
      'error',
      'WSL Windows interop is unavailable (the binfmt_misc WSLInterop handler is missing or disabled), so Cretli cannot run Windows tools or the Windows helper.',
      WSL_INTEROP_REPAIR_COMMAND,
      false,
    );
  }
  const nat = networkingMode === 'nat';
  const mirrored = networkingMode === 'mirrored';
  // WSL silently falls back to `none` when Windows cannot build the configured network (for example
  // mirrored mode next to a VPN driver, or stale Hyper-V switch state): LAN devices then reach nothing.
  const configuredMode = wslConfig?.networkingMode || null;
  if (networkingMode === 'none' || (configuredMode && networkingMode && configuredMode !== networkingMode)) {
    const none = networkingMode === 'none';
    add('networking-mode-fallback', none ? 'error' : 'warning',
      `WSL runs with networkingMode=${networkingMode}${configuredMode ? ` although .wslconfig asks for ${configuredMode}` : ''}`
      + (none ? ': WSL has no network, so Windows and LAN devices cannot reach Cretli.' : '.')
      + ' Either WSL was not restarted after .wslconfig changed, or Windows could not set up the configured network: check the WSL entries in the Windows Application log'
      + ' (a VPN adapter or stale Hyper-V network state are common causes), fix it, then restart WSL (a Windows restart may be needed).',
      `${WSL_NETWORK_EVENTS_COMMAND}\nwsl --shutdown`, true, true);
  }
  if (lanProfile?.category === 'Public') {
    // Cretli's firewall rules (helper and manual commands) are scoped to Private and Domain.
    add('lan-profile-public', 'warning', `The Windows network on "${lanProfile.interfaceAlias}" is Public, so the firewall blocks LAN devices from every port Cretli exposes. Switch it to Private if this is a trusted network.`,
      lanProfileCommand(lanProfile.interfaceAlias), true);
  }
  for (const rule of portproxy) {
    const remove = `netsh interface portproxy delete ${isIP(rule.listenAddress) === 6 ? 'v6' : 'v4'}to${isIP(rule.connectAddress) === 6 ? 'v6' : 'v4'} listenaddress=${rule.listenAddress} listenport=${rule.listenPort}`;
    if (rule.listenAddress === '0.0.0.0' && (DEBUG_PORTS.includes(rule.listenPort) || DEBUG_PORTS.includes(rule.connectPort))) {
      add('unsafe-debug-proxy', 'error', `Port ${rule.listenPort} exposes a debugger to the local network.`, remove, true);
    }
    if (mirrored && !isLoopbackAddress(rule.connectAddress)) {
      // In mirrored mode WSL shares the Windows ports, so a portproxy listener (iphlpsvc) holds the
      // port itself: a WSL server on it fails with EADDRINUSE. These are leftovers from NAT mode.
      const shadowed = availability.listeners && listeners.some((l) => l.port === rule.listenPort && !isLoopbackAddress(l.address));
      if (shadowed) {
        add('mirrored-proxy-conflict', 'error', `Port ${rule.listenPort} is held by a Windows portproxy rule (to ${rule.connectAddress}:${rule.connectPort}). In mirrored mode WSL shares Windows ports, so the rule blocks the WSL server on that port. Remove the rule; mirrored mode needs no forwarding.`, remove, true);
      } else {
        add('stale-nat-proxy', 'warning', `Port ${rule.listenPort} has a Windows portproxy rule (to ${rule.connectAddress}:${rule.connectPort}) left over from NAT mode. In mirrored mode it only reserves the port; a WSL server started on it later will fail with EADDRINUSE.`, remove, true);
      }
      continue;
    }
    // A foreign destination may belong to another host; only current WSL IPs
    // and stale NAT destinations can be checked against local listeners.
    const current = wslAddresses.includes(rule.connectAddress);
    if (nat && availability.wslAddresses && !current && !['127.0.0.1', '::1'].includes(rule.connectAddress)) {
      add('stale-wsl-address', 'warning', `Proxy port ${rule.listenPort} targets an address different from the current WSL addresses.`, remove, true);
    } else if ((current || ['127.0.0.1', '::1'].includes(rule.connectAddress)) && availability.listeners &&
      !listeners.some((l) => l.port === rule.connectPort && (l.address === rule.connectAddress || isWildcard(l.address)))) {
      add('dead-proxy', 'warning', `Proxy port ${rule.listenPort} has no matching listener on destination port ${rule.connectPort}.`, remove, true);
    }
  }
  if (nat && availability.portproxy && availability.wslAddresses) {
    for (const l of listeners.filter((l) => l.address === '0.0.0.0' || l.address === '*')) {
      if (!portproxy.some((r) => r.connectPort === l.port && wslAddresses.includes(r.connectAddress) && !['127.0.0.1', '::1'].includes(r.listenAddress))) {
        add('missing-proxy', 'warning', `Port ${l.port} listens on all IPv4 addresses but has no current Windows forwarding rule; LAN reachability is not configured.`,
          DEBUG_PORTS.includes(l.port) ? `ss -ltnp 'sport = :${l.port}'` : `netsh interface portproxy add v4tov4 listenaddress=<WINDOWS_LAN_IP> listenport=${l.port} connectaddress=${wslAddresses.find((address) => isIP(address) === 4) || '<WSL_IPV4>'} connectport=${l.port}`, true);
      }
    }
  }
  if (nat) add('recommend-mirrored', 'info', 'Consider networkingMode=mirrored in [wsl2] in .wslconfig. Restarting with wsl --shutdown stops all distributions and may interrupt Docker. Check Windows/WSL support and firewall policy first.',
    'Set-NetFirewallHyperVVMSetting -Name "{40E0AC32-46A5-438A-A0B2-2B479E8F2E90}" -DefaultInboundAction Block\nNew-NetFirewallHyperVRule -Name "Cretli" -DisplayName "Cretli" -Direction Inbound -VMCreatorId "{40E0AC32-46A5-438A-A0B2-2B479E8F2E90}" -Protocol TCP -LocalPorts 3011\nwsl --shutdown', true, true);
  return issues;
}
