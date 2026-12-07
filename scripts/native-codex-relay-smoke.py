#!/usr/bin/env python3
"""Run the actual Rust steering adapter against an isolated installed Codex executor.

Requires an isolated profile. The only model endpoint is a deterministic loopback fixture;
production chats, credentials, native queues and desktop windows are untouched.
"""
import os, json, pathlib, subprocess, time, uuid, sqlite3, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
repo = pathlib.Path(__file__).resolve().parent.parent
profile = pathlib.Path(os.environ['BLACKBOX_DEV_PROFILE_ROOT'])
assert pathlib.Path(os.environ['HOME']).resolve() == profile.resolve()
assert (profile / '.blackbox-dev-isolated-profile').is_file()
root = profile / ('steer-' + uuid.uuid4().hex[:8]); root.mkdir(mode=0o700)
assert len(str(root / 'rpc.sock').encode()) < 100, 'Use a shorter isolated profile path'
work = pathlib.Path(os.environ['BLACKBOX_DEV_ISOLATION_ROOT']) / ('steer-'+uuid.uuid4().hex[:8]); work.mkdir(parents=True)
model_gates = {}
class ModelFixture(BaseHTTPRequestHandler):
 def log_message(self, *_): pass
 def do_POST(self):
  request=self.rfile.read(int(self.headers.get('Content-Length','0'))).decode()
  matches=[gate for thread,gate in model_gates.items() if 'Isolated fixture initial '+thread in request]
  if len(matches)!=1:
   self.send_error(400,'Missing isolated thread marker');return
  if not matches[0].wait(40):
   self.send_error(504); return
  rid='resp_'+uuid.uuid4().hex; mid='msg_'+uuid.uuid4().hex
  text='Isolated fixture response.'
  item={'type':'message','id':mid,'role':'assistant','status':'completed','content':[{'type':'output_text','text':text,'annotations':[]}]}
  response={'id':rid,'object':'response','created_at':int(time.time()),'status':'completed','model':'fixture-model','output':[item],'usage':{'input_tokens':1,'output_tokens':1,'total_tokens':2,'input_tokens_details':{'cached_tokens':0},'output_tokens_details':{'reasoning_tokens':0}}}
  events=[{'type':'response.created','response':dict(response,status='in_progress',output=[])},
   {'type':'response.output_item.added','output_index':0,'item':dict(item,status='in_progress',content=[])},
   {'type':'response.output_text.delta','output_index':0,'content_index':0,'item_id':mid,'delta':text},
   {'type':'response.output_item.done','output_index':0,'item':item},
   {'type':'response.completed','response':response}]
  self.send_response(200); self.send_header('Content-Type','text/event-stream'); self.send_header('Connection','close'); self.end_headers()
  try:
   for i,event in enumerate(events):
    event['sequence_number']=i
    self.wfile.write(('data: '+json.dumps(event)+'\n\n').encode());self.wfile.flush()
  except (BrokenPipeError, ConnectionResetError): pass
server=ThreadingHTTPServer(('127.0.0.1',0),ModelFixture)
threading.Thread(target=server.serve_forever,daemon=True).start()
(root/'config.toml').write_text('model="fixture-model"\nmodel_provider="fixture"\n[model_providers.fixture]\nname="Fixture"\nbase_url="http://127.0.0.1:'+str(server.server_port)+'/v1"\nwire_api="responses"\nrequires_openai_auth=false\n')

cli=os.environ.get('BLACKBOX_CODEX_QUEUE_CLI', '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex')
build=['cargo','test','--manifest-path','src-tauri/Cargo.toml','--lib','codex_control::tests::native_shared_executor_steers']
# Built by the isolated runner before this integration test.
import ctypes, queue as queue_module
buf=ctypes.create_string_buffer(4096)
ctypes.CDLL('/usr/lib/libproc.dylib').proc_pidpath(os.getpid(),buf,4096)
parent_exe=buf.value.decode()
env={k:v for k,v in os.environ.items() if k in ('PATH','TMPDIR','RUSTUP_HOME') or k.startswith('BLACKBOX_')}
env.update(HOME=str(profile),CFFIXED_USER_HOME=str(profile),CODEX_HOME=str(root),CODEX_INTERNAL_ORIGINATOR_OVERRIDE='Codex Desktop',BLACKBOX_RELAY_TEST_DESKTOP_PID=str(os.getpid()),CODEX_MCP_PARENT_PID=str(os.getpid()),CODEX_APP_TOOLS_PIPE_PATH=str(root/'fixture-app-tools.sock'))
import hashlib
runtime=root/'relay';runtime.mkdir(mode=0o700)
manifest=runtime/'profile.json'
manifest.write_text(json.dumps({'version':1,'cli':cli,'cliSha256':hashlib.sha256(pathlib.Path(cli).read_bytes()).hexdigest(),'desktopExecutable':parent_exe,'codexHome':str(root),'additionalArgs':['--plugin-mcp-launch-cwd','unified-computer-use@openai-bundled','cua_repl',str(profile),'--mcp-launch-cwd','node_repl',str(pathlib.Path(cli).parents[4]/'cua_node/bin/node_repl'),str(profile),'--mcp-launch-cwd','artifact_session',str(pathlib.Path(cli).parents[4]/'cua_node/bin/node_repl'),str(profile)],'additionalEnv':{}}))
manifest.chmod(0o600)
sock=root/'app-server-control/blackbox-control.sock'
(root/'rpc.sock').symlink_to(sock)
log=(root/'daemon.log').open('wb')
relay_binary=pathlib.Path(os.environ.get('BLACKBOX_RELAY_BINARY', str(repo/'src-tauri/target/debug/blackbox')))
def start_relay():
 return subprocess.Popen([str(relay_binary),'--codex-desktop-relay',str(manifest),'--','-c','features.code_mode_host=true','app-server','--analytics-default-enabled','-c','plugins.codex-app-tools@openai-bundled.mcp_servers.codex_app.enabled=true'],cwd=work,env=env,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=log,text=True,bufsize=1)
daemon=start_relay()
def diagnose_processes(label):
 owner_file=root/'app-server-control/blackbox-relay.json'
 owned=json.loads(owner_file.read_text()) if owner_file.exists() else {}
 for role,pid in [('relay',owned.get('relayPid')),('executor',daemon.pid)]:
  if pid:
   subprocess.run(['/usr/bin/sample',str(pid),'1','1','-file',str(root/(label+'-'+role+'.sample'))],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=5)
class StdioClient:
 def __init__(self,p):
  self.p=p;self.i=0;self.queue=queue_module.Queue();self.frames=[]
  def pump():
   for line in p.stdout:
    try:
     frame=json.loads(line);self.frames.append(frame);self.queue.put(frame)
    except Exception:self.queue.put({'bad':line})
   self.queue.put({'eof':True})
  threading.Thread(target=pump,daemon=True).start()
  self.call('initialize',{'clientInfo':{'name':'Codex Desktop','version':'1'},'capabilities':{'experimentalApi':True}})
  self.write({'method':'initialized'})
 def write(self,v):
  self.p.stdin.write(json.dumps(v)+'\n');self.p.stdin.flush()
 def call(self,m,p):
  self.i+=1;self.write({'id':self.i,'method':m,'params':p})
  while True:
   # Debug relay hashing can exceed 15 s. Codex 26.1201 can also take 19 s
   # attaching the first fixture thread listener after a cold start. These
   # bounds cover fixture preparation only; delivery RPCs retain their bounds.
   startup=45 if m=='initialize' and relay_binary==repo/'src-tauri/target/debug/blackbox' else 60 if m=='thread/start' else 15
   try:v=self.queue.get(timeout=startup)
   except queue_module.Empty:
    diagnostic={'method':m,'relayPid':self.p.pid,'relayExitCode':self.p.poll(),'receivedFrames':self.frames}
    owner_file=root/'app-server-control/blackbox-relay.json'
    if owner_file.exists():diagnostic['owner']=json.loads(owner_file.read_text())
    (root/'rpc-timeout.json').write_text(json.dumps(diagnostic,indent=2)+'\n')
    diagnose_processes('rpc-timeout')
    raise TimeoutError('Timed out waiting for '+m+'; see '+str(root/'rpc-timeout.json'))
   if v.get('eof'):raise RuntimeError('relay stdout closed')
   if v.get('bad'):raise RuntimeError('non-JSON relay stdout')
   if v.get('id')==self.i:
    if 'error' in v:raise RuntimeError(str(v['error']))
    return v['result']
report={'fixtureRoot':str(root),'paidModelCalls':0,'productionMutations':0,'passed':False}
try:
 owner=StdioClient(daemon)
 deadline=time.monotonic()+10
 while not sock.exists() and time.monotonic()<deadline: time.sleep(.05)
 assert sock.exists(), 'Initialized relay did not publish its control socket'
 report['nativeSocketIsSymlink']=sock.is_symlink()
 report['nativeSocketResolvedPath']=str(sock.resolve())
 published_dir=root/'published-control';published_dir.mkdir(mode=0o700)
 published=published_dir/'app-server-control.sock';published.symlink_to(sock.resolve())
 report['validatedSocketIsSymlink']=published.is_symlink()
 ownership=json.loads((root/'app-server-control/blackbox-relay.json').read_text())
 assert ownership['version']==3 and ownership['desktopPid']==os.getpid() and ownership['executorPid']==daemon.pid
 executor=ownership['executorPid']
 assert int(subprocess.check_output(['ps','-p',str(executor),'-o','ppid=']))==os.getpid()
 assert int(subprocess.check_output(['ps','-p',str(ownership['relayPid']),'-o','ppid=']))==executor
 runtime_state=subprocess.check_output(['ps','eww','-p',str(executor),'-o','command='],text=True)
 for expected in ['features.code_mode_host=true','plugins.codex-app-tools@openai-bundled.mcp_servers.codex_app.enabled=true','--analytics-default-enabled','--mcp-launch-cwd node_repl','--mcp-launch-cwd artifact_session','--plugin-mcp-launch-cwd unified-computer-use@openai-bundled cua_repl','CODEX_APP_TOOLS_PIPE_PATH='+str(root/'fixture-app-tools.sock'),'CODEX_MCP_PARENT_PID='+str(os.getpid())]:
  assert expected in runtime_state, expected
 report['desktopOwnsExecutor']=True
 report['nativeParentPreserved']=True
 report['originalLauncherPidBecameSignedCli']=True
 report['nativeMcpParentPidPreserved']=True
 assert '--listen' not in runtime_state, 'Native MCP bindings require the unchanged stdio transport'
 report['nativeStdioTransportPreserved']=True
 report['modes']=[]
 report['normalShutdownSeconds']=[]
 for cycle, history_mode in enumerate(['paginated','legacy','paginated','legacy']):
  if cycle >= 2:
   shutdown_started=time.monotonic()
   owner.p.stdin.close()
   # The native CLI drains its own work after EOF/SIGTERM. Keep a bounded
   # allowance for that drain and record the actual time; never replace a
   # still-running executor to make the restart assertion pass.
   try:daemon.wait(timeout=30)
   except subprocess.TimeoutExpired:
    diagnose_processes('shutdown-timeout');raise
   report['normalShutdownSeconds'].append(time.monotonic()-shutdown_started)
   daemon=start_relay();owner=StdioClient(daemon)
   restarted=json.loads((root/'app-server-control/blackbox-relay.json').read_text())
   assert restarted['version']==3 and restarted['desktopPid']==os.getpid() and restarted['executorPid']==daemon.pid
   assert int(subprocess.check_output(['ps','-p',str(restarted['executorPid']),'-o','ppid=']))==os.getpid()
   assert int(subprocess.check_output(['ps','-p',str(restarted['relayPid']),'-o','ppid=']))==daemon.pid
   assert native_counts()==[1,1,1,1], 'Restart replayed an accepted message'
   assert owner.call('thread/queue/list',{'threadId':target,'limit':10})['data']==[]
   subprocess.run(recovery,cwd=repo,env=test_env,check=True)
  target=owner.call('thread/start',{'model':'fixture-model','modelProvider':'fixture','cwd':str(work),'approvalPolicy':'never','sandbox':'read-only','historyMode':history_mode})['thread']['id']
  model_gates[target]=threading.Event()
  turn=owner.call('turn/start',{'threadId':target,'input':[{'type':'text','text':'Isolated fixture initial '+target,'text_elements':[]}],'clientUserMessageId':str(uuid.uuid4())})['turn']['id']
  time.sleep(.1)
  (root/'fixture.json').write_text(json.dumps({'threadId':target,'turnId':turn,'controlSocket':str(published)}))
  test_env=dict(os.environ,BLACKBOX_NATIVE_STEER_ROOT=str(root))
  subprocess.run(build+['--','--exact','--ignored','--nocapture'],cwd=repo,env=test_env,check=True)
  ids=json.loads((root/'steered.json').read_text())
  policy=json.loads((root/'steer-policy.json').read_text())
  assert policy['id']==ids[0] and policy['requestedDeliveryMode']=='queue' and policy['deliveryMode']=='steer'
  model_gates[target].set()
  def native_counts():
   # Legacy history is persisted in JSONL, while paginated history also has
   # a SQLite projection. Require the original active turn in both formats.
   counts=dict.fromkeys(ids,0)
   for path in root.glob('sessions/**/*'+target+'.jsonl'):
    active=None
    for line in path.read_text().splitlines():
     try: row=json.loads(line)
     except json.JSONDecodeError: continue
     if row.get('type')!='event_msg':continue
     p=row.get('payload',{})
     if p.get('type')=='task_started':active=p.get('turn_id')
     elif p.get('type')=='user_message' and active==turn:
      cid=p.get('client_id')
      if cid in counts:counts[cid]+=1
     elif p.get('type')=='item_completed' and p.get('turn_id')==turn:
      item=p.get('item',{});cid=item.get('client_id')
      if item.get('type')=='UserMessage' and cid in counts:counts[cid]+=1
   return list(counts.values())
  deadline=time.monotonic()+10
  while True:
   counts=native_counts()
   if counts==[1,1,1,1] or time.monotonic()>=deadline:break
   time.sleep(.05)
  assert counts==[1,1,1,1], counts
  if history_mode=='paginated':
   with sqlite3.connect('file:'+str(root/'thread_history_1.sqlite')+'?mode=ro',uri=True) as db:
    projected=[db.execute("select count(*) from thread_items where thread_id=? and turn_id=? and item_type='userMessage' and json_extract(item_json,'$.clientId')=?",(target,turn,cid)).fetchone()[0] for cid in ids]
   assert projected==counts, projected
  queue=owner.call('thread/queue/list',{'threadId':target,'limit':10})['data']
  assert not queue, 'Direct steers must not leave manual queued inputs'
  recovery=build[:-1]+['codex_control::tests::native_shared_executor_receipts','--','--exact','--ignored','--nocapture']
  subprocess.run(recovery,cwd=repo,env=test_env,check=True)
  # Acceptance can precede model completion. Finish this fixture before normal
  # shutdown; keep its own gate open for any delayed/cancelled HTTP requests.
  deadline=time.monotonic()+20
  while owner.call('thread/read',{'threadId':target,'includeTurns':False})['thread']['status']['type']!='idle':
   assert time.monotonic()<deadline, 'Fixture turn did not finish before restart'
   time.sleep(.1)
  report['modes'].append(dict(historyMode=history_mode,afterRestart=cycle>=2,acceptedOnce=counts,pendingNativeQueue=len(queue),autoSteerOverridesSenderQueue=True,explicitQueuePreservedDuringSteering=True,threadId=target,turnId=turn))
 report['consecutiveRestarts']=2
 report['restartPreservesReceipts']=True
 # SIGTERM must exit even when the desktop still holds its input pipe open.
 shutdown_started=time.monotonic()
 daemon.terminate();daemon.wait(timeout=30)
 report['signalShutdownSeconds']=time.monotonic()-shutdown_started
 report['signalShutdownWithOpenStdin']=True
 report['desktopCliOptionsPreserved']=True
 report['productionSocketValidationApplied']=True
 report['passed']=True
finally:
 for gate in model_gates.values():gate.set()
 server.shutdown()

 if daemon.stdin and not daemon.stdin.closed:daemon.stdin.close()
 daemon.terminate()
 try:daemon.wait(timeout=3)
 except subprocess.TimeoutExpired:daemon.kill();daemon.wait()
 try:
  owned=json.loads((root/'app-server-control/blackbox-relay.json').read_text())['executorPid']
  command=subprocess.run(['ps','-p',str(owned),'-o','command='],capture_output=True,text=True).stdout
  if str(root) in command and cli in command:
   try:os.kill(owned,15)
   except ProcessLookupError:pass
 except Exception:pass
 log.close()
 (root/'result.json').write_text(json.dumps(report,indent=2)+'\n')
 print(json.dumps(report,indent=2))
