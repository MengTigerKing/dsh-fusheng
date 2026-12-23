/**
 * A stable adapter-boundary error. `code` is safe to branch on; `message` is
 * for local diagnostics and should be localized by the UI when displayed.
 */
export class AdapterError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {{cause?: unknown, details?: object}} [options]
   */
  constructor(code, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'AdapterError';
    this.code = code;
    if (options.details !== undefined) this.details = options.details;
  }
}

export function isAdapterError(error, code) {
  return error instanceof AdapterError && (code === undefined || error.code === code);
}
