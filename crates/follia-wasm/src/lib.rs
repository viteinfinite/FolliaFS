//! WASM boundary for `follia-core`, loaded by the namespace Durable Object.
//!
//! Every function takes and returns plain strings. Structured values cross
//! the boundary as JSON, and fallible calls return an envelope:
//! `{"ok": <value>}` or `{"err": <FolliaError>}`. A malformed JSON argument
//! becomes an `invalid` error; nothing here panics on bad input.

use follia_core::{Caller, CommitInput, FolliaError, Limits, StateView};
use serde::de::DeserializeOwned;
use serde::Serialize;
use wasm_bindgen::prelude::{wasm_bindgen, JsError};

/// The result envelope returned to JavaScript.
#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
enum Envelope<T> {
    Ok(T),
    Err(FolliaError),
}

impl<T: Serialize> Envelope<T> {
    fn from_result(result: Result<T, FolliaError>) -> Self {
        match result {
            Ok(value) => Envelope::Ok(value),
            Err(error) => Envelope::Err(error),
        }
    }

    fn to_json(&self) -> String {
        // Serializing these types cannot fail (string keys, no custom
        // serializers that error), but keep a well-formed fallback anyway.
        serde_json::to_string(self).unwrap_or_else(|_| {
            r#"{"err":{"status":"invalid","message":"could not serialize result","details":[]}}"#
                .to_string()
        })
    }
}

/// Parses one JSON argument, naming it in the error.
fn parse_arg<T: DeserializeOwned>(name: &str, json: &str) -> Result<T, FolliaError> {
    serde_json::from_str(json).map_err(|error| FolliaError::Invalid {
        message: format!("{name} is not valid JSON for its type"),
        details: vec![error.to_string()],
    })
}

/// Runs once when the module is instantiated. Intentionally empty: it exists
/// because the glue generated with `--experimental-reset-state-function`
/// (wasm-bindgen 0.2.127) calls `__wbindgen_start` when it re-instantiates the
/// module after a trap, and that export is only emitted for a start function.
#[wasm_bindgen(start)]
fn start() {}

/// Version of `follia-core`, reported by the `_info` route.
#[wasm_bindgen]
pub fn core_version() -> String {
    follia_core::CORE_VERSION.to_string()
}

/// Lowercase hex SHA-256 of `content`.
#[wasm_bindgen]
pub fn content_hash(content: &str) -> String {
    follia_core::content_hash(content)
}

/// Normalizes a file path. Returns `{"ok": "<path>"}` or `{"err": <FolliaError>}`.
#[wasm_bindgen]
pub fn normalize_path(raw: &str) -> String {
    Envelope::from_result(follia_core::normalize_path(raw)).to_json()
}

/// Normalizes a folder prefix (ends in `/`; the root is `""`). Returns
/// `{"ok": "<prefix>"}` or `{"err": <FolliaError>}`.
#[wasm_bindgen]
pub fn normalize_prefix(raw: &str) -> String {
    Envelope::from_result(follia_core::normalize_prefix(raw)).to_json()
}

/// Blob bytes to store, whether they are deflate-compressed, and the UTF-8
/// size of the original content. Read the fields, then call `free()`.
#[wasm_bindgen(getter_with_clone)]
pub struct EncodedBlob {
    pub bytes: Vec<u8>,
    pub compressed: bool,
    pub size: u32,
}

/// Encodes content for the `blobs` table (deflate above 1 KiB when smaller).
#[wasm_bindgen]
pub fn encode_blob(content: &str) -> EncodedBlob {
    let blob = follia_core::encode_blob(content);
    EncodedBlob {
        bytes: blob.bytes,
        compressed: blob.compressed,
        // Files are capped at 4 MiB, far below u32::MAX.
        size: u32::try_from(content.len()).unwrap_or(u32::MAX),
    }
}

/// Decodes stored blob bytes. Throws when the bytes are corrupt, which only
/// happens if storage was damaged.
#[wasm_bindgen]
pub fn decode_blob(bytes: &[u8], compressed: bool) -> Result<String, JsError> {
    follia_core::decode_blob(bytes, compressed).map_err(|error| JsError::new(&error.to_string()))
}

/// Evaluates a commit. Returns `{"ok": <CommitPlan>}` or `{"err": <FolliaError>}`.
///
/// `limits_json` may be `null` to use the core's default limits.
#[wasm_bindgen]
pub fn evaluate_commit(
    input_json: &str,
    state_json: &str,
    caller_json: &str,
    limits_json: &str,
) -> String {
    Envelope::from_result(evaluate_commit_json(
        input_json,
        state_json,
        caller_json,
        limits_json,
    ))
    .to_json()
}

fn evaluate_commit_json(
    input_json: &str,
    state_json: &str,
    caller_json: &str,
    limits_json: &str,
) -> Result<follia_core::CommitPlan, FolliaError> {
    let input: CommitInput = parse_arg("input", input_json)?;
    let state: StateView = parse_arg("state", state_json)?;
    let caller: Caller = parse_arg("caller", caller_json)?;
    let limits: Option<Limits> = parse_arg("limits", limits_json)?;
    follia_core::evaluate_commit(&input, &state, &caller, &limits.unwrap_or_default())
}

/// Unified diff from `old` to `new` with three lines of context; empty when equal.
#[wasm_bindgen]
pub fn unified_diff(old: &str, new: &str, old_label: &str, new_label: &str) -> String {
    follia_core::unified_diff(old, new, old_label, new_label)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn parse(json: &str) -> Value {
        serde_json::from_str(json).unwrap()
    }

    const AGENT: &str = r#"{"identity":"agent-1","kind":"agent","admin":false}"#;
    const EMPTY_STATE: &str = r#"{"files":{},"contents":{}}"#;

    #[test]
    fn version_matches_core() {
        assert_eq!(core_version(), env!("CARGO_PKG_VERSION"));
    }

    #[test]
    fn normalize_path_envelopes() {
        assert_eq!(
            parse(&normalize_path("talks/a.md")),
            json!({"ok": "talks/a.md"})
        );
        let err = parse(&normalize_path("../x"));
        assert_eq!(err["err"]["status"], "invalid");
    }

    #[test]
    fn normalize_prefix_envelopes() {
        assert_eq!(parse(&normalize_prefix("talks")), json!({"ok": "talks/"}));
        assert_eq!(parse(&normalize_prefix("")), json!({"ok": ""}));
        assert_eq!(parse(&normalize_prefix("../x"))["err"]["status"], "invalid");
    }

    #[test]
    fn blobs_round_trip() {
        let text = "Follia è una variazione.\n".repeat(100);
        let blob = encode_blob(&text);
        assert!(blob.compressed);
        assert_eq!(blob.size as usize, text.len());
        assert_eq!(decode_blob(&blob.bytes, blob.compressed).unwrap(), text);

        let small = encode_blob("hi");
        assert!(!small.compressed);
        assert_eq!(small.bytes, b"hi");
        assert_eq!(encode_blob("è").size, 2);
    }

    #[test]
    fn evaluate_commit_creates_a_file() {
        let input = r#"{"ops":[{"op":"write","path":"a.md","content":"x","expect":"absent"}]}"#;
        let out = parse(&evaluate_commit(input, EMPTY_STATE, AGENT, "null"));
        let change = &out["ok"]["changes"][0];
        assert_eq!(change["path"], "a.md");
        assert_eq!(change["new_version"], 1);
        assert_eq!(change["kind"]["type"], "upsert");
        assert_eq!(change["kind"]["created"], true);
    }

    #[test]
    fn evaluate_commit_reports_conflicts() {
        let input = r#"{"ops":[{"op":"write","path":"a.md","content":"x","expect":3}]}"#;
        let out = parse(&evaluate_commit(input, EMPTY_STATE, AGENT, "null"));
        assert_eq!(out["err"]["status"], "conflict");
        assert_eq!(out["err"]["scope"], "file");
    }

    #[test]
    fn bad_json_is_invalid_not_a_panic() {
        let out = parse(&evaluate_commit("{", EMPTY_STATE, AGENT, "null"));
        assert_eq!(out["err"]["status"], "invalid");
        assert_eq!(
            out["err"]["message"],
            "input is not valid JSON for its type"
        );

        let out = parse(&evaluate_commit(r#"{"ops":[]}"#, EMPTY_STATE, "{}", "null"));
        assert_eq!(out["err"]["status"], "invalid");
        assert_eq!(
            out["err"]["message"],
            "caller is not valid JSON for its type"
        );
    }

    #[test]
    fn explicit_limits_are_used() {
        let input = r#"{"ops":[{"op":"write","path":"a.md","content":"xx","expect":"absent"}]}"#;
        let limits = r#"{"max_ops":10,"max_file_bytes":1,"max_commit_bytes":100}"#;
        let out = parse(&evaluate_commit(input, EMPTY_STATE, AGENT, limits));
        assert_eq!(out["err"]["status"], "too_large");
    }
}
