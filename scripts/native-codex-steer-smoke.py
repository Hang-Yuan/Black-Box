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
release_model = threading.Event()
class ModelFixture(BaseHTTPRequestHandler):
 def log_message(self, *_): pass
 def do_POST(self):
  self.rfile.read(int(self.headers.get('Content-Length','0')))
  if not release_model.wait(40):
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
subprocess.run(build+['--no-run'], cwd=repo, check=True)
env={k:v for k,v in os.environ.items() if k in ('PATH','TMPDIR')}
env.update(HOME=str(root), CFFIXED_USER_HOME=str(root), CODEX_HOME=str(root))
sock=root/'rpc.sock'
log=(root/'daemon.log').open('wb')
daemon=subprocess.Popen([cli,'app-server','--listen','unix://'+str(sock)],cwd=work,env=env,stdin=subprocess.DEVNULL,stdout=log,stderr=log)
clients=[]
class Client:
 def __init__(self):
  import socket,base64,hashlib,struct
  self.sock=socket.socket(socket.AF_UNIX,socket.SOCK_STREAM);self.sock.settimeout(10);self.sock.connect(str(sock));self.i=0;clients.append(self)
  key=base64.b64encode(os.urandom(16)).decode()
  self.sock.sendall(('GET /rpc HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: '+key+'\r\nSec-WebSocket-Version: 13\r\n\r\n').encode())
  raw=b''
  while b'\r\n\r\n' not in raw:raw+=self.sock.recv(1)
  assert b' 101 ' in raw,raw
  self.call('initialize',{'clientInfo':{'name':'blackbox-isolated-steer-test','version':'1'},'capabilities':{'experimentalApi':True}});self.write({'method':'initialized'})
 def write(self,v):
  import struct
  b=json.dumps(v).encode();mask=os.urandom(4);n=len(b);head=bytes([129,128+n]) if n<126 else bytes([129,254])+struct.pack('>H',n) if n<65536 else bytes([129,255])+struct.pack('>Q',n)
  self.sock.sendall(head+mask+bytes(x^mask[i%4] for i,x in enumerate(b)))
 def read(self):
  import struct
  def exact(n):
   b=b''
   while len(b)<n:
    c=self.sock.recv(n-len(b))
    if not c:raise RuntimeError('socket closed')
    b+=c
   return b
  a,b=exact(2);n=b&127
  if n==126:n=struct.unpack('>H',exact(2))[0]
  if n==127:n=struct.unpack('>Q',exact(8))[0]
  mask=exact(4) if b&128 else None;body=exact(n)
  if mask:body=bytes(x^mask[i%4] for i,x in enumerate(body))
  if a&15==8:raise RuntimeError('websocket closed '+str(body))
  assert a&15==1, a
  return json.loads(body)
 def call(self,m,p):
  self.i+=1;self.write({'id':self.i,'method':m,'params':p})
  while True:
   v=self.read()
   with (root/'events.jsonl').open('a') as f:f.write(json.dumps(v)+'\n')
   if v.get('id')==self.i:
    if 'error' in v:raise RuntimeError(str(v['error']))
    return v['result']
report={'fixtureRoot':str(root),'paidModelCalls':0,'productionMutations':0,'passed':False}
try:
 deadline=time.monotonic()+10
 while not sock.exists() and time.monotonic()<deadline: time.sleep(.05)
 owner=Client()
 report['modes']=[]
 for history_mode in ['paginated','legacy']:
  release_model.clear()
  target=owner.call('thread/start',{'model':'fixture-model','modelProvider':'fixture','cwd':str(work),'approvalPolicy':'never','sandbox':'read-only','historyMode':history_mode})['thread']['id']
  turn=owner.call('turn/start',{'threadId':target,'input':[{'type':'text','text':'Isolated fixture initial','text_elements':[]}],'clientUserMessageId':str(uuid.uuid4())})['turn']['id']
  time.sleep(.1)
  (root/'fixture.json').write_text(json.dumps({'threadId':target,'turnId':turn}))
  test_env=dict(os.environ,BLACKBOX_NATIVE_STEER_ROOT=str(root))
  subprocess.run(build+['--','--exact','--ignored','--nocapture'],cwd=repo,env=test_env,check=True)
  ids=json.loads((root/'steered.json').read_text())
  release_model.set()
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
  report['modes'].append(dict(historyMode=history_mode,acceptedOnce=counts,pendingNativeQueue=len(queue),threadId=target,turnId=turn))
 report['passed']=True
finally:
 release_model.set()
 server.shutdown()
 for c in clients:c.sock.close()
 daemon.terminate()
 try:daemon.wait(timeout=3)
 except subprocess.TimeoutExpired:daemon.kill();daemon.wait()
 log.close()
 (root/'result.json').write_text(json.dumps(report,indent=2)+'\n')
 print(json.dumps(report,indent=2))
