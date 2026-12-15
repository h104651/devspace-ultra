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
Object.defineProperty(exports, "__esModule", { value: true });
exports.GatewayDurableObject = void 0;
const sqlite_storage_adapter_1 = require("./sqlite-storage-adapter");
const r2_artifact_storage_1 = require("./r2-artifact-storage");
const r2_usage_guard_1 = require("./r2-usage-guard");
const http_client_1 = require("../kaggle/http-client");
const auth_manager_1 = require("../security/auth-manager");
const scope_checker_1 = require("../security/scope-checker");
const capabilities_1 = require("../local-agent/capabilities");
const kill_switch_1 = require("../security/kill-switch");
const rate_limiter_1 = require("../security/rate-limiter");
const audit_logger_1 = require("../security/audit-logger");
const task_store_1 = require("../storage/task-store");
const artifact_chunks_1 = require("../storage/artifact-chunks");
const artifact_transfer_coordinator_1 = require("../gateway/artifact-transfer-coordinator");
const artifact_transfer_protocol_1 = require("../gateway/artifact-transfer-protocol");
const large_artifact_receiver_1 = require("./large-artifact-receiver");
const large_artifact_publication_1 = require("./large-artifact-publication");
const large_artifact_coordinator_1 = require("../gateway/large-artifact-coordinator");
const large_artifact_protocol_1 = require("../gateway/large-artifact-protocol");
const large_artifact_manifest_1 = require("../storage/large-artifact-manifest");
const runner_inventory_1 = require("../local-agent/runner-inventory");
const artifact_store_1 = require("../storage/artifact-store");
const idempotency_store_1 = require("../storage/idempotency-store");
const task_router_1 = require("../gateway/task-router");
const backend_1 = require("../kaggle/backend");
const swarm_orchestrator_1 = require("../swarm/swarm-orchestrator");
const chat_swarm_compat_1 = require("../swarm/chat-swarm-compat");
const handlers_1 = require("../mcp/handlers");
const tools = __importStar(require("../mcp/tools"));
const reliability_tools_1 = require("../mcp/reliability-tools");
const oauth_manager_1 = require("../oauth/oauth-manager");
const task_1 = require("../types/task");
const connection_health_policy_1 = require("../gateway/connection-health-policy");
const recovery_authority_1 = require("../gateway/recovery-authority");
const protocol_1 = require("../mcp/protocol");
const DEFAULT_PUBLIC_BASE_URL = 'https://devspace-ultra-gateway.abdul-hsu.workers.dev';
const KAGGLE_POLLS_STORAGE_KEY = 'devspace:kaggle-polls:v1';
const DEFAULT_KAGGLE_POLL_MS = 15000;
const SWARM_EVENT_POLL_MS = 1500;
const SWARM_CHECKPOINT_WAIT_MS = 25000;
class GatewayDurableObject {
    ctx;
    env;
    storage;
    r2Storage;
    kaggleHttpClient;
    authManager;
    oauthManager;
    killSwitch;
    rateLimiter;
    auditLogger;
    taskStore;
    artifactStore;
    artifactTransfer;
    sqliteLargeReceiver;
    largeArtifactTransfer;
    idempotencyStore;
    kaggleBackend;
    swarmOrchestrator;
    chatSwarmCompat;
    taskRouter;
    mcpHandlers;
    activeSessions = new Map();
    // Durable authority is independent of residual WebSocket attachments.
    sessionAuthority = new Map();
    recoveryReservations = new Map();
    deviceGates = new Map();
    authorityPersistQueue = Promise.resolve();
    alarmQueue = Promise.resolve();
    inFlightRegistrations = new Map();
    lastRetentionCleanupAt;
    cleanupInFlight;
    retentionDeletingArtifactIds = new Set();
    watchdogDueAt;
    ready;
    baseUrl;
    constructor(ctx, env) {
        this.ctx = ctx;
        this.env = env;
        if (!env.MASTER_SECRET || env.MASTER_SECRET.length < 32) {
            throw new Error('MASTER_SECRET is required in Cloudflare and must be at least 32 characters; refusing ephemeral token signing keys');
        }
        this.baseUrl = (env.PUBLIC_BASE_URL || DEFAULT_PUBLIC_BASE_URL).replace(/\/+$/, '');
        this.storage = new sqlite_storage_adapter_1.CloudflareSqliteStorageAdapter(ctx.storage.sql);
        const r2Guard = new r2_usage_guard_1.R2UsageGuard(this.storage, {
            maxTotalStoredBytes: env.R2_MAX_TOTAL_BYTES ? Number(env.R2_MAX_TOTAL_BYTES) : undefined,
            maxSingleArtifactBytes: env.R2_MAX_OBJECT_BYTES ? Number(env.R2_MAX_OBJECT_BYTES) : undefined,
            maxLiveObjectCount: env.R2_MAX_OBJECT_COUNT ? Number(env.R2_MAX_OBJECT_COUNT) : undefined,
            maxClassAOperationsMonth: env.R2_MAX_CLASS_A_MONTH ? Number(env.R2_MAX_CLASS_A_MONTH) : undefined,
            maxClassBOperationsMonth: env.R2_MAX_CLASS_B_MONTH ? Number(env.R2_MAX_CLASS_B_MONTH) : undefined,
            retentionDays: env.R2_RETENTION_DAYS ? Number(env.R2_RETENTION_DAYS) : undefined
        });
        this.r2Storage = new r2_artifact_storage_1.CloudflareR2ArtifactStorage(env.ARTIFACTS_R2, r2Guard);
        let kaggleUser = env.KAGGLE_USERNAME;
        let kaggleKey = env.KAGGLE_KEY;
        if (env.KAGGLE_API_TOKEN && (!kaggleUser || !kaggleKey)) {
            try {
                const parsed = JSON.parse(env.KAGGLE_API_TOKEN);
                kaggleUser = parsed.username;
                kaggleKey = parsed.key;
            }
            catch { }
        }
        this.kaggleHttpClient = new http_client_1.CloudflareKaggleHttpClient({
            username: kaggleUser,
            key: kaggleKey,
            isMockMode: !kaggleUser || !kaggleKey
        });
        this.authManager = new auth_manager_1.AuthManager(env.MASTER_SECRET);
        this.oauthManager = new oauth_manager_1.OAuthManager(this.baseUrl, this.authManager, this.storage);
        this.killSwitch = new kill_switch_1.KillSwitch(this.storage);
        this.rateLimiter = new rate_limiter_1.RateLimiter();
        this.auditLogger = new audit_logger_1.AuditLogger(undefined, this.storage);
        this.taskStore = new task_store_1.TaskStore(undefined, 60000, this.storage);
        this.idempotencyStore = new idempotency_store_1.IdempotencyStore(undefined, 24 * 3600 * 1000, this.storage);
        this.chatSwarmCompat = new chat_swarm_compat_1.DurableChatSwarmCompat(ctx.storage);
        const persistArtifactPayload = async (meta, bytes) => {
            const pending = this.r2Storage.saveArtifactPayload(meta, bytes);
            if (typeof this.ctx.waitUntil === 'function')
                this.ctx.waitUntil(pending);
            await pending;
            await this.rearmUnifiedAlarm().catch(() => { });
        };
        this.artifactStore = new artifact_store_1.ArtifactStore(undefined, 50 * 1024 * 1024, this.storage, persistArtifactPayload, (meta, bytes) => this.r2Storage.saveVerifiedArtifactPayload(meta, bytes));
        if (env.STAGED_ARTIFACT_TRANSFER_ENABLED === 'true' && env.ARTIFACTS_R2) {
            this.artifactTransfer = new artifact_transfer_coordinator_1.ArtifactTransferCoordinator(this.taskStore, new artifact_chunks_1.SqliteArtifactChunkStore(ctx.storage.sql), this.artifactStore, identity => this.artifactSessionAllowed(identity));
            this.sqliteLargeReceiver = new large_artifact_receiver_1.SqliteLargeArtifactReceiver(ctx.storage.sql, () => r2Guard.getLimits().maxSingleArtifactBytes);
            const fixedLengthStream = (len) => {
                const Ctor = globalThis.FixedLengthStream;
                if (typeof Ctor === 'function')
                    return new Ctor(len);
                return new globalThis.TransformStream();
            };
            const publisher = typeof env.ARTIFACTS_R2.head === 'function'
                ? new large_artifact_publication_1.R2LargeArtifactPublisher(env.ARTIFACTS_R2, r2Guard, fixedLengthStream)
                : undefined;
            this.largeArtifactTransfer = new large_artifact_coordinator_1.LargeArtifactTransferCoordinator(this.taskStore, this.sqliteLargeReceiver, identity => this.largeArtifactSessionAllowed(identity), publisher, this.artifactStore, artifactId => this.storage.isArtifactR2CleanedSync(artifactId), artifactId => this.retentionDeletingArtifactIds.has(artifactId));
        }
        this.kaggleBackend = new backend_1.KaggleBackend(this.taskStore, this.artifactStore, this.kaggleHttpClient, undefined, DEFAULT_KAGGLE_POLL_MS, { schedule: (taskId, kernelSlug, delayMs) => this.scheduleKagglePoll(taskId, kernelSlug, delayMs) });
        this.swarmOrchestrator = new swarm_orchestrator_1.SwarmOrchestrator(this.taskStore);
        const connectionManagerFacade = {
            getConnectedAgents: (options) => {
                const sockets = this.ctx.getWebSockets ? this.ctx.getWebSockets() : [];
                const now = Date.now();
                return sockets.map((ws) => {
                    const att = (typeof ws.deserializeAttachment === 'function' ? ws.deserializeAttachment() : null) || {};
                    const deviceId = att.deviceId || 'unknown';
                    const lastHb = att.lastHeartbeatAt || 0;
                    return {
                        sessionId: att.sessionId || 'legacy',
                        deviceId,
                        name: att.name || deviceId,
                        platform: att.platform || 'windows',
                        capabilities: att.capabilities || [],
                        executionPolicyRevision: att.executionPolicyRevision,
                        supportsExecutionCancellation: att.supportsExecutionCancellation === true,
                        supportsAttemptFencing: att.supportsAttemptFencing === true,
                        supportsArtifactTransfer: !!this.artifactTransfer && att.supportsArtifactTransfer === true,
                        supportsLargeArtifactTransfer: !!this.largeArtifactTransfer && att.supportsLargeArtifactTransfer === true && att.largeArtifactProtocolVersion === large_artifact_manifest_1.LARGE_ARTIFACT_PROTOCOL_VERSION,
                        largeArtifactProtocolVersion: att.largeArtifactProtocolVersion,
                        supportsGitNetwork: att.supportsGitNetwork === true,
                        ...(att.runnerInventory ? { runnerInventory: att.runnerInventory } : {}),
                        connectedAt: att.connectedAt || now,
                        lastHeartbeatAt: lastHb,
                        socket: ws
                    };
                }).filter((a) => {
                    if (a.deviceId === 'unknown' || this.sessionAuthority.get(a.deviceId) !== a.sessionId)
                        return false;
                    if (a.socket.readyState !== undefined && a.socket.readyState !== 1)
                        return false;
                    if (this.killSwitch.isDeviceRevoked(a.deviceId) || this.authManager.getDevice(a.deviceId)?.status === 'revoked')
                        return false;
                    if (options?.healthyOnly && !(0, connection_health_policy_1.isSessionHealthy)(a, now))
                        return false;
                    return true;
                });
            }
        };
        this.taskRouter = new task_router_1.TaskRouter(this.taskStore, this.idempotencyStore, this.kaggleBackend, this.swarmOrchestrator, this.killSwitch, this.auditLogger, connectionManagerFacade, this.authManager, this.artifactTransfer && env.STAGED_TOOLCHAIN_RULES_JSON ? JSON.parse(env.STAGED_TOOLCHAIN_RULES_JSON) : undefined, env.STAGED_GIT_WRITE_RULES_JSON ? JSON.parse(env.STAGED_GIT_WRITE_RULES_JSON) : undefined, env.STAGED_GIT_NETWORK_RULES_JSON ? JSON.parse(env.STAGED_GIT_NETWORK_RULES_JSON) : undefined);
        this.taskRouter.setCloudLargeArtifactOnly(true);
        const gatewayFacade = {
            taskRouter: this.taskRouter,
            taskStore: this.taskStore,
            artifactStore: this.artifactStore,
            kaggleBackend: this.kaggleBackend,
            swarmOrchestrator: this.swarmOrchestrator,
            authManager: this.authManager,
            killSwitch: this.killSwitch,
            connectionManager: connectionManagerFacade
        };
        this.mcpHandlers = new handlers_1.McpHandlers(gatewayFacade);
        this.ready = this.initializeFromDurableStorage();
        if (typeof this.ctx.blockConcurrencyWhile === 'function') {
            this.ctx.blockConcurrencyWhile(() => this.ready);
        }
    }
    async initializeFromDurableStorage() {
        try {
            this.authManager.hydrateDevices(await this.storage.listDevices());
            this.authManager.hydrateClients(await this.storage.listClients());
        }
        catch (err) {
            console.error('Failed to hydrate auth devices/clients from storage:', err);
        }
        try {
            await this.killSwitch.hydrate();
        }
        catch (err) {
            console.error('Failed to hydrate durable kill switch state:', err);
        }
        try {
            const r2Guard = this.r2Storage.getGuard();
            if (r2Guard) {
                const existingLedger = await this.storage.getR2UsageAccounting();
                if (!existingLedger && this.env.ARTIFACTS_R2) {
                    if (this.storage.hasExistingR2History()) {
                        // Existing durable history without an accounting ledger means ledger loss, NOT first-time init.
                        r2Guard.markPersistenceUncertain();
                        console.error('[R2_GUARD] Existing R2 history found but r2_usage_accounting ledger is missing; failing closed.');
                    }
                    else {
                        await this.storage.saveR2UsageAccounting({ ...r2Guard.getState() });
                        await r2Guard.hydrate();
                    }
                }
                else {
                    await r2Guard.hydrate();
                }
            }
        }
        catch (err) {
            this.r2Storage.getGuard()?.markPersistenceUncertain();
            console.error('Failed to hydrate R2 usage guard; failing closed:', err);
        }
        try {
            this.taskStore.hydrate(await this.storage.listTasks());
            this.taskStore.recoverStaleTasks();
            // Only migrate tasks with verifiable prior claimant. Unassigned tasks remain quarantined.
            this.taskStore.migrateLegacyUnassignedTasks();
            this.kaggleBackend.reconcileDanglingTasks().catch(err => console.warn('[DO] Background Kaggle reconciliation warning:', err));
        }
        catch (err) {
            this.taskStore.blockLocalDispatch();
            console.error('Failed to hydrate durable task state; local dispatch blocked:', err);
        }
        try {
            this.artifactStore.hydrate(await this.storage.listArtifacts());
        }
        catch (err) {
            console.error('Failed to hydrate artifact metadata:', err);
        }
        try {
            if (typeof this.ctx.storage?.get !== 'function') {
                throw new Error('DURABLE_AUTHORITY_PERSISTENCE_UNAVAILABLE: ctx.storage.get is required');
            }
            const authority = await this.ctx.storage.get('agent-session-authority-v1');
            if (authority && typeof authority === 'object')
                this.sessionAuthority = new Map(Object.entries(authority));
            const reservations = await this.ctx.storage.get('agent-recovery-reservations-v1');
            if (reservations && typeof reservations === 'object') {
                this.recoveryReservations = new Map(Object.entries(reservations));
            }
            const deadline = await this.ctx.storage.get('agent-watchdog-deadline-v1');
            if (typeof deadline === 'number')
                this.watchdogDueAt = deadline;
        }
        catch (err) {
            console.error('Failed to hydrate durable session authority:', err);
            throw err;
        }
        try {
            await this.rearmKaggleAlarm();
        }
        catch (err) {
            console.error('Failed to rearm durable Kaggle poll alarm:', err);
        }
    }
    async readPendingKagglePolls() {
        if (typeof this.ctx.storage?.get !== 'function')
            return {};
        const stored = await this.ctx.storage.get(KAGGLE_POLLS_STORAGE_KEY);
        if (!stored)
            return {};
        if (typeof stored === 'string') {
            try {
                return JSON.parse(stored);
            }
            catch {
                return {};
            }
        }
        return stored;
    }
    async writePendingKagglePolls(polls) {
        if (typeof this.ctx.storage?.put !== 'function')
            return;
        await this.ctx.storage.put(KAGGLE_POLLS_STORAGE_KEY, polls);
    }
    async scheduleKagglePoll(taskId, kernelSlug, delayMs = DEFAULT_KAGGLE_POLL_MS) {
        if (typeof this.ctx.storage?.put !== 'function' || typeof this.ctx.storage?.setAlarm !== 'function')
            return;
        await this.withAlarmQueue(async () => {
            const polls = await this.readPendingKagglePolls();
            polls[taskId] = { taskId, kernelSlug, dueAt: Date.now() + Math.max(1000, delayMs) };
            await this.writePendingKagglePolls(polls);
            await this.rearmUnifiedAlarmLocked(polls, { minRetentionDelayMs: 60_000 });
        });
    }
    async rearmKaggleAlarm(polls) {
        await this.rearmUnifiedAlarm(polls);
    }
    async withAlarmQueue(fn) {
        const prev = this.alarmQueue;
        let release;
        const next = new Promise(resolve => { release = resolve; });
        this.alarmQueue = prev.then(() => next, () => next);
        await prev.catch(() => { });
        try {
            return await fn();
        }
        finally {
            release();
        }
    }
    async withAuthorityPersistLock(fn) {
        const prev = this.authorityPersistQueue;
        let release;
        const next = new Promise(resolve => { release = resolve; });
        this.authorityPersistQueue = prev.then(() => next, () => next);
        await prev.catch(() => { });
        try {
            return await fn();
        }
        finally {
            release();
        }
    }
    assertDurableStoragePut() {
        const put = this.ctx?.storage?.put;
        if (typeof put !== 'function') {
            throw new Error('DURABLE_AUTHORITY_PERSISTENCE_UNAVAILABLE: ctx.storage.put is required');
        }
        return put.bind(this.ctx.storage);
    }
    async persistSessionAuthority() {
        const put = this.assertDurableStoragePut();
        await put('agent-session-authority-v1', Object.fromEntries(this.sessionAuthority));
    }
    async persistRecoveryReservations() {
        const put = this.assertDurableStoragePut();
        await put('agent-recovery-reservations-v1', Object.fromEntries(this.recoveryReservations));
    }
    async persistRecoveryAndSessionAuthorityAtomic() {
        const put = this.assertDurableStoragePut();
        // Always invoke Cloudflare DurableObjectStorage atomic multi-key batch put(entries).
        // Never inspect function arity, never degrade to separate writes, and never silently succeed.
        const entries = {
            'agent-recovery-reservations-v1': Object.fromEntries(this.recoveryReservations),
            'agent-session-authority-v1': Object.fromEntries(this.sessionAuthority)
        };
        await put(entries);
    }
    async withDeviceGate(deviceId, fn) {
        const prev = this.deviceGates.get(deviceId) || Promise.resolve();
        let release;
        const next = new Promise(resolve => { release = resolve; });
        const chain = prev.then(() => next, () => next);
        this.deviceGates.set(deviceId, chain);
        await prev.catch(() => { });
        try {
            return await fn();
        }
        finally {
            release();
            if (this.deviceGates.get(deviceId) === chain) {
                this.deviceGates.delete(deviceId);
            }
        }
    }
    mergeLocalTasksSync(persisted) {
        this.taskStore.recoverStaleTasks();
        const merged = new Map();
        for (const t of persisted) {
            if (t?.taskId && t.backend === 'local')
                merged.set(t.taskId, t);
        }
        for (const t of this.taskStore.listTasks({ backend: 'local' })) {
            if (t?.taskId && t.backend === 'local')
                merged.set(t.taskId, t);
        }
        return Array.from(merged.values());
    }
    async listAllLocalTasksForRecoveryCheck() {
        const persisted = await this.storage.listTasks({ backend: 'local' });
        return this.mergeLocalTasksSync(persisted);
    }
    artifactSessionAllowed(identity) {
        const agent = this.getActiveSession(identity.deviceId);
        const task = this.taskStore.getTask(identity.taskId);
        return !!agent && !!task && !agent.recoveryCommitPending && agent.supportsArtifactTransfer === true &&
            agent.sessionId === identity.sessionId && agent.executionPolicyRevision === identity.policyRevision &&
            agent.capabilities.includes(task.capability) && (0, connection_health_policy_1.isSessionHealthy)(agent) &&
            this.killSwitch.isExecutionAllowed('local', identity.deviceId).allowed &&
            this.authManager.getDevice(identity.deviceId)?.status !== 'revoked';
    }
    largeArtifactSessionAllowed(identity) {
        const agent = this.getActiveSession(identity.deviceId);
        const task = this.taskStore.getTask(identity.taskId);
        return !!agent && !!task && !agent.recoveryCommitPending &&
            agent.supportsLargeArtifactTransfer === true &&
            agent.largeArtifactProtocolVersion === large_artifact_manifest_1.LARGE_ARTIFACT_PROTOCOL_VERSION &&
            agent.sessionId === identity.sessionId && agent.executionPolicyRevision === identity.policyRevision &&
            agent.capabilities.includes(task.capability) && (0, connection_health_policy_1.isSessionHealthy)(agent) &&
            this.killSwitch.isExecutionAllowed('local', identity.deviceId).allowed &&
            this.authManager.getDevice(identity.deviceId)?.status !== 'revoked';
    }
    getActiveSession(deviceId) {
        const authoritativeId = this.sessionAuthority.get(deviceId);
        if (!authoritativeId)
            return undefined;
        const sockets = this.ctx.getWebSockets ? this.ctx.getWebSockets() : [];
        for (const ws of sockets) {
            if (ws.readyState !== undefined && ws.readyState !== 1)
                continue;
            const att = (typeof ws.deserializeAttachment === 'function' ? ws.deserializeAttachment() : null);
            if (!att || att.deviceId !== deviceId || att.sessionId !== authoritativeId)
                continue;
            const session = { ...att, socket: ws };
            this.activeSessions.set(deviceId, session);
            return session;
        }
        return undefined;
    }
    async rearmUnifiedAlarm(polls, options) {
        await this.withAlarmQueue(() => this.rearmUnifiedAlarmLocked(polls, options));
    }
    async rearmUnifiedAlarmLocked(polls, options) {
        if (typeof this.ctx.storage?.setAlarm !== 'function')
            return;
        const current = polls || await this.readPendingKagglePolls();
        const kaggleEntries = Object.values(current);
        const earliestKaggle = kaggleEntries.length > 0 ? Math.min(...kaggleEntries.map(item => item.dueAt)) : undefined;
        // Separate pending registrations (explicit short deadline) from registered session watchdog checks.
        const sockets = this.ctx.getWebSockets ? this.ctx.getWebSockets() : [];
        let hasWatchdogTarget = false;
        let earliestPendingDeadline;
        for (const ws of sockets) {
            const att = (typeof ws.deserializeAttachment === 'function' ? ws.deserializeAttachment() : null);
            if ((0, connection_health_policy_1.isPendingRegistrationAttachment)(att)) {
                earliestPendingDeadline = earliestPendingDeadline === undefined
                    ? att.registrationDeadlineAt
                    : Math.min(earliestPendingDeadline, att.registrationDeadlineAt);
            }
            else {
                hasWatchdogTarget = true;
            }
        }
        if (hasWatchdogTarget) {
            if (this.watchdogDueAt === undefined)
                this.watchdogDueAt = Date.now() + 30_000;
        }
        else {
            this.watchdogDueAt = undefined;
        }
        if (typeof this.ctx.storage?.put === 'function') {
            await this.ctx.storage.put('agent-watchdog-deadline-v1', this.watchdogDueAt ?? null);
        }
        const candidates = [];
        if (earliestKaggle !== undefined)
            candidates.push(earliestKaggle);
        if (earliestPendingDeadline !== undefined)
            candidates.push(earliestPendingDeadline);
        if (this.watchdogDueAt !== undefined)
            candidates.push(this.watchdogDueAt);
        if (this.env.ARTIFACTS_R2) {
            const retentionDays = Math.max(1, this.r2Storage.getGuard()?.getLimits().retentionDays ?? 7);
            const retentionMs = retentionDays * 24 * 60 * 60 * 1000;
            const cooldownUntil = this.lastRetentionCleanupAt !== undefined ? this.lastRetentionCleanupAt + 60_000 : 0;
            const minRetentionDue = Math.max(Date.now() + (options?.minRetentionDelayMs ?? 0), cooldownUntil);
            const earliestCreated = this.storage.getEarliestPendingRetentionCreatedAt();
            if (earliestCreated !== undefined) {
                candidates.push(Math.max(minRetentionDue, earliestCreated + retentionMs));
            }
            const earliestLargeTs = this.sqliteLargeReceiver?.getEarliestTransferTimestamp();
            if (earliestLargeTs !== undefined) {
                candidates.push(Math.max(minRetentionDue, earliestLargeTs + 24 * 60 * 60 * 1000));
            }
        }
        if (candidates.length === 0) {
            if (typeof this.ctx.storage?.deleteAlarm === 'function')
                await this.ctx.storage.deleteAlarm();
            return;
        }
        const earliest = Math.min(...candidates);
        // Preserve the already due deadline; an unrelated rearm must not postpone it.
        await this.ctx.storage.setAlarm(Math.max(Date.now(), earliest));
    }
    sessionFenceReason(deviceId, socket, now = Date.now(), peersOverride) {
        // Missing authority is recoverable only with no competing active/unrelated registered socket.
        if (!deviceId || this.sessionAuthority.has(deviceId) || this.killSwitch.isDeviceRevoked(deviceId) || this.authManager.getDevice(deviceId)?.status === 'revoked')
            return 'Session fenced';
        const socketAtt = (typeof socket?.deserializeAttachment === 'function' ? socket.deserializeAttachment() : null);
        if (!socketAtt || socketAtt.deviceId !== deviceId || !socketAtt.sessionId || !(0, connection_health_policy_1.isSessionHealthy)(socketAtt, now, connection_health_policy_1.HEARTBEAT_TTL_MS)) {
            return 'Session fenced';
        }
        const peers = peersOverride || (this.ctx.getWebSockets ? this.ctx.getWebSockets() : []);
        const competing = peers.some((peer) => {
            if (peer === socket)
                return false;
            if ((peer.readyState !== undefined && peer.readyState !== 1) || peer.closed === true)
                return false;
            const att = peer.deserializeAttachment?.();
            if (!att || att.deviceId !== deviceId || !att.sessionId)
                return false;
            // Only a live peer (or a peer not provably superseded by the same process identity/sequence) is competing.
            if (!(0, connection_health_policy_1.isSessionHealthy)(att, now, connection_health_policy_1.HEARTBEAT_TTL_MS))
                return false;
            if ((0, connection_health_policy_1.canResumeSession)(att, socketAtt))
                return false;
            return true;
        });
        return competing ? 'Session fenced' : 'Session fenced: authority missing';
    }
    hasDuePendingRegistrationSocket(now = Date.now()) {
        const sockets = this.ctx.getWebSockets ? this.ctx.getWebSockets() : [];
        for (const ws of sockets) {
            const att = (typeof ws.deserializeAttachment === 'function' ? ws.deserializeAttachment() : null);
            if ((0, connection_health_policy_1.isPendingRegistrationAttachment)(att) && now >= att.registrationDeadlineAt) {
                return true;
            }
        }
        return false;
    }
    async runWatchdogStaleEviction(now = Date.now()) {
        const sockets = this.ctx.getWebSockets ? this.ctx.getWebSockets() : [];
        const peersSnapshot = [...sockets];
        for (const ws of sockets) {
            const inFlight = this.inFlightRegistrations.get(ws);
            if (inFlight && !inFlight.closedDuringRegister && (ws.readyState === undefined || ws.readyState === 1) && !ws.closed) {
                continue;
            }
            const att = (typeof ws.deserializeAttachment === 'function' ? ws.deserializeAttachment() : null);
            if ((0, connection_health_policy_1.isPendingRegistrationAttachment)(att)) {
                if (now < att.registrationDeadlineAt) {
                    continue;
                }
                try {
                    ws.close(1008, 'Registration timeout');
                }
                catch { }
                this.auditLogger.log({
                    actor: 'unknown',
                    actorType: 'device',
                    action: 'PENDING_REGISTRATION_TIMEOUT',
                    result: 'DENY',
                    details: { acceptedAt: att.acceptedAt, registrationDeadlineAt: att.registrationDeadlineAt, source: 'watchdog' }
                });
                continue;
            }
            const sessionAtt = att;
            if (!sessionAtt || !sessionAtt.deviceId || !sessionAtt.sessionId || this.sessionAuthority.get(sessionAtt.deviceId) !== sessionAtt.sessionId) {
                const reason = sessionAtt?.sessionId ? this.sessionFenceReason(sessionAtt.deviceId, ws, now, peersSnapshot) : 'Session fenced';
                try {
                    ws.close(1008, reason);
                }
                catch { }
                this.auditLogger.log({ actor: sessionAtt?.deviceId || 'unknown', actorType: 'device', action: 'SESSION_FENCED_REJECT', result: 'DENY', details: { reason, source: 'watchdog' } });
                continue;
            }
            if (!(0, connection_health_policy_1.isSessionHealthy)(sessionAtt, now, connection_health_policy_1.HEARTBEAT_TTL_MS) || this.killSwitch.isDeviceRevoked(sessionAtt.deviceId) || this.authManager.getDevice(sessionAtt.deviceId)?.status === 'revoked') {
                // Invalidate the authority before asking the transport to close.
                const disconnected = await this.handleSocketDisconnect(ws, 'ERROR', 1006, 'Heartbeat timeout or revoked session', now);
                if (disconnected) {
                    try {
                        ws.close(1000, 'Heartbeat timeout');
                    }
                    catch { }
                }
            }
        }
    }
    async cleanupExpiredArtifacts(now = Date.now()) {
        if (this.cleanupInFlight) {
            return this.cleanupInFlight;
        }
        const run = this.performCleanupExpiredArtifacts(now).finally(() => {
            if (this.cleanupInFlight === run) {
                this.cleanupInFlight = undefined;
            }
        });
        this.cleanupInFlight = run;
        return run;
    }
    async performCleanupExpiredArtifacts(now = Date.now()) {
        let cleaned = 0;
        try {
            this.sqliteLargeReceiver?.reconcileExpired(now - 24 * 60 * 60 * 1000, m => {
                const key = this.taskStore.getTask(m.taskId)?.metadata?.artifactTransfer?.key;
                if (typeof key === 'string' && this.largeArtifactTransfer?.isKeyPublishing(key)) {
                    return true;
                }
                const task = this.taskStore.getTask(m.taskId);
                return !!task && task.status === 'running' && task.activeAttemptId === m.attemptId && !task.metadata?.artifactTransfer?.receipt;
            });
        }
        catch (err) {
            console.warn('[DO] Failed reconciling expired large SQLite transfers:', err?.message || String(err));
        }
        if (!this.env.ARTIFACTS_R2)
            return cleaned;
        this.lastRetentionCleanupAt = now;
        const r2Guard = this.r2Storage.getGuard();
        if (r2Guard?.isPersistenceUncertain()) {
            return cleaned;
        }
        const retentionDays = Math.max(1, r2Guard?.getLimits().retentionDays ?? 7);
        const cutoff = now - retentionDays * 24 * 60 * 60 * 1000;
        const candidates = this.storage.listPendingRetentionArtifacts(cutoff, 200);
        for (const meta of candidates) {
            if (meta.createdAt > cutoff)
                continue;
            // Never delete artifacts belonging to active tasks or in-progress publications.
            const parentTask = this.taskStore.getTask(meta.taskId);
            if (parentTask && task_1.ACTIVE_TASK_STATUSES.has(parentTask.status)) {
                continue;
            }
            if (meta.id.startsWith('art-large-')) {
                const key = meta.id.slice('art-large-'.length);
                if (this.largeArtifactTransfer?.isKeyPublishing(key) || this.sqliteLargeReceiver?.has(key)) {
                    continue;
                }
            }
            if (meta.id.startsWith('art-staged-') && this.artifactTransfer?.isTaskPublishing(meta.taskId)) {
                continue;
            }
            const r2Key = this.r2Storage.objectKey(meta);
            this.retentionDeletingArtifactIds.add(meta.id);
            try {
                const existing = await this.r2Storage.headArtifact(r2Key);
                if (existing) {
                    await this.r2Storage.deleteArtifact(r2Key, meta.sizeBytes);
                    this.storage.markArtifactR2Cleaned(meta.id, now);
                    cleaned += 1;
                }
                else if (typeof this.env.ARTIFACTS_R2.head === 'function') {
                    // Confirmed absent in R2 without refunding capacity twice.
                    this.storage.markArtifactR2Cleaned(meta.id, now);
                }
            }
            catch (err) {
                console.warn(`[DO] Retention cleanup failed for ${meta.id}:`, err?.message || String(err));
                if (this.r2Storage.getGuard()?.isPersistenceUncertain()) {
                    break;
                }
            }
            finally {
                this.retentionDeletingArtifactIds.delete(meta.id);
            }
        }
        return cleaned;
    }
    async alarm() {
        await this.ready;
        const now = Date.now();
        await this.cleanupExpiredArtifacts(now);
        let rearmed = false;
        try {
            if ((this.watchdogDueAt !== undefined && this.watchdogDueAt <= now) || this.hasDuePendingRegistrationSocket(now)) {
                await this.runWatchdogStaleEviction(now);
                this.watchdogDueAt = undefined;
            }
            const initialPolls = await this.readPendingKagglePolls();
            const due = Object.values(initialPolls).filter(item => item.dueAt <= now + 250);
            const pollOutcomes = new Map();
            for (const item of due) {
                try {
                    const stillRunning = await this.kaggleBackend.pollKaggleTask(item.taskId, item.kernelSlug, false);
                    if (stillRunning) {
                        pollOutcomes.set(item.taskId, {
                            originalDueAt: item.dueAt,
                            stillRunning: true,
                            nextDueAt: Date.now() + DEFAULT_KAGGLE_POLL_MS
                        });
                    }
                    else {
                        pollOutcomes.set(item.taskId, { originalDueAt: item.dueAt, stillRunning: false });
                    }
                }
                catch (err) {
                    console.error(`Durable Kaggle poll failed for ${item.taskId}:`, err?.message || String(err));
                    pollOutcomes.set(item.taskId, {
                        originalDueAt: item.dueAt,
                        stillRunning: true,
                        nextDueAt: Date.now() + DEFAULT_KAGGLE_POLL_MS
                    });
                }
            }
            await this.withAlarmQueue(async () => {
                const latestPolls = await this.readPendingKagglePolls();
                for (const [taskId, outcome] of pollOutcomes.entries()) {
                    const currentEntry = latestPolls[taskId];
                    // Preserve any concurrent scheduleKagglePoll update that wrote a newer dueAt while polling ran.
                    if (currentEntry && currentEntry.dueAt > outcome.originalDueAt) {
                        continue;
                    }
                    if (outcome.stillRunning && outcome.nextDueAt !== undefined) {
                        latestPolls[taskId] = {
                            ...(currentEntry || initialPolls[taskId]),
                            dueAt: outcome.nextDueAt
                        };
                    }
                    else {
                        delete latestPolls[taskId];
                    }
                }
                await this.writePendingKagglePolls(latestPolls);
                await this.rearmUnifiedAlarmLocked(latestPolls, { minRetentionDelayMs: 60_000 });
                rearmed = true;
            });
        }
        finally {
            if (!rearmed) {
                await this.rearmUnifiedAlarm(undefined, { minRetentionDelayMs: 60_000 }).catch(() => { });
            }
        }
    }
    corsHeaders() {
        return {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept, WWW-Authenticate, MCP-Protocol-Version, Mcp-Method, Mcp-Name, X-Chat-Swarm-Browser-Token, X-Chat-Swarm-Worker-Token, X-Admin-Secret, X-DevSpace-Admin-Secret',
            'Access-Control-Expose-Headers': 'MCP-Protocol-Version, WWW-Authenticate',
            'Access-Control-Max-Age': '86400'
        };
    }
    timingSafeEqualStr(a, b) {
        if (typeof a !== 'string' || typeof b !== 'string')
            return false;
        const bufA = new TextEncoder().encode(a);
        const bufB = new TextEncoder().encode(b);
        if (bufA.length !== bufB.length)
            return false;
        let diff = 0;
        for (let i = 0; i < bufA.length; i++) {
            diff |= bufA[i] ^ bufB[i];
        }
        return diff === 0;
    }
    authenticateAdmin(request) {
        const adminSecret = this.env.ADMIN_SECRET;
        if (!adminSecret || adminSecret.length < 16) {
            return Response.json({ error: 'ADMIN_NOT_CONFIGURED', message: 'ADMIN_SECRET is not configured on this gateway' }, { status: 503, headers: this.corsHeaders() });
        }
        const headerSecret = request.headers.get('X-Admin-Secret') || request.headers.get('X-DevSpace-Admin-Secret');
        const authHeader = request.headers.get('Authorization');
        const bearerSecret = authHeader?.startsWith('Bearer ') ? authHeader.substring(7) : undefined;
        const candidate = headerSecret || bearerSecret;
        if (!candidate) {
            return Response.json({ error: 'AUTH_REQUIRED', message: 'Admin credential required (X-Admin-Secret header)' }, { status: 401, headers: this.corsHeaders() });
        }
        if (this.env.MASTER_SECRET && this.timingSafeEqualStr(candidate, this.env.MASTER_SECRET)) {
            return Response.json({ error: 'FORBIDDEN: token signing master secret cannot be used as admin credential' }, { status: 403, headers: this.corsHeaders() });
        }
        if (!this.timingSafeEqualStr(candidate, adminSecret)) {
            return Response.json({ error: 'AUTH_INVALID', message: 'Invalid admin credential' }, { status: 401, headers: this.corsHeaders() });
        }
        return undefined;
    }
    async parseJsonRequest(request) {
        try {
            return await request.json();
        }
        catch {
            throw new Error('Invalid JSON request body.');
        }
    }
    browserBridgeError(error, status = 401) {
        return Response.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status, headers: { ...this.corsHeaders(), 'Cache-Control': 'no-store' } });
    }
    eventStream(eventSource, onCancel) {
        const encoder = new TextEncoder();
        let timer;
        let closed = false;
        let running = false;
        let lastSerialized = '';
        let lastSentAt = 0;
        const stream = new ReadableStream({
            start(controller) {
                const stop = () => {
                    if (closed)
                        return;
                    closed = true;
                    if (timer)
                        clearInterval(timer);
                    try {
                        controller.close();
                    }
                    catch { }
                };
                const emit = async () => {
                    if (closed || running)
                        return;
                    running = true;
                    try {
                        const event = await eventSource();
                        const serialized = JSON.stringify(event);
                        const now = Date.now();
                        if (serialized !== lastSerialized || now - lastSentAt >= 15000) {
                            controller.enqueue(encoder.encode(`data: ${serialized}\n\n`));
                            lastSerialized = serialized;
                            lastSentAt = now;
                        }
                        else {
                            controller.enqueue(encoder.encode(': keepalive\n\n'));
                        }
                        if (event.type === 'closed')
                            stop();
                    }
                    catch {
                        try {
                            controller.enqueue(encoder.encode(`event: error\ndata: ${JSON.stringify({ error: 'bridge_state_unavailable' })}\n\n`));
                        }
                        catch { }
                        stop();
                    }
                    finally {
                        running = false;
                    }
                };
                void emit();
                timer = setInterval(() => void emit(), SWARM_EVENT_POLL_MS);
            },
            cancel() {
                closed = true;
                if (timer)
                    clearInterval(timer);
                if (onCancel)
                    void onCancel();
            }
        });
        return new Response(stream, {
            status: 200,
            headers: {
                ...this.corsHeaders(),
                'Content-Type': 'text/event-stream',
                'Cache-Control': 'no-store, no-cache',
                'X-Accel-Buffering': 'no'
            }
        });
    }
    async handleBrowserBridge(request, url) {
        if (url.pathname === '/chat-swarm/browser-bind' && request.method === 'POST') {
            try {
                const body = await this.parseJsonRequest(request);
                return Response.json(await this.chatSwarmCompat.bindBrowser(body?.code), {
                    headers: { ...this.corsHeaders(), 'Cache-Control': 'no-store' }
                });
            }
            catch (err) {
                return this.browserBridgeError(err);
            }
        }
        if (url.pathname === '/chat-swarm/browser-bind-invite' && request.method === 'POST') {
            try {
                const body = await this.parseJsonRequest(request);
                return Response.json(await this.chatSwarmCompat.bindBrowserByInvite(body?.inviteCode), {
                    headers: { ...this.corsHeaders(), 'Cache-Control': 'no-store' }
                });
            }
            catch (err) {
                return this.browserBridgeError(err);
            }
        }
        if (url.pathname === '/chat-swarm/browser-direct-join' && request.method === 'POST') {
            try {
                const body = await this.parseJsonRequest(request);
                if (!body?.pageKey)
                    throw new Error('Browser page key is required.');
                return Response.json(await this.chatSwarmCompat.joinBrowserDirect({
                    inviteCode: body?.inviteCode,
                    label: body?.label,
                    pageKey: body.pageKey
                }), {
                    headers: { ...this.corsHeaders(), 'Cache-Control': 'no-store' }
                });
            }
            catch (err) {
                return this.browserBridgeError(err, 409);
            }
        }
        if (url.pathname === '/chat-swarm/browser-claim' && request.method === 'POST') {
            const token = request.headers.get('X-Chat-Swarm-Browser-Token') || '';
            if (!token)
                return this.browserBridgeError(new Error('Browser wake token is required.'));
            try {
                return Response.json(await this.chatSwarmCompat.browserClaim(token), {
                    headers: { ...this.corsHeaders(), 'Cache-Control': 'no-store' }
                });
            }
            catch (err) {
                return this.browserBridgeError(err);
            }
        }
        if (url.pathname === '/chat-swarm/browser-events' && request.method === 'GET') {
            const token = request.headers.get('X-Chat-Swarm-Browser-Token') || '';
            if (!token)
                return this.browserBridgeError(new Error('Browser wake token is required.'));
            try {
                await this.chatSwarmCompat.browserEvent(token);
            }
            catch (err) {
                return this.browserBridgeError(err);
            }
            return this.eventStream(() => this.chatSwarmCompat.browserEvent(token), () => this.chatSwarmCompat.setBrowserOnline(token, false).catch(() => undefined));
        }
        if (url.pathname === '/chat-swarm/worker-events' && request.method === 'GET') {
            const token = request.headers.get('X-Chat-Swarm-Worker-Token') || '';
            if (!token)
                return this.browserBridgeError(new Error('Worker token is required.'));
            try {
                await this.chatSwarmCompat.workerEvent(token);
            }
            catch (err) {
                return this.browserBridgeError(err);
            }
            return this.eventStream(() => this.chatSwarmCompat.workerEvent(token), () => this.chatSwarmCompat.setDockOnline(token, false).catch(() => undefined));
        }
        return undefined;
    }
    async fetch(request) {
        try {
            await this.ready;
            const url = new URL(request.url);
            if (url.pathname === '/ws/agent') {
                if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
                    return new Response('Expected WebSocket upgrade', { status: 426 });
                }
                const now = Date.now();
                const existingSockets = this.ctx.getWebSockets ? this.ctx.getWebSockets() : [];
                let activePending = 0;
                for (const s of existingSockets) {
                    const att = (typeof s.deserializeAttachment === 'function' ? s.deserializeAttachment() : null);
                    if ((0, connection_health_policy_1.isPendingRegistrationAttachment)(att)) {
                        if (now >= att.registrationDeadlineAt) {
                            try {
                                s.close(1008, 'Registration timeout');
                            }
                            catch { }
                        }
                        else {
                            activePending++;
                        }
                    }
                    else if (!att || !('sessionId' in att) || !att.sessionId) {
                        if (!this.inFlightRegistrations.has(s)) {
                            activePending++;
                        }
                    }
                }
                if (activePending >= connection_health_policy_1.MAX_PENDING_AGENT_SOCKETS) {
                    return new Response('Too many pending agent registrations', { status: 429 });
                }
                const pair = new globalThis.WebSocketPair();
                const [client, server] = [pair[0], pair[1]];
                this.ctx.acceptWebSocket(server);
                if (typeof server.serializeAttachment === 'function') {
                    const pendingAtt = {
                        pendingRegistration: true,
                        acceptedAt: now,
                        registrationDeadlineAt: now + connection_health_policy_1.PENDING_REGISTRATION_TTL_MS
                    };
                    server.serializeAttachment(pendingAtt);
                }
                await this.rearmUnifiedAlarm();
                return new Response(null, { status: 101, webSocket: client });
            }
            if (request.method === 'OPTIONS')
                return new Response(null, { status: 204, headers: this.corsHeaders() });
            const browserBridgeResponse = await this.handleBrowserBridge(request, url);
            if (browserBridgeResponse)
                return browserBridgeResponse;
            if (url.pathname === '/.well-known/oauth-authorization-server' && request.method === 'GET') {
                return Response.json(this.oauthManager.getAuthorizationServerMetadata(), { headers: this.corsHeaders() });
            }
            if ((url.pathname === '/.well-known/oauth-protected-resource' || url.pathname === '/.well-known/oauth-protected-resource/mcp') && request.method === 'GET') {
                return Response.json(this.oauthManager.getProtectedResourceMetadata(), { headers: this.corsHeaders() });
            }
            if (url.pathname === '/oauth/register' && request.method === 'POST') {
                try {
                    const body = await request.json();
                    const client = await this.oauthManager.registerClient(body);
                    return Response.json(client, { status: 201, headers: this.corsHeaders() });
                }
                catch (err) {
                    return Response.json({ error: 'invalid_client_metadata', error_description: err.message }, { status: 400, headers: this.corsHeaders() });
                }
            }
            if (url.pathname === '/oauth/authorize' && request.method === 'GET') {
                const params = {
                    clientId: url.searchParams.get('client_id') || '',
                    redirectUri: url.searchParams.get('redirect_uri') || '',
                    state: url.searchParams.get('state') || '',
                    codeChallenge: url.searchParams.get('code_challenge') || '',
                    codeChallengeMethod: url.searchParams.get('code_challenge_method') || '',
                    scope: url.searchParams.get('scope') || '',
                    resource: url.searchParams.get('resource') || `${this.baseUrl}/mcp`
                };
                if (!params.clientId || !params.redirectUri || !params.codeChallenge || params.codeChallengeMethod !== 'S256') {
                    return new Response('Invalid OAuth authorization request: client_id, redirect_uri and PKCE S256 are required', { status: 400 });
                }
                return new Response(this.oauthManager.renderAuthorizationPage(params), {
                    status: 200,
                    headers: {
                        'Content-Type': 'text/html; charset=utf-8',
                        'Cache-Control': 'no-store',
                        'Content-Security-Policy': "default-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; base-uri 'self';"
                    }
                });
            }
            if (url.pathname === '/oauth/authorize' && request.method === 'POST') {
                try {
                    const contentType = request.headers.get('Content-Type') || '';
                    const params = {};
                    if (contentType.includes('application/x-www-form-urlencoded')) {
                        const form = new URLSearchParams(await request.text());
                        for (const [k, v] of form.entries())
                            params[k] = v;
                    }
                    else {
                        Object.assign(params, await request.json());
                    }
                    const code = await this.oauthManager.createAuthorizationCode({
                        clientId: params.client_id || '',
                        redirectUri: params.redirect_uri || '',
                        state: params.state,
                        codeChallenge: params.code_challenge,
                        codeChallengeMethod: params.code_challenge_method,
                        scope: params.scope,
                        resource: params.resource
                    });
                    return Response.redirect(this.oauthManager.buildAuthorizationRedirect(params.redirect_uri, code, params.state), 302);
                }
                catch (err) {
                    return Response.json({ error: 'invalid_request', error_description: err.message }, { status: 400, headers: this.corsHeaders() });
                }
            }
            if (url.pathname === '/oauth/token' && request.method === 'POST') {
                const params = {};
                try {
                    const contentType = request.headers.get('Content-Type') || '';
                    if (contentType.includes('application/x-www-form-urlencoded')) {
                        const form = new URLSearchParams(await request.text());
                        for (const [k, v] of form.entries())
                            params[k] = v;
                    }
                    else {
                        Object.assign(params, await request.json());
                    }
                }
                catch {
                    return Response.json({ error: 'invalid_request', error_description: 'Unable to parse token request' }, { status: 400, headers: this.corsHeaders() });
                }
                try {
                    if (params.grant_type === 'authorization_code') {
                        const tokens = await this.oauthManager.exchangeCodeForTokens({
                            code: params.code,
                            clientId: params.client_id,
                            redirectUri: params.redirect_uri,
                            codeVerifier: params.code_verifier,
                            resource: params.resource
                        });
                        return Response.json(tokens, {
                            headers: { ...this.corsHeaders(), 'Cache-Control': 'no-store', 'Pragma': 'no-cache' }
                        });
                    }
                    if (params.grant_type === 'refresh_token') {
                        const tokens = await this.oauthManager.refreshAccessToken(params.refresh_token, params.resource);
                        return Response.json(tokens, {
                            headers: { ...this.corsHeaders(), 'Cache-Control': 'no-store', 'Pragma': 'no-cache' }
                        });
                    }
                    return Response.json({ error: 'unsupported_grant_type' }, { status: 400, headers: this.corsHeaders() });
                }
                catch (err) {
                    const error = err.message?.startsWith('INVALID_TARGET')
                        ? 'invalid_target'
                        : err.message?.startsWith('INVALID_REQUEST')
                            ? 'invalid_request'
                            : 'invalid_grant';
                    return Response.json({ error, error_description: err.message }, { status: 400, headers: { ...this.corsHeaders(), 'Cache-Control': 'no-store' } });
                }
            }
            if (url.pathname === '/health' && request.method === 'GET') {
                return Response.json({ ok: true });
            }
            if ((url.pathname === '/admin/health' || url.pathname === '/api/admin/health') && request.method === 'GET') {
                const adminAuthError = this.authenticateAdmin(request);
                if (adminAuthError)
                    return adminAuthError;
                const r2GuardState = this.r2Storage.getGuard()?.getState();
                const r2Limits = this.r2Storage.getGuard()?.getLimits();
                return Response.json({
                    status: 'healthy',
                    service: 'devspace-ultra-cloudflare-gateway',
                    runtime: 'cloudflare-durable-objects-sqlite',
                    r2Available: !!this.env.ARTIFACTS_R2,
                    r2Usage: r2GuardState ? {
                        monthKey: r2GuardState.monthKey,
                        storedBytes: r2GuardState.storedBytes,
                        objectCount: r2GuardState.objectCount,
                        classAOperations: r2GuardState.classAOperations,
                        classBOperations: r2GuardState.classBOperations
                    } : undefined,
                    r2Limits: r2Limits ? {
                        maxTotalStoredBytes: r2Limits.maxTotalStoredBytes,
                        maxSingleArtifactBytes: r2Limits.maxSingleArtifactBytes,
                        maxLiveObjectCount: r2Limits.maxLiveObjectCount,
                        maxClassAOperationsMonth: r2Limits.maxClassAOperationsMonth,
                        maxClassBOperationsMonth: r2Limits.maxClassBOperationsMonth,
                        retentionDays: r2Limits.retentionDays
                    } : undefined,
                    kaggleConfigured: this.kaggleHttpClient.hasCredentials(),
                    version: '2.0.1',
                    connectedAgents: Array.from(this.sessionAuthority.keys()).filter(id => {
                        const session = this.getActiveSession(id);
                        return !!session && (0, connection_health_policy_1.isSessionHealthy)(session) && !this.killSwitch.isDeviceRevoked(id) && this.authManager.getDevice(id)?.status !== 'revoked';
                    }).length,
                    killSwitch: this.killSwitch.getState().globalEmergencyStop ? 'EMERGENCY_STOP' : 'ACTIVE'
                });
            }
            if ((url.pathname === '/admin/kill-switch' || url.pathname === '/api/admin/kill-switch') && request.method === 'GET') {
                const adminAuthError = this.authenticateAdmin(request);
                if (adminAuthError)
                    return adminAuthError;
                return Response.json({ state: this.killSwitch.getState() });
            }
            if ((url.pathname === '/admin/kill-switch' || url.pathname === '/api/admin/kill-switch') && request.method === 'POST') {
                const adminAuthError = this.authenticateAdmin(request);
                if (adminAuthError)
                    return adminAuthError;
                const body = await request.json();
                const action = body.action || '';
                const reason = body.reason || 'Admin action';
                const targetId = body.targetId || '';
                if (action === 'EMERGENCY_STOP') {
                    await this.killSwitch.triggerGlobalEmergencyStop(reason);
                }
                else if (action === 'CLEAR_STOP') {
                    await this.killSwitch.resetGlobalEmergencyStop();
                }
                else if (action === 'REVOKE_DEVICE' && targetId) {
                    await this.killSwitch.revokeDevice(targetId, reason);
                    this.authManager.revokeDevice(targetId, reason);
                    const dev = this.authManager.getDevice(targetId);
                    if (dev)
                        await this.storage.saveDevice(dev);
                    if (this.ctx.getWebSockets) {
                        for (const ws of this.ctx.getWebSockets()) {
                            const att = typeof ws.deserializeAttachment === 'function' ? ws.deserializeAttachment() : null;
                            if (att && att.deviceId === targetId) {
                                try {
                                    ws.send(JSON.stringify({ type: 'ERROR', error: 'DEVICE_REVOKED: Device revoked by admin' }));
                                    ws.close(1008, 'Device revoked');
                                }
                                catch { }
                            }
                        }
                    }
                }
                else if (action === 'REVOKE_CLIENT' && targetId) {
                    await this.killSwitch.revokeClient(targetId, reason);
                }
                else if (action === 'DISABLE_LOCAL') {
                    await this.killSwitch.setLocalAgentExecutionDisabled(true);
                }
                else if (action === 'ENABLE_LOCAL') {
                    await this.killSwitch.setLocalAgentExecutionDisabled(false);
                }
                else if (action === 'DISABLE_KAGGLE') {
                    await this.killSwitch.setKaggleExecutionDisabled(true);
                }
                else if (action === 'ENABLE_KAGGLE') {
                    await this.killSwitch.setKaggleExecutionDisabled(false);
                }
                else if (action === 'DISABLE_SWARM') {
                    await this.killSwitch.setSwarmExecutionDisabled(true);
                }
                else if (action === 'ENABLE_SWARM') {
                    await this.killSwitch.setSwarmExecutionDisabled(false);
                }
                else {
                    return Response.json({ error: 'INVALID_ACTION', action }, { status: 400 });
                }
                return Response.json({ ok: true, action, state: this.killSwitch.getState() });
            }
            if ((url.pathname === '/admin/devices' || url.pathname === '/api/admin/devices') && request.method === 'POST') {
                const adminAuthError = this.authenticateAdmin(request);
                if (adminAuthError)
                    return adminAuthError;
                try {
                    const body = await request.json();
                    const name = typeof body?.name === 'string' ? body.name.trim() : 'Local Agent';
                    const platform = body?.platform || 'windows';
                    const capabilities = Array.isArray(body?.capabilities) && body.capabilities.length > 0 ? body.capabilities : ['local:read', 'artifacts:read'];
                    const customDeviceId = typeof body?.deviceId === 'string' && body.deviceId.trim() ? body.deviceId.trim() : undefined;
                    const expiresInMs = typeof body?.expiresInMs === 'number' ? body.expiresInMs : undefined;
                    const reg = this.authManager.registerDevice(name, platform, capabilities, customDeviceId, expiresInMs);
                    await this.killSwitch.unrevokeDevice(reg.deviceId);
                    await this.storage.saveDevice(reg.record);
                    this.auditLogger.log({ actor: 'admin', actorType: 'client', action: 'DEVICE_REGISTERED', resource: reg.deviceId, result: 'SUCCESS' });
                    return Response.json({
                        ok: true,
                        deviceId: reg.deviceId,
                        token: reg.token,
                        device: {
                            deviceId: reg.record.deviceId,
                            name: reg.record.name,
                            platform: reg.record.platform,
                            status: reg.record.status,
                            capabilities: reg.record.capabilities,
                            registeredAt: reg.record.registeredAt
                        },
                        message: 'Device registered successfully. Save token securely; it cannot be retrieved again.'
                    }, {
                        status: 201,
                        headers: {
                            'Cache-Control': 'no-store',
                            'Pragma': 'no-cache'
                        }
                    });
                }
                catch (err) {
                    const isConflict = err.message?.includes('DEVICE_ID_CONFLICT');
                    return Response.json({ error: err.message }, { status: isConflict ? 409 : 400 });
                }
            }
            if ((url.pathname === '/admin/devices' || url.pathname === '/api/admin/devices') && request.method === 'GET') {
                const adminAuthError = this.authenticateAdmin(request);
                if (adminAuthError)
                    return adminAuthError;
                const liveSockets = this.ctx.getWebSockets ? this.ctx.getWebSockets() : [];
                const onlineIds = new Set(liveSockets.map((ws) => {
                    const att = typeof ws.deserializeAttachment === 'function' ? ws.deserializeAttachment() : null;
                    return att?.deviceId;
                }).filter(Boolean));
                const devices = this.authManager.listDevices().map(d => ({
                    deviceId: d.deviceId,
                    name: d.name,
                    platform: d.platform,
                    status: d.status === 'revoked' ? 'revoked' : (onlineIds.has(d.deviceId) ? 'online' : 'offline'),
                    capabilities: d.capabilities,
                    registeredAt: d.registeredAt,
                    lastConnectedAt: d.lastConnectedAt,
                    revokedAt: d.revokedAt,
                    revocationReason: d.revocationReason
                }));
                return Response.json({ total: devices.length, devices });
            }
            if (url.pathname.startsWith('/admin/devices/') && url.pathname.endsWith('/revoke') && request.method === 'POST') {
                const adminAuthError = this.authenticateAdmin(request);
                if (adminAuthError)
                    return adminAuthError;
                const targetId = url.pathname.replace('/admin/devices/', '').replace('/revoke', '');
                const body = (await request.json().catch(() => ({})));
                const reason = body?.reason || 'Admin action';
                await this.killSwitch.revokeDevice(targetId, reason);
                this.authManager.revokeDevice(targetId, reason);
                const dev = this.authManager.getDevice(targetId);
                if (dev) {
                    await this.storage.saveDevice(dev);
                    if (dev.activeTokenId)
                        await this.storage.revokeToken(dev.activeTokenId);
                }
                if (this.ctx.getWebSockets) {
                    for (const ws of this.ctx.getWebSockets()) {
                        const att = typeof ws.deserializeAttachment === 'function' ? ws.deserializeAttachment() : null;
                        if (att && att.deviceId === targetId) {
                            try {
                                ws.send(JSON.stringify({ type: 'ERROR', error: 'DEVICE_REVOKED: Device revoked by admin' }));
                                ws.close(1008, 'Device revoked');
                            }
                            catch { }
                        }
                    }
                }
                return Response.json({ ok: true, deviceId: targetId, status: 'revoked' });
            }
            if ((url.pathname === '/admin/tasks' || url.pathname === '/api/admin/tasks' || url.pathname === '/admin/tasks/inventory' || url.pathname === '/api/admin/tasks/inventory') && request.method === 'GET') {
                const adminAuthError = this.authenticateAdmin(request);
                if (adminAuthError)
                    return adminAuthError;
                const limitParam = url.searchParams.get('limit');
                const offsetParam = url.searchParams.get('offset');
                const backendParam = url.searchParams.get('backend');
                const statusParam = url.searchParams.get('status');
                const isInventoryView = url.pathname.includes('/inventory') || url.searchParams.get('view') === 'inventory';
                const limit = limitParam ? Math.min(Math.max(1, parseInt(limitParam, 10) || 100), 5000) : (isInventoryView ? 1000 : 100);
                const offset = offsetParam ? Math.max(0, parseInt(offsetParam, 10) || 0) : 0;
                const filter = {};
                if (backendParam)
                    filter.backend = backendParam;
                if (statusParam && statusParam !== 'active' && statusParam !== 'all')
                    filter.status = statusParam;
                const allTasks = await this.storage.listTasks(Object.keys(filter).length > 0 ? filter : undefined);
                const filteredTasks = allTasks.filter(t => {
                    if (backendParam && t.backend !== backendParam)
                        return false;
                    if (statusParam === 'active') {
                        return task_1.ACTIVE_TASK_STATUSES.has(t.status);
                    }
                    if (statusParam && statusParam !== 'all' && t.status !== statusParam)
                        return false;
                    return true;
                });
                const paginatedTasks = filteredTasks.slice(offset, offset + limit);
                const localTasks = allTasks.filter(t => t.backend === 'local');
                const activeLocal = localTasks.filter(t => task_1.ACTIVE_TASK_STATUSES.has(t.status));
                const targetedLocal = activeLocal.filter(t => !!t.targetDeviceId);
                const quarantinedLocal = activeLocal.filter(t => !t.targetDeviceId);
                const withPriorClaimant = quarantinedLocal.filter(t => !!(t.lease?.claimedBy || (t.attempts && t.attempts.find(a => a.claimedBy)?.claimedBy)));
                const byTargetDevice = {};
                for (const t of targetedLocal) {
                    if (t.targetDeviceId) {
                        byTargetDevice[t.targetDeviceId] = (byTargetDevice[t.targetDeviceId] || 0) + 1;
                    }
                }
                const byStatus = {};
                for (const t of activeLocal) {
                    byStatus[t.status] = (byStatus[t.status] || 0) + 1;
                }
                const mappedTasks = paginatedTasks.map(t => {
                    const priorClaimant = t.lease?.claimedBy || (t.attempts && [...t.attempts].reverse().find(a => a.claimedBy)?.claimedBy);
                    const isQuarantined = t.backend === 'local' && !t.targetDeviceId;
                    return {
                        taskId: t.taskId,
                        backend: t.backend,
                        capability: t.capability,
                        status: t.status,
                        targetDeviceId: t.targetDeviceId || undefined,
                        priorClaimant: priorClaimant || undefined,
                        isQuarantined,
                        lease: t.lease ? {
                            claimedBy: t.lease.claimedBy,
                            expiresAt: t.lease.leaseExpiresAt,
                            workerId: t.lease.workerId
                        } : undefined,
                        attemptCount: t.attempts ? t.attempts.length : 0,
                        attemptsSummary: (t.attempts || []).map(a => ({
                            attemptId: a.id,
                            claimedBy: a.claimedBy,
                            status: a.status,
                            startedAt: a.startedAt,
                            completedAt: a.completedAt
                        })),
                        createdAt: t.createdAt,
                        startedAt: t.startedAt,
                        completedAt: t.completedAt,
                        updatedAt: t.updatedAt,
                        clientRequestId: t.clientRequestId,
                        kernelSlug: t.payload?.kernelSlug,
                        codeSize: t.payload?.code ? (typeof t.payload.code === 'string' ? t.payload.code.length : JSON.stringify(t.payload.code).length) : undefined
                    };
                });
                return Response.json({
                    ok: true,
                    total: filteredTasks.length,
                    offset,
                    limit,
                    hasMore: offset + limit < filteredTasks.length,
                    summary: {
                        totalActiveLocal: activeLocal.length,
                        totalTargeted: targetedLocal.length,
                        totalQuarantined: quarantinedLocal.length,
                        totalWithPriorClaimant: withPriorClaimant.length,
                        byTargetDevice,
                        byStatus
                    },
                    tasks: mappedTasks
                });
            }
            if ((url.pathname === '/admin/tasks/assign-legacy' || url.pathname === '/api/admin/tasks/assign-legacy') && request.method === 'POST') {
                const adminAuthError = this.authenticateAdmin(request);
                if (adminAuthError)
                    return adminAuthError;
                let body = {};
                try {
                    body = await request.json();
                }
                catch {
                    return Response.json({ ok: false, error: 'INVALID_JSON: Failed to parse JSON body' }, { status: 400 });
                }
                const { targetDeviceId, taskIds } = body;
                if (!targetDeviceId || typeof targetDeviceId !== 'string') {
                    return Response.json({ ok: false, error: 'INVALID_REQUEST: targetDeviceId is required and must be a string' }, { status: 400 });
                }
                if (!Array.isArray(taskIds) || taskIds.length === 0 || !taskIds.every(id => typeof id === 'string' && id.trim().length > 0)) {
                    return Response.json({ ok: false, error: 'INVALID_REQUEST: taskIds is required and must be a non-empty array of task IDs' }, { status: 400 });
                }
                const dev = this.authManager.getDevice(targetDeviceId);
                if (!dev || dev.status === 'revoked') {
                    return Response.json({ ok: false, error: `INVALID_DEVICE: targetDeviceId ${targetDeviceId} is not a valid registered active device` }, { status: 400 });
                }
                const res = this.taskStore.assignQuarantinedTasks(targetDeviceId, taskIds);
                for (const tId of res.taskIds) {
                    const t = this.taskStore.getTask(tId);
                    if (t)
                        await this.storage.saveTask(t);
                }
                this.auditLogger.log({
                    actor: 'admin',
                    actorType: 'admin',
                    action: 'ADMIN_ASSIGN_LEGACY_TASKS',
                    resource: targetDeviceId,
                    result: 'SUCCESS',
                    details: {
                        targetDeviceId,
                        count: res.assigned,
                        taskIds: res.taskIds
                    }
                });
                return Response.json({ ok: true, assignedCount: res.assigned, assignedTaskIds: res.taskIds });
            }
            if ((url.pathname.startsWith('/admin/tasks/') || url.pathname.startsWith('/api/admin/tasks/')) &&
                url.pathname.endsWith('/acknowledge-stale') && request.method === 'POST') {
                const adminAuthError = this.authenticateAdmin(request);
                if (adminAuthError)
                    return adminAuthError;
                const prefix = url.pathname.startsWith('/api/admin/tasks/') ? '/api/admin/tasks/' : '/admin/tasks/';
                const taskId = decodeURIComponent(url.pathname.slice(prefix.length, -'/acknowledge-stale'.length));
                if (!taskId) {
                    return Response.json({ ok: false, error: 'TASK_ID_REQUIRED' }, { status: 400 });
                }
                let body = {};
                try {
                    body = await request.json();
                }
                catch {
                    return Response.json({ ok: false, error: 'INVALID_JSON' }, { status: 400 });
                }
                const task = this.taskStore.getTask(taskId) || await this.storage.getTask(taskId);
                const check = (0, recovery_authority_1.validateAcknowledgeStaleRequest)(task, body);
                if (!check.ok) {
                    return Response.json({ ok: false, error: check.error }, { status: check.status });
                }
                const reconciledAt = Date.now();
                task.metadata = {
                    ...(task.metadata || {}),
                    operatorReconciledAt: reconciledAt,
                    operatorReconciledBy: check.operator,
                    operatorReconciledAttemptId: check.attemptId ?? 'none',
                    operatorReconciledEvidence: check.evidence
                };
                await this.storage.saveTask(task);
                if (this.taskStore.getTask(taskId)) {
                    this.taskStore.hydrate([task]);
                }
                this.auditLogger.log({
                    actor: check.operator,
                    actorType: 'admin',
                    action: 'ADMIN_ACKNOWLEDGE_UNCERTAIN_MUTATION',
                    resource: check.deviceId,
                    taskId,
                    result: 'SUCCESS',
                    details: {
                        deviceId: check.deviceId,
                        attemptId: check.attemptId ?? null,
                        reconciledAt,
                        evidence: check.evidence
                    }
                });
                return Response.json({
                    ok: true,
                    taskId,
                    deviceId: check.deviceId,
                    attemptId: check.attemptId ?? null,
                    reconciledAt
                });
            }
            if (url.pathname === '/api/agent/recovery/preflight' && request.method === 'POST') {
                const authHeader = request.headers.get('Authorization');
                if (!authHeader?.startsWith('Bearer ')) {
                    return Response.json({ admitted: false, error: 'AUTH_REQUIRED' }, { status: 401, headers: this.corsHeaders() });
                }
                const rawToken = authHeader.substring(7);
                const val = this.authManager.validateToken(rawToken);
                if (!val.valid || !val.payload || val.payload.type !== 'device' || await this.storage.isTokenRevoked(val.payload.tokenId)) {
                    return Response.json({ admitted: false, error: `AUTH_FAILED: ${val.error || 'Device token required'}` }, { status: 401, headers: this.corsHeaders() });
                }
                const authoritativeDeviceId = val.payload.subjectId;
                let body;
                try {
                    body = await request.json();
                }
                catch {
                    return Response.json({ admitted: false, error: 'INVALID_JSON' }, { status: 400, headers: this.corsHeaders() });
                }
                const parsed = (0, recovery_authority_1.parseRecoveryPreflightRequest)(body, authoritativeDeviceId);
                if (!parsed.ok) {
                    return Response.json({ admitted: false, error: parsed.error }, { status: parsed.status, headers: this.corsHeaders() });
                }
                return await this.withDeviceGate(authoritativeDeviceId, async () => {
                    const ks = this.killSwitch.getState();
                    if (ks.globalEmergencyStop || ks.disableLocalAgentExecution || this.killSwitch.isDeviceRevoked(authoritativeDeviceId) ||
                        this.authManager.getDevice(authoritativeDeviceId)?.status === 'revoked') {
                        return Response.json({ admitted: false, reason: 'DEVICE_REVOKED_OR_KILL_SWITCH' }, { status: 403, headers: this.corsHeaders() });
                    }
                    const initialNow = Date.now();
                    const deviceSockets = (this.ctx.getWebSockets ? this.ctx.getWebSockets() : []).filter((s) => {
                        const att = (typeof s.deserializeAttachment === 'function' ? s.deserializeAttachment() : null);
                        return att && att.deviceId === authoritativeDeviceId;
                    });
                    for (const ws of deviceSockets) {
                        const att = (typeof ws.deserializeAttachment === 'function' ? ws.deserializeAttachment() : null);
                        if (att && (0, connection_health_policy_1.isSessionHealthy)(att, initialNow, connection_health_policy_1.HEARTBEAT_TTL_MS) && (ws.readyState === undefined || ws.readyState === 1)) {
                            return Response.json({ admitted: false, reason: 'ACTIVE_SESSION_EXISTS' }, { status: 409, headers: this.corsHeaders() });
                        }
                    }
                    // Evict stale zombie sockets & orphaned authority before eligibility evaluation.
                    for (const ws of deviceSockets) {
                        await this.handleSocketDisconnectUnderGate(ws, 'ERROR', 1006, 'Stale session evicted during recovery preflight');
                        try {
                            ws.close(1000, 'Stale session evicted');
                        }
                        catch { }
                    }
                    const orphanSessionId = this.sessionAuthority.get(authoritativeDeviceId);
                    if (orphanSessionId) {
                        await this.withAuthorityPersistLock(async () => {
                            const prevAuth = this.sessionAuthority.get(authoritativeDeviceId);
                            if (prevAuth !== orphanSessionId)
                                return;
                            this.sessionAuthority.delete(authoritativeDeviceId);
                            this.activeSessions.delete(authoritativeDeviceId);
                            try {
                                await this.persistSessionAuthority();
                            }
                            catch (err) {
                                this.sessionAuthority.set(authoritativeDeviceId, prevAuth);
                                throw err;
                            }
                        });
                        this.taskStore.failTasksForSupersededSession(authoritativeDeviceId, orphanSessionId, 'Stale session cleared on recovery preflight');
                    }
                    const persistedLocalTasks = await this.storage.listTasks({ backend: 'local' });
                    // Zero-await synchronous re-check immediately before committing the durable reservation.
                    const now = Date.now();
                    const ksNow = this.killSwitch.getState();
                    if (ksNow.globalEmergencyStop || ksNow.disableLocalAgentExecution || this.killSwitch.isDeviceRevoked(authoritativeDeviceId) ||
                        this.authManager.getDevice(authoritativeDeviceId)?.status === 'revoked') {
                        return Response.json({ admitted: false, reason: 'DEVICE_REVOKED_OR_KILL_SWITCH' }, { status: 403, headers: this.corsHeaders() });
                    }
                    const activeNow = this.getActiveSession(authoritativeDeviceId);
                    if (activeNow && (0, connection_health_policy_1.isSessionHealthy)(activeNow, now, connection_health_policy_1.HEARTBEAT_TTL_MS)) {
                        return Response.json({ admitted: false, reason: 'ACTIVE_SESSION_EXISTS' }, { status: 409, headers: this.corsHeaders() });
                    }
                    const localTasks = this.mergeLocalTasksSync(persistedLocalTasks);
                    const eligibility = (0, recovery_authority_1.evaluateDeviceRecoveryEligibility)(localTasks, authoritativeDeviceId);
                    if (!eligibility.eligible) {
                        return Response.json({
                            admitted: false,
                            reason: eligibility.reason,
                            blockingTaskIds: eligibility.blockingTaskIds
                        }, { status: 409, headers: this.corsHeaders() });
                    }
                    const tokenHash = (0, recovery_authority_1.sha256Hex)(rawToken);
                    const tokenId = val.payload.tokenId;
                    const existing = this.recoveryReservations.get(authoritativeDeviceId);
                    let nextReservation;
                    const ticket = (0, recovery_authority_1.mintRecoveryTicket)();
                    if (parsed.phase === 'renew') {
                        if (!existing || existing.status !== 'reserved' ||
                            now > (0, recovery_authority_1.getReservationFenceExpiry)(existing) ||
                            existing.recoveryEpoch !== parsed.recoveryEpoch ||
                            existing.tokenId !== tokenId || existing.tokenHash !== tokenHash ||
                            existing.previousInstanceId !== parsed.previousInstanceId ||
                            existing.newInstanceId !== parsed.newInstanceId ||
                            existing.previousBootFingerprint !== parsed.previousBootFingerprint ||
                            existing.currentBootFingerprint !== parsed.currentBootFingerprint) {
                            return Response.json({ admitted: false, reason: 'RECOVERY_RESERVATION_NOT_RENEWABLE' }, { status: 409, headers: this.corsHeaders() });
                        }
                        if (existing.renewalCount >= recovery_authority_1.MAX_RECOVERY_TICKET_RENEWALS) {
                            return Response.json({ admitted: false, reason: 'RECOVERY_RENEWAL_LIMIT_EXCEEDED' }, { status: 409, headers: this.corsHeaders() });
                        }
                        nextReservation = {
                            ...existing,
                            ticketHash: (0, recovery_authority_1.sha256Hex)(ticket),
                            nonce: parsed.nonce,
                            issuedAt: now,
                            expiresAt: now + recovery_authority_1.RECOVERY_TICKET_TTL_MS,
                            fenceExpiresAt: Math.max((0, recovery_authority_1.getReservationFenceExpiry)(existing), now + recovery_authority_1.RECOVERY_TICKET_TTL_MS),
                            renewalCount: existing.renewalCount + 1
                        };
                    }
                    else {
                        const fenceCheck = (0, recovery_authority_1.isReservationBlockingCompetingAccess)(existing, now);
                        if (fenceCheck.blocked && existing) {
                            const sup = parsed.supersedeInterruptedRecovery;
                            const canSupersede = !!sup &&
                                sup.interruptedInstanceId === existing.newInstanceId &&
                                sup.recoveryEpoch === existing.recoveryEpoch &&
                                sup.recoveryNonce === existing.nonce;
                            if (!canSupersede) {
                                return Response.json({ admitted: false, reason: 'ACTIVE_RECOVERY_RESERVATION_EXISTS' }, { status: 409, headers: this.corsHeaders() });
                            }
                        }
                        const cooldownMs = parsed.cooldownDelayMs || 0;
                        nextReservation = {
                            deviceId: authoritativeDeviceId,
                            recoveryEpoch: (existing?.recoveryEpoch || 0) + 1,
                            ticketHash: (0, recovery_authority_1.sha256Hex)(ticket),
                            nonce: parsed.nonce,
                            tokenId,
                            tokenHash,
                            previousInstanceId: parsed.previousInstanceId,
                            newInstanceId: parsed.newInstanceId,
                            previousBootFingerprint: parsed.previousBootFingerprint,
                            currentBootFingerprint: parsed.currentBootFingerprint,
                            issuedAt: now,
                            expiresAt: now + recovery_authority_1.RECOVERY_TICKET_TTL_MS,
                            fenceExpiresAt: now + Math.max(recovery_authority_1.RECOVERY_RESERVATION_BASE_FENCE_MS, recovery_authority_1.RECOVERY_TICKET_TTL_MS + cooldownMs),
                            renewalCount: 0,
                            status: 'reserved'
                        };
                    }
                    try {
                        await this.withAuthorityPersistLock(async () => {
                            const prevRes = this.recoveryReservations.get(authoritativeDeviceId);
                            this.recoveryReservations.set(authoritativeDeviceId, nextReservation);
                            try {
                                await this.persistRecoveryReservations();
                            }
                            catch (err) {
                                if (prevRes)
                                    this.recoveryReservations.set(authoritativeDeviceId, prevRes);
                                else
                                    this.recoveryReservations.delete(authoritativeDeviceId);
                                throw err;
                            }
                        });
                    }
                    catch {
                        return Response.json({ admitted: false, error: 'RECOVERY_PERSISTENCE_FAILED' }, { status: 500, headers: { ...this.corsHeaders(), 'Cache-Control': 'no-store' } });
                    }
                    this.auditLogger.log({
                        actor: authoritativeDeviceId,
                        actorType: 'device',
                        action: 'AGENT_RECOVERY_PREFLIGHT',
                        result: 'SUCCESS',
                        details: {
                            phase: parsed.phase,
                            recoveryEpoch: nextReservation.recoveryEpoch,
                            previousInstanceId: nextReservation.previousInstanceId,
                            newInstanceId: nextReservation.newInstanceId,
                            expiresAt: nextReservation.expiresAt,
                            fenceExpiresAt: nextReservation.fenceExpiresAt
                        }
                    });
                    return Response.json({
                        admitted: true,
                        deviceId: authoritativeDeviceId,
                        recoveryTicket: ticket,
                        recoveryEpoch: nextReservation.recoveryEpoch,
                        recoveryNonce: nextReservation.nonce,
                        expiresAt: nextReservation.expiresAt,
                        fenceExpiresAt: nextReservation.fenceExpiresAt,
                        ttlMs: recovery_authority_1.RECOVERY_TICKET_TTL_MS,
                        renewalCount: nextReservation.renewalCount
                    }, { headers: { ...this.corsHeaders(), 'Cache-Control': 'no-store' } });
                });
            }
            if ((url.pathname === '/mcp' || url.pathname === '/api/mcp/v1') && request.method === 'GET') {
                if (request.headers.get('MCP-Protocol-Version') === protocol_1.MCP_2026_VERSION) {
                    return new Response(null, {
                        status: 405,
                        headers: { ...this.corsHeaders(), 'Allow': 'POST', 'MCP-Protocol-Version': protocol_1.MCP_2026_VERSION }
                    });
                }
                const auth = await this.authenticate(request, true);
                if (auth.error)
                    return auth.error;
                if (!(request.headers.get('Accept') || '').includes('text/event-stream')) {
                    return new Response(null, { status: 405, headers: { ...this.corsHeaders(), 'Allow': 'POST' } });
                }
                return new Response(`event: endpoint\r\ndata: ${this.baseUrl}/mcp\r\n\r\n`, {
                    status: 200,
                    headers: { ...this.corsHeaders(), 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' }
                });
            }
            if ((url.pathname === '/mcp' || url.pathname === '/api/mcp/v1') && request.method === 'POST') {
                const auth = await this.authenticate(request, true);
                if (auth.error)
                    return auth.error;
                let body;
                try {
                    const text = await request.text();
                    body = text ? JSON.parse(text) : {};
                }
                catch {
                    return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, { status: 400, headers: this.corsHeaders() });
                }
                if (Array.isArray(body)) {
                    return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'JSON-RPC batches are not supported by this endpoint' } }, { status: 400, headers: this.corsHeaders() });
                }
                const validation = (0, protocol_1.validateMcpRequest)(request.headers, body);
                if ('status' in validation) {
                    return Response.json(validation.body, { status: validation.status, headers: this.corsHeaders() });
                }
                return this.processSingleMcpItem(body, auth.payload, validation.modern, validation.protocolVersion);
            }
            if (url.pathname === '/api/tasks' && request.method === 'POST') {
                const auth = await this.authenticate(request);
                if (auth.error)
                    return auth.error;
                const body = await request.json();
                try {
                    const result = await this.taskRouter.routeTaskSubmit(body, auth.payload.scopes, auth.payload.subjectId);
                    return Response.json(result, { status: 202 });
                }
                catch (err) {
                    if (err.message?.includes('AUTH_FORBIDDEN')) {
                        return Response.json({ error: err.message }, { status: 403 });
                    }
                    if (err.message?.startsWith('INVALID_') ||
                        err.message?.startsWith('EMERGENCY_') ||
                        err.message?.startsWith('KILL_SWITCH_') ||
                        err.message?.includes('EMERGENCY_DENY_ALL') ||
                        err.message?.startsWith('UNKNOWN_') ||
                        err.message?.startsWith('UNSUPPORTED_') ||
                        err.message?.startsWith('SCOPE_') ||
                        err.message?.startsWith('R2_USAGE_LIMIT_EXCEEDED')) {
                        return Response.json({ error: err.message }, { status: 400 });
                    }
                    throw err;
                }
            }
            if (url.pathname.startsWith('/api/tasks/') && request.method === 'GET') {
                const auth = await this.authenticate(request);
                if (auth.error)
                    return auth.error;
                if (!scope_checker_1.ScopeChecker.hasScope(auth.payload.scopes, 'tasks:read')) {
                    return Response.json({ error: 'FORBIDDEN' }, { status: 403 });
                }
                const taskId = decodeURIComponent(url.pathname.slice('/api/tasks/'.length));
                const task = this.taskStore.getTask(taskId);
                if (!scope_checker_1.ScopeChecker.canAccessTask(auth.payload.scopes, task)) {
                    return Response.json({ error: 'FORBIDDEN' }, { status: 403 });
                }
                return task ? Response.json(task) : Response.json({ error: 'TASK_NOT_FOUND' }, { status: 404 });
            }
            if (url.pathname.startsWith('/api/artifacts/') && request.method === 'GET') {
                const auth = await this.authenticate(request);
                if (auth.error)
                    return auth.error;
                if (!scope_checker_1.ScopeChecker.hasScope(auth.payload.scopes, 'artifacts:read') && !scope_checker_1.ScopeChecker.hasScope(auth.payload.scopes, 'tasks:read')) {
                    return Response.json({ error: 'FORBIDDEN' }, { status: 403 });
                }
                const artifactId = decodeURIComponent(url.pathname.slice('/api/artifacts/'.length));
                const meta = this.artifactStore.getArtifactMetadata(artifactId) || await this.storage.getArtifactMetadata(artifactId);
                if (!meta || !this.taskStore.isArtifactVisible(meta.taskId, meta.id))
                    return Response.json({ error: 'ARTIFACT_NOT_FOUND' }, { status: 404 });
                const parentTask = this.taskStore.getTask(meta.taskId);
                if (!scope_checker_1.ScopeChecker.canAccessTask(auth.payload.scopes, parentTask)) {
                    return Response.json({ error: 'FORBIDDEN' }, { status: 403 });
                }
                let content;
                try {
                    content = await this.r2Storage.getArtifact(meta);
                }
                catch (err) {
                    if (err?.message === 'ARTIFACT_PAYLOAD_INTEGRITY_FAILED') {
                        return Response.json({ error: 'ARTIFACT_PAYLOAD_INTEGRITY_FAILED' }, { status: 409 });
                    }
                    throw err;
                }
                if (content) {
                    return new Response(content, {
                        headers: {
                            'Content-Type': meta.mimeType || 'application/octet-stream',
                            'Content-Disposition': `attachment; filename="${meta.name.replace(/"/g, '')}"`
                        }
                    });
                }
                if (meta.preview !== undefined) {
                    return new Response(meta.preview, { headers: { 'Content-Type': meta.mimeType || 'text/plain; charset=utf-8' } });
                }
                return Response.json({ error: 'ARTIFACT_PAYLOAD_UNAVAILABLE' }, { status: 404 });
            }
            return new Response('Not Found', { status: 404 });
        }
        catch (err) {
            console.error('Unhandled exception in GatewayDurableObject fetch:', err);
            return Response.json({ error: 'INTERNAL_ERROR' }, { status: 500 });
        }
    }
    async webSocketMessage(ws, message) {
        await this.ready;
        try {
            const text = typeof message === 'string' ? message : new TextDecoder().decode(message);
            const msg = JSON.parse(text);
            if (msg.type === 'AGENT_REGISTER') {
                const val = this.authManager.validateToken(msg.token);
                if (!val.valid || !val.payload || val.payload.type !== 'device' || await this.storage.isTokenRevoked(val.payload.tokenId)) {
                    ws.send(JSON.stringify({
                        type: 'ERROR',
                        error: `AUTH_FAILED: Device token required (received ${val.payload?.type || 'invalid'})`
                    }));
                    ws.close(1008, 'Authentication failed');
                    return;
                }
                if (msg.deviceId && val.payload.subjectId !== msg.deviceId) {
                    ws.send(JSON.stringify({
                        type: 'ERROR',
                        error: `AUTH_FAILED: deviceId mismatch (token subject: ${val.payload.subjectId}, message deviceId: ${msg.deviceId})`
                    }));
                    ws.close(1008, 'Authentication failed');
                    return;
                }
                const authoritativeDeviceId = val.payload.subjectId;
                await this.withDeviceGate(authoritativeDeviceId, async () => {
                    if (this.killSwitch.isDeviceRevoked(authoritativeDeviceId) || this.authManager.getDevice(authoritativeDeviceId)?.status === 'revoked') {
                        ws.send(JSON.stringify({
                            type: 'ERROR',
                            error: 'DEVICE_REVOKED: Device is revoked'
                        }));
                        ws.close(1008, 'Device revoked');
                        return;
                    }
                    const requestedCaps = (Array.isArray(msg.capabilities) && msg.capabilities.length > 0)
                        ? msg.capabilities
                        : [...capabilities_1.LOCAL_EXECUTABLE_CAPABILITIES];
                    const executionPolicyRevision = typeof msg.executionPolicyRevision === 'string' && /^[a-f0-9]{32}$/.test(msg.executionPolicyRevision)
                        ? msg.executionPolicyRevision : undefined;
                    const authorizedCaps = requestedCaps.filter(cap => {
                        // Dedicated opt-in Git writer advertises no generic execution capability.
                        if (msg.supportsGitWrite === true || requestedCaps.includes('local:git_write'))
                            return cap === 'local:git_write' && requestedCaps.length === 1 && msg.supportsAttemptFencing === true &&
                                msg.supportsGitWrite === true && !!executionPolicyRevision && msg.platform === 'windows' &&
                                this.taskRouter.allowsStagedGitWriteDevice(authoritativeDeviceId) && val.payload.scopes.includes('local:git:write');
                        if (msg.supportsGitNetwork === true || requestedCaps.includes('local:git_network'))
                            return cap === 'local:git_network' && requestedCaps.length === 1 && msg.supportsAttemptFencing === true &&
                                msg.supportsGitNetwork === true && !!executionPolicyRevision && msg.platform === 'windows' &&
                                this.taskRouter.allowsStagedGitNetworkDevice(authoritativeDeviceId) && val.payload.scopes.includes('local:git:network');
                        if (!(0, capabilities_1.isLocalExecutableCapability)(cap))
                            return false;
                        if (cap === 'local:git_read' && (!Array.isArray(msg.capabilities) || !msg.capabilities.includes(cap) || msg.supportsAttemptFencing !== true))
                            return false;
                        if ((cap === 'local:run_tests' || cap === 'local:build_project' || cap === 'local:git_read') && !executionPolicyRevision)
                            return false;
                        const requiredScope = scope_checker_1.ScopeChecker.getRequiredScopeForCapability(cap);
                        if ((msg.supportsArtifactTransfer === true || msg.supportsLargeArtifactTransfer === true) && (cap === 'local:run_tests' || cap === 'local:build_project'))
                            return val.payload.scopes.includes(requiredScope);
                        return scope_checker_1.ScopeChecker.hasScope(val.payload.scopes, requiredScope);
                    });
                    // A healthy incumbent can only be replaced by the same authenticated process with a newer sequence.
                    const priorAttachment = ws.deserializeAttachment?.();
                    if (priorAttachment && 'sessionId' in priorAttachment && priorAttachment.sessionId) {
                        ws.close(1008, 'Already registered');
                        return;
                    }
                    if ((0, connection_health_policy_1.isPendingRegistrationAttachment)(priorAttachment) && Date.now() >= priorAttachment.registrationDeadlineAt) {
                        ws.close(1008, 'Registration timeout');
                        return;
                    }
                    if ((ws.readyState !== undefined && ws.readyState !== 1) || ws.closed === true) {
                        return;
                    }
                    let reconnectIdentity;
                    try {
                        reconnectIdentity = (0, connection_health_policy_1.parseReconnectIdentity)(msg);
                    }
                    catch {
                        ws.close(1008, 'Invalid reconnect identity');
                        return;
                    }
                    const regEntry = {
                        deviceId: authoritativeDeviceId,
                        closedDuringRegister: false
                    };
                    this.inFlightRegistrations.set(ws, regEntry);
                    try {
                        const recoveryClaim = (0, recovery_authority_1.extractRecoveryTicketClaim)(msg);
                        let persistedLocalTasks;
                        if (recoveryClaim.present || !(0, connection_health_policy_1.canResumeSession)(this.getActiveSession(authoritativeDeviceId), reconnectIdentity)) {
                            persistedLocalTasks = await this.storage.listTasks({ backend: 'local' });
                        }
                        if (regEntry.closedDuringRegister || (ws.readyState !== undefined && ws.readyState !== 1) || ws.closed === true) {
                            return;
                        }
                        // Zero-await atomic re-check immediately prior to consuming ticket and publishing session authority.
                        const now = Date.now();
                        const ks = this.killSwitch.getState();
                        if (this.killSwitch.isDeviceRevoked(authoritativeDeviceId) || this.authManager.getDevice(authoritativeDeviceId)?.status === 'revoked') {
                            ws.send(JSON.stringify({ type: 'ERROR', error: 'DEVICE_REVOKED: Device is revoked' }));
                            ws.close(1008, 'Device revoked');
                            return;
                        }
                        const incumbent = this.getActiveSession(authoritativeDeviceId);
                        const resume = (0, connection_health_policy_1.canResumeSession)(incumbent, reconnectIdentity);
                        if ((0, connection_health_policy_1.isSameReconnectIdentity)(incumbent, reconnectIdentity) && !resume) {
                            ws.close(1008, 'Stale reconnect sequence');
                            return;
                        }
                        if (incumbent && (0, connection_health_policy_1.isSessionHealthy)(incumbent, now) && !resume) {
                            ws.close(1008, reconnectIdentity ? 'Duplicate active device instance' : 'Duplicate active device session');
                            return;
                        }
                        const currentReservation = this.recoveryReservations.get(authoritativeDeviceId);
                        let consumedReservation;
                        let recoveryCommitPending = false;
                        let recoveryEpoch;
                        let recoveryNewInstanceId;
                        if (recoveryClaim.present) {
                            if (!recoveryClaim.valid || !recoveryClaim.claim) {
                                ws.send(JSON.stringify({ type: 'ERROR', error: `RECOVERY_REJECTED: ${recoveryClaim.reason}` }));
                                ws.close(1008, recoveryClaim.reason);
                                return;
                            }
                            if (ks.globalEmergencyStop || ks.disableLocalAgentExecution) {
                                ws.send(JSON.stringify({ type: 'ERROR', error: 'RECOVERY_REJECTED: KILL_SWITCH_ACTIVE' }));
                                ws.close(1008, 'Kill switch active');
                                return;
                            }
                            const ticketCheck = (0, recovery_authority_1.validateReservationForRegistration)(currentReservation, recoveryClaim.claim, authoritativeDeviceId, val.payload.tokenId, msg.token, now);
                            if (!ticketCheck.valid) {
                                ws.send(JSON.stringify({ type: 'ERROR', error: `RECOVERY_REJECTED: ${ticketCheck.reason}` }));
                                ws.close(1008, ticketCheck.reason);
                                return;
                            }
                            if (incumbent && (0, connection_health_policy_1.isSessionHealthy)(incumbent, now, connection_health_policy_1.HEARTBEAT_TTL_MS)) {
                                ws.send(JSON.stringify({ type: 'ERROR', error: 'RECOVERY_REJECTED: ACTIVE_SESSION_EXISTS' }));
                                ws.close(1008, 'Active session exists');
                                return;
                            }
                            const localTasks = this.mergeLocalTasksSync(persistedLocalTasks || []);
                            const eligibility = (0, recovery_authority_1.evaluateDeviceRecoveryEligibility)(localTasks, authoritativeDeviceId);
                            if (!eligibility.eligible) {
                                ws.send(JSON.stringify({ type: 'ERROR', error: `RECOVERY_REJECTED: ${eligibility.reason}` }));
                                ws.close(1008, eligibility.reason);
                                return;
                            }
                            consumedReservation = {
                                ...currentReservation,
                                status: 'consumed_pending_commit',
                                consumedAt: now,
                                commitFenceExpiresAt: now + recovery_authority_1.RECOVERY_COMMIT_FENCE_MS
                            };
                            recoveryCommitPending = true;
                            recoveryEpoch = consumedReservation.recoveryEpoch;
                            recoveryNewInstanceId = consumedReservation.newInstanceId;
                        }
                        else {
                            const fence = (0, recovery_authority_1.isReservationBlockingCompetingAccess)(currentReservation, now, resume ? incumbent?.sessionId : undefined);
                            if (fence.blocked) {
                                ws.send(JSON.stringify({ type: 'ERROR', error: fence.reason }));
                                ws.close(1008, 'Recovery fenced');
                                return;
                            }
                            if (!resume) {
                                const localTasks = this.mergeLocalTasksSync(persistedLocalTasks || []);
                                const eligibility = (0, recovery_authority_1.evaluateDeviceRecoveryEligibility)(localTasks, authoritativeDeviceId);
                                if (!eligibility.eligible && eligibility.reason === 'UNRESOLVED_MUTATION_AUDIT_REQUIRED') {
                                    ws.send(JSON.stringify({ type: 'ERROR', error: 'UNRESOLVED_MUTATION_AUDIT_REQUIRED' }));
                                    ws.close(1008, 'Unresolved mutation audit required');
                                    return;
                                }
                            }
                            else if (incumbent?.recoveryCommitPending) {
                                if (!currentReservation || currentReservation.status !== 'consumed_pending_commit' ||
                                    currentReservation.consumedBySessionId !== incumbent.sessionId ||
                                    currentReservation.recoveryEpoch !== incumbent.recoveryEpoch) {
                                    ws.send(JSON.stringify({ type: 'ERROR', error: 'RECOVERY_RESERVATION_MISSING' }));
                                    ws.close(1008, 'Recovery reservation missing');
                                    return;
                                }
                                if (now > (0, recovery_authority_1.getCommitFenceExpiry)(currentReservation)) {
                                    ws.send(JSON.stringify({ type: 'ERROR', error: 'RECOVERY_COMMIT_EXPIRED' }));
                                    ws.close(1008, 'Recovery commit expired');
                                    return;
                                }
                                consumedReservation = {
                                    ...currentReservation
                                };
                                recoveryCommitPending = true;
                                recoveryEpoch = currentReservation.recoveryEpoch;
                                recoveryNewInstanceId = currentReservation.newInstanceId;
                            }
                        }
                        const newSessionId = crypto.randomUUID();
                        if (consumedReservation) {
                            consumedReservation.consumedBySessionId = newSessionId;
                        }
                        const runnerInventory = (0, runner_inventory_1.sanitizeRunnerInventory)(msg.runnerInventory);
                        const effectivePolicyRevision = (runnerInventory && executionPolicyRevision && runnerInventory.policyRevision !== executionPolicyRevision)
                            ? undefined
                            : executionPolicyRevision;
                        const effectiveCaps = effectivePolicyRevision
                            ? authorizedCaps
                            : authorizedCaps.filter(c => !['local:run_tests', 'local:build_project', 'local:git_read', 'local:git_write', 'local:git_network'].includes(c));
                        const supportsLargeArtifactTransfer = !!this.largeArtifactTransfer && msg.supportsAttemptFencing === true &&
                            msg.supportsLargeArtifactTransfer === true && msg.largeArtifactProtocolVersion === large_artifact_manifest_1.LARGE_ARTIFACT_PROTOCOL_VERSION &&
                            effectiveCaps.some(cap => cap === 'local:run_tests' || cap === 'local:build_project');
                        const supportsGitNetwork = effectiveCaps.length === 1 && effectiveCaps[0] === 'local:git_network';
                        const attachmentData = {
                            sessionId: newSessionId,
                            supportsAttemptFencing: msg.supportsAttemptFencing === true,
                            supportsExecutionCancellation: msg.supportsAttemptFencing === true && msg.supportsExecutionCancellation === true,
                            supportsArtifactTransfer: !!this.artifactTransfer && msg.supportsAttemptFencing === true && msg.supportsArtifactTransfer === true && effectiveCaps.some(cap => cap === 'local:run_tests' || cap === 'local:build_project'),
                            supportsLargeArtifactTransfer,
                            ...(supportsLargeArtifactTransfer ? { largeArtifactProtocolVersion: large_artifact_manifest_1.LARGE_ARTIFACT_PROTOCOL_VERSION } : {}),
                            supportsGitNetwork,
                            ...(runnerInventory ? { runnerInventory } : {}),
                            executionPolicyRevision: effectivePolicyRevision,
                            ...reconnectIdentity,
                            ...(recoveryCommitPending ? { recoveryCommitPending, recoveryEpoch, recoveryNewInstanceId } : {}),
                            deviceId: authoritativeDeviceId,
                            name: msg.name || authoritativeDeviceId,
                            platform: msg.platform || 'windows',
                            capabilities: effectiveCaps,
                            connectedAt: now,
                            lastHeartbeatAt: now
                        };
                        let previousSessionId;
                        regEntry.sessionId = newSessionId;
                        try {
                            await this.withAuthorityPersistLock(async () => {
                                const priorReservation = this.recoveryReservations.get(authoritativeDeviceId);
                                const priorAuthority = this.sessionAuthority.get(authoritativeDeviceId);
                                previousSessionId = priorAuthority;
                                if (consumedReservation) {
                                    this.recoveryReservations.set(authoritativeDeviceId, consumedReservation);
                                }
                                this.sessionAuthority.set(authoritativeDeviceId, newSessionId);
                                try {
                                    if (consumedReservation) {
                                        await this.persistRecoveryAndSessionAuthorityAtomic();
                                    }
                                    else {
                                        await this.persistSessionAuthority();
                                    }
                                }
                                catch (err) {
                                    if (priorAuthority !== undefined)
                                        this.sessionAuthority.set(authoritativeDeviceId, priorAuthority);
                                    else
                                        this.sessionAuthority.delete(authoritativeDeviceId);
                                    if (consumedReservation) {
                                        if (priorReservation)
                                            this.recoveryReservations.set(authoritativeDeviceId, priorReservation);
                                        else
                                            this.recoveryReservations.delete(authoritativeDeviceId);
                                    }
                                    throw err;
                                }
                                if (regEntry.closedDuringRegister || (ws.readyState !== undefined && ws.readyState !== 1) || ws.closed === true) {
                                    if (priorAuthority !== undefined)
                                        this.sessionAuthority.set(authoritativeDeviceId, priorAuthority);
                                    else
                                        this.sessionAuthority.delete(authoritativeDeviceId);
                                    if (consumedReservation) {
                                        if (priorReservation)
                                            this.recoveryReservations.set(authoritativeDeviceId, priorReservation);
                                        else
                                            this.recoveryReservations.delete(authoritativeDeviceId);
                                    }
                                    if (consumedReservation) {
                                        await this.persistRecoveryAndSessionAuthorityAtomic().catch(() => { });
                                    }
                                    else {
                                        await this.persistSessionAuthority().catch(() => { });
                                    }
                                    regEntry.closedDuringRegister = true;
                                    return;
                                }
                                // Attach session metadata synchronously before leaving the lock so watchdog cannot observe authority without attachment.
                                ws.serializeAttachment(attachmentData);
                            });
                        }
                        catch {
                            if (!regEntry.closedDuringRegister && (ws.readyState === undefined || ws.readyState === 1) && !ws.closed) {
                                ws.send(JSON.stringify({ type: 'ERROR', error: 'RECOVERY_PERSISTENCE_FAILED' }));
                                ws.close(1011, 'Persistence failed');
                            }
                            return;
                        }
                        if (regEntry.closedDuringRegister) {
                            return;
                        }
                        // Session Fencing & Eviction: only evict prior sockets and fail old session tasks AFTER atomic durability succeeds.
                        const existingSockets = (this.ctx.getWebSockets ? this.ctx.getWebSockets() : []).filter((s) => {
                            if (s === ws)
                                return false;
                            const att = (typeof s.deserializeAttachment === 'function' ? s.deserializeAttachment() : null);
                            return att && att.deviceId === authoritativeDeviceId;
                        });
                        for (const oldWs of existingSockets) {
                            const oldAtt = (typeof oldWs.deserializeAttachment === 'function' ? oldWs.deserializeAttachment() : null);
                            if (oldAtt?.sessionId) {
                                this.taskStore.failTasksForSupersededSession(authoritativeDeviceId, oldAtt.sessionId, 'New registration superseded session');
                            }
                            try {
                                oldWs.close(1008, 'Superseded by new registration');
                            }
                            catch { }
                            this.auditLogger.log({
                                actor: authoritativeDeviceId,
                                actorType: 'device',
                                action: 'AGENT_SESSION_SUPERSEDED',
                                result: 'SUCCESS',
                                details: { oldSessionId: oldAtt?.sessionId, reason: 'Duplicate registration' }
                            });
                        }
                        if (previousSessionId)
                            this.taskStore.failTasksForSupersededSession(authoritativeDeviceId, previousSessionId, 'Stale session replaced');
                        this.activeSessions.set(authoritativeDeviceId, {
                            ...attachmentData,
                            socket: ws
                        });
                        this.authManager.rememberAuthenticatedDevice(msg.token, authoritativeDeviceId, msg.name || authoritativeDeviceId, effectiveCaps, msg.platform || 'windows');
                        this.authManager.updateDeviceStatus(authoritativeDeviceId, 'online');
                        this.authManager.updateDeviceHeartbeat(authoritativeDeviceId, now);
                        const devRecord = this.authManager.getDevice(authoritativeDeviceId);
                        if (devRecord) {
                            await this.storage.saveDevice(devRecord);
                        }
                        await this.storage.updateDeviceStatus(authoritativeDeviceId, 'online', now);
                        await this.storage.updateDeviceHeartbeat(authoritativeDeviceId, now);
                        await this.rearmUnifiedAlarm();
                        ws.send(JSON.stringify({
                            type: 'AGENT_REGISTERED',
                            messageId: msg.messageId || crypto.randomUUID(),
                            timestamp: Date.now(),
                            deviceId: authoritativeDeviceId,
                            sessionId: newSessionId,
                            supportsArtifactTransfer: !!this.artifactTransfer && msg.supportsAttemptFencing === true && msg.supportsArtifactTransfer === true && effectiveCaps.some(cap => cap === 'local:run_tests' || cap === 'local:build_project'),
                            supportsLargeArtifactTransfer,
                            ...(supportsLargeArtifactTransfer ? { largeArtifactProtocolVersion: large_artifact_manifest_1.LARGE_ARTIFACT_PROTOCOL_VERSION } : {}),
                            supportsGitWrite: effectiveCaps.length === 1 && effectiveCaps[0] === 'local:git_write',
                            supportsGitNetwork,
                            ...(recoveryCommitPending ? { recoveryCommitRequired: true, recoveryEpoch } : {})
                        }));
                    }
                    finally {
                        this.inFlightRegistrations.delete(ws);
                    }
                });
                return;
            }
            const attachment = (typeof ws.deserializeAttachment === 'function' ? ws.deserializeAttachment() : null);
            if (!attachment || !attachment.deviceId || !attachment.sessionId) {
                ws.send(JSON.stringify({ type: 'ERROR', error: 'AUTH_REQUIRED: Must authenticate with AGENT_REGISTER first' }));
                ws.close(1008, 'Unauthorized');
                return;
            }
            const authenticatedDeviceId = attachment.deviceId;
            const currentSessionId = attachment.sessionId;
            const authorizedCapabilities = attachment.capabilities || [];
            const supportsAttemptFencing = attachment.supportsAttemptFencing === true;
            const ownsAttempt = (taskId, attemptId) => !attachment.recoveryCommitPending && this.taskStore.ownsLocalAttempt(taskId, authenticatedDeviceId, currentSessionId, attemptId, supportsAttemptFencing);
            // Session Fencing Check: delayed events from an old superseded session must be rejected
            const activeSession = this.getActiveSession(authenticatedDeviceId);
            if (!activeSession || activeSession.sessionId !== currentSessionId || activeSession.socket !== ws) {
                const reason = this.sessionFenceReason(authenticatedDeviceId, ws);
                ws.send(JSON.stringify({ type: 'ERROR', error: reason === 'Session fenced: authority missing' ? 'SESSION_FENCED: Authority missing' : 'SESSION_FENCED: Session is no longer active' }));
                try {
                    ws.close(1008, reason);
                }
                catch { }
                this.auditLogger.log({
                    actor: authenticatedDeviceId,
                    actorType: 'device',
                    action: 'SESSION_FENCED_REJECT',
                    result: 'DENY',
                    details: { fencedSessionId: currentSessionId, activeSessionId: activeSession?.sessionId, reason, messageType: msg.type }
                });
                return;
            }
            if (this.killSwitch.isDeviceRevoked(authenticatedDeviceId) || this.authManager.getDevice(authenticatedDeviceId)?.status === 'revoked') {
                ws.send(JSON.stringify({ type: 'ERROR', error: 'DEVICE_REVOKED: Device is revoked' }));
                ws.close(1008, 'Device revoked');
                return;
            }
            if (!(0, connection_health_policy_1.isSessionHealthy)(attachment, Date.now(), connection_health_policy_1.HEARTBEAT_TTL_MS)) {
                ws.close(1000, 'Heartbeat timeout');
                return;
            }
            if (msg.type === 'AGENT_HEARTBEAT') {
                const cancellations = [];
                const now = Date.now();
                attachment.lastHeartbeatAt = Math.max(attachment.lastHeartbeatAt || 0, now);
                ws.serializeAttachment(attachment);
                if (activeSession) {
                    activeSession.lastHeartbeatAt = attachment.lastHeartbeatAt;
                }
                this.authManager.updateDeviceHeartbeat(authenticatedDeviceId, attachment.lastHeartbeatAt);
                await this.storage.updateDeviceHeartbeat(authenticatedDeviceId, attachment.lastHeartbeatAt);
                const postAwaitActive = this.getActiveSession(authenticatedDeviceId);
                if ((ws.readyState !== undefined && ws.readyState !== 1) || ws.closed === true ||
                    !postAwaitActive || postAwaitActive.sessionId !== currentSessionId || postAwaitActive.socket !== ws ||
                    this.killSwitch.isDeviceRevoked(authenticatedDeviceId) || this.authManager.getDevice(authenticatedDeviceId)?.status === 'revoked') {
                    return;
                }
                if (msg.activeTaskIds && Array.isArray(msg.activeTaskIds)) {
                    for (const tid of msg.activeTaskIds) {
                        const attemptId = Array.isArray(msg.activeTaskAttempts) ? msg.activeTaskAttempts.find(a => a.taskId === tid)?.attemptId : undefined;
                        if (ownsAttempt(tid, attemptId)) {
                            this.taskStore.renewLease(tid, authenticatedDeviceId, undefined, currentSessionId);
                            if (attachment.supportsExecutionCancellation && attemptId) {
                                const request = this.taskStore.getPendingExecutionCancellation(tid, authenticatedDeviceId, currentSessionId, attemptId);
                                if (request)
                                    cancellations.push(request);
                            }
                        }
                    }
                }
                ws.send(JSON.stringify({
                    type: 'AGENT_HEARTBEAT_ACK',
                    messageId: msg.messageId || crypto.randomUUID(),
                    timestamp: Date.now(),
                    ...(cancellations.length ? { cancellations } : {})
                }));
                return;
            }
            if (msg.type === 'AGENT_RECOVERY_COMMIT_ACK') {
                await this.withDeviceGate(authenticatedDeviceId, async () => {
                    const now = Date.now();
                    // Re-verify live session authority, socket ownership, revocation and health AFTER acquiring Device Gate.
                    const latestAtt = (typeof ws.deserializeAttachment === 'function' ? ws.deserializeAttachment() : null);
                    const latestActive = this.getActiveSession(authenticatedDeviceId);
                    if (!latestAtt || latestAtt.deviceId !== authenticatedDeviceId || latestAtt.sessionId !== currentSessionId ||
                        this.sessionAuthority.get(authenticatedDeviceId) !== currentSessionId ||
                        !latestActive || latestActive.sessionId !== currentSessionId || latestActive.socket !== ws) {
                        const reason = this.sessionFenceReason(authenticatedDeviceId, ws);
                        ws.send(JSON.stringify({ type: 'ERROR', error: reason === 'Session fenced: authority missing' ? 'SESSION_FENCED: Authority missing' : 'SESSION_FENCED: Session is no longer active' }));
                        try {
                            ws.close(1008, reason);
                        }
                        catch { }
                        return;
                    }
                    if (this.killSwitch.isDeviceRevoked(authenticatedDeviceId) || this.authManager.getDevice(authenticatedDeviceId)?.status === 'revoked') {
                        ws.send(JSON.stringify({ type: 'ERROR', error: 'DEVICE_REVOKED: Device is revoked' }));
                        try {
                            ws.close(1008, 'Device revoked');
                        }
                        catch { }
                        return;
                    }
                    if (!(0, connection_health_policy_1.isSessionHealthy)(latestAtt, now, connection_health_policy_1.HEARTBEAT_TTL_MS)) {
                        try {
                            ws.close(1000, 'Heartbeat timeout');
                        }
                        catch { }
                        return;
                    }
                    // Strict identity validation: require exact deviceId, sessionId, and recoveryEpoch.
                    if (msg.deviceId !== authenticatedDeviceId ||
                        msg.sessionId !== currentSessionId ||
                        !Number.isSafeInteger(msg.recoveryEpoch) || msg.recoveryEpoch < 1) {
                        ws.send(JSON.stringify({ type: 'ERROR', error: 'RECOVERY_COMMIT_IDENTITY_MISMATCH' }));
                        return;
                    }
                    const existingRes = this.recoveryReservations.get(authenticatedDeviceId);
                    if (!existingRes) {
                        ws.send(JSON.stringify({ type: 'ERROR', error: 'RECOVERY_RESERVATION_MISSING' }));
                        return;
                    }
                    if (existingRes.recoveryEpoch !== msg.recoveryEpoch) {
                        ws.send(JSON.stringify({ type: 'ERROR', error: 'RECOVERY_COMMIT_EPOCH_MISMATCH' }));
                        return;
                    }
                    if (existingRes.status === 'committed') {
                        // Strict idempotent handling for duplicate ACK on the exact already-committed session & epoch.
                        if (existingRes.consumedBySessionId === currentSessionId &&
                            latestAtt.recoveryEpoch === msg.recoveryEpoch &&
                            latestAtt.recoveryCommitPending === false) {
                            ws.send(JSON.stringify({
                                type: 'AGENT_RECOVERY_COMMITTED',
                                messageId: msg.messageId || crypto.randomUUID(),
                                timestamp: now,
                                deviceId: authenticatedDeviceId,
                                sessionId: currentSessionId,
                                recoveryEpoch: existingRes.recoveryEpoch
                            }));
                            return;
                        }
                        ws.send(JSON.stringify({ type: 'ERROR', error: 'RECOVERY_COMMIT_STATE_MISMATCH' }));
                        return;
                    }
                    if (existingRes.status !== 'consumed_pending_commit') {
                        ws.send(JSON.stringify({ type: 'ERROR', error: 'RECOVERY_COMMIT_RESERVATION_NOT_PENDING' }));
                        return;
                    }
                    if (latestAtt.recoveryCommitPending !== true || latestAtt.recoveryEpoch !== existingRes.recoveryEpoch) {
                        ws.send(JSON.stringify({ type: 'ERROR', error: 'RECOVERY_COMMIT_NOT_PENDING_ON_SESSION' }));
                        return;
                    }
                    if (!existingRes.consumedBySessionId || existingRes.consumedBySessionId !== currentSessionId) {
                        ws.send(JSON.stringify({ type: 'ERROR', error: 'RECOVERY_COMMIT_SESSION_MISMATCH' }));
                        return;
                    }
                    if (now > (0, recovery_authority_1.getCommitFenceExpiry)(existingRes)) {
                        ws.send(JSON.stringify({ type: 'ERROR', error: 'RECOVERY_COMMIT_EXPIRED' }));
                        try {
                            ws.close(1008, 'Recovery commit expired');
                        }
                        catch { }
                        return;
                    }
                    const committedRes = {
                        ...existingRes,
                        status: 'committed',
                        committedAt: now
                    };
                    try {
                        await this.withAuthorityPersistLock(async () => {
                            const prevRes = this.recoveryReservations.get(authenticatedDeviceId);
                            this.recoveryReservations.set(authenticatedDeviceId, committedRes);
                            try {
                                await this.persistRecoveryReservations();
                            }
                            catch (err) {
                                if (prevRes)
                                    this.recoveryReservations.set(authenticatedDeviceId, prevRes);
                                else
                                    this.recoveryReservations.delete(authenticatedDeviceId);
                                throw err;
                            }
                        });
                    }
                    catch {
                        ws.send(JSON.stringify({ type: 'ERROR', error: 'RECOVERY_COMMIT_PERSISTENCE_FAILED' }));
                        return;
                    }
                    latestAtt.recoveryCommitPending = false;
                    ws.serializeAttachment(latestAtt);
                    latestActive.recoveryCommitPending = false;
                    ws.send(JSON.stringify({
                        type: 'AGENT_RECOVERY_COMMITTED',
                        messageId: msg.messageId || crypto.randomUUID(),
                        timestamp: Date.now(),
                        deviceId: authenticatedDeviceId,
                        sessionId: currentSessionId,
                        recoveryEpoch: existingRes.recoveryEpoch
                    }));
                });
                return;
            }
            if (msg.type === 'TASK_CLAIM_POLL') {
                const curRes = this.recoveryReservations.get(authenticatedDeviceId);
                if (attachment.recoveryCommitPending ||
                    (curRes && curRes.status === 'consumed_pending_commit' && curRes.consumedBySessionId === currentSessionId)) {
                    ws.send(JSON.stringify({
                        type: 'ERROR',
                        messageId: msg.messageId || crypto.randomUUID(),
                        timestamp: Date.now(),
                        error: 'RECOVERY_COMMIT_REQUIRED: Local recovery journal commit acknowledgement required before polling tasks'
                    }));
                    return;
                }
                const claimFence = (0, recovery_authority_1.isReservationBlockingCompetingAccess)(curRes, Date.now(), currentSessionId);
                if (claimFence.blocked) {
                    ws.send(JSON.stringify({
                        type: 'ERROR',
                        messageId: msg.messageId || crypto.randomUUID(),
                        timestamp: Date.now(),
                        error: claimFence.reason
                    }));
                    return;
                }
                // Only healthy, non-stale sessions are eligible to claim tasks
                if (!(0, connection_health_policy_1.isSessionHealthy)(attachment, Date.now(), connection_health_policy_1.HEARTBEAT_TTL_MS)) {
                    return;
                }
                this.taskStore.recoverStaleTasks();
                // Execution capabilities must be both session-authorized and currently requested by the agent.
                if (attachment.executionPolicyRevision && msg.executionPolicyRevision !== attachment.executionPolicyRevision) {
                    attachment.executionPolicyRevision = undefined;
                    ws.serializeAttachment(attachment);
                }
                const claimCapabilities = authorizedCapabilities.filter(cap => {
                    if (cap !== 'local:run_tests' && cap !== 'local:build_project' && cap !== 'local:git_read' && cap !== 'local:git_write' && cap !== 'local:git_network')
                        return true;
                    return !!attachment.executionPolicyRevision && Array.isArray(msg.supportedCapabilities) && msg.supportedCapabilities.includes(cap);
                });
                const task = this.taskStore.claimTask(authenticatedDeviceId, claimCapabilities, undefined, currentSessionId, supportsAttemptFencing, attachment.executionPolicyRevision, attachment.supportsArtifactTransfer === true, attachment.supportsLargeArtifactTransfer === true);
                if (task) {
                    ws.send(JSON.stringify({
                        type: 'TASK_ASSIGNED',
                        messageId: msg.messageId || crypto.randomUUID(),
                        timestamp: Date.now(),
                        task
                    }));
                }
                return;
            }
            if (msg.type === 'TASK_ACK') {
                if (!ownsAttempt(msg.taskId, msg.attemptId)) {
                    ws.send(JSON.stringify({ type: 'ERROR', error: 'LEASE_VIOLATION: Task lease not owned by device session' }));
                    return;
                }
                this.taskStore.acknowledgeTask(msg.taskId, authenticatedDeviceId, currentSessionId);
                return;
            }
            if (msg.type === 'TASK_PROGRESS') {
                if (ownsAttempt(msg.taskId, msg.attemptId)) {
                    this.taskStore.startTask(msg.taskId, authenticatedDeviceId, currentSessionId);
                    this.taskStore.appendLogs(msg.taskId, [`[PROGRESS] ${msg.stage} ${msg.percent !== undefined ? msg.percent + '%' : ''}`]);
                }
                return;
            }
            if (msg.type === 'TASK_LOG_APPEND') {
                if (ownsAttempt(msg.taskId, msg.attemptId)) {
                    this.taskStore.appendLogs(msg.taskId, msg.lines);
                }
                return;
            }
            if ((0, artifact_transfer_protocol_1.isArtifactTransferRequest)(msg)) {
                const session = { deviceId: authenticatedDeviceId, sessionId: currentSessionId, policyRevision: attachment.executionPolicyRevision };
                const allowed = () => this.getActiveSession(authenticatedDeviceId)?.socket === ws &&
                    this.artifactSessionAllowed({ ...session, taskId: msg.taskId, attemptId: msg.attemptId });
                const ack = await (0, artifact_transfer_protocol_1.handleArtifactTransferMessage)(this.artifactTransfer, msg, session, allowed);
                if (msg.type === 'ARTIFACT_FINISH' && ack.ok) {
                    await this.rearmUnifiedAlarm().catch(() => { });
                }
                if (this.getActiveSession(authenticatedDeviceId)?.socket === ws) {
                    try {
                        ws.send(JSON.stringify(ack));
                    }
                    catch { }
                }
                return;
            }
            if ((0, large_artifact_protocol_1.isLargeArtifactTransferRequest)(msg)) {
                const session = { deviceId: authenticatedDeviceId, sessionId: currentSessionId, policyRevision: attachment.executionPolicyRevision };
                const allowed = () => this.getActiveSession(authenticatedDeviceId)?.socket === ws &&
                    this.largeArtifactSessionAllowed({ ...session, taskId: msg.taskId, attemptId: msg.attemptId });
                const ack = await (0, large_artifact_protocol_1.handleLargeArtifactTransferMessage)(this.largeArtifactTransfer, msg, session, allowed);
                if ((msg.type === 'LARGE_ARTIFACT_BEGIN' || msg.type === 'LARGE_ARTIFACT_FINISH') && ack.ok) {
                    await this.rearmUnifiedAlarm().catch(() => { });
                }
                if (this.getActiveSession(authenticatedDeviceId)?.socket === ws) {
                    try {
                        ws.send(JSON.stringify(ack));
                    }
                    catch { }
                }
                return;
            }
            if (msg.type === 'GIT_WRITE_COMPLETE') {
                let ok = false;
                try {
                    ok = !attachment.recoveryCommitPending && supportsAttemptFencing && authorizedCapabilities.length === 1 && authorizedCapabilities[0] === 'local:git_write' &&
                        this.killSwitch.isExecutionAllowed('local', authenticatedDeviceId).allowed &&
                        this.taskStore.completeStagedGitWrite(msg.taskId, msg.result, authenticatedDeviceId, currentSessionId, attachment.executionPolicyRevision, msg.attemptId);
                }
                catch { }
                ws.send(JSON.stringify({ type: 'GIT_WRITE_ACK', messageId: msg.messageId, taskId: msg.taskId, attemptId: msg.attemptId, ok }));
                return;
            }
            if (msg.type === 'GIT_NETWORK_COMPLETE') {
                let ok = false;
                try {
                    ok = !attachment.recoveryCommitPending && supportsAttemptFencing && authorizedCapabilities.length === 1 && authorizedCapabilities[0] === 'local:git_network' &&
                        this.killSwitch.isExecutionAllowed('local', authenticatedDeviceId).allowed &&
                        this.taskStore.completeStagedGitNetwork(msg.taskId, msg.result, authenticatedDeviceId, currentSessionId, attachment.executionPolicyRevision, msg.attemptId);
                }
                catch { }
                ws.send(JSON.stringify({ type: 'GIT_NETWORK_ACK', messageId: msg.messageId, taskId: msg.taskId, attemptId: msg.attemptId, ok }));
                return;
            }
            if (msg.type === 'TASK_COMPLETE') {
                if (!ownsAttempt(msg.taskId, msg.attemptId)) {
                    ws.send(JSON.stringify({ type: 'ERROR', error: 'LEASE_VIOLATION: Task lease not owned by device session' }));
                    return;
                }
                if (!this.taskStore.completeTask(msg.taskId, msg.result, authenticatedDeviceId, currentSessionId)) {
                    ws.send(JSON.stringify({ type: 'ERROR', error: 'TASK_COMPLETION_DENIED' }));
                }
                return;
            }
            if (msg.type === 'TASK_CANCEL_CONFIRMED') {
                if (attachment.supportsExecutionCancellation && ownsAttempt(msg.taskId, msg.attemptId)) {
                    this.taskStore.confirmExecutionCancellation(msg.taskId, authenticatedDeviceId, currentSessionId, msg.attemptId, msg.requestId);
                }
                return;
            }
            if (msg.type === 'TASK_FAIL') {
                if (!ownsAttempt(msg.taskId, msg.attemptId)) {
                    ws.send(JSON.stringify({ type: 'ERROR', error: 'LEASE_VIOLATION: Task lease not owned by device session' }));
                    return;
                }
                this.taskStore.failTask(msg.taskId, msg.error, { retryable: msg.retryable ?? false, deviceId: authenticatedDeviceId, sessionId: currentSessionId });
                return;
            }
        }
        catch (err) {
            if (err instanceof Error && err.message.startsWith('LOCAL_TASK_PERSISTENCE_UNAVAILABLE:')) {
                try {
                    ws.send(JSON.stringify({ type: 'ERROR', error: 'LOCAL_TASK_PERSISTENCE_UNAVAILABLE: Local dispatch requires durable state reconciliation.' }));
                }
                catch { }
                return;
            }
            console.error('Error handling WebSocket message in Durable Object:', err);
        }
    }
    async webSocketClose(ws, code, reason) {
        await this.ready;
        await this.handleSocketDisconnect(ws, 'CLOSE', code, reason);
    }
    async webSocketError(ws, error) {
        await this.ready;
        await this.handleSocketDisconnect(ws, 'ERROR', 1006, error?.message || String(error));
    }
    async handleSocketDisconnect(ws, source, code, reason, staleCheckNow) {
        const att = (typeof ws.deserializeAttachment === 'function' ? ws.deserializeAttachment() : null);
        const inFlight = this.inFlightRegistrations.get(ws);
        if (inFlight) {
            inFlight.closedDuringRegister = true;
        }
        const deviceId = att?.deviceId || inFlight?.deviceId;
        if (!deviceId)
            return false;
        return await this.withDeviceGate(deviceId, () => this.handleSocketDisconnectUnderGate(ws, source, code, reason, staleCheckNow));
    }
    async handleSocketDisconnectUnderGate(ws, source, code, reason, staleCheckNow) {
        const att = (typeof ws.deserializeAttachment === 'function' ? ws.deserializeAttachment() : null);
        const inFlight = this.inFlightRegistrations.get(ws);
        const deviceId = att?.deviceId || inFlight?.deviceId;
        const sessionId = att?.sessionId || inFlight?.sessionId;
        if (!deviceId || !sessionId)
            return false;
        if (staleCheckNow !== undefined) {
            const revoked = this.killSwitch.isDeviceRevoked(deviceId) || this.authManager.getDevice(deviceId)?.status === 'revoked';
            if (att && (0, connection_health_policy_1.isSessionHealthy)(att, staleCheckNow, connection_health_policy_1.HEARTBEAT_TTL_MS) && !revoked) {
                return false;
            }
        }
        // A closed or stale session must never be restored from its attachment.
        if (this.sessionAuthority.get(deviceId) === sessionId) {
            let cleared = false;
            await this.withAuthorityPersistLock(async () => {
                if (this.sessionAuthority.get(deviceId) !== sessionId)
                    return;
                this.sessionAuthority.delete(deviceId);
                this.activeSessions.delete(deviceId);
                try {
                    await this.persistSessionAuthority();
                    cleared = true;
                }
                catch (err) {
                    this.sessionAuthority.set(deviceId, sessionId);
                    throw err;
                }
            });
            if (!cleared)
                return false;
            try {
                this.taskStore.failTasksForSupersededSession(deviceId, sessionId, 'Connection ended');
            }
            catch (err) {
                if (!(err instanceof Error) || !err.message.startsWith('LOCAL_TASK_PERSISTENCE_UNAVAILABLE:'))
                    throw err;
                // Authority has already been invalidated. Keep dispatch blocked while
                // allowing offline status reconciliation to finish.
            }
            if (!this.sessionAuthority.has(deviceId) && !this.killSwitch.isDeviceRevoked(deviceId) && this.authManager.getDevice(deviceId)?.status !== 'revoked') {
                this.authManager.updateDeviceStatus(deviceId, 'offline');
                await this.storage.updateDeviceStatus(deviceId, 'offline');
            }
        }
        this.auditLogger.log({
            actor: deviceId,
            actorType: 'device',
            action: source === 'CLOSE' ? 'AGENT_DISCONNECT' : 'AGENT_ERROR',
            result: 'SUCCESS',
            details: { sessionId, code, reason }
        });
        return true;
    }
    async authenticate(request, requireMcpAccess = false) {
        const authHeader = request.headers.get('Authorization');
        if (!authHeader?.startsWith('Bearer ')) {
            return {
                error: new Response(JSON.stringify({ error: 'AUTH_REQUIRED', message: 'OAuth Bearer token required' }), {
                    status: 401,
                    headers: {
                        ...this.corsHeaders(),
                        'Content-Type': 'application/json',
                        'WWW-Authenticate': `Bearer resource_metadata="${this.baseUrl}/.well-known/oauth-protected-resource/mcp"`
                    }
                })
            };
        }
        const validation = this.authManager.validateToken(authHeader.substring(7));
        if (!validation.valid || !validation.payload) {
            return {
                error: new Response(JSON.stringify({ error: 'AUTH_INVALID', message: validation.error }), {
                    status: 401,
                    headers: {
                        ...this.corsHeaders(),
                        'Content-Type': 'application/json',
                        'WWW-Authenticate': 'Bearer error="invalid_token"'
                    }
                })
            };
        }
        const payload = validation.payload;
        if (payload.metadata?.purpose === 'refresh_token') {
            return {
                error: new Response(JSON.stringify({ error: 'AUTH_INVALID', message: 'Refresh tokens cannot be used as bearer access tokens' }), {
                    status: 401,
                    headers: {
                        ...this.corsHeaders(),
                        'Content-Type': 'application/json',
                        'WWW-Authenticate': 'Bearer error="invalid_token"'
                    }
                })
            };
        }
        if (payload.metadata?.purpose === 'access_token' && payload.metadata?.resource && payload.metadata.resource !== `${this.baseUrl}/mcp`) {
            return {
                error: Response.json({ error: 'AUTH_INVALID', message: 'Access token is bound to a different resource' }, { status: 401, headers: this.corsHeaders() })
            };
        }
        if (this.authManager.isTokenRevoked(payload.tokenId) || await this.storage.isTokenRevoked(payload.tokenId)) {
            return {
                error: Response.json({ error: 'TOKEN_REVOKED' }, { status: 401, headers: { ...this.corsHeaders(), 'WWW-Authenticate': 'Bearer error="invalid_token"' } })
            };
        }
        if (requireMcpAccess && !scope_checker_1.ScopeChecker.hasScope(payload.scopes, 'mcp:access')) {
            return {
                error: Response.json({ error: 'AUTH_FORBIDDEN', message: 'mcp:access scope required' }, { status: 403, headers: this.corsHeaders() })
            };
        }
        return { payload };
    }
    getToolsList() {
        return [
            ...tools.getCanonicalToolsList(),
            reliability_tools_1.REMOTE_TASK_WAIT_TOOL,
            ...(this.taskRouter.hasStagedToolchainRules() ? [tools.STAGED_TOOLCHAIN_TOOL] : []),
            ...(this.taskRouter.hasStagedGitWriteRules() ? [tools.STAGED_GIT_WRITE_TOOL] : []),
            ...(this.taskRouter.hasStagedGitNetworkRules() ? [tools.STAGED_GIT_NETWORK_TOOL] : [])
        ];
    }
    requireSwarmScope(auth) {
        if (!scope_checker_1.ScopeChecker.hasScope(auth.scopes, 'swarm:dispatch')) {
            throw new Error('AUTH_FORBIDDEN: swarm:dispatch scope required');
        }
    }
    async callLegacyChatSwarmTool(toolName, args, auth) {
        if (!toolName.startsWith('chat_swarm_'))
            return { handled: false };
        this.requireSwarmScope(auth);
        switch (toolName) {
            case 'chat_swarm_create':
                return { handled: true, result: await this.chatSwarmCompat.create(args || {}) };
            case 'chat_swarm_join':
                return { handled: true, result: await this.chatSwarmCompat.join(args || {}) };
            case 'chat_swarm_dock': {
                const status = await this.chatSwarmCompat.status(args.workerToken);
                await this.chatSwarmCompat.setDockOnline(args.workerToken, true);
                return {
                    handled: true,
                    result: {
                        ok: true,
                        swarmId: status.swarmId,
                        workerId: status.workerId,
                        workerToken: args.workerToken,
                        dockStreamUrl: `${this.baseUrl}/chat-swarm/worker-events`,
                        workerDock: true
                    }
                };
            }
            case 'chat_swarm_join_browser': {
                const joined = await this.chatSwarmCompat.join(args || {});
                const binding = await this.chatSwarmCompat.enableBrowserWake(joined.workerToken);
                return {
                    handled: true,
                    result: {
                        ...joined,
                        browserBindCode: binding.bindCode,
                        browserBindExpiresAt: binding.expiresAt,
                        marker: `[[CHAT_SWARM_BIND:${binding.bindCode}]]`,
                        browserMode: true
                    }
                };
            }
            case 'chat_swarm_status':
                return { handled: true, result: await this.chatSwarmCompat.status(args.token) };
            case 'chat_swarm_resize':
                return { handled: true, result: await this.chatSwarmCompat.resize(args) };
            case 'chat_swarm_dispatch':
                return { handled: true, result: await this.chatSwarmCompat.dispatch(args) };
            case 'chat_swarm_claim':
                return { handled: true, result: await this.chatSwarmCompat.next({ workerToken: args.workerToken, waitMs: 0 }) };
            case 'chat_swarm_ack':
                return { handled: true, result: await this.chatSwarmCompat.acknowledge(args) };
            case 'chat_swarm_next':
                return {
                    handled: true,
                    result: await this.chatSwarmCompat.next({ workerToken: args.workerToken, waitMs: args.waitMs ?? SWARM_CHECKPOINT_WAIT_MS })
                };
            case 'chat_swarm_recover':
                return {
                    handled: true,
                    result: await this.chatSwarmCompat.next({ workerToken: args.workerToken, waitMs: Math.min(args.waitMs ?? SWARM_CHECKPOINT_WAIT_MS, SWARM_CHECKPOINT_WAIT_MS) })
                };
            case 'chat_swarm_submit_once':
                return { handled: true, result: await this.chatSwarmCompat.submit({ ...args, waitForNextMs: 0 }) };
            case 'chat_swarm_submit':
                return { handled: true, result: await this.chatSwarmCompat.submit({ ...args, waitForNextMs: SWARM_CHECKPOINT_WAIT_MS }) };
            case 'chat_swarm_collect':
                return { handled: true, result: await this.chatSwarmCompat.collect(args) };
            case 'chat_swarm_cancel':
                return { handled: true, result: await this.chatSwarmCompat.cancel(args) };
            case 'chat_swarm_recycle_worker':
                return { handled: true, result: await this.chatSwarmCompat.recycleWorker(args) };
            case 'chat_swarm_leave':
                return { handled: true, result: await this.chatSwarmCompat.leave(args.workerToken) };
            case 'chat_swarm_close':
                return { handled: true, result: await this.chatSwarmCompat.close(args) };
            case 'chat_swarm_wake_bridge':
                return {
                    handled: true,
                    result: {
                        ok: true,
                        wakeBridge: 'cloudflare-durable-object',
                        baseUrl: this.baseUrl,
                        bindUrl: `${this.baseUrl}/chat-swarm/browser-bind`,
                        directJoinUrl: `${this.baseUrl}/chat-swarm/browser-direct-join`,
                        claimUrl: `${this.baseUrl}/chat-swarm/browser-claim`,
                        eventsUrl: `${this.baseUrl}/chat-swarm/browser-events`,
                        workerEventsUrl: `${this.baseUrl}/chat-swarm/worker-events`
                    }
                };
            case 'chat_swarm_runtime_status':
                return { handled: false };
            default:
                return { handled: false };
        }
    }
    async processSingleMcpItem(body, auth, modern, protocolVersion) {
        const method = body?.method;
        const params = body?.params || {};
        const id = body?.id !== undefined ? body.id : null;
        const jsonrpc = body?.jsonrpc || '2.0';
        const headers = (0, protocol_1.mcpResponseHeaders)(modern, protocolVersion);
        const caller = { scopes: auth.scopes, subjectId: auth.subjectId };
        const wrap = (value) => modern ? (0, protocol_1.modernResult)(value) : value;
        const wrapList = (value) => modern
            ? (0, protocol_1.modernCacheableResult)(value, { ttlMs: 0, cacheScope: 'private' })
            : value;
        if (method === 'server/discover') {
            if (!modern) {
                return Response.json({ jsonrpc, id, error: { code: -32601, message: 'server/discover requires MCP 2026-07-28' } }, { status: 404, headers });
            }
            return Response.json({
                jsonrpc,
                id,
                result: (0, protocol_1.modernCacheableResult)({
                    supportedVersions: [...protocol_1.MCP_SUPPORTED_MODERN_VERSIONS],
                    capabilities: {
                        tools: { listChanged: false },
                        resources: { listChanged: false },
                        prompts: { listChanged: false }
                    },
                    _meta: {
                        'io.modelcontextprotocol/serverInfo': { name: 'DevSpace Ultra vNext', version: '2.1.0' }
                    },
                    tools: this.getToolsList(),
                    instructions: 'Secure DevSpace Ultra gateway for durable remote tasks, Kaggle compute, local agents and Chat Swarm.'
                }, { ttlMs: 0, cacheScope: 'private' })
            }, { headers });
        }
        if (method === 'initialize') {
            if (modern) {
                return Response.json({ jsonrpc, id, error: { code: -32601, message: 'initialize is not part of MCP 2026-07-28 stateless transport; use server/discover' } }, { status: 404, headers });
            }
            return Response.json({
                jsonrpc,
                id,
                result: {
                    protocolVersion,
                    capabilities: {
                        tools: { listChanged: false },
                        resources: { subscribe: false, listChanged: false },
                        prompts: { listChanged: false }
                    },
                    serverInfo: { name: 'DevSpace Ultra vNext', version: '2.1.0' },
                    tools: this.getToolsList()
                }
            }, { headers });
        }
        if (method === 'notifications/initialized' || method === 'initialized') {
            return new Response(null, { status: 204, headers });
        }
        if (method === 'ping')
            return Response.json({ jsonrpc, id, result: wrap({}) }, { headers });
        if (method === 'tools/list')
            return Response.json({ jsonrpc, id, result: wrapList({ tools: this.getToolsList() }) }, { headers });
        if (method === 'resources/list')
            return Response.json({ jsonrpc, id, result: wrapList({ resources: [] }) }, { headers });
        if (method === 'prompts/list')
            return Response.json({ jsonrpc, id, result: wrapList({ prompts: [] }) }, { headers });
        if (method === 'tools/call') {
            try {
                const toolName = params?.name;
                const args = params?.arguments || {};
                const legacy = await this.callLegacyChatSwarmTool(toolName, args, auth);
                let result;
                if (legacy.handled) {
                    result = legacy.result;
                }
                else {
                    switch (toolName) {
                        case 'remote_task_submit':
                            result = await this.mcpHandlers.handleRemoteTaskSubmit(args, caller);
                            break;
                        case 'remote_task_status':
                            result = await this.mcpHandlers.handleRemoteTaskStatus(args, caller);
                            break;
                        case 'task_inventory':
                            result = await this.mcpHandlers.handleTaskInventory(args, caller);
                            break;
                        case 'remote_task_wait':
                            result = await (0, reliability_tools_1.handleRemoteTaskWait)(this.taskStore, args, caller.scopes);
                            break;
                        case 'remote_task_logs':
                            result = await this.mcpHandlers.handleRemoteTaskLogs(args, caller);
                            break;
                        case 'remote_task_artifacts':
                            result = await this.mcpHandlers.handleRemoteTaskArtifacts(args, caller);
                            break;
                        case 'remote_task_cancel':
                            result = await this.mcpHandlers.handleRemoteTaskCancel(args, caller);
                            break;
                        case 'kaggle_run':
                            result = await this.mcpHandlers.handleKaggleRun(args, caller);
                            break;
                        case 'kaggle_status':
                            result = await this.mcpHandlers.handleKaggleStatus(args, caller);
                            break;
                        case 'kaggle_logs':
                            result = await this.mcpHandlers.handleKaggleLogs(args, caller);
                            break;
                        case 'kaggle_result':
                            result = await this.mcpHandlers.handleKaggleResult(args, caller);
                            break;
                        case 'kaggle_project_list':
                            result = await this.mcpHandlers.handleKaggleProjectList(args, caller);
                            break;
                        case 'kaggle_project_get':
                            result = await this.mcpHandlers.handleKaggleProjectGet(args, caller);
                            break;
                        case 'kaggle_project_source':
                            result = await this.mcpHandlers.handleKaggleProjectSource(args, caller);
                            break;
                        case 'kaggle_project_files':
                            result = await this.mcpHandlers.handleKaggleProjectFiles(args, caller);
                            break;
                        case 'kaggle_project_output':
                            result = await this.mcpHandlers.handleKaggleProjectOutput(args, caller);
                            break;
                        case 'kaggle_project_logs':
                            result = await this.mcpHandlers.handleKaggleProjectLogs(args, caller);
                            break;
                        case 'kaggle_project_continue':
                            result = await this.mcpHandlers.handleKaggleProjectContinue(args, caller);
                            break;
                        case 'kaggle_project_restore':
                            result = await this.mcpHandlers.handleKaggleProjectRestore(args, caller);
                            break;
                        case 'kaggle_workspace_get':
                            result = await this.mcpHandlers.handleKaggleWorkspaceGet(args, caller);
                            break;
                        case 'kaggle_workspace_file':
                            result = await this.mcpHandlers.handleKaggleWorkspaceFile(args, caller);
                            break;
                        case 'kaggle_dataset_file':
                            result = await this.mcpHandlers.handleKaggleDatasetFile(args, caller);
                            break;
                        case 'kaggle_workspace_continue':
                            result = await this.mcpHandlers.handleKaggleWorkspaceContinue(args, caller);
                            break;
                        case 'local_project_list':
                            result = await this.mcpHandlers.handleLocalProjectList(args, caller);
                            break;
                        case 'local_project_status':
                            result = await this.mcpHandlers.handleLocalProjectStatus(args, caller);
                            break;
                        case 'local_read_file':
                            result = await this.mcpHandlers.handleLocalReadFile(args, caller);
                            break;
                        case 'local_write_file':
                            result = await this.mcpHandlers.handleLocalWriteFile(args, caller);
                            break;
                        case 'local_patch_file':
                            result = await this.mcpHandlers.handleLocalPatchFile(args, caller);
                            break;
                        case 'local_list_directory':
                            result = await this.mcpHandlers.handleLocalListDirectory(args, caller);
                            break;
                        case 'local_find_files':
                            result = await this.mcpHandlers.handleLocalFindFiles(args, caller);
                            break;
                        case 'local_search_text':
                            result = await this.mcpHandlers.handleLocalSearchText(args, caller);
                            break;
                        case 'local_find_repositories':
                            result = await this.mcpHandlers.handleLocalFindRepositories(args, caller);
                            break;
                        case 'local_create_directory':
                            result = await this.mcpHandlers.handleLocalCreateDirectory(args, caller);
                            break;
                        case 'local_git_status':
                            result = await this.mcpHandlers.handleLocalGitStatus(args, caller);
                            break;
                        case 'local_git_read':
                            result = await this.mcpHandlers.handleLocalGitRead(args, caller);
                            break;
                        case 'local_staged_toolchain':
                            result = await this.mcpHandlers.handleLocalStagedToolchain(args, caller);
                            break;
                        case 'local_git_write':
                            result = await this.mcpHandlers.handleLocalGitWrite(args, caller);
                            break;
                        case 'local_git_network':
                            result = await this.mcpHandlers.handleLocalGitNetwork(args, caller);
                            break;
                        case 'local_run_tests':
                            result = await this.mcpHandlers.handleLocalRunTests(args, caller);
                            break;
                        case 'local_build_project':
                            result = await this.mcpHandlers.handleLocalBuildProject(args, caller);
                            break;
                        case 'swarm_dispatch':
                            result = await this.mcpHandlers.handleSwarmDispatch(args, caller);
                            break;
                        case 'swarm_status':
                            result = await this.mcpHandlers.handleSwarmStatus(caller);
                            break;
                        case 'chat_swarm_runtime_status':
                            result = await this.mcpHandlers.handleChatSwarmRuntimeStatus(caller);
                            break;
                        case 'device_status':
                            result = await this.mcpHandlers.handleDeviceStatus(args, caller);
                            break;
                        case 'device_maintenance_check':
                            result = await this.mcpHandlers.handleDeviceMaintenanceCheck(args, caller);
                            break;
                        case 'device_drain':
                            result = await this.mcpHandlers.handleDeviceAdmissionChange(args, caller, true);
                            break;
                        case 'device_resume':
                            result = await this.mcpHandlers.handleDeviceAdmissionChange(args, caller, false);
                            break;
                        case 'kill_switch_trigger':
                            result = await this.mcpHandlers.handleKillSwitchTrigger(args, caller);
                            break;
                        default:
                            return Response.json({ jsonrpc, id, error: { code: -32601, message: `Tool '${toolName}' not found` } }, { status: 404, headers });
                    }
                }
                return Response.json({
                    jsonrpc,
                    id,
                    result: wrap({ content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] })
                }, { headers });
            }
            catch (err) {
                return Response.json({
                    jsonrpc,
                    id,
                    result: wrap({
                        isError: true,
                        content: [{ type: 'text', text: JSON.stringify({ error: err.message }) }]
                    })
                }, { headers });
            }
        }
        return Response.json({ jsonrpc, id, error: { code: -32601, message: `Method '${method}' not found` } }, { status: modern ? 404 : 400, headers });
    }
}
exports.GatewayDurableObject = GatewayDurableObject;
