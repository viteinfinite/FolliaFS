//! Operator routes over HTTP: `POST /v1/ns/<ns>/_admin/create`.
//!
//! A namespace must exist before a socket can be opened to it, so creating
//! one cannot be a socket op. The request goes through `ureq` (a small
//! blocking HTTP client with rustls), on tokio's blocking pool.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::error::{ClientError, ErrorStatus, ServerError};

/// Responses to this route are a few hundred bytes; anything far larger is
/// not from a Follia server.
const MAX_RESPONSE_BYTES: u64 = 64 * 1024;

/// What `POST /v1/ns/<ns>/_admin/create` reports.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NamespaceCreated {
    pub namespace: String,
    /// False when the namespace already existed.
    pub created: bool,
    pub epoch: u64,
}

/// Creates a namespace with a static admin token, or reports that it
/// exists. `url` is the server URL the WebSocket client uses (`ws://` or
/// `wss://`, or `http(s)://`). A 401 or 403 is a `forbidden` server error.
/// The token is never part of an error.
pub async fn create_namespace(
    url: &str,
    namespace: &str,
    token: &str,
) -> Result<NamespaceCreated, ClientError> {
    let endpoint = format!(
        "{}/v1/ns/{namespace}/_admin/create",
        http_base(url)?.trim_end_matches('/')
    );
    let authorization = format!("Bearer {token}");
    let (status, body) = tokio::task::spawn_blocking(move || post(&endpoint, &authorization))
        .await
        .map_err(|_| ClientError::Transport("the HTTP request was cancelled".into()))??;
    if status == 200 || status == 201 {
        return serde_json::from_slice(&body).map_err(|error| {
            ClientError::Protocol(format!("unexpected reply to create: {error}"))
        });
    }
    Err(error_for(status, &body))
}

/// The HTTP form of a server URL: `ws://` → `http://`, `wss://` → `https://`.
fn http_base(url: &str) -> Result<String, ClientError> {
    if let Some(rest) = url.strip_prefix("ws://") {
        return Ok(format!("http://{rest}"));
    }
    if let Some(rest) = url.strip_prefix("wss://") {
        return Ok(format!("https://{rest}"));
    }
    if url.starts_with("http://") || url.starts_with("https://") {
        return Ok(url.to_string());
    }
    Err(ClientError::Transport(format!(
        "invalid URL {url}: use ws://, wss://, http:// or https://"
    )))
}

/// Sends `POST` with an empty body; returns the status and the body. Every
/// status is returned as is (the caller maps errors). Errors are rebuilt
/// from the error kind only, so no header, and so no token, can leak.
fn post(endpoint: &str, authorization: &str) -> Result<(u16, Vec<u8>), ClientError> {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .http_status_as_error(false)
        .build()
        .into();
    let mut response = agent
        .post(endpoint)
        .header("Authorization", authorization)
        .send_empty()
        .map_err(transport_error)?;
    let status = response.status().as_u16();
    let body = response
        .body_mut()
        .with_config()
        .limit(MAX_RESPONSE_BYTES)
        .read_to_vec()
        .map_err(transport_error)?;
    Ok((status, body))
}

fn transport_error(error: ureq::Error) -> ClientError {
    ClientError::Transport(format!("HTTP request failed: {error}"))
}

/// The server's error for a non-2xx status.
fn error_for(status: u16, body: &[u8]) -> ClientError {
    let parsed = serde_json::from_slice::<Value>(body).ok();
    match (status, parsed) {
        (401 | 403, Some(body)) => ClientError::Server(ServerError {
            status: ErrorStatus::Forbidden,
            body,
        }),
        (401 | 403, None) => ClientError::Server(ServerError::from_body(
            json!({ "status": "forbidden", "message": format!("HTTP {status}") }),
        )),
        (_, Some(body)) if body.get("status").is_some() => {
            ClientError::Server(ServerError::from_body(body))
        }
        _ => ClientError::Transport(format!("HTTP {status} from the server")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[test]
    fn ws_urls_become_http_urls() {
        assert_eq!(
            http_base("ws://localhost:8787").unwrap(),
            "http://localhost:8787"
        );
        assert_eq!(http_base("wss://f.example").unwrap(), "https://f.example");
        assert_eq!(http_base("https://f.example").unwrap(), "https://f.example");
        assert!(http_base("ftp://h").is_err());
    }

    #[test]
    fn statuses_map_to_errors() {
        let forbidden = error_for(403, br#"{"status":"forbidden","message":"no"}"#);
        assert!(
            matches!(forbidden, ClientError::Server(ref e) if e.status == ErrorStatus::Forbidden)
        );
        let unauthorized = error_for(401, b"not json");
        assert!(
            matches!(unauthorized, ClientError::Server(ref e) if e.status == ErrorStatus::Forbidden)
        );
        let invalid = error_for(400, br#"{"status":"invalid","message":"bad name"}"#);
        assert!(matches!(invalid, ClientError::Server(ref e) if e.status == ErrorStatus::Invalid));
        assert!(matches!(
            error_for(502, b"<html>"),
            ClientError::Transport(_)
        ));
    }

    /// A one-shot HTTP server answering `status` with `body`; returns the
    /// URL and the request it received.
    async fn server(
        status: &'static str,
        body: &'static str,
    ) -> (String, tokio::task::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}", listener.local_addr().unwrap());
        let handle = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = vec![0; 2048];
            let length = socket.read(&mut request).await.unwrap();
            let response = format!(
                "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            socket.write_all(response.as_bytes()).await.unwrap();
            String::from_utf8_lossy(&request[..length]).to_string()
        });
        (url, handle)
    }

    #[tokio::test]
    async fn create_posts_with_the_token() {
        let (url, handle) = server(
            "201 Created",
            r#"{"namespace":"demo","created":true,"epoch":1}"#,
        )
        .await;
        let created = create_namespace(&url, "demo", "secret").await.unwrap();
        assert_eq!(
            created,
            NamespaceCreated {
                namespace: "demo".into(),
                created: true,
                epoch: 1
            }
        );
        let request = handle.await.unwrap().to_ascii_lowercase();
        assert!(request.starts_with("post /v1/ns/demo/_admin/create http/1.1\r\n"));
        assert!(request.contains("authorization: bearer secret\r\n"));
    }

    #[tokio::test]
    async fn refusals_are_forbidden_and_never_quote_the_token() {
        let (url, _handle) = server(
            "403 Forbidden",
            r#"{"status":"forbidden","message":"this route needs a static admin token"}"#,
        )
        .await;
        let error = create_namespace(&url, "demo", "secret-token")
            .await
            .unwrap_err();
        assert!(matches!(error, ClientError::Server(ref e) if e.status == ErrorStatus::Forbidden));
        assert!(!format!("{error:?}").contains("secret-token"));

        let unreachable = create_namespace("ws://127.0.0.1:1", "demo", "secret-token")
            .await
            .unwrap_err();
        assert!(matches!(unreachable, ClientError::Transport(_)));
        assert!(!format!("{unreachable:?}").contains("secret-token"));
    }
}
