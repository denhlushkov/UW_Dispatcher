import type { Logger } from '../../platform/logger.js';
import { NotFoundError, ValidationError } from '../../shared/errors.js';
import { currentUserId, generateApiKey, hashApiKey } from './actor.js';
import type { UserId } from './domain/monitor.js';
import { API_KEY_PREFIX, type User } from './domain/user.js';
import type { UsersRepository } from './ports.js';

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export class UsersService {
  constructor(
    private readonly users: UsersRepository,
    private readonly logger: Logger,
  ) {}

  /** SC-01. The raw key is returned exactly once and never stored or logged. */
  async register(email: string): Promise<{ user: User; apiKey: string }> {
    const normalized = email.trim().toLowerCase();
    if (!EMAIL.test(normalized) || normalized.length > 254) {
      throw new ValidationError('invalid email', [
        { path: 'email', message: 'must be an email address' },
      ]);
    }
    const apiKey = generateApiKey();
    const user = await this.users.create({ email: normalized, apiKeyHash: hashApiKey(apiKey) });
    this.logger.info({ registeredUserId: user.id }, 'user registered');
    return { user, apiKey };
  }

  /** Returns null for unknown or malformed keys; the caller decides how to reject. */
  async authenticate(apiKey: string): Promise<UserId | null> {
    if (!apiKey.startsWith(API_KEY_PREFIX)) return null;
    return this.users.findIdByApiKeyHash(hashApiKey(apiKey));
  }

  async me(): Promise<User> {
    const user = await this.users.get(currentUserId());
    if (!user) throw new NotFoundError('user');
    return user;
  }
}
