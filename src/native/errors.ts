export type ApiErrorCode =
  | "bad_request"
  | "unauthorized"
  | "not_found"
  | "method_not_allowed"
  | "conflict"
  | "precondition_required"
  | "read_only"
  | "too_large"
  | "range_not_satisfiable"
  | "rate_limited";

const STATUS: Record<ApiErrorCode, number> = {
  bad_request: 400,
  unauthorized: 401,
  not_found: 404,
  method_not_allowed: 405,
  conflict: 409,
  precondition_required: 428,
  read_only: 403,
  too_large: 413,
  range_not_satisfiable: 416,
  rate_limited: 429,
};

/** An expected failure whose message is safe to show to an authenticated client. */
export class ApiError extends Error {
  readonly code: ApiErrorCode;
  readonly status: number;
  readonly details: Record<string, unknown>;

  constructor(code: ApiErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.code = code;
    this.status = STATUS[code];
    this.details = details;
  }
}
