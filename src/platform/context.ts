import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

import { UnauthenticatedError } from '../shared/errors.js';

/**
 * Business-process context (adr/0007). One root hook per entry point opens it — the Fastify
 * `onRequest` hook, the job wrapper of the scheduler, `main()` of a process — and everything
 * awaited inside reads it: the logger mixin takes `bpId` from here, services take the actor.
 * Nothing else passes these values as arguments.
 */
type ContextKind = 'http' | 'job' | 'process';

export interface ProcessContext {
  readonly bpId: string;
  readonly kind: ContextKind;
  /** Job name for `kind: 'job'`. */
  readonly job?: string;
  /** Authenticated initiator; set by the auth hook after the context is opened. */
  actorId?: string;
}

const storage = new AsyncLocalStorage<ProcessContext>();

export function newBpId(): string {
  return randomUUID();
}

export function runInContext<T>(context: ProcessContext, fn: () => T): T {
  return storage.run(context, fn);
}

export function currentContext(): ProcessContext | undefined {
  return storage.getStore();
}

export function setActor(actorId: string): void {
  const context = storage.getStore();
  if (!context) throw new Error('setActor() called outside of a business-process context');
  context.actorId = actorId;
}

/** The initiating user. Throws instead of returning undefined, so a missing auth is loud. */
export function requireActorId(): string {
  const actorId = storage.getStore()?.actorId;
  if (actorId === undefined) throw new UnauthenticatedError('authentication required');
  return actorId;
}

export function currentBpId(): string | null {
  return storage.getStore()?.bpId ?? null;
}
