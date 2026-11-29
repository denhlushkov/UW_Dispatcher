import { describe, expect, it } from 'vitest';

import { channelConfigIssues, publicChannelConfig, severityRank } from './alert-channel.js';
import { monitorSettingsIssues, type MonitorSettings } from './monitor.js';

const valid: MonitorSettings = {
  name: 'api',
  intervalSeconds: 60,
  target: {
    url: 'https://example.com/health',
    method: 'GET',
    expectedStatus: [200],
    timeoutMs: 5000,
  },
  policy: { degradedLatencyMs: 2000, failureThreshold: 3, recoveryThreshold: 2 },
};

/** Paths of the issues; every issue must also explain itself (API clients show the message). */
function paths(settings: MonitorSettings): string[] {
  const issues = monitorSettingsIssues(settings);
  for (const issue of issues) expect(issue.message, issue.path).toMatch(/[a-z]{3}/);
  return issues.map((issue) => issue.path);
}

function withTarget(target: Partial<MonitorSettings['target']>): MonitorSettings {
  return { ...valid, target: { ...valid.target, ...target } };
}

function withPolicy(policy: Partial<MonitorSettings['policy']>): MonitorSettings {
  return { ...valid, policy: { ...valid.policy, ...policy } };
}

/** The same limits as the DB CHECKs in migrations/0001_init.sql: the domain is checked first. */
describe('monitorSettingsIssues', () => {
  it('accepts a valid monitor', () => {
    expect(monitorSettingsIssues(valid)).toEqual([]);
  });

  it.each([
    ['', ['name']],
    ['   ', ['name']],
    ['x', []], // 1 character is the minimum, not below it (mutation survivor)
    ['x'.repeat(100), []],
    ['x'.repeat(101), ['name']],
  ])('name %j', (name, expected) => {
    expect(paths({ ...valid, name })).toEqual(expected);
  });

  it.each([
    ['ftp://example.com', ['url']],
    ['not a url', ['url']],
    ['http://example.com', []],
  ])('url %s', (url, expected) => {
    expect(paths(withTarget({ url }))).toEqual(expected);
  });

  it.each([
    [29, ['intervalSeconds']],
    [30, []],
    [3600, []],
    [3601, ['intervalSeconds']],
    [60.5, ['intervalSeconds']],
  ])('intervalSeconds %d', (intervalSeconds, expected) => {
    expect(paths({ ...valid, intervalSeconds })).toEqual(expected);
  });

  it.each([
    [99, ['timeoutMs', 'degradedLatencyMs']],
    [100, ['degradedLatencyMs']],
    [30_000, []],
    [30_001, ['timeoutMs']],
  ])('timeoutMs %d (degradedLatencyMs 2000)', (timeoutMs, expected) => {
    expect(paths(withTarget({ timeoutMs }))).toEqual(expected);
  });

  it('degradedLatencyMs must be positive and strictly below timeoutMs', () => {
    expect(paths(withPolicy({ degradedLatencyMs: 0 }))).toEqual(['degradedLatencyMs']);
    expect(paths(withPolicy({ degradedLatencyMs: 4999 }))).toEqual([]);
    expect(paths(withPolicy({ degradedLatencyMs: 5000 }))).toEqual(['degradedLatencyMs']);
    expect(monitorSettingsIssues(withPolicy({ degradedLatencyMs: 5000 }))[0]?.message).toMatch(
      /less than timeoutMs/,
    );
  });

  it.each([
    [[], ['expectedStatus']],
    [[99], ['expectedStatus']],
    [[100, 599], []],
    [[600], ['expectedStatus']],
    [[200, 600], ['expectedStatus']], // one bad code among good ones (mutation survivor: some -> every)
    [Array.from({ length: 20 }, (_, i) => 200 + i), []],
    [Array.from({ length: 21 }, (_, i) => 200 + i), ['expectedStatus']],
  ])('expectedStatus %j', (expectedStatus, expected) => {
    expect(paths(withTarget({ expectedStatus }))).toEqual(expected);
  });

  it.each([
    ['failureThreshold', 0, ['failureThreshold']],
    ['failureThreshold', 1, []],
    ['failureThreshold', 10, []],
    ['failureThreshold', 11, ['failureThreshold']],
    ['recoveryThreshold', 0, ['recoveryThreshold']],
    ['recoveryThreshold', 10, []],
    ['recoveryThreshold', 11, ['recoveryThreshold']],
  ] as const)('%s %d', (field, value, expected) => {
    expect(paths(withPolicy({ [field]: value }))).toEqual(expected);
  });

  it('reports every broken field at once', () => {
    expect(
      paths({ ...valid, name: '', intervalSeconds: 1, target: { ...valid.target, url: 'x' } }),
    ).toEqual(['name', 'url', 'intervalSeconds']);
  });
});

describe('alert channel rules', () => {
  it('severity rank: down outranks degraded', () => {
    expect(severityRank('down')).toBeGreaterThan(severityRank('degraded'));
  });

  it.each([
    [{ kind: 'telegram', chatId: '-1001234567890' }, []],
    [{ kind: 'telegram', chatId: '@ops_alerts' }, []],
    [{ kind: 'telegram', chatId: '12345' }, []], // positive ids are valid too (survivor: -? -> -)
    [{ kind: 'telegram', chatId: 'x12345' }, ['config.chatId']], // anchors (survivor: ^ removed)
    [{ kind: 'telegram', chatId: '12345x' }, ['config.chatId']], // anchors (survivor: $ removed)
    [{ kind: 'telegram', chatId: 'ops' }, ['config.chatId']],
    [{ kind: 'email', to: 'ops@example.com' }, []],
    [{ kind: 'email', to: 'ops@' }, ['config.to']],
    [{ kind: 'email', to: 'bad ops@example.com' }, ['config.to']], // anchors (survivors)
    [{ kind: 'email', to: 'ops@example.com bad' }, ['config.to']],
    [{ kind: 'webhook', url: 'http://hooks.example.com/x', signingSecret: 'x'.repeat(16) }, []], // plain http is allowed
    [{ kind: 'webhook', url: 'https://hooks.example.com/x', signingSecret: 'x'.repeat(16) }, []],
    [
      { kind: 'webhook', url: 'ftp://hooks.example.com', signingSecret: 'x'.repeat(15) },
      ['config.url', 'config.signingSecret'],
    ],
  ] as const)('%j', (config, expected) => {
    const issues = channelConfigIssues(config);
    for (const issue of issues) expect(issue.message, issue.path).toMatch(/[a-z]{3}/);
    expect(issues.map((issue) => issue.path)).toEqual(expected);
  });

  it('never exposes the webhook signing secret (NFR-07)', () => {
    expect(
      publicChannelConfig({
        kind: 'webhook',
        url: 'https://h.example.com',
        signingSecret: 's3cret-s3cret-s3cret',
      }),
    ).toEqual({
      kind: 'webhook',
      url: 'https://h.example.com',
      signingSecret: '[redacted]',
    });
    expect(publicChannelConfig({ kind: 'email', to: 'a@b.cd' })).toEqual({
      kind: 'email',
      to: 'a@b.cd',
    });
  });
});
