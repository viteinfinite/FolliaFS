//! The connection: a writer half behind a lock, and a reader task that
//! routes each reply to the request with the same id. Requests can be
//! pipelined: callers do not wait for each other's replies.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use futures_util::stream::{SplitSink, SplitStream};
use futures_util::{SinkExt, StreamExt};
use serde::de::DeserializeOwned;
use serde_json::{json, Map, Value};
use tokio::net::TcpStream;
use tokio::sync::oneshot;
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::header::AUTHORIZATION;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::{self, Message};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

use crate::error::{ClientError, ErrorStatus, ServerError};
use crate::types::{
    BatchRequest, BatchResult, CommitRequest, CommitResult, ListResult, ReadResult,
};

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;
type Reply = Result<Value, ClientError>;

/// A connection to one namespace.
pub struct Client {
    sink: tokio::sync::Mutex<SplitSink<Socket, Message>>,
    waiters: Arc<Mutex<Waiters>>,
    next_id: AtomicU64,
    reader: JoinHandle<()>,
}

/// Requests waiting for their reply, by id. Once the connection is gone,
/// `closed` holds the reason and no new request is accepted.
#[derive(Default)]
struct Waiters {
    by_id: HashMap<u64, oneshot::Sender<Reply>>,
    closed: Option<String>,
}

impl Client {
    /// Opens `<url>/v1/ns/<namespace>/ws` with `Authorization: Bearer <token>`.
    ///
    /// A 401 or 403 on the handshake is a `forbidden` server error; any other
    /// failure is a transport error. The token is never part of an error.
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
        let waiters = Arc::new(Mutex::new(Waiters::default()));
        let reader = tokio::spawn(read_replies(stream, Arc::clone(&waiters)));
        Ok(Client {
            sink: tokio::sync::Mutex::new(sink),
            waiters,
            next_id: AtomicU64::new(1),
            reader,
        })
    }

    /// `read { paths }`: content and version of each path.
    pub async fn read(&self, paths: &[String]) -> Result<ReadResult, ClientError> {
        self.typed_request("read", json!({ "paths": paths })).await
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

    /// `commit { ops, reads, folders, message, idempotency_key }`.
    pub async fn commit(&self, commit: &CommitRequest) -> Result<CommitResult, ClientError> {
        let args = serde_json::to_value(commit)
            .map_err(|error| ClientError::Protocol(format!("cannot encode commit: {error}")))?;
        self.typed_request("commit", args).await
    }

    /// Sends one request and waits for its reply. `args` must be a JSON
    /// object; its fields go next to `id` and `op` in the frame.
    pub async fn request(&self, op: &str, args: Value) -> Result<Value, ClientError> {
        let Value::Object(mut frame) = args else {
            return Err(ClientError::Protocol(
                "request arguments must be a JSON object".into(),
            ));
        };
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        frame.insert("id".into(), json!(id));
        frame.insert("op".into(), json!(op));

        let (sender, receiver) = oneshot::channel();
        self.register(id, sender)?;
        if let Err(error) = self.send_frame(frame).await {
            self.waiters.lock().unwrap().by_id.remove(&id);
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

    fn register(&self, id: u64, sender: oneshot::Sender<Reply>) -> Result<(), ClientError> {
        let mut waiters = self.waiters.lock().unwrap();
        if let Some(reason) = &waiters.closed {
            return Err(ClientError::Transport(reason.clone()));
        }
        waiters.by_id.insert(id, sender);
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
            Some(Ok(Message::Text(text))) => route_reply(&waiters, text.as_str()),
            Some(Ok(Message::Close(_))) | None => {
                break "connection closed by the server".to_string()
            }
            // Pings are answered by tungstenite; nothing else is expected.
            Some(Ok(_)) => {}
            Some(Err(error)) => break format!("connection lost: {error}"),
        }
    };
    let mut waiters = waiters.lock().unwrap();
    for (_, sender) in waiters.by_id.drain() {
        let _ = sender.send(Err(ClientError::Transport(reason.clone())));
    }
    waiters.closed = Some(reason);
}

/// Hands one reply frame to the request with its id. Frames without a known
/// id (a reply to an unparseable frame has `id: null`) cannot be routed and
/// are dropped.
fn route_reply(waiters: &Mutex<Waiters>, text: &str) {
    let Ok(frame) = serde_json::from_str::<Value>(text) else {
        return;
    };
    let Some(id) = frame.get("id").and_then(Value::as_u64) else {
        return;
    };
    let Some(sender) = waiters.lock().unwrap().by_id.remove(&id) else {
        return;
    };
    let _ = sender.send(reply_of(frame));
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

/// Maps a failed handshake: 401/403 become `forbidden` with the server's body.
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
    ClientError::Transport(format!("handshake failed with HTTP {status}: {body_text}"))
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
            let _ = socket.next().await;
            socket.close(None).await.unwrap();
        });
        let client = Client::connect(&url, "test", "token").await.unwrap();
        let reply = client.request("read", json!({})).await;
        assert!(matches!(reply, Err(ClientError::Transport(_))));
        let after = client.request("read", json!({})).await;
        assert!(matches!(after, Err(ClientError::Transport(_))));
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
