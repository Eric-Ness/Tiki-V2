//! Lenient, read-only loader for `.tiki/state.json` (#309).
//!
//! `TikiState`'s derived `Deserialize` is all-or-nothing: one `activeWork`
//! entry with an unknown `status`, `pipelineStep` or `type` fails the whole
//! file, and the desktop then shows nothing (or the previous project's data)
//! until that entry is fixed by hand. This loader parses `activeWork` one entry
//! at a time instead:
//!
//! - an entry that parses is kept;
//! - an entry whose only problem is an unrecognized `pipelineStep` is kept with
//!   the step dropped (a newer framework may add steps), plus a warning;
//! - anything else becomes an [`InvalidWorkEntry`] that the frontend renders as
//!   an error card, so the other entries stay visible.
//!
//! Why not `#[serde(other)] Unknown` on `WorkStatus` / `PipelineStep` /
//! `WorkContext`? Those enums are also used by the desktop's round-trip writers
//! (`update_work_status`, `state_transition`), which read the whole file and
//! write it back. An `Unknown` variant would make them silently rewrite an
//! unrecognized value as `"unknown"`. The tolerance therefore lives here, on
//! the read path only, and the writers keep failing loudly on data they don't
//! understand.

use crate::state::{TikiState, WorkContext};
use serde::Serialize;
use serde_json::{Map, Value};
use std::collections::HashMap;

/// An `activeWork` entry that could not be parsed. Carries whatever summary
/// fields could be read from the raw JSON so the error card can say which
/// issue or release it is.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct InvalidWorkEntry {
    /// The `activeWork` key, e.g. `issue:42`.
    pub key: String,
    /// The serde error for the entry.
    pub error: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub work_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub issue_number: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
}

/// What `get_state` sends over IPC: the usual `TikiState` shape (flattened, so
/// existing consumers see no change) plus the entries that failed to parse and
/// any non-fatal warnings.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadedState {
    #[serde(flatten)]
    pub state: TikiState,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub invalid_work: Vec<InvalidWorkEntry>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<String>,
}

/// Parse a state.json document leniently. Errors only when the document is
/// not a JSON object or its non-`activeWork` part can't be read at all.
pub fn parse_state_value(value: Value) -> Result<LoadedState, String> {
    let mut root = match value {
        Value::Object(map) => map,
        other => {
            return Err(format!(
                "state.json must be a JSON object, found {}",
                json_kind(&other)
            ))
        }
    };

    let raw_active = root.remove("activeWork");
    let mut warnings = Vec::new();
    let mut state = parse_state_shell(root, &mut warnings)?;

    let mut invalid_work = Vec::new();
    let mut active_work = HashMap::new();
    match raw_active {
        None | Some(Value::Null) => {}
        Some(Value::Object(entries)) => {
            for (key, raw) in entries {
                match parse_work_entry(&key, raw) {
                    Ok((ctx, warning)) => {
                        if let Some(w) = warning {
                            warnings.push(w);
                        }
                        active_work.insert(key, ctx);
                    }
                    Err(invalid) => invalid_work.push(*invalid),
                }
            }
        }
        Some(other) => invalid_work.push(InvalidWorkEntry {
            key: "activeWork".to_string(),
            error: format!("activeWork must be an object, found {}", json_kind(&other)),
            work_type: None,
            issue_number: None,
            title: None,
            version: None,
            status: None,
        }),
    }
    invalid_work.sort_by(|a, b| a.key.cmp(&b.key));
    state.active_work = active_work;

    Ok(LoadedState {
        state,
        invalid_work,
        warnings,
    })
}

/// Parse everything except `activeWork`. A malformed `history` block is
/// dropped with a warning rather than failing the whole file.
fn parse_state_shell(root: Map<String, Value>, warnings: &mut Vec<String>) -> Result<TikiState, String> {
    match serde_json::from_value::<TikiState>(Value::Object(root.clone())) {
        Ok(state) => Ok(state),
        Err(first) => {
            if root.contains_key("history") {
                let mut without_history = root;
                without_history.remove("history");
                if let Ok(state) = serde_json::from_value::<TikiState>(Value::Object(without_history)) {
                    warnings.push(format!("history ignored: {}", first));
                    return Ok(state);
                }
            }
            Err(format!("state.json could not be read: {}", first))
        }
    }
}

/// Parse one `activeWork` entry. On success, optionally returns a warning
/// (an unrecognized `pipelineStep` that was dropped).
fn parse_work_entry(key: &str, raw: Value) -> Result<(WorkContext, Option<String>), Box<InvalidWorkEntry>> {
    let first_err = match serde_json::from_value::<WorkContext>(raw.clone()) {
        Ok(ctx) => return Ok((ctx, None)),
        Err(e) => e,
    };

    // A step this build doesn't know (a newer framework) shouldn't hide the
    // card: retry without it.
    if let Value::Object(map) = &raw {
        if let Some(step) = map.get("pipelineStep").filter(|s| !s.is_null()) {
            let step_text = step.as_str().map(str::to_string).unwrap_or_else(|| step.to_string());
            let mut stripped = map.clone();
            stripped.remove("pipelineStep");
            if let Ok(ctx) = serde_json::from_value::<WorkContext>(Value::Object(stripped)) {
                return Ok((
                    ctx,
                    Some(format!("{}: ignored unrecognized pipelineStep {:?}", key, step_text)),
                ));
            }
        }
    }

    Err(Box::new(invalid_entry(key, &raw, first_err.to_string())))
}

fn invalid_entry(key: &str, raw: &Value, error: String) -> InvalidWorkEntry {
    let str_at = |ptr: &str| raw.pointer(ptr).and_then(Value::as_str).map(str::to_string);
    let issue_number = raw
        .pointer("/issue/number")
        .and_then(Value::as_u64)
        .or_else(|| raw.get("issueNumber").and_then(Value::as_u64))
        .or_else(|| {
            key.strip_prefix("issue:")
                .and_then(|n| n.parse::<u64>().ok())
        });
    InvalidWorkEntry {
        key: key.to_string(),
        error,
        work_type: str_at("/type"),
        issue_number,
        title: str_at("/issue/title").or_else(|| str_at("/title")),
        version: str_at("/release/version")
            .or_else(|| key.strip_prefix("release:").map(str::to_string)),
        status: raw.get("status").map(|s| match s.as_str() {
            Some(text) => text.to_string(),
            None => s.to_string(),
        }),
    }
}

fn json_kind(v: &Value) -> &'static str {
    match v {
        Value::Null => "null",
        Value::Bool(_) => "a boolean",
        Value::Number(_) => "a number",
        Value::String(_) => "a string",
        Value::Array(_) => "an array",
        Value::Object(_) => "an object",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::{PipelineStep, WorkStatus};
    use serde_json::json;

    fn good_issue(n: u32) -> Value {
        json!({
            "type": "issue",
            "issue": { "number": n, "title": format!("Issue {}", n) },
            "status": "executing",
            "pipelineStep": "EXECUTE",
            "createdAt": "2026-12-01T00:00:00Z"
        })
    }

    #[test]
    fn one_malformed_entry_does_not_hide_the_others() {
        let doc = json!({
            "schemaVersion": 1,
            "activeWork": {
                "issue:1": good_issue(1),
                "issue:2": {
                    "type": "issue",
                    "issue": { "number": 2, "title": "Broken" },
                    "status": "exploding",
                    "createdAt": "2026-12-01T00:00:00Z"
                },
                "issue:3": good_issue(3),
                "release:v9": { "type": "galaxy", "status": "pending" }
            },
            "history": { "recentIssues": [{ "number": 7, "completedAt": "2026-11-01T00:00:00Z" }] }
        });

        let loaded = parse_state_value(doc).expect("lenient parse must succeed");
        let mut keys: Vec<_> = loaded.state.active_work.keys().cloned().collect();
        keys.sort();
        assert_eq!(keys, vec!["issue:1".to_string(), "issue:3".to_string()]);

        assert_eq!(loaded.invalid_work.len(), 2);
        let bad = &loaded.invalid_work[0];
        assert_eq!(bad.key, "issue:2");
        assert_eq!(bad.issue_number, Some(2));
        assert_eq!(bad.title.as_deref(), Some("Broken"));
        assert_eq!(bad.status.as_deref(), Some("exploding"));
        assert!(bad.error.contains("exploding"), "error names the bad value: {}", bad.error);
        let bad_release = &loaded.invalid_work[1];
        assert_eq!(bad_release.key, "release:v9");
        assert_eq!(bad_release.version.as_deref(), Some("v9"));
        assert_eq!(bad_release.work_type.as_deref(), Some("galaxy"));

        // History still comes through.
        let recent = loaded.state.history.unwrap().recent_issues.unwrap();
        assert_eq!(recent[0].number, 7);
    }

    #[test]
    fn strict_typed_parse_fails_where_lenient_parse_recovers() {
        // Guards the premise: the derived Deserialize really is all-or-nothing,
        // so get_state must keep going through this loader.
        let doc = json!({
            "activeWork": {
                "issue:1": good_issue(1),
                "issue:2": { "type": "issue", "issue": { "number": 2 }, "status": "nope" }
            }
        });
        assert!(serde_json::from_value::<TikiState>(doc.clone()).is_err());
        let loaded = parse_state_value(doc).unwrap();
        assert_eq!(loaded.state.active_work.len(), 1);
        assert_eq!(loaded.invalid_work.len(), 1);
    }

    #[test]
    fn unknown_pipeline_step_keeps_the_card_and_warns() {
        let mut entry = good_issue(5);
        entry["pipelineStep"] = json!("VERIFY");
        let loaded = parse_state_value(json!({ "activeWork": { "issue:5": entry } })).unwrap();
        assert!(loaded.invalid_work.is_empty());
        match loaded.state.active_work.get("issue:5").unwrap() {
            WorkContext::Issue(ctx) => {
                assert_eq!(ctx.status, WorkStatus::Executing);
                assert!(ctx.pipeline_step.is_none());
            }
            _ => panic!("expected an issue"),
        }
        assert_eq!(loaded.warnings.len(), 1);
        assert!(loaded.warnings[0].contains("VERIFY"));
    }

    #[test]
    fn known_pipeline_step_is_kept() {
        let loaded = parse_state_value(json!({ "activeWork": { "issue:1": good_issue(1) } })).unwrap();
        match loaded.state.active_work.get("issue:1").unwrap() {
            WorkContext::Issue(ctx) => assert_eq!(ctx.pipeline_step, Some(PipelineStep::Execute)),
            _ => panic!("expected an issue"),
        }
        assert!(loaded.warnings.is_empty());
    }

    #[test]
    fn malformed_history_is_dropped_with_a_warning() {
        let doc = json!({
            "activeWork": { "issue:1": good_issue(1) },
            "history": { "recentIssues": "not-an-array" }
        });
        let loaded = parse_state_value(doc).unwrap();
        assert_eq!(loaded.state.active_work.len(), 1);
        assert!(loaded.state.history.is_none());
        assert!(loaded.warnings.iter().any(|w| w.starts_with("history ignored")));
    }

    #[test]
    fn non_object_active_work_is_reported_not_fatal() {
        let loaded = parse_state_value(json!({ "activeWork": [1, 2] })).unwrap();
        assert!(loaded.state.active_work.is_empty());
        assert_eq!(loaded.invalid_work[0].key, "activeWork");
    }

    #[test]
    fn non_object_document_is_an_error() {
        assert!(parse_state_value(json!([1, 2, 3])).is_err());
    }

    #[test]
    fn ipc_payload_keeps_the_tiki_state_shape() {
        let doc = json!({
            "schemaVersion": 1,
            "activeWork": {
                "issue:1": good_issue(1),
                "issue:2": { "type": "issue", "status": "bad" }
            }
        });
        let payload = serde_json::to_value(parse_state_value(doc).unwrap()).unwrap();
        assert_eq!(payload["schemaVersion"], 1);
        assert_eq!(payload["activeWork"]["issue:1"]["status"], "executing");
        assert_eq!(payload["invalidWork"][0]["key"], "issue:2");
        assert_eq!(payload["invalidWork"][0]["issueNumber"], 2);
        // Clean files carry no extra keys.
        let clean = serde_json::to_value(
            parse_state_value(json!({ "activeWork": { "issue:1": good_issue(1) } })).unwrap(),
        )
        .unwrap();
        assert!(clean.get("invalidWork").is_none());
        assert!(clean.get("warnings").is_none());
    }

    #[test]
    fn missing_or_null_active_work_is_empty() {
        for doc in [json!({}), json!({ "activeWork": null })] {
            let loaded = parse_state_value(doc).unwrap();
            assert!(loaded.state.active_work.is_empty() && loaded.invalid_work.is_empty());
        }
    }

    #[test]
    fn errors_name_what_was_found() {
        for (value, kind) in [
            (json!(null), "null"),
            (json!(true), "a boolean"),
            (json!(1), "a number"),
            (json!("x"), "a string"),
            (json!([]), "an array"),
        ] {
            assert_eq!(parse_state_value(value).unwrap_err(), format!("state.json must be a JSON object, found {kind}"));
        }
        assert_eq!(json_kind(&json!({})), "an object");
        for doc in [json!({ "schemaVersion": "one" }), json!({ "schemaVersion": "one", "history": {} })] {
            assert!(parse_state_value(doc).unwrap_err().starts_with("state.json could not be read"));
        }
    }

    #[test]
    fn an_entry_with_more_than_an_unknown_step_wrong_is_invalid() {
        let mut odd = good_issue(4);
        odd["pipelineStep"] = json!(9);
        odd["status"] = json!(12);
        let active = json!({ "issue:4": odd, "issue:5": "text", "x": { "issueNumber": 6, "title": "Old" } });
        let invalid = parse_state_value(json!({ "activeWork": active })).unwrap().invalid_work;
        assert_eq!((invalid[0].status.as_deref(), invalid[0].issue_number), (Some("12"), Some(4)));
        assert_eq!((invalid[1].status.as_deref(), invalid[1].issue_number), (None, Some(5)));
        assert_eq!((invalid[2].title.as_deref(), invalid[2].issue_number), (Some("Old"), Some(6)));
    }
}
