/** Durable, secret-free integration profile metadata. Authentication material stays in adapter-owned stores. */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { writeJsonAtomic } from '../persist/atomic-write.js';
import { resolveDataPath } from '../runtime-paths.js';
import { createLegacyProfile, normalizeCredentialProfile } from './contract.js';

export const PROFILE_REGISTRY_VERSION = 1;

export function resolveProfileRegistryPath(input = {}) {
  return String(input.filePath || '').trim() || resolveDataPath('integration-profiles.json');
}

export function loadProfileRegistry(input = {}) {
  const filePath = resolveProfileRegistryPath(input);
  if (!fs.existsSync(filePath)) return { version: PROFILE_REGISTRY_VERSION, profiles: [], defaults: {} };
  let parsed;
  try { parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')); }
  catch { throw Object.assign(new Error('profile_registry_unavailable'), { code: 'profile_registry_unavailable' }); }
  const profiles = Array.isArray(parsed?.profiles) ? parsed.profiles.map(normalizeCredentialProfile) : [];
  return { version: PROFILE_REGISTRY_VERSION, profiles, defaults: sanitizeDefaults(parsed?.defaults), historyCutoff: typeof parsed?.historyCutoff === 'string' ? parsed.historyCutoff : '', legacyDefaultsSeeded: parsed?.legacyDefaultsSeeded === true };
}

export function saveProfileRegistry(document, input = {}) {
  const filePath = resolveProfileRegistryPath(input);
  const dir = path.dirname(filePath);
  if (dir && !fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const profiles = Array.isArray(document?.profiles) ? document.profiles.map(normalizeCredentialProfile) : [];
  const ids = new Set();
  for (const profile of profiles) {
    if (ids.has(profile.id)) throw Object.assign(new Error('profile_duplicate'), { code: 'profile_duplicate' });
    ids.add(profile.id);
  }
  const defaults = sanitizeDefaults(document?.defaults);
  for (const [harness, id] of Object.entries(defaults)) {
    if (!profiles.some(profile => profile.id === id && profile.harness === harness && profile.status === 'active')) {
      throw Object.assign(new Error('profile_default_invalid'), { code: 'profile_default_invalid' });
    }
  }
  writeJsonAtomic(filePath, { version: PROFILE_REGISTRY_VERSION, profiles, defaults, historyCutoff: String(document.historyCutoff || ''), legacyDefaultsSeeded: document.legacyDefaultsSeeded === true });
}

export function ensureLegacyProfile(harness, input = {}) {
  const document = loadProfileRegistry(input);
  const profile = createLegacyProfile(harness);
  let changed = false;
  if (!document.profiles.some(row => row.id === profile.id)) {
    document.profiles = [...document.profiles, profile];
    if (!document.defaults[harness]) document.defaults[harness] = profile.id;
    changed = true;
  }
  if (seedLegacyProfileDefaults(document)) changed = true;
  if (changed) saveProfileRegistry(document, input);
  return document.profiles.find(row => row.id === profile.id);
}


function sanitizeDefaults(value) {
  const result = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return result;
  for (const [harness, id] of Object.entries(value)) {
    if (/^[a-z0-9][a-z0-9_-]{0,63}$/.test(harness) && typeof id === 'string') result[harness] = id;
  }
  return result;
}

export function newCredentialProfileId() { return `profile:${randomUUID()}`; }

/** Upgrade registries written before legacy defaults existed, once only. */
export function seedLegacyProfileDefaults(document) {
  if (document.legacyDefaultsSeeded === true) return false;
  for (const profile of document.profiles) {
    if (profile.id === `legacy:${profile.harness}` && profile.status === 'active' && !document.defaults[profile.harness]) {
      document.defaults[profile.harness] = profile.id;
    }
  }
  document.legacyDefaultsSeeded = true;
  return true;
}
