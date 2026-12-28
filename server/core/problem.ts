/** Something the visitor can understand and act on. Everything else is reported as an internal error. */
export class Problem extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, message: string, code = "") {
    super(message);
    this.status = status;
    this.code = code || ({ 401: "sign_in", 403: "forbidden", 404: "not_found", 409: "conflict", 429: "too_many" }[status] ?? "invalid");
  }
}
