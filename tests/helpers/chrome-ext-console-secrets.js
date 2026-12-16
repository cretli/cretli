// Shared vectors exercise independent page and server sanitizers through their callers.
const pemBoundary = (kind, algorithm = '') => `-----${kind} ${algorithm}PRIVATE KEY-----`;
export const consoleSecretVectors = [
  ['normal log: rendered 12 items at /account/orders', 'normal log: rendered 12 items at /account/orders'],
  ['JWT eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature', 'JWT [redacted]'],
  ['Bearer opaque.value-123', 'Bearer [redacted]'],
  ['basic YWxhZGRpbjpvcGVuc2VzYW1l', 'basic [redacted]'],
  ['hex ' + 'abcdef12'.repeat(4), 'hex [redacted]'],
  ['base64 ' + 'AbC9+/'.repeat(7), 'base64 [redacted]'],
  ['base64url ' + 'Az_9-'.repeat(8), 'base64url [redacted]'],
  [`key ${pemBoundary('BEGIN', 'RSA ')}\nshort material\n${pemBoundary('END', 'RSA ')} end`, 'key [redacted] end'],
  [`password=${pemBoundary('BEGIN')}\nshort material\n${pemBoundary('END')}`, 'password=[redacted]'],
  [`key ${pemBoundary('BEGIN')}\npartial`, 'key [redacted]'],
  ...['password', 'passwd', 'pwd', 'pass', 'token', 'secret', 'api_key', 'apikey', 'api-key',
    'authorization', 'auth', 'cookie', 'set-cookie', 'session', 'sid', 'credential', 'private_key',
    'access_token', 'refresh_token', 'x-api-key', 'client_secret', 'session_id', 'user_password_hash', 'AUTH_TOKEN']
    .flatMap((key) => [
      [`${key}=short-value`, `${key}=[redacted]`],
      [`${key}: short-value`, `${key}: [redacted]`],
      [`"${key}":"short value"`, `"${key}":"[redacted]"`],
      [`'${key}':'short value'`, `'${key}':'[redacted]'`],
    ]),
  ['message: password=short', 'message: password=[redacted]'],
  ['password="escaped\\"secret"', 'password="[redacted]"'],
  ...['"', "'", '`'].flatMap((quote) => [
    [`password=${quote}two words secret`, `password=${quote}[redacted]`],
    [`token: ${quote}two words secret\nnormal output`, `token: ${quote}[redacted]\nnormal output`],
    [`"client_secret":${quote}two words secret\rnormal output`, `"client_secret":${quote}[redacted]\rnormal output`],
    [`password=${quote}escaped\\${quote} words secret${quote}; count=3`, `password=${quote}[redacted]${quote}; count=3`],
  ]),
  ['password="first\nsecond"; count=3', 'password="[redacted]"; count=3'],
  ['password=two words secret', 'password=[redacted]'],
  ['password: hunter2 more\nnormal output', 'password: [redacted]\nnormal output'],
  ['password hunter2', 'password [redacted]'],
  ['password two words secret', 'password [redacted]'],
  ['Authorization Bearer x', 'Authorization [redacted]'],
  ...['&', ';', ',', '}', ']', ')'].map((delimiter) =>
    [`password=two words${delimiter}count=3`, `password=[redacted]${delimiter}count=3`]),
  ['password=two words count=3', 'password=[redacted] count=3'],
  ['password=two words count: 3', 'password=[redacted] count: 3'],
  ['token=two words password=other words; count=3', 'token=[redacted] password=[redacted]; count=3'],
];

export const consoleArgumentVectors = [
  [['password', 'two words secret'], 'password [redacted]'],
  [['token:', 'two words secret'], 'token: [redacted]'],
  [['Authorization', 'Bearer x'], 'Authorization [redacted]'],
];
