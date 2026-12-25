import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { chooseDelegationProfile } from '../lib/delegation-profile-choice.js';

function pick(first, second, { locked = false, archived = false, harness = 'claude' } = {}) {
  const now = Date.now();
  const profiles = ['profile:a', 'profile:b'].map((id,i) => ({
    id, harness, label:id, isolation:'profile', status: i && archived ? 'archived' : 'active',
    authMethod:'oauth', identityGeneration:1,
  }));
  return chooseDelegationProfile({
    registry:{ profiles }, pinned:profiles[0], model:'claude-opus-5-5', now,
    readLimits: scopes => Object.entries(scopes[harness].credentialProfileId === 'profile:a' ? first : second)
      .map(([rateLimitType, utilization]) => ({
        ...scopes[harness], harness, rateLimitType, resetsAt:new Date(now+3600000).toISOString(),
        ...(typeof utilization === 'object' ? utilization : { utilization }),
      })),
    readLockouts: scopes => locked && scopes[harness].credentialProfileId === 'profile:b'
      ? [{ harness, model:'claude-opus-5-5' }] : [],
  });
}

test('lowest remaining window wins, including model-specific caps', () => {
  assert.equal(pick({five_hour:90,seven_day:10},{five_hour:30,seven_day:60}),'profile:b');
  assert.equal(pick({five_hour:30,seven_day:60},{five_hour:20,seven_day:90}),'profile:a');
  assert.equal(pick({seven_day_opus:90},{seven_day_opus:20,seven_day_sonnet:100}),'profile:b');
  assert.equal(pick({'codex:five_hour':90},{'codex:five_hour':50},{harness:'codex'}),'profile:b');
});

test('missing, old, partial and tied readings preserve pin', () => {
  for (const row of [{}, {stale:true}, {expired:true}, {scopeMismatch:true}, {credentialProfileGeneration:2}, {utilization:80}]) {
    assert.equal(pick({five_hour:80},{five_hour:{utilization:80,...row}}),'profile:a');
    if (Object.keys(row).length && !('utilization' in row))
      assert.equal(pick({five_hour:80},{five_hour:{utilization:10,...row}}),'profile:a');
  }
  assert.equal(pick({five_hour:80,seven_day:60},{five_hour:10}),'profile:a');
  assert.equal(pick({},{five_hour:10}),'profile:a');
});

test('skip archived or locked alternate', () => {
  for (const opts of [{locked:true},{archived:true}])
    assert.equal(pick({seven_day:80},{seven_day:10},opts),'profile:a');
});

function pickExpiring(first, second, opts = {}) {
  const now = Date.now();
  const hours = value => new Date(now + value * 3600000).toISOString();
  const profiles = ['profile:a', 'profile:b'].map(id => ({
    id, harness:'claude', label:id, isolation:'profile', status:'active', authMethod:'oauth', identityGeneration:1,
  }));
  return chooseDelegationProfile({
    registry:{ profiles }, pinned:profiles[0], model:'claude-opus-5-5', now, hardFreePercent:opts.hardFreePercent,
    readLimits: scopes => {
      const quota = scopes.claude.credentialProfileId === 'profile:a' ? first : second;
      return [
        { rateLimitType:'five_hour', utilization:quota.fiveHour ?? 10, resetsAt:hours(3) },
        { rateLimitType:'seven_day', utilization:quota.week, resetsAt:hours(quota.resetIn) },
      ].map(row => ({ ...scopes.claude, harness:'claude', observedAt:new Date(now).toISOString(), ...row }));
    },
    readLockouts: scopes => opts.locked && scopes.claude.credentialProfileId === 'profile:b'
      ? [{ harness:'claude', model:'claude-opus-5-5' }] : [],
  });
}

test('quota about to expire wins over the larger free quota', () => {
  assert.equal(pickExpiring({week:10,resetIn:120},{week:50,resetIn:20}),'profile:b');
  // The earlier of two expiring accounts goes first.
  assert.equal(pickExpiring({week:30,resetIn:40},{week:50,resetIn:20}),'profile:b');
  assert.equal(pickExpiring({week:50,resetIn:20},{week:30,resetIn:40}),'profile:a');
});

test('expiring quota does not beat a lockout, the five-hour threshold or a small remainder', () => {
  assert.equal(pickExpiring({week:10,resetIn:120},{week:50,resetIn:20},{locked:true}),'profile:a');
  assert.equal(pickExpiring({week:10,resetIn:120},{week:50,resetIn:20,fiveHour:96}),'profile:a');
  // The configured threshold counts, not only the default one.
  assert.equal(pickExpiring({week:10,resetIn:120},{week:50,resetIn:20,fiveHour:90}),'profile:b');
  assert.equal(pickExpiring({week:10,resetIn:120},{week:50,resetIn:20,fiveHour:90},{hardFreePercent:20}),'profile:a');
  assert.equal(pickExpiring({week:10,resetIn:120},{week:85,resetIn:20}),'profile:a');
  assert.equal(pickExpiring({week:10,resetIn:120},{week:50,resetIn:60}),'profile:a');
});
