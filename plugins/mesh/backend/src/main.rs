//! `cc-mesh` executable: CortexTerm's mesh@1 plugin. The mesh is the standard's (`cortex_mesh`);
//! this file declares CortexTerm to it and adds what only CortexTerm puts on its card.

use cc_protocol::contracts::frame::{PluginInfo, STATE_ACTIVE};
use cc_protocol::contracts::frontier;
use cc_protocol::contracts::mesh::{Card, ModelCard};
use cc_protocol::contracts::own::{pictures, tags};
use cc_protocol::{BoxFuture, Ctx};
use cortex_mesh::{Config, Lent};
use serde_json::{Value, json};

/// CortexTerm as the mesh shows and treats it.
fn config() -> Config {
    Config {
        software: "cortexterm".to_owned(),
        app: "CortexTerm".to_owned(),
        version: env!("CARGO_PKG_VERSION").to_owned(),
        sharing_priority: 10,
        hands_over: true,
        default_tag: tags::default_tag(),
        relays: vec!["https://relay.athlera.ai".to_owned()],
        lends: vec![
            // Claude Code or Codex signed in here think for a member (`agents.frontier.*`).
            Lent { methods: frontier::LENT.iter().map(|method| (*method).to_owned()).collect(), file_params: Vec::new(), is_key: None },
            // Picture jobs: their files are picture keys or files a member sent.
            Lent {
                methods: pictures::LENT.iter().map(|method| (*method).to_owned()).collect(),
                file_params: pictures::FILE_PARAMS.iter().map(|param| (*param).to_owned()).collect(),
                is_key: Some(pictures::is_key),
            },
        ],
    }
}

/// A frame call's answer, None when it fails or does not parse.
async fn get<T: serde::de::DeserializeOwned>(ctx: &Ctx, method: &str, params: Value) -> Option<T> {
    ctx.call(method, params).await.ok().and_then(|value| serde_json::from_value(value).ok())
}

/// What only CortexTerm adds to this computer's card: its picture model, its agents' limit and
/// whether it runs containers.
fn amend<'a>(ctx: &'a Ctx, card: &'a mut Card) -> BoxFuture<'a, ()> {
    Box::pin(async move {
        if let Some(model) = picture_card(ctx).await {
            card.models.push(model);
        }
        card.agent_limit = get::<Value>(ctx, "agents.scheduler", json!({})).await.and_then(|v| v.get("max_parallel").and_then(Value::as_u64)).unwrap_or(0) as u32;
        card.docker = get::<Value>(ctx, "container.list", json!({})).await.is_some();
    })
}

/// The picture model as a card entry: present when an image plugin is active and says this
/// computer makes pictures. Lent like a language model, under the tag `image`.
async fn picture_card(ctx: &Ctx) -> Option<ModelCard> {
    let plugins: Vec<PluginInfo> = get::<Value>(ctx, "frame.plugins.list", json!({})).await.and_then(|v| serde_json::from_value(v.get("plugins").cloned().unwrap_or(Value::Null)).ok()).unwrap_or_default();
    plugins.iter().find(|plugin| plugin.category == pictures::PLUGIN && plugin.state == STATE_ACTIVE)?;
    let machine = get::<Value>(ctx, "image.machine.get", json!({})).await?;
    if machine.get("can_make").and_then(Value::as_bool) != Some(true) {
        return None;
    }
    Some(ModelCard {
        plugin: pictures::PLUGIN.to_owned(),
        model_id: machine.get("model").and_then(Value::as_str).unwrap_or_default().to_owned(),
        variant: if machine.get("can_edit").and_then(Value::as_bool) == Some(true) { "edit".to_owned() } else { String::new() },
        family: pictures::FAMILY.to_owned(),
        tags: vec![tags::IMAGE.to_owned()],
        slots: 1,
        loaded: machine.get("loaded").and_then(Value::as_bool) == Some(true),
        ..ModelCard::default()
    })
}

fn main() {
    cortex_mesh::frame::main(config(), env!("CARGO_PKG_NAME"), Some(amend));
}
