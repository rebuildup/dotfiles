#!/usr/bin/env bun
// Infisical owns destinations; OpenSSH and Herdr own transport and terminals.
import {readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, lstatSync, rmSync, copyFileSync, rmdirSync, readdirSync, openSync, fstatSync, closeSync, constants, mkdtempSync} from 'node:fs';
import {homedir, platform, userInfo, tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {errnoCode,isOneOf,isPlainObject} from './agent/contract.ts';

export type Device = {id:string; label:string; os:'linux'|'macos'|'windows'; instanceId:string; host:string; port:number; user:string; hostKey:string; session:string; proxyJump?:string};
type Profile = {id:string; label:string; target:string; session:string; enabled:boolean};
type Owned = Record<string,{profileId:string; node:Device}>;
const marker='# Managed by dotfiles devices; source: Infisical /devices\n';
// Generated files are compared as LF text. Windows editors and older writers can
// leave CRLF endings behind; that is the same content, not a foreign file.
function readGenerated(path:string){return readFileSync(path,'utf8').replaceAll('\r\n','\n');}
const idPattern=/^[a-z][a-z0-9-]{0,47}$/;
export function validateNode(value:unknown):Device {
 if(!isPlainObject(value)) throw Error('device must contain only the documented connection fields');
 const n=value;
 const keys=['id','label','os','instanceId','host','port','user','hostKey','session'];
 const optional=['proxyJump'];
 if(Object.keys(n).some(k=>!keys.includes(k)&&!optional.includes(k)) || keys.some(k=>!(k in n))) throw Error('device must contain only the documented connection fields');
 const{id,label,os,instanceId,host,port,user,hostKey,session}=n;
 const proxyJump=n['proxyJump'];
 if(proxyJump!==undefined&&proxyJump!==null&&(typeof proxyJump!=='string'||!idPattern.test(proxyJump))) throw Error('invalid SSH proxy jump alias');
 if(typeof id!=='string'||!idPattern.test(id)||typeof label!=='string'||!label.trim()||/[\x00-\x1f\x7f]/.test(label)) throw Error('invalid device id/label');
 if(!isOneOf(os,['linux','macos','windows'] as const)||typeof instanceId!=='string'|| !/^[a-zA-Z0-9-]{8,64}$/.test(instanceId)) throw Error('invalid OS/instance identity');
 if(typeof host!=='string'|| !/^[a-zA-Z0-9][a-zA-Z0-9.:-]*$/.test(host) || typeof port!=='number'||!Number.isInteger(port)||port<1||port>65535) throw Error('invalid SSH address');
 if(typeof user!=='string'|| !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(user)||typeof session!=='string'|| !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(session)) throw Error('invalid user/session');
 if(typeof hostKey!=='string'||!/^ssh-ed25519 [A-Za-z0-9+/]{68}$/.test(hostKey)) throw Error('expected verified ed25519 public host key (no comment)');
 const key=Buffer.from(hostKey.split(' ')[1],'base64');
 if(key.length!==51||key.subarray(0,19).toString('hex')!=='0000000b7373682d6564323535313900000020') throw Error('invalid ed25519 host key');
 const device:Device={id,label,os,instanceId,host,port,user,hostKey,session};
 if(proxyJump!==undefined&&proxyJump!==null)device.proxyJump=proxyJump as string;
 return device;
}
export function validateRegistry(values:unknown[]):Device[] {
 const nodes=values.map(validateNode); const ids=new Set(), destinations=new Set(), labels=new Set(); const keys=new Map();
 for(const n of nodes){
  const dst=`${n.host.toLowerCase()}:${n.port}/${n.user.toLowerCase()}/${n.session}`;
  if(ids.has(n.id)||destinations.has(dst)||labels.has(n.label)) throw Error('duplicate node or destination/session');
  const knownHost=keys.get(n.hostKey);if(knownHost!==undefined&&knownHost!==n.instanceId.toLowerCase()) throw Error('host key reused across different instances');
  ids.add(n.id);labels.add(n.label);destinations.add(dst);keys.set(n.hostKey,n.instanceId.toLowerCase());
 }
 return nodes.sort((a,b)=>a.id.localeCompare(b.id));
}
function quotePath(p:string){if(/[\r\n"%]/.test(p))throw Error('unsupported path');return '"'+p.replaceAll('\\','/')+'"';}
function quotePathOrNull(p:string){return /[\r\n"%]/.test(p)?null:'"'+p.replaceAll('\\','/')+'"';}
// Windows OpenSSH resolves Include files without a leading '/' as relative to
// ~/.ssh, so a 'C:/...' absolute path never matches. '~' expands correctly.
export function includeDirective(dir:string,windows=platform()==='win32'){return `Include ${windows?'~/.ssh/devices.conf':quotePath(join(dir,'devices.conf'))}\n`;}
function firstLine(text:string){const i=text.indexOf('\n');return (i===-1?text:text.slice(0,i)).replace(/\r$/,'');}
function legacyInclude(dir:string){const quoted=quotePathOrNull(join(dir,'devices.conf'));return quoted?`Include ${quoted}`:null;}
export type ManagedIncludeState='current'|'legacy'|'none';
export function managedIncludeState(text:string,home:string,windows=platform()==='win32'):ManagedIncludeState{
 const dir=join(home,'.ssh'),first=firstLine(text),current=includeDirective(dir,windows);
 if(first===current.slice(0,-1))return 'current';
 if(windows){const old=legacyInclude(dir);if(old!==null&&first===old)return 'legacy';}
 return 'none';
}
export function replaceManagedInclude(text:string,home:string,windows=platform()==='win32'){
 const state=managedIncludeState(text,home,windows),include=includeDirective(join(home,'.ssh'),windows);
 if(state==='current')return text;
 if(state==='legacy'){const i=text.indexOf('\n');return i===-1?include:include+text.slice(i+1);}
 return include+text;
}
// The rex-* aliases mirror device-* but permit forwarding: the rex CLI reaches a
// remote server over ssh -L streamlocal forwarding, which ClearAllForwardings
// would otherwise strip. Host key verification still resolves through the same
// HostKeyAlias entry, so no second trust decision is introduced.
// ProxyJump is emitted before ProxyCommand: OpenSSH lets the later keyword
// clear the earlier proxy setting, so the order is load-bearing.
function sshBlock(n:Device,home:string,alias:string,forwarding:boolean){
 return `Host ${alias}
  HostName ${n.host}
  Port ${n.port}
  User ${n.user}
  IdentityFile ${quotePath(join(home,'.ssh/id_ed25519_devices'))}
  IdentitiesOnly yes
  HostKeyAlias device-${n.id}
  UserKnownHostsFile ${quotePath(join(home,'.ssh/devices_known_hosts'))}
  GlobalKnownHostsFile none
  StrictHostKeyChecking yes
  HostKeyAlgorithms ssh-ed25519
  UpdateHostKeys no
  ForwardAgent no
  ForwardX11 no
${forwarding?'':'  ClearAllForwardings yes\n'}  ProxyJump ${n.proxyJump??'none'}
  ProxyCommand none
  PermitLocalCommand no
  ControlMaster no
  ControlPath none
  ConnectTimeout 8
  ConnectionAttempts 1
  ServerAliveInterval 15
  ServerAliveCountMax 3
`;
}
export function renderSSH(nodes:Device[],home:string):string {
 return marker+nodes.flatMap(n=>[sshBlock(n,home,`device-${n.id}`,false),sshBlock(n,home,`rex-${n.id}`,true)]).join('\n')+'\nHost *\n';
}
export class IdentityMismatch extends Error {}
// A failure that the other machine's state explains: it is down, its SSH
// service is not ready yet, or the path to it is not available at the moment.
// The next sync retries, so it must not be reported as a permanent anomaly.
const TRANSIENT_FAILURE_PATTERNS:RegExp[]=[
 /Connection timed out/i,/Connection refused/i,/No route to host/i,/Network is unreachable/i,
 /kex_exchange_identification/i,/Connection reset by peer/i,/Operation timed out/i,
 /Could not resolve hostname/i,/Temporary failure in name resolution/i,
];
export function isTransientDeviceFailure(text:string):boolean{
 return TRANSIENT_FAILURE_PATTERNS.some(p=>p.test(text));
}
// The exit code a caller uses to tell "retry later" from "a human has to act".
export const TRANSIENT_DEVICE_EXIT_CODE=75;
export class TransientDeviceError extends Error {}
export function assertIdentity(n:Device,output:string){
 const lines=output.trim().split(/\r?\n/).map(s=>s.trim());
 const os={linux:'Linux',macos:'Darwin',windows:'Windows'}[n.os];
 if(lines.length!==3||lines[0]!==os||lines[1].toLowerCase()!==n.user.toLowerCase()||lines[2].toLowerCase()!==n.instanceId.toLowerCase())throw new IdentityMismatch(`${n.id}: OS/user/instance mismatch; refused`);
}
const root=resolve(import.meta.dir,'..');
function providerArgs(){
 const metadata=readFileSync(join(root,'config/infisical.sh'),'utf8');
 const get=(key:string)=>{const v=metadata.match(new RegExp(`^${key}="([^"]+)"$`,'m'))?.[1];if(!v)throw Error(`missing ${key}`);return v;};
 const project=get('INFISICAL_PROJECT_ID'),env=get('INFISICAL_ENVIRONMENT'),domain=get('INFISICAL_API_URL');
 const binding:unknown=JSON.parse(readFileSync(join(root,'.infisical.json'),'utf8'));
 const bw=isPlainObject(binding)?binding:{};
 if(bw.workspaceId!==project||bw["defaultEnvironment"]!==env)throw Error('Infisical binding mismatch');
 return [`--domain=${domain}`,`--projectId=${project}`,`--env=${env}`,'--path=/devices','--silent'];
}
function run(args:string[],timeout=30000):string{
 // Windows OpenSSH never exits while stdout/stderr are pipes; hand ssh real file handles instead.
 if(platform()==='win32'&&args[0]==='ssh'){
  const dir=mkdtempSync(join(tmpdir(),'devices-ssh-'));
  const out=join(dir,'out'),err=join(dir,'err');
  const fo=openSync(out,'w'),fe=openSync(err,'w');
  try{
   const p=Bun.spawnSync(args,{stdin:'ignore',stdout:fo,stderr:fe,timeout});
   if(p.exitCode!==0){
    const detail=p.exitedDueToTimeout?`Operation timed out after ${timeout}ms`:readFileSync(err,'utf8').trim()||`exit code ${p.exitCode} with no stderr output`;
    throw Error(`${args[0]} ${args[1]} failed: ${detail}`);
   }
   return readFileSync(out,'utf8');
  }finally{closeSync(fo);closeSync(fe);rmSync(dir,{recursive:true,force:true});}
 }
 const p=Bun.spawnSync(args,{stdin:'ignore',stdout:'pipe',stderr:'pipe',timeout});
 if(p.exitCode!==0){
  const detail=p.exitedDueToTimeout?`Operation timed out after ${timeout}ms`:p.stderr.toString().trim()||`exit code ${p.exitCode} with no stderr output`;
  throw Error(`${args[0]} ${args[1]} failed: ${detail}`);
 }
 return p.stdout.toString();
}
function readRegistry():Device[]{
 const rows=JSON.parse(run(['infisical','secrets',...providerArgs(),'--output=json','--expand=false','--include-imports=false','--secret-overriding=false']));
 if(rows===null)return [];
 if(!Array.isArray(rows))throw Error('Infisical did not return a secret array');
 return validateRegistry(rows.map((r:unknown)=>{
  if(!isPlainObject(r))throw Error('Infisical /devices entry is not an object');
  const row=r;
  if(typeof row.secretKey!=='string'||!/^DEVICE_[A-Z][A-Z0-9_]*$/.test(row.secretKey))throw Error('unexpected entry in /devices');
  if(typeof row.secretValue!=='string')throw Error(`missing secret value for ${row.secretKey}`);
  const n=validateNode(JSON.parse(row.secretValue));
  if(secretName(n.id)!==row.secretKey)throw Error('secret name/device id mismatch');return n;
 }));
}
function secretName(id:string){if(!idPattern.test(id))throw Error('invalid device ID');return 'DEVICE_'+id.toUpperCase().replaceAll('-','_');}
export function identityCommand(os:Device['os']){
 if(os==='windows')return 'powershell -NoProfile -Command "Write-Output Windows; Write-Output $env:USERNAME; (Get-ItemProperty HKLM:\\SOFTWARE\\Microsoft\\Cryptography).MachineGuid"';
 return os==='linux'?'uname -s; id -un; cat /etc/machine-id':"uname -s; id -un; ioreg -rd1 -c IOPlatformExpertDevice | awk -F '\"' '/IOPlatformUUID/ {print $(NF-1)}'";
}
export function parseMachineGuid(output:string):string{
 const rows=output.split(/\r?\n/).filter(line=>/^\s*MachineGuid\b/i.test(line));
 const guid=rows.length===1 && /^\s*MachineGuid\s+REG_SZ\s+([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\s*$/i.exec(rows[0]);
 if(!guid)throw Error('Missing, ambiguous or invalid registry MachineGuid');
 return guid[1].toLowerCase();
}
export function localInstance(){
 if(platform()==='win32'){
  const root=process.env.SystemRoot;
  if(!root)throw Error('Missing Windows SystemRoot');
  // Query the native registry view without starting a PowerShell runtime.
  return parseMachineGuid(run([join(root,'System32','reg.exe'),'query','HKLM\\SOFTWARE\\Microsoft\\Cryptography','/v','MachineGuid','/reg:64']));
 }
 if(platform()==='linux')return readFileSync('/etc/machine-id','utf8').trim().toLowerCase();
 if(platform()==='darwin')return run(['ioreg','-rd1','-c','IOPlatformExpertDevice']).match(/"IOPlatformUUID" = "([^"]+)"/)?.[1].toLowerCase();
 throw Error('unsupported OS');
}
function check(n:Device,home:string){assertIdentity(n,run(['ssh','-F',join(home,'.ssh/devices.conf'),'-o','BatchMode=yes',`device-${n.id}`,identityCommand(n.os)]));}
export function secureFile(path:string){if(platform()==='win32')run(['powershell','-NoProfile','-File',join(root,'script/devices-acl.ps1'),path]);}
function atomic(path:string,text:string){
 if(existsSync(path)&&lstatSync(path).isSymbolicLink())throw Error(`refusing symlink: ${path}`);
 const tmp=`${path}.${process.pid}.${randomUUID()}.tmp`;
 let fd:number|undefined,identity:{dev:number|bigint;ino:number|bigint}|undefined;
 try{
  fd=openSync(tmp,'wx',0o600);identity=fstatSync(fd);writeFileSync(fd,text);closeSync(fd);fd=undefined;
  secureFile(tmp);renameSync(tmp,path);
 }finally{
  if(fd!==undefined)closeSync(fd);
  if(identity){try{const current=lstatSync(tmp);if(current.dev===identity.dev&&current.ino===identity.ino)rmSync(tmp);}catch(e){if(errnoCode(e)!=='ENOENT')throw e;}}
 }
}
function generated(path:string,text:string){
 if(existsSync(path)){if(!readGenerated(path).startsWith(marker))throw Error(`foreign file: ${path}`);if(readGenerated(path)===text){secureFile(path);return;}}
 atomic(path,text);
}
export function preflightSSH(home:string){
 const dir=join(home,'.ssh');
 const config=join(dir,'config'),backup=config+'.before-devices';
 let linkedConfig=false,old:string|null=null,state:ManagedIncludeState='none';
 for(const path of [dir,...['config','config.before-devices','devices.conf','devices_known_hosts'].map(p=>join(dir,p))]){
  try{
   if(lstatSync(path).isSymbolicLink()){
    if(path===config){
     if(!existsSync(config))throw Error(`refusing dangling SSH config symlink: ${config}`);
     linkedConfig=true;
    }else throw Error(`refusing SSH symlink/reparse point: ${path}`);
   }
  }catch(e){if(errnoCode(e)!=='ENOENT')throw e;}
 }
 for(const name of ['devices.conf','devices_known_hosts']){const p=join(dir,name);if(existsSync(p)&&!readGenerated(p).startsWith(marker))throw Error(`foreign ${name}`);}
 if(existsSync(config)){
  old=readFileSync(config,'utf8');state=managedIncludeState(old,home);
  if(linkedConfig&&state!=='current')throw Error('SSH config symlink must already contain the managed Include; refusing to modify its target');
  if(state==='none'&&existsSync(backup))throw Error('backup path already exists; preserve and reconcile explicitly');
  if(state==='none'&&old.includes('devices.conf'))throw Error('managed Include already exists elsewhere');
  const firstNewline=old.indexOf('\n');
  if(state==='legacy'&&firstNewline!==-1&&old.slice(firstNewline+1).includes('devices.conf'))throw Error('managed Include already exists elsewhere');
  if(platform()==='win32'){
   if(state==='legacy'&&old!==null){
    // Validate the post-migration text without touching the user's config.
    const tmp=join(dir,`.config.preflight-${process.pid}-${randomUUID()}`);
    let fd:number|undefined;
    try{
     fd=openSync(tmp,'wx',0o600);writeFileSync(fd,replaceManagedInclude(old,home));closeSync(fd);fd=undefined;
     run(['ssh','-G','-F',tmp,'device-preflight']);
    }finally{if(fd!==undefined)closeSync(fd);try{rmSync(tmp);}catch(e){if(errnoCode(e)!=='ENOENT')throw e;}}
   }else run(['ssh','-G','-F',config,'device-preflight']);
  }
 }
}
export function installSSH(nodes:Device[],home:string){
 preflightSSH(home);
 const dir=join(home,'.ssh');mkdirSync(dir,{recursive:true,mode:0o700});
 const config=join(dir,'config'),backup=config+'.before-devices',include=includeDirective(dir);
 const existed=existsSync(config),old=existed?readFileSync(config,'utf8'):'',state=existed?managedIncludeState(old,home):'none';
 // Exclusive backup must succeed before any generated or user SSH file changes.
 // A legacy managed Include was already backed up by the sync that wrote it;
 // create the backup only when it is genuinely absent.
 if(existed&&state==='none')copyFileSync(config,backup,constants.COPYFILE_EXCL);
 else if(existed&&state==='legacy'&&!existsSync(backup))copyFileSync(config,backup,constants.COPYFILE_EXCL);
 generated(join(dir,'devices_known_hosts'),marker+nodes.map(n=>`device-${n.id} ${n.hostKey}\n`).join(''));
 generated(join(dir,'devices.conf'),renderSSH(nodes,home));
 if(state==='none'){
  if(existed){
   // Keep the existing inode and ACL. Never apply generated-file ACLs to user config.
   writeFileSync(config,include+old);
  }else atomic(config,include);
 }else if(state==='legacy'){
  // Replace only the first, tool-owned Include line; user settings keep their
  // inode, ACL and bytes after that line.
  writeFileSync(config,replaceManagedInclude(old,home));
 }
}
export function assertSyncedTarget(n:Device,home:string){
 const config=join(home,'.ssh/devices.conf'),known=join(home,'.ssh/devices_known_hosts');
 const expected=renderSSH([n],home).slice(marker.length).replace(/\nHost \*\n$/, '');
 if(!existsSync(config)||!readGenerated(config).includes(expected)||!existsSync(known)||!readGenerated(known).split(/\r?\n/).includes(`device-${n.id} ${n.hostKey}`))throw Error(`${n.id}: SSH definition changed or missing; run devices sync explicitly`);
 const userConfig=join(home,'.ssh/config');
 if(!existsSync(userConfig)||managedIncludeState(readFileSync(userConfig,'utf8'),home)!=='current')throw Error('managed SSH Include missing; run devices sync explicitly');
}
function profiles():Profile[]{
 const raw:unknown=JSON.parse(run(['herdr','machine','list','--json']));
 if(!Array.isArray(raw))throw Error('herdr machine list did not return an array');
 return raw.map((v,i)=>{
  if(!isPlainObject(v))throw Error(`herdr machine list entry ${i} is not an object`);
  const str=(k:string)=>{const x=v[k];if(typeof x!=='string')throw Error(`herdr machine list entry ${i}.${k} must be a string`);return x;};
  return {id:str('id'),label:str('label'),target:str('target'),session:str('session'),enabled:v['enabled']===true};
 });
}
function saveOwned(file:string,owned:Owned){atomic(file,JSON.stringify(owned,null,2)+'\n');}
function livePid(pid:number){
 try{process.kill(pid,0);return true;}catch(e){if(errnoCode(e)==='ESRCH')return false;throw e;}
}
function reclaimStaleLock(lock:string){
 const identity=lstatSync(lock);
 if(identity.isSymbolicLink()||!identity.isDirectory())throw Error(`lock path is not an owned directory; inspect manually: ${lock}`);
 const pidFile=join(lock,'pid');
 const owner=lstatSync(pidFile);
 if(owner.isSymbolicLink()||!owner.isFile())throw Error(`lock owner record is not a regular file; inspect manually: ${pidFile}`);
 const entries=readdirSync(lock);
 if(entries.length!==1||entries[0]!=='pid')throw Error(`stale lock has no valid owner record; inspect manually: ${lock}`);
 const pid=Number(readFileSync(pidFile,'utf8'));
 if(!Number.isSafeInteger(pid)||pid<=0)throw Error(`invalid lock owner; inspect manually: ${lock}`);
 if(livePid(pid))throw Error(`another devices command is running (pid ${pid})`);
 const current=lstatSync(lock);
 const currentOwner=lstatSync(pidFile);
 if(current.isSymbolicLink()||!current.isDirectory()||current.dev!==identity.dev||current.ino!==identity.ino||currentOwner.isSymbolicLink()||!currentOwner.isFile()||Number(readFileSync(pidFile,'utf8'))!==pid)throw Error(`lock changed during stale-owner check; retry: ${lock}`);
 rmSync(pidFile);rmdirSync(lock);
 return pid;
}
const OS_BY_PLATFORM:Record<string,Device['os']>={win32:'windows',darwin:'macos',linux:'linux'};
function isLocal(n:Device,local=localInstance()){return n.instanceId.toLowerCase()===local && n.user.toLowerCase()===userInfo().username.toLowerCase() && n.os===OS_BY_PLATFORM[platform()];}
function requireSession(n:Device,home:string){
 const posix="if command -v herdr >/dev/null 2>&1; then h=$(command -v herdr); elif test -x \"$HOME/.local/share/mise/shims/herdr\"; then h=\"$HOME/.local/share/mise/shims/herdr\"; else h=\"$HOME/.local/bin/herdr\"; fi; \"$h\"";
 const command=(n.os==='windows'?'herdr':posix)+` --session ${n.session} status server`;
 const result=run(['ssh','-F',join(home,'.ssh/devices.conf'),'-o','BatchMode=yes',`device-${n.id}`,command]);
 if(!/^status: running$/m.test(result.replaceAll('\r','')))throw Error(`${n.id}: start Herdr locally first; refusing remote server startup`);
}
// Per-device sync outcome classes: `unavailable` = the remote endpoint or its
// Herdr session could not be reached/verified (transport, auth, service
// down); `rejected` = registry, identity or profile policy refused the
// device. Other devices still sync either way; the sync exits non-zero so
// the partial state is never mistaken for fully converged.
export function syncFailureKind(e:unknown):'unavailable'|'rejected'{
 if(e instanceof IdentityMismatch)return 'rejected';
 const msg=String(e).replace(/^Error: /,'');
 if(/^ssh \S+ failed/.test(msg)||msg.includes('start Herdr locally first'))return 'unavailable';
 return 'rejected';
}
function sync(nodes:Device[],home:string,state:string){
 const file=join(state,'profiles.json');
 const owned:Owned={};
 if(existsSync(file)){
  const raw:unknown=JSON.parse(readFileSync(file,'utf8'));
  if(raw===null||typeof raw!=='object'||Array.isArray(raw))throw Error('profiles.json is not an object');
  for(const [id,entry] of Object.entries(raw)){
   if(!isPlainObject(entry))throw Error(`profiles.json['${id}'] is not an object`);
   const e=entry;
   if(typeof e.profileId!=='string')throw Error(`profiles.json['${id}'].profileId must be a string`);
   owned[id]={profileId:e.profileId,node:validateNode(e.node)};
  }
 }
 preflightSSH(home);
 const current=profiles();const local=localInstance();
 // An empty ID records our intent before Herdr creates its opaque profile ID.
 for(const [id,entry] of Object.entries(owned))if(entry.profileId===''){
  const matches=current.filter(p=>p.target===`device-${id}`);
  if(matches.length>1||matches.some(p=>p.session!==entry.node.session||p.label!==entry.node.label))throw Error(`${id}: interrupted registration conflicts; inspect profiles`);
  if(matches.length)throw Error(`${id}: interrupted registration has no proven owner; inspect and remove the unclaimed profile explicitly before retrying`);
  delete owned[id];
  saveOwned(file,owned);
 }
 // Disable changed/deleted registrations before changing their SSH resolution.
 for(const [id,entry] of Object.entries(owned)){
  const p=current.find(p=>p.id===entry.profileId); if(!p){delete owned[id];continue;}
  if(p.target!==`device-${id}`||p.session!==entry.node.session)throw Error(`managed profile ${id} was edited outside devices; reconcile explicitly`);
  const next=nodes.find(n=>n.id===id);
  if(!next||JSON.stringify(next)!==JSON.stringify(entry.node)||isLocal(next,local)){
   run(['herdr','machine','remove',p.id]); delete owned[id];saveOwned(file,owned);
  }
 }
 for(const n of nodes){
  if(profiles().some(p=>p.target===`device-${n.id}` && p.id!==owned[n.id]?.profileId))throw Error(`${n.id}: foreign SSH target collision; refusing config update`);
 }
 installSSH(nodes,home);
 // The failures are classified: a machine that is temporarily unreachable is
 // retried by the next sync, while a permanent anomaly needs a human. Both
 // classes are reported so the caller can tell them apart.
 const transient:string[]=[],permanent:string[]=[];
 for(const n of nodes){
  if(isLocal(n,local)){console.log(`${n.id}: Local`);continue;}
  try{
   check(n,home);requireSession(n,home);
   if(owned[n.id]){if(!profiles().find(p=>p.id===owned[n.id].profileId)?.enabled)run(['herdr','machine','enable',owned[n.id].profileId]);console.log(`${n.id}: unchanged`);continue;}
   const existing=profiles();
   if(existing.some(p=>p.target===`device-${n.id}`||p.label===n.label))throw Error('foreign target or label collision; no adoption');
   owned[n.id]={profileId:'',node:n};saveOwned(file,owned);
   run(['herdr','machine','add',`device-${n.id}`,'--remote-session',n.session,'--label',n.label],60000);
   const added=profiles().filter(p=>p.target===`device-${n.id}`&&p.session===n.session);
   if(added.length!==1)throw Error('unexpected Herdr registration result');
   owned[n.id]={profileId:added[0].id,node:n};saveOwned(file,owned); console.log(`${n.id}: registered`);
  }catch(e){
   const detail=`${n.id}: ${String(e)}`;
   const kind=syncFailureKind(e);
   if(e instanceof IdentityMismatch && owned[n.id]?.profileId){try{run(['herdr','machine','disable',owned[n.id].profileId]);}catch(disableError){console.error(String(disableError));}}
   console.error(`${n.id}: ${kind} — ${String(e)}`);
   if(kind==='unavailable' && isTransientDeviceFailure(detail)) transient.push(detail); else permanent.push(detail);
  }
 }
 return {transient,permanent};
}
export async function main(args=process.argv.slice(2)){
 const [cmd,...rest]=args,home=homedir(),state=join(home,'.local/state/dotfiles/devices');
 if(!cmd||cmd==='help'){console.log('devices list | sync | check ID | ssh ID | herdr ID | register NODE.json | forget ID | unlock\nSource: self-hosted Infisical /devices; keys stay in ~/.ssh/id_ed25519_devices.');return;}
 if(cmd==='unlock'){
  const lock=join(state,'lock'),pid=reclaimStaleLock(lock);console.log(`removed stale lock owned by dead process ${pid}`);return;
 }
 if(!['list','sync','check','ssh','herdr','register','forget'].includes(cmd))throw Error('unknown command');
 mkdirSync(state,{recursive:true,mode:0o700});const lock=join(state,'lock');let held=true;
 try{mkdirSync(lock);}catch(e){if(errnoCode(e)!=='EEXIST')throw e;const pid=reclaimStaleLock(lock);console.error(`recovered stale devices lock from dead process ${pid}`);mkdirSync(lock);}
 writeFileSync(join(lock,'pid'),String(process.pid));
 try{
  const nodes=readRegistry();
  if(cmd==='list'){console.log(JSON.stringify(nodes,null,2));return;}
  if(cmd==='register'){
   if(rest.length!==1)throw Error('usage: devices register NODE.json');
   const n=validateNode(JSON.parse(readFileSync(rest[0],'utf8'))),old=nodes.find(x=>x.id===n.id);
   if(old&&old.instanceId.toLowerCase()!==n.instanceId.toLowerCase()&&old.hostKey===n.hostKey)throw Error('replacement instance must have its own host key');
   validateRegistry([...nodes.filter(x=>x.id!==n.id),n]);
   run(['infisical','secrets','set',`${secretName(n.id)}=${JSON.stringify(n)}`,...providerArgs(),'--type=shared']);
   const saved=readRegistry().find(x=>x.id===n.id);if(JSON.stringify(saved)!==JSON.stringify(n))throw Error('readback mismatch');
   console.log(`${n.id}: published to Infisical; run devices sync on clients`);return;
  }
  if(cmd==='forget'){
   if(rest.length!==1||!nodes.some(n=>n.id===rest[0]))throw Error('unknown device');
   run(['infisical','secrets','delete',secretName(rest[0]),...providerArgs()]);console.log('removed from Infisical; run devices sync on clients');return;
  }
  if(cmd==='sync'){
   if(rest.length)throw Error('sync takes no arguments');
   const result=sync(nodes,home,state);
   if(result.permanent.length)throw Error(`devices rejected or misconfigured: ${[...result.permanent,...result.transient].join('; ')}`);
   if(result.transient.length)throw new TransientDeviceError(`devices temporarily unreachable: ${result.transient.join('; ')}; retry on the next run`);
   return;
  }
  if(rest.length!==1)throw Error(`usage: devices ${cmd} ID`);
  const n=nodes.find(n=>n.id===rest[0]);if(!n)throw Error('unknown device');
  // Connecting never mutates profiles or probes unrelated endpoints.
  if(cmd==='ssh'||!isLocal(n)){assertSyncedTarget(n,home);check(n,home);if(cmd==='herdr')requireSession(n,home);}
  if(cmd==='check'){console.log(isLocal(n)?`${n.id}: verified local OS/user/instance; no SSH host-key probe`:`${n.id}: verified OS/user/instance and pinned SSH host key`);return;}
  const command=cmd==='herdr'&&isLocal(n)?['herdr','--session',n.session]:cmd==='ssh'?['ssh','-F',join(home,'.ssh/devices.conf'),`device-${n.id}`]:['herdr','--remote',`device-${n.id}`,'--session',n.session];
  // Do not hold the synchronization lock throughout an interactive session.
  rmSync(join(lock,'pid'));rmdirSync(lock);held=false;const p=Bun.spawn(command,{stdin:'inherit',stdout:'inherit',stderr:'inherit'});process.exitCode=await p.exited;
 }finally{if(held&&existsSync(lock)){rmSync(join(lock,'pid'));rmdirSync(lock);}}
}
if(import.meta.main)main().catch(e=>{
 console.error(String(e));
 process.exitCode=e instanceof TransientDeviceError?TRANSIENT_DEVICE_EXIT_CODE:1;
});
