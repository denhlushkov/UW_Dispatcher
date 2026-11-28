import { createHash, randomBytes } from 'node:crypto';

import { requireActorId } from '../../platform/context.js';
import type { UserId } from './domain/monitor.js';
import { API_KEY_PREFIX } from './domain/user.js';

/** The initiating user of the current business process (set by the API auth hook). */
export function currentUserId(): UserId {
  return requireActorId() as UserId;
}

export function generateApiKey(): string {
  return `${API_KEY_PREFIX}${randomBytes(32).toString('base64url')}`;
}

/** Only the SHA-256 of a key is stored (NFR-07); the raw key is shown to the user once. */
export function hashApiKey(apiKey: string): string {
  return createHash('sha256').update(apiKey).digest('hex');
}
