import base from './playwright.config.js';

export default {
  ...base,
  testMatch: 'settings-navigation.spec.js',
  webServer: {
    ...base.webServer,
    env: { ...base.webServer.env, CRETLI_FRONT_BUNDLE: 'prod' },
  },
};
