//! Multiplex a small delivery API onto the native CLI's unchanged stdio session.
//! Desktop frames are forwarded byte-for-byte. Only bridge request IDs are
//! rewritten; tool calls, approvals and notifications always stay with Desktop.
use super::codex_relay::read_line;
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::os::unix::fs::{FileTypeExt, MetadataExt, PermissionsExt};
use std::path::Path;
use std::time::Duration;
use tokio::io::{AsyncBufRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::{protocol::WebSocketConfig, Message};

const CONTROL_LIMIT: usize = 2 * 1024 * 1024;
const RPC_TIMEOUT: Duration = Duration::from_secs(12);

pub(super) async fn listen(path: &Path) -> Result<UnixListener, String> {
    if let Ok(meta) = std::fs::symlink_metadata(path) {
        if !meta.file_type().is_socket() || meta.uid() != unsafe { libc::geteuid() } {
            return Err("Refusing to replace an unrelated Codex delivery endpoint".into());
        }
        if UnixStream::connect(path).await.is_ok() {
            return Err("Another Codex delivery endpoint is still running".into());
        }
        std::fs::remove_file(path).map_err(|e| e.to_string())?;
    }
    let listener = UnixListener::bind(path).map_err(|e| e.to_string())?;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
        .map_err(|e| e.to_string())?;
    Ok(listener)
}

struct Request {
    value: Value,
    reply: oneshot::Sender<Value>,
}
struct PendingReply {
    id: Value,
    reply: oneshot::Sender<Value>,
    expires: tokio::time::Instant,
}
#[derive(Deserialize)]
struct Header {
    id: Option<Value>,
    method: Option<String>,
}

fn error(id: Value, code: i32, message: &str) -> Value {
    json!({"id":id,"error":{"code":code,"message":message}})
}

fn allowed(request: &Value) -> bool {
    if request.as_object().is_none_or(|v| {
        v.keys()
            .any(|k| !["id", "method", "params"].contains(&k.as_str()))
    }) {
        return false;
    }
    let Some(params) = request["params"].as_object() else {
        return false;
    };
    if request["method"] == "initialize" {
        return request["params"]["clientInfo"]["name"] == "blackbox-direct-delivery";
    }
    if params
        .get("threadId")
        .and_then(Value::as_str)
        .is_none_or(|s| uuid::Uuid::parse_str(s).is_err())
    {
        return false;
    }
    let keys: &[&str] = match request["method"].as_str() {
        Some("thread/read") if params.get("includeTurns").is_none_or(|v| v == false) => {
            &["threadId", "includeTurns"]
        }
        Some("thread/turns/list") if params.get("itemsView").is_none_or(|v| v == "notLoaded") => {
            &["threadId", "limit", "cursor", "sortDirection", "itemsView"]
        }
        Some("thread/queue/delete") => &["threadId", "queuedSubmissionId"],
        Some("turn/steer") => &["threadId", "expectedTurnId", "input", "clientUserMessageId"],
        Some("turn/start") => &["threadId", "input", "clientUserMessageId"],
        // Used for native queue-to-steer migration, including isolated fixtures.
        Some("thread/queue/add") => &["threadId", "input", "clientUserMessageId"],
        _ => return false,
    };
    params.keys().all(|k| keys.contains(&k.as_str()))
}

async fn client(stream: UnixStream, tx: mpsc::Sender<Request>) {
    if !stream
        .peer_cred()
        .is_ok_and(|c| c.uid() == unsafe { libc::geteuid() })
    {
        return;
    }
    let config = WebSocketConfig::default()
        .max_message_size(Some(CONTROL_LIMIT))
        .max_frame_size(Some(CONTROL_LIMIT));
    let Ok(Ok(mut socket)) = tokio::time::timeout(
        Duration::from_secs(3),
        tokio_tungstenite::accept_async_with_config(stream, Some(config)),
    )
    .await
    else {
        return;
    };
    let mut initialized = false;
    while let Ok(Some(Ok(frame))) =
        tokio::time::timeout(Duration::from_secs(30), socket.next()).await
    {
        let text = match frame {
            Message::Text(text) => text,
            Message::Ping(bytes) => {
                if socket.send(Message::Pong(bytes)).await.is_err() {
                    break;
                }
                continue;
            }
            Message::Pong(_) => continue,
            _ => break,
        };
        let Ok(value) = serde_json::from_str::<Value>(&text) else {
            break;
        };
        if value["method"] == "initialized" && initialized && value.get("id").is_none() {
            continue;
        }
        let Some(id) = value
            .get("id")
            .filter(|id| id.is_string() || id.is_number())
            .cloned()
        else {
            break;
        };
        let response = if !allowed(&value) || (!initialized && value["method"] != "initialize") {
            error(
                id,
                -32601,
                "Method or parameters are outside the Black Box delivery interface",
            )
        } else {
            let is_hello = value["method"] == "initialize";
            let (reply, result) = oneshot::channel();
            if tx.send(Request { value, reply }).await.is_err() {
                break;
            }
            let Ok(Ok(response)) = tokio::time::timeout(RPC_TIMEOUT, result).await else {
                break;
            };
            if is_hello && response.get("result").is_some() {
                initialized = true;
            }
            response
        };
        if socket
            .send(Message::Text(response.to_string().into()))
            .await
            .is_err()
        {
            break;
        }
    }
}

pub(super) async fn forward<R: AsyncBufRead + Unpin, W: AsyncWrite + Unpin>(
    mut desktop_input: R,
    mut desktop_output: W,
    executor: UnixStream,
    listener: UnixListener,
) -> Result<(), String> {
    let (reader, mut writer) = executor.into_split();
    let mut reader = BufReader::new(reader);
    let mut desktop_line = Vec::new();
    let mut native_line = Vec::new();
    let (tx, mut rx) = mpsc::channel::<Request>(32);
    let mut clients = tokio::task::JoinSet::new();
    let mut init_id = None;
    let mut hello = None;
    let prefix = format!("blackbox-control-{}-", uuid::Uuid::new_v4());
    let mut sequence = 0u64;
    let mut pending = HashMap::<String, PendingReply>::new();
    let mut cleanup = tokio::time::interval(Duration::from_secs(1));
    loop {
        tokio::select! {
            read = read_line(&mut desktop_input, &mut desktop_line) => {
                if !read? { return Ok(()); }
                if let Ok(header) = serde_json::from_slice::<Header>(&desktop_line) {
                    if header.method.as_deref() == Some("initialize") { init_id = header.id; }
                }
                writer.write_all(&desktop_line).await.map_err(|e| e.to_string())?;
                writer.flush().await.map_err(|e| e.to_string())?;
                desktop_line.clear();
            }
            read = read_line(&mut reader, &mut native_line) => {
                if !read? { return Ok(()); }
                // Deserialize only the envelope of normal desktop traffic.
                // Reasoning/history/tool bodies are neither retained nor logged.
                let header = serde_json::from_slice::<Header>(&native_line).map_err(|_| "Invalid native Codex frame")?;
                let bridge_id = header.id.as_ref().and_then(Value::as_str)
                    .filter(|id| id.starts_with(&prefix) && header.method.is_none());
                if let Some(id) = bridge_id {
                    if let Some(waiting) = pending.remove(id) {
                        let response = if native_line.len() > CONTROL_LIMIT {
                            error(waiting.id, -32000, "Codex delivery reply exceeds limit")
                        } else {
                            let mut response: Value = serde_json::from_slice(&native_line).map_err(|e| e.to_string())?;
                            response["id"] = waiting.id;
                            response
                        };
                        let _ = waiting.reply.send(response);
                    }
                    // Late acknowledgements for disconnected clients stay out
                    // of the desktop stream; the delivery journal reconciles them.
                } else {
                    if header.method.is_none() && init_id.is_some() && header.id == init_id {
                        let value: Value = serde_json::from_slice(&native_line).map_err(|e| e.to_string())?;
                        hello = value.get("result").cloned();
                    }
                    desktop_output.write_all(&native_line).await.map_err(|e| e.to_string())?;
                    desktop_output.flush().await.map_err(|e| e.to_string())?;
                }
                native_line.clear();
            }
            Some(mut request) = rx.recv() => {
                let id = request.value["id"].clone();
                if request.value["method"] == "initialize" {
                    let response = match &hello {
                        Some(result) => json!({"id":id,"result":result}),
                        None => error(id, -32001, "The native Codex desktop is still initializing"),
                    };
                    let _ = request.reply.send(response);
                    continue;
                }
                if request.reply.is_closed() { continue; }
                sequence += 1;
                let wire_id = format!("{prefix}{sequence}");
                request.value["id"] = json!(wire_id);
                pending.insert(wire_id, PendingReply { id, reply:request.reply, expires:tokio::time::Instant::now()+RPC_TIMEOUT });
                let mut bytes = serde_json::to_vec(&request.value).map_err(|e| e.to_string())?;
                bytes.push(b'\n');
                writer.write_all(&bytes).await.map_err(|e| e.to_string())?;
                writer.flush().await.map_err(|e| e.to_string())?;
            }
            accept = listener.accept() => {
                let (stream, _) = accept.map_err(|e| e.to_string())?;
                if clients.len() < 16 { clients.spawn(client(stream, tx.clone())); }
            }
            _ = clients.join_next(), if !clients.is_empty() => {},
            _ = cleanup.tick() => {
                pending.retain(|_, p| !p.reply.is_closed() && p.expires > tokio::time::Instant::now());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncBufReadExt;

    #[test]
    fn delivery_endpoint_cannot_change_settings_or_answer_approvals() {
        let thread = uuid::Uuid::new_v4().to_string();
        for (method, params) in [
            ("config/value/write", json!({"threadId":thread})),
            ("thread/resume", json!({"threadId":thread})),
            ("turn/interrupt", json!({"threadId":thread})),
            ("command/exec", json!({"threadId":thread})),
            (
                "turn/start",
                json!({"threadId":thread,"input":[],"model":"other"}),
            ),
            (
                "thread/read",
                json!({"threadId":thread,"includeTurns":true}),
            ),
        ] {
            assert!(!allowed(&json!({"id":1,"method":method,"params":params})));
        }
        assert!(!allowed(&json!({"id":1,"result":{"decision":"accept"}})));
        assert!(allowed(&json!({"id":1,"method":"turn/steer","params":{
            "threadId":thread,"expectedTurnId":"turn","input":[],"clientUserMessageId":"receipt"
        }})));
    }

    async fn receive<R: AsyncBufRead + Unpin>(reader: &mut R) -> Value {
        let mut line = String::new();
        tokio::time::timeout(Duration::from_secs(2), reader.read_line(&mut line))
            .await
            .unwrap()
            .unwrap();
        serde_json::from_str(&line).unwrap()
    }

    #[tokio::test]
    async fn colliding_client_ids_and_native_approvals_keep_their_owners() {
        let dir = tempfile::tempdir().unwrap();
        let socket_path = dir.path().join("rpc.sock");
        let listener = listen(&socket_path).await.unwrap();
        let (executor, native) = UnixStream::pair().unwrap();
        let (native_reader, mut native_writer) = native.into_split();
        let mut native_reader = BufReader::new(native_reader);
        let (mut ui_input, desktop_input) = tokio::io::duplex(8192);
        let (desktop_output, ui_output) = tokio::io::duplex(8192);
        let mut ui_output = BufReader::new(ui_output);
        let task = tokio::spawn(forward(
            BufReader::new(desktop_input),
            desktop_output,
            executor,
            listener,
        ));
        let init = b"{\"id\":1,\"method\":\"initialize\",\"params\":{\"clientInfo\":{\"name\":\"Codex Desktop\"}}}\n";
        ui_input.write_all(init).await.unwrap();
        assert_eq!(
            receive(&mut native_reader).await,
            serde_json::from_slice::<Value>(init).unwrap()
        );
        native_writer
            .write_all(b"{\"id\":1,\"result\":{\"codexHome\":\"/fixture\"}}\n")
            .await
            .unwrap();
        assert_eq!(
            receive(&mut ui_output).await["result"]["codexHome"],
            "/fixture"
        );
        let mut clients = Vec::new();
        for _ in 0..2 {
            let stream = UnixStream::connect(&socket_path).await.unwrap();
            let (mut client, _) = tokio_tungstenite::client_async("ws://localhost/rpc", stream)
                .await
                .unwrap();
            client
                .send(Message::Text(
                    json!({"id":1,"method":"initialize","params":{
                        "clientInfo":{"name":"blackbox-direct-delivery"}
                    }})
                    .to_string()
                    .into(),
                ))
                .await
                .unwrap();
            let response = client.next().await.unwrap().unwrap().into_text().unwrap();
            assert_eq!(
                serde_json::from_str::<Value>(&response).unwrap()["result"]["codexHome"],
                "/fixture"
            );
            clients.push(client);
        }
        let mut wire_ids = Vec::new();
        for client in &mut clients {
            client
                .send(Message::Text(
                    json!({"id":1,"method":"thread/read","params":{
                        "threadId":uuid::Uuid::new_v4().to_string(),"includeTurns":false
                    }})
                    .to_string()
                    .into(),
                ))
                .await
                .unwrap();
            wire_ids.push(receive(&mut native_reader).await["id"].clone());
        }
        assert_ne!(wire_ids[0], wire_ids[1]);
        // Native server requests (including approvals) go only to Desktop.
        native_writer
            .write_all(
                b"{\"id\":1,\"method\":\"item/commandExecution/requestApproval\",\"params\":{}}\n",
            )
            .await
            .unwrap();
        assert_eq!(
            receive(&mut ui_output).await["method"],
            "item/commandExecution/requestApproval"
        );
        // An incomplete desktop frame survives interleaved control responses.
        ui_input.write_all(b"{\"id\":1,\"result\":").await.unwrap();
        for i in (0..2).rev() {
            let reply = json!({"id":wire_ids[i],"result":{"index":i}}).to_string() + "\n";
            native_writer.write_all(reply.as_bytes()).await.unwrap();
            let text = clients[i]
                .next()
                .await
                .unwrap()
                .unwrap()
                .into_text()
                .unwrap();
            assert_eq!(
                serde_json::from_str::<Value>(&text).unwrap(),
                json!({"id":1,"result":{"index":i}})
            );
        }
        ui_input
            .write_all(b"{\"decision\":\"decline\"}}\n")
            .await
            .unwrap();
        assert_eq!(
            receive(&mut native_reader).await,
            json!({"id":1,"result":{"decision":"decline"}})
        );
        // A prohibited request is rejected locally and never reaches the CLI.
        clients[0]
            .send(Message::Text(
                json!({"id":2,"method":"turn/interrupt","params":{
                    "threadId":uuid::Uuid::new_v4().to_string()
                }})
                .to_string()
                .into(),
            ))
            .await
            .unwrap();
        let text = clients[0]
            .next()
            .await
            .unwrap()
            .unwrap()
            .into_text()
            .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&text).unwrap()["error"]["code"],
            -32601
        );
        // An oversized control reply fails only that RPC. It cannot terminate
        // a running desktop turn or leak the reply into the desktop's stream.
        clients[0]
            .send(Message::Text(
                json!({"id":3,"method":"thread/read","params":{
                    "threadId":uuid::Uuid::new_v4().to_string(),"includeTurns":false
                }})
                .to_string()
                .into(),
            ))
            .await
            .unwrap();
        let wire_id = receive(&mut native_reader).await["id"].clone();
        let oversized =
            json!({"id":wire_id,"result":{"padding":"x".repeat(CONTROL_LIMIT)}}).to_string() + "\n";
        native_writer.write_all(oversized.as_bytes()).await.unwrap();
        let text = clients[0]
            .next()
            .await
            .unwrap()
            .unwrap()
            .into_text()
            .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&text).unwrap()["error"]["code"],
            -32000
        );
        native_writer
            .write_all(b"{\"method\":\"turn/completed\",\"params\":{}}\n")
            .await
            .unwrap();
        assert_eq!(receive(&mut ui_output).await["method"], "turn/completed");
        let mut unexpected = String::new();
        assert!(tokio::time::timeout(
            Duration::from_millis(30),
            native_reader.read_line(&mut unexpected)
        )
        .await
        .is_err());
        drop(ui_input);
        task.await.unwrap().unwrap();
    }
}
