export class CommandError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
export function check(ok, message, code = 'INVALID') {
  if (!ok) throw new CommandError(code, message);
}

// Only native error codes count. A 429, authentication error, or copied
// diagnostic in a message is not proof that a provider's balance ran out.
export const quotaCode=code=>['insufficient_quota','usage_limit_reached','usage_limit_exceeded',
  'usageLimitExceeded','quota_exhausted','QUOTA_EXHAUSTED'].includes(code);
