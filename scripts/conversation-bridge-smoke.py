#!/usr/bin/env python3
"""Native WebView + stdio MCP + HTTP + desktop IPC fixture, with zero model calls.

Run through run-isolated.sh. Only the two model transports are replaced: Codex
IPC uses a local fixture owner, and Black Box stdin is captured in its WebView.
The real catalog, group authority, receipt ledger and dispatchers are exercised.
"""
import hashlib
import json
import os
from pathlib import Path
import socket
import sqlite3
import struct
import subprocess
import threading
import time
import uuid

ROOT = Path(__file__).resolve().parent.parent
HOME_DIR = Path(os.environ["HOME"])
assert os.environ.get("BLACKBOX_DEV_PROFILE_ROOT") == str(HOME_DIR), "Use run-isolated.sh"
assert not os.environ.get("CODEX_HOME"), "Fixture requires the isolated default Codex home"
OUT = Path(os.environ["BLACKBOX_BRIDGE_REPORT_DIR"])
OUT.mkdir(parents=True, exist_ok=True)
WORK = Path(os.environ["BLACKBOX_DEV_ISOLATION_ROOT"]) / ("duplex-" + uuid.uuid4().hex)
WORK.mkdir(parents=True)
C = str(uuid.uuid4())
B = str(uuid.uuid4())
CODEX_DIR = HOME_DIR / ".codex"
CODEX_DIR.mkdir(exist_ok=True)
DB = CODEX_DIR / "state_5.sqlite"
assert not DB.exists(), "Do not replace a pre-existing fixture catalog"
rollout = CODEX_DIR / "sessions" / (C + ".jsonl")
rollout.parent.mkdir(exist_ok=True)
rollout.write_text(json.dumps({"type": "response_item", "payload": {"type": "message", "role": "assistant", "phase": "final_answer", "content": [{"type": "output_text", "text": "Codex fixture result"}]}}) + "\n")
with sqlite3.connect(DB) as db:
    db.execute("CREATE TABLE threads (id TEXT, name TEXT, title TEXT, cwd TEXT, updated_at INTEGER, archived INTEGER, agent_path TEXT, source TEXT, rollout_path TEXT)")
    db.execute("INSERT INTO threads VALUES (?,NULL,?,?,?,0,NULL,'cli',?)", (C, "Codex duplex fixture", str(WORK), int(time.time()), str(rollout)))
original_db_hash = hashlib.sha256(DB.read_bytes()).hexdigest()
project = HOME_DIR / ".claude" / "projects" / str(WORK).replace("/", "-")
project.mkdir(parents=True, exist_ok=True)
(project / (B + ".jsonl")).write_text(json.dumps({"type": "user", "sessionId": B, "uuid": str(uuid.uuid4()), "cwd": str(WORK), "timestamp": "2026-10-23T00:00:00Z", "message": {"role": "user", "content": "Black Box duplex fixture"}}) + "\n")
(HOME_DIR / ".blackbox" / "tracked_sessions.txt").write_text(B + "\n")
bridge_dir = HOME_DIR / ".blackbox" / "desktop-bridge"
bridge_dir.mkdir(parents=True, exist_ok=True)
bridge_dir.chmod(0o700)
(bridge_dir / "settings.json").write_text('{"enabled":true}')
(bridge_dir / "settings.json").chmod(0o600)

ipc_dir = CODEX_DIR / "ipc"
ipc_dir.mkdir(exist_ok=True)
ipc_dir.chmod(0o700)
ipc_path = ipc_dir / "ipc.sock"
assert not ipc_path.exists(), "Do not replace an existing IPC socket"
listener = socket.socket(socket.AF_UNIX)
listener.bind(str(ipc_path))
ipc_path.chmod(0o600)
listener.listen()
ipc_calls = []
runtime = {"type": "idle", "activeFlags": []}
drop_ack = False
snapshot_padding_bytes = int(os.environ.get("BLACKBOX_BRIDGE_SNAPSHOT_PADDING_BYTES", "0"))
assert 0 <= snapshot_padding_bytes <= 128 * 1024 * 1024
def recv_exact(connection, count):
    data = b""
    while len(data) < count:
        part = connection.recv(count - len(data))
        if not part:
            raise EOFError()
        data += part
    return data
def write_frame(connection, value):
    data = json.dumps(value).encode()
    connection.sendall(struct.pack("<I", len(data)) + data)
def peer(connection):
    try:
        while True:
            row = json.loads(recv_exact(connection, struct.unpack("<I", recv_exact(connection, 4))[0]))
            method = row.get("method")
            if row.get("type") == "broadcast":
                if method == "thread-stream-following-changed" and row["params"]["following"]:
                    write_frame(connection, {"type": "broadcast", "method": "thread-stream-state-changed", "version": 11, "sourceClientId": "fixture-owner", "params": {"conversationId": C, "change": {"type": "snapshot", "conversationState": {"id": C, "hostId": "local", "resumeState": "resumed", "cwd": str(WORK), "turns": [{"content": "x" * snapshot_padding_bytes}], "requests": [], "threadRuntimeStatus": dict(runtime)}}}})
                continue
            response = {"type": "response", "requestId": row["requestId"], "method": method, "resultType": "success"}
            if method == "initialize":
                assert row["params"]["clientType"] == "blackbox-bridge"
                response["result"] = {"clientId": "fixture-bridge"}
            elif method == "thread-owner-discovery":
                assert row["params"]["conversationId"] == C
                response.update(handledByClientId="fixture-owner", result={"supportsUntrustedAppInput": True})
            else:
                assert method in ("thread-follower-start-turn", "thread-follower-steer-turn")
                assert row["targetClientId"] == "fixture-owner"
                assert row["params"]["conversationId"] == C
                ipc_calls.append(row)
                if drop_ack:
                    return
                response.update(handledByClientId="fixture-owner", result={"result": {"turnId": "fixture-turn"}})
            write_frame(connection, response)
    except (EOFError, ConnectionError):
        pass
    finally:
        connection.close()
def accept():
    while True:
        try:
            connection, _ = listener.accept()
        except OSError:
            return
        threading.Thread(target=peer, args=(connection,), daemon=True).start()
threading.Thread(target=accept, daemon=True).start()

env = dict(os.environ, BLACKBOX_SOCKET="/tmp/blackbox-duplex-" + uuid.uuid4().hex[:12] + ".sock")
native = None
report = {"passed": False, "modelCalls": 0, "checks": {}, "transport": "isolated native app; fixture Codex IPC and captured Black Box stdin"}
class Checks(dict):
    def __setitem__(self, key, value):
        super().__setitem__(key, value)
        print(json.dumps({"check": key, "passed": value}), flush=True)
report["checks"] = Checks()
def cli(*args):
    result = subprocess.run(["node", "scripts/blackbox-cli.mjs", *args], cwd=ROOT, env=env, text=True, capture_output=True, timeout=25)
    if result.returncode:
        raise RuntimeError(result.stderr[-1000:])
    value = json.loads(result.stdout.strip().splitlines()[-1])
    assert value["ok"], value
    return value.get("result", value)
def js(code):
    value = cli("exec", "(()=>eval(" + json.dumps(code) + "))()")
    if isinstance(value, dict) and "__error" in value:
        raise RuntimeError(value["__error"])
    return None if value == "undefined" else value
def until(fn, seconds=30):
    deadline = time.monotonic() + seconds
    last = None
    while time.monotonic() < deadline:
        try:
            value = fn()
            if value:
                return value
        except Exception as error:
            last = error
        time.sleep(0.3)
    raise AssertionError(str(last or "fixture timed out"))
def invoke(command, args=None):
    js("window.__bridgeResult=null; window.__TAURI_INTERNALS__.invoke(" + json.dumps(command) + "," + json.dumps(args or {}) + ").then(result=>window.__bridgeResult={result}, error=>window.__bridgeResult={error:String(error)})")
    result = until(lambda: js("window.__bridgeResult"))
    assert "error" not in result, result
    return result["result"]
def mcp(name, args, meta=True):
    request = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": args}}
    if meta:
        request["params"]["_meta"] = {"threadId": C, "x-codex-turn-metadata": json.dumps({"thread_id": C})}
    proc = subprocess.run([str(ROOT / "src-tauri/target/debug/blackbox"), "--conversation-mcp"], input=json.dumps(request) + "\n", text=True, capture_output=True, env=env, timeout=20)
    assert proc.returncode == 0, proc.stderr
    result = json.loads(proc.stdout)["result"]
    if not meta:
        assert result.get("isError") is True
        return result
    assert not result.get("isError"), result
    return json.loads(result["content"][0]["text"])
def receipt(message_id):
    return mcp("message_status", {"message_id": message_id})
def delivered(message_id):
    return until(lambda: (value if value["status"] == "delivered" else None) if (value := receipt(message_id)) else None)

try:
    log = (OUT / "native-app.log").open("a")
    native = subprocess.Popen(["node", "node_modules/@tauri-apps/cli/tauri.js", "dev", "--config", "src-tauri/tauri.dev.conf.json", "--no-watch"], cwd=ROOT, env=env, stdout=log, stderr=log, start_new_session=True)
    until(lambda: cli("status"), 240)
    until(lambda: (bridge_dir / "connection.json").exists())
    until(lambda: invoke("desktop_bridge_status")["running"])
    sessions = mcp("list_conversations", {})["conversations"]
    target = next(s for s in sessions if s["id"] == B)
    assert invoke("list_codex_conversations", {"query": "duplex", "offset": 0})["conversations"][0]["id"] == "codex:" + C
    report["checks"]["both_catalogs"] = True
    mcp("list_conversations", {"source_id": C}, meta=False)
    report["checks"]["missing_transport_identity_rejected"] = True
    group = str(uuid.uuid4())
    request = {"group_id": group, "label": "双向通道验收", "workspace": target["workspaceKey"]}
    mcp("create_group", request)
    mcp("create_group", request)
    mcp("move_conversation_to_group", {"session_id": B, "group_id": group})
    groups = mcp("list_groups", {})["groups"]
    assert len([g for g in groups if g["id"] == group]) == 1
    assert B in next(g for g in groups if g["id"] == group)["sessionIds"]
    report["checks"]["mcp_group_creation_retry_and_move"] = True
    native_sessions = invoke("list_sessions")
    js("window.__blackbox_test.scenarioStores.sessions.setState({sessions:" + json.dumps(native_sessions) + "});window.__blackbox_test.scenarioStores.settings.setState({mainView:'chat',settingsOpen:false,workingDirectory:" + json.dumps(str(WORK)) + "});window.__blackbox_test.scenarioStores.sessions.getState().setSelectedSession(" + json.dumps(B) + ")")
    until(lambda: js("typeof window.__claudeStreamHandler==='function'"))
    until(lambda: js("!window.__blackbox_test.scenarioStores.chat.getState().getTab(" + json.dumps(B) + ")?.sessionMeta.hydratingFromDisk"))
    # Capture only the model stdin transport; keep the native receipt and UI dispatcher.
    js("import('/src/lib/tauri-bridge.ts').then(({bridge})=>{window.__duplexInputs=[];bridge.startSession=async()=>{throw Error('Model invocation forbidden in bridge fixture')};bridge.sendStdin=async(id,text)=>{window.__duplexInputs.push(text)};const chat=window.__blackbox_test.scenarioStores.chat.getState();chat.ensureTab(" + json.dumps(B) + ");chat.setSessionStatus(" + json.dumps(B) + ",'running');chat.setSessionMeta(" + json.dumps(B) + ",{stdinId:'fixture-pipe',stdinReady:true,sessionId:" + json.dumps(B) + ",cwdSnapshot:" + json.dumps(str(WORK)) + ",restoreNeedsHistory:false});window.__duplexReady=true})")
    until(lambda: js("window.__duplexReady"))
    first = invoke("send_conversation_message", {"sourceId": B, "targetId": "codex:" + C, "message": "Fixture task from Black Box", "clientKey": "outbound-" + group})
    assert delivered(first["id"])["deliveryAction"] == "resumed"
    assert ipc_calls[-1]["method"] == "thread-follower-start-turn"
    report["checks"]["blackbox_to_idle_codex_starts"] = True
    report["snapshotPaddingBytes"] = snapshot_padding_bytes
    reply_args = {"message_id": first["id"], "message": "Fixture linked result from Codex", "client_key": "return-" + group}
    returned = mcp("reply_message", reply_args)
    assert mcp("reply_message", reply_args)["id"] == returned["id"]
    assert delivered(returned["id"])["inReplyTo"] == first["id"]
    until(lambda: any(returned["id"] in s for s in js("window.__duplexInputs")))
    report["checks"]["codex_reply_reaches_original_blackbox_once"] = True
    assert len([s for s in js("window.__duplexInputs") if returned["id"] in s]) == 1
    incoming = mcp("send_message", {"session_id": B, "message": "Fixture new task from Codex", "client_key": "inbound-" + group})
    assert delivered(incoming["id"])["sourceId"] == "codex:" + C
    report["checks"]["codex_to_running_blackbox_steers"] = True
    runtime["type"] = "active"
    second = invoke("send_conversation_message", {"sourceId": B, "targetId": "codex:" + C, "message": "Fixture steer", "clientKey": "steer-" + group})
    assert delivered(second["id"])["deliveryAction"] == "steered"
    report["checks"]["blackbox_to_running_codex_steers"] = True
    drop_ack = True
    uncertain = invoke("send_conversation_message", {"sourceId": B, "targetId": "codex:" + C, "message": "Fixture lost acknowledgement", "clientKey": "uncertain-" + group})
    until(lambda: receipt(uncertain["id"])["status"] == "uncertain")
    count = len(ipc_calls)
    time.sleep(4)
    assert len(ipc_calls) == count
    report["checks"]["lost_acknowledgement_never_auto_replays"] = True
    assert hashlib.sha256(DB.read_bytes()).hexdigest() == original_db_hash
    report["checks"]["native_codex_catalog_not_modified"] = True
    js("window.__blackbox_test.scenarioStores.settings.setState({locale:'zh'});window.__blackbox_test.openSettings()")
    until(lambda: js("!!document.querySelector('[data-testid=conversation-bridge-setting]')"))
    report["checks"]["connection_settings_visible_in_native_webview"] = True
    assert invoke("list_active_processes") == []
    report["checks"]["no_model_process_started"] = True
    assert not invoke("configure_desktop_bridge", {"enable": False})["running"]
    report["checks"]["disconnect_drains_and_stops_native_channel"] = True
    report["passed"] = True
finally:
    (OUT / "verification.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    listener.close()
    if native and native.poll() is None:
        try:
            js("window.__blackbox_test.quitApp()")
            native.wait(timeout=20)
        except Exception:
            # Only this script's isolated developer-process group; never the installed app.
            import signal
            os.killpg(native.pid, signal.SIGTERM)
    # Preserve fixture evidence; retire socket/catalog so a later run starts clean.
    if ipc_path.exists():
        ipc_path.rename(OUT / ("fixture-ipc-" + C + ".sock"))
    if DB.exists():
        DB.rename(OUT / ("fixture-state-" + C + ".sqlite"))
print(json.dumps(report, ensure_ascii=False))
