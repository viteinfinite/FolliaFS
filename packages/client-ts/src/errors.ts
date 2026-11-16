// Errors thrown by the client.
//
// A server error carries the server's whole JSON body (`error.body`): for a
// conflict, the diff, the current version and the commits since; for an
// invalid commit, the validation errors. One class per status, so callers
// can write `if (error instanceof ConflictError)`.

/** The JSON body of a server error: `status` plus whatever that status carries. */
export interface ErrorBody {
  status: string;
  message?: string;
  [key: string]: unknown;
}

/** Any structured error from the server. */
export class FolliaError extends Error {
  readonly status: string;
  readonly body: ErrorBody;

  constructor(body: ErrorBody) {
    super(describe(body));
    this.name = "FolliaError";
    this.status = body.status;
    this.body = body;
  }
}

/** Something changed since it was read: re-read and redo the change. */
export class ConflictError extends FolliaError {
  override name = "ConflictError";
}

/** The request was refused as written (bad arguments, schema errors). */
export class InvalidError extends FolliaError {
  override name = "InvalidError";
}

export class NotFoundError extends FolliaError {
  override name = "NotFoundError";
}

/** The token cannot do this, or is unknown, expired or revoked. */
export class ForbiddenError extends FolliaError {
  override name = "ForbiddenError";
}

export class TooLargeError extends FolliaError {
  override name = "TooLargeError";
}

/** A regex matched a different number of times than expected. */
export class MatchCountError extends FolliaError {
  override name = "MatchCountError";
}

/** The namespace was restored to another epoch: re-read. */
export class EpochChangedError extends FolliaError {
  override name = "EpochChangedError";
}

/** A snapshot read asked for history that is no longer kept. */
export class SnapshotExpiredError extends FolliaError {
  override name = "SnapshotExpiredError";
}

/**
 * A live update named a session that is no longer the file's session (it
 * ended, the server restarted, the namespace was restored): reload the
 * file and open it again; never replay old updates into a new session.
 */
export class StaleSessionError extends FolliaError {
  override name = "StaleSessionError";
}

/** The server failed unexpectedly; details stay in its logs. */
export class InternalServerError extends FolliaError {
  override name = "InternalServerError";
}

/**
 * The connection could not be opened, or was lost before the reply came.
 * A request that failed this way may or may not have been applied.
 */
export class TransportError extends Error {
  override name = "TransportError";
}

/** The client was closed with `close()`. */
export class ClientClosedError extends Error {
  override name = "ClientClosedError";

  constructor() {
    super("the client was closed");
  }
}

const ERROR_CLASSES: Record<string, new (body: ErrorBody) => FolliaError> = {
  conflict: ConflictError,
  invalid: InvalidError,
  not_found: NotFoundError,
  forbidden: ForbiddenError,
  too_large: TooLargeError,
  match_count: MatchCountError,
  epoch_changed: EpochChangedError,
  snapshot_expired: SnapshotExpiredError,
  stale_session: StaleSessionError,
  internal: InternalServerError,
};

/** The typed error for a server error body; `FolliaError` for a status this client does not know. */
export function errorFromBody(body: unknown): FolliaError {
  const normalized = isErrorBody(body) ? body : { status: "unknown", message: "malformed error body" };
  const ErrorClass = ERROR_CLASSES[normalized.status] ?? FolliaError;
  return new ErrorClass(normalized);
}

function isErrorBody(value: unknown): value is ErrorBody {
  return typeof value === "object" && value !== null && typeof (value as ErrorBody).status === "string";
}

function describe(body: ErrorBody): string {
  return typeof body.message === "string" ? `${body.status}: ${body.message}` : body.status;
}
