//! The connection: a writer half behind a lock, and a reader task that
//! routes each reply to the request with the same id. Requests can be
//! pipelined: callers do not wait for each other's replies.
//!
//! The server also sends frames of its own, with an `op` and no `id`:
//! `hello` when the connection opens (its epoch and head seq),
//! `epoch_changed` just before it closes the connection because the
//! namespace was restored (contract point 11), `forbidden` just before
//! it closes the connection because the token expired or was revoked, and
//! the change stream's `change` and `resync` frames, which the reader
//! routes to their subscriptions (src/stream.rs).

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use futures_util::stream::{SplitSink, SplitStream};
use futures_util::{SinkExt, StreamExt};
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Map, Value};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::header::AUTHORIZATION;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::{self, Message};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

use crate::error::{ClientError, ErrorStatus, ServerError};
use crate::stream::{EventSender, StreamEvent, SubscribeRequest, Subscribed, Subscription};
use crate::types::{
    BatchRequest, BatchResult, BlameRequest, BlameResult, CommitRequest, CommitResult,
    LeaseRequest, LeaseResult, LeasesResult, ListResult, LogRequest, LogResult, ReadRequest,
    ReadResult, ReleaseResult, RevertRequest, RevokedToken, TokenCreateRequest, TokenList,
};

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;
type Reply = Result<Value, ClientError>;

/// A connection to one namespace.
pub struct Client {
    sink: tokio::sync::Mutex<SplitSink<Socket, Message>>,
    waiters: Arc<Mutex<Waiters>>,
    next_id: AtomicU64,
    reader: JoinHandle<()>,
    hello: Hello,
}

/// The `hello` frame the server sends when a connection opens.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
pub struct Hello {
    /// The namespace's epoch.
    pub epoch: u64,
    /// The seq of the latest commit.
    pub head_seq: u64,
}

/// Requests waiting for their reply, by id. Once the connection is gone,
/// `closed` holds the reason and no new request is accepted.
#[derive(Default)]
struct Waiters {
    by_id: HashMap<u64, oneshot::Sender<Reply>>,
    closed: Option<String>,
    /// The new epoch, when the server announced one before closing.
    epoch_changed: Option<u64>,
    /// The server's `forbidden` frame, when it refused the token before closing.
    forbidden: Option<Value>,
    /// Receives the `hello` frame; taken when it arrives.
    hello: Option<oneshot::Sender<Hello>>,
    /// The event channel of each `subscribe` request still waiting for
    /// its reply, by request id.
    pending_streams: HashMap<u64, EventSender>,
    /// The event channel of each live subscription, by subscription id.
    streams: HashMap<String, EventSender>,
}

impl Waiters {
    /// Why requests fail once the connection closed for `reason`:
    /// `epoch_changed` when the server announced a new epoch, a transport
    /// error otherwise.
    fn closed_error(&self, reason: &str) -> ClientError {
        if let Some(epoch) = self.epoch_changed {
            return ClientError::Server(ServerError::epoch_changed(epoch));
        }
        if let Some(frame) = &self.forbidden {
            let message = frame.get("message").cloned().unwrap_or(Value::Null);
            return ClientError::Server(ServerError::from_body(
                json!({ "status": "forbidden", "message": message }),
            ));
        }
        ClientError::Transport(reason.to_string())
    }
}

impl Client {
    /// Opens `<url>/v1/ns/<namespace>/ws` with `Authorization: Bearer <token>`
    /// and waits for the server's `hello` frame.
    ///
    /// A 401 or 403 on the handshake is a `forbidden` server error, a 404
    /// (the namespace does not exist) a `not_found` one; any other failure
    /// is a transport error. The token is never part of an error.
    pub async fn connect(url: &str, namespace: &str, token: &str) -> Result<Client, ClientError> {
        let endpoint = format!("{}/v1/ns/{}/ws", url.trim_end_matches('/'), namespace);
        let mut request = endpoint
            .as_str()
            .into_client_request()
            .map_err(|error| ClientError::Transport(format!("invalid URL {endpoint}: {error}")))?;
        let mut authorization =
            HeaderValue::from_str(&format!("Bearer {token}")).map_err(|_| {
                ClientError::Transport(
                    "the token contains characters not allowed in a header".into(),
                )
            })?;
        authorization.set_sensitive(true);
        request.headers_mut().insert(AUTHORIZATION, authorization);

        // wss:// needs a process-wide rustls provider; installing it twice is harmless.
        let _ = rustls::crypto::ring::default_provider().install_default();

        let (socket, _response) = tokio_tungstenite::connect_async(request)
            .await
            .map_err(handshake_error)?;
        let (sink, stream) = socket.split();
        let (hello_sender, hello_receiver) = oneshot::channel();
        let waiters = Arc::new(Mutex::new(Waiters {
            hello: Some(hello_sender),
            ..Waiters::default()
        }));
        let reader = tokio::spawn(read_replies(stream, Arc::clone(&waiters)));
        let Ok(hello) = hello_receiver.await else {
            return Err(ClientError::Transport(
                "the connection closed before the server's hello".into(),
            ));
        };
        Ok(Client {
            sink: tokio::sync::Mutex::new(sink),
            waiters,
            next_id: AtomicU64::new(1),
            reader,
            hello,
        })
    }

    /// The server's `hello`: the epoch and head seq when the connection opened.
    pub fn hello(&self) -> Hello {
        self.hello
    }

    /// The namespace's epoch when the connection opened.
    pub fn epoch(&self) -> u64 {
        self.hello.epoch
    }

    /// True once the connection is gone: every request would fail, so a
    /// long-lived caller connects again.
    pub fn is_closed(&self) -> bool {
        self.waiters.lock().unwrap().closed.is_some()
    }

    /// `read { paths, at_seq? }`: content and version of each path, or a
    /// snapshot, or per-path conditional and delta reads.
    pub async fn read(&self, request: &ReadRequest) -> Result<ReadResult, ClientError> {
        let args = serde_json::to_value(request)
            .map_err(|error| ClientError::Protocol(format!("cannot encode read: {error}")))?;
        self.typed_request("read", args).await
    }

    /// `list { prefix }`: live files under a prefix and the prefix's sequences.
    pub async fn list(&self, prefix: &str) -> Result<ListResult, ClientError> {
        self.typed_request("list", json!({ "prefix": prefix }))
            .await
    }

    /// `batch { requests }`: several reads and lists in one round trip.
    pub async fn batch(&self, requests: &[BatchRequest]) -> Result<BatchResult, ClientError> {
        self.typed_request("batch", json!({ "requests": requests }))
            .await
    }

    /// `commit { ops, reads, folders, message, idempotency_key }`, with the
    /// request's own idempotency key.
    pub async fn commit(&self, commit: &CommitRequest) -> Result<CommitResult, ClientError> {
        self.commit_with_key(commit, &commit.idempotency_key).await
    }

    /// Sends a commit under `idempotency_key`. Sending the same commit with
    /// the same key again (a retry after a lost reply) returns the original
    /// result with `replayed: true` instead of committing twice.
    pub async fn commit_with_key(
        &self,
        commit: &CommitRequest,
        idempotency_key: &str,
    ) -> Result<CommitResult, ClientError> {
        let mut args = serde_json::to_value(commit)
            .map_err(|error| ClientError::Protocol(format!("cannot encode commit: {error}")))?;
        args["idempotency_key"] = json!(idempotency_key);
        self.typed_request("commit", args).await
    }

    /// `log { path?, prefix?, before_seq?, limit? }`: commits newest first,
    /// each with the files it changed.
    pub async fn log(&self, request: &LogRequest) -> Result<LogResult, ClientError> {
        let args = serde_json::to_value(request)
            .map_err(|error| ClientError::Protocol(format!("cannot encode log: {error}")))?;
        self.typed_request("log", args).await
    }

    /// `blame { path, at_seq? }`: each line with the commit that introduced it.
    pub async fn blame(&self, request: &BlameRequest) -> Result<BlameResult, ClientError> {
        let args = serde_json::to_value(request)
            .map_err(|error| ClientError::Protocol(format!("cannot encode blame: {error}")))?;
        self.typed_request("blame", args).await
    }

    /// `revert { seq, paths?, message?, idempotency_key }`: a new commit that
    /// undoes commit `seq`. Resending the same request (same key) returns the
    /// original result with `replayed: true`.
    pub async fn revert(&self, request: &RevertRequest) -> Result<CommitResult, ClientError> {
        let args = serde_json::to_value(request)
            .map_err(|error| ClientError::Protocol(format!("cannot encode revert: {error}")))?;
        self.typed_request("revert", args).await
    }

    /// `subscribe { prefix, since_seq?, epoch? }`: the reply, then the
    /// subscription's events in order (the backlog after `since_seq`, then
    /// live changes; or a `resync`). The events end when the connection
    /// does.
    pub async fn subscribe(&self, request: &SubscribeRequest) -> Result<Subscription, ClientError> {
        let args = serde_json::to_value(request)
            .map_err(|error| ClientError::Protocol(format!("cannot encode subscribe: {error}")))?;
        let (sender, receiver) = mpsc::unbounded_channel();
        let result = self.send_request("subscribe", args, Some(sender)).await?;
        let subscribed: Subscribed = serde_json::from_value(result).map_err(|error| {
            ClientError::Protocol(format!("unexpected `subscribe` result: {error}"))
        })?;
        Ok(Subscription::new(subscribed, receiver))
    }

    /// `unsubscribe { subscription_id }`: stops a subscription; its events end.
    pub async fn unsubscribe(&self, subscription_id: &str) -> Result<(), ClientError> {
        self.request("unsubscribe", json!({ "subscription_id": subscription_id }))
            .await?;
        self.waiters.lock().unwrap().streams.remove(subscription_id);
        Ok(())
    }

    /// `lease { path, ttl_seconds?, bind_to_connection? }`: advisory editing
    /// intent. Someone else's live lease is `granted: false`, not an error.
    pub async fn lease(&self, request: &LeaseRequest) -> Result<LeaseResult, ClientError> {
        let args = serde_json::to_value(request)
            .map_err(|error| ClientError::Protocol(format!("cannot encode lease: {error}")))?;
        self.typed_request("lease", args).await
    }

    /// `release { path }`: ends a lease (its holder or an admin).
    pub async fn release(&self, path: &str) -> Result<ReleaseResult, ClientError> {
        self.typed_request("release", json!({ "path": path })).await
    }

    /// `leases { prefix }`: the live leases under a prefix the token can see.
    pub async fn leases(&self, prefix: &str) -> Result<LeasesResult, ClientError> {
        self.typed_request("leases", json!({ "prefix": prefix }))
            .await
    }

    /// `token_create`: issues a token (admins only). The result carries the
    /// secret, the only time the server ever returns it.
    pub async fn token_create(
        &self,
        request: &TokenCreateRequest,
    ) -> Result<crate::IssuedToken, ClientError> {
        let args = serde_json::to_value(request).map_err(|error| {
            ClientError::Protocol(format!("cannot encode token_create: {error}"))
        })?;
        self.typed_request("token_create", args).await
    }

    /// `token_list`: every token of the namespace, without secrets (admins only).
    pub async fn token_list(&self) -> Result<TokenList, ClientError> {
        self.typed_request("token_list", json!({})).await
    }

    /// `token_revoke`: revokes a token and closes its sockets (admins only).
    pub async fn token_revoke(&self, token_id: &str) -> Result<RevokedToken, ClientError> {
        self.typed_request("token_revoke", json!({ "token_id": token_id }))
            .await
    }

    /// Sends one request and waits for its reply. `args` must be a JSON
    /// object; its fields go next to `id` and `op` in the frame.
    pub async fn request(&self, op: &str, args: Value) -> Result<Value, ClientError> {
        self.send_request(op, args, None).await
    }

    /// Sends one request; `stream` receives the events of the subscription
    /// a `subscribe` request creates.
    async fn send_request(
        &self,
        op: &str,
        args: Value,
        stream: Option<EventSender>,
    ) -> Result<Value, ClientError> {
        let Value::Object(mut frame) = args else {
            return Err(ClientError::Protocol(
                "request arguments must be a JSON object".into(),
            ));
        };
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        frame.insert("id".into(), json!(id));
        frame.insert("op".into(), json!(op));

        let (sender, receiver) = oneshot::channel();
        self.register(id, sender, stream)?;
        if let Err(error) = self.send_frame(frame).await {
            let mut waiters = self.waiters.lock().unwrap();
            waiters.by_id.remove(&id);
            waiters.pending_streams.remove(&id);
            return Err(error);
        }
        match receiver.await {
            Ok(reply) => reply,
            Err(_) => Err(ClientError::Transport("connection closed".into())),
        }
    }

    /// Closes the connection with a normal close frame.
    pub async fn close(self) {
        let _ = self.sink.lock().await.close().await;
    }

    async fn typed_request<T: DeserializeOwned>(
        &self,
        op: &str,
        args: Value,
    ) -> Result<T, ClientError> {
        let result = self.request(op, args).await?;
        serde_json::from_value(result)
            .map_err(|error| ClientError::Protocol(format!("unexpected `{op}` result: {error}")))
    }

    fn register(
        &self,
        id: u64,
        sender: oneshot::Sender<Reply>,
        stream: Option<EventSender>,
    ) -> Result<(), ClientError> {
        let mut waiters = self.waiters.lock().unwrap();
        if let Some(reason) = &waiters.closed {
            return Err(waiters.closed_error(reason));
        }
        waiters.by_id.insert(id, sender);
        if let Some(stream) = stream {
            waiters.pending_streams.insert(id, stream);
        }
        Ok(())
    }

    async fn send_frame(&self, frame: Map<String, Value>) -> Result<(), ClientError> {
        let text = Value::Object(frame).to_string();
        self.sink
            .lock()
            .await
            .send(Message::text(text))
            .await
            .map_err(|error| ClientError::Transport(error.to_string()))
    }
}

impl Drop for Client {
    fn drop(&mut self) {
        self.reader.abort();
    }
}

/// Routes replies until the connection ends, then fails every waiting request.
async fn read_replies(mut stream: SplitStream<Socket>, waiters: Arc<Mutex<Waiters>>) {
    let reason = loop {
        match stream.next().await {
            Some(Ok(Message::Text(text))) => handle_frame(&waiters, text.as_str()),
            Some(Ok(Message::Close(_))) | None => {
                break "connection closed by the server".to_string()
            }
            // Pings are answered by tungstenite; nothing else is expected.
            Some(Ok(_)) => {}
            Some(Err(error)) => break format!("connection lost: {error}"),
        }
    };
    let mut waiters = waiters.lock().unwrap();
    for (_, sender) in std::mem::take(&mut waiters.by_id) {
        let _ = sender.send(Err(waiters.closed_error(&reason)));
    }
    // Each subscription learns why its events end, then sees the end.
    for (_, stream) in std::mem::take(&mut waiters.streams) {
        let _ = stream.send(Err(waiters.closed_error(&reason)));
    }
    waiters.pending_streams.clear();
    waiters.closed = Some(reason);
    // Dropping the sender tells `connect` the hello never came.
    waiters.hello = None;
}

/// Handles one frame: a server event (`hello`, `epoch_changed`, a change
/// stream frame), or a reply for the request with its id. Replies without a
/// known id (a reply to an unparseable frame has `id: null`) cannot be
/// routed and are dropped.
fn handle_frame(waiters: &Mutex<Waiters>, text: &str) {
    let Ok(frame) = serde_json::from_str::<Value>(text) else {
        return;
    };
    if frame.get("id").is_none() {
        handle_event(waiters, frame);
        return;
    }
    let Some(id) = frame.get("id").and_then(Value::as_u64) else {
        return;
    };
    let mut waiters = waiters.lock().unwrap();
    let Some(sender) = waiters.by_id.remove(&id) else {
        return;
    };
    let reply = reply_of(frame);
    // A subscription's route must exist before the next frame is read: the
    // backlog follows its reply immediately.
    if let Some(stream) = waiters.pending_streams.remove(&id) {
        let subscription_id = reply
            .as_ref()
            .ok()
            .and_then(|result| result.get("subscription_id"))
            .and_then(Value::as_str);
        if let Some(subscription_id) = subscription_id {
            waiters.streams.insert(subscription_id.to_string(), stream);
        }
    }
    let _ = sender.send(reply);
}

/// `{"op": "hello", ...}`, `{"op": "epoch_changed", "epoch"}`,
/// `{"op": "forbidden"}`, or a change stream frame; other events are
/// ignored.
fn handle_event(waiters: &Mutex<Waiters>, frame: Value) {
    let mut waiters = waiters.lock().unwrap();
    match frame.get("op").and_then(Value::as_str) {
        Some("change") | Some("resync") => route_stream_event(&waiters, frame),
        Some("hello") => {
            if let (Some(sender), Ok(hello)) =
                (waiters.hello.take(), serde_json::from_value::<Hello>(frame))
            {
                let _ = sender.send(hello);
            }
        }
        Some("epoch_changed") => {
            waiters.epoch_changed = frame.get("epoch").and_then(Value::as_u64);
        }
        Some("forbidden") => {
            waiters.forbidden = Some(frame);
        }
        _ => {}
    }
}

/// Sends a change to each subscription it names, a resync to its one
/// subscription. Frames for unknown subscriptions (just unsubscribed) are
/// dropped.
fn route_stream_event(waiters: &Waiters, frame: Value) {
    let Ok(event) = serde_json::from_value::<StreamEvent>(frame) else {
        return;
    };
    let targets: Vec<&String> = match &event {
        StreamEvent::Change(change) => change.subscriptions.iter().collect(),
        StreamEvent::Resync(resync) => vec![&resync.subscription_id],
    };
    for id in targets {
        if let Some(stream) = waiters.streams.get(id) {
            let _ = stream.send(Ok(event.clone()));
        }
    }
}

/// `{ id, result }` or `{ id, error }`.
fn reply_of(mut frame: Value) -> Reply {
    if let Some(error) = frame.get_mut("error") {
        return Err(ClientError::Server(ServerError::from_body(error.take())));
    }
    match frame.get_mut("result") {
        Some(result) => Ok(result.take()),
        None => Err(ClientError::Protocol(
            "reply has neither `result` nor `error`".into(),
        )),
    }
}

/// Maps a failed handshake: 401/403 become `forbidden` with the server's
/// body; another status with a structured error body (404 for a namespace
/// that does not exist) becomes that error.
fn handshake_error(error: tungstenite::Error) -> ClientError {
    let tungstenite::Error::Http(response) = error else {
        return ClientError::Transport(error.to_string());
    };
    let status = response.status().as_u16();
    let body_text = response
        .body()
        .as_deref()
        .map(String::from_utf8_lossy)
        .unwrap_or_default()
        .to_string();
    if status == 401 || status == 403 {
        let body = serde_json::from_str::<Value>(&body_text).unwrap_or_else(
            |_| json!({ "status": "forbidden", "message": format!("HTTP {status}") }),
        );
        return ClientError::Server(ServerError {
            status: ErrorStatus::Forbidden,
            body,
        });
    }
    match serde_json::from_str::<Value>(&body_text) {
        Ok(body) if body.get("status").and_then(Value::as_str).is_some() => {
            ClientError::Server(ServerError::from_body(body))
        }
        _ => ClientError::Transport(format!("handshake failed with HTTP {status}: {body_text}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    /// A tiny server that reads `count` requests, then answers them in
    /// reverse order, echoing each request's `op` as its result. Only id
    /// routing is under test here; protocol behaviour is covered by the
    /// end-to-end script against the real worker.
    async fn reversing_server(count: usize) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(tcp).await.unwrap();
            send_hello(&mut socket, 1).await;
            let mut requests = Vec::new();
            while requests.len() < count {
                if let Some(Ok(Message::Text(text))) = socket.next().await {
                    requests.push(serde_json::from_str::<Value>(text.as_str()).unwrap());
                }
            }
            for request in requests.iter().rev() {
                let reply = if request["op"] == "fail" {
                    json!({"id": request["id"], "error": {"status": "conflict", "path": "a"}})
                } else {
                    json!({"id": request["id"], "result": {"op": request["op"]}})
                };
                socket.send(Message::text(reply.to_string())).await.unwrap();
            }
            // Keep the socket open until the client is done.
            while socket.next().await.is_some() {}
        });
        format!("ws://{address}")
    }

    #[tokio::test]
    async fn pipelined_replies_reach_their_callers() {
        let url = reversing_server(3).await;
        let client = Client::connect(&url, "test", "token").await.unwrap();

        let (first, second, third) = tokio::join!(
            client.request("first", json!({})),
            client.request("second", json!({})),
            client.request("fail", json!({})),
        );
        assert_eq!(first.unwrap(), json!({"op": "first"}));
        assert_eq!(second.unwrap(), json!({"op": "second"}));
        match third {
            Err(ClientError::Server(error)) => {
                assert_eq!(error.status, ErrorStatus::Conflict);
                assert_eq!(error.body["path"], "a");
            }
            other => panic!("expected a server error, got {other:?}"),
        }
        client.close().await;
    }

    #[tokio::test]
    async fn waiting_requests_fail_when_the_server_goes_away() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(tcp).await.unwrap();
            send_hello(&mut socket, 1).await;
            let _ = socket.next().await;
            socket.close(None).await.unwrap();
        });
        let client = Client::connect(&url, "test", "token").await.unwrap();
        let reply = client.request("read", json!({})).await;
        assert!(matches!(reply, Err(ClientError::Transport(_))));
        let after = client.request("read", json!({})).await;
        assert!(matches!(after, Err(ClientError::Transport(_))));
    }

    #[tokio::test]
    async fn hello_is_captured() {
        let url = reversing_server(0).await;
        let client = Client::connect(&url, "test", "token").await.unwrap();
        assert_eq!(client.epoch(), 1);
        assert_eq!(
            client.hello(),
            Hello {
                epoch: 1,
                head_seq: 0
            }
        );
    }

    #[tokio::test]
    async fn epoch_changed_fails_waiting_and_later_requests() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(tcp).await.unwrap();
            send_hello(&mut socket, 1).await;
            let _ = socket.next().await;
            let notice = json!({"op": "epoch_changed", "epoch": 2}).to_string();
            socket.send(Message::text(notice)).await.unwrap();
            socket.close(None).await.unwrap();
        });
        let client = Client::connect(&url, "test", "token").await.unwrap();
        for _ in 0..2 {
            match client.request("read", json!({})).await {
                Err(ClientError::Server(error)) => {
                    assert_eq!(error.status, ErrorStatus::EpochChanged);
                    assert_eq!(error.body["epoch"], 2);
                }
                other => panic!("expected epoch_changed, got {other:?}"),
            }
        }
    }

    #[tokio::test]
    async fn forbidden_frame_fails_requests_as_forbidden() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(tcp).await.unwrap();
            send_hello(&mut socket, 1).await;
            let _ = socket.next().await;
            let notice =
                json!({"op": "forbidden", "message": "this token was revoked"}).to_string();
            socket.send(Message::text(notice)).await.unwrap();
            socket.close(None).await.unwrap();
        });
        let client = Client::connect(&url, "test", "token").await.unwrap();
        match client.request("read", json!({})).await {
            Err(ClientError::Server(error)) => {
                assert_eq!(error.status, ErrorStatus::Forbidden);
                assert_eq!(error.body["message"], "this token was revoked");
            }
            other => panic!("expected forbidden, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn connect_fails_without_hello() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(tcp).await.unwrap();
            socket.close(None).await.unwrap();
        });
        assert!(matches!(
            Client::connect(&url, "test", "token").await,
            Err(ClientError::Transport(_))
        ));
    }

    /// A server that answers one `subscribe` and, in the same burst, sends
    /// its backlog, a change for an unknown subscription, a live change,
    /// then closes the connection.
    async fn streaming_server() -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(tcp).await.unwrap();
            send_hello(&mut socket, 1).await;
            let Some(Ok(Message::Text(text))) = socket.next().await else {
                return;
            };
            let request: Value = serde_json::from_str(text.as_str()).unwrap();
            assert_eq!(request["op"], "subscribe");
            assert_eq!(request["since_seq"], 3);
            let frames = [
                json!({"id": request["id"], "result": {"subscription_id": "s1", "prefix": "data/", "epoch": 1, "head_seq": 5, "backlog": 1}}),
                change_frame(&["s1"], 5),
                change_frame(&["someone-else"], 6),
                change_frame(&["s1", "s2"], 7),
            ];
            for frame in frames {
                socket.send(Message::text(frame.to_string())).await.unwrap();
            }
            socket.close(None).await.unwrap();
        });
        format!("ws://{address}")
    }

    fn change_frame(subscriptions: &[&str], seq: u64) -> Value {
        json!({
            "op": "change", "subscriptions": subscriptions, "seq": seq, "epoch": 1,
            "author": "bot", "kind": "agent", "message": "", "created_at": 0, "reverts_seq": null,
            "files": [{"path": "data/a.json", "version": seq, "deleted": false, "content_hash": "h"}],
        })
    }

    #[tokio::test]
    async fn subscription_gets_backlog_then_live_changes_then_the_end() {
        let url = streaming_server().await;
        let client = Client::connect(&url, "test", "token").await.unwrap();
        let request = SubscribeRequest {
            prefix: "data".into(),
            since_seq: Some(3),
            epoch: Some(1),
        };
        let mut subscription = client.subscribe(&request).await.unwrap();
        assert_eq!(subscription.subscribed.subscription_id, "s1");
        assert_eq!(subscription.subscribed.backlog, 1);

        let mut seqs = Vec::new();
        let ending = loop {
            match subscription.next().await {
                Some(Ok(StreamEvent::Change(change))) => seqs.push(change.seq),
                Some(Ok(StreamEvent::Resync(resync))) => panic!("unexpected {resync:?}"),
                Some(Err(error)) => break error,
                None => panic!("the stream ended without a reason"),
            }
        };
        assert_eq!(seqs, [5, 7]);
        assert!(matches!(ending, ClientError::Transport(_)));
        assert!(subscription.next().await.is_none());
    }

    #[test]
    fn stream_events_parse_by_op() {
        let resync = json!({"op": "resync", "subscription_id": "s1", "reason": "epoch_changed", "epoch": 2, "head_seq": 9});
        let parsed: StreamEvent = serde_json::from_value(resync.clone()).unwrap();
        assert!(matches!(&parsed, StreamEvent::Resync(r) if r.reason == "epoch_changed"));
        assert_eq!(serde_json::to_value(&parsed).unwrap(), resync);

        let change = change_frame(&["s1"], 4);
        let parsed: StreamEvent = serde_json::from_value(change.clone()).unwrap();
        assert_eq!(serde_json::to_value(&parsed).unwrap(), change);
    }

    async fn send_hello(socket: &mut WebSocketStream<TcpStream>, epoch: u64) {
        let hello = json!({"op": "hello", "epoch": epoch, "head_seq": 0}).to_string();
        socket.send(Message::text(hello)).await.unwrap();
    }

    #[test]
    fn handshake_401_is_forbidden() {
        let response = tungstenite::http::Response::builder()
            .status(401)
            .body(Some(
                br#"{"status":"forbidden","message":"a valid token is required"}"#.to_vec(),
            ))
            .unwrap();
        match handshake_error(tungstenite::Error::Http(Box::new(response))) {
            ClientError::Server(error) => {
                assert_eq!(error.status, ErrorStatus::Forbidden);
                assert_eq!(error.body["message"], "a valid token is required");
            }
            other => panic!("expected forbidden, got {other:?}"),
        }
    }

    #[test]
    fn handshake_404_is_not_found() {
        let response = tungstenite::http::Response::builder()
            .status(404)
            .body(Some(
                br#"{"status":"not_found","message":"namespace x does not exist"}"#.to_vec(),
            ))
            .unwrap();
        match handshake_error(tungstenite::Error::Http(Box::new(response))) {
            ClientError::Server(error) => assert_eq!(error.status, ErrorStatus::NotFound),
            other => panic!("expected not_found, got {other:?}"),
        }
    }

    #[test]
    fn handshake_other_status_is_transport() {
        let response = tungstenite::http::Response::builder()
            .status(400)
            .body(None)
            .unwrap();
        assert!(matches!(
            handshake_error(tungstenite::Error::Http(Box::new(response))),
            ClientError::Transport(_)
        ));
    }
}
