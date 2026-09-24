/** A known domain failure whose message is safe to return to a tool caller. */
export class DomainError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryableByModel = true
  ) {
    super(message);
    this.name = "DomainError";
  }
}
