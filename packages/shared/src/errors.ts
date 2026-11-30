export type AppErrorCode =
  | 'NOT_CONFIGURED'
  | 'UNSUPPORTED'
  | 'VALIDATION_ERROR'
  | 'AUTH_ERROR'
  | 'RATE_LIMITED'
  | 'RETRYABLE_READ_ERROR'
  | 'DEFINITE_WRITE_FAILURE'
  | 'UNKNOWN_WRITE_RESULT'
  | 'CONFLICT_ERROR'
  | 'FORBIDDEN_ERROR'
  | 'NOT_FOUND'
  | 'INTERNAL_ERROR';

export class AppError extends Error {
  public readonly code: AppErrorCode;
  public readonly httpStatus: number;
  public readonly details?: Record<string, unknown>;
  public readonly retryable: boolean;

  constructor(
    code: AppErrorCode,
    message: string,
    options?: {
      httpStatus?: number;
      details?: Record<string, unknown>;
      retryable?: boolean;
      cause?: unknown;
    }
  ) {
    super(message, { cause: options?.cause });
    this.name = 'AppError';
    this.code = code;
    this.httpStatus = options?.httpStatus ?? defaultHttpStatus(code);
    this.details = options?.details;
    this.retryable =
      options?.retryable ??
      (code === 'RATE_LIMITED' || code === 'RETRYABLE_READ_ERROR');
  }

  toJSON() {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      details: this.details,
    };
  }
}

function defaultHttpStatus(code: AppErrorCode): number {
  switch (code) {
    case 'VALIDATION_ERROR':
      return 400;
    case 'AUTH_ERROR':
      return 401;
    case 'FORBIDDEN_ERROR':
      return 403;
    case 'NOT_FOUND':
      return 404;
    case 'CONFLICT_ERROR':
      return 409;
    case 'RATE_LIMITED':
      return 429;
    case 'NOT_CONFIGURED':
    case 'UNSUPPORTED':
      return 501;
    case 'RETRYABLE_READ_ERROR':
    case 'UNKNOWN_WRITE_RESULT':
      return 502;
    case 'DEFINITE_WRITE_FAILURE':
      return 422;
    default:
      return 500;
  }
}

export function isAppError(err: unknown): err is AppError {
  return err instanceof AppError;
}
