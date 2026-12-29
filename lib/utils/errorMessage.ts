import { isError } from './is-error.js';

export function errorMessage(err: unknown): string {
  if (isError(err)) {
    return err.message;
  }
  // Node.js leaves the message empty when no address of a host is reachable
  if (err instanceof AggregateError) {
    const reasons = err.errors.filter(isError).map(({ message }) => message);
    if (reasons.length > 0) {
      return reasons.join('; ');
    }
  }
  return String(err);
}
