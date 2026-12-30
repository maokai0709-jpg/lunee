//! A client for the Lunee already running on this machine, used by the `lunee` command. The data
//! folder has one owner, so a second process works through that owner instead of opening it.

use futures_util::StreamExt;
use lunee_agent_api::{AgentError, Result};
use lunee_proto::{
    rpc::{AppInfo, ServerEvent},
    PROTOCOL_VERSION,
};
use serde::{de::DeserializeOwned, Serialize};
use serde_json::{json, Value};
use tokio_tungstenite::tungstenite::Message;

use super::hosts::{open_socket, request, HostSocket, CONNECT_TIMEOUT};
use crate::{home, internal};

pub struct LocalClient {
    socket: HostSocket,
    last_id: u64,
}

impl LocalClient {
    pub async fn connect() -> Result<Self> {
        let endpoint = home::command_endpoint()?.ok_or_else(|| {
            internal("Lunee is not running. Open the app or run `lunee serve` first.")
        })?;
        let http = reqwest::Client::builder()
            .connect_timeout(CONNECT_TIMEOUT)
            .http1_only()
            .no_proxy()
            .build()
            .map_err(internal)?;
        let socket = open_socket(&http, &format!("http://127.0.0.1:{}", endpoint.port))
            .await
            .map_err(|error| {
                AgentError::new(
                    error.code,
                    format!(
                        "Could not reach Lunee ({}). Open the app or run `lunee serve` first.",
                        error.message
                    ),
                )
            })?;
        let mut client = Self { socket, last_id: 0 };
        let _: AppInfo = client
            .call(
                "app.hello",
                json!({
                    "clientName": "lunee-cli",
                    "protocolVersion": PROTOCOL_VERSION,
                    "session": endpoint.session,
                }),
            )
            .await?;
        let _: Value = client
            .call("app.presence", json!({"visible": false}))
            .await?;
        Ok(client)
    }

    /// Events that arrive before the answer are dropped, so open a thread after changing it.
    pub async fn call<T: DeserializeOwned>(
        &mut self,
        method: &str,
        params: impl Serialize,
    ) -> Result<T> {
        self.last_id += 1;
        let params = serde_json::to_value(params).map_err(internal)?;
        let result = request(&mut self.socket, self.last_id, method, params).await?;
        serde_json::from_value(result).map_err(internal)
    }

    pub async fn event(&mut self) -> Result<ServerEvent> {
        while let Some(message) = self.socket.next().await {
            match message.map_err(internal)? {
                Message::Text(text) => {
                    let value: Value = serde_json::from_str(&text).map_err(internal)?;
                    if value.get("event").is_some() {
                        return serde_json::from_value(value).map_err(internal);
                    }
                }
                Message::Close(_) => break,
                _ => {}
            }
        }
        Err(internal("Lunee closed the connection"))
    }

    pub async fn close(mut self) {
        let _ = self.socket.close(None).await;
    }
}
