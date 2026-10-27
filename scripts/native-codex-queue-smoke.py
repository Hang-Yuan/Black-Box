#!/usr/bin/env python3
"""Installed Codex queue contract, isolated profile and disabled model endpoint.

Exercises Black Box's actual Rust QueueWriter, then the installed native resume
API as a stand-in for the desktop wake handler. Does not send a production wake
URL, open a window, load any real thread, or call a paid model.
"""
import json
import os
from pathlib import Path
import selectors
import sqlite3
import subprocess
import time
import uuid

REPO = Path(__file__).resolve().parent.parent
HOME = Path(os.environ['HOME'])
assert os.environ.get('BLACKBOX_DEV_PROFILE_ROOT') == str(HOME), 'Use run-isolated.sh'
assert (HOME / '.blackbox-dev-isolated-profile').is_file()
CLI = Path(os.environ.get('BLACKBOX_CODEX_QUEUE_CLI', '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'))
ROOT = HOME / 'native-queue-smoke' / uuid.uuid4().hex
ROOT.mkdir(parents=True)
WORK = Path(os.environ['BLACKBOX_DEV_ISOLATION_ROOT']) / ('codex-queue-' + uuid.uuid4().hex)
WORK.mkdir(parents=True)
(ROOT / 'config.toml').write_text('''model="fixture-model"
model_provider="fixture"
[model_providers.fixture]
name="Fixture"
base_url="http://127.0.0.1:9/v1"
wire_api="responses"
requires_openai_auth=false
''')
# No host auth environment or config is copied into the native subprocess.
ENV = {k: v for k, v in os.environ.items() if k in (
    'PATH', 'HOME', 'TMPDIR', 'CFFIXED_USER_HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME')}
ENV['CODEX_HOME'] = str(ROOT)
REPORT = {'passed': False, 'fixtureRoot': str(ROOT), 'modelEndpoint': 'loopback-disabled',
          'paidModelCalls': 0, 'productionThreadsTouched': 0, 'desktopWakeInvoked': False, 'checks': {}}

class Server:
    def __init__(self):
        self.log = (ROOT / 'native-stderr.log').open('ab')
        self.proc = subprocess.Popen([str(CLI), 'app-server', '--listen', 'stdio://'],
            cwd=WORK, env=ENV, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=self.log, bufsize=0)
        self.selector = selectors.DefaultSelector()
        self.selector.register(self.proc.stdout, selectors.EVENT_READ)
        self.buffer = b''
        self.serial = 0
        self.hello = self.call('initialize', {'clientInfo': {'name': 'blackbox-native-fixture', 'version': '1'},
            'capabilities': {'experimentalApi': True}})
        self.proc.stdin.write(b'{"method":"initialized"}\n')

    def call(self, method, params):
        self.serial += 1
        self.proc.stdin.write((json.dumps({'id': self.serial, 'method': method, 'params': params}) + '\n').encode())
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            if b'\n' not in self.buffer:
                if not self.selector.select(max(0, deadline - time.monotonic())):
                    break
                part = os.read(self.proc.stdout.fileno(), 65536)
                if not part:
                    raise RuntimeError('Fixture app-server closed')
                self.buffer += part
                continue
            line, self.buffer = self.buffer.split(b'\n', 1)
            row = json.loads(line)
            if row.get('id') != self.serial:
                continue
            assert 'error' not in row, {'method': method, 'code': row['error'].get('code')}
            return row['result']
        raise TimeoutError(method)

    def close(self):
        self.proc.stdin.close()
        try:
            self.proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.proc.terminate()  # Only this isolated fixture process.
            self.proc.wait(timeout=5)
        self.selector.close()
        self.log.close()

server = None
try:
    server = Server()
    REPORT['nativeVersion'] = server.hello.get('userAgent')
    started = server.call('thread/start', {'model': 'fixture-model', 'modelProvider': 'fixture',
        'cwd': str(WORK), 'approvalPolicy': 'never', 'sandbox': 'read-only', 'ephemeral': False})
    thread = started['thread']['id']
    # Codex intentionally does not persist a completely empty draft. Materialize
    # one fixture input against the disabled loopback provider before closing.
    server.call('turn/start', {'threadId': thread,
        'input': [{'type': 'text', 'text': 'Isolated fixture setup', 'text_elements': []}]})
    server.close(); server = None
    REPORT['checks']['fixture_saved_with_disabled_model_endpoint'] = True
    with (ROOT / 'rust-adapter.log').open('w') as log:
        result = subprocess.run(['cargo', 'test', '--manifest-path', 'src-tauri/Cargo.toml', '--lib',
            'codex_queue::tests::installed_native_queue_contract', '--', '--ignored'], cwd=REPO,
            env=dict(os.environ, BLACKBOX_CODEX_QUEUE_FIXTURE=str(ROOT),
                BLACKBOX_CODEX_QUEUE_THREAD=thread, BLACKBOX_CODEX_QUEUE_CLI=str(CLI)), stdout=log, stderr=log, timeout=180)
    assert result.returncode == 0, 'Rust adapter failed; inspect isolated rust-adapter.log'
    receipt = json.loads((ROOT / 'adapter-receipt.json').read_text())
    REPORT['checks']['actual_adapter_queued_and_kept_pending'] = receipt['status'] == 'dispatching'
    # Opening a fresh native app-server leaves the queue untouched and the
    # conversation unloaded. Emulate the desktop's wake + queue coordinator,
    # which resumes the thread then starts its saved queued submission.
    server = Server()
    assert server.call('thread/loaded/list', {})['data'] == []
    pending = server.call('thread/queue/list', {'threadId': thread, 'limit': 10})['data']
    assert len(pending) == 1 and pending[0]['clientUserMessageId'] == receipt['messageId']
    REPORT['checks']['cold_queue_survives_worker_exit_with_single_input'] = True
    resumed = server.call('thread/resume', {'threadId': thread})
    assert resumed['model'] == 'fixture-model'
    REPORT['checks']['native_resume_preserves_saved_model'] = True
    server.call('thread/queue/start', {'threadId': thread, 'queuedSubmissionId': receipt['queueId']})
    deadline = time.monotonic() + 15
    accepted = []
    while time.monotonic() < deadline:
        with sqlite3.connect(f'file:{ROOT / "thread_history_1.sqlite"}?mode=ro', uri=True) as db:
            accepted = db.execute("SELECT turn_id,item_id FROM thread_items WHERE thread_id=? AND item_type='userMessage' AND json_extract(item_json,'$.clientId')=?", (thread, receipt['messageId'])).fetchall()
        if accepted:
            break
        time.sleep(.1)
    assert len(accepted) == 1
    REPORT['checks']['native_acceptance_preserves_exact_client_message_id'] = True
    REPORT['acceptedTurnId'] = accepted[0][0]
    REPORT['passed'] = all(REPORT['checks'].values())
finally:
    if server:
        server.close()
    (ROOT / 'report.json').write_text(json.dumps(REPORT, indent=2) + '\n')
    print(json.dumps(REPORT, indent=2))
