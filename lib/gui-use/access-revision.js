/**
 * Process-wide revision of everything that grants or withdraws access behind a
 * GUI read: consent, domain permissions, kill switch, user stop, pairing, device
 * registry and releases. Bumped where such a change is stored. Comparing states
 * would miss "revoked and granted again"; a counter cannot. It only drops
 * remembered views and never takes part in an access decision.
 */

let revision = 0;

export function bumpAccessRevision() {
  revision += 1;
}

export const accessRevision = () => revision;
