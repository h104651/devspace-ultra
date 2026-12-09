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
exports.ConnectionManager = void 0;
const crypto = __importStar(require("crypto"));
const ws_1 = require("ws");
const scope_checker_1 = require("../security/scope-checker");
const capabilities_1 = require("../local-agent/capabilities");
const artifact_transfer_coordinator_1 = require("./artifact-transfer-coordinator");
const artifact_transfer_protocol_1 = require("./artifact-transfer-protocol");
const large_artifact_coordinator_1 = require("./large-artifact-coordinator");
const large_artifact_protocol_1 = require("./large-artifact-protocol");
const large_artifact_manifest_1 = require("../storage/large-artifact-manifest");
const runner_inventory_1 = require("../local-agent/runner-inventory");
const connection_health_policy_1 = require("./connection-health-policy");
const recovery_authority_1 = require("./recovery-authority");
class ConnectionManager {
    allowsStagedGitWriteDevice;
    allowsStagedGitNetworkDevice;
    agents = new Map();
    sockets = new Map();
    authManager;
    killSwitch;
    auditLogger;
    taskStore;
    recoveryStore;
    artifactTransfer;
    largeArtifactTransfer;
    constructor(authManager, killSwitch, auditLogger, taskStore, recoveryStore, artifactTransfer, allowsStagedGitWriteDevice = () => false, allowsStagedGitNetworkDevice = () => false) {
        this.allowsStagedGitWriteDevice = allowsStagedGitWriteDevice;
        this.allowsStagedGitNetworkDevice = allowsStagedGitNetworkDevice;
        this.authManager = authManager;
        this.killSwitch = killSwitch;
        this.auditLogger = auditLogger;
        this.taskStore = taskStore;
        this.recoveryStore = recoveryStore || new recovery_authority_1.FileRecoveryReservationStore();
        if (artifactTransfer) {
            this.artifactTransfer = new artifact_transfer_coordinator_1.ArtifactTransferCoordinator(taskStore, artifactTransfer.chunks, artifactTransfer.artifacts, identity => this.artifactSessionAllowed(identity));
            if (artifactTransfer.largeStorage) {
                this.largeArtifactTransfer = new large_artifact_coordinator_1.LargeArtifactTransferCoordinator(taskStore, artifactTransfer.largeStorage, identity => this.largeArtifactSessionAllowed(identity), undefined, artifactTransfer.artifacts);
            }
        }
    }
    artifactSessionAllowed(identity) {
        const agent = this.agents.get(identity.deviceId);
        const task = this.taskStore.getTask(identity.taskId);
        return !!agent && !!task && !agent.recoveryCommitPending && agent.supportsArtifactTransfer === true &&
            agent.sessionId === identity.sessionId && agent.executionPolicyRevision === identity.policyRevision &&
            agent.capabilities.includes(task.capability) && agent.socket.readyState === ws_1.WebSocket.OPEN &&
            (0, connection_health_policy_1.isSessionHealthy)(agent) && this.killSwitch.isExecutionAllowed('local', identity.deviceId).allowed &&
            this.authManager.getDevice(identity.deviceId)?.status !== 'revoked';
    }
    largeArtifactSessionAllowed(identity) {
        const agent = this.agents.get(identity.deviceId);
        const task = this.taskStore.getTask(identity.taskId);
        return !!agent && !!task && !agent.recoveryCommitPending &&
            agent.supportsLargeArtifactTransfer === true &&
            agent.largeArtifactProtocolVersion === large_artifact_manifest_1.LARGE_ARTIFACT_PROTOCOL_VERSION &&
            agent.sessionId === identity.sessionId && agent.executionPolicyRevision === identity.policyRevision &&
            agent.capabilities.includes(task.capability) && agent.socket.readyState === ws_1.WebSocket.OPEN &&
            (0, connection_health_policy_1.isSessionHealthy)(agent) && this.killSwitch.isExecutionAllowed('local', identity.deviceId).allowed &&
            this.authManager.getDevice(identity.deviceId)?.status !== 'revoked';
    }
    handleRecoveryPreflight(rawToken, body) {
        const val = this.authManager.validateToken(rawToken);
        if (!val.valid || !val.payload || val.payload.type !== 'device') {
            return { status: 401, body: { admitted: false, error: `AUTH_FAILED: ${val.error || 'Device token required'}` } };
        }
        const authoritativeDeviceId = val.payload.subjectId;
        const parsed = (0, recovery_authority_1.parseRecoveryPreflightRequest)(body, authoritativeDeviceId);
        if (!parsed.ok) {
            return { status: parsed.status, body: { admitted: false, error: parsed.error } };
        }
        const ks = this.killSwitch.getState();
        if (ks.globalEmergencyStop || ks.disableLocalAgentExecution ||
            this.killSwitch.isDeviceRevoked(authoritativeDeviceId) ||
            this.authManager.getDevice(authoritativeDeviceId)?.status === 'revoked') {
            return { status: 403, body: { admitted: false, reason: 'DEVICE_REVOKED_OR_KILL_SWITCH' } };
        }
        const now = Date.now();
        const oldAgent = this.agents.get(authoritativeDeviceId);
        if (oldAgent && oldAgent.socket.readyState === ws_1.WebSocket.OPEN && (0, connection_health_policy_1.isSessionHealthy)(oldAgent, now, connection_health_policy_1.HEARTBEAT_TTL_MS)) {
            return { status: 409, body: { admitted: false, reason: 'ACTIVE_SESSION_EXISTS' } };
        }
        if (oldAgent) {
            this.agents.delete(authoritativeDeviceId);
            this.sockets.delete(oldAgent.socket);
            this.taskStore.failTasksForSupersededSession(authoritativeDeviceId, oldAgent.sessionId, 'Stale session evicted during recovery preflight');
            try {
                oldAgent.socket.close(1000, 'Stale session evicted');
            }
            catch { }
        }
        this.taskStore.recoverStaleTasks();
        const eligibility = (0, recovery_authority_1.evaluateDeviceRecoveryEligibility)(this.taskStore.listTasks({ backend: 'local' }), authoritativeDeviceId);
        if (!eligibility.eligible) {
            return {
                status: 409,
                body: {
                    admitted: false,
                    reason: eligibility.reason,
                    blockingTaskIds: eligibility.blockingTaskIds
                }
            };
        }
        const tokenHash = (0, recovery_authority_1.sha256Hex)(rawToken);
        const tokenId = val.payload.tokenId;
        const existing = this.recoveryStore.get(authoritativeDeviceId);
        const ticket = (0, recovery_authority_1.mintRecoveryTicket)();
        let nextReservation;
        if (parsed.phase === 'renew') {
            if (!existing || existing.status !== 'reserved' ||
                now > (0, recovery_authority_1.getReservationFenceExpiry)(existing) ||
                existing.recoveryEpoch !== parsed.recoveryEpoch ||
                existing.tokenId !== tokenId || existing.tokenHash !== tokenHash ||
                existing.previousInstanceId !== parsed.previousInstanceId ||
                existing.newInstanceId !== parsed.newInstanceId ||
                existing.previousBootFingerprint !== parsed.previousBootFingerprint ||
                existing.currentBootFingerprint !== parsed.currentBootFingerprint) {
                return { status: 409, body: { admitted: false, reason: 'RECOVERY_RESERVATION_NOT_RENEWABLE' } };
            }
            if (existing.renewalCount >= recovery_authority_1.MAX_RECOVERY_TICKET_RENEWALS) {
                return { status: 409, body: { admitted: false, reason: 'RECOVERY_RENEWAL_LIMIT_EXCEEDED' } };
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
                    return { status: 409, body: { admitted: false, reason: 'ACTIVE_RECOVERY_RESERVATION_EXISTS' } };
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
            this.recoveryStore.set(authoritativeDeviceId, nextReservation);
        }
        catch {
            return { status: 500, body: { admitted: false, error: 'RECOVERY_PERSISTENCE_FAILED' } };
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
        return {
            status: 200,
            body: {
                admitted: true,
                deviceId: authoritativeDeviceId,
                recoveryTicket: ticket,
                recoveryEpoch: nextReservation.recoveryEpoch,
                recoveryNonce: nextReservation.nonce,
                expiresAt: nextReservation.expiresAt,
                fenceExpiresAt: nextReservation.fenceExpiresAt,
                ttlMs: recovery_authority_1.RECOVERY_TICKET_TTL_MS,
                renewalCount: nextReservation.renewalCount
            }
        };
    }
    handleConnection(socket, ip) {
        let authenticatedDeviceId;
        socket.on('message', (data) => {
            try {
                const raw = data.toString('utf-8');
                const msg = JSON.parse(raw);
                this.processMessage(socket, msg, authenticatedDeviceId, (devId) => {
                    authenticatedDeviceId = devId;
                }, ip);
            }
            catch (err) {
                socket.send(JSON.stringify({
                    type: 'ERROR',
                    messageId: 'err',
                    timestamp: Date.now(),
                    error: `INVALID_MESSAGE: ${err.message}`
                }));
            }
        });
        socket.on('close', () => {
            const closedAgent = this.sockets.get(socket);
            this.sockets.delete(socket);
            if (authenticatedDeviceId) {
                const active = this.agents.get(authenticatedDeviceId);
                // Fencing: Only update device offline status if the closing socket matches the active session
                if (closedAgent && active && active.sessionId === closedAgent.sessionId) {
                    const remaining = Array.from(this.sockets.values()).filter(a => a.deviceId === authenticatedDeviceId);
                    if (remaining.length === 0) {
                        this.agents.delete(authenticatedDeviceId);
                        if (this.authManager.getDevice(authenticatedDeviceId)?.status !== 'revoked' && !this.killSwitch.isDeviceRevoked(authenticatedDeviceId)) {
                            this.authManager.updateDeviceStatus(authenticatedDeviceId, 'offline');
                        }
                    }
                    else {
                        this.agents.set(authenticatedDeviceId, remaining[remaining.length - 1]);
                    }
                }
                this.auditLogger.log({
                    actor: authenticatedDeviceId,
                    actorType: 'device',
                    action: 'AGENT_DISCONNECT',
                    result: 'SUCCESS',
                    details: { sessionId: closedAgent?.sessionId },
                    ip
                });
            }
        });
    }
    processMessage(socket, msg, authenticatedDeviceId, setDeviceId, ip) {
        if (msg.type === 'AGENT_REGISTER') {
            if (authenticatedDeviceId || this.sockets.has(socket)) {
                socket.close(1008, 'Already registered');
                return;
            }
            const auth = this.authManager.validateToken(msg.token);
            if (!auth.valid || !auth.payload || auth.payload.type !== 'device') {
                socket.send(JSON.stringify({
                    type: 'ERROR',
                    messageId: msg.messageId,
                    timestamp: Date.now(),
                    error: `AUTH_FAILED: Device token required (received ${auth.payload?.type || 'invalid'})`
                }));
                socket.close();
                return;
            }
            if (msg.deviceId && auth.payload.subjectId !== msg.deviceId) {
                socket.send(JSON.stringify({
                    type: 'ERROR',
                    messageId: msg.messageId,
                    timestamp: Date.now(),
                    error: `AUTH_FAILED: deviceId mismatch (token subject: ${auth.payload.subjectId}, message deviceId: ${msg.deviceId})`
                }));
                socket.close();
                return;
            }
            const authoritativeDeviceId = auth.payload.subjectId;
            if (this.killSwitch.isDeviceRevoked(authoritativeDeviceId) || this.authManager.getDevice(authoritativeDeviceId)?.status === 'revoked') {
                socket.send(JSON.stringify({
                    type: 'ERROR',
                    messageId: msg.messageId,
                    timestamp: Date.now(),
                    error: 'DEVICE_REVOKED: Device is revoked'
                }));
                socket.close();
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
                        this.allowsStagedGitWriteDevice(authoritativeDeviceId) && auth.payload.scopes.includes('local:git:write');
                // Dedicated opt-in Git network broker advertises no generic execution or write capability.
                if (msg.supportsGitNetwork === true || requestedCaps.includes('local:git_network'))
                    return cap === 'local:git_network' && requestedCaps.length === 1 && msg.supportsAttemptFencing === true &&
                        msg.supportsGitNetwork === true && !!executionPolicyRevision && msg.platform === 'windows' &&
                        this.allowsStagedGitNetworkDevice(authoritativeDeviceId) && auth.payload.scopes.includes('local:git:network');
                if (!(0, capabilities_1.isLocalExecutableCapability)(cap))
                    return false;
                if (cap === 'local:git_read' && (!Array.isArray(msg.capabilities) || !msg.capabilities.includes(cap) || msg.supportsAttemptFencing !== true))
                    return false;
                if ((cap === 'local:run_tests' || cap === 'local:build_project' || cap === 'local:git_read') && !executionPolicyRevision)
                    return false;
                const requiredScope = scope_checker_1.ScopeChecker.getRequiredScopeForCapability(cap);
                if ((msg.supportsArtifactTransfer === true || msg.supportsLargeArtifactTransfer === true) && (cap === 'local:run_tests' || cap === 'local:build_project'))
                    return auth.payload.scopes.includes(requiredScope);
                return scope_checker_1.ScopeChecker.hasScope(auth.payload.scopes, requiredScope);
            });
            // Evict any prior connection for this device ID to maintain single active session
            let reconnectIdentity;
            try {
                reconnectIdentity = (0, connection_health_policy_1.parseReconnectIdentity)(msg);
            }
            catch {
                socket.close(1008, 'Invalid reconnect identity');
                return;
            }
            const oldAgent = this.agents.get(authoritativeDeviceId);
            const resume = (0, connection_health_policy_1.canResumeSession)(oldAgent, reconnectIdentity);
            if ((0, connection_health_policy_1.isSameReconnectIdentity)(oldAgent, reconnectIdentity) && !resume) {
                socket.close(1008, 'Stale reconnect sequence');
                return;
            }
            if (oldAgent && oldAgent.socket !== socket && (0, connection_health_policy_1.isSessionHealthy)(oldAgent) && oldAgent.socket.readyState === ws_1.WebSocket.OPEN && !resume) {
                socket.close(1008, reconnectIdentity ? 'Duplicate active device instance' : 'Duplicate active device session');
                return;
            }
            const now = Date.now();
            const recoveryClaim = (0, recovery_authority_1.extractRecoveryTicketClaim)(msg);
            const currentReservation = this.recoveryStore.get(authoritativeDeviceId);
            let consumedReservation;
            let recoveryCommitPending = false;
            let recoveryEpoch;
            let recoveryNewInstanceId;
            if (recoveryClaim.present) {
                if (!recoveryClaim.valid || !recoveryClaim.claim) {
                    socket.send(JSON.stringify({ type: 'ERROR', messageId: msg.messageId, timestamp: now, error: `RECOVERY_REJECTED: ${recoveryClaim.reason}` }));
                    socket.close(1008, recoveryClaim.reason);
                    return;
                }
                const ks = this.killSwitch.getState();
                if (ks.globalEmergencyStop || ks.disableLocalAgentExecution) {
                    socket.send(JSON.stringify({ type: 'ERROR', messageId: msg.messageId, timestamp: now, error: 'RECOVERY_REJECTED: KILL_SWITCH_ACTIVE' }));
                    socket.close(1008, 'Kill switch active');
                    return;
                }
                const ticketCheck = (0, recovery_authority_1.validateReservationForRegistration)(currentReservation, recoveryClaim.claim, authoritativeDeviceId, auth.payload.tokenId, msg.token, now);
                if (!ticketCheck.valid) {
                    socket.send(JSON.stringify({ type: 'ERROR', messageId: msg.messageId, timestamp: now, error: `RECOVERY_REJECTED: ${ticketCheck.reason}` }));
                    socket.close(1008, ticketCheck.reason);
                    return;
                }
                if (oldAgent && oldAgent.socket !== socket && (0, connection_health_policy_1.isSessionHealthy)(oldAgent, now, connection_health_policy_1.HEARTBEAT_TTL_MS) && oldAgent.socket.readyState === ws_1.WebSocket.OPEN) {
                    socket.send(JSON.stringify({ type: 'ERROR', messageId: msg.messageId, timestamp: now, error: 'RECOVERY_REJECTED: ACTIVE_SESSION_EXISTS' }));
                    socket.close(1008, 'Active session exists');
                    return;
                }
                this.taskStore.recoverStaleTasks();
                const eligibility = (0, recovery_authority_1.evaluateDeviceRecoveryEligibility)(this.taskStore.listTasks({ backend: 'local' }), authoritativeDeviceId);
                if (!eligibility.eligible) {
                    socket.send(JSON.stringify({ type: 'ERROR', messageId: msg.messageId, timestamp: now, error: `RECOVERY_REJECTED: ${eligibility.reason}` }));
                    socket.close(1008, eligibility.reason);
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
                const fence = (0, recovery_authority_1.isReservationBlockingCompetingAccess)(currentReservation, now, resume ? oldAgent?.sessionId : undefined);
                if (fence.blocked) {
                    socket.send(JSON.stringify({ type: 'ERROR', messageId: msg.messageId, timestamp: now, error: fence.reason }));
                    socket.close(1008, 'Recovery fenced');
                    return;
                }
                if (!resume) {
                    this.taskStore.recoverStaleTasks();
                    const eligibility = (0, recovery_authority_1.evaluateDeviceRecoveryEligibility)(this.taskStore.listTasks({ backend: 'local' }), authoritativeDeviceId);
                    if (!eligibility.eligible && eligibility.reason === 'UNRESOLVED_MUTATION_AUDIT_REQUIRED') {
                        socket.send(JSON.stringify({ type: 'ERROR', messageId: msg.messageId, timestamp: now, error: 'UNRESOLVED_MUTATION_AUDIT_REQUIRED' }));
                        socket.close(1008, 'Unresolved mutation audit required');
                        return;
                    }
                }
                else if (oldAgent?.recoveryCommitPending) {
                    if (!currentReservation || currentReservation.status !== 'consumed_pending_commit' ||
                        currentReservation.consumedBySessionId !== oldAgent.sessionId ||
                        currentReservation.recoveryEpoch !== oldAgent.recoveryEpoch) {
                        socket.send(JSON.stringify({ type: 'ERROR', messageId: msg.messageId, timestamp: now, error: 'RECOVERY_RESERVATION_MISSING' }));
                        socket.close(1008, 'Recovery reservation missing');
                        return;
                    }
                    if (now > (0, recovery_authority_1.getCommitFenceExpiry)(currentReservation)) {
                        socket.send(JSON.stringify({ type: 'ERROR', messageId: msg.messageId, timestamp: now, error: 'RECOVERY_COMMIT_EXPIRED' }));
                        socket.close(1008, 'Recovery commit expired');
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
            const sessionId = crypto.randomUUID();
            if (consumedReservation) {
                consumedReservation.consumedBySessionId = sessionId;
                try {
                    this.recoveryStore.set(authoritativeDeviceId, consumedReservation);
                }
                catch {
                    socket.send(JSON.stringify({ type: 'ERROR', messageId: msg.messageId, timestamp: now, error: 'RECOVERY_PERSISTENCE_FAILED' }));
                    socket.close(1011, 'Persistence failed');
                    return;
                }
            }
            if (oldAgent && oldAgent.socket !== socket) {
                this.agents.delete(authoritativeDeviceId);
                this.sockets.delete(oldAgent.socket);
                this.taskStore.failTasksForSupersededSession(authoritativeDeviceId, oldAgent.sessionId, 'New registration superseded session');
                try {
                    oldAgent.socket.close(1008, 'Superseded by new registration');
                }
                catch { }
                this.auditLogger.log({
                    actor: authoritativeDeviceId,
                    actorType: 'device',
                    action: 'AGENT_SESSION_SUPERSEDED',
                    result: 'SUCCESS',
                    details: { oldSessionId: oldAgent.sessionId, reason: 'Duplicate registration' },
                    ip
                });
            }
            setDeviceId(authoritativeDeviceId);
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
            const agent = {
                sessionId,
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
                socket,
                connectedAt: now,
                lastHeartbeatAt: now,
                ip
            };
            this.agents.set(authoritativeDeviceId, agent);
            this.sockets.set(socket, agent);
            this.authManager.rememberAuthenticatedDevice(msg.token, authoritativeDeviceId, msg.name || authoritativeDeviceId, effectiveCaps, msg.platform || 'windows');
            this.authManager.updateDeviceStatus(authoritativeDeviceId, 'online', ip);
            // NOTE: Connecting does NOT grant ownership of unassigned legacy tasks.
            // Tasks without verifiable claimant remain safely quarantined in queued state.
            this.auditLogger.log({
                actor: authoritativeDeviceId,
                actorType: 'device',
                action: 'AGENT_AUTHENTICATE',
                result: 'SUCCESS',
                ip
            });
            socket.send(JSON.stringify({
                type: 'AGENT_REGISTERED',
                messageId: msg.messageId,
                timestamp: Date.now(),
                deviceId: authoritativeDeviceId,
                sessionId,
                supportsArtifactTransfer: agent.supportsArtifactTransfer,
                supportsLargeArtifactTransfer: agent.supportsLargeArtifactTransfer === true,
                ...(agent.supportsLargeArtifactTransfer ? { largeArtifactProtocolVersion: large_artifact_manifest_1.LARGE_ARTIFACT_PROTOCOL_VERSION } : {}),
                supportsGitWrite: effectiveCaps.length === 1 && effectiveCaps[0] === 'local:git_write',
                supportsGitNetwork,
                ...(recoveryCommitPending ? { recoveryCommitRequired: true, recoveryEpoch } : {})
            }));
            return;
        }
        if (!authenticatedDeviceId) {
            socket.send(JSON.stringify({
                type: 'ERROR',
                messageId: msg.messageId,
                timestamp: Date.now(),
                error: 'AUTH_REQUIRED: Must authenticate with AGENT_REGISTER first'
            }));
            socket.close();
            return;
        }
        const agent = this.sockets.get(socket);
        if (!agent || agent.deviceId !== authenticatedDeviceId || this.agents.get(authenticatedDeviceId)?.sessionId !== agent.sessionId) {
            socket.close(1008, 'Session fenced');
            return;
        }
        if (!(0, connection_health_policy_1.isSessionHealthy)(agent)) {
            socket.close(1008, 'Heartbeat timeout');
            return;
        }
        const sessionId = agent.sessionId;
        const supportsAttemptFencing = agent.supportsAttemptFencing === true;
        const ownsAttempt = (taskId, attemptId) => !agent.recoveryCommitPending && this.taskStore.ownsLocalAttempt(taskId, authenticatedDeviceId, sessionId, attemptId, supportsAttemptFencing);
        if (this.killSwitch.isDeviceRevoked(authenticatedDeviceId) || this.authManager.getDevice(authenticatedDeviceId)?.status === 'revoked') {
            socket.send(JSON.stringify({
                type: 'ERROR',
                messageId: msg.messageId,
                timestamp: Date.now(),
                error: 'DEVICE_REVOKED: Device is revoked'
            }));
            socket.close();
            this.agents.delete(authenticatedDeviceId);
            this.sockets.delete(socket);
            return;
        }
        if (msg.type === 'AGENT_HEARTBEAT') {
            const cancellations = [];
            agent.lastHeartbeatAt = Date.now();
            this.authManager.updateDeviceHeartbeat(authenticatedDeviceId);
            // Renew lease for all owned active tasks
            if (msg.activeTaskIds && Array.isArray(msg.activeTaskIds)) {
                for (const tid of msg.activeTaskIds) {
                    const attemptId = Array.isArray(msg.activeTaskAttempts) ? msg.activeTaskAttempts.find(a => a.taskId === tid)?.attemptId : undefined;
                    if (ownsAttempt(tid, attemptId)) {
                        this.taskStore.renewLease(tid, authenticatedDeviceId, undefined, sessionId);
                        if (agent.supportsExecutionCancellation && attemptId) {
                            const request = this.taskStore.getPendingExecutionCancellation(tid, authenticatedDeviceId, sessionId, attemptId);
                            if (request)
                                cancellations.push(request);
                        }
                    }
                }
            }
            socket.send(JSON.stringify({
                type: 'AGENT_HEARTBEAT_ACK',
                messageId: msg.messageId,
                timestamp: Date.now(),
                ...(cancellations.length ? { cancellations } : {})
            }));
            return;
        }
        if (msg.type === 'AGENT_RECOVERY_COMMIT_ACK') {
            const now = Date.now();
            const latestActive = this.agents.get(authenticatedDeviceId);
            if (!latestActive || latestActive.sessionId !== sessionId || latestActive.socket !== socket) {
                socket.send(JSON.stringify({
                    type: 'ERROR',
                    messageId: msg.messageId,
                    timestamp: now,
                    error: 'SESSION_FENCED: Session is no longer active'
                }));
                try {
                    socket.close(1008, 'Session fenced');
                }
                catch { }
                return;
            }
            if (msg.deviceId !== authenticatedDeviceId ||
                msg.sessionId !== sessionId ||
                !Number.isSafeInteger(msg.recoveryEpoch) || msg.recoveryEpoch < 1) {
                socket.send(JSON.stringify({
                    type: 'ERROR',
                    messageId: msg.messageId,
                    timestamp: now,
                    error: 'RECOVERY_COMMIT_IDENTITY_MISMATCH'
                }));
                return;
            }
            const existingRes = this.recoveryStore.get(authenticatedDeviceId);
            if (!existingRes) {
                socket.send(JSON.stringify({
                    type: 'ERROR',
                    messageId: msg.messageId,
                    timestamp: now,
                    error: 'RECOVERY_RESERVATION_MISSING'
                }));
                return;
            }
            if (existingRes.recoveryEpoch !== msg.recoveryEpoch) {
                socket.send(JSON.stringify({
                    type: 'ERROR',
                    messageId: msg.messageId,
                    timestamp: now,
                    error: 'RECOVERY_COMMIT_EPOCH_MISMATCH'
                }));
                return;
            }
            if (existingRes.status === 'committed') {
                if (existingRes.consumedBySessionId === sessionId &&
                    agent.recoveryEpoch === msg.recoveryEpoch &&
                    agent.recoveryCommitPending === false) {
                    socket.send(JSON.stringify({
                        type: 'AGENT_RECOVERY_COMMITTED',
                        messageId: msg.messageId,
                        timestamp: now,
                        deviceId: authenticatedDeviceId,
                        sessionId,
                        recoveryEpoch: existingRes.recoveryEpoch
                    }));
                    return;
                }
                socket.send(JSON.stringify({
                    type: 'ERROR',
                    messageId: msg.messageId,
                    timestamp: now,
                    error: 'RECOVERY_COMMIT_STATE_MISMATCH'
                }));
                return;
            }
            if (existingRes.status !== 'consumed_pending_commit') {
                socket.send(JSON.stringify({
                    type: 'ERROR',
                    messageId: msg.messageId,
                    timestamp: now,
                    error: 'RECOVERY_COMMIT_RESERVATION_NOT_PENDING'
                }));
                return;
            }
            if (agent.recoveryCommitPending !== true || agent.recoveryEpoch !== existingRes.recoveryEpoch) {
                socket.send(JSON.stringify({
                    type: 'ERROR',
                    messageId: msg.messageId,
                    timestamp: now,
                    error: 'RECOVERY_COMMIT_NOT_PENDING_ON_SESSION'
                }));
                return;
            }
            if (!existingRes.consumedBySessionId || existingRes.consumedBySessionId !== sessionId) {
                socket.send(JSON.stringify({
                    type: 'ERROR',
                    messageId: msg.messageId,
                    timestamp: now,
                    error: 'RECOVERY_COMMIT_SESSION_MISMATCH'
                }));
                return;
            }
            if (now > (0, recovery_authority_1.getCommitFenceExpiry)(existingRes)) {
                socket.send(JSON.stringify({
                    type: 'ERROR',
                    messageId: msg.messageId,
                    timestamp: now,
                    error: 'RECOVERY_COMMIT_EXPIRED'
                }));
                try {
                    socket.close(1008, 'Recovery commit expired');
                }
                catch { }
                return;
            }
            try {
                this.recoveryStore.set(authenticatedDeviceId, {
                    ...existingRes,
                    status: 'committed',
                    committedAt: now
                });
            }
            catch {
                socket.send(JSON.stringify({
                    type: 'ERROR',
                    messageId: msg.messageId,
                    timestamp: now,
                    error: 'RECOVERY_COMMIT_PERSISTENCE_FAILED'
                }));
                return;
            }
            agent.recoveryCommitPending = false;
            socket.send(JSON.stringify({
                type: 'AGENT_RECOVERY_COMMITTED',
                messageId: msg.messageId,
                timestamp: Date.now(),
                deviceId: authenticatedDeviceId,
                sessionId,
                recoveryEpoch: existingRes.recoveryEpoch
            }));
            return;
        }
        if (msg.type === 'TASK_CLAIM_POLL') {
            const curRes = this.recoveryStore.get(authenticatedDeviceId);
            if (agent.recoveryCommitPending ||
                (curRes && curRes.status === 'consumed_pending_commit' && curRes.consumedBySessionId === sessionId)) {
                socket.send(JSON.stringify({
                    type: 'ERROR',
                    messageId: msg.messageId,
                    timestamp: Date.now(),
                    error: 'RECOVERY_COMMIT_REQUIRED: Local recovery journal commit acknowledgement required before polling tasks'
                }));
                return;
            }
            const claimFence = (0, recovery_authority_1.isReservationBlockingCompetingAccess)(curRes, Date.now(), sessionId);
            if (claimFence.blocked) {
                socket.send(JSON.stringify({
                    type: 'ERROR',
                    messageId: msg.messageId,
                    timestamp: Date.now(),
                    error: claimFence.reason
                }));
                return;
            }
            // Use strictly the agent's authorized capabilities, ignoring unauthorized escalation
            // Execution capabilities must be both session-authorized and currently requested by the agent.
            if (agent.executionPolicyRevision && msg.executionPolicyRevision !== agent.executionPolicyRevision) {
                agent.executionPolicyRevision = undefined;
            }
            const claimCapabilities = agent.capabilities.filter(cap => {
                if (cap !== 'local:run_tests' && cap !== 'local:build_project' && cap !== 'local:git_read' && cap !== 'local:git_write' && cap !== 'local:git_network')
                    return true;
                return !!agent.executionPolicyRevision && Array.isArray(msg.supportedCapabilities) && msg.supportedCapabilities.includes(cap);
            });
            const task = this.taskStore.claimTask(authenticatedDeviceId, claimCapabilities, undefined, sessionId, supportsAttemptFencing, agent.executionPolicyRevision, agent.supportsArtifactTransfer === true, agent.supportsLargeArtifactTransfer === true);
            if (task) {
                socket.send(JSON.stringify({
                    type: 'TASK_ASSIGNED',
                    messageId: msg.messageId,
                    timestamp: Date.now(),
                    task
                }));
            }
            return;
        }
        if (msg.type === 'TASK_ACK') {
            if (!ownsAttempt(msg.taskId, msg.attemptId)) {
                this.auditLogger.log({
                    actor: authenticatedDeviceId,
                    actorType: 'device',
                    action: 'TASK_ACK_REJECTED',
                    taskId: msg.taskId,
                    result: 'FAILURE',
                    details: { reason: 'Task lease not owned by authenticated device' }
                });
                socket.send(JSON.stringify({
                    type: 'ERROR',
                    messageId: msg.messageId,
                    timestamp: Date.now(),
                    error: 'LEASE_VIOLATION: Task lease not owned by device'
                }));
                return;
            }
            this.taskStore.acknowledgeTask(msg.taskId, authenticatedDeviceId, sessionId);
            return;
        }
        if (msg.type === 'TASK_PROGRESS') {
            if (ownsAttempt(msg.taskId, msg.attemptId)) {
                this.taskStore.startTask(msg.taskId, authenticatedDeviceId, sessionId);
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
            const session = { deviceId: authenticatedDeviceId, sessionId, policyRevision: agent.executionPolicyRevision };
            const allowed = () => this.agents.get(authenticatedDeviceId)?.socket === socket &&
                this.artifactSessionAllowed({ ...session, taskId: msg.taskId, attemptId: msg.attemptId });
            void (0, artifact_transfer_protocol_1.handleArtifactTransferMessage)(this.artifactTransfer, msg, session, allowed).then(ack => {
                if (this.agents.get(authenticatedDeviceId)?.socket === socket && socket.readyState === ws_1.WebSocket.OPEN) {
                    try {
                        socket.send(JSON.stringify(ack));
                    }
                    catch { }
                }
            }).catch(() => { });
            return;
        }
        if ((0, large_artifact_protocol_1.isLargeArtifactTransferRequest)(msg)) {
            const session = { deviceId: authenticatedDeviceId, sessionId, policyRevision: agent.executionPolicyRevision };
            const allowed = () => this.agents.get(authenticatedDeviceId)?.socket === socket &&
                this.largeArtifactSessionAllowed({ ...session, taskId: msg.taskId, attemptId: msg.attemptId });
            void (0, large_artifact_protocol_1.handleLargeArtifactTransferMessage)(this.largeArtifactTransfer, msg, session, allowed).then(ack => {
                if (this.agents.get(authenticatedDeviceId)?.socket === socket && socket.readyState === ws_1.WebSocket.OPEN) {
                    try {
                        socket.send(JSON.stringify(ack));
                    }
                    catch { }
                }
            }).catch(() => { });
            return;
        }
        if (msg.type === 'GIT_WRITE_COMPLETE') {
            let ok = false;
            try {
                ok = !agent.recoveryCommitPending && supportsAttemptFencing && agent.capabilities.length === 1 && agent.capabilities[0] === 'local:git_write' &&
                    this.killSwitch.isExecutionAllowed('local', authenticatedDeviceId).allowed &&
                    this.taskStore.completeStagedGitWrite(msg.taskId, msg.result, authenticatedDeviceId, sessionId, agent.executionPolicyRevision, msg.attemptId);
            }
            catch { }
            socket.send(JSON.stringify({ type: 'GIT_WRITE_ACK', messageId: msg.messageId, taskId: msg.taskId, attemptId: msg.attemptId, ok }));
            return;
        }
        if (msg.type === 'GIT_NETWORK_COMPLETE') {
            let ok = false;
            try {
                ok = !agent.recoveryCommitPending && supportsAttemptFencing && agent.capabilities.length === 1 && agent.capabilities[0] === 'local:git_network' &&
                    this.killSwitch.isExecutionAllowed('local', authenticatedDeviceId).allowed &&
                    this.taskStore.completeStagedGitNetwork(msg.taskId, msg.result, authenticatedDeviceId, sessionId, agent.executionPolicyRevision, msg.attemptId);
            }
            catch { }
            socket.send(JSON.stringify({ type: 'GIT_NETWORK_ACK', messageId: msg.messageId, taskId: msg.taskId, attemptId: msg.attemptId, ok }));
            return;
        }
        if (msg.type === 'TASK_COMPLETE') {
            if (!ownsAttempt(msg.taskId, msg.attemptId)) {
                this.auditLogger.log({
                    actor: authenticatedDeviceId,
                    actorType: 'device',
                    action: 'TASK_COMPLETE_REJECTED',
                    taskId: msg.taskId,
                    result: 'FAILURE',
                    details: { reason: 'Task lease not owned by authenticated device' }
                });
                socket.send(JSON.stringify({
                    type: 'ERROR',
                    messageId: msg.messageId,
                    timestamp: Date.now(),
                    error: 'LEASE_VIOLATION: Task lease not owned by device'
                }));
                return;
            }
            if (!this.taskStore.completeTask(msg.taskId, msg.result, authenticatedDeviceId, sessionId)) {
                socket.send(JSON.stringify({ type: 'ERROR', messageId: msg.messageId, timestamp: Date.now(), error: 'TASK_COMPLETION_DENIED' }));
                return;
            }
            this.auditLogger.log({
                actor: authenticatedDeviceId,
                actorType: 'device',
                action: 'TASK_COMPLETE',
                taskId: msg.taskId,
                result: 'SUCCESS'
            });
            return;
        }
        if (msg.type === 'TASK_CANCEL_CONFIRMED') {
            if (agent.supportsExecutionCancellation && ownsAttempt(msg.taskId, msg.attemptId)) {
                this.taskStore.confirmExecutionCancellation(msg.taskId, authenticatedDeviceId, sessionId, msg.attemptId, msg.requestId);
            }
            return;
        }
        if (msg.type === 'TASK_FAIL') {
            if (!ownsAttempt(msg.taskId, msg.attemptId)) {
                this.auditLogger.log({
                    actor: authenticatedDeviceId,
                    actorType: 'device',
                    action: 'TASK_FAIL_REJECTED',
                    taskId: msg.taskId,
                    result: 'FAILURE',
                    details: { reason: 'Task lease not owned by authenticated device' }
                });
                socket.send(JSON.stringify({
                    type: 'ERROR',
                    messageId: msg.messageId,
                    timestamp: Date.now(),
                    error: 'LEASE_VIOLATION: Task lease not owned by device'
                }));
                return;
            }
            this.taskStore.failTask(msg.taskId, msg.error, { retryable: msg.retryable ?? false, deviceId: authenticatedDeviceId, sessionId });
            this.auditLogger.log({
                actor: authenticatedDeviceId,
                actorType: 'device',
                action: 'TASK_FAIL',
                taskId: msg.taskId,
                result: 'FAILURE',
                details: typeof msg.error === 'object' ? msg.error : { error: msg.error }
            });
            return;
        }
    }
    getConnectedAgents(options) {
        const all = Array.from(this.sockets.values());
        if (!options?.healthyOnly)
            return all;
        const now = Date.now();
        return all.filter(a => this.agents.get(a.deviceId)?.sessionId === a.sessionId && a.socket.readyState === ws_1.WebSocket.OPEN && !this.killSwitch.isDeviceRevoked(a.deviceId) && this.authManager.getDevice(a.deviceId)?.status !== 'revoked' && (0, connection_health_policy_1.isSessionHealthy)(a, now));
    }
    getAgent(deviceId) {
        return this.agents.get(deviceId);
    }
    disconnectDevice(deviceId, reason = 'Device revoked') {
        const agent = this.agents.get(deviceId);
        if (agent) {
            try {
                agent.socket.send(JSON.stringify({
                    type: 'ERROR',
                    timestamp: Date.now(),
                    error: `DEVICE_REVOKED: ${reason}`
                }));
                agent.socket.close(1008, reason);
            }
            catch { }
            this.agents.delete(deviceId);
            this.sockets.delete(agent.socket);
        }
    }
    sendToAgent(deviceId, message) {
        const agent = this.agents.get(deviceId);
        if (!agent || agent.socket.readyState !== ws_1.WebSocket.OPEN) {
            return false;
        }
        agent.socket.send(JSON.stringify(message));
        return true;
    }
}
exports.ConnectionManager = ConnectionManager;
