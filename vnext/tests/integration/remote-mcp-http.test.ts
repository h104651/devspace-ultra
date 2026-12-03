import * as assert from 'assert';
import * as crypto from 'crypto';
import * as fs from 'fs';
import http from 'http';
import { GatewayServer } from '../../src/gateway/server';

export async function runRemoteMcpHttpTests(): Promise<{ passed: number; failed: number }> {
  let passed = 0;
  let failed = 0;

  const testDir = '.devspace-storage-test-mcp-http';
  if (fs.existsSync(testDir)) {
    fs.rmSync(testDir, { recursive: true, force: true });
  }

  let port = 0;
  const server = new GatewayServer({
    port: 0,
    host: '127.0.0.1',
    storageDir: testDir,
    masterSecret: 'test-secret',
    kaggleMockMode: true,
    kagglePollIntervalMs: 50
  });
  server.authManager.registerDevice('HTTP Test Device', 'windows', ['local:read', 'local:git_status'], 'http-test-dev');

  const makeMcpRequest = (path: string, body: any, token?: string, extraHeaders?: Record<string, string>): Promise<{ statusCode: number; body: any }> => {
    return new Promise((resolve, reject) => {
      const data = JSON.stringify(body);
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data).toString(),
        ...(extraHeaders || {})
      };
      if (token) {
        headers['Authorization'] = `Bearer ${token}`;
      }

      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: port || (server.httpServer.address() as any).port,
          path,
          method: 'POST',
          headers
        },
        (res) => {
          let responseBody = '';
          res.on('data', chunk => (responseBody += chunk));
          res.on('end', () => {
            try {
              resolve({ statusCode: res.statusCode || 200, body: JSON.parse(responseBody) });
            } catch {
              resolve({ statusCode: res.statusCode || 200, body: responseBody });
            }
          });
        }
      );

      req.on('error', reject);
      req.write(data);
      req.end();
    });
  };

  try {
    await server.start();

    const { token: clientToken } = server.authManager.registerClient('ChatGPT Remote Client', ['admin', 'kaggle:read', 'kaggle:submit', 'tasks:read', 'tasks:submit']);

    // Test 1: Anonymous request to /mcp rejected with 401
    const anonRes = await makeMcpRequest('/mcp', { method: 'tools/list' });
    assert.strictEqual(anonRes.statusCode, 401);
    assert.strictEqual(anonRes.body.error, 'AUTH_REQUIRED');
    passed++;

    // Test 2: Authenticated tools/list via Remote MCP
    const listRes = await makeMcpRequest('/mcp', { method: 'tools/list' }, clientToken);
    assert.strictEqual(listRes.statusCode, 200);
    assert.ok(listRes.body.result?.tools?.length >= 40);
    const toolNames = listRes.body.result.tools.map((t: any) => t.name);
    assert.ok(toolNames.includes('kaggle_run'));
    assert.ok(toolNames.includes('remote_task_submit'));
    assert.ok(toolNames.includes('remote_task_status'));
    assert.ok(toolNames.includes('task_inventory'));
    assert.ok(toolNames.includes('remote_task_wait'), 'Remote MCP must expose event-driven remote_task_wait');
    assert.ok(toolNames.includes('kaggle_workspace_get'));
    assert.ok(toolNames.includes('kaggle_workspace_file'));
    assert.ok(toolNames.includes('kaggle_workspace_continue'));
    passed++;

    const inventoryRead = await makeMcpRequest('/mcp', { method: 'tools/call', params: { name: 'task_inventory', arguments: {} } }, clientToken);
    assert.strictEqual(inventoryRead.statusCode, 200);
    const inventory = JSON.parse(inventoryRead.body.result.content[0].text);
    assert.strictEqual(inventory.snapshotComplete, true);
    assert.strictEqual(inventory.maintenanceAuthorized, false);
    const { token: limitedToken } = server.authManager.registerClient('Inventory denied fixture', ['mcp:access', 'tasks:read']);
    const deniedInventory = await makeMcpRequest('/mcp', { method: 'tools/call', params: { name: 'task_inventory', arguments: {} } }, limitedToken);
    assert.ok(deniedInventory.statusCode === 403 || deniedInventory.body.result?.isError === true);
    assert.ok(JSON.stringify(deniedInventory.body).includes('tasks:inventory'));
    passed++;

    // Test 3: Authenticated tools/call for remote_task_submit
    const callRes = await makeMcpRequest(
      '/mcp',
      {
        method: 'tools/call',
        params: {
          name: 'remote_task_submit',
          arguments: {
            backend: 'local',
            capability: 'local:git_status',
            payload: { workspace: process.cwd() }
          }
        }
      },
      clientToken
    );

    assert.strictEqual(callRes.statusCode, 200);
    const content = JSON.parse(callRes.body.result.content[0].text);
    assert.ok(content.taskId);
    assert.strictEqual(content.status, 'queued');
    passed++;

    // Test 4: remote_task_wait is bounded and resolves immediately once terminal.
    const timeoutWait = await makeMcpRequest(
      '/mcp',
      {
        method: 'tools/call',
        params: {
          name: 'remote_task_wait',
          arguments: { taskId: content.taskId, timeoutMs: 20 }
        }
      },
      clientToken
    );
    assert.strictEqual(timeoutWait.statusCode, 200);
    const timeoutWaitParsed = JSON.parse(timeoutWait.body.result.content[0].text);
    assert.strictEqual(timeoutWaitParsed.taskId, content.taskId);
    assert.strictEqual(timeoutWaitParsed.status, 'queued');
    assert.strictEqual(timeoutWaitParsed.timedOut, true);

    server.taskStore.completeTask(content.taskId, { waited: true });
    const terminalWait = await makeMcpRequest(
      '/mcp',
      {
        method: 'tools/call',
        params: {
          name: 'remote_task_wait',
          arguments: { taskId: content.taskId, timeoutMs: 100 }
        }
      },
      clientToken
    );
    assert.strictEqual(terminalWait.statusCode, 200);
    const terminalWaitParsed = JSON.parse(terminalWait.body.result.content[0].text);
    assert.strictEqual(terminalWaitParsed.status, 'succeeded');
    assert.strictEqual(terminalWaitParsed.timedOut, false);
    assert.deepStrictEqual(terminalWaitParsed.result, { waited: true });
    passed++;

    // Test 5: Authenticated tools/call for kaggle_run
    const kaggleCall = await makeMcpRequest(
      '/api/mcp/v1',
      {
        method: 'tools/call',
        params: {
          name: 'kaggle_run',
          arguments: {
            kernelSlug: 'test-mcp-kernel',
            title: 'Test MCP Kernel',
            code: 'print("MCP Hello")'
          }
        }
      },
      clientToken
    );

    assert.strictEqual(kaggleCall.statusCode, 200);
    const kaggleResult = JSON.parse(kaggleCall.body.result.content[0].text);
    assert.ok(kaggleResult.taskId);
    assert.strictEqual(kaggleResult.status, 'running');
    passed++;

    // Test 6: Server discover exposes version 2.1.0 and full tools list
    const discoverRes = await makeMcpRequest(
      '/mcp',
      {
        jsonrpc: '2.0',
        id: 10,
        method: 'server/discover',
        params: {
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientCapabilities': { tools: {} }
          }
        }
      },
      clientToken,
      { 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'server/discover' }
    );

    assert.strictEqual(discoverRes.statusCode, 200);
    assert.strictEqual(discoverRes.body.result._meta['io.modelcontextprotocol/serverInfo'].version, '2.1.0');
    assert.strictEqual(discoverRes.body.result.ttlMs, 0);
    assert.ok(Array.isArray(discoverRes.body.result.tools));
    const discToolNames = discoverRes.body.result.tools.map((t: any) => t.name);
    assert.ok(discToolNames.includes('remote_task_wait'));
    assert.ok(discToolNames.includes('kaggle_workspace_get'));
    assert.ok(discToolNames.includes('kaggle_workspace_file'));
    assert.ok(discToolNames.includes('kaggle_workspace_continue'));
    passed++;

    // Test 7: Authenticated tools/call for workspace tools dispatch correctly
    const kClient = (server.kaggleBackend.getClient() as any);
    if (kClient && typeof kClient.registerMockDataset === 'function') {
      const contextText = '# Astor TuneUp Context Header\n';
      const contextSha = crypto.createHash('sha256').update(contextText).digest('hex');
      const mockManifest = {
        name: 'Astor TuneUp',
        slug: 'astor-tuneup-project',
        owner: 'testuser',
        version: 1,
        type: 'workspace',
        entrypoint: 'experiments/gate2c_9a_mining.py',
        runnerKernelRef: 'testuser/astor-tuneup-thin-runner',
        files: {
          'PROJECT_CONTEXT.md': { size: Buffer.byteLength(contextText), sha256: contextSha }
        }
      };
      kClient.registerMockDataset('testuser', 'astor-tuneup-project', 1, {
        'devspace-project.json': JSON.stringify(mockManifest, null, 2),
        'PROJECT_CONTEXT.md': contextText
      });
    }

    const wsGetCall = await makeMcpRequest(
      '/mcp',
      {
        method: 'tools/call',
        params: {
          name: 'kaggle_workspace_get',
          arguments: { project: 'testuser/astor-tuneup-project' }
        }
      },
      clientToken
    );
    assert.strictEqual(wsGetCall.statusCode, 200);
    const wsGetParsed = JSON.parse(wsGetCall.body.result.content[0].text);
    assert.strictEqual(wsGetParsed.name, 'Astor TuneUp');
    passed++;

    const wsFileCall = await makeMcpRequest(
      '/mcp',
      {
        method: 'tools/call',
        params: {
          name: 'kaggle_workspace_file',
          arguments: { project: 'testuser/astor-tuneup-project', path: 'PROJECT_CONTEXT.md' }
        }
      },
      clientToken
    );
    assert.strictEqual(wsFileCall.statusCode, 200);
    const wsFileParsed = JSON.parse(wsFileCall.body.result.content[0].text);
    assert.strictEqual(wsFileParsed.path, 'PROJECT_CONTEXT.md');
    passed++;

    // Synthetic persisted tasks exercise the actual HTTP/MCP data and cancel
    // paths without opening the reserved Git mutation submission route.
    const genericScopes=['tasks:read','artifacts:read','tasks:submit','tasks:cancel','mcp:access'];
    const generic=server.authManager.registerClient('Git data generic fixture',genericScopes).token;
    const address=server.httpServer.address() as any;
    const request=async(route:string,token:string,method='GET')=>fetch('http://127.0.0.1:'+address.port+route,{
      method,headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
      ...(method==='POST'?{body:JSON.stringify({reason:'synthetic fixture'})}:{}),
      signal:AbortSignal.timeout(5000)
    });
    for(const cap of ['local:git_read','local:git_write','local:git_network']) {
      const scope=cap.replace('local:git_','local:git:');
      const allowed=server.authManager.registerClient('Git explicit scope fixture',[...genericScopes,scope]).token;
      const task=server.taskStore.createTask({backend:'local',capability:cap,targetDeviceId:'http-test-dev',payload:{projectId:'synthetic'}});
      const artifact=server.artifactStore.saveArtifact(task.taskId,'fixture.bin',Buffer.from('synthetic'),'binary','application/octet-stream');
      for(const route of ['/api/tasks/'+task.taskId,'/api/tasks/'+task.taskId+'/logs','/api/tasks/'+task.taskId+'/artifacts','/api/artifacts/'+artifact.id]) {
        const denied=await request(route,generic);assert.strictEqual(denied.status,403,cap+' generic '+route);await denied.text();
        const permitted=await request(route,allowed);assert.strictEqual(permitted.status,200,cap+' explicit '+route);await permitted.text();
      }
      const waitCall=(token:string)=>makeMcpRequest('/mcp',{method:'tools/call',params:{name:'remote_task_wait',arguments:{taskId:task.taskId,timeoutMs:0}}},token);
      const deniedWait=await waitCall(generic);
      assert.ok(deniedWait.statusCode===403||deniedWait.body?.result?.isError===true||deniedWait.body?.error,'generic wait must be denied');
      const allowedWait=await waitCall(allowed);
      assert.strictEqual(allowedWait.statusCode,200);
      assert.notStrictEqual(allowedWait.body?.result?.isError,true);
      assert.strictEqual(JSON.parse(allowedWait.body.result.content[0].text).taskId,task.taskId);
      const deniedCancel=await request('/api/tasks/'+task.taskId+'/cancel',generic,'POST');
      assert.strictEqual(deniedCancel.status,403);await deniedCancel.text();
      assert.strictEqual(server.taskStore.getTask(task.taskId)?.status,'queued');
      const allowedCancel=await request('/api/tasks/'+task.taskId+'/cancel',allowed,'POST');
      assert.strictEqual(allowedCancel.status,200);await allowedCancel.text();
      assert.strictEqual(server.taskStore.getTask(task.taskId)?.status,'cancelled');
    }
    passed++;
  } catch (err: any) {
    console.error('Remote MCP HTTP test failed:', err);
    failed++;
  } finally {
    await server.stop();
    if (fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true, force: true });
    }
  }

  return { passed, failed };
}