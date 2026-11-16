// @follia/client: read, list, batch, commit, revert, log, subscribe and leases over one
// WebSocket to a Follia namespace. Zero runtime dependencies; uses the
// global WebSocket (Node 22+, browsers).
//
//   const client = await connect({ url: "ws://localhost:8787", namespace: "demo", token });
//   const { files, head_seq } = await client.read(["data/prices.json"]);
//   await client.subscribe("data/", { sinceSeq: head_seq, onChange: (change) => console.log(change.seq) });

export { connect, FolliaClient, type ConnectOptions, type SubscriptionHandle } from "./client.js";
export type { BackoffOptions } from "./backoff.js";
export type { WebSocketConstructor } from "./connection.js";
export {
  ClientClosedError,
  ConflictError,
  EpochChangedError,
  type ErrorBody,
  FolliaError,
  ForbiddenError,
  InternalServerError,
  InvalidError,
  MatchCountError,
  NotFoundError,
  SnapshotExpiredError,
  StaleSessionError,
  TooLargeError,
  TransportError,
} from "./errors.js";
export type { SubscribeOptions } from "./subscription.js";
export type * from "./types.js";
