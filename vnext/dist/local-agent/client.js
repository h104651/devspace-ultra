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
exports.LocalAgentClient = void 0;
const ws_1 = require("ws");
const crypto = __importStar(require("crypto"));
const fs = __importStar(require("fs"));
const task_executor_1 = require("./task-executor");
const git_write_completion_1 = require("./git-write-completion");
const environment_probe_1 = require("./environment-probe");
const capabilities_1 = require("./capabilities");
const artifact_uploader_1 = require("./artifact-uploader");
const large_artifact_manifest_1 = require("../storage/large-artifact-manifest");
const runner_inventory_1 = require("./runner-inventory");
const runner_manager_1 = require("./runner-manager");
class LocalAgentClient {
    config;
    executor;
    executorConfig;
    executorConfigRevision;
    rejectedExecutorConfigRevision;
    ws;
    isRunning = false;
    isStopping = false;
    reconnectTimeout;
    heartbeatTimer;
    registrationTimer;
    pollTimer;
    activeTasks = new Map();
    reconnectAttempts = 0;
    reconnectProof = crypto.randomBytes(32).toString('hex');
    reconnectSequence = 0;
    legacyRetryAvailable = false;
    registeredSocket;
    registeredSessionId;
    runnerManager;
    stagedArtifactBinding;
    stagedLargeArtifactBinding;
    artifactTransferNegotiated = false;
    largeArtifactTransferNegotiated = false;
    gitWriteNegotiated = false;
    gitNetworkNegotiated = false;
    executionPolicyFingerprint;
    executionPolicyRevision;
    taskSockets = new Map();
    executionCancels = new Map();
    lastPolicyError;
    policyCloseTimer;
    fenceRecoveryCount = 0;
    registeredSince;
    lastHeartbeatAckAt;
    pendingHeartbeatIds = [];
    policyRejectedNotified = false;
    recoveryCommitted = false;
    recoveryCommitPending = false;
    recoveryCommitInFlight = false;
    lastProbeCapabilities = [];
    constructor(config) {
        this.config = {
            ...config,
            heartbeatIntervalMs: config.heartbeatIntervalMs || 10000,
            pollIntervalMs: config.pollIntervalMs || 3000
        };
        this.stagedArtifactBinding = config.stagedArtifactBinding ? Object.freeze({ execute: config.stagedArtifactBinding.execute.bind(config.stagedArtifactBinding) }) : undefined;
        this.stagedLargeArtifactBinding = config.stagedLargeArtifactBinding ? Object.freeze({ execute: config.stagedLargeArtifactBinding.execute.bind(config.stagedLargeArtifactBinding) }) : undefined;
        if ((config.stagedGitWriteBinding || config.stagedGitNetworkBinding) &&
            ((config.stagedGitWriteBinding && config.stagedGitNetworkBinding) || config.stagedArtifactBinding || config.stagedLargeArtifactBinding))
            throw new Error('LOCAL_STAGED_BINDING_CONFLICT');
        this.executorConfig = {
            allowedWorkspaces: config.allowedWorkspaces,
            projects: config.projects,
            projectRegistry: config.projectRegistry,
            projectsConfigFile: config.projectsConfigFile,
            allowRawShell: config.allowRawShell,
            hostExecutionBlocked: config.hostExecutionBlocked,
            windowsJobRunnerPath: config.windowsJobRunnerPath,
            windowsAppContainerSid: config.windowsAppContainerSid,
            stagedGitWriteBinding: config.stagedGitWriteBinding ? Object.freeze({ ...config.stagedGitWriteBinding }) : undefined,
            stagedGitNetworkBinding: config.stagedGitNetworkBinding ? Object.freeze({ ...config.stagedGitNetworkBinding }) : undefined
        };
        const revisionBeforeLoad = this.computeExecutorConfigRevision();
        this.executor = new task_executor_1.TaskExecutor(this.executorConfig);
        this.executorConfigRevision = this.computeExecutorConfigRevision();
        if (revisionBeforeLoad !== this.executorConfigRevision)
            this.executorConfigRevision = undefined;
        if (config.runnerManager) {
            this.runnerManager = config.runnerManager;
        }
        else if (Array.isArray(config.runners) && config.runners.length > 0) {
            this.runnerManager = new runner_manager_1.RunnerManager({
                runners: config.runners,
                externalPolicyFingerprint: this.computeExecutionPolicyFingerprint(),
                trustedReportDirs: config.trustedReportDirs
            });
        }
    }
    hasInFlightTasks() {
        return this.activeTasks.size > 0;
    }
    getInFlightTasks() {
        return Array.from(this.activeTasks.values()).map((task) => ({
            taskId: task.taskId,
            capability: task.capability,
            isMutation: (0, capabilities_1.isSideEffectCapability)(task.capability)
        }));
    }
    reportConnectionHealth(state) {
        try {
            this.config.onConnectionHealth?.(state);
        }
        catch { }
    }
    notifyPolicyRejected(reason) {
        if (this.policyRejectedNotified)
            return;
        this.policyRejectedNotified = true;
        this.reportConnectionHealth('POLICY_REJECTED');
        try {
            this.config.onPolicyRejected?.(reason);
        }
        catch { }
    }
    start(initialDelayMs = 0) {
        if (this.isRunning || this.isStopping || this.activeTasks.size > 0)
            return;
        this.isRunning = true;
        if (initialDelayMs > 0)
            this.scheduleReconnect(initialDelayMs);
        else
            this.connect();
    }
    async stop(options) {
        if (this.isStopping)
            return;
        this.isStopping = true;
        this.isRunning = false;
        this.reportConnectionHealth('STOPPED');
        if (this.policyCloseTimer)
            clearTimeout(this.policyCloseTimer);
        this.policyCloseTimer = undefined;
        if (this.reconnectTimeout) {
            clearTimeout(this.reconnectTimeout);
            this.reconnectTimeout = undefined;
        }
        if (this.registrationTimer) {
            clearTimeout(this.registrationTimer);
            this.registrationTimer = undefined;
        }
        if (this.pollTimer) {
            clearInterval(this.pollTimer);
            this.pollTimer = undefined;
        }
        // Await bounded completion of in-flight active tasks if any
        const timeout = options?.timeoutMs ?? 2000;
        const start = Date.now();
        while (this.activeTasks.size > 0 && Date.now() - start < timeout) {
            await new Promise(res => setTimeout(res, 50));
        }
        // Keep leases alive while existing tasks drain; stop heartbeats only before closing.
        if (this.heartbeatTimer) {
            clearInterval(this.heartbeatTimer);
            this.heartbeatTimer = undefined;
        }
        // Orderly WebSocket close handshake
        if (this.ws) {
            const socket = this.ws;
            this.ws = undefined;
            this.registeredSocket = undefined;
            if (socket.readyState === ws_1.WebSocket.OPEN) {
                await new Promise((resolve) => {
                    const timer = setTimeout(() => {
                        try {
                            if (typeof socket.terminate === 'function')
                                socket.terminate();
                        }
                        catch { }
                        resolve();
                    }, Math.min(timeout, 1500));
                    socket.once('close', () => {
                        clearTimeout(timer);
                        resolve();
                    });
                    try {
                        socket.close(1000, 'Agent shutting down gracefully');
                    }
                    catch {
                        clearTimeout(timer);
                        resolve();
                    }
                });
            }
        }
        this.isStopping = false;
    }
    /**
     * Returns a content revision for the only executor configuration source that
     * can legitimately change while this long-lived process is running.
     *
     * Explicit in-memory ProjectRegistry ownership is intentionally excluded: its
     * caller owns mutation/lifecycle and replacing it behind that caller's back
     * would violate the object boundary.
     */
    computeExecutorConfigRevision() {
        if (this.executorConfig.projectRegistry || !this.executorConfig.projectsConfigFile) {
            return undefined;
        }
        try {
            const raw = fs.readFileSync(this.executorConfig.projectsConfigFile);
            return crypto.createHash('sha256').update(raw).digest('hex');
        }
        catch {
            // Missing/unreadable transient writes keep the last good executor. The
            // next readable file will produce a revision and be considered normally.
            return undefined;
        }
    }
    /**
     * Hot-refresh the project-backed TaskExecutor only at an idle boundary.
     *
     * This is the vNext equivalent of upstream daemon config-revision handling:
     * changed configuration becomes live without a process restart, but active
     * work is never interrupted. Invalid/partial writes fail open to the last
     * known-good executor and the same rejected bytes are not retried every poll.
     */
    refreshExecutorConfigIfIdle() {
        if (this.activeTasks.size > 0)
            return false;
        const nextRevision = this.computeExecutorConfigRevision();
        if (!nextRevision || nextRevision === this.executorConfigRevision || nextRevision === this.rejectedExecutorConfigRevision) {
            return false;
        }
        try {
            const nextExecutor = new task_executor_1.TaskExecutor(this.executorConfig);
            if (this.computeExecutorConfigRevision() !== nextRevision)
                return false;
            this.executor = nextExecutor;
            this.executorConfigRevision = nextRevision;
            this.rejectedExecutorConfigRevision = undefined;
            console.log('[AGENT] Reloaded changed local project configuration without restarting the agent.');
            return true;
        }
        catch (err) {
            this.rejectedExecutorConfigRevision = nextRevision;
            console.warn(`[AGENT] Ignoring invalid changed project configuration; keeping last good executor: ${err?.message || err}`);
            return false;
        }
    }
    capabilityAllowedByRunners(cap) {
        if (!this.runnerManager)
            return true;
        const now = Date.now();
        const runners = this.runnerManager.getInventory().runners;
        return runners.some(r => r.securityStatus === 'ADMITTED' &&
            r.negativeSecurityAccepted === true &&
            (0, runner_inventory_1.isRunnerSecurityEvidenceFresh)(r.securityEvidence, now) &&
            r.capabilities.includes(cap));
    }
    currentExecutionCapabilities(capabilities) {
        const executionPolicyReadable = !this.executorConfig.projectsConfigFile || !!this.executorConfig.projectRegistry ||
            (!!this.executorConfigRevision && this.computeExecutorConfigRevision() === this.executorConfigRevision);
        const projects = executionPolicyReadable && !this.executor.isHostExecutionBlocked() ? this.executor.getRegistry().listProjects().filter(p => p.enabled) : [];
        const writer = this.executorConfig.stagedGitWriteBinding;
        if (writer) {
            const project = projects.length === 1 && projects[0].projectId === writer.projectId ? this.executor.getRegistry().getProject(writer.projectId) : undefined;
            return capabilities.includes('local:git_write') && this.capabilityAllowedByRunners('local:git_write') && !!project && project.permissions.read && project.permissions.hostExecution &&
                !project.permissions.write && !project.permissions.test && !project.permissions.build && !this.executorConfig.allowRawShell &&
                process.platform === 'win32' && !!this.executorConfig.windowsJobRunnerPath &&
                /^S-1-15-2-(?:[0-9]+-){6,14}[0-9]+$/.test(this.executorConfig.windowsAppContainerSid || '') &&
                project.canonicalRoot.toLowerCase() === writer.root.toLowerCase() ? ['local:git_write'] : [];
        }
        const networker = this.executorConfig.stagedGitNetworkBinding;
        if (networker) {
            const project = projects.length === 1 && projects[0].projectId === networker.projectId ? this.executor.getRegistry().getProject(networker.projectId) : undefined;
            return capabilities.includes('local:git_network') && this.capabilityAllowedByRunners('local:git_network') && !!project && project.permissions.read && project.permissions.hostExecution &&
                !project.permissions.write && !project.permissions.test && !project.permissions.build && !this.executorConfig.allowRawShell &&
                process.platform === 'win32' && !!this.executorConfig.windowsJobRunnerPath &&
                /^S-1-15-2-(?:[0-9]+-){6,14}[0-9]+$/.test(this.executorConfig.windowsAppContainerSid || '') &&
                project.canonicalRoot.toLowerCase() === networker.root.toLowerCase() ? ['local:git_network'] : [];
        }
        return capabilities.filter(cap => {
            if (cap === 'local:git_read') {
                return this.capabilityAllowedByRunners(cap) && process.platform === 'win32' && !!this.executorConfig.windowsJobRunnerPath &&
                    /^S-1-15-2-(?:[0-9]+-){6,14}[0-9]+$/.test(this.executorConfig.windowsAppContainerSid || '') &&
                    projects.some(project => project.permissions.read && project.availableCapabilities.includes('local:run_tests') &&
                        project.configuredTestRunners?.some(id => id === 'git_log' || id === 'git_diff_commits'));
            }
            if (cap !== 'local:run_tests' && cap !== 'local:build_project')
                return true;
            return this.capabilityAllowedByRunners(cap) && projects.some(project => project.availableCapabilities.includes(cap));
        });
    }
    // Keep the fingerprint local: configured arguments/env must never be exposed
    // via the wire. A fresh opaque generation is advertised per registration.
    computeExecutionPolicyFingerprint() {
        try {
            if (this.executor.isHostExecutionBlocked())
                return undefined;
            if (!this.currentExecutionCapabilities(['local:run_tests', 'local:build_project', 'local:git_read', 'local:git_write', 'local:git_network']).length)
                return undefined;
            const registry = this.executor.getRegistry();
            const projects = registry.listProjects().filter(p => p.enabled)
                .map(p => registry.getProject(p.projectId));
            return crypto.createHash('sha256').update(JSON.stringify({
                sourceRevision: this.executorConfigRevision,
                appContainerSid: this.executorConfig.windowsAppContainerSid,
                runnerPolicyRevision: this.runnerManager?.getPolicyRevision() || null,
                projects
            })).digest('hex');
        }
        catch {
            return undefined;
        }
    }
    currentExecutionPolicyRevision() {
        if (this.executionPolicyRevision && this.computeExecutionPolicyFingerprint() !== this.executionPolicyFingerprint) {
            // Revocation is sticky within a session, even if the old config is restored.
            this.executionPolicyRevision = undefined;
        }
        return this.executionPolicyRevision;
    }
    connect() {
        if (!this.isRunning)
            return;
        this.registeredSince = undefined;
        this.lastHeartbeatAckAt = undefined;
        this.pendingHeartbeatIds = [];
        this.recoveryCommitPending = !!(this.config.recoveryAuthorization && !this.recoveryCommitted);
        this.recoveryCommitInFlight = false;
        if (this.config.recoveryAuthorization && !this.recoveryCommitted) {
            const auth = this.config.recoveryAuthorization;
            if (Date.now() + 5_000 >= auth.expiresAt) {
                if (!this.config.renewRecoveryTicket) {
                    this.isRunning = false;
                    this.notifyPolicyRejected('RECOVERY_TICKET_EXPIRED');
                    return;
                }
                void this.config.renewRecoveryTicket(auth.recoveryEpoch).then((renewed) => {
                    if (!this.isRunning || this.isStopping)
                        return;
                    if (!renewed) {
                        this.isRunning = false;
                        this.notifyPolicyRejected('RECOVERY_TICKET_RENEWAL_DENIED');
                        return;
                    }
                    this.config.recoveryAuthorization = {
                        ...auth,
                        recoveryTicket: renewed.recoveryTicket,
                        recoveryEpoch: renewed.recoveryEpoch,
                        recoveryNonce: renewed.recoveryNonce,
                        expiresAt: renewed.expiresAt
                    };
                    this.openWebSocketConnection();
                }).catch(() => {
                    if (this.isRunning && !this.isStopping) {
                        this.scheduleReconnect(2000);
                    }
                });
                return;
            }
        }
        this.openWebSocketConnection();
    }
    openWebSocketConnection() {
        if (!this.isRunning)
            return;
        this.reportConnectionHealth('CONNECTING');
        const probe = environment_probe_1.EnvironmentProbe.probe({ allowRawShell: this.config.allowRawShell });
        probe.capabilities.push('local:git_read');
        if (this.executorConfig.stagedGitWriteBinding)
            probe.capabilities.push('local:git_write');
        this.lastProbeCapabilities = probe.capabilities;
        const WSClass = ws_1.WebSocket.WebSocket || ws_1.WebSocket;
        const socket = new WSClass(this.config.gatewayUrl);
        this.ws = socket;
        socket.on('open', () => {
            if (this.ws !== socket || !this.isRunning) {
                socket.close();
                return;
            }
            this.lastPolicyError = undefined;
            this.refreshExecutorConfigIfIdle();
            this.registerWithGateway(probe);
            this.registrationTimer = setTimeout(() => {
                if (this.ws === socket && this.registeredSocket !== socket && this.isRunning)
                    socket.terminate();
            }, 15_000);
            this.startHeartbeat();
            if (!this.recoveryCommitPending) {
                this.startPollLoop(probe.capabilities);
            }
        });
        socket.on('message', (data) => {
            if (this.ws !== socket)
                return;
            try {
                const msg = JSON.parse(data.toString('utf-8'));
                this.handleGatewayMessage(msg, socket);
            }
            catch (err) {
                console.error('[AGENT] Failed to parse message from gateway:', err);
            }
        });
        socket.on('close', (code, reason) => {
            if (this.ws !== socket)
                return;
            const wasRegistered = this.registeredSocket === socket;
            this.ws = undefined;
            this.registeredSocket = undefined;
            if (this.registrationTimer)
                clearTimeout(this.registrationTimer);
            this.registrationTimer = undefined;
            if (this.heartbeatTimer)
                clearInterval(this.heartbeatTimer);
            if (this.pollTimer)
                clearInterval(this.pollTimer);
            if (this.policyCloseTimer)
                clearTimeout(this.policyCloseTimer);
            this.policyCloseTimer = undefined;
            if (this.isStopping)
                return;
            this.reportConnectionHealth('DISCONNECTED');
            const closeReason = reason?.toString() || '';
            if (this.tryRecoverFencedSession(wasRegistered, code, closeReason))
                return;
            if (wasRegistered && code === 1006)
                this.legacyRetryAvailable = true;
            // Compatibility with an old gateway only: wait out its heartbeat TTL once.
            if (this.isRunning && !this.lastPolicyError && code === 1008 && closeReason === 'Duplicate active device session' && this.legacyRetryAvailable) {
                this.legacyRetryAvailable = false;
                this.scheduleReconnect(46_000);
                return;
            }
            const policyReason = this.lastPolicyError || (code === 1008 ? (closeReason || 'Unknown policy rejection') : undefined);
            // Policy rejection is not a transient transport failure. Require operator
            // action rather than allowing two processes to continuously evict each other.
            if (policyReason) {
                this.isRunning = false;
                console.warn(`[AGENT] Session rejected by gateway (${policyReason}); restart manually after resolving duplicate or revoked identity.`);
                this.notifyPolicyRejected(policyReason);
                return;
            }
            if (this.isRunning)
                this.scheduleReconnect();
        });
        socket.on('error', (err) => {
            // Handled by close event
        });
    }
    tryRecoverFencedSession(wasRegistered, code, closeReason) {
        const error = this.lastPolicyError;
        const authorityMissing = 'SESSION_FENCED: Authority missing';
        const recoverableClose = code === 1008 && closeReason === 'Session fenced: authority missing';
        const recoverableError = error === authorityMissing && code === 1006;
        if (!this.isRunning || this.isStopping || !wasRegistered || (error && error !== authorityMissing) || (!recoverableClose && !recoverableError))
            return false;
        const now = performance.now();
        const stable = this.registeredSince !== undefined && this.lastHeartbeatAckAt !== undefined && now - this.registeredSince >= 30 * 60_000 && now - this.lastHeartbeatAckAt <= 45_000;
        if (this.config?.reserveFenceRecovery) {
            // The supervisor owns the ACL-protected budget. No reconnect before a durable grant.
            void this.config.reserveFenceRecovery(stable).then(reservation => {
                if (!this.isRunning || this.isStopping)
                    return;
                if (!reservation) {
                    this.isRunning = false;
                    this.notifyPolicyRejected('SESSION_RECOVERY_BUDGET_UNAVAILABLE');
                    return;
                }
                this.fenceRecoveryCount = reservation.count;
                this.legacyRetryAvailable = false;
                this.scheduleReconnect(reservation.delay);
            }).catch(() => {
                if (!this.isRunning || this.isStopping)
                    return;
                this.isRunning = false;
                this.notifyPolicyRejected('SESSION_RECOVERY_BUDGET_UNAVAILABLE');
            });
            return true;
        }
        let delay;
        if (stable)
            this.fenceRecoveryCount = 0;
        delay = [60_000, 120_000, 300_000][this.fenceRecoveryCount];
        if (delay === undefined)
            return false;
        this.fenceRecoveryCount++;
        this.legacyRetryAvailable = false;
        console.warn(`[AGENT][SESSION_RECOVERY] Authority missing; retry ${this.fenceRecoveryCount}/3 after ${delay}ms`);
        this.scheduleReconnect(delay);
        return true;
    }
    scheduleReconnect(minDelayMs = 0) {
        this.reportConnectionHealth('RECONNECT_BACKOFF');
        this.reconnectAttempts++;
        const delay = Math.max(minDelayMs, Math.min(1000 * Math.pow(1.5, this.reconnectAttempts), 30000));
        this.reconnectTimeout = setTimeout(() => {
            if (this.activeTasks.size > 0) {
                // Old executors must finish before this process can obtain new work.
                if (this.isRunning)
                    this.scheduleReconnect();
                return;
            }
            this.connect();
        }, delay);
    }
    send(msg, socket = this.ws) {
        if (!this.lastPolicyError && socket && socket === this.ws && socket.readyState === ws_1.WebSocket.OPEN) {
            socket.send(JSON.stringify(msg));
        }
    }
    registerWithGateway(probe) {
        this.registeredSessionId = undefined;
        this.artifactTransferNegotiated = false;
        this.largeArtifactTransferNegotiated = false;
        this.gitWriteNegotiated = false;
        this.gitNetworkNegotiated = false;
        this.executionPolicyFingerprint = this.computeExecutionPolicyFingerprint();
        const runnerInventory = this.buildRegistrationRunnerInventory(probe);
        this.executionPolicyRevision = this.executionPolicyFingerprint
            ? (runnerInventory ? runnerInventory.policyRevision : crypto.randomBytes(16).toString('hex'))
            : undefined;
        const recoveryAuth = (!this.recoveryCommitted && this.config.recoveryAuthorization)
            ? this.config.recoveryAuthorization
            : undefined;
        this.send({
            type: 'AGENT_REGISTER',
            messageId: crypto.randomUUID(),
            timestamp: Date.now(),
            deviceId: this.config.deviceId,
            name: this.config.name || `Local-Agent-${probe.hostname}`,
            platform: probe.platform,
            capabilities: this.currentExecutionCapabilities(this.executorConfig.stagedGitWriteBinding
                ? ['local:git_write']
                : this.executorConfig.stagedGitNetworkBinding
                    ? ['local:git_network']
                    : probe.capabilities),
            executionPolicyRevision: this.executionPolicyRevision,
            token: this.config.token,
            supportsAttemptFencing: true,
            supportsArtifactTransfer: !!this.stagedArtifactBinding && !!this.executionPolicyRevision,
            supportsLargeArtifactTransfer: !!this.stagedLargeArtifactBinding && !!this.executionPolicyRevision,
            ...(this.stagedLargeArtifactBinding ? { largeArtifactProtocolVersion: large_artifact_manifest_1.LARGE_ARTIFACT_PROTOCOL_VERSION } : {}),
            supportsGitWrite: !!this.executorConfig.stagedGitWriteBinding && !!this.executionPolicyRevision,
            supportsGitNetwork: !!this.executorConfig.stagedGitNetworkBinding && !!this.executionPolicyRevision,
            ...(runnerInventory ? { runnerInventory } : {}),
            supportsExecutionCancellation: !this.executorConfig.stagedGitWriteBinding && !this.executorConfig.stagedGitNetworkBinding && process.platform === 'win32' && !!this.config.windowsJobRunnerPath && !!this.executionPolicyRevision,
            reconnectProof: this.reconnectProof,
            reconnectSequence: ++this.reconnectSequence,
            ...(recoveryAuth ? {
                recoveryTicket: recoveryAuth.recoveryTicket,
                recoveryEpoch: recoveryAuth.recoveryEpoch,
                recoveryNonce: recoveryAuth.recoveryNonce,
                previousInstanceId: recoveryAuth.previousInstanceId,
                newInstanceId: recoveryAuth.newInstanceId,
                previousBootFingerprint: recoveryAuth.previousBootFingerprint,
                currentBootFingerprint: recoveryAuth.currentBootFingerprint
            } : {})
        });
    }
    buildRegistrationRunnerInventory(probe) {
        if (this.runnerManager) {
            return this.runnerManager.getInventory();
        }
        if (!Array.isArray(this.config.runners)) {
            return undefined;
        }
        const toolchains = {};
        for (const [k, v] of Object.entries(probe.tools || {})) {
            toolchains[k] = {
                available: !!v.available,
                ...(v.version ? { version: v.version } : {}),
                cpuArchitecture: v.cpuArchitecture || probe.hostArchitecture
            };
        }
        return (0, runner_inventory_1.buildRunnerInventory)({
            hostArchitecture: probe.hostArchitecture,
            runners: this.config.runners,
            toolchains,
            externalPolicyFingerprint: this.executionPolicyFingerprint,
            trustedReportDirs: this.config.trustedReportDirs
        });
    }
    startHeartbeat() {
        if (this.heartbeatTimer)
            clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = setInterval(() => {
            if (!this.ws || this.registeredSocket !== this.ws || this.lastPolicyError)
                return;
            const elapsed = performance.now() - (this.lastHeartbeatAckAt ?? this.registeredSince ?? performance.now());
            if (this.isRunning && elapsed > Math.max(45_000, 3 * this.config.heartbeatIntervalMs)) {
                console.warn('[AGENT][HEARTBEAT_TIMEOUT] No recent acknowledged heartbeat; reconnecting');
                this.ws.terminate();
                return;
            }
            const messageId = crypto.randomUUID();
            this.pendingHeartbeatIds.push(messageId);
            if (this.pendingHeartbeatIds.length > 6)
                this.pendingHeartbeatIds.shift();
            this.send({
                type: 'AGENT_HEARTBEAT',
                messageId,
                timestamp: Date.now(),
                deviceId: this.config.deviceId,
                activeTaskIds: Array.from(this.activeTasks.keys()).filter(id => this.taskSockets.get(id) === this.ws),
                activeTaskAttempts: Array.from(this.activeTasks.values())
                    .filter(task => this.taskSockets.get(task.taskId) === this.ws && !!task.activeAttemptId)
                    .map(task => ({ taskId: task.taskId, attemptId: task.activeAttemptId }))
            });
        }, this.config.heartbeatIntervalMs);
    }
    startPollLoop(capabilities) {
        if (this.pollTimer)
            clearInterval(this.pollTimer);
        this.pollTimer = setInterval(() => {
            if (!this.isRunning || this.isStopping || this.registeredSocket !== this.ws || this.activeTasks.size > 0 || this.recoveryCommitPending)
                return;
            this.refreshExecutorConfigIfIdle();
            this.send({
                type: 'TASK_CLAIM_POLL',
                messageId: crypto.randomUUID(),
                timestamp: Date.now(),
                deviceId: this.config.deviceId,
                supportedCapabilities: this.currentExecutionCapabilities(this.executorConfig.stagedGitWriteBinding
                    ? ['local:git_write']
                    : this.executorConfig.stagedGitNetworkBinding
                        ? ['local:git_network']
                        : capabilities),
                executionPolicyRevision: this.currentExecutionPolicyRevision()
            });
        }, this.config.pollIntervalMs);
    }
    handleGatewayMessage(msg, socket = this.ws) {
        if (!socket || socket !== this.ws)
            return;
        if (this.lastPolicyError && msg.type !== 'ERROR')
            return;
        if (msg.type === 'ERROR') {
            const errText = typeof msg.error === 'string' ? msg.error : '';
            if (/^(AUTH_FAILED|DEVICE_REVOKED|TOKEN_SUPERSEDED|SESSION_FENCED|RECOVERY_REJECTED|RECOVERY_FENCED|UNRESOLVED_MUTATION_AUDIT_REQUIRED)\b/i.test(errText)) {
                // Once a terminal policy error is seen, a later recoverable hint cannot downgrade it.
                if (!this.lastPolicyError || this.lastPolicyError === 'SESSION_FENCED: Authority missing')
                    this.lastPolicyError = errText;
                if (this.lastPolicyError !== 'SESSION_FENCED: Authority missing' || this.registeredSocket !== socket)
                    this.isRunning = false;
                this.reportConnectionHealth('FENCED');
                // Allow the close reason to arrive, but bound ERROR-only sockets. No work can be sent meanwhile.
                if (!this.policyCloseTimer) {
                    this.policyCloseTimer = setTimeout(() => {
                        if (this.ws === socket)
                            socket.terminate();
                    }, 1000);
                }
            }
            return;
        }
        if (msg.type === 'AGENT_REGISTERED') {
            if (msg.deviceId === this.config.deviceId) {
                if (this.registeredSocket !== socket) {
                    this.registeredSince = performance.now();
                    this.reportConnectionHealth('REGISTERED');
                }
                this.registeredSocket = socket;
                this.registeredSessionId = msg.sessionId;
                this.artifactTransferNegotiated = msg.supportsArtifactTransfer === true && !!this.stagedArtifactBinding;
                this.largeArtifactTransferNegotiated = msg.supportsLargeArtifactTransfer === true &&
                    msg.largeArtifactProtocolVersion === large_artifact_manifest_1.LARGE_ARTIFACT_PROTOCOL_VERSION &&
                    !!this.stagedLargeArtifactBinding;
                this.gitWriteNegotiated = msg.supportsGitWrite === true && !!this.executorConfig.stagedGitWriteBinding;
                this.gitNetworkNegotiated = msg.supportsGitNetwork === true && !!this.executorConfig.stagedGitNetworkBinding;
                if (this.registrationTimer)
                    clearTimeout(this.registrationTimer);
                this.registrationTimer = undefined;
                this.reconnectAttempts = 0;
                this.legacyRetryAvailable = false;
                if ((msg.recoveryCommitRequired || (this.config.recoveryAuthorization && !this.recoveryCommitted)) && !this.recoveryCommitInFlight) {
                    this.recoveryCommitPending = true;
                    this.recoveryCommitInFlight = true;
                    const epoch = msg.recoveryEpoch ?? this.config.recoveryAuthorization?.recoveryEpoch ?? 1;
                    const sessionId = msg.sessionId || '';
                    const finalizeCommit = async () => {
                        try {
                            const committed = this.config.onRecoveryRegistered
                                ? await this.config.onRecoveryRegistered({ sessionId, recoveryEpoch: epoch })
                                : true;
                            if (this.ws !== socket || !this.isRunning || this.isStopping)
                                return;
                            if (!committed) {
                                this.isRunning = false;
                                this.notifyPolicyRejected('RECOVERY_JOURNAL_COMMIT_FAILED');
                                return;
                            }
                            this.send({
                                type: 'AGENT_RECOVERY_COMMIT_ACK',
                                messageId: crypto.randomUUID(),
                                timestamp: Date.now(),
                                deviceId: this.config.deviceId,
                                sessionId,
                                recoveryEpoch: epoch
                            }, socket);
                        }
                        catch {
                            if (this.ws === socket && this.isRunning && !this.isStopping) {
                                this.isRunning = false;
                                this.notifyPolicyRejected('RECOVERY_JOURNAL_COMMIT_FAILED');
                            }
                        }
                        finally {
                            this.recoveryCommitInFlight = false;
                        }
                    };
                    void finalizeCommit();
                }
            }
            return;
        }
        if (msg.type === 'AGENT_RECOVERY_COMMITTED') {
            if (this.registeredSocket !== socket || msg.deviceId !== this.config.deviceId)
                return;
            this.recoveryCommitted = true;
            this.recoveryCommitPending = false;
            this.config.recoveryAuthorization = undefined;
            if (!this.pollTimer) {
                const capabilities = this.lastProbeCapabilities.length > 0
                    ? this.lastProbeCapabilities
                    : environment_probe_1.EnvironmentProbe.probe({ allowRawShell: this.config.allowRawShell }).capabilities;
                this.startPollLoop(capabilities);
            }
            return;
        }
        if (msg.type === 'AGENT_HEARTBEAT_ACK') {
            if (this.registeredSocket !== socket)
                return;
            const index = this.pendingHeartbeatIds.indexOf(msg.messageId);
            if (index < 0)
                return;
            this.pendingHeartbeatIds.splice(0, index + 1);
            this.lastHeartbeatAckAt = performance.now();
            this.reportConnectionHealth('HEARTBEAT_ACK');
            if (!Array.isArray(msg.cancellations))
                return;
            for (const request of msg.cancellations) {
                const task = this.activeTasks.get(request.taskId);
                const control = this.executionCancels.get(request.taskId);
                if (!task || !control || this.taskSockets.get(request.taskId) !== socket ||
                    task.lease?.claimedSessionId !== this.registeredSessionId || task.activeAttemptId !== request.attemptId ||
                    typeof request.requestId !== 'string' || !/^[a-f0-9-]{36}$/.test(request.requestId) ||
                    (control.requestId && control.requestId !== request.requestId))
                    continue;
                control.requestId = request.requestId;
                control.controller.abort();
            }
            return;
        }
        if (msg.type === 'TASK_ASSIGNED') {
            if (!this.isRunning || this.isStopping || this.registeredSocket !== socket || this.activeTasks.size > 0 || this.recoveryCommitPending)
                return;
            const task = msg.task;
            if (task.targetDeviceId && task.targetDeviceId !== this.config.deviceId) {
                console.warn(`[AGENT] Task '${task.taskId}' was targeted to '${task.targetDeviceId}', but this agent is '${this.config.deviceId}'. Ignoring misrouted task.`);
                return;
            }
            this.activeTasks.set(task.taskId, task);
            this.taskSockets.set(task.taskId, socket);
            // Send ACK
            this.send({
                type: 'TASK_ACK',
                messageId: crypto.randomUUID(),
                timestamp: Date.now(),
                taskId: task.taskId,
                deviceId: this.config.deviceId,
                attemptId: task.activeAttemptId
            }, socket);
            // Execute asynchronously with the immutable originating socket.
            this.runAssignedTask(task, socket);
        }
    }
    async runAssignedTask(task, socket = this.taskSockets.get(task.taskId)) {
        let retainTaskForAudit = false;
        const control = process.platform === 'win32' && !!this.config.windowsJobRunnerPath &&
            (task.capability === 'local:run_tests' || task.capability === 'local:build_project') ? { controller: new AbortController() } : undefined;
        if (control)
            this.executionCancels.set(task.taskId, control);
        const sendForAttempt = (message) => {
            if (!socket || this.activeTasks.get(task.taskId) !== task || this.taskSockets.get(task.taskId) !== socket)
                return;
            this.send({ ...message, attemptId: task.activeAttemptId }, socket);
        };
        try {
            sendForAttempt({
                type: 'TASK_PROGRESS',
                messageId: crypto.randomUUID(),
                timestamp: Date.now(),
                taskId: task.taskId,
                deviceId: this.config.deviceId,
                stage: 'RUNNING'
            });
            const logBuffer = [];
            const flushLogs = () => {
                if (logBuffer.length > 0) {
                    const chunk = logBuffer.splice(0, logBuffer.length);
                    sendForAttempt({
                        type: 'TASK_LOG_APPEND',
                        messageId: crypto.randomUUID(),
                        timestamp: Date.now(),
                        taskId: task.taskId,
                        deviceId: this.config.deviceId,
                        lines: chunk
                    });
                }
            };
            let activeExecutor = this.executor;
            if (task.capability === 'local:run_tests' || task.capability === 'local:build_project' || task.capability === 'local:git_read' || task.capability === 'local:git_write' || task.capability === 'local:git_network') {
                // Policy may have changed since the claim poll. Never execute with stale config.
                const admission = task.metadata?.executionAdmission;
                const revision = this.currentExecutionPolicyRevision();
                if (!revision || !this.registeredSessionId || admission?.sessionId !== this.registeredSessionId ||
                    admission?.policyRevision !== revision || !this.currentExecutionCapabilities([task.capability]).includes(task.capability)) {
                    throw new Error('EXECUTION_POLICY_CHANGED: Local execution policy is unavailable or no longer permits this capability.');
                }
                const runnerPolicy = admission?.runnerPolicy;
                if (this.runnerManager || runnerPolicy) {
                    if (!this.runnerManager) {
                        throw new Error('RUNNER_SECURITY_GATE_BLOCKED: RunnerManager required for runner-gated execution.');
                    }
                    if (revision !== this.runnerManager.getPolicyRevision()) {
                        throw new Error('RUNNER_POLICY_REVISION_MISMATCH: Active runner inventory does not match execution policy revision.');
                    }
                    const requiresStrictGit = task.capability === 'local:git_write' || task.capability === 'local:git_network' || task.capability === 'local:git_read';
                    if (requiresStrictGit && runnerPolicy?.requiredTier && runnerPolicy.requiredTier !== 'strict_appcontainer') {
                        throw new Error('RUNNER_SECURITY_GATE_BLOCKED: Git execution requires strict_appcontainer isolation.');
                    }
                    if (runnerPolicy?.requireFullSecuritySandbox === true && runnerPolicy?.requiredTier && runnerPolicy.requiredTier !== 'strict_appcontainer') {
                        throw new Error('RUNNER_FULL_SANDBOX_REQUIRED: Full security sandbox requires strict_appcontainer tier.');
                    }
                    if (runnerPolicy?.allowCompatibility === true && runnerPolicy?.requiredTier !== 'compatibility_runner') {
                        throw new Error('RUNNER_COMPATIBILITY_AUTHORIZATION_REQUIRED: Compatibility authorization requires explicit requiredTier=compatibility_runner.');
                    }
                    if (runnerPolicy?.requiredTier === 'compatibility_runner' && runnerPolicy?.allowCompatibility !== true) {
                        throw new Error('RUNNER_COMPATIBILITY_AUTHORIZATION_REQUIRED: Compatibility tier requires independent allowCompatibility authorization.');
                    }
                    const requiredTier = requiresStrictGit
                        ? 'strict_appcontainer'
                        : (runnerPolicy?.requiredTier ?? 'strict_appcontainer');
                    const selected = this.runnerManager.selectRunner({
                        capability: task.capability,
                        expectedPolicyRevision: revision,
                        requiredTier,
                        ...((runnerPolicy?.requireFullSecuritySandbox === true || requiredTier === 'strict_appcontainer') ? { requireFullSecuritySandbox: true } : {}),
                        ...(runnerPolicy?.allowCompatibility === true ? { allowCompatibility: true } : {})
                    });
                    if (selected.runner.securityStatus !== 'ADMITTED' || selected.policyRevision !== revision ||
                        selected.fallbackUsed !== false || selected.runner.tier !== requiredTier) {
                        throw new Error('RUNNER_SECURITY_GATE_BLOCKED: Selected runner is not admitted for this policy revision.');
                    }
                    const selectedJobRunnerPath = selected.executablePath;
                    if (!selectedJobRunnerPath || !selected.runner.executableSha256) {
                        throw new Error('RUNNER_SECURITY_GATE_BLOCKED: Selected runner is missing a verified native executable.');
                    }
                    const liveExec = (0, runner_inventory_1.inspectRunnerExecutable)(selectedJobRunnerPath);
                    if (!liveExec.valid || liveExec.sha256 !== selected.runner.executableSha256) {
                        throw new Error('RUNNER_SECURITY_GATE_BLOCKED: Selected runner executable digest mismatch.');
                    }
                    if (this.executorConfig.windowsJobRunnerPath) {
                        let matchesConfiguredPath = false;
                        try {
                            matchesConfiguredPath = fs.realpathSync(this.executorConfig.windowsJobRunnerPath) === fs.realpathSync(selectedJobRunnerPath);
                        }
                        catch {
                            matchesConfiguredPath = false;
                        }
                        if (!matchesConfiguredPath) {
                            throw new Error('RUNNER_NATIVE_BINDING_MISMATCH: Selected runner executable does not match configured native binding.');
                        }
                    }
                    const selectedAppContainerSid = selected.runner.tier === 'strict_appcontainer'
                        ? selected.runner.appContainerSid
                        : undefined;
                    if (selected.runner.tier === 'strict_appcontainer') {
                        if (!selectedAppContainerSid) {
                            throw new Error('RUNNER_SECURITY_GATE_BLOCKED: Strict AppContainer runner requires verified AppContainer SID.');
                        }
                        if (this.executorConfig.windowsAppContainerSid && this.executorConfig.windowsAppContainerSid !== selectedAppContainerSid) {
                            throw new Error('RUNNER_NATIVE_BINDING_MISMATCH: Selected runner AppContainer SID does not match configured native binding.');
                        }
                    }
                    activeExecutor = new task_executor_1.TaskExecutor({
                        ...this.executorConfig,
                        projectRegistry: this.executor.getRegistry(),
                        windowsJobRunnerPath: selectedJobRunnerPath,
                        windowsAppContainerSid: selectedAppContainerSid,
                        requiredRunnerTier: selected.runner.tier,
                        expectedRunnerExecutableSha256: selected.runner.executableSha256
                    });
                }
            }
            if (task.capability === 'local:git_write') {
                const allowed = () => !this.lastPolicyError && !!socket && socket === this.ws && socket === this.registeredSocket &&
                    socket.readyState === ws_1.WebSocket.OPEN && this.gitWriteNegotiated &&
                    this.activeTasks.get(task.taskId) === task && this.taskSockets.get(task.taskId) === socket &&
                    task.targetDeviceId === this.config.deviceId && task.lease?.claimedSessionId === this.registeredSessionId &&
                    task.metadata?.executionAdmission?.policyRevision === this.currentExecutionPolicyRevision();
                if (!allowed() || task.metadata?.stagedAdmission?.kind !== 'git_write' || !task.activeAttemptId)
                    throw new Error('STAGED_GIT_WRITE_AGENT_ADMISSION_DENIED');
                const result = await activeExecutor.executeTask(task, () => { });
                await (0, git_write_completion_1.exchangeGitWriteCompletion)(socket, { type: 'GIT_WRITE_COMPLETE',
                    messageId: crypto.randomUUID(), taskId: task.taskId, attemptId: task.activeAttemptId, result }, allowed);
                return;
            }
            if (task.capability === 'local:git_network') {
                const allowed = () => !this.lastPolicyError && !!socket && socket === this.ws && socket === this.registeredSocket &&
                    socket.readyState === ws_1.WebSocket.OPEN && this.gitNetworkNegotiated &&
                    this.activeTasks.get(task.taskId) === task && this.taskSockets.get(task.taskId) === socket &&
                    task.targetDeviceId === this.config.deviceId && task.lease?.claimedSessionId === this.registeredSessionId &&
                    task.metadata?.executionAdmission?.policyRevision === this.currentExecutionPolicyRevision();
                if (!allowed() || task.metadata?.stagedAdmission?.kind !== 'git_network' || !task.activeAttemptId)
                    throw new Error('STAGED_GIT_NETWORK_AGENT_ADMISSION_DENIED');
                const result = await activeExecutor.executeTask(task, () => { }, control?.controller.signal);
                await (0, git_write_completion_1.exchangeGitNetworkCompletion)(socket, { type: 'GIT_NETWORK_COMPLETE',
                    messageId: crypto.randomUUID(), taskId: task.taskId, attemptId: task.activeAttemptId, result }, allowed);
                return;
            }
            if (task.metadata?.artifactTransfer?.mode === 'large-v1') {
                const binding = this.stagedLargeArtifactBinding;
                const policyRevision = this.currentExecutionPolicyRevision();
                const allowed = () => !this.lastPolicyError && !!socket && socket === this.ws && socket === this.registeredSocket &&
                    socket.readyState === ws_1.WebSocket.OPEN && this.largeArtifactTransferNegotiated &&
                    this.activeTasks.get(task.taskId) === task && this.taskSockets.get(task.taskId) === socket &&
                    task.targetDeviceId === this.config.deviceId && task.lease?.claimedSessionId === this.registeredSessionId &&
                    !!policyRevision && task.metadata?.executionAdmission?.policyRevision === policyRevision &&
                    !control?.controller.signal.aborted;
                if (!binding || !allowed() || !['local:build_project', 'local:run_tests'].includes(task.capability))
                    throw new Error('STAGED_ARTIFACT_AGENT_ADMISSION_DENIED');
                const batch = await binding.execute(activeExecutor, task, control?.controller.signal);
                await (0, artifact_uploader_1.uploadLargeArtifactBatch)(task, policyRevision, batch, request => (0, artifact_uploader_1.exchangeLargeArtifactRequest)(socket, request, allowed, control?.controller.signal), allowed);
                return;
            }
            if (task.metadata?.artifactTransfer) {
                const binding = this.stagedArtifactBinding;
                const allowed = () => !this.lastPolicyError && !!socket && socket === this.ws && socket === this.registeredSocket &&
                    socket.readyState === ws_1.WebSocket.OPEN && this.artifactTransferNegotiated &&
                    this.activeTasks.get(task.taskId) === task && this.taskSockets.get(task.taskId) === socket &&
                    task.targetDeviceId === this.config.deviceId && task.lease?.claimedSessionId === this.registeredSessionId &&
                    task.metadata?.executionAdmission?.policyRevision === this.currentExecutionPolicyRevision() &&
                    !control?.controller.signal.aborted;
                if (!binding || !allowed() || !['local:build_project', 'local:run_tests'].includes(task.capability))
                    throw new Error('STAGED_ARTIFACT_AGENT_ADMISSION_DENIED');
                const batch = await binding.execute(activeExecutor, task, control?.controller.signal);
                await (0, artifact_uploader_1.uploadStagedArtifactBatch)(task, batch, request => (0, artifact_uploader_1.exchangeArtifactRequest)(socket, request, allowed, control?.controller.signal), allowed);
                return;
            }
            if ((this.stagedArtifactBinding || this.stagedLargeArtifactBinding) && ['local:build_project', 'local:run_tests'].includes(task.capability))
                throw new Error('STAGED_ARTIFACT_AGENT_ADMISSION_DENIED');
            const result = await activeExecutor.executeTask(task, (line) => {
                logBuffer.push(line);
                if (logBuffer.length >= 5) {
                    flushLogs();
                }
            }, control?.controller.signal);
            flushLogs();
            sendForAttempt({
                type: 'TASK_COMPLETE',
                messageId: crypto.randomUUID(),
                timestamp: Date.now(),
                taskId: task.taskId,
                deviceId: this.config.deviceId,
                result
            });
        }
        catch (err) {
            const errCode = err.code || (typeof err.message === 'string' && err.message.split(':')[0]) || 'LOCAL_TASK_EXECUTION_ERROR';
            if (errCode === 'LOCAL_PROCESS_CANCELLED' && control?.requestId && control.controller.signal.aborted) {
                sendForAttempt({
                    type: 'TASK_CANCEL_CONFIRMED', messageId: crypto.randomUUID(), timestamp: Date.now(),
                    taskId: task.taskId, deviceId: this.config.deviceId, requestId: control.requestId
                });
                return;
            }
            if (task.capability === 'local:git_write' || task.capability === 'local:git_network' || (errCode === 'LOCAL_PROCESS_TREE_UNCERTAIN' && (0, capabilities_1.isSideEffectCapability)(task.capability)) || (task.metadata?.artifactTransfer && /^(?:LARGE_)?(ARTIFACT_ACK_UNCERTAIN|ARTIFACT_ACK_DENIED|ARTIFACT_ATTEMPT_FENCED|ARTIFACT_TERMINAL_ACK_DENIED|ARTIFACT_LOCAL_CLEANUP_UNCERTAIN)$/.test(errCode))) {
                // Leave the attempt in flight for lease-expiry recovery. Never advertise
                // normal failure/completion or release the local agent lock.
                retainTaskForAudit = true;
                this.isRunning = false;
                if (this.reconnectTimeout)
                    clearTimeout(this.reconnectTimeout);
                if (this.registrationTimer)
                    clearTimeout(this.registrationTimer);
                if (this.pollTimer)
                    clearInterval(this.pollTimer);
                if (this.heartbeatTimer)
                    clearInterval(this.heartbeatTimer);
                this.registeredSocket = undefined;
                try {
                    this.ws?.terminate();
                }
                catch { }
                this.notifyPolicyRejected(task.capability === 'local:git_write'
                    ? 'GIT_WRITE_RECONCILIATION_REQUIRED: Manual task and repository reconciliation required.'
                    : task.capability === 'local:git_network'
                        ? 'GIT_NETWORK_RECONCILIATION_REQUIRED: Manual task, fence and remote reconciliation required.'
                        : errCode === 'LOCAL_PROCESS_TREE_UNCERTAIN'
                            ? 'LOCAL_PROCESS_TREE_UNCERTAIN: Manual task and process-tree reconciliation required.'
                            : errCode + ': Manual task and artifact reconciliation required.');
                return;
            }
            sendForAttempt({
                type: 'TASK_FAIL',
                messageId: crypto.randomUUID(),
                timestamp: Date.now(),
                taskId: task.taskId,
                deviceId: this.config.deviceId,
                retryable: false,
                error: {
                    code: errCode,
                    message: err.message || 'Unknown execution error'
                }
            });
        }
        finally {
            if (!retainTaskForAudit && this.activeTasks.get(task.taskId) === task) {
                this.activeTasks.delete(task.taskId);
                this.taskSockets.delete(task.taskId);
                this.executionCancels.delete(task.taskId);
            }
            this.refreshExecutorConfigIfIdle();
        }
    }
}
exports.LocalAgentClient = LocalAgentClient;
