use crate::fs_utils::{self, failed};
#[cfg(not(test))]
use dirs::config_dir;
// Tests must never read or replace the developer's own key.
#[cfg(test)]
use tests::config_dir;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

// --- Config (stored in config_dir/tiki-desktop/claude-api.json) ---

#[derive(Debug, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct ApiConfig {
    #[serde(default)]
    session_key: Option<String>,
    #[serde(default)]
    org_id: Option<String>,
}

fn config_path() -> Result<PathBuf, String> {
    Ok(config_dir().ok_or("No config directory")?.join("tiki-desktop").join("claude-api.json"))
}

fn load_config() -> ApiConfig {
    config_path()
        .ok()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|c| serde_json::from_str(&c).ok())
        .unwrap_or_default()
}

fn save_config(config: &ApiConfig) -> Result<(), String> {
    let path = config_path()?;
    std::fs::create_dir_all(path.parent().unwrap_or(&path)).map_err(|e| e.to_string())?;
    fs_utils::write_json(&path, config)
}

// --- API response types (serialized as camelCase to frontend) ---

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeApiUsage {
    five_hour: Option<UsageLimit>,
    seven_day: Option<UsageLimit>,
    seven_day_opus: Option<UsageLimit>,
    seven_day_sonnet: Option<UsageLimit>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageLimit {
    utilization: f64,
    resets_at: Option<String>,
}

// --- HTTP helpers ---

const API: &str = "https://claude.ai/api";

fn api_headers(session_key: &str) -> Result<HeaderMap, String> {
    let fixed = [
        ("accept", "*/*"),
        ("accept-language", "en-US,en;q=0.9"),
        ("content-type", "application/json"),
        ("anthropic-client-platform", "web_claude_ai"),
        ("anthropic-client-version", "1.0.0"),
        ("user-agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"),
        ("origin", "https://claude.ai"),
        ("referer", "https://claude.ai/settings/usage"),
        ("sec-fetch-dest", "empty"),
        ("sec-fetch-mode", "cors"),
        ("sec-fetch-site", "same-origin"),
    ];
    let mut headers: HeaderMap = fixed
        .into_iter()
        .map(|(name, value)| (HeaderName::from_static(name), HeaderValue::from_static(value)))
        .collect();
    let cookie = HeaderValue::from_str(&format!("sessionKey={}", session_key));
    headers.insert("cookie", cookie.map_err(|_| "The session key contains characters that are not allowed")?);
    Ok(headers)
}

/// GET `url` as JSON; `what` names the API in the error.
async fn get_json(url: String, session_key: &str, what: &str) -> Result<serde_json::Value, String> {
    let request = reqwest::Client::new().get(url).headers(api_headers(session_key)?);
    let resp = request.send().await.map_err(failed("Request failed"))?;
    if !resp.status().is_success() {
        return Err(format!("{} API returned {}", what, resp.status()));
    }
    resp.json().await.map_err(failed("Unexpected answer"))
}

async fn resolve_org_id(api: &str, session_key: &str) -> Result<String, String> {
    let orgs = get_json(format!("{}/organizations", api), session_key, "Organizations").await?;
    let id = orgs[0]["uuid"].as_str().map(String::from);
    id.ok_or_else(|| "No organizations found".to_string())
}

fn parse_limit(v: &serde_json::Value) -> Option<UsageLimit> {
    Some(UsageLimit {
        utilization: v.get("utilization")?.as_f64()?,
        resets_at: v
            .get("resets_at")
            .and_then(|r| r.as_str())
            .map(String::from),
    })
}

// --- Tauri commands ---

#[tauri::command]
pub async fn get_claude_usage() -> Result<Option<ClaudeApiUsage>, String> {
    usage_from(API).await
}

async fn usage_from(api: &str) -> Result<Option<ClaudeApiUsage>, String> {
    let mut config = load_config();
    let session_key = match &config.session_key {
        Some(k) if !k.is_empty() => k.clone(),
        _ => return Ok(None),
    };

    // Resolve org ID (fetch + cache if needed)
    let org_id = match &config.org_id {
        Some(id) if !id.is_empty() => id.clone(),
        _ => {
            let id = resolve_org_id(api, &session_key).await?;
            config.org_id = Some(id.clone());
            let _ = save_config(&config);
            id
        }
    };

    let data = get_json(format!("{}/organizations/{}/usage", api, org_id), &session_key, "Usage").await?;
    Ok(Some(ClaudeApiUsage {
        five_hour: data.get("five_hour").and_then(parse_limit),
        seven_day: data.get("seven_day").and_then(parse_limit),
        seven_day_opus: data.get("seven_day_opus").and_then(parse_limit),
        seven_day_sonnet: data.get("seven_day_sonnet").and_then(parse_limit),
    }))
}

#[tauri::command]
pub fn save_claude_session_key(key: String) -> Result<(), String> {
    let mut config = load_config();
    // Pasting often brings a line break along, which no HTTP header may contain.
    config.session_key = Some(key.trim().to_string());
    config.org_id = None; // Clear cached org when key changes
    save_config(&config)
}

#[tauri::command]
pub fn has_claude_session_key() -> bool {
    load_config()
        .session_key
        .map_or(false, |k| !k.is_empty())
}

#[tauri::command]
pub fn clear_claude_session_key() -> Result<(), String> {
    let mut config = load_config();
    config.session_key = None;
    config.org_id = None;
    save_config(&config)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::TempDir;
    use std::cell::RefCell;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::{Arc, Mutex};

    thread_local!(static DIR: RefCell<Option<PathBuf>> = const { RefCell::new(None) });

    pub(super) fn config_dir() -> Option<PathBuf> {
        DIR.with(|d| d.borrow().clone())
    }

    fn with_config_dir() -> TempDir {
        let dir = TempDir::new("usage");
        DIR.with(|d| *d.borrow_mut() = Some(dir.to_path_buf()));
        dir
    }

    /// A local API that gives one answer per request; returns its address and
    /// the requests it got.
    fn serve(answers: Vec<(u16, &'static str)>) -> (String, Arc<Mutex<Vec<String>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let api = format!("http://{}", listener.local_addr().unwrap());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let requests = seen.clone();
        std::thread::spawn(move || {
            for (status, body) in answers {
                let (mut stream, _) = listener.accept().unwrap();
                let mut request = Vec::new();
                let mut byte = [0u8; 1];
                while !request.ends_with(b"\r\n\r\n") && stream.read(&mut byte).unwrap() == 1 {
                    request.push(byte[0]);
                }
                requests.lock().unwrap().push(String::from_utf8_lossy(&request).to_lowercase());
                let head = format!("HTTP/1.1 {status} X\r\ncontent-length: {}\r\nconnection: close\r\n\r\n", body.len());
                stream.write_all((head + body).as_bytes()).unwrap();
            }
        });
        (api, seen)
    }

    fn usage(api: &str) -> Result<Option<ClaudeApiUsage>, String> {
        tauri::async_runtime::block_on(usage_from(api))
    }

    #[test]
    fn without_a_key_nothing_is_asked() {
        let _dir = with_config_dir();
        assert!(!has_claude_session_key());
        assert!(tauri::async_runtime::block_on(get_claude_usage()).unwrap().is_none());
    }

    #[test]
    fn usage_is_read_with_the_key_and_the_organization_is_remembered() {
        let _dir = with_config_dir();
        save_claude_session_key(" sk-1\n".into()).unwrap();
        assert!(has_claude_session_key());
        let limits = r#"{"five_hour":{"utilization":12.5,"resets_at":"soon"},"seven_day":{"utilization":3},"seven_day_opus":null}"#;
        let (api, seen) = serve(vec![(200, r#"[{"uuid":"org-9"}]"#), (200, limits), (200, limits)]);
        let first = usage(&api).unwrap().unwrap();
        let five = first.five_hour.unwrap();
        assert_eq!((five.utilization, five.resets_at.as_deref()), (12.5, Some("soon")));
        assert!(first.seven_day.unwrap().resets_at.is_none());
        assert!(first.seven_day_opus.is_none() && first.seven_day_sonnet.is_none());
        usage(&api).unwrap();
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 3, "the organization is asked for once");
        assert!(seen[0].starts_with("get /organizations http") && seen[0].contains("cookie: sessionkey=sk-1\r\n"));
        assert!(seen[2].starts_with("get /organizations/org-9/usage http"));
    }

    #[test]
    fn a_new_key_forgets_the_old_organization_and_clearing_removes_it() {
        let _dir = with_config_dir();
        save_config(&ApiConfig { session_key: Some("old".into()), org_id: Some("org".into()) }).unwrap();
        save_claude_session_key("new".into()).unwrap();
        assert_eq!(load_config().org_id, None);
        clear_claude_session_key().unwrap();
        assert!(!has_claude_session_key());
    }

    #[test]
    fn failures_are_explained() {
        let _dir = with_config_dir();
        save_claude_session_key("sk".into()).unwrap();
        let (api, _) = serve(vec![(403, ""), (200, "[]"), (200, "<html>"), (200, r#"[{"uuid":"o"}]"#), (500, "")]);
        assert!(usage(&api).unwrap_err().starts_with("Organizations API returned 403"));
        assert_eq!(usage(&api).unwrap_err(), "No organizations found");
        assert!(usage(&api).unwrap_err().starts_with("Unexpected answer"));
        assert!(usage(&api).unwrap_err().starts_with("Usage API returned 500"));
        assert!(usage("http://127.0.0.1:1").unwrap_err().starts_with("Request failed"));
    }

    #[test]
    fn a_key_with_a_line_break_inside_is_an_error_not_a_crash() {
        let _dir = with_config_dir();
        save_claude_session_key("sk\n1".into()).unwrap();
        assert!(usage("http://127.0.0.1:1").unwrap_err().contains("not allowed"));
    }

    #[test]
    fn without_a_config_folder_saving_fails() {
        DIR.with(|d| d.borrow_mut().take());
        assert_eq!(save_claude_session_key("sk".into()).unwrap_err(), "No config directory");
        assert!(!has_claude_session_key());
    }
}
