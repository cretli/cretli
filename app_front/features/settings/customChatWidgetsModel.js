/**
 * DOM-free model of the custom widgets settings card (customChatWidgetsSettings.js), kept apart
 * from the Lit element so it can be unit-tested in plain Node.
 */

/**
 * DOM-free view of one package row (unit-tested).
 * @param {Record<string, any>} row
 */
export function customWidgetRowView(row) {
  const errors = Array.isArray(row?.errors) ? row.errors : [];
  const csp = row?.csp && typeof row.csp === 'object' ? row.csp : {};
  const domains = Object.values(csp).filter(Array.isArray).flat().filter((entry) => typeof entry === 'string');
  /** @type {'invalid' | 'disabled' | 'approved' | 'changed' | 'denied' | 'pending'} */
  let state = 'pending';
  if (!row?.valid) state = 'invalid';
  else if (row.enabled === false) state = 'disabled';
  else if (row.consent?.decision === 'deny' && row.consent.current) state = 'denied';
  else if (row.consent?.decision === 'allow' && row.consent.current) state = 'approved';
  else if (row.consent) state = 'changed';
  return {
    type: String(row?.type || ''),
    title: String(row?.title || row?.id || ''),
    scope: row?.scope === 'global' ? 'global' : 'workspace',
    state,
    errors: errors.map((entry) => `${entry.code}${entry.path ? ` (${entry.path})` : ''}`),
    tools: Array.isArray(row?.tools) ? row.tools : [],
    domains,
    files: Array.isArray(row?.files) ? row.files : [],
    hash: String(row?.hash || ''),
    consentId: typeof row?.consent?.id === 'string' ? row.consent.id : '',
    toolsConsentId: typeof row?.toolsConsent?.id === 'string' ? row.toolsConsent.id : '',
  };
}
