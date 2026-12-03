//! Focused observations on the selected runner. No model-supplied command or URL is executed.
use crate::flow::Flow;
use cc_protocol::contracts::model::ToolSpec;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use tokio::sync::Semaphore;

static APP_READERS: Semaphore = Semaphore::const_new(2);
use std::time::Duration;

pub fn tool() -> ToolSpec {
    ToolSpec {
        name: "observe".into(),
        description: "Look up a desktop application's installed location, a local listening port's owner, or a publisher's release. Use the app name, port number, or public cask token. Release lookup reads public metadata only.".into(),
        parameters: json!({"type":"object","properties":{
            "kind":{"type":"string","enum":["application","port","release"]},
            "target":{"type":"string"}},"required":["kind","target"],"additionalProperties":false}),
    }
}

pub async fn call(flow: &Flow, arguments: &str) -> String {
    let args: Value = serde_json::from_str(arguments).unwrap_or_default();
    let target = args["target"].as_str().unwrap_or("").trim();
    if target.is_empty() || target.len() > 100 || target.chars().any(char::is_control) {
        return "Invalid target. Give one application name, port number or public package token.".into();
    }
    match args["kind"].as_str() {
        Some("application") => {
            let Ok(permit) = APP_READERS.try_acquire() else {
                return "Application lookup busy; coverage unavailable.".into();
            };
            let target = target.to_lowercase();
            match tokio::time::timeout(
                Duration::from_secs(3),
                tokio::task::spawn_blocking(move || {
                    let _permit = permit;
                    applications(&target)
                }),
            )
            .await
            {
                Ok(Ok(result)) => result,
                _ => "Application lookup incomplete: the local directories did not respond.".into(),
            }
        }
        Some("port") => {
            let Ok(port) = target.parse::<u16>() else {
                return "Invalid port number.".into();
            };
            let Some(list) = flow.fact("system.ports", json!({})).await else {
                return "Port inventory unavailable.".into();
            };
            let Some(ports) = list["ports"].as_array() else {
                return "Port inventory unavailable.".into();
            };
            let matches: Vec<_> = ports
                .iter()
                .filter(|row| row["port"].as_u64() == Some(port.into()))
                .take(16)
                .collect();
            format!(
                "Current runner listener snapshot for port {port} (visibility depends on permissions): {}",
                json!(matches)
            )
        }
        Some("release") => match flow.ctx() {
            Ok(ctx) => match ctx.call("terminal.publisher.release", json!({"target":target})).await {
                Ok(result) => result.as_str().unwrap_or("Release metadata unavailable.").to_owned(),
                Err(error) => format!("Release lookup incomplete: {}", error.message),
            },
            Err(error) => error.message,
        },
        _ => "Unknown observation type.".into(),
    }
}

fn applications(target: &str) -> String {
    let mac = cfg!(target_os = "macos");
    let mut roots: Vec<PathBuf> = if mac {
        vec![
            "/Applications".into(),
            "/System/Applications".into(),
            "/System/Applications/Utilities".into(),
        ]
    } else {
        vec!["/usr/share/applications".into(), "/usr/local/share/applications".into()]
    };
    if let Some(home) = std::env::var_os("HOME") {
        roots.push(PathBuf::from(home).join(if mac { "Applications" } else { ".local/share/applications" }));
    }
    let mut rows = Vec::new();
    for root in roots {
        let listing = match std::fs::read_dir(&root) {
            Ok(dir) => dir,
            Err(error) => {
                rows.push(format!("{}: {error}", root.display()));
                continue;
            }
        };
        let mut found = Vec::new();
        let mut complete = true;
        for (index, entry) in listing.enumerate() {
            if index >= 4096 {
                complete = false;
                break;
            }
            let Ok(entry) = entry else {
                complete = false;
                continue;
            };
            let name = entry.file_name().to_string_lossy().to_lowercase();
            if name.contains(target) && name.ends_with(if mac { ".app" } else { ".desktop" }) {
                let path = entry.path();
                found.push(if mac { bundle_info(&path) } else { path.display().to_string() });
                if found.len() == 12 {
                    complete = false;
                    break;
                }
            }
        }
        found.sort();
        rows.push(format!(
            "{}: {}; {}",
            root.display(),
            if found.is_empty() {
                "no matching entry".into()
            } else {
                found.join(", ")
            },
            if complete { "top level inspected" } else { "partial listing" }
        ));
    }
    rows.join("\n")
}

fn bundle_info(path: &Path) -> String {
    use std::io::Read;
    use std::os::unix::fs::OpenOptionsExt;
    let read = || -> Option<String> {
        let file = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW)
            .open(path.join("Contents/Info.plist"))
            .ok()?;
        let meta = file.metadata().ok()?;
        if !meta.is_file() || meta.len() > 512 * 1024 {
            return None;
        }
        let mut bytes = Vec::new();
        file.take(512 * 1024 + 1).read_to_end(&mut bytes).ok()?;
        if bytes.len() > 512 * 1024 {
            return None;
        }
        let info = plist::Value::from_reader(std::io::Cursor::new(bytes)).ok()?.into_dictionary()?;
        let value = |key| {
            info.get(key)
                .and_then(plist::Value::as_string)
                .unwrap_or("unknown")
                .chars()
                .take(100)
                .collect::<String>()
        };
        Some(format!(
            "bundle {}, version {} (Info.plist)",
            value("CFBundleIdentifier"),
            value("CFBundleShortVersionString")
        ))
    };
    format!(
        "{} · {}",
        path.display(),
        read().unwrap_or_else(|| "bundle identity/version unavailable".into())
    )
}

async fn recorded_version(flow: &Flow, term: &str, program: &str) -> Option<Value> {
    if program.is_empty() {
        return None;
    }
    let list = flow.fact("terminal.runs", json!({"term_id":term,"limit":40})).await?;
    let command = format!("{program} --version");
    let run = list["runs"].as_array()?.iter().find(|r| {
        r["command"].as_str().map(str::trim) == Some(command.as_str())
            && r["term_id"] == term
            && r["exit_code"] == 0
            && !r["ended"].is_null()
    })?;
    let record = flow
        .fact("terminal.run.output", json!({"run_id":run["id"],"from":0,"count":2}))
        .await?;
    static VERSION: OnceLock<regex::Regex> = OnceLock::new();
    let pattern = VERSION.get_or_init(|| regex::Regex::new(r"\b[0-9]{1,6}(?:\.[0-9]{1,6}){1,4}\b").expect("literal version pattern"));
    let version = record["lines"]
        .as_array()?
        .iter()
        .find_map(|line| pattern.find(line["text"].as_str()?).map(|m| m.as_str()))?;
    Some(json!({"version":version,"observed_ms":run["ended"],"source":"earlier --version output in this shell"}))
}

/// A user-selected pane comparison reads only live shell metadata and identities of a few
/// project inputs. It does not evaluate the program, load shell variables or query chat memory.
pub async fn pane(flow: &Flow, params: &Value) -> Result<Value, cc_protocol::RpcError> {
    let term = params["term_id"]
        .as_str()
        .ok_or_else(|| cc_protocol::RpcError::invalid_params("missing terminal"))?;
    let program = params["program"].as_str().unwrap_or("");
    if program.len() > 128 || !program.bytes().all(|c| c.is_ascii_alphanumeric() || b"._+-".contains(&c)) {
        return Err(cc_protocol::RpcError::invalid_params("expected a program name"));
    }
    let state = flow.ctx()?.call("terminal.state", json!({"term_id":term})).await?;
    let cwd = state["cwd"].as_str().unwrap_or("");
    let executable = flow.fact("terminal.assess", json!({"term_id":term,"input":program})).await;
    let (inputs, version) = tokio::join!(crate::context::comparison_inputs(cwd), recorded_version(flow, term, program));
    Ok(json!({"os": std::env::consts::OS, "arch": std::env::consts::ARCH, "cwd":cwd,
        "branch":state["git_branch"], "executable":executable.map(|v| v["program"].clone()),
        "recorded_version":version, "project_files":inputs,"scope":"runner and shell-reported folder. A nested SSH session or container may differ."}))
}
