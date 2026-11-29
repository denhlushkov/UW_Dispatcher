import type { UserId } from './monitor.js';

export interface User {
  id: UserId;
  email: string;
  createdAt: Date;
}

/** Recognisable prefix: leaked keys are easy to find by secret scanners. */
export const API_KEY_PREFIX = 'uwk_';
