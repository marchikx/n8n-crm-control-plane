/** A CRM answered with a non-2xx status. The status decides whether the same request may be retried. */
export class CrmHttpError extends Error {
  constructor(
    operation: string,
    public readonly status: number,
    public readonly body: string,
  ) {
    super(`${operation} failed (${status}): ${body}`);
    this.name = 'CrmHttpError';
  }

  /** Refused for rate limiting, so nothing was applied. Salesforce says so with 403 REQUEST_LIMIT_EXCEEDED. */
  get rateLimited(): boolean {
    return this.status === 429 || (this.status === 403 && this.body.includes('REQUEST_LIMIT_EXCEEDED'));
  }
}

/** The action itself is wrong (missing field, adapter not configured). Retrying the same request cannot help. */
export class InvalidActionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidActionError';
  }
}
