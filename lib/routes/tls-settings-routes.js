import { createHash, X509Certificate } from 'node:crypto';
import net from 'node:net';
import { createSecureContext } from 'node:tls';
import { readTlsMaterials } from '../server-tls.js';

const PEM_CERT_BLOCK_RE = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;

/** @type {WeakMap<object, () => string>} */
const activeCertificateReaders = new WeakMap();

/**
 * Returns the live TLS certificate chain PEM registered for the Express app,
 * including updates applied by `/api/settings/tls/reload`.
 * @param {object} app
 * @returns {string}
 */
export function getActiveTlsCertificate(app) {
  return activeCertificateReaders.get(app)?.() || '';
}

function publicChain(pem) {
  const certs = pem.match(PEM_CERT_BLOCK_RE) || [];
  return certs.map((cert) => new X509Certificate(cert).toString()).join('\n');
}

/**
 * Verify whether `subject` was cryptographically issued and signed by `issuer`.
 * @param {X509Certificate} subject
 * @param {X509Certificate} issuer
 * @returns {boolean}
 */
function isIssuedAndSignedBy(subject, issuer) {
  try {
    return subject.checkIssued(issuer) && subject.verify(issuer.publicKey);
  } catch {
    return false;
  }
}

/**
 * Select the pinned CA from an active TLS certificate chain: the last `CA:TRUE`
 * certificate reachable from the leaf (`certs[0]`) through verified issuer links.
 * Non-certificate PEM blocks (such as private keys) are ignored and the returned
 * `caPem` is re-encoded from the selected `X509Certificate` only.
 *
 * @param {string} pem
 * @returns {{ leaf: X509Certificate, ca: X509Certificate, caPem: string, caFingerprint: string } | null}
 */
export function selectPinnedCaFromChain(pem) {
  if (typeof pem !== 'string' || !pem) return null;
  const blocks = pem.match(PEM_CERT_BLOCK_RE) || [];
  if (blocks.length < 2) return null;
  /** @type {X509Certificate[]} */
  const certs = [];
  for (const block of blocks) {
    try {
      certs.push(new X509Certificate(block));
    } catch {
      return null;
    }
  }
  let current = certs[0];
  const used = new Set([0]);
  /** @type {X509Certificate | null} */
  let lastVerifiedCa = null;
  for (let step = 0; step < certs.length - 1; step += 1) {
    let nextIndex = -1;
    for (let i = 1; i < certs.length; i += 1) {
      if (used.has(i)) continue;
      const candidate = certs[i];
      if (!candidate.ca || candidate.raw.equals(current.raw)) continue;
      if (isIssuedAndSignedBy(current, candidate)) {
        nextIndex = i;
        break;
      }
    }
    if (nextIndex === -1) break;
    used.add(nextIndex);
    current = certs[nextIndex];
    lastVerifiedCa = current;
    if (isIssuedAndSignedBy(current, current)) break;
  }
  if (!lastVerifiedCa) return null;
  return {
    leaf: certs[0],
    ca: lastVerifiedCa,
    caPem: lastVerifiedCa.toString(),
    caFingerprint: createHash('sha256').update(lastVerifiedCa.raw).digest('hex'),
  };
}

/**
 * Validate a Host header against the leaf certificate's Subject Alternative Name
 * entries (DNS with single-level wildcard only, or IP address; never CN fallback)
 * and return its canonical `https://host[:port]` origin.
 *
 * @param {X509Certificate} leafCert
 * @param {string | string[] | undefined} rawHostHeader
 * @returns {{ ok: true, origin: string, host: string } | { ok: false, error: 'hostNotInCertificate' }}
 */
export function resolveCanonicalHttpsOriginForCertificate(leafCert, rawHostHeader) {
  const raw = Array.isArray(rawHostHeader) ? rawHostHeader[0] : rawHostHeader;
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed || /[\s/?#@\\,]/.test(trimmed) || trimmed.endsWith(':')) {
    return { ok: false, error: 'hostNotInCertificate' };
  }
  let parsed;
  try {
    parsed = new URL(`https://${trimmed}`);
  } catch {
    return { ok: false, error: 'hostNotInCertificate' };
  }
  if (
    parsed.protocol !== 'https:'
    || !parsed.hostname
    || parsed.username
    || parsed.password
    || parsed.pathname !== '/'
    || parsed.search
    || parsed.hash
    || parsed.port === '0'
  ) {
    return { ok: false, error: 'hostNotInCertificate' };
  }
  const bareHost = parsed.hostname.startsWith('[') && parsed.hostname.endsWith(']')
    ? parsed.hostname.slice(1, -1)
    : parsed.hostname;
  let matched = false;
  try {
    if (net.isIP(bareHost) !== 0) {
      matched = Boolean(leafCert.checkIP(bareHost));
    } else {
      matched = Boolean(leafCert.checkHost(bareHost, {
        subject: 'never',
        wildcards: true,
        partialWildcards: false,
        multiLabelWildcards: false,
      }));
    }
  } catch {
    matched = false;
  }
  if (!matched) return { ok: false, error: 'hostNotInCertificate' };
  return { ok: true, origin: parsed.origin, host: bareHost };
}

/** Public metadata only; never return the configured private key. */
export function describeCertificate(pem, now = Date.now()) {
  const cert = new X509Certificate(pem);
  const from = Date.parse(cert.validFrom);
  const until = Date.parse(cert.validTo);
  return {
    subject: cert.subject,
    issuer: cert.issuer,
    subjectAltName: cert.subjectAltName || '',
    fingerprint: cert.fingerprint256,
    revision: createHash('sha256').update(publicChain(pem)).digest('hex'),
    validFrom: new Date(from).toISOString(),
    validTo: new Date(until).toISOString(),
    status: now < from ? 'notYetValid' : now >= until ? 'expired' : until - now < 30 * 86400000 ? 'expiring' : 'valid',
    selfSigned: cert.checkIssued(cert) && cert.verify(cert.publicKey),
  };
}

/** Register after session authentication and widget restrictions. */
export function registerTlsSettingsRoutes(app, { server, certificate, keyPath, certPath }) {
  let activeCertificate = certificate;
  const enabled = !!certificate;
  activeCertificateReaders.set(app, () => (enabled ? String(activeCertificate || '') : ''));
  // Public CA endpoint: verified on the client by SHA-256 fingerprint from the pairing QR.
  app.get('/api/tls/ca.pem', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!enabled || !activeCertificate) {
      return res.status(409).json({ ok: false, code: 'httpsDisabled', error: 'httpsDisabled' });
    }
    const selected = selectPinnedCaFromChain(activeCertificate);
    if (!selected) {
      return res.status(409).json({ ok: false, code: 'noCaInChain', error: 'noCaInChain' });
    }
    return res.type('application/x-pem-file').attachment('cretli-ca.pem').send(selected.caPem);
  });
  app.use('/api/settings/tls', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.mcpIntegration || req.widgetAccess) return res.status(403).json({ ok: false, error: 'sessionRequired' });
    next();
  });
  function snapshot() {
    if (!enabled) return { ok: true, enabled: false };
    const active = describeCertificate(activeCertificate);
    let pending = null;
    let fileError = false;
    try {
      const material = readTlsMaterials(keyPath, certPath);
      createSecureContext(material);
      const disk = describeCertificate(material.cert);
      if (disk.revision !== active.revision) pending = disk;
    } catch {
      fileError = true;
    }
    return { ok: true, enabled: true, active, pending, fileError };
  }
  app.get('/api/settings/tls', (_req, res) => res.json(snapshot()));
  app.get('/api/settings/tls/certificate', (_req, res) => {
    if (!enabled) return res.status(409).json({ ok: false, error: 'httpsDisabled' });
    // Re-encode each certificate so unexpected PEM blocks can never be downloaded.
    const pem = publicChain(activeCertificate);
    res.type('application/x-pem-file').attachment('cretli-certificate-chain.pem').send(pem);
  });
  app.post('/api/settings/tls/reload', (req, res) => {
    if (!enabled) return res.status(409).json({ ok: false, error: 'httpsDisabled' });
    try {
      const material = readTlsMaterials(keyPath, certPath);
      const next = describeCertificate(material.cert);
      if (req.body?.revision !== next.revision) {
        return res.status(409).json({ ok: false, error: 'certificateChanged' });
      }
      if (next.status === 'expired' || next.status === 'notYetValid') {
        return res.status(400).json({ ok: false, error: 'certificateInvalid' });
      }
      // Validate the pair before mutating the live server. Existing sockets stay open.
      createSecureContext(material);
      server.setSecureContext({ ...material, minVersion: 'TLSv1.2', maxVersion: 'TLSv1.3' });
      activeCertificate = material.cert;
      return res.json(snapshot());
    } catch {
      return res.status(400).json({ ok: false, error: 'certificateFilesInvalid' });
    }
  });
}
