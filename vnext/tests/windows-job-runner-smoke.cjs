// Compiled TS -> native runtime integration using only disposable fixture data.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TaskExecutor } = require('../dist/local-agent/task-executor');
const { LocalAgentClient } = require('../dist/local-agent/client');
const { TaskStore } = require('../dist/storage/task-store');

const sleep = ms => new Promise(r => setTimeout(r, ms));
function dead(pid) {
  try { process.kill(pid, 0); return false; }
  catch (e) { if (e.code !== 'ESRCH') throw e; return true; }
}
async function waitMarker(file) {
  const until = Date.now() + 5000;
  while (Date.now() < until) {
    try {
      const pids = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (Number.isInteger(pids.parent) && Number.isInteger(pids.child)) return pids;
    } catch {}
    await sleep(25);
  }
  throw new Error('Fixture child never became ready');
}
// Exercise the actual heartbeat sender so the simulated Gateway ACK has a
// messageId the Agent is waiting for. Never bypass ACK correlation.
async function nextHeartbeat(agent, sent) {
  const start = sent.length;
  agent.startHeartbeat();
  try {
    const until = Date.now() + 5000;
    while (Date.now() < until) {
      const heartbeat = sent.slice(start).find(msg => msg.type === 'AGENT_HEARTBEAT');
      if (heartbeat) {
        assert.ok(agent.pendingHeartbeatIds.includes(heartbeat.messageId));
        return heartbeat;
      }
      await sleep(10);
    }
    throw new Error('Fixture did not send a correlated heartbeat');
  } finally {
    clearInterval(agent.heartbeatTimer);
    agent.heartbeatTimer = undefined;
  }
}
async function main() {
  assert.equal(process.platform, 'win32');
  const host = path.resolve(process.argv[2]);
  assert.ok(fs.existsSync(host));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsu~job smoke '));
  let stage = 'setup', primaryError, wireAgent, activeAbort;
  const pending = new Set();
  const track = promise => {
    pending.add(promise);
    promise.then(() => pending.delete(promise), () => pending.delete(promise));
    return promise;
  };
  try {
    const marker = path.join(root, 'pids.json');
    const native = process.execPath;
    const wrapper = path.join(root, 'fixture wrapper.cmd');
    fs.writeFileSync(wrapper, '@echo off\r\nif not "%~1"=="test argument" exit /b 19\r\necho contained-wrapper-ok\r\n');
    const tree = "const fs=require('node:fs');const cp=require('node:child_process');const child=cp.spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});fs.writeFileSync(process.argv[1],JSON.stringify({parent:process.pid,child:child.pid}));setInterval(()=>{},1000);";
    const profiles = {
      good: { executable: native, args: ['-e', 'console.log(JSON.stringify(process.argv.slice(1)))', 'with space', 'quote"and\\', ''], timeoutMs: 10000 },
      dotnetCheck: { executable: native, args: ['-e', 'console.log(JSON.stringify({hasDotnetRoot:Object.prototype.hasOwnProperty.call(process.env,"DOTNET_ROOT"),dotnetRoot:process.env.DOTNET_ROOT||null}))'], timeoutMs: 10000 },
      wrapper: { executable: wrapper, args: ['test argument'], timeoutMs: 10000 },
      fail: { executable: native, args: ['-e', 'process.exit(9)'], timeoutMs: 10000 },
      deadline: { executable: native, args: ['-e', tree, marker], timeoutMs: 6000 },
      cancel: { executable: native, args: ['-e', tree, marker], timeoutMs: 30000 }
    };
    const projects = [{ projectId:'fixture', root, permissions:{read:true,test:true,hostExecution:true}, commands:{test:profiles} }];
    const executor = new TaskExecutor({ projects, windowsJobRunnerPath:host });
    const task = runnerId => ({ capability:'local:run_tests', payload:{projectId:'fixture',runnerId} });
    const run = (id, signal) => track(executor.executeTask(task(id), () => {}, signal));
    stage = 'native arguments / wrapper / exit';
    const result = await run('good');
    assert.deepEqual(JSON.parse(result.stdout.trim()), ['with space', 'quote"and\\', '']);
    const prevDotnetRoot = process.env.DOTNET_ROOT;
    const expectedDotnetRoot = prevDotnetRoot || path.join(root, 'synthetic-dotnet-root');
    if (!prevDotnetRoot) process.env.DOTNET_ROOT = expectedDotnetRoot;
    try {
      const runnerDotnet = JSON.parse((await run('dotnetCheck')).stdout.trim());
      // Successful native launch proves the configured CLR host can start.
      // The child itself must never receive the host-only runtime locator.
      assert.deepEqual(runnerDotnet, { hasDotnetRoot: false, dotnetRoot: null },
        'Job Object child must not inherit host DOTNET_ROOT');
      console.log('DOTNET_ROOT_JOB_CHILD_NON_LEAKAGE PASS', process.arch);
    } finally {
      if (prevDotnetRoot === undefined) delete process.env.DOTNET_ROOT;
      else process.env.DOTNET_ROOT = prevDotnetRoot;
    }
    assert.match((await run('wrapper')).stdout,/contained-wrapper-ok/);
    await assert.rejects(() => run('fail'), /Process failed/);
    stage = 'native deadline';
    const deadline = run('deadline');
    // Attach the rejection expectation immediately; do not leave unhandled promise.
    const deadlineCheck = track(assert.rejects(deadline,/LOCAL_PROCESS_TIMEOUT/));
    const timed = await waitMarker(marker);
    await deadlineCheck;
    assert.ok(dead(timed.parent) && dead(timed.child), 'Deadline must drain parent and child');
    fs.rmSync(marker);
    stage = 'native cancellation';
    const abort = activeAbort = new AbortController();
    const cancelled = run('cancel', abort.signal);
    const cancelCheck = track(assert.rejects(cancelled,/LOCAL_PROCESS_CANCELLED/));
    const pids = await waitMarker(marker);
    abort.abort();
    await cancelCheck;
    assert.ok(dead(pids.parent) && dead(pids.child), 'Cancel must drain parent and child');
    assert.equal(executor.isHostExecutionBlocked(), false);
    assert.equal((await run('good')).exitCode, 0);
    const blocked = new TaskExecutor({ projects, windowsJobRunnerPath:host, hostExecutionBlocked:true });
    await assert.rejects(() => blocked.executeTask(task('good'), () => {}), /LOCAL_EXECUTION_RUNTIME_BLOCKED/);
    // Native wire-boundary fixture: actual compiled Agent and Job Runner,
    // synthetic registered socket (no gateway network or production token).
    fs.rmSync(marker);
    stage = 'native wire admission / cancellation';
    const agent = wireAgent = new LocalAgentClient({ gatewayUrl:'ws://127.0.0.1:1/ws/agent',deviceId:'wire-fixture',token:'fixture-only',projects,windowsJobRunnerPath:host,heartbeatIntervalMs:25 });
    const store = new TaskStore(':memory:');
    const sent = [];
    const socket = { readyState:1, send: data => sent.push(JSON.parse(data)) };
    agent.ws = socket;
    agent.registeredSocket = socket;
    agent.registeredSessionId = 'wire-session';
    agent.isRunning = true;
    agent.executionPolicyFingerprint = agent.computeExecutionPolicyFingerprint();
    agent.executionPolicyRevision = 'a'.repeat(32);
    assert.equal(agent.currentExecutionPolicyRevision(),'a'.repeat(32));
    const wire = store.createTask({backend:'local',capability:'local:run_tests',targetDeviceId:'wire-fixture',payload:{projectId:'fixture',runnerId:'cancel'},metadata:{executionAdmission:{sessionId:'wire-session',policyRevision:'a'.repeat(32)}}});
    assert.ok(store.claimTaskById(wire.taskId,'wire-fixture',60000,'wire-session','a'.repeat(32)));
    // Go through the actual Agent assignment message handler, not the executor
    // API alone. Clone to model the JSON serialization boundary.
    agent.handleGatewayMessage({type:'TASK_ASSIGNED',task:JSON.parse(JSON.stringify(wire))},socket);
    const wirePids = await waitMarker(marker);
    const requestId = store.requestExecutionCancellation(wire.taskId,'wire-fixture','wire-session',wire.activeAttemptId);
    const pending = store.getPendingExecutionCancellation(wire.taskId,'wire-fixture','wire-session',wire.activeAttemptId);
    assert.ok(pending);
    stage = 'uncorrelated heartbeat cancellation rejection';
    const first = await nextHeartbeat(agent, sent);
    agent.handleGatewayMessage({type:'AGENT_HEARTBEAT_ACK',messageId:'not-a-pending-heartbeat',cancellations:[pending]},socket);
    await sleep(150);
    assert.ok(agent.pendingHeartbeatIds.includes(first.messageId), 'Uncorrelated ACK must not consume the actual heartbeat');
    assert.ok(!dead(wirePids.parent) && !dead(wirePids.child));
    assert.ok(!sent.some(msg=>msg.type==='TASK_CANCEL_CONFIRMED'));
    stage = 'wrong-attempt correlated cancellation rejection';
    agent.handleGatewayMessage({type:'AGENT_HEARTBEAT_ACK',messageId:first.messageId,cancellations:[{...pending,attemptId:'wrong-attempt'}]},socket);
    await sleep(150);
    assert.ok(!agent.pendingHeartbeatIds.includes(first.messageId), 'Correlated ACK must consume its heartbeat');
    assert.ok(!dead(wirePids.parent) && !dead(wirePids.child));
    assert.ok(!sent.some(msg=>msg.type==='TASK_CANCEL_CONFIRMED'));
    stage = 'correct-attempt correlated cancellation';
    const second = await nextHeartbeat(agent, sent);
    agent.handleGatewayMessage({type:'AGENT_HEARTBEAT_ACK',messageId:second.messageId,cancellations:[pending]},socket);
    const until = Date.now()+10000;
    while (!sent.some(msg=>msg.type==='TASK_CANCEL_CONFIRMED') && Date.now()<until) await sleep(25);
    const confirmed = sent.find(msg=>msg.type==='TASK_CANCEL_CONFIRMED');
    assert.ok(confirmed,'No native cancellation confirmation');
    assert.equal(confirmed.requestId,requestId);
    assert.equal(confirmed.attemptId,wire.activeAttemptId);
    assert.ok(dead(wirePids.parent) && dead(wirePids.child),'Confirmed wire cancellation requires dead parent and child');
    assert.ok(!sent.some(msg=>msg.type==='TASK_COMPLETE'||msg.type==='TASK_FAIL'));
    assert.equal(store.getTask(wire.taskId).status,'claimed','Request alone is not terminal');
    assert.ok(store.confirmExecutionCancellation(wire.taskId,'wire-fixture','wire-session',confirmed.attemptId,confirmed.requestId));
    assert.equal(store.getTask(wire.taskId).status,'cancelled');
    assert.equal(agent.hasInFlightTasks(),false);
    console.log('NATIVE_AGENT_CANCELLATION_WIRE_FIXTURE PASS',process.arch);
    console.log('Native runner integration PASS',process.arch);
  } catch (error) {
    primaryError = error;
    console.error('Native runner smoke failed at stage:', stage, error);
    throw error;
  } finally {
    // On assertion failure, drain only these disposable fixture jobs before
    // removing their working directory. Preserve the original assertion even
    // if cleanup also fails. Do not terminate arbitrary host processes.
    try {
      if (activeAbort) activeAbort.abort();
      if (wireAgent) {
        clearInterval(wireAgent.heartbeatTimer);
        wireAgent.heartbeatTimer = undefined;
        if (primaryError) {
          for (const control of wireAgent.executionCancels.values()) control.controller.abort();
        }
      }
      await Promise.allSettled([...pending]);
      const until = Date.now() + 20000;
      while (wireAgent?.hasInFlightTasks() && Date.now() < until) await sleep(50);
      assert.ok(!wireAgent?.hasInFlightTasks(), 'Fixture task drain uncertain; retain fixture directory');
      fs.rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:100});
    } catch (cleanupError) {
      console.error('Native runner smoke fixture cleanup failed:', cleanupError);
      if (primaryError) throw new AggregateError([primaryError, cleanupError], 'Smoke assertion and fixture cleanup both failed');
      throw cleanupError;
    }
  }
}
main().catch(e=>{console.error(e);process.exitCode=1});
