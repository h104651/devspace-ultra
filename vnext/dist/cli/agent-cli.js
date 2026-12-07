"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const client_1 = require("../local-agent/client");
const service_exit_codes_1 = require("../local-agent/service-exit-codes");
const dotenv_1 = __importDefault(require("dotenv"));
const path = __importStar(require("path"));
const fs = __importStar(require("fs"));
const os = __importStar(require("os"));
const crypto = __importStar(require("crypto"));
const child_process_1 = require("child_process");
function probeSelfCreationFileTime() {
    if (process.platform !== 'win32')
        return undefined;
    const root = process.env.SystemRoot || process.env.SYSTEMROOT || process.env.WINDIR;
    if (!root)
        throw new Error('SystemRoot missing');
    // Do not pass the device token, project configuration or IPC secrets to a
    // process-identity probe. Resolve the native helper from the current release.
    const runtimeKeys = new Set(['SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'TEMP', 'TMP', 'PATH', 'COMSPEC', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA']);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => runtimeKeys.has(key.toUpperCase())));
    const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
    const helper = path.resolve(__dirname, '../../dist/windows', `shutdown-watcher-${arch}.exe`);
    let out;
    if (fs.existsSync(helper)) {
        if (!fs.lstatSync(helper).isFile())
            throw new Error('Invalid native identity helper');
        // A present but failing helper is terminal; never silently fall back.
        out = (0, child_process_1.execFileSync)(helper, ['--probe-creation-filetime', String(process.pid)], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 15000 }).trim();
    }
    else {
        // Preserve the exact OS proof for legacy/direct CLI installations that
        // have not built the optional helper. This is not a PID/time heuristic.
        const powershell = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
        env.PSModulePath = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules');
        out = (0, child_process_1.execFileSync)(powershell, ['-NoProfile', '-NonInteractive', '-InputFormat', 'None', '-Command', `[System.Diagnostics.Process]::GetProcessById(${process.pid}).StartTime.ToFileTimeUtc().ToString()`], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 30000 }).trim();
    }
    if (!/^[1-9]\d{16,18}$/.test(out)) {
        throw new Error('Invalid self creationFileTime');
    }
    return out;
}
function parseCliArgs(argv) {
    let projectsConfigArg;
    let envFileArg;
    let configDirArg;
    let nameArg;
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        const next = argv[i + 1];
        if ((arg === '--projects-config' || arg === '--config') && next) {
            projectsConfigArg = next;
            i++;
        }
        else if (arg === '--env-file' && next) {
            envFileArg = next;
            i++;
        }
        else if (arg === '--config-dir' && next) {
            configDirArg = next;
            i++;
        }
        else if (arg === '--name' && next) {
            nameArg = next;
            i++;
        }
    }
    return { projectsConfigArg, envFileArg, configDirArg, nameArg };
}
function resolveFileInConfigDir(filePath, configDir) {
    if (path.isAbsolute(filePath))
        return path.resolve(filePath);
    if (configDir) {
        const inConfig = path.resolve(configDir, filePath);
        if (fs.existsSync(inConfig))
            return inConfig;
    }
    return path.resolve(filePath);
}
async function main() {
    const { projectsConfigArg, envFileArg, configDirArg, nameArg } = parseCliArgs(process.argv.slice(2));
    const configDir = (configDirArg || process.env.DEVSPACE_CONFIG_DIR)
        ? path.resolve(configDirArg || process.env.DEVSPACE_CONFIG_DIR)
        : undefined;
    const explicitEnvFile = envFileArg || process.env.DEVSPACE_ENV_FILE;
    const envPath = explicitEnvFile
        ? path.resolve(explicitEnvFile)
        : (configDir ? path.join(configDir, '.env') : undefined);
    if (envPath) {
        if (!fs.existsSync(envPath)) {
            console.error(`[AGENT][CONFIG_ERROR] Specified env file does not exist: ${envPath}`);
            process.exit(service_exit_codes_1.AGENT_EXIT_CODES.CONFIG_ERROR);
        }
    }
    // Parse without populating process.env; apply the same allowlist to direct and supervised startup.
    const filePath = envPath || path.resolve('.env');
    const fileEnv = fs.existsSync(filePath) ? dotenv_1.default.parse(fs.readFileSync(filePath)) : {};
    const sanitized = (0, service_exit_codes_1.buildSanitizedAgentEnv)(process.env, fileEnv);
    for (const key of Object.keys(process.env))
        delete process.env[key];
    Object.assign(process.env, sanitized.env);
    if (sanitized.strippedSensitiveKeys.length > 0) {
        console.warn(`[AGENT][SECURITY] Stripped unnecessary sensitive env vars from worker environment: ${sanitized.strippedSensitiveKeys.join(', ')}`);
    }
    const gatewayUrl = process.env.GATEWAY_URL || 'ws://localhost:4000/ws/agent';
    const deviceId = process.env.AGENT_ID?.trim();
    const token = process.env.AGENT_TOKEN?.trim();
    delete process.env.AGENT_TOKEN; // Keep the device credential in client memory, not inherited subprocess env.
    const agentName = (nameArg || process.env.AGENT_NAME)?.trim() || undefined;
    const allowRawShell = process.env.ALLOW_RAW_SHELL === 'true';
    let projectsConfigFile = projectsConfigArg || process.env.LOCAL_PROJECTS_CONFIG || process.env.PROJECTS_CONFIG;
    if (projectsConfigFile) {
        projectsConfigFile = resolveFileInConfigDir(projectsConfigFile, configDir);
    }
    else {
        const defaultInConfig = configDir ? path.join(configDir, 'projects.json') : undefined;
        if (defaultInConfig && fs.existsSync(defaultInConfig)) {
            projectsConfigFile = defaultInConfig;
        }
        else if (fs.existsSync(path.resolve('projects.json'))) {
            projectsConfigFile = path.resolve('projects.json');
        }
    }
    const allowedWorkspaces = process.env.ALLOWED_WORKSPACES
        ? process.env.ALLOWED_WORKSPACES.split(',').map(s => s.trim())
        : (projectsConfigFile ? undefined : [process.cwd()]);
    if (!deviceId || !token) {
        console.error('[AGENT][CONFIG_ERROR] AGENT_ID and AGENT_TOKEN must be specified in .env or environment variables');
        process.exit(service_exit_codes_1.AGENT_EXIT_CODES.CONFIG_ERROR);
    }
    let isTerminating = false;
    let agent;
    let lockPath = '';
    let lockOwner = '';
    let retainLock = false;
    const recoveryArgIndex = process.argv.indexOf('--supervised-recovery-delay-ms', 2);
    const supervised = recoveryArgIndex >= 0;
    const recoveryMode = process.argv.includes('--recovery-mode');
    const initialDelay = supervised ? Number(process.argv[recoveryArgIndex + 1]) : 0;
    if ((supervised || recoveryMode) && (!process.connected || !Number.isInteger(initialDelay) || initialDelay < 0 || initialDelay > 300_000)) {
        console.error('[AGENT][CONFIG_ERROR] Invalid supervised recovery startup');
        process.exit(service_exit_codes_1.AGENT_EXIT_CODES.CONFIG_ERROR);
    }
    let recoveryAuthorization;
    let daemonInstanceId;
    let bootEpochFingerprint;
    if (supervised) {
        const context = await new Promise((resolve, reject) => {
            if (!process.connected || typeof process.send !== 'function') {
                reject(new Error('IPC not connected'));
                return;
            }
            const timeoutMs = recoveryMode ? 15_000 : 1500;
            const timer = setTimeout(() => {
                process.removeListener('message', onMsg);
                if (recoveryMode)
                    reject(new Error('Timed out waiting for RECOVERY_AUTHORIZATION'));
                else
                    resolve({});
            }, timeoutMs);
            const onMsg = (msg) => {
                if (!msg || typeof msg !== 'object')
                    return;
                if (recoveryMode && msg.type === 'RECOVERY_AUTHORIZATION') {
                    if (!msg.recoveryAuthorization || typeof msg.recoveryAuthorization.recoveryTicket !== 'string') {
                        clearTimeout(timer);
                        process.removeListener('message', onMsg);
                        reject(new Error('Invalid RECOVERY_AUTHORIZATION payload'));
                        return;
                    }
                    clearTimeout(timer);
                    process.removeListener('message', onMsg);
                    resolve({
                        recoveryAuthorization: msg.recoveryAuthorization,
                        daemonInstanceId: typeof msg.daemonInstanceId === 'string' ? msg.daemonInstanceId : undefined,
                        bootEpochFingerprint: typeof msg.bootEpochFingerprint === 'string' ? msg.bootEpochFingerprint : undefined
                    });
                }
                else if (!recoveryMode && msg.type === 'SUPERVISOR_CONTEXT') {
                    clearTimeout(timer);
                    process.removeListener('message', onMsg);
                    resolve({
                        daemonInstanceId: typeof msg.daemonInstanceId === 'string' ? msg.daemonInstanceId : undefined,
                        bootEpochFingerprint: typeof msg.bootEpochFingerprint === 'string' ? msg.bootEpochFingerprint : undefined
                    });
                }
            };
            process.on('message', onMsg);
            try {
                process.send({ type: 'WORKER_READY_FOR_CONTEXT', pid: process.pid, deviceId, recoveryMode }, () => { });
            }
            catch { }
        }).catch((err) => {
            console.error('[AGENT][CONFIG_ERROR] Failed to receive supervisor authorization:', (0, service_exit_codes_1.redactSensitiveLogLine)(err?.message || String(err)));
            process.exit(service_exit_codes_1.AGENT_EXIT_CODES.CONFIG_ERROR);
        });
        recoveryAuthorization = context.recoveryAuthorization;
        daemonInstanceId = context.daemonInstanceId;
        bootEpochFingerprint = context.bootEpochFingerprint;
    }
    const renewRecoveryTicket = recoveryMode
        ? (currentEpoch) => new Promise((resolve) => {
            if (!process.connected || typeof process.send !== 'function')
                return resolve(undefined);
            const requestId = crypto.randomUUID();
            const finish = (val) => {
                clearTimeout(timer);
                process.removeListener('message', onResponse);
                resolve(val);
            };
            const onResponse = (msg) => {
                if (msg?.type !== 'RECOVERY_TICKET_RENEW_RESULT' || msg.requestId !== requestId)
                    return;
                if (msg.ok && typeof msg.recoveryTicket === 'string' && Number.isSafeInteger(msg.recoveryEpoch) &&
                    typeof msg.recoveryNonce === 'string' && Number.isSafeInteger(msg.expiresAt)) {
                    finish({
                        recoveryTicket: msg.recoveryTicket,
                        recoveryEpoch: msg.recoveryEpoch,
                        recoveryNonce: msg.recoveryNonce,
                        expiresAt: msg.expiresAt
                    });
                }
                else {
                    finish(undefined);
                }
            };
            const timer = setTimeout(() => finish(undefined), 30_000);
            process.on('message', onResponse);
            try {
                process.send({ type: 'RECOVERY_TICKET_RENEW', requestId, pid: process.pid, deviceId, currentEpoch }, (err) => {
                    if (err)
                        finish(undefined);
                });
            }
            catch {
                finish(undefined);
            }
        })
        : undefined;
    const notifyRecoveryRegistered = recoveryMode
        ? (info) => new Promise((resolve) => {
            if (!process.connected || typeof process.send !== 'function')
                return resolve(false);
            const requestId = crypto.randomUUID();
            const finish = (ok) => {
                clearTimeout(timer);
                process.removeListener('message', onResponse);
                resolve(ok);
            };
            const onResponse = (msg) => {
                if (msg?.type !== 'RECOVERY_JOURNAL_COMMITTED' || msg.requestId !== requestId)
                    return;
                finish(msg.committed === true);
            };
            const timer = setTimeout(() => finish(false), 25_000);
            process.on('message', onResponse);
            try {
                process.send({
                    type: 'RECOVERY_SESSION_REGISTERED',
                    requestId,
                    pid: process.pid,
                    deviceId,
                    sessionId: info.sessionId,
                    recoveryEpoch: info.recoveryEpoch
                }, (err) => {
                    if (err)
                        finish(false);
                });
            }
            catch {
                finish(false);
            }
        })
        : undefined;
    const reserveRecovery = (stable) => new Promise((resolve) => {
        if (!process.connected || typeof process.send !== 'function')
            return resolve(undefined);
        const requestId = crypto.randomUUID();
        const finish = (reservation) => {
            clearTimeout(timer);
            process.removeListener('message', onResponse);
            resolve(reservation);
        };
        const onResponse = (msg) => {
            if (msg?.type !== 'SESSION_RECOVERY_RESULT' || msg.requestId !== requestId)
                return;
            const count = msg.count;
            const delay = msg.delay;
            finish(Number.isInteger(count) && count >= 1 && count <= 3 && delay === [60_000, 120_000, 300_000][count - 1] ? { count, delay } : undefined);
        };
        const timer = setTimeout(() => finish(undefined), 25_000);
        process.on('message', onResponse);
        try {
            process.send({ type: 'SESSION_RECOVERY_RESERVE', requestId, pid: process.pid, deviceId, stable }, err => {
                if (err)
                    finish(undefined);
            });
        }
        catch {
            finish(undefined);
        }
    });
    const defaultShutdownTimeoutMs = Math.min(30000, Math.max(500, Number(process.env.DEVSPACE_SHUTDOWN_TIMEOUT_MS) || 10000));
    const performShutdown = async (reason, options) => {
        if (isTerminating)
            return;
        isTerminating = true;
        const timeoutMs = Math.min(30000, Math.max(500, options?.timeoutMs ?? defaultShutdownTimeoutMs));
        console.log(`\n[AGENT] Received ${reason}, stopping agent gracefully (timeout=${timeoutMs}ms)...`);
        try {
            await agent.stop({ timeoutMs });
        }
        catch (err) {
            retainLock = true;
            console.error('[AGENT] Error during shutdown:', (0, service_exit_codes_1.redactSensitiveLogLine)(err?.message || String(err)));
        }
        const remaining = agent.getInFlightTasks();
        if (retainLock || remaining.length > 0) {
            retainLock = true;
            const mutationCount = remaining.filter(t => t.isMutation).length;
            const taskSummary = remaining.map(t => `${t.taskId}(${t.capability}${t.isMutation ? ':mutation' : ''})`).join(', ');
            console.error(`[AGENT][SHUTDOWN_TIMEOUT] Timed out waiting for ${remaining.length} in-flight task(s) (mutations=${mutationCount}): ${taskSummary}. Preserving lock for manual audit: ${lockPath}`);
            process.exit(service_exit_codes_1.AGENT_EXIT_CODES.SHUTDOWN_TIMEOUT);
        }
        console.log('[AGENT] Agent stopped cleanly.');
        process.exit(options?.exitCodeOnClean ?? service_exit_codes_1.AGENT_EXIT_CODES.CLEAN);
    };
    try {
        agent = new client_1.LocalAgentClient({
            gatewayUrl,
            deviceId,
            token,
            name: agentName,
            projectsConfigFile: projectsConfigFile ? path.resolve(projectsConfigFile) : undefined,
            allowedWorkspaces,
            allowRawShell,
            reserveFenceRecovery: supervised ? reserveRecovery : undefined,
            recoveryAuthorization,
            renewRecoveryTicket,
            onRecoveryRegistered: notifyRecoveryRegistered,
            onConnectionHealth: state => {
                if (typeof process.send === 'function' && process.connected) {
                    try {
                        process.send({ type: 'AGENT_CONNECTION_HEALTH', pid: process.pid, deviceId, state }, () => { });
                    }
                    catch { }
                }
            },
            // Production CLI remains blocked until an independently verified execution identity is available.
            hostExecutionBlocked: true,
            onPolicyRejected: (policyReason) => {
                void performShutdown(`gateway policy rejection (${(0, service_exit_codes_1.redactSensitiveLogLine)(policyReason)})`, {
                    timeoutMs: 3000,
                    exitCodeOnClean: service_exit_codes_1.AGENT_EXIT_CODES.POLICY_REJECTED
                });
            }
        });
    }
    catch (err) {
        console.error('[AGENT][CONFIG_ERROR] Failed to initialize agent configuration:', (0, service_exit_codes_1.redactSensitiveLogLine)(err?.message || String(err)));
        process.exit(service_exit_codes_1.AGENT_EXIT_CODES.CONFIG_ERROR);
    }
    console.log('====================================================');
    console.log('       DevSpace Ultra - Local Outbound Agent        ');
    console.log('====================================================');
    console.log(`Gateway URL        : ${gatewayUrl}`);
    console.log(`Device ID          : ${deviceId}`);
    console.log(`Device Name        : ${agentName || `Local-Agent-${os.hostname()} (default)`}`);
    if (configDir) {
        console.log(`Config Directory   : ${configDir}`);
    }
    if (projectsConfigFile) {
        console.log(`Projects Config    : ${projectsConfigFile}`);
    }
    if (allowedWorkspaces) {
        console.log(`Legacy Workspaces  : ${allowedWorkspaces.join(', ')}`);
    }
    console.log(`Allow Raw Shell    : ${allowRawShell}`);
    console.log('----------------------------------------------------');
    // Per-user, per-device exclusive CLI ownership. A crashed process may leave
    // the lock; never auto-take over an unverified executor or child process.
    const lockDir = process.env.DEVSPACE_AGENT_LOCK_DIR
        ? path.resolve(process.env.DEVSPACE_AGENT_LOCK_DIR)
        : path.join(os.homedir(), '.devspace-ultra', 'agent-locks');
    fs.mkdirSync(lockDir, { recursive: true, mode: 0o700 });
    const lockName = crypto.createHash('sha256').update(deviceId.toLowerCase()).digest('hex');
    lockPath = path.join(lockDir, `${lockName}.lock`);
    const lockNonce = crypto.randomUUID();
    let creationFileTime;
    try {
        creationFileTime = probeSelfCreationFileTime();
    }
    catch (err) {
        console.error('[AGENT][CONFIG_ERROR] Unable to verify process creationFileTime:', (0, service_exit_codes_1.redactSensitiveLogLine)(err?.message || String(err)));
        process.exit(service_exit_codes_1.AGENT_EXIT_CODES.CONFIG_ERROR);
    }
    lockOwner = JSON.stringify({
        schemaVersion: 2,
        pid: process.pid,
        deviceId,
        startedAt: Date.now(),
        nonce: lockNonce,
        ...(creationFileTime ? { creationFileTime } : {}),
        ...(bootEpochFingerprint ? { bootEpochFingerprint } : {}),
        ...(daemonInstanceId ? { daemonInstanceId } : {})
    });
    try {
        const fd = fs.openSync(lockPath, 'wx', 0o600);
        try {
            fs.writeFileSync(fd, lockOwner);
        }
        finally {
            fs.closeSync(fd);
        }
    }
    catch (err) {
        if (err?.code === 'EEXIST') {
            console.error(`[AGENT][LOCK_CONFLICT] Agent lock already exists: ${lockPath}. Verify the previous agent AND its child processes have stopped and reconcile uncertain tasks before manual lock recovery.`);
            process.exit(service_exit_codes_1.AGENT_EXIT_CODES.LOCK_CONFLICT);
        }
        throw err;
    }
    process.once('exit', () => {
        if (retainLock || agent.hasInFlightTasks())
            return;
        try {
            if (fs.readFileSync(lockPath, 'utf8') === lockOwner)
                fs.unlinkSync(lockPath);
        }
        catch { /* Leave an unverifiable lock intact. */ }
    });
    agent.start(initialDelay);
    console.log(`[AGENT] Lock acquired: ${lockPath} (pid=${process.pid})`);
    console.log('[AGENT] Local Agent started; awaiting gateway registration.');
    try {
        if (typeof process.send === 'function') {
            process.send({
                type: 'AGENT_STARTED',
                pid: process.pid,
                deviceId,
                lockPath,
                nonce: lockNonce,
                ...(creationFileTime ? { creationFileTime } : {})
            });
        }
    }
    catch { }
    process.on('SIGINT', () => { void performShutdown('SIGINT'); });
    process.on('SIGTERM', () => { void performShutdown('SIGTERM'); });
    if (typeof process.send === 'function') {
        process.on('disconnect', () => { void performShutdown('SUPERVISOR_DISCONNECTED'); });
        if (!process.connected)
            void performShutdown('SUPERVISOR_DISCONNECTED');
    }
    process.on('message', (msg) => {
        if (msg && typeof msg === 'object' && msg.type === 'SHUTDOWN') {
            const requestedTimeout = typeof msg.timeoutMs === 'number' ? msg.timeoutMs : undefined;
            void performShutdown('IPC SHUTDOWN', { timeoutMs: requestedTimeout });
        }
    });
}
main().catch((err) => {
    console.error('Fatal error starting Agent:', (0, service_exit_codes_1.redactSensitiveLogLine)(err?.message || String(err)));
    process.exit(service_exit_codes_1.AGENT_EXIT_CODES.TRANSIENT_FAILURE);
});
