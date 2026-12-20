export class CommandError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
export function check(ok, message, code = 'INVALID') {
  if (!ok) throw new CommandError(code, message);
}
