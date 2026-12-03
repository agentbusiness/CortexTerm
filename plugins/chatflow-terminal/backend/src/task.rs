//! Request lineage lives in existing session entries. Selecting an older answer follows that
//! branch only, even after a restart or intervening conversation in the same terminal.
use crate::routing::bounded;
use cc_protocol::contracts::model::ToolSpec;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

pub struct Request {
    pub root: String,
    pub context: String,
    pub turns: HashSet<String>,
    pub offered: Vec<String>,
}

impl Request {
    pub fn from_journal(entries: &[Value], term: Option<&str>, parent: Option<&str>, current: &str) -> Option<Self> {
        let users: HashMap<_, _> = entries
            .iter()
            .filter(|e| e["kind"] == "user_message")
            .map(|e| &e["data"])
            .filter(|d| d["term_id"].as_str() == term)
            .filter_map(|d| Some((d["run_id"].as_str()?, d)))
            .collect();
        let mut path = Vec::new();
        let mut turns = HashSet::new();
        let mut next = parent;
        while let Some(id) = next {
            let d = users.get(id)?;
            if !turns.insert(id.to_owned()) {
                return None;
            }
            path.push(*d);
            next = d["reply_to"].as_str();
        }
        path.reverse();
        let root = path.first().and_then(|d| d["run_id"].as_str()).unwrap_or(current).to_owned();
        let mut lines = Vec::new();
        for d in &path {
            if d["continuing"] == true {
                continue;
            }
            if let Some(text) = d["text"].as_str() {
                lines.push(bounded(text, 800));
            }
        }
        let mut offered = Vec::new();
        for e in entries {
            let d = &e["data"];
            if !d["run_id"].as_str().is_some_and(|id| turns.contains(id)) {
                continue;
            }
            if e["kind"] == "command_proposal" {
                if let Some(cmd) = d["command"].as_str() {
                    offered.push(cmd.to_owned());
                }
            } else if d["purpose"] == super::learning::OUTCOME {
                lines.push(format!(
                    "Observed Run {}: {} (exit {}).",
                    d["command_id"], d["command"], d["exit_code"]
                ));
            }
        }
        Some(Self {
            root,
            context: bounded(&lines.join("\n"), 3000),
            turns,
            offered,
        })
    }
}

#[derive(Debug, Clone, Deserialize, serde::Serialize)]
pub struct Verification {
    pub kind: String,
    pub target: String,
}
impl Verification {
    fn valid(&self) -> bool {
        matches!(self.kind.as_str(), "application" | "port")
            && !self.target.trim().is_empty()
            && self.target.len() <= 100
            && !self.target.chars().any(char::is_control)
    }
}

pub fn tool() -> ToolSpec {
    ToolSpec { name:"respond".into(), description:"Finish this turn. Answer a question, ask for a decision, report a concrete blocker, or propose one user-run action with the observable success check. Use run or observe for diagnostics before proposing a change.".into(),
        parameters:json!({"type":"object","properties":{
            "kind":{"type":"string","enum":["answer","decision","blocked","propose"]},
            "text":{"type":"string","description":"The actual answer, explanation, or specific missing decision."},
            "command":{"type":"string","description":"Only for propose. Exact command for review."},
            "verify_with":{"type":"object","description":"After installation or port changes, inspect the target automatically.","properties":{"kind":{"type":"string","enum":["application","port"]},"target":{"type":"string"}},"required":["kind","target"]},
            "verify":{"type":"string","description":"Only for propose. Observable condition that proves the user's goal."}
        },"required":["kind","text"],"additionalProperties":false}) }
}

#[derive(Deserialize)]
pub struct Response {
    pub kind: String,
    pub text: String,
    #[serde(default)]
    pub command: String,
    #[serde(default)]
    pub verify: String,
    #[serde(default)]
    pub verify_with: Option<Verification>,
}

impl Response {
    pub fn parse(raw: &str) -> Option<Self> {
        let r: Self = serde_json::from_str(raw).ok()?;
        if r.text.trim().is_empty() || r.text.len() > 16000 {
            return None;
        }
        match r.kind.as_str() {
            "answer" | "decision" | "blocked" if r.command.is_empty() => Some(r),
            "propose"
                if !r.command.trim().is_empty()
                    && r.command.len() <= 32768
                    && !r.command.chars().any(|c| c.is_control() && c != '\n')
                    && r.verify_with.as_ref().is_none_or(Verification::valid)
                    && !r.verify.trim().is_empty()
                    && r.verify.len() <= 1000 =>
            {
                Some(r)
            }
            _ => None,
        }
    }
}
