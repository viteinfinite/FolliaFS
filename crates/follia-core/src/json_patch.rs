//! JSON Patch (RFC 6902) application (the `patch` operation).

use serde_json::Value;

use crate::error::{ConflictInfo, FolliaError};

/// Applies RFC 6902 operations to a JSON file and returns the pretty-printed
/// result with a trailing newline.
///
/// A failed `test` op is a field-level precondition ("Operations and
/// protocol": `test` ops add field-level checks), so it is reported as a
/// conflict; any other failure is `invalid`.
pub fn apply_json_patch(path: &str, content: &str, ops: &Value) -> Result<String, FolliaError> {
    let mut document: Value =
        serde_json::from_str(content).map_err(|err| FolliaError::Invalid {
            message: format!("{path} is not valid JSON"),
            details: vec![err.to_string()],
        })?;
    let patch: json_patch::Patch =
        serde_json::from_value(ops.clone()).map_err(|err| FolliaError::Invalid {
            message: "invalid JSON Patch operations".to_string(),
            details: vec![err.to_string()],
        })?;

    if let Err(err) = json_patch::patch(&mut document, &patch) {
        if matches!(err.kind, json_patch::PatchErrorKind::TestFailed) {
            return Err(FolliaError::Conflict(ConflictInfo::PatchTest {
                path: path.to_string(),
                pointer: err.path.to_string(),
            }));
        }
        return Err(FolliaError::Invalid {
            message: format!("JSON Patch failed on {path}"),
            details: vec![err.to_string()],
        });
    }

    let mut output =
        serde_json::to_string_pretty(&document).map_err(|err| FolliaError::Invalid {
            message: format!("cannot serialize patched {path}"),
            details: vec![err.to_string()],
        })?;
    output.push('\n');
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn applies_replace_and_add() {
        let ops = json!([
            {"op": "replace", "path": "/price", "value": 12},
            {"op": "add", "path": "/currency", "value": "EUR"}
        ]);
        let out = apply_json_patch("p.json", r#"{"price": 10}"#, &ops).unwrap();
        assert_eq!(out, "{\n  \"price\": 12,\n  \"currency\": \"EUR\"\n}\n");
    }

    #[test]
    fn keeps_key_order() {
        let ops = json!([{"op": "replace", "path": "/a", "value": 3}]);
        let out = apply_json_patch("p.json", r#"{"b":1,"a":2}"#, &ops).unwrap();
        assert_eq!(out, "{\n  \"b\": 1,\n  \"a\": 3\n}\n");
    }

    #[test]
    fn passing_test_op() {
        let ops = json!([
            {"op": "test", "path": "/price", "value": 10},
            {"op": "replace", "path": "/price", "value": 11}
        ]);
        let out = apply_json_patch("p.json", r#"{"price": 10}"#, &ops).unwrap();
        assert!(out.contains("11"));
    }

    #[test]
    fn failing_test_op_is_a_conflict() {
        let ops = json!([{"op": "test", "path": "/price", "value": 99}]);
        let err = apply_json_patch("p.json", r#"{"price": 10}"#, &ops).unwrap_err();
        assert_eq!(
            err,
            FolliaError::Conflict(ConflictInfo::PatchTest {
                path: "p.json".into(),
                pointer: "/price".into()
            })
        );
    }

    #[test]
    fn content_not_json_is_invalid() {
        let err = apply_json_patch("p.json", "not json", &json!([])).unwrap_err();
        assert_eq!(err.code(), "invalid");
    }

    #[test]
    fn malformed_ops_are_invalid() {
        let err = apply_json_patch("p.json", "{}", &json!([{"op": "nope"}])).unwrap_err();
        assert_eq!(err.code(), "invalid");
    }

    #[test]
    fn bad_pointer_is_invalid() {
        let ops = json!([{"op": "remove", "path": "/missing"}]);
        let err = apply_json_patch("p.json", "{}", &ops).unwrap_err();
        assert_eq!(err.code(), "invalid");
    }
}
