//! CortexTerm's protocol crate: the mesh standard's (`cortex_protocol`, re-exported whole: the
//! CPP/1 wire, the plugin runtime and the shared contracts) and this app's own contracts and
//! helpers beside it. A local item shadows the standard's of the same name.

pub use cortex_protocol::*;

pub mod contracts;

// Shared helpers, features like the plugin contracts (see `contracts`).
#[cfg(feature = "checks")]
pub mod checks;
#[cfg(feature = "hashline")]
pub mod hashline;
#[cfg(feature = "release")]
pub mod release;
#[cfg(feature = "stored")]
pub mod stored;
