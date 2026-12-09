/** A CRM answered with a non-2xx status. The status decides whether the same request may be retried. */
export class CrmHttpError extends Error {
  constructor(
    operation: string,
    public readonly status: number,
    body: string,
  ) {
    super(`${operation} failed (${status}): ${body}`);
    this.name = 'CrmHttpError';
  }
}

/** The action itself is wrong (missing field, adapter not configured). Retrying the same request cannot help. */
export class InvalidActionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidActionError';
  }
}
