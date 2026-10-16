//! On-demand MCP adapters. The caller's Claude session remains the only agent;
//! these processes execute browser/desktop tools and never run a second LLM.
use serde::Serialize;
use serde_json::{json, Value};
use std::{collections::HashMap, process::Stdio, sync::Arc, time::Duration};
use tauri::State;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, ChildStdout, Command},
    sync::{mpsc, oneshot, Mutex},
    task::JoinHandle,
};

pub(crate) const PLAYWRIGHT_PACKAGE: &str = "@playwright/mcp@0.0.83";
pub(crate) const PEEKABOO_PACKAGE: &str = "@steipete/peekaboo@4.9.4";

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ComputerAccess {
    pub browser: bool,
    pub desktop: bool,
}

type Reply = oneshot::Sender<Result<Value, String>>;
struct Request {
    tool: Option<String>,
    arguments: Value,
    reply: Reply,
}
struct Worker {
    tx: mpsc::Sender<Request>,
    task: JoinHandle<()>,
}
impl Drop for Worker {
    fn drop(&mut self) {
        self.task.abort();
    }
}

#[derive(Default)]
struct Inner {
    access: HashMap<String, ComputerAccess>,
    workers: HashMap<(String, String), Worker>,
}

#[derive(Clone, Default)]
pub(crate) struct ComputerManager(Arc<Mutex<Inner>>);

fn provider_allowed(access: &ComputerAccess, provider: &str) -> bool {
    match provider {
        "browser" => access.browser,
        "desktop" => access.desktop,
        _ => false,
    }
}

#[tauri::command]
pub(crate) async fn get_computer_access(
    state: State<'_, ComputerManager>,
    session_id: String,
) -> Result<ComputerAccess, String> {
    Ok(state
        .0
        .lock()
        .await
        .access
        .get(&session_id)
        .cloned()
        .unwrap_or_default())
}

#[tauri::command]
pub(crate) async fn check_computer_connection(
    state: State<'_, ComputerManager>,
    session_id: String,
    provider: String,
) -> Result<usize, String> {
    let response = state
        .request(&session_id, &provider, None, json!({}))
        .await?;
    Ok(response["tools"].as_array().map_or(0, Vec::len))
}

#[tauri::command]
pub(crate) async fn set_computer_access(
    state: State<'_, ComputerManager>,
    session_id: String,
    browser: bool,
    desktop: bool,
) -> Result<ComputerAccess, String> {
    uuid::Uuid::parse_str(&session_id)
        .map_err(|_| "Start this conversation before enabling computer use")?;
    if desktop && !cfg!(target_os = "macos") {
        return Err("The desktop adapter currently requires macOS 15 or later".into());
    }
    let mut inner = state.0.lock().await;
    if desktop
        && inner
            .access
            .iter()
            .any(|(id, a)| id != &session_id && a.desktop)
    {
        return Err("Another conversation owns desktop control. Stop it there first.".into());
    }
    let access = ComputerAccess { browser, desktop };
    inner.workers.retain(|(id, provider), worker| {
        id != &session_id || (provider_allowed(&access, provider) && !worker.tx.is_closed())
    });
    inner.access.insert(session_id, access.clone());
    Ok(access)
}

impl ComputerManager {
    pub(crate) async fn stop_session(&self, session: &str) {
        let mut inner = self.0.lock().await;
        inner.access.remove(session);
        inner.workers.retain(|(id, _), _| id != session);
    }
    pub(crate) async fn stop_all(&self) {
        let mut inner = self.0.lock().await;
        inner.access.clear();
        inner.workers.clear();
    }

    pub(crate) async fn request(
        &self,
        session: &str,
        provider: &str,
        tool: Option<String>,
        arguments: Value,
    ) -> Result<Value, String> {
        let rx = {
            let mut inner = self.0.lock().await;
            let access = inner.access.get(session).cloned().unwrap_or_default();
            if !provider_allowed(&access, provider) {
                return Err("Computer access is off. Ask the user to enable this provider in the conversation's Computer panel.".into());
            }
            let key = (session.to_owned(), provider.to_owned());
            if !inner.workers.contains_key(&key) {
                let (tx, receiver) = mpsc::channel(8);
                let provider = provider.to_owned();
                let session = session.to_owned();
                let task = tokio::spawn(async move {
                    run_worker(&session, &provider, receiver).await;
                });
                inner.workers.insert(key.clone(), Worker { tx, task });
            }
            let (reply, rx) = oneshot::channel();
            inner.workers[&key]
                .tx
                .try_send(Request {
                    tool,
                    arguments,
                    reply,
                })
                .map_err(|_| {
                    "Computer adapter unavailable or busy; stop and re-enable it to reconnect"
                })?;
            rx
        };
        rx.await.map_err(|_| "Computer control was stopped; the last action may have been applied. Observe before retrying.".to_string())?
    }
}

#[tauri::command]
pub(crate) async fn stop_computer_use(state: State<'_, ComputerManager>) -> Result<(), String> {
    state.stop_all().await;
    Ok(())
}

async fn run_worker(session: &str, provider: &str, mut requests: mpsc::Receiver<Request>) {
    let mut process: Option<McpProcess> = None;
    let mut available = Vec::<Value>::new();
    while let Some(request) = requests.recv().await {
        let starting = process.is_none();
        // The first invocation can download the pinned npm package. Allow that
        // bootstrap to finish without extending subsequent UI-action deadlines.
        let deadline = if starting { 300 } else { 120 };
        let result = tokio::time::timeout(Duration::from_secs(deadline), async {
            if process.is_none() {
                let mut started = McpProcess::start(session, provider).await?;
                let listing = started.rpc("tools/list", json!({})).await?;
                available = listing["tools"]
                    .as_array()
                    .cloned()
                    .ok_or("Adapter did not return its tools")?;
                // Peekaboo's model-powered agent/analyze and arbitrary shell escape
                // surfaces are deliberately outside this deterministic adapter.
                available
                    .retain(|tool| allowed_tool(provider, tool["name"].as_str().unwrap_or("")));
                process = Some(started);
            }
            match request.tool.as_deref() {
                None => Ok(json!({"tools":available,"provider":provider})),
                Some(name) => {
                    if !available.iter().any(|tool| tool["name"] == name) {
                        return Ok(json!({"isError":true,"content":[{"type":"text",
                            "text":"Unknown or unavailable computer tool; call computer_tools to get the current schema."}]}));
                    }
                    process
                        .as_mut()
                        .unwrap()
                        .rpc(
                            "tools/call",
                            json!({"name":name,"arguments":request.arguments}),
                        )
                        .await
                }
            }
        })
        .await;
        match result {
            Ok(Ok(value)) => {
                let _ = request.reply.send(Ok(value));
            }
            Ok(Err(error)) => {
                let _ = request.reply.send(Err(error));
                break;
            }
            Err(_) => {
                let error = if starting && request.tool.is_none() {
                    "Computer adapter startup timed out. Check npm connectivity, then stop and re-enable the adapter. No computer action was requested."
                } else {
                    "Computer operation timed out. Its outcome is unknown; observe before retrying."
                };
                let _ = request.reply.send(Err(error.into()));
                break;
            }
        }
    }
}

fn allowed_tool(provider: &str, name: &str) -> bool {
    match provider {
        "browser" => {
            name.starts_with("browser_")
                && !["browser_run_code", "browser_evaluate", "browser_install"].contains(&name)
        }
        "desktop" => [
            "image",
            "see",
            "inspect_ui",
            "click",
            "type",
            "press",
            "scroll",
            "drag",
            "set_value",
            "select_text",
            "action",
            "app",
            "window",
            "menu",
            "menubar",
            "dock",
            "dialog",
            "space",
            "sleep",
        ]
        .contains(&name),
        _ => false,
    }
}

struct McpProcess {
    child: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
    next_id: u64,
}

impl Drop for McpProcess {
    fn drop(&mut self) {
        // npx can have a native MCP child. Terminate the isolated process group
        // so Stop does not leave that child controlling the desktop.
        #[cfg(unix)]
        if let Some(pid) = self.child.id() {
            unsafe {
                libc::kill(-(pid as i32), libc::SIGTERM);
            }
        }
        let _ = self.child.start_kill();
    }
}

impl McpProcess {
    async fn start(session: &str, provider: &str) -> Result<Self, String> {
        let profile = crate::client_runtime::blackbox_dir()?
            .join("computer")
            .join(session);
        std::fs::create_dir_all(&profile).map_err(|e| e.to_string())?;
        #[cfg(windows)]
        let mut command = Command::new("npx.cmd");
        #[cfg(not(windows))]
        let mut command = Command::new("npx");
        #[cfg(unix)]
        {
            command.process_group(0);
            let extra = crate::login_shell_extra_path();
            let inherited = std::env::var("PATH").unwrap_or_default();
            command.env("PATH", format!("{extra}:{inherited}"));
        }
        // GUI-launched npm does not discover macOS system proxy settings.
        // Reuse Black Box's resolver; npm's own explicit proxy config still
        // takes precedence over these conventional fallback environment vars.
        if let Some(proxy) = crate::resolve_proxy_url() {
            for key in ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"] {
                if std::env::var_os(key).is_none() {
                    command.env(key, &proxy);
                }
            }
        }
        command.arg("-y");
        if provider == "browser" {
            command
                .args([PLAYWRIGHT_PACKAGE, "--browser", "chrome", "--user-data-dir"])
                .arg(profile.join("browser"))
                .arg("--output-dir")
                .arg(profile.join("artifacts"));
        } else {
            command.args([PEEKABOO_PACKAGE, "mcp"]);
        }
        // No API credentials are needed by either deterministic tool provider.
        for key in [
            "OPENAI_API_KEY",
            "ANTHROPIC_API_KEY",
            "ANTHROPIC_AUTH_TOKEN",
            "XAI_API_KEY",
            "X_AI_API_KEY",
        ] {
            command.env_remove(key);
        }
        command
            .current_dir(&profile)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        let mut child = command.spawn().map_err(|e|
            format!("Cannot start computer adapter: {e}. Install Node.js 22+; the browser adapter also needs Chrome."))?;
        let input = child.stdin.take().ok_or("Adapter stdin unavailable")?;
        let output = BufReader::new(child.stdout.take().ok_or("Adapter stdout unavailable")?);
        let mut process = Self {
            child,
            input,
            output,
            next_id: 0,
        };
        process
            .rpc(
                "initialize",
                json!({
                    "protocolVersion":"2024-11-05","capabilities":{},
                    "clientInfo":{"name":"blackbox-computer","version":env!("CARGO_PKG_VERSION")}
                }),
            )
            .await?;
        process
            .write(json!({"jsonrpc":"2.0","method":"notifications/initialized"}))
            .await?;
        Ok(process)
    }

    async fn write(&mut self, value: Value) -> Result<(), String> {
        let mut bytes = serde_json::to_vec(&value).map_err(|e| e.to_string())?;
        bytes.push(b'\n');
        self.input
            .write_all(&bytes)
            .await
            .map_err(|e| e.to_string())?;
        self.input.flush().await.map_err(|e| e.to_string())
    }

    async fn rpc(&mut self, method: &str, params: Value) -> Result<Value, String> {
        self.next_id += 1;
        let id = self.next_id;
        self.write(json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}))
            .await?;
        loop {
            let mut line = String::new();
            if (&mut self.output)
                .take(24 * 1024 * 1024 + 1)
                .read_line(&mut line)
                .await
                .map_err(|e| e.to_string())?
                == 0
            {
                return Err("Computer adapter exited. Check Node/Chrome installation and macOS Screen Recording/Accessibility permissions.".into());
            }
            if line.len() > 24 * 1024 * 1024 {
                return Err("Computer adapter response exceeded 24 MiB".into());
            }
            let message: Value = serde_json::from_str(&line)
                .map_err(|e| format!("Invalid adapter response: {e}"))?;
            if message["id"] == id && message.get("method").is_none() {
                if let Some(error) = message.get("error") {
                    // A complete JSON-RPC tool error (e.g. invalid arguments)
                    // leaves the stream synchronized and can be corrected by
                    // the agent without asking the user to reconnect.
                    if method == "tools/call" {
                        return Ok(
                            json!({"isError":true,"content":[{"type":"text","text":error.to_string()}]}),
                        );
                    }
                    return Err(error.to_string());
                }
                return message
                    .get("result")
                    .cloned()
                    .ok_or("Adapter response has no result".into());
            }
            if message.get("method").is_some() && message.get("id").is_some() {
                // In particular, never satisfy sampling/elicitation implicitly.
                self.write(json!({"jsonrpc":"2.0","id":message["id"],
                    "error":{"code":-32601,"message":"Interactive server requests are not supported"}})).await?;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn provider_boundaries_exclude_nested_agents_and_code_execution() {
        assert!(allowed_tool("browser", "browser_click"));
        assert!(!allowed_tool("browser", "browser_run_code"));
        assert!(!allowed_tool("browser", "browser_evaluate"));
        assert!(allowed_tool("desktop", "see"));
        assert!(allowed_tool("desktop", "set_value"));
        assert!(!allowed_tool("desktop", "agent"));
        assert!(!allowed_tool("desktop", "analyze"));
    }
    #[tokio::test]
    async fn disabled_access_never_starts_an_adapter() {
        let manager = ComputerManager::default();
        assert!(manager
            .request("a", "browser", None, json!({}))
            .await
            .is_err());
        assert!(manager.0.lock().await.workers.is_empty());
        manager.stop_all().await;
    }
}
