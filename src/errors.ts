export type PaperflowErrorCode =
  | "NOT_FOUND"
  | "INVALID_ZIP"
  | "UNSAFE_PATH"
  | "UNSAFE_BINARY"
  | "UNSUPPORTED_ZIP_ENTRY"
  | "ZIP_LIMIT_EXCEEDED"
  | "INTAKE_LIMIT_EXCEEDED"
  | "INVALID_CONFIG"
  | "INVALID_CLAIM"
  | "IO_ERROR";

export class PaperflowError extends Error {
  readonly code: PaperflowErrorCode;
  readonly details: Record<string, unknown>;

  constructor(code: PaperflowErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "PaperflowError";
    this.code = code;
    this.details = details;
  }
}
