use serde::Deserialize;
use uuid::Uuid;

pub(crate) mod agent_tools;
pub(crate) mod agents;
pub(crate) mod antigravity;
pub(crate) mod artifacts;
pub(crate) mod bootstrap;
pub(crate) mod channels;
pub(crate) mod cli_updates;
pub(crate) mod decisions;
pub(crate) mod github;
pub(crate) mod inbox;
pub(crate) mod messages;
pub(crate) mod spend;
pub(crate) mod tasks;
pub(crate) mod topics;
pub(crate) mod voice_input;
pub(crate) mod wiki;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AgentIdRequest {
    pub(crate) agent_id: Uuid,
}
