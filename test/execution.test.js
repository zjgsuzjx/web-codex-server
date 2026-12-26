import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import path from 'node:path';
import {executionTarget,hostCommand,projectCwd,workerSpec} from '../server/codex/execution.ts';
import {CodexManager} from '../server/codex/codex.ts';
import {createStore} from '../server/db/store.ts';
const config={hostDataDir:'/srv/app/data',enableHostExecution:true,hostCodexScript:'/opt/codex.js',workerImage:'worker',workerMemory:384};
const user=(role,target='workspace')=>({id:'safe-id',username:'alice',role,settings:JSON.stringify({executionTarget:target})});
test('members and administrators cannot forge host mode; their workers have no host access',()=>{
  for(const role of ['user','admin']){
    assert.throws(()=>executionTarget(user(role,'server')),/超级管理员/);
    assert.throws(()=>workerSpec(config,user(role,'server')),/超级管理员/);
    assert.throws(()=>hostCommand(config,user(role),['bash']),/超级管理员/);
    const spec=workerSpec(config,user(role));assert.equal(spec.User,'1000:1000');assert.ok(!spec.HostConfig.Privileged);assert.ok(!spec.HostConfig.PidMode);
    assert.equal(spec.HostConfig.NetworkMode,'bridge');assert.ok(spec.HostConfig.ReadonlyRootfs);assert.deepEqual(spec.HostConfig.CapDrop,['ALL']);
    assert.ok(spec.HostConfig.Binds.every(x=>x.startsWith('/srv/app/data/users/alice/')));assert.ok(!JSON.stringify(spec).includes('docker.sock'));
  }
});
test('superadmin host root requires explicit server mode and deployment opt-in',()=>{
  assert.equal(workerSpec(config,user('superadmin')).User,'1000:1000');
  assert.throws(()=>workerSpec({...config,enableHostExecution:false},user('superadmin','server')),/尚未配置/);
  const spec=workerSpec(config,user('superadmin','server'));assert.equal(spec.User,'0:0');assert.equal(spec.HostConfig.Privileged,true);
  assert.equal(spec.HostConfig.PidMode,'host');assert.equal(spec.HostConfig.NetworkMode,'host');
  const cwd=projectCwd(config,user('superadmin','server'),'project');assert.equal(cwd,'/srv/app/data/users/alice/projects/project');
  const cmd=hostCommand(config,user('superadmin','server'),['/usr/bin/node','/opt/codex.js','app-server'],cwd);
  assert.ok(cmd.includes('--root'));assert.ok(cmd.includes('--wd=/proc/1/root'+cwd));assert.equal(cmd.at(-1),'app-server');
});
test('manager rechecks persisted roles instead of trusting stale or forged user objects',async()=>{
  const manager=new CodexManager({...config,resolveUser:()=>user('admin','server')},()=>{});
  await assert.rejects(manager.ensure(user('superadmin','server')),/超级管理员/);
  manager.config.resolveUser=()=>user('superadmin','server');manager.config.changingUsers=new Set(['safe-id']);
  await assert.rejects(manager.ensure(user('superadmin','server')),/权限正在更新/);
  assert.equal(manager.instances.size,0);
});
test('ownership repair mounts only that user and cannot enter the host',async()=>{
  const manager=new CodexManager(config,()=>{});let spec;
  manager.docker={async createContainer(value){spec=value;return {async start(){},async wait(){return {StatusCode:0};},async remove(){}};}};
  await manager.prepareHome(user('admin'),true);
  assert.equal(spec.HostConfig.NetworkMode,'none');assert.ok(!spec.HostConfig.Privileged);assert.ok(!spec.HostConfig.PidMode);
  assert.ok(spec.HostConfig.Binds.every(x=>x.startsWith('/srv/app/data/users/alice/')));assert.deepEqual(spec.HostConfig.CapAdd,['CHOWN','DAC_OVERRIDE','FOWNER']);
  assert.deepEqual(spec.HostConfig.CapDrop,['ALL']);assert.deepEqual(spec.HostConfig.SecurityOpt,['no-new-privileges:true']);
  assert.ok(spec.HostConfig.ReadonlyRootfs);assert.equal(spec.HostConfig.Memory,32*1024*1024);
  assert.deepEqual(spec.Cmd.slice(0, 4), ['/usr/bin/find', '-P', '/codex-home', '/own-projects']);
  assert.deepEqual(spec.Cmd.slice(-7), ['-execdir', '/usr/bin/chown', '--no-dereference', '1000:1000', '--', '{}', '+']);
  assert.ok(!spec.Cmd.includes('-R'));
  await manager.prepareHome(user('admin'));
  assert.equal(spec.HostConfig.Binds.length,1);
  assert.ok(!spec.Cmd.includes('/own-projects'));
});

test('worker startup preserves healthy ctime, repairs set-ID programs and leaves link targets alone',
  {skip: process.platform !== 'linux'}, async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sv-ownership-'));
    const home = path.join(dir, 'home'), project = path.join(dir, 'projects');
    const healthy = path.join(project, 'source.cs'), program = path.join(home, '-special file');
    const outside = path.join(dir, 'outside');
    const manager = new CodexManager(config, () => {});
    const uid = String(process.getuid()), gid = String(process.getgid());
    manager.docker = { async createContainer({Cmd}) {
      const [command, ...args] = Cmd.map((v, i) => {
        if (v === '/codex-home') return home;
        if (v === '/own-projects') return project;
        if (v === '1000:1000') return uid + ':' + gid;
        if (v === '1000') return Cmd[i - 1] === '-uid' ? uid : gid;
        return v;
      });
      return {async start(){await promisify(execFile)(command, args, {env:{PATH:'/usr/bin:/bin'}});},
        async wait(){return {StatusCode:0};},async remove(){}};
    }};
    const stamp = async file => (await fs.lstat(file,{bigint:true})).ctimeNs;
    try {
      await fs.mkdir(home); await fs.mkdir(project);
      for (const file of [healthy, program, outside]) await fs.writeFile(file,'sample');
      await fs.chmod(program,0o6755); await fs.chmod(outside,0o6755);
      await fs.symlink(outside,path.join(project,'link'));
      const initial = await stamp(healthy);
      await new Promise(resolve=>setTimeout(resolve,20));
      await manager.prepareHome(user('admin'),true);
      assert.equal(await stamp(healthy),initial);
      assert.equal((await fs.stat(program)).mode & 0o6000,0);
      assert.equal((await fs.stat(outside)).mode & 0o6000,0o6000);
      const repaired = await stamp(program);
      await new Promise(resolve=>setTimeout(resolve,20));
      await manager.prepareHome(user('admin'),true);
      assert.equal(await stamp(program),repaired);
      assert.equal(await stamp(healthy),initial);
    } finally { await fs.rm(dir,{recursive:true,force:true}); }
  });
test('legacy migration upgrades only the original administrator and never repeats',async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'sv-role-migration-'));let store;
  try{
    store=createStore(dir);store.run("DELETE FROM migrations WHERE name='superadmin-v1'");
    for(const [id,created] of [['owner',1],['invited-admin',2]])store.run('INSERT INTO users(id,username,password,role,created) VALUES(?,?,?,?,?)',id,id,'unused','admin',created);
    store.db.close();store=createStore(dir);assert.equal(store.user('owner').role,'superadmin');assert.equal(store.user('invited-admin').role,'admin');
    store.run("UPDATE users SET role='admin' WHERE id='owner'");store.db.close();store=createStore(dir);assert.equal(store.user('owner').role,'admin');
  }finally{store?.db.close();await fs.rm(dir,{recursive:true,force:true});}
});
