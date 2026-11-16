//! WASM boundary for `follia-core`, loaded by the namespace Durable Object.
//!
//! Every function takes and returns plain strings. Structured values cross
//! the boundary as JSON, and fallible calls return an envelope:
//! `{"ok": <value>}` or `{"err": <FolliaError>}`. A malformed JSON argument
//! becomes an `invalid` error; nothing here panics on bad input.

use follia_core::{BlameVersion, Caller, CommitInput, FolliaError, Limits, StateView};
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde::Serialize;
use serde_json::{Map, Value};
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

/// Checks and normalizes a path glob (`*` within a segment, `**` across
/// segments). Returns `{"ok": "<glob>"}` or `{"err": <FolliaError>}`.
#[wasm_bindgen]
pub fn normalize_glob(raw: &str) -> String {
    Envelope::from_result(follia_core::normalize_glob(raw)).to_json()
}

/// For each of `paths_json` (normalized paths), whether it matches one of
/// `globs_json` (normalized globs). One call for a whole listing, so the
/// globs cross the boundary once. Returns `{"ok": [true, false, ...]}` or
/// `{"err": <FolliaError>}`.
#[wasm_bindgen]
pub fn paths_visible(globs_json: &str, paths_json: &str) -> String {
    Envelope::from_result(paths_visible_json(globs_json, paths_json)).to_json()
}

fn paths_visible_json(globs_json: &str, paths_json: &str) -> Result<Vec<bool>, FolliaError> {
    let globs: Vec<String> = parse_arg("globs", globs_json)?;
    let paths: Vec<String> = parse_arg("paths", paths_json)?;
    Ok(paths
        .iter()
        .map(|path| follia_core::any_glob_matches(&globs, path))
        .collect())
}

/// Whether every path under `prefix` (normalized, `""` for the root) matches
/// one of `globs_json`. Conservative: false means "check each path".
/// Returns `{"ok": true|false}` or `{"err": <FolliaError>}`.
#[wasm_bindgen]
pub fn globs_cover_prefix(globs_json: &str, prefix: &str) -> String {
    Envelope::from_result(
        parse_arg::<Vec<String>>("globs", globs_json)
            .map(|globs| follia_core::globs_cover_prefix(&globs, prefix)),
    )
    .to_json()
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

/// The payload hash of a commit, for idempotency (contract point 10).
/// Returns `{"ok": "<hex>"}` or `{"err": <FolliaError>}`.
///
/// The input is parsed into a `CommitInput` (ops, reads, folders, message)
/// and serialized again with every object's keys sorted, so the hash does not
/// depend on how the client ordered its JSON keys or on fields the commit
/// ignores. The hash is the SHA-256 hex of that canonical JSON.
#[wasm_bindgen]
pub fn commit_payload_hash(input_json: &str) -> String {
    Envelope::from_result(commit_payload_hash_json(input_json)).to_json()
}

fn commit_payload_hash_json(input_json: &str) -> Result<String, FolliaError> {
    let input: CommitInput = parse_arg("input", input_json)?;
    let value = serde_json::to_value(&input).map_err(|error| FolliaError::Invalid {
        message: "input could not be serialized".to_string(),
        details: vec![error.to_string()],
    })?;
    Ok(follia_core::content_hash(&sort_keys(value).to_string()))
}

/// The same JSON value with the keys of every object in sorted order. Struct
/// fields already serialize in a fixed order; this also covers free-form
/// values such as JSON Patch operations, which keep the client's key order.
fn sort_keys(value: Value) -> Value {
    match value {
        Value::Object(object) => {
            let mut entries: Vec<(String, Value)> = object.into_iter().collect();
            entries.sort_by(|(a, _), (b, _)| a.cmp(b));
            let sorted: Map<String, Value> = entries
                .into_iter()
                .map(|(key, value)| (key, sort_keys(value)))
                .collect();
            Value::Object(sorted)
        }
        Value::Array(items) => Value::Array(items.into_iter().map(sort_keys).collect()),
        other => other,
    }
}

/// A `revert` request as it is hashed for idempotency: the commit to revert,
/// the paths to limit it to (none: every path the commit changed) and the
/// message, with its default already applied by the caller.
#[derive(Deserialize)]
struct RevertPayload {
    seq: u64,
    paths: Option<Vec<String>>,
    message: String,
}

/// The payload hash of a `revert` request, for idempotency (contract point
/// 10). Returns `{"ok": "<hex>"}` or `{"err": <FolliaError>}`.
///
/// The ops of a revert are built on the server from history, so the hash
/// covers the request instead: `paths` is a set, so it is sorted and
/// deduplicated. The canonical JSON is wrapped in a `revert` key, so a revert
/// and a commit never share a hash and one cannot replay the other's result.
#[wasm_bindgen]
pub fn revert_payload_hash(request_json: &str) -> String {
    Envelope::from_result(revert_payload_hash_json(request_json)).to_json()
}

fn revert_payload_hash_json(request_json: &str) -> Result<String, FolliaError> {
    let request: RevertPayload = parse_arg("request", request_json)?;
    let paths = request.paths.map(|mut paths| {
        paths.sort();
        paths.dedup();
        paths
    });
    let canonical = serde_json::json!({
        "revert": { "message": request.message, "paths": paths, "seq": request.seq }
    });
    Ok(follia_core::content_hash(&sort_keys(canonical).to_string()))
}

/// Attributes each line of the newest of `versions_json` (an array of
/// `{"seq", "content"}`, oldest first) to the seq that introduced it.
/// Returns `{"ok": [{"seq", "line"}, ...]}` or `{"err": <FolliaError>}`.
#[wasm_bindgen]
pub fn blame_lines(versions_json: &str) -> String {
    Envelope::from_result(blame_lines_json(versions_json)).to_json()
}

fn blame_lines_json(versions_json: &str) -> Result<Vec<follia_core::BlameLine>, FolliaError> {
    let versions: Vec<BlameVersion> = parse_arg("versions", versions_json)?;
    Ok(follia_core::blame_lines(&versions))
}

/// Unified diff from `old` to `new` with three lines of context; empty when equal.
#[wasm_bindgen]
pub fn unified_diff(old: &str, new: &str, old_label: &str, new_label: &str) -> String {
    follia_core::unified_diff(old, new, old_label, new_label)
}

/// Whether `path` has a JSON Schema under the rules file's content
/// `rules_content`: such files never get a live co-editing session. A rules
/// file that does not parse covers every path.
#[wasm_bindgen]
pub fn rules_cover_path(rules_content: &str, path: &str) -> bool {
    follia_core::rules_cover_path(rules_content, path)
}

// -- live co-editing (crates/follia-ydoc) ------------------------------------
//
// Yjs documents cross the boundary as bytes: an encoded state (a v1 update
// recreating the whole document) and updates. Several updates are passed
// at once as one buffer, each preceded by its length (little-endian u32).
// Bad bytes throw an Error; nothing panics on client input.

/// A new session document whose text is `text`, as its encoded state.
#[wasm_bindgen]
pub fn ydoc_seed(text: &str) -> Vec<u8> {
    follia_ydoc::seed(text)
}

/// A session document after updates: its encoded state, and its text's
/// size in UTF-8 bytes. Read the fields, then call `free()`.
#[wasm_bindgen(getter_with_clone)]
pub struct YdocApplied {
    pub state: Vec<u8>,
    pub text_bytes: u32,
}

/// Applies the framed `updates` to the document `state`, in order, and
/// returns the merged (compacted) document. Throws on a malformed update.
#[wasm_bindgen]
pub fn ydoc_apply(state: &[u8], updates: &[u8]) -> Result<YdocApplied, JsError> {
    let applied = follia_ydoc::split_framed(updates)
        .and_then(|updates| follia_ydoc::apply_updates(state, &updates))
        .map_err(|error| JsError::new(&error.to_string()))?;
    Ok(YdocApplied {
        state: applied.state,
        text_bytes: u32::try_from(applied.text_bytes).unwrap_or(u32::MAX),
    })
}

/// The text of the document `state`. Throws when the state is malformed.
#[wasm_bindgen]
pub fn ydoc_text(state: &[u8]) -> Result<String, JsError> {
    follia_ydoc::text(state).map_err(|error| JsError::new(&error.to_string()))
}

/// How many times an `edit` anchor `old` matches in `content`, counted as
/// the `edit` operation counts (overlaps are ambiguous; empty is 0).
#[wasm_bindgen]
pub fn edit_match_count(content: &str, old: &str) -> u32 {
    u32::try_from(follia_core::edit_match_count(content, old)).unwrap_or(u32::MAX)
}

/// An update turning the text of the document `state` into `new_text` (one
/// minimal replacement, UTF-16 offsets). Throws when the state is malformed.
#[wasm_bindgen]
pub fn ydoc_diff_update(state: &[u8], new_text: &str) -> Result<Vec<u8>, JsError> {
    follia_ydoc::diff_update(state, new_text).map_err(|error| JsError::new(&error.to_string()))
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
    fn globs_cross_the_boundary() {
        assert_eq!(
            parse(&normalize_glob("talks/**")),
            json!({"ok": "talks/**"})
        );
        assert_eq!(parse(&normalize_glob("a**"))["err"]["status"], "invalid");
        assert_eq!(
            parse(&paths_visible(
                r#"["talks/**"]"#,
                r#"["talks/a.md","deck/x"]"#
            )),
            json!({"ok": [true, false]})
        );
        assert_eq!(parse(&paths_visible("{", "[]"))["err"]["status"], "invalid");
        assert_eq!(
            parse(&globs_cover_prefix(r#"["talks/**"]"#, "talks/")),
            json!({"ok": true})
        );
        assert_eq!(
            parse(&globs_cover_prefix(r#"["talks/**"]"#, "")),
            json!({"ok": false})
        );
    }

    #[test]
    fn evaluate_commit_enforces_globs() {
        let scoped = r#"{"identity":"a","kind":"agent","admin":false,"paths":["talks/**"]}"#;
        let input =
            r#"{"ops":[{"op":"write","path":"deck/a.md","content":"x","expect":"absent"}]}"#;
        let out = parse(&evaluate_commit(input, EMPTY_STATE, scoped, "null"));
        assert_eq!(out["err"]["status"], "forbidden");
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

    fn payload_hash(input: &str) -> Value {
        parse(&commit_payload_hash(input))
    }

    #[test]
    fn payload_hash_ignores_key_order() {
        let first = r#"{"ops":[{"op":"patch","path":"a.json","expect":1,"ops":[{"op":"add","path":"/x","value":{"b":1,"a":2}}]}],"message":"m"}"#;
        let second = r#"{"message":"m","ops":[{"expect":1,"ops":[{"value":{"a":2,"b":1},"path":"/x","op":"add"}],"path":"a.json","op":"patch"}]}"#;
        let hash = payload_hash(first);
        assert_eq!(hash["ok"].as_str().unwrap().len(), 64);
        assert_eq!(hash, payload_hash(second));
    }

    #[test]
    fn payload_hash_covers_ops_reads_folders_and_message() {
        let base = r#"{"ops":[{"op":"write","path":"a.md","content":"x","expect":"absent"}]}"#;
        let variants = [
            r#"{"ops":[{"op":"write","path":"a.md","content":"y","expect":"absent"}]}"#,
            r#"{"ops":[{"op":"write","path":"a.md","content":"x","expect":"absent"}],"reads":[{"path":"b.md","version":1}]}"#,
            r#"{"ops":[{"op":"write","path":"a.md","content":"x","expect":"absent"}],"folders":[{"prefix":"t/","membership_seq":1}]}"#,
            r#"{"ops":[{"op":"write","path":"a.md","content":"x","expect":"absent"}],"message":"m"}"#,
        ];
        for variant in variants {
            assert_ne!(payload_hash(base), payload_hash(variant), "{variant}");
        }
        // Defaults are part of the canonical form: omitting them changes nothing.
        let explicit = r#"{"ops":[{"op":"write","path":"a.md","content":"x","expect":"absent"}],"reads":[],"folders":[],"message":""}"#;
        assert_eq!(payload_hash(base), payload_hash(explicit));
    }

    #[test]
    fn payload_hash_of_bad_input_is_invalid() {
        assert_eq!(payload_hash("{")["err"]["status"], "invalid");
        assert_eq!(
            payload_hash(r#"{"ops":[{"op":"nope"}]}"#)["err"]["status"],
            "invalid"
        );
    }

    fn revert_hash(request: &str) -> Value {
        parse(&revert_payload_hash(request))
    }

    #[test]
    fn revert_hash_treats_paths_as_a_set() {
        let hash = revert_hash(r#"{"seq":4,"paths":["b.md","a.md","a.md"],"message":"m"}"#);
        assert_eq!(hash["ok"].as_str().unwrap().len(), 64);
        assert_eq!(
            hash,
            revert_hash(r#"{"message":"m","paths":["a.md","b.md"],"seq":4}"#)
        );
    }

    #[test]
    fn revert_hash_covers_seq_paths_and_message() {
        let base = r#"{"seq":4,"paths":null,"message":"m"}"#;
        let variants = [
            r#"{"seq":5,"paths":null,"message":"m"}"#,
            r#"{"seq":4,"paths":["a.md"],"message":"m"}"#,
            r#"{"seq":4,"paths":null,"message":"other"}"#,
        ];
        for variant in variants {
            assert_ne!(revert_hash(base), revert_hash(variant), "{variant}");
        }
        assert_eq!(revert_hash("{")["err"]["status"], "invalid");
    }

    #[test]
    fn blame_lines_envelopes() {
        let versions = r#"[{"seq":1,"content":"a\nb\n"},{"seq":2,"content":"a\nc\n"}]"#;
        assert_eq!(
            parse(&blame_lines(versions)),
            json!({"ok": [{"seq": 1, "line": "a"}, {"seq": 2, "line": "c"}]})
        );
        assert_eq!(parse(&blame_lines("{"))["err"]["status"], "invalid");
    }

    fn framed(updates: &[&[u8]]) -> Vec<u8> {
        updates
            .iter()
            .flat_map(|update| [&(update.len() as u32).to_le_bytes()[..], update].concat())
            .collect()
    }

    #[test]
    fn ydoc_functions_cross_the_boundary() {
        let state = ydoc_seed("Caffè ☕");
        assert_eq!(ydoc_text(&state).unwrap(), "Caffè ☕");
        let update = ydoc_diff_update(&state, "Caffè ☕ e 🎻").unwrap();
        let applied = ydoc_apply(&state, &framed(&[&update, &update])).unwrap();
        assert_eq!(ydoc_text(&applied.state).unwrap(), "Caffè ☕ e 🎻");
        assert_eq!(applied.text_bytes as usize, "Caffè ☕ e 🎻".len());
        // No updates: the same document.
        let same = ydoc_apply(&state, &[]).unwrap();
        assert_eq!(ydoc_text(&same.state).unwrap(), "Caffè ☕");
    }

    #[test]
    fn rules_cover_path_crosses_the_boundary() {
        let rules = r#"{"rules": [{"paths": ["data/*.json"], "schema": ".follia/s.json"}]}"#;
        assert!(rules_cover_path(rules, "data/prices.json"));
        assert!(!rules_cover_path(rules, "talks/a.md"));
    }

    #[test]
    fn explicit_limits_are_used() {
        let input = r#"{"ops":[{"op":"write","path":"a.md","content":"xx","expect":"absent"}]}"#;
        let limits = r#"{"max_ops":10,"max_file_bytes":1,"max_commit_bytes":100}"#;
        let out = parse(&evaluate_commit(input, EMPTY_STATE, AGENT, limits));
        assert_eq!(out["err"]["status"], "too_large");
    }
}
