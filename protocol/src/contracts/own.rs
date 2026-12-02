//! What CortexTerm declares as its own, beside the mesh standard: its chat flow, the model tags
//! it asks for and lends under, and the picture jobs a member may run here. The standard knows no
//! app's flow or tag: a record or a request that names none decodes to empty, and CortexTerm reads
//! an empty one as its declaration here.

/// CortexTerm's chat flow (`frame::flows`): shell commands and plain-language questions in one
/// input.
pub mod flows {
    /// CortexTerm's flow, served by `chatflow-terminal`.
    pub const TERMINAL: &str = "terminal";

    /// The flow of a project or session that names none.
    pub fn default_flow() -> String {
        TERMINAL.to_owned()
    }

    /// The flows of a project that names none.
    pub fn default_flows() -> Vec<String> {
        vec![default_flow()]
    }
}

/// The tags of the models CortexTerm asks for and lends (`model::ModelInfo::tags`). A computer
/// that does not know a tag never claims a model by it.
pub mod tags {
    /// Writing and changing code: the machine's shared coding model.
    pub const CODING: &str = "coding";
    /// Everyday machine and office work (CortexTerm's terminal flow): Gemma by default. CortexTerm
    /// also accepts a `coding` model, so one model per machine serves both.
    pub const OFFICE: &str = "office";
    /// The small office model (Gemma 4 E2B), kept apart from `office` so a call for `office` always
    /// gets the same E4B. CortexTerm claims it after `office`.
    pub const SMALL_OFFICE: &str = "smalloffice";
    /// The large office model (Gemma 4 26B-A4B): only a call that selected it claims it.
    pub const LARGE_OFFICE: &str = "largeoffice";
    /// Making and changing pictures (the `image` plugin): not a language model. A computer's card
    /// lists its picture model under this tag (family [`super::pictures::FAMILY`]).
    pub const IMAGE: &str = "image";

    /// What an empty tag on the wire means here (`cortex_mesh::Config::default_tag`).
    pub fn default_tag() -> String {
        CODING.to_owned()
    }
}

/// Lending the picture model: a computer whose image plugin can make pictures shows a model card
/// with the tag [`tags::IMAGE`] and the family [`FAMILY`]; a member lends it under the same switch
/// as its language model (`mesh.lend`). Only the job methods below cross computers; a job's input
/// files travel first (`mesh.file.send`), its pictures come back one by one (`image.read`).
pub mod pictures {
    /// The family of a picture model on a card: no language-model rule applies to it.
    pub const FAMILY: &str = "image";
    /// The card entry's `plugin`: the image plugin's category.
    pub const PLUGIN: &str = "image";
    /// The image methods a member may call here.
    pub const LENT: &[&str] = &[
        "image.generate.run",
        "image.edit.run",
        "image.cutout.run",
        "image.upscale.run",
        "image.vector.run",
        "image.job.get",
        "image.job.stop",
        "image.read",
        "image.machine.get",
    ];
    /// The params of a lent call that name a file on the lender (a string or a list of strings):
    /// each must be a picture key or a file a member sent (`mesh.file.send`).
    pub const FILE_PARAMS: &[&str] = &["path", "mask_path", "references"];

    /// Whether a file param's value is one of the image plugin's own picture keys (`pic-…`, or
    /// `picture:pic-…`), which the image plugin resolves, never a path.
    pub fn is_key(value: &str) -> bool {
        let value = value.trim();
        value.starts_with("pic-") || value.starts_with("picture:pic-")
    }
}
