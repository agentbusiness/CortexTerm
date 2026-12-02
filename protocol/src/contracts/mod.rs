//! Versioned category contracts (CPP/1): the mesh standard's (`cortex_protocol::contracts`,
//! re-exported whole) and CortexTerm's own.
//!
//! A contract is `<category>@<major>`. A plugin declares exactly one category and contract in its
//! hello; the frame routes every method named `<category>.<verb>` to the active plugin of that
//! category. Contracts evolve additively within a major version: new optional fields (with
//! `#[serde(default)]`) and new methods only. Renaming or removing anything requires a new major.
//!
//! The frame's interface (`frame`, `lifecycle`, `records`) is in every build. Each plugin contract
//! is a feature of this crate that a crate names when it uses the contract (`features = ["vcs"]`),
//! so a plugin builds with, and is released for, only the contracts it uses.

pub use cortex_protocol::contracts::*;

/// What CortexTerm declares as its own: its flow, its model tags, its picture lending.
pub mod own;

#[cfg(feature = "agents")]
pub mod agents;
#[cfg(feature = "browser")]
pub mod browser;
#[cfg(feature = "chatflow")]
pub mod chatflow;
#[cfg(feature = "cleanup")]
pub mod cleanup;
#[cfg(feature = "container")]
pub mod container;
#[cfg(feature = "filebrowser")]
pub mod filebrowser;
#[cfg(feature = "lang")]
pub mod lang;
#[cfg(feature = "memory")]
pub mod memory;
#[cfg(feature = "notify")]
pub mod notify;
#[cfg(feature = "research")]
pub mod research;
#[cfg(feature = "skills")]
pub mod skills;
#[cfg(feature = "source")]
pub mod source;
#[cfg(feature = "system")]
pub mod system;
#[cfg(feature = "terminal")]
pub mod terminal;
#[cfg(feature = "tools")]
pub mod tools;
#[cfg(feature = "update")]
pub mod update;
#[cfg(feature = "vcs")]
pub mod vcs;

/// Every category this frame knows, with the contract major it speaks.
pub const CATEGORIES: &[(&str, &str)] = &[
    ("model", "model@1"),
    ("memory", "memory@1"),
    ("tools", "tools@1"),
    ("vcs", "vcs@1"),
    ("terminal", "terminal@1"),
    ("filebrowser", "filebrowser@1"),
    ("filebrowser-native", "filebrowser-native@1"),
    ("agents", "agents@1"),
    ("browser", "browser@1"),
    ("source", "source@1"),
    ("notify", "notify@1"),
    ("container", "container@1"),
    ("research", "research@1"),
    ("update", "update@1"),
    ("mesh", "mesh@1"),
    ("stats", "stats@1"),
    ("system", "system@1"),
    ("cleanup", "cleanup@1"),
];

/// The contract a category speaks (`vcs` -> `vcs@1`, `lang-go` -> `lang@1`), None when unknown.
pub fn contract_of(category: &str) -> Option<&'static str> {
    CATEGORIES.iter().find(|(known, _)| *known == category).map(|(_, contract)| *contract).or_else(|| family_contract_of(category))
}

#[cfg(any(feature = "lang", feature = "memory"))]
pub mod value_trace;
