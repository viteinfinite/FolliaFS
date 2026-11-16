//! JSON Schema validation at commit (contract point 9).
//!
//! Rules live in `.follia/rules.json`, which only admins can change:
//!
//! ```json
//! {"rules": [{"paths": ["data/prices.json", "data/*.json"],
//!             "schema": ".follia/schemas/prices.schema.json"}]}
//! ```
//!
//! After a commit's ops are applied, every file the commit creates or
//! changes that matches a rule's `paths` must be JSON that validates against
//! the rule's schema (all matching rules apply). Files the commit does not
//! touch are not checked again, so tightening a schema never blocks edits to
//! other files (spec "Risks": grandfathering). Deleted files are not checked.
//!
//! When a commit changes anything under `.follia/`, the rules themselves are
//! checked on the state after the commit: the rules file parses, and every
//! schema it names exists, is JSON and compiles. Schemas live under
//! `.follia/` too, so they are admin-only and always loaded with the state.
//!
//! Validation never fetches anything: a `$ref` to another document fails to
//! compile.

use std::collections::BTreeMap;

use jsonschema::{PatternOptions, Validator};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::commit::{ChangeKind, FileChange, StateView};
use crate::error::FolliaError;
use crate::glob::{any_glob_matches, normalize_glob};
use crate::path::{is_reserved, normalize_path};

/// Where the validation rules live.
pub const RULES_PATH: &str = ".follia/rules.json";

/// Most schema errors returned for one commit.
pub const MAX_SCHEMA_ERRORS: usize = 20;

/// Longest error message kept (in bytes): a message can quote the offending
/// value, which may be a whole document.
const MAX_MESSAGE_BYTES: usize = 300;

/// Compiled regexes in schemas (`pattern`, `patternProperties`) use the
/// linear-time `regex` engine, with the same compiled-size cap as
/// `regex_replace`, so a schema cannot make validation backtrack.
const MAX_SCHEMA_REGEX_BYTES: usize = 1024 * 1024;

/// One validation failure: which file, which schema, where in the document.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SchemaError {
    /// The file that failed.
    pub path: String,
    /// The schema it was checked against, or the rules file itself.
    pub schema: String,
    /// JSON Pointer into the file ("" for the whole document).
    pub instance_path: String,
    pub message: String,
}

/// One rule: files matching `paths` must validate against `schema`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Rule {
    /// Normalized globs.
    pub paths: Vec<String>,
    /// Normalized path of the schema, under `.follia/`.
    pub schema: String,
}

/// The rules file as written.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RulesFile {
    rules: Vec<RawRule>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawRule {
    paths: Vec<String>,
    schema: String,
}

/// Parses and checks the content of the rules file.
pub fn parse_rules(content: &str) -> Result<Vec<Rule>, FolliaError> {
    let file: RulesFile = serde_json::from_str(content)
        .map_err(|error| rules_invalid(format!("it does not parse: {error}")))?;
    file.rules
        .into_iter()
        .enumerate()
        .map(|(index, raw)| check_rule(index, raw))
        .collect()
}

/// True when `path` has a schema: a rule of `rules_content` (the rules
/// file's content) covers it. Rules that do not parse count as covering
/// every path, so a broken rules file never lets a file skip validation.
pub fn rules_cover_path(rules_content: &str, path: &str) -> bool {
    match parse_rules(rules_content) {
        Ok(rules) => rules.iter().any(|rule| any_glob_matches(&rule.paths, path)),
        Err(_) => true,
    }
}

fn check_rule(index: usize, raw: RawRule) -> Result<Rule, FolliaError> {
    if raw.paths.is_empty() {
        return Err(rules_invalid(format!("rule {index} has no `paths`")));
    }
    let mut paths = Vec::with_capacity(raw.paths.len());
    for glob in &raw.paths {
        let normalized = normalize_glob(glob).map_err(|_| {
            rules_invalid(format!("rule {index}: {glob:?} is not a valid path glob"))
        })?;
        paths.push(normalized);
    }
    let schema = normalize_path(&raw.schema)
        .ok()
        .filter(|schema| is_reserved(schema))
        .ok_or_else(|| {
            rules_invalid(format!(
                "rule {index}: schema {:?} must be a file under .follia/",
                raw.schema
            ))
        })?;
    Ok(Rule { paths, schema })
}

/// Checks the files changed by a commit against the rules, on the state the
/// commit would leave. `changes` are the commit's planned changes, `state`
/// the state before it, which must hold every live file under `.follia/`
/// with its content.
pub fn check_changes(changes: &[FileChange], state: &StateView) -> Result<(), FolliaError> {
    let after = StateAfter::new(changes, state);
    let Some(rules_content) = after.content(RULES_PATH)? else {
        // No rules file: nothing to validate.
        return Ok(());
    };
    let rules = parse_rules(rules_content)?;
    let mut schemas = SchemaSet::default();

    // A commit that touches the configuration must leave every rule usable.
    if changes.iter().any(|change| is_reserved(&change.path)) {
        for rule in &rules {
            schemas.compile(&rule.schema, &after)?;
        }
    }

    let mut errors = Vec::new();
    for change in changes {
        let ChangeKind::Upsert { content, .. } = &change.kind else {
            continue;
        };
        let matching: Vec<&Rule> = rules
            .iter()
            .filter(|rule| any_glob_matches(&rule.paths, &change.path))
            .collect();
        if matching.is_empty() {
            continue;
        }
        let document: Value = match serde_json::from_str(content) {
            Ok(document) => document,
            Err(error) => {
                errors.push(SchemaError {
                    path: change.path.clone(),
                    schema: matching[0].schema.clone(),
                    instance_path: String::new(),
                    message: format!("not valid JSON: {error}"),
                });
                continue;
            }
        };
        for rule in matching {
            let validator = schemas.compile(&rule.schema, &after)?;
            for error in validator.iter_errors(&document) {
                errors.push(SchemaError {
                    path: change.path.clone(),
                    schema: rule.schema.clone(),
                    instance_path: error.instance_path().to_string(),
                    message: capped(error.to_string()),
                });
            }
        }
    }
    schema_errors(errors)
}

/// The `invalid` error for a list of schema errors, capped; Ok when empty.
fn schema_errors(mut errors: Vec<SchemaError>) -> Result<(), FolliaError> {
    if errors.is_empty() {
        return Ok(());
    }
    let total = errors.len();
    errors.truncate(MAX_SCHEMA_ERRORS);
    let mut message = format!(
        "{} does not match its schema ({total} error{})",
        errors[0].path,
        if total == 1 { "" } else { "s" }
    );
    if total > MAX_SCHEMA_ERRORS {
        message.push_str(&format!("; the first {MAX_SCHEMA_ERRORS} are listed"));
    }
    Err(FolliaError::SchemaInvalid {
        message,
        details: Vec::new(),
        errors,
    })
}

/// The content of each path once the commit is applied: the planned change
/// when there is one, the current content otherwise.
struct StateAfter<'a> {
    changed: BTreeMap<&'a str, Option<&'a str>>,
    state: &'a StateView,
}

impl<'a> StateAfter<'a> {
    fn new(changes: &'a [FileChange], state: &'a StateView) -> Self {
        let mut changed = BTreeMap::new();
        for change in changes {
            let content = match &change.kind {
                ChangeKind::Upsert { content, .. } => Some(content.as_str()),
                ChangeKind::Tombstone => None,
            };
            changed.insert(change.path.as_str(), content);
        }
        StateAfter { changed, state }
    }

    /// The content of a live file after the commit; None when it is missing
    /// or deleted. A live file the caller did not load is an error, never
    /// "missing": validation must not pass because of an incomplete view.
    fn content(&self, path: &str) -> Result<Option<&'a str>, FolliaError> {
        if let Some(content) = self.changed.get(path) {
            return Ok(*content);
        }
        if !self.state.is_live(path) {
            return Ok(None);
        }
        match self.state.contents.get(path) {
            Some(content) => Ok(Some(content.as_str())),
            None => Err(FolliaError::invalid(format!(
                "state view missing content for {path}"
            ))),
        }
    }
}

/// Schemas compiled for one commit, by path.
#[derive(Default)]
struct SchemaSet {
    compiled: BTreeMap<String, Validator>,
}

impl SchemaSet {
    fn compile(&mut self, path: &str, after: &StateAfter) -> Result<&Validator, FolliaError> {
        if !self.compiled.contains_key(path) {
            let validator = compile_schema(path, after)?;
            self.compiled.insert(path.to_string(), validator);
        }
        Ok(&self.compiled[path])
    }
}

fn compile_schema(path: &str, after: &StateAfter) -> Result<Validator, FolliaError> {
    let Some(content) = after.content(path)? else {
        return Err(rules_invalid(format!("schema {path} does not exist")));
    };
    let schema: Value = serde_json::from_str(content)
        .map_err(|error| rules_invalid(format!("schema {path} is not valid JSON: {error}")))?;
    jsonschema::options()
        .with_pattern_options(PatternOptions::regex().size_limit(MAX_SCHEMA_REGEX_BYTES))
        .build(&schema)
        .map_err(|error| {
            rules_invalid(format!(
                "schema {path} does not compile: {}",
                capped(error.to_string())
            ))
        })
}

fn rules_invalid(reason: String) -> FolliaError {
    FolliaError::Invalid {
        message: format!("the validation rules in {RULES_PATH} are not usable: {reason}"),
        details: vec![RULES_PATH.to_string()],
    }
}

/// Cuts a message to MAX_MESSAGE_BYTES, on a character boundary.
fn capped(mut message: String) -> String {
    if message.len() <= MAX_MESSAGE_BYTES {
        return message;
    }
    let mut end = MAX_MESSAGE_BYTES;
    while !message.is_char_boundary(end) {
        end -= 1;
    }
    message.truncate(end);
    message.push('…');
    message
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hash::content_hash;
    use crate::model::FileState;

    const PRICES_SCHEMA: &str = r#"{
        "type": "object",
        "required": ["items"],
        "properties": {
            "items": {
                "type": "array",
                "items": {
                    "type": "object",
                    "required": ["sku", "price"],
                    "properties": {
                        "sku": {"type": "string", "pattern": "^[A-Z]{3}-\\d+$"},
                        "price": {"type": "number", "minimum": 0}
                    }
                }
            }
        }
    }"#;

    const RULES: &str =
        r#"{"rules": [{"paths": ["data/*.json"], "schema": ".follia/schemas/prices.json"}]}"#;

    fn live_state(files: &[(&str, &str)]) -> StateView {
        let mut state = StateView::default();
        for (path, content) in files {
            state.files.insert(
                path.to_string(),
                FileState {
                    version: 1,
                    deleted: false,
                    content_hash: content_hash(content),
                    commit_seq: 1,
                    created_seq: 1,
                },
            );
            state.contents.insert(path.to_string(), content.to_string());
        }
        state
    }

    fn configured() -> StateView {
        live_state(&[
            (RULES_PATH, RULES),
            (".follia/schemas/prices.json", PRICES_SCHEMA),
        ])
    }

    fn upsert(path: &str, content: &str) -> FileChange {
        FileChange {
            path: path.into(),
            new_version: 1,
            kind: ChangeKind::Upsert {
                content: content.into(),
                content_hash: content_hash(content),
                created: true,
            },
        }
    }

    fn tombstone(path: &str) -> FileChange {
        FileChange {
            path: path.into(),
            new_version: 2,
            kind: ChangeKind::Tombstone,
        }
    }

    fn schema_errors_of(result: Result<(), FolliaError>) -> Vec<SchemaError> {
        match result {
            Err(FolliaError::SchemaInvalid { errors, .. }) => errors,
            other => panic!("expected schema errors, got {other:?}"),
        }
    }

    fn rules_error(result: Result<(), FolliaError>) -> String {
        match result {
            Err(FolliaError::Invalid { message, .. }) => message,
            other => panic!("expected an invalid rules error, got {other:?}"),
        }
    }

    #[test]
    fn rules_cover_matching_paths_only() {
        assert!(rules_cover_path(RULES, "data/prices.json"));
        assert!(!rules_cover_path(RULES, "talks/a.md"));
        assert!(!rules_cover_path(RULES, "data/sub/prices.json"));
        // A rules file that does not parse covers everything.
        assert!(rules_cover_path("{", "talks/a.md"));
    }

    #[test]
    fn valid_documents_pass() {
        let changes = [upsert(
            "data/prices.json",
            r#"{"items": [{"sku": "ABC-1", "price": 3.5}]}"#,
        )];
        assert_eq!(check_changes(&changes, &configured()), Ok(()));
    }

    #[test]
    fn invalid_documents_fail_with_instance_paths() {
        let changes = [upsert(
            "data/prices.json",
            r#"{"items": [{"sku": "ABC-1", "price": "free"}, {"sku": "bad", "price": -1}]}"#,
        )];
        let errors = schema_errors_of(check_changes(&changes, &configured()));
        let paths: Vec<&str> = errors.iter().map(|e| e.instance_path.as_str()).collect();
        assert!(paths.contains(&"/items/0/price"), "{paths:?}");
        assert!(paths.contains(&"/items/1/sku"), "{paths:?}");
        assert!(paths.contains(&"/items/1/price"), "{paths:?}");
        assert!(errors.iter().all(|e| e.path == "data/prices.json"));
        assert!(errors
            .iter()
            .all(|e| e.schema == ".follia/schemas/prices.json"));
    }

    #[test]
    fn non_json_content_fails() {
        let changes = [upsert("data/prices.json", "not json")];
        let errors = schema_errors_of(check_changes(&changes, &configured()));
        assert_eq!(errors.len(), 1);
        assert_eq!(errors[0].instance_path, "");
        assert!(errors[0].message.starts_with("not valid JSON"));
    }

    #[test]
    fn files_outside_the_rules_and_deletes_are_not_checked() {
        let changes = [
            upsert("talks/a.md", "not json"),
            upsert("data/sub/x.json", "not json"),
            tombstone("data/prices.json"),
        ];
        assert_eq!(check_changes(&changes, &configured()), Ok(()));
    }

    #[test]
    fn untouched_files_are_grandfathered() {
        // An existing invalid file is not checked by a commit that leaves it alone.
        let mut state = configured();
        state = StateView {
            files: state
                .files
                .into_iter()
                .chain(live_state(&[("data/old.json", "garbage")]).files)
                .collect(),
            contents: state
                .contents
                .into_iter()
                .chain(live_state(&[("data/old.json", "garbage")]).contents)
                .collect(),
            ..StateView::default()
        };
        let changes = [upsert("data/new.json", r#"{"items": []}"#)];
        assert_eq!(check_changes(&changes, &state), Ok(()));
    }

    #[test]
    fn no_rules_file_means_no_validation() {
        let changes = [upsert("data/prices.json", "not json")];
        assert_eq!(check_changes(&changes, &StateView::default()), Ok(()));
    }

    #[test]
    fn errors_are_capped() {
        let items: Vec<String> = (0..50)
            .map(|_| r#"{"sku": 1, "price": "x"}"#.into())
            .collect();
        let document = format!(r#"{{"items": [{}]}}"#, items.join(","));
        let result = check_changes(&[upsert("data/prices.json", &document)], &configured());
        match result {
            Err(FolliaError::SchemaInvalid {
                errors, message, ..
            }) => {
                assert_eq!(errors.len(), MAX_SCHEMA_ERRORS);
                assert!(message.contains("100 errors"), "{message}");
            }
            other => panic!("expected schema errors, got {other:?}"),
        }
    }

    #[test]
    fn a_new_schema_applies_in_the_same_commit() {
        let changes = [
            upsert(RULES_PATH, RULES),
            upsert(".follia/schemas/prices.json", PRICES_SCHEMA),
            upsert("data/prices.json", r#"{"items": 3}"#),
        ];
        let errors = schema_errors_of(check_changes(&changes, &StateView::default()));
        assert_eq!(errors[0].instance_path, "/items");
    }

    #[test]
    fn bad_rules_files_are_refused() {
        for rules in [
            "not json",
            r#"{"rule": []}"#,
            r#"{"rules": [{"paths": [], "schema": ".follia/s.json"}]}"#,
            r#"{"rules": [{"paths": ["a**"], "schema": ".follia/s.json"}]}"#,
            r#"{"rules": [{"paths": ["a"], "schema": "schemas/s.json"}]}"#,
            r#"{"rules": [{"paths": ["a"], "schema": ".follia/s.json", "extra": 1}]}"#,
        ] {
            let message = rules_error(check_changes(
                &[upsert(RULES_PATH, rules)],
                &StateView::default(),
            ));
            assert!(message.contains(RULES_PATH), "{rules}: {message}");
        }
    }

    #[test]
    fn rules_must_name_existing_compilable_schemas() {
        let missing = rules_error(check_changes(
            &[upsert(RULES_PATH, RULES)],
            &StateView::default(),
        ));
        assert!(missing.contains("does not exist"), "{missing}");

        let not_json = [
            upsert(RULES_PATH, RULES),
            upsert(".follia/schemas/prices.json", "{"),
        ];
        let message = rules_error(check_changes(&not_json, &StateView::default()));
        assert!(message.contains("not valid JSON"), "{message}");

        let bad_schema = [
            upsert(RULES_PATH, RULES),
            upsert(".follia/schemas/prices.json", r#"{"type": "no-such-type"}"#),
        ];
        let message = rules_error(check_changes(&bad_schema, &StateView::default()));
        assert!(message.contains("does not compile"), "{message}");

        let remote = [
            upsert(RULES_PATH, RULES),
            upsert(
                ".follia/schemas/prices.json",
                r#"{"$ref": "https://example.com/schema.json"}"#,
            ),
        ];
        let message = rules_error(check_changes(&remote, &StateView::default()));
        assert!(message.contains("does not compile"), "{message}");
    }

    #[test]
    fn deleting_a_schema_in_use_is_refused() {
        let changes = [tombstone(".follia/schemas/prices.json")];
        let message = rules_error(check_changes(&changes, &configured()));
        assert!(message.contains("does not exist"), "{message}");
    }

    #[test]
    fn unloaded_rules_content_is_an_error_not_a_pass() {
        let mut state = configured();
        state.contents.remove(RULES_PATH);
        let result = check_changes(&[upsert("data/prices.json", "x")], &state);
        assert_eq!(result.unwrap_err().code(), "invalid");
    }

    #[test]
    fn long_messages_are_capped() {
        let long = "é".repeat(400);
        let capped = capped(long);
        assert!(capped.len() <= MAX_MESSAGE_BYTES + '…'.len_utf8());
        assert!(capped.ends_with('…'));
    }
}
