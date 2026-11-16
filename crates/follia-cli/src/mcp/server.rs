//! One MCP session: answers each JSON-RPC message, and runs tool calls one
//! at a time against the namespace with the CLI's session rules
//! (src/session.rs), kept in memory for the life of the process.

use follia_client::{
    BlameRequest, CommitRequest, LeaseRequest, LogRequest, ReadRequest, RevertRequest,
};
use follia_client::{Client, ClientError};
use follia_core::Op;
use serde_json::{json, Value};

use super::args::{
    self, BlameArgs, CommitArgs, CommitOp, EditArgs, LeaseArgs, LogArgs, MvArgs, PatchArgs,
    PathArgs, PrefixArgs, ReadArgs, RegexArgs, RevertArgs, RmArgs, WriteArgs,
};
use super::connection::Connection;
use super::jsonrpc::{self, Incoming, RpcError, INVALID_PARAMS, METHOD_NOT_FOUND};
use super::notices::Notices;
use super::results::{self, ToolError, ToolOutput};
use super::tools::Tool;
use crate::commands::commit::apply_outcome;
use crate::config::Config;
use crate::exit::CliError;
use crate::session::SessionState;

/// Protocol versions this server speaks, newest first. A client asking for
/// one of them gets it back; any other request gets the newest.
pub const PROTOCOL_VERSIONS: [&str; 4] = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

/// Commits listed by `log` when the model gives no limit.
const DEFAULT_LOG_LIMIT: u64 = 20;

pub struct Server {
    namespace: String,
    session: SessionState,
    connection: Connection,
    notices: Notices,
}

impl Server {
    pub fn new(config: Config) -> Server {
        Server {
            namespace: config.namespace.clone(),
            session: SessionState::new(&config.url, &config.namespace),
            connection: Connection::new(config),
            notices: Notices::default(),
        }
    }

    /// The reply to one line from the client, if it needs one.
    pub async fn handle_line(&mut self, line: &str) -> Option<Value> {
        match jsonrpc::parse_line(line) {
            Incoming::Request { id, method, params } => {
                Some(match self.handle_request(&method, params).await {
                    Ok(result) => jsonrpc::success(&id, result),
                    Err(error) => jsonrpc::failure(&id, &error),
                })
            }
            // `notifications/initialized`, `notifications/cancelled` (calls
            // run one at a time and are short, so there is nothing to
            // cancel) and responses need no reply.
            Incoming::Notification { .. } | Incoming::Response => None,
            Incoming::Invalid { id, error } => Some(jsonrpc::failure(&id, &error)),
        }
    }

    pub async fn close(&mut self) {
        self.connection.close().await;
    }

    async fn handle_request(&mut self, method: &str, params: Value) -> Result<Value, RpcError> {
        match method {
            "initialize" => Ok(self.initialize(&params)),
            "ping" => Ok(json!({})),
            "tools/list" => {
                let tools: Vec<Value> = Tool::ALL.iter().map(|tool| tool.definition()).collect();
                Ok(json!({ "tools": tools }))
            }
            "tools/call" => {
                let (tool, arguments) = tool_call(params)?;
                Ok(self.call_tool(tool, arguments).await)
            }
            other => Err(RpcError::new(
                METHOD_NOT_FOUND,
                format!("method not found: {other}"),
            )),
        }
    }

    fn initialize(&self, params: &Value) -> Value {
        let requested = params.get("protocolVersion").and_then(Value::as_str);
        let version = requested
            .filter(|version| PROTOCOL_VERSIONS.contains(version))
            .unwrap_or(PROTOCOL_VERSIONS[0]);
        json!({
            "protocolVersion": version,
            "capabilities": { "tools": { "listChanged": false } },
            "serverInfo": { "name": "follia", "version": env!("CARGO_PKG_VERSION") },
            "instructions": format!(
                "Files of the Follia namespace `{}`, shared with people and other agents. \
                 Read a file before changing it: every change is based on the version you \
                 last read here, and fails with a conflict (with the diff and who changed it) \
                 if anyone changed the file since. After a conflict, read again and redo your \
                 change on the new content, or ask the user; never repeat a change to get past \
                 a conflict, and never overwrite a person's edit. A line starting with \
                 \"Changed since you read\" lists files you read that others changed.",
                self.namespace
            ),
        })
    }

    /// Runs a tool and wraps its outcome, with the notice of what changed
    /// since the model read it, as a `CallToolResult`.
    pub async fn call_tool(&mut self, tool: Tool, arguments: Option<Value>) -> Value {
        let outcome = self.run_tool(tool, arguments).await;
        self.connection.collect_changes(&mut self.notices);
        let notice = self.notices.take_line(&self.session.seen);
        results::call_result(outcome, notice)
    }

    async fn run_tool(
        &mut self,
        tool: Tool,
        arguments: Option<Value>,
    ) -> Result<ToolOutput, ToolError> {
        let name = tool.name();
        match tool {
            Tool::Read => self.read(args::parse(name, arguments)?).await,
            Tool::List => self.list(args::parse(name, arguments)?).await,
            Tool::Write => {
                let (op, message) = args::parse::<WriteArgs>(name, arguments)?.into_commit_op();
                self.commit_one(name, op, message).await
            }
            Tool::Edit => {
                let (op, message) = args::parse::<EditArgs>(name, arguments)?.into_commit_op();
                self.commit_one(name, op, message).await
            }
            Tool::RegexReplace => {
                let (op, message) = args::parse::<RegexArgs>(name, arguments)?.into_commit_op();
                self.commit_one(name, op, message).await
            }
            Tool::Patch => {
                let (op, message) = args::parse::<PatchArgs>(name, arguments)?.into_commit_op();
                self.commit_one(name, op, message).await
            }
            Tool::Mv => {
                let (op, message) = args::parse::<MvArgs>(name, arguments)?.into_commit_op();
                self.commit_one(name, op, message).await
            }
            Tool::Rm => {
                let (op, message) = args::parse::<RmArgs>(name, arguments)?.into_commit_op();
                self.commit_one(name, op, message).await
            }
            Tool::Commit => {
                let commit: CommitArgs = args::parse(name, arguments)?;
                commit.check()?;
                let message = commit.message.unwrap_or_else(|| "follia commit".into());
                self.commit(commit.ops, message).await
            }
            Tool::Log => self.log(args::parse(name, arguments)?).await,
            Tool::Blame => self.blame(args::parse(name, arguments)?).await,
            Tool::Revert => self.revert(args::parse(name, arguments)?).await,
            Tool::Lease => self.lease(args::parse(name, arguments)?).await,
            Tool::Release => self.release(args::parse(name, arguments)?).await,
            Tool::Leases => self.leases(args::parse(name, arguments)?).await,
        }
    }

    /// One request on the persistent connection (see `Connection::call`).
    async fn call<T>(
        &mut self,
        request: impl AsyncFn(&Client) -> Result<T, ClientError>,
    ) -> Result<T, CliError> {
        self.connection
            .call(&mut self.session, &mut self.notices, request)
            .await
    }

    /// A current read records each file as seen and in the read set; a
    /// snapshot (`at_seq`) records nothing.
    async fn read(&mut self, args: ReadArgs) -> Result<ToolOutput, ToolError> {
        args.check()?;
        let mut request = ReadRequest::paths(args.paths);
        request.paths[0].since_version = args.since_version;
        request.at_seq = args.at_seq;
        if request.at_seq.is_some() {
            request.epoch = self.session.epoch;
        }
        let result = self
            .call(async |client| client.read(&request).await)
            .await?;
        if result.at_seq.is_none() {
            self.session.record_read(&result);
        }
        Ok(results::read(&result))
    }

    /// The folder joins the read set of the next commit.
    async fn list(&mut self, args: PrefixArgs) -> Result<ToolOutput, ToolError> {
        args.check()?;
        let result = self
            .call(async |client| client.list(&args.prefix).await)
            .await?;
        self.session.record_list(&result);
        Ok(results::list(&result))
    }

    async fn commit_one(
        &mut self,
        tool: &str,
        op: CommitOp,
        message: Option<String>,
    ) -> Result<ToolOutput, ToolError> {
        let message = message.unwrap_or_else(|| format!("follia {tool} {}", op.path()));
        self.commit(vec![op], message).await
    }

    /// Bases every op on the version the model read (refused locally when
    /// it read none), attaches the read set, commits, and records the
    /// outcome with the CLI's rules.
    async fn commit(
        &mut self,
        ops: Vec<CommitOp>,
        message: String,
    ) -> Result<ToolOutput, ToolError> {
        let mut core_ops = Vec::with_capacity(ops.len());
        for op in ops {
            let overwritten = op.overwrites().map(str::to_string);
            let mut core_op = op.into_core()?;
            if let (Some(to), Op::Move { expect_to, .. }) = (overwritten, &mut core_op) {
                *expect_to = Some(self.session.resolve_expect(&to, None)?);
            }
            core_ops.push(core_op);
        }
        self.session.fill_missing_expects(&mut core_ops)?;
        let mut request = CommitRequest::new(core_ops, message);
        self.session.attach_read_set(&mut request);

        let outcome = self
            .call(async |client| client.commit(&request).await)
            .await;
        let result = apply_outcome(&mut self.session, outcome, true)?;
        Ok(results::commit(&result))
    }

    /// A revert is a commit the server builds; the read set is not attached.
    async fn revert(&mut self, args: RevertArgs) -> Result<ToolOutput, ToolError> {
        args.check()?;
        let mut request = RevertRequest::new(args.seq);
        request.paths = args.paths;
        request.message = args.message;
        let outcome = self
            .call(async |client| client.revert(&request).await)
            .await;
        let result = apply_outcome(&mut self.session, outcome, false)?;
        Ok(results::commit(&result))
    }

    async fn log(&mut self, args: LogArgs) -> Result<ToolOutput, ToolError> {
        args.check()?;
        let request = LogRequest {
            path: args.path,
            prefix: args.prefix,
            before_seq: args.before_seq,
            limit: Some(args.limit.unwrap_or(DEFAULT_LOG_LIMIT)),
        };
        let result = self.call(async |client| client.log(&request).await).await?;
        Ok(results::log(&result))
    }

    async fn blame(&mut self, args: BlameArgs) -> Result<ToolOutput, ToolError> {
        args.check()?;
        let request = BlameRequest {
            path: args.path,
            at_seq: args.at_seq,
        };
        let result = self
            .call(async |client| client.blame(&request).await)
            .await?;
        Ok(results::blame(&result))
    }

    /// Bound to the connection: the lease also ends when this server stops
    /// (or its connection drops).
    async fn lease(&mut self, args: LeaseArgs) -> Result<ToolOutput, ToolError> {
        args.check()?;
        let request = LeaseRequest {
            path: args.path,
            ttl_seconds: args.ttl_seconds,
            bind_to_connection: true,
        };
        let result = self
            .call(async |client| client.lease(&request).await)
            .await?;
        Ok(results::lease(&result))
    }

    async fn release(&mut self, args: PathArgs) -> Result<ToolOutput, ToolError> {
        args.check()?;
        let result = self
            .call(async |client| client.release(&args.path).await)
            .await?;
        Ok(results::release(&result))
    }

    async fn leases(&mut self, args: PrefixArgs) -> Result<ToolOutput, ToolError> {
        args.check()?;
        let result = self
            .call(async |client| client.leases(&args.prefix).await)
            .await?;
        Ok(results::leases(&result))
    }
}

/// `tools/call` params: `{name, arguments?}`. An unknown tool is a
/// protocol error (the model asked for something that does not exist).
fn tool_call(params: Value) -> Result<(Tool, Option<Value>), RpcError> {
    let Value::Object(mut params) = params else {
        return Err(RpcError::new(INVALID_PARAMS, "params must be an object"));
    };
    let Some(Value::String(name)) = params.remove("name") else {
        return Err(RpcError::new(
            INVALID_PARAMS,
            "params.name must be a string",
        ));
    };
    let tool = Tool::from_name(&name)
        .ok_or_else(|| RpcError::new(INVALID_PARAMS, format!("unknown tool: {name}")))?;
    Ok((tool, params.remove("arguments")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::{SinkExt, StreamExt};
    use tokio::net::TcpListener;
    use tokio_tungstenite::tungstenite::Message;

    /// A server pointed at a port nothing listens on: any network use
    /// fails with a transport error.
    fn offline_server() -> Server {
        Server::new(Config {
            url: "ws://127.0.0.1:9".into(),
            namespace: "demo".into(),
            token: "secret-token".into(),
            session: None,
        })
    }

    async fn request(server: &mut Server, method: &str, params: Value) -> Value {
        let line = json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params});
        server.handle_line(&line.to_string()).await.unwrap()
    }

    fn text_of(result: &Value) -> String {
        result["content"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["text"].as_str().unwrap().to_string())
            .collect::<Vec<_>>()
            .join("\n")
    }

    #[tokio::test]
    async fn initialize_negotiates_the_protocol_version() {
        let mut server = offline_server();
        let reply = request(&mut server, "initialize", json!({"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "t", "version": "1"}})).await;
        assert_eq!(reply["id"], 1);
        assert_eq!(reply["result"]["protocolVersion"], "2025-06-18");
        assert_eq!(reply["result"]["serverInfo"]["name"], "follia");
        assert!(reply["result"]["capabilities"]["tools"].is_object());
        assert!(reply["result"]["instructions"]
            .as_str()
            .unwrap()
            .contains("`demo`"));

        let reply = request(
            &mut server,
            "initialize",
            json!({"protocolVersion": "2099-01-01"}),
        )
        .await;
        assert_eq!(reply["result"]["protocolVersion"], PROTOCOL_VERSIONS[0]);
    }

    #[tokio::test]
    async fn tools_list_ping_and_unknown_methods() {
        let mut server = offline_server();
        let reply = request(&mut server, "tools/list", json!({})).await;
        let names: Vec<&str> = reply["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|tool| tool["name"].as_str().unwrap())
            .collect();
        assert_eq!(
            names,
            [
                "read",
                "list",
                "write",
                "edit",
                "regex_replace",
                "patch",
                "commit",
                "mv",
                "rm",
                "log",
                "blame",
                "revert",
                "lease",
                "release",
                "leases"
            ]
        );
        assert_eq!(
            request(&mut server, "ping", json!({})).await["result"],
            json!({})
        );
        let reply = request(&mut server, "resources/list", json!({})).await;
        assert_eq!(reply["error"]["code"], METHOD_NOT_FOUND);
        let notification = json!({"jsonrpc": "2.0", "method": "notifications/initialized"});
        assert_eq!(server.handle_line(&notification.to_string()).await, None);
    }

    #[tokio::test]
    async fn unknown_tools_are_protocol_errors() {
        let mut server = offline_server();
        let reply = request(
            &mut server,
            "tools/call",
            json!({"name": "exec", "arguments": {}}),
        )
        .await;
        assert_eq!(reply["error"]["code"], INVALID_PARAMS);
        assert!(reply["error"]["message"]
            .as_str()
            .unwrap()
            .contains("unknown tool: exec"));
        let reply = request(&mut server, "tools/call", json!({"arguments": {}})).await;
        assert_eq!(reply["error"]["code"], INVALID_PARAMS);
    }

    #[tokio::test]
    async fn bad_arguments_and_unread_files_fail_without_the_network() {
        let mut server = offline_server();
        let reply = request(
            &mut server,
            "tools/call",
            json!({"name": "edit", "arguments": {"path": "a.md", "old": "x"}}),
        )
        .await;
        assert_eq!(reply["result"]["isError"], true);
        assert!(text_of(&reply["result"]).contains("missing field `new`"));

        let reply = request(
            &mut server,
            "tools/call",
            json!({"name": "read", "arguments": {"paths": ["../x"]}}),
        )
        .await;
        assert_eq!(reply["result"]["isError"], true);
        assert!(text_of(&reply["result"]).contains("invalid path"));

        // Never read: refused locally with the hint, nothing sent (the
        // offline URL would have produced a transport error instead).
        let reply = request(
            &mut server,
            "tools/call",
            json!({"name": "edit", "arguments": {"path": "a.md", "old": "x", "new": "y"}}),
        )
        .await;
        assert_eq!(reply["result"]["isError"], true);
        let text = text_of(&reply["result"]);
        assert!(text.contains("no known version of a.md"), "{text}");
        assert!(text.contains("Call read on it first"));
        assert!(!text.contains("secret-token"));
    }

    #[tokio::test]
    async fn transport_failures_are_tool_errors() {
        let mut server = offline_server();
        let reply = request(
            &mut server,
            "tools/call",
            json!({"name": "read", "arguments": {"paths": ["a.md"]}}),
        )
        .await;
        assert_eq!(reply["result"]["isError"], true);
        let text = text_of(&reply["result"]);
        assert!(text.contains("Cannot reach the Follia server"), "{text}");
        assert!(!text.contains("secret-token"));
    }

    /// A fake namespace: answers subscribe, a read of a.md at version 3,
    /// then a commit with a conflict, sending a change by alice-ui just
    /// before it. Returns the URL and the frames it received.
    async fn conflicting_server() -> (String, tokio::task::JoinHandle<Vec<Value>>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}", listener.local_addr().unwrap());
        let handle = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(tcp).await.unwrap();
            let hello = json!({"op": "hello", "epoch": 1, "head_seq": 10});
            socket.send(Message::text(hello.to_string())).await.unwrap();
            let mut received = Vec::new();
            while let Some(Ok(Message::Text(text))) = socket.next().await {
                let frame: Value = serde_json::from_str(text.as_str()).unwrap();
                let id = frame["id"].clone();
                let reply = match frame["op"].as_str().unwrap() {
                    "subscribe" => {
                        json!({"id": id, "result": {"subscription_id": "s1", "prefix": "", "epoch": 1, "head_seq": 10, "backlog": 0}})
                    }
                    "read" => json!({"id": id, "result": {"epoch": 1, "head_seq": 10, "files": [
                        {"path": "a.md", "version": 3, "content_hash": "h3", "content": "one\n"}]}}),
                    "commit" => {
                        let change = json!({"op": "change", "subscriptions": ["s1"], "seq": 11, "epoch": 1,
                            "author": "alice-ui", "kind": "human", "message": "", "created_at": 0, "reverts_seq": null,
                            "files": [{"path": "a.md", "version": 4, "deleted": false, "content_hash": "h4"}]});
                        socket
                            .send(Message::text(change.to_string()))
                            .await
                            .unwrap();
                        json!({"id": id, "error": {"status": "conflict", "scope": "file", "path": "a.md",
                            "expected": 3, "current": {"version": 4, "deleted": false, "content_hash": "h4"},
                            "current_version": 4, "current_hash": "h4", "diff": "-one\n+uno",
                            "commits": [{"seq": 11, "author": "alice-ui", "kind": "human", "message": "", "created_at": 0, "version": 4}]}})
                    }
                    other => panic!("unexpected op {other}"),
                };
                received.push(frame);
                socket.send(Message::text(reply.to_string())).await.unwrap();
                if received.len() == 3 {
                    break;
                }
            }
            received
        });
        (url, handle)
    }

    #[tokio::test]
    async fn read_then_stale_edit_conflicts_with_the_diff_and_a_notice() {
        let (url, frames) = conflicting_server().await;
        let mut server = Server::new(Config {
            url,
            namespace: "demo".into(),
            token: "t".into(),
            session: None,
        });
        let read = server
            .call_tool(Tool::Read, Some(json!({"paths": ["a.md"]})))
            .await;
        assert_eq!(read["isError"], false);
        assert!(text_of(&read).contains("--- a.md (version 3) ---\none\n"));

        let edit = server
            .call_tool(
                Tool::Edit,
                Some(json!({"path": "a.md", "old": "one", "new": "1"})),
            )
            .await;
        assert_eq!(edit["isError"], true);
        let text = text_of(&edit);
        assert!(
            text.starts_with("Changed since you read: a.md (v4 by alice-ui)."),
            "{text}"
        );
        assert!(text.contains("Changed by: alice-ui (human) in #11."));
        assert!(text.contains("-one\n+uno"));
        // The conflict cleared the read set; the model still saw version 3.
        assert!(server.session.read_set.files.is_empty());
        assert_eq!(server.session.seen["a.md"], follia_core::Expect::Version(3));

        let frames = frames.await.unwrap();
        assert_eq!(frames[0]["op"], "subscribe");
        let commit = &frames[2];
        assert_eq!(commit["ops"][0]["expect"], 3);
        assert_eq!(commit["ops"][0]["op"], "edit");
        // The read itself is the op's expect, so it is not repeated in reads.
        assert_eq!(commit["reads"], json!([]));
        assert_eq!(commit["message"], "follia edit a.md");
    }
}
