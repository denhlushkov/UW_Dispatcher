import { describe, expect, it } from 'vitest';

import { runInContext } from '../../platform/context.js';
import { createLogger } from '../../platform/logger.js';
import { NotFoundError, UnauthenticatedError, ValidationError } from '../../shared/errors.js';
import { ChannelsService } from './channels.service.js';
import type { ChannelId } from './domain/alert-channel.js';
import type { MonitorId, MonitorSettings } from './domain/monitor.js';
import { createMemoryCatalog } from './memory.js';
import { MonitorsService } from './monitors.service.js';
import type { MonitorChanged } from './ports.js';
import { UsersService } from './users.service.js';

const logger = createLogger({ LOG_LEVEL: 'silent', NODE_ENV: 'test' });
const clock = { now: () => new Date('2026-11-29T12:00:00Z') };

const settings: MonitorSettings = {
  name: 'api',
  intervalSeconds: 60,
  target: {
    url: 'https://api.example.com/health',
    method: 'GET',
    expectedStatus: [200],
    timeoutMs: 5000,
  },
  policy: { degradedLatencyMs: 1000, failureThreshold: 3, recoveryThreshold: 2 },
};

const as = <T>(actorId: string, fn: () => Promise<T>): Promise<T> =>
  runInContext({ bpId: 'bp', kind: 'http', actorId }, fn);

interface Catalog {
  users: UsersService;
  channels: ChannelsService;
  monitors: MonitorsService;
  changes: MonitorChanged[];
}

function catalog(
  onChanged: (change: MonitorChanged) => Promise<void> = () => Promise.resolve(),
): Catalog {
  const repos = createMemoryCatalog(clock);
  const changes: MonitorChanged[] = [];
  return {
    users: new UsersService(repos.users, logger),
    channels: new ChannelsService(repos.channels, logger),
    monitors: new MonitorsService(
      repos.monitors,
      (change) => {
        changes.push(change);
        return onChanged(change);
      },
      logger,
    ),
    changes,
  };
}

describe('UsersService (SC-01)', () => {
  it('normalises the email, issues a uwk_ key once and authenticates by it', async () => {
    const { users } = catalog();
    const { user, apiKey } = await users.register('  Ops@Example.COM ');
    expect(user.email).toBe('ops@example.com');
    expect(apiKey).toMatch(/^uwk_[A-Za-z0-9_-]{43}$/);
    expect(await users.authenticate(apiKey)).toBe(user.id);
    expect(await users.authenticate(`${apiKey}x`)).toBeNull();
    expect(await users.authenticate('Bearer-without-prefix')).toBeNull();
    expect(await as(user.id, () => users.me())).toEqual(user);
  });

  it('rejects malformed emails and anonymous "me"', async () => {
    const { users } = catalog();
    await expect(users.register('not-an-email')).rejects.toBeInstanceOf(ValidationError);
    await expect(users.register(`${'a'.repeat(250)}@x.io`)).rejects.toBeInstanceOf(ValidationError);
    await expect(users.me()).rejects.toBeInstanceOf(UnauthenticatedError);
    await expect(as('ghost', () => users.me())).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('ChannelsService (FR-07)', () => {
  it('validates name and config before storing', async () => {
    const { channels } = catalog();
    const create = (name: string): Promise<unknown> =>
      as('alice', () => channels.create(name, { kind: 'email', to: 'ops@example.com' }));
    await expect(create('  ')).rejects.toBeInstanceOf(ValidationError);
    await expect(create('x'.repeat(101))).rejects.toBeInstanceOf(ValidationError);
    await expect(
      as('alice', () => channels.create('t', { kind: 'telegram', chatId: 'nope' })),
    ).rejects.toMatchObject({
      issues: [{ path: 'config.chatId' }],
    });
    expect(await create('  ops  ')).toMatchObject({ name: 'ops', enabled: true });
  });

  it('removes only own channels', async () => {
    const { channels } = catalog();
    const channel = await as('alice', () =>
      channels.create('ops', { kind: 'email', to: 'a@b.cd' }),
    );
    await expect(as('bob', () => channels.remove(channel.id))).rejects.toBeInstanceOf(
      NotFoundError,
    );
    await as('alice', () => channels.remove(channel.id));
    expect(await as('alice', () => channels.list())).toEqual([]);
    expect(await as('alice', () => channels.ownedIds())).toEqual([channel.id]); // history stays scoped
    expect(await channels.getMany([])).toEqual([]);
  });
});

describe('MonitorsService (FR-02, SC-02, SC-06)', () => {
  it('publishes MonitorChanged for create, pause, resume and delete — and pause twice only once', async () => {
    const { monitors, changes } = catalog();
    const monitor = await as('alice', () => monitors.create({ ...settings, subscriptions: [] }));
    await as('alice', () => monitors.pause(monitor.id));
    await as('alice', () => monitors.pause(monitor.id));
    await as('alice', () => monitors.resume(monitor.id));
    await as('alice', () => monitors.remove(monitor.id));
    expect(changes.map((c) => c.status)).toEqual(['active', 'paused', 'active', 'deleted']);
  });

  it('a failed propagation (Redis down) does not fail the request', async () => {
    const { monitors, changes } = catalog(() => Promise.reject(new Error('redis is down')));
    const monitor = await as('alice', () => monitors.create({ ...settings, subscriptions: [] }));
    expect(monitor.name).toBe('api');
    expect(changes).toHaveLength(1);
  });

  it('rejects duplicate channels and invalid merged settings; foreign monitors are not found', async () => {
    const { monitors } = catalog();
    const channelId = 'c-1' as ChannelId;
    await expect(
      as('alice', () =>
        monitors.create({
          ...settings,
          subscriptions: [
            { channelId, minSeverity: 'degraded' },
            { channelId, minSeverity: 'down' },
          ],
        }),
      ),
    ).rejects.toMatchObject({ issues: [{ path: 'channels' }] });

    const monitor = await as('alice', () => monitors.create({ ...settings, subscriptions: [] }));
    await expect(
      as('alice', () => monitors.update(monitor.id, 1, { timeoutMs: 500 })),
    ).rejects.toMatchObject({
      issues: [{ path: 'degradedLatencyMs' }], // 1000 is not below the new 500
    });
    await expect(
      as('bob', () => monitors.update(monitor.id, 1, { name: 'x' })),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(as('bob', () => monitors.remove(monitor.id))).rejects.toBeInstanceOf(
      NotFoundError,
    );
    await expect(as('bob', () => monitors.pause(monitor.id))).rejects.toBeInstanceOf(NotFoundError);
    await expect(as('bob', () => monitors.subscriptions(monitor.id))).rejects.toBeInstanceOf(
      NotFoundError,
    );
    expect(await as('alice', () => monitors.subscriptions(monitor.id))).toEqual([]);
  });

  it('a patch keeps unspecified fields and bumps the version', async () => {
    const { monitors } = catalog();
    const monitor = await as('alice', () => monitors.create({ ...settings, subscriptions: [] }));
    const updated = await as('alice', () =>
      monitors.update(monitor.id, 1, { intervalSeconds: 300, method: 'HEAD' }),
    );
    expect(updated).toMatchObject({
      version: 2,
      intervalSeconds: 300,
      target: { method: 'HEAD', url: settings.target.url },
    });
    expect(await monitors.getMany([])).toEqual([]);
    expect(await monitors.subscriptionsFor([])).toEqual([]);
    expect(await monitors.findActive('missing' as MonitorId)).toBeNull();
    expect((await monitors.listSchedulable()).map((m) => m.intervalSeconds)).toEqual([300]);
  });
});
