/** Per-component identity, including owner sessions served over LAN HTTP. Not an access token. */
export function createDesktopClient() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) => n.toString(16).padStart(2, '0')).join('');
}
