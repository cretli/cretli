import { networkInterfaces } from 'node:os';
import { isIP } from 'node:net';
import { isPrivateAddress } from '../apk/remote-origins.js';
import { getSessionIdFromRequest, isBrowserOwnerSessionActive } from '../auth.js';

const address = (ip) => String(ip || '').toLowerCase().replace(/^::ffff:/, '').split('%')[0];

// Never infer a separate device from a client header. A browser on the controlled
// desktop can reach this server through any of the host's own interface addresses.
export function isSeparateOwnerDevice(req) {
  const peer = address(req.socket?.remoteAddress);
  if (!isIP(peer) || !isPrivateAddress(peer) || peer === '::1' || peer.startsWith('127.')
    || peer === address(req.socket?.localAddress) || req.headers.authorization
    || Object.keys(req.headers).some(key => key === 'forwarded' || key.startsWith('x-forwarded-') || key === 'x-real-ip')
    || !isBrowserOwnerSessionActive(getSessionIdFromRequest(req))) return false;
  try {
    const interfaces = Object.values(networkInterfaces()).flat();
    return interfaces.length > 0 && !interfaces.some(entry => address(entry?.address) === peer);
  } catch {
    return false;
  }
}
