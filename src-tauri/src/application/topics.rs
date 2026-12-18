use serde::Deserialize;
use sqlx::SqlitePool;
use uuid::Uuid;

use crate::app::CommandResult;
use crate::models::{ActiveTopic, ThreadTopicState};
use crate::topics::{load_active_topics, update_thread_topic_in_pool, UpdateThreadTopicPatch};

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LoadActiveTopicsRequest {
    #[serde(default)]
    pub(crate) channel_id: Option<Uuid>,
    #[serde(default)]
    pub(crate) include_archived: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateThreadTopicRequest {
    pub(crate) thread_root_id: Uuid,
    #[serde(default)]
    pub(crate) title: Option<String>,
    #[serde(default)]
    pub(crate) pinned: Option<bool>,
    #[serde(default)]
    pub(crate) archived: Option<bool>,
}

pub(crate) async fn load_topics(
    pool: &SqlitePool,
    request: LoadActiveTopicsRequest,
) -> CommandResult<Vec<ActiveTopic>> {
    load_active_topics(pool, request.channel_id, request.include_archived).await
}

pub(crate) async fn update_topic(
    pool: &SqlitePool,
    request: UpdateThreadTopicRequest,
) -> CommandResult<ThreadTopicState> {
    update_thread_topic_in_pool(
        pool,
        request.thread_root_id,
        UpdateThreadTopicPatch {
            title: request.title,
            pinned: request.pinned,
            archived: request.archived,
        },
    )
    .await
}
