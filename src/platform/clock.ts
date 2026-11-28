/** Time source as a dependency: services never call `new Date()` directly, tests control time. */
export interface Clock {
  now(): Date;
}

export const systemClock: Clock = {
  now: () => new Date(),
};
