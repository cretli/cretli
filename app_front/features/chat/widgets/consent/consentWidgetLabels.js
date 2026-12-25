/** Button labels per kind and decision. */
export const DECISION_LABEL_KEYS = Object.freeze({
  port_expose: {
    once: 'chat.portExposeConsentOnce',
    session: 'chat.portExposeConsentSession',
    allow: 'chat.portExposeConsentAlways',
    deny: 'chat.portExposeConsentDeny',
  },
  browser_nav: { shared: 'chat.browserConsentShared', once: 'chat.browserConsentOnce', allow: 'chat.browserConsentAlways', deny: 'chat.browserConsentDeny' },
  // Cretli's own UI: the `allow` answer turns on the workspace allowSelfOrigin opt-in.
  browser_nav_self: { once: 'chat.browserConsentSelfOnce', allow: 'chat.browserConsentSelfAlways', deny: 'chat.browserConsentDeny' },
  chrome_ext_domain: {
    allow: 'chat.chromeExtDomainAllow',
    interact: 'chat.chromeExtDomainInteract',
    deny: 'chat.chromeExtDomainDeny',
  },
  chrome_ext_policy: {
    once: 'chat.chromeExtPolicyOnce',
    allow: 'chat.chromeExtPolicyAllow',
    deny: 'chat.chromeExtPolicyDeny',
  },
  chrome_ext_upload: { once: 'chat.chromeExtUploadOnce', deny: 'chat.chromeExtUploadDeny' },
  admin_run: { once: 'chat.adminOpen', deny: 'chat.deviceRunConsentDeny' },
  terminal_run: { once: 'chat.terminalRunOnce', deny: 'chat.deviceRunConsentDeny' },
  device_run: { once: 'chat.deviceRunConsentOnce', deny: 'chat.deviceRunConsentDeny' },
  android_test_run: { once: 'chat.androidTestConsentOnce', deny: 'chat.androidTestConsentDeny' },
  android_device_access: {
    once: 'chat.androidDeviceAccessOnce',
    session: 'chat.androidDeviceAccessSession',
    hours8: 'chat.androidDeviceAccess8h',
    hours24: 'chat.androidDeviceAccess24h',
    permanent: 'chat.androidDeviceAccessPermanent',
    deny: 'chat.androidDeviceAccessDeny',
  },
  android_device_remove: { approve: 'chat.androidDeviceRemoveApprove', deny: 'chat.androidDeviceRemoveDeny' },
  android_device_adopt: { approve: 'chat.androidDeviceAdoptApprove', approve_all: 'chat.androidDeviceAdoptApproveAll', deny: 'chat.androidDeviceAdoptDeny' },
  android_avd_assign: { approve: 'chat.androidAvdAssignApprove', clean: 'chat.androidAvdAssignClean', deny: 'chat.androidAvdAssignDeny' },
  play_release: { approve: 'chatWidgets.consent.play.approve', approve_trust: 'chatWidgets.consent.play.approveTrust', deny: 'chatWidgets.consent.play.deny' },
  desktop_agent: { grant: 'desktop.agentGrant', deny: 'desktop.agentDeny' },
  widget_trust: { once: 'chatWidgets.consent.trust.once', allow: 'chatWidgets.consent.trust.allow', deny: 'chatWidgets.consent.trust.deny' },
});

/** Short secondary descriptions explaining the scope of each decision. */
export const DECISION_HINT_KEYS = Object.freeze({
  port_expose: {
    once: 'chat.portExposeConsentOnceHint',
    session: 'chat.portExposeConsentSessionHint',
    allow: 'chat.portExposeConsentAlwaysHint',
    deny: 'chat.portExposeConsentDenyHint',
  },
  browser_nav_self: {
    once: 'chat.browserConsentSelfOnceHint',
    allow: 'chat.browserConsentSelfAlwaysHint',
  },
  chrome_ext_domain: {
    allow: 'chat.chromeExtDomainAllowHint',
    interact: 'chat.chromeExtDomainInteractHint',
    deny: 'chat.chromeExtDomainDenyHint',
  },
  chrome_ext_policy: {
    once: 'chat.chromeExtPolicyOnceHint',
    allow: 'chat.chromeExtPolicyAllowHint',
    deny: 'chat.chromeExtPolicyDenyHint',
  },
  play_release: { approve_trust: 'chatWidgets.consent.play.approveTrustHint' },
  android_device_access: {
    once: 'chat.androidDeviceAccessOnceHint',
    session: 'chat.androidDeviceAccessSessionHint',
    permanent: 'chat.androidDeviceAccessPermanentHint',
    deny: 'chat.androidDeviceAccessDenyHint',
  },
  android_device_remove: {
    approve: 'chat.androidDeviceRemoveApproveHint',
    deny: 'chat.androidDeviceRemoveDenyHint',
  },
  android_device_adopt: {
    approve: 'chat.androidDeviceAdoptApproveHint',
    approve_all: 'chat.androidDeviceAdoptApproveAllHint',
    deny: 'chat.androidDeviceAdoptDenyHint',
  },
  android_avd_assign: {
    approve: 'chat.androidAvdAssignApproveHint',
    clean: 'chat.androidAvdAssignCleanHint',
    deny: 'chat.androidAvdAssignDenyHint',
  },
});

/** Declared CSP lists of a `widget_trust` prompt and their labels. */
export const TRUST_DOMAIN_LISTS = Object.freeze([
  ['connect', 'chatWidgets.consent.trust.connect'],
  ['resource', 'chatWidgets.consent.trust.resource'],
  ['frame', 'chatWidgets.consent.trust.frame'],
  ['baseUri', 'chatWidgets.consent.trust.baseUri'],
]);
