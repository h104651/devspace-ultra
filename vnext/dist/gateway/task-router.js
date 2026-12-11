"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.TaskRouter = void 0;
const scope_checker_1 = require("../security/scope-checker");
const capabilities_1 = require("../local-agent/capabilities");
const git_read_plan_1 = require("../local-agent/git-read-plan");
const staged_toolchain_admission_1 = require("./staged-toolchain-admission");
const large_artifact_manifest_1 = require("../storage/large-artifact-manifest");
const staged_git_write_admission_1 = require("./staged-git-write-admission");
const git_write_intent_1 = require("../local-agent/git-write-intent");
const staged_git_network_admission_1 = require("./staged-git-network-admission");
const git_network_intent_1 = require("../local-agent/git-network-intent");
class TaskRouter {
    taskStore;
    idempotencyStore;
    kaggleBackend;
    swarmOrchestrator;
    killSwitch;
    auditLogger;
    connectionManager;
    authManager;
    stagedGitRules;
    stagedGitNetworkRules;
    stagedRules;
    cloudLargeArtifactOnly = false;
    constructor(taskStore, idempotencyStore, kaggleBackend, swarmOrchestrator, killSwitch, auditLogger, connectionManager, authManager, stagedRules, stagedGitRules, stagedGitNetworkRules) {
        this.taskStore = taskStore;
        this.idempotencyStore = idempotencyStore;
        this.kaggleBackend = kaggleBackend;
        this.swarmOrchestrator = swarmOrchestrator;
        this.killSwitch = killSwitch;
        this.auditLogger = auditLogger;
        this.connectionManager = connectionManager;
        this.authManager = authManager;
        this.stagedRules = Object.freeze((0, staged_toolchain_admission_1.normalizeStagedToolchainRules)(stagedRules));
        this.stagedGitRules = Object.freeze((0, staged_git_write_admission_1.normalizeStagedGitWriteRules)(stagedGitRules));
        this.stagedGitNetworkRules = Object.freeze((0, staged_git_network_admission_1.normalizeStagedGitNetworkRules)(stagedGitNetworkRules));
        this.taskStore.setStagedDispatchGuard?.(task => this.stagedPolicyAllows(task));
    }
    setConnectionManager(cm) {
        this.connectionManager = cm;
    }
    setAuthManager(am) {
        this.authManager = am;
    }
    getConnectionManager() {
        return this.connectionManager;
    }
    getAuthManager() {
        return this.authManager;
    }
    setCloudLargeArtifactOnly(enabled) {
        this.cloudLargeArtifactOnly = !!enabled;
    }
    agentSatisfiesRunnerInventory(agent, capability, policy) {
        const hasExplicitPolicy = !!policy && (policy.requiredTier !== undefined || policy.requireFullSecuritySandbox === true || policy.allowCompatibility !== undefined);
        const inv = agent?.runnerInventory;
        if (!inv) {
            return !hasExplicitPolicy;
        }
        if (typeof inv.policyRevision !== 'string' || inv.policyRevision !== agent.executionPolicyRevision || !Array.isArray(inv.runners)) {
            return false;
        }
        const effectiveTier = policy?.requiredTier ?? 'strict_appcontainer';
        if (policy?.requireFullSecuritySandbox === true && effectiveTier !== 'strict_appcontainer') {
            return false;
        }
        if (effectiveTier === 'compatibility_runner' && policy?.allowCompatibility !== true) {
            return false;
        }
        if (policy?.allowCompatibility === true && effectiveTier !== 'compatibility_runner') {
            return false;
        }
        return inv.runners.some((r) => {
            if (!r || !Array.isArray(r.capabilities) || !r.capabilities.includes(capability))
                return false;
            if (r.tier !== effectiveTier)
                return false;
            if (effectiveTier === 'strict_appcontainer' && (r.isFullSecuritySandbox !== true || typeof r.appContainerSid !== 'string'))
                return false;
            if (effectiveTier === 'compatibility_runner' && r.compatibilityAuthorized !== true)
                return false;
            return r.securityStatus === 'ADMITTED' && r.negativeSecurityAccepted === true && !!r.securityEvidence && r.jobObjectEnforced === true;
        });
    }
    stagedPolicyAllows(task) {
        if (task.metadata?.stagedAdmission?.kind === 'git_write')
            return this.stagedGitPolicyAllows(task);
        if (task.metadata?.stagedAdmission?.kind === 'git_network')
            return this.stagedGitNetworkPolicyAllows(task);
        const actorId = task.metadata?.stagedAdmission?.actorId;
        const deviceId = task.targetDeviceId;
        const rule = this.stagedRules.find(rule => rule.actorId === actorId && rule.targetDeviceId === deviceId &&
            rule.projectId === task.payload?.projectId && rule.profileId === task.payload?.profileId);
        const device = this.authManager?.getDevice?.(deviceId);
        if (!rule || !device || device.status === 'revoked')
            return false;
        const admission = task.metadata?.executionAdmission;
        if (!admission || typeof admission.sessionId !== 'string' || !admission.sessionId ||
            !/^[a-f0-9]{32}$/.test(admission.policyRevision || '')) {
            return false;
        }
        const transfer = task.metadata?.artifactTransfer;
        const isLarge = rule.artifactMode === 'large-v1';
        if (isLarge) {
            const ruleMaxBytes = rule.maxArtifactBytes ?? large_artifact_manifest_1.LARGE_ARTIFACT_CLOUD_MAX_BYTES;
            if (transfer?.mode !== 'large-v1' ||
                !(0, large_artifact_manifest_1.validLargeArtifactLimit)(transfer?.maxSizeBytes) ||
                transfer.maxSizeBytes > ruleMaxBytes) {
                return false;
            }
            if (this.cloudLargeArtifactOnly &&
                (transfer.cloud !== true || !(0, large_artifact_manifest_1.validLargeArtifactCloudLimit)(transfer.maxSizeBytes) || !(0, large_artifact_manifest_1.validLargeArtifactCloudLimit)(ruleMaxBytes))) {
                return false;
            }
            if (transfer.manifest &&
                (transfer.manifest.sizeBytes > transfer.maxSizeBytes || transfer.manifest.sizeBytes > ruleMaxBytes)) {
                return false;
            }
        }
        else if (transfer?.mode !== undefined) {
            return false;
        }
        const expectedRunnerPolicy = (rule.requiredTier !== undefined || rule.requireFullSecuritySandbox !== undefined || rule.allowCompatibility !== undefined)
            ? {
                ...((rule.requiredTier ?? (rule.requireFullSecuritySandbox ? 'strict_appcontainer' : undefined)) !== undefined
                    ? { requiredTier: rule.requiredTier ?? 'strict_appcontainer' }
                    : {}),
                ...(rule.requireFullSecuritySandbox !== undefined ? { requireFullSecuritySandbox: rule.requireFullSecuritySandbox } : {}),
                ...(rule.allowCompatibility !== undefined ? { allowCompatibility: rule.allowCompatibility } : {})
            }
            : undefined;
        if (expectedRunnerPolicy) {
            if (JSON.stringify(admission.runnerPolicy ?? null) !== JSON.stringify(expectedRunnerPolicy)) {
                return false;
            }
        }
        else if (admission.runnerPolicy !== undefined &&
            JSON.stringify(admission.runnerPolicy) !== JSON.stringify({ requiredTier: 'strict_appcontainer', requireFullSecuritySandbox: true })) {
            return false;
        }
        return task.backend === 'local' && task.capability === (0, staged_toolchain_admission_1.stagedToolchainCapability)(rule.profileId) &&
            task.requiredScope === scope_checker_1.ScopeChecker.getRequiredScopeForCapability(task.capability) &&
            JSON.stringify(transfer?.approved) === JSON.stringify(rule.approvedArtifacts) &&
            !this.killSwitch.isClientRevoked(actorId) && this.killSwitch.isExecutionAllowed('local', deviceId).allowed &&
            !this.authManager?.listClients?.()?.some(client => client.clientId === actorId && client.status === 'revoked');
    }
    hasStagedGitWriteRules() {
        return this.stagedGitRules.length > 0;
    }
    allowsStagedGitWriteDevice(deviceId) {
        return this.stagedGitRules.some(rule => rule.targetDeviceId === deviceId);
    }
    stagedGitPolicyAllows(task) {
        const actorId = task.metadata?.stagedAdmission?.actorId;
        const device = this.authManager?.getDevice?.(task.targetDeviceId);
        const intent = (0, git_write_intent_1.parseGitWriteIntent)(task.payload);
        const rule = this.stagedGitRules.find(rule => rule.actorId === actorId && rule.targetDeviceId === task.targetDeviceId &&
            rule.projectId === intent.projectId);
        return task.backend === 'local' && task.capability === 'local:git_write' && task.requiredScope === 'local:git:write' &&
            !!device && device.status !== 'revoked' && device.capabilities?.includes('local:git_write') &&
            !this.killSwitch.isClientRevoked(actorId) && this.killSwitch.isExecutionAllowed('local', task.targetDeviceId).allowed &&
            !this.authManager?.listClients?.()?.some(client => client.clientId === actorId && client.status === 'revoked') &&
            (0, staged_git_write_admission_1.permitsGitWrite)(rule, intent);
    }
    submitStagedGitWrite(input, callerScopes, actorId) {
        if (!this.hasStagedGitWriteRules())
            throw new Error('LOCAL_GIT_ACTIVATION_HELD');
        if (!callerScopes.includes('tasks:submit') || !callerScopes.includes('local:git:write'))
            throw new Error('AUTH_FORBIDDEN: Explicit Git write scopes required.');
        const request = (0, staged_git_write_admission_1.parseStagedGitWriteRequest)(input);
        const rule = this.stagedGitRules.find(rule => rule.actorId === actorId && rule.targetDeviceId === request.targetDeviceId &&
            rule.projectId === request.intent.projectId);
        if (!(0, staged_git_write_admission_1.permitsGitWrite)(rule, request.intent) || this.killSwitch.isClientRevoked(actorId) ||
            !this.killSwitch.isExecutionAllowed('local', request.targetDeviceId).allowed)
            throw new Error('STAGED_GIT_WRITE_POLICY_DENIED');
        const taskId = (0, staged_toolchain_admission_1.stagedTaskId)(actorId, request.clientRequestId);
        const prior = this.taskStore.getTask(taskId);
        if (prior) {
            if (prior.metadata?.stagedAdmission?.actorId !== actorId || prior.metadata?.stagedAdmission?.kind !== 'git_write' ||
                prior.capability !== 'local:git_write' || prior.targetDeviceId !== request.targetDeviceId ||
                prior.clientRequestId !== request.clientRequestId || JSON.stringify(prior.payload) !== JSON.stringify(request.intent))
                throw new Error('IDEMPOTENCY_CONFLICT: Git write request differs from durable admission.');
            return { taskId, status: prior.status, task: prior, isReplay: true };
        }
        const inventory = this.taskStore.taskInventory({ backend: 'local', targetDeviceId: request.targetDeviceId, limit: 1 });
        if (inventory.total || inventory.summary.quarantinedLocalCount)
            throw new Error('STAGED_GIT_WRITE_RECONCILIATION_REQUIRED');
        const device = this.authManager?.getDevice?.(request.targetDeviceId);
        const eligible = (this.connectionManager?.getConnectedAgents?.({ healthyOnly: true }) || []).filter(agent => agent.deviceId === request.targetDeviceId && agent.supportsAttemptFencing === true &&
            agent.capabilities?.length === 1 && agent.capabilities[0] === 'local:git_write' &&
            typeof agent.sessionId === 'string' && /^[a-f0-9]{32}$/.test(agent.executionPolicyRevision || '') &&
            this.agentSatisfiesRunnerInventory(agent, 'local:git_write', agent.runnerInventory ? { requiredTier: 'strict_appcontainer', requireFullSecuritySandbox: true } : undefined));
        if (!device || device.status === 'revoked' || !device.capabilities?.includes('local:git_write') || eligible.length !== 1)
            throw new Error('EXECUTION_TARGET_NOT_ELIGIBLE');
        const agent = eligible[0];
        const gitWriteRunnerPolicy = agent.runnerInventory ? { requiredTier: 'strict_appcontainer', requireFullSecuritySandbox: true } : undefined;
        const task = this.taskStore.createTask({ taskId, backend: 'local', capability: 'local:git_write', requiredScope: 'local:git:write',
            payload: request.intent, targetDeviceId: request.targetDeviceId, clientRequestId: request.clientRequestId,
            maxRetries: 0, requeueOnStale: false, metadata: { executionAdmission: { sessionId: agent.sessionId, policyRevision: agent.executionPolicyRevision, ...(gitWriteRunnerPolicy ? { runnerPolicy: gitWriteRunnerPolicy } : {}) } } }, { kind: 'git_write', actorId });
        this.auditLogger.log({ actor: actorId, actorType: 'client', action: 'STAGED_GIT_WRITE_SUBMIT', taskId,
            resource: 'local:git_write', scopeUsed: 'local:git:write', result: 'SUCCESS' });
        return { taskId, status: task.status, task, isReplay: false };
    }
    hasStagedGitNetworkRules() {
        return this.stagedGitNetworkRules.length > 0;
    }
    allowsStagedGitNetworkDevice(deviceId) {
        return this.stagedGitNetworkRules.some(rule => rule.targetDeviceId === deviceId);
    }
    stagedGitNetworkPolicyAllows(task) {
        const actorId = task.metadata?.stagedAdmission?.actorId;
        const device = this.authManager?.getDevice?.(task.targetDeviceId);
        const intent = (0, git_network_intent_1.parseGitNetworkIntent)(task.payload);
        const rule = this.stagedGitNetworkRules.find(r => r.actorId === actorId && r.targetDeviceId === task.targetDeviceId &&
            r.projectId === intent.projectId);
        return task.backend === 'local' && task.capability === 'local:git_network' && task.requiredScope === 'local:git:network' &&
            !!device && device.status !== 'revoked' && device.capabilities?.includes('local:git_network') &&
            !this.killSwitch.isClientRevoked(actorId) && this.killSwitch.isExecutionAllowed('local', task.targetDeviceId).allowed &&
            !this.authManager?.listClients?.()?.some(client => client.clientId === actorId && client.status === 'revoked') &&
            (0, staged_git_network_admission_1.permitsGitNetwork)(rule, intent);
    }
    submitStagedGitNetwork(input, callerScopes, actorId) {
        if (!this.hasStagedGitNetworkRules())
            throw new Error('LOCAL_GIT_ACTIVATION_HELD');
        if (!callerScopes.includes('tasks:submit') || !callerScopes.includes('local:git:network'))
            throw new Error('AUTH_FORBIDDEN: Explicit Git network scopes required.');
        const request = (0, staged_git_network_admission_1.parseStagedGitNetworkRequest)(input);
        const rule = this.stagedGitNetworkRules.find(r => r.actorId === actorId && r.targetDeviceId === request.targetDeviceId &&
            r.projectId === request.intent.projectId);
        if (!(0, staged_git_network_admission_1.permitsGitNetwork)(rule, request.intent) || this.killSwitch.isClientRevoked(actorId) ||
            !this.killSwitch.isExecutionAllowed('local', request.targetDeviceId).allowed)
            throw new Error('STAGED_GIT_NETWORK_POLICY_DENIED');
        const taskId = (0, staged_toolchain_admission_1.stagedTaskId)(actorId, request.clientRequestId);
        const prior = this.taskStore.getTask(taskId);
        if (prior) {
            if (prior.metadata?.stagedAdmission?.actorId !== actorId || prior.metadata?.stagedAdmission?.kind !== 'git_network' ||
                prior.capability !== 'local:git_network' || prior.targetDeviceId !== request.targetDeviceId ||
                prior.clientRequestId !== request.clientRequestId || JSON.stringify(prior.payload) !== JSON.stringify(request.intent))
                throw new Error('IDEMPOTENCY_CONFLICT: Git network request differs from durable admission.');
            return { taskId, status: prior.status, task: prior, isReplay: true };
        }
        const inventory = this.taskStore.taskInventory({ backend: 'local', targetDeviceId: request.targetDeviceId, limit: 1 });
        if (inventory.total || inventory.summary.quarantinedLocalCount)
            throw new Error('STAGED_GIT_NETWORK_RECONCILIATION_REQUIRED');
        const device = this.authManager?.getDevice?.(request.targetDeviceId);
        const eligible = (this.connectionManager?.getConnectedAgents?.({ healthyOnly: true }) || []).filter((agent) => agent.deviceId === request.targetDeviceId && agent.supportsAttemptFencing === true &&
            agent.supportsGitNetwork === true &&
            agent.capabilities?.length === 1 && agent.capabilities[0] === 'local:git_network' &&
            typeof agent.sessionId === 'string' && /^[a-f0-9]{32}$/.test(agent.executionPolicyRevision || '') &&
            this.agentSatisfiesRunnerInventory(agent, 'local:git_network', agent.runnerInventory ? { requiredTier: 'strict_appcontainer', requireFullSecuritySandbox: true } : undefined));
        if (!device || device.status === 'revoked' || !device.capabilities?.includes('local:git_network') || eligible.length !== 1)
            throw new Error('EXECUTION_TARGET_NOT_ELIGIBLE');
        const agent = eligible[0];
        const gitNetRunnerPolicy = agent.runnerInventory ? { requiredTier: 'strict_appcontainer', requireFullSecuritySandbox: true } : undefined;
        const task = this.taskStore.createTask({ taskId, backend: 'local', capability: 'local:git_network', requiredScope: 'local:git:network',
            payload: request.intent, targetDeviceId: request.targetDeviceId, clientRequestId: request.clientRequestId,
            maxRetries: 0, requeueOnStale: false, metadata: { executionAdmission: { sessionId: agent.sessionId, policyRevision: agent.executionPolicyRevision, ...(gitNetRunnerPolicy ? { runnerPolicy: gitNetRunnerPolicy } : {}) } } }, { kind: 'git_network', actorId });
        this.auditLogger.log({ actor: actorId, actorType: 'client', action: 'STAGED_GIT_NETWORK_SUBMIT', taskId,
            resource: 'local:git_network', scopeUsed: 'local:git:network', result: 'SUCCESS' });
        return { taskId, status: task.status, task, isReplay: false };
    }
    hasStagedToolchainRules() {
        return this.stagedRules.length > 0;
    }
    // Synchronous admission + deterministic durable task ID: no await between
    // final session validation and persistence, no duplicate work after restart.
    submitStagedToolchain(input, callerScopes, actorId) {
        if (!this.hasStagedToolchainRules())
            throw new Error('STAGED_TOOLCHAIN_ACTIVATION_HELD');
        const request = (0, staged_toolchain_admission_1.parseStagedToolchainRequest)(input);
        const capability = (0, staged_toolchain_admission_1.stagedToolchainCapability)(request.profileId);
        const requiredScope = scope_checker_1.ScopeChecker.getRequiredScopeForCapability(capability);
        if (!callerScopes.includes('tasks:submit') || !callerScopes.includes(requiredScope))
            throw new Error('AUTH_FORBIDDEN: Explicit staged execution scopes required.');
        const rule = this.stagedRules.find(rule => rule.actorId === actorId && rule.targetDeviceId === request.targetDeviceId &&
            rule.projectId === request.projectId && rule.profileId === request.profileId);
        if (!rule)
            throw new Error('STAGED_TOOLCHAIN_POLICY_DENIED');
        const device = this.authManager?.getDevice?.(request.targetDeviceId);
        if (!device || device.status === 'revoked' || this.killSwitch.isClientRevoked(actorId) ||
            !this.killSwitch.isExecutionAllowed('local', request.targetDeviceId).allowed)
            throw new Error('STAGED_TOOLCHAIN_POLICY_DENIED');
        const taskId = (0, staged_toolchain_admission_1.stagedTaskId)(actorId, request.clientRequestId);
        const payload = { projectId: request.projectId, profileId: request.profileId };
        const isLarge = rule.artifactMode === 'large-v1';
        const maxLargeBytes = rule.maxArtifactBytes ?? large_artifact_manifest_1.LARGE_ARTIFACT_CLOUD_MAX_BYTES;
        const runnerPolicy = (rule.requiredTier !== undefined || rule.requireFullSecuritySandbox !== undefined || rule.allowCompatibility !== undefined)
            ? {
                ...((rule.requiredTier ?? (rule.requireFullSecuritySandbox ? 'strict_appcontainer' : undefined)) !== undefined
                    ? { requiredTier: rule.requiredTier ?? 'strict_appcontainer' }
                    : {}),
                ...(rule.requireFullSecuritySandbox !== undefined ? { requireFullSecuritySandbox: rule.requireFullSecuritySandbox } : {}),
                ...(rule.allowCompatibility !== undefined ? { allowCompatibility: rule.allowCompatibility } : {})
            }
            : undefined;
        if (isLarge && this.cloudLargeArtifactOnly && !(0, large_artifact_manifest_1.validLargeArtifactCloudLimit)(maxLargeBytes)) {
            throw new Error('LARGE_R2_LOGICAL_LIMIT');
        }
        const prior = this.taskStore.getTask(taskId);
        if (prior) {
            const priorTransfer = prior.metadata?.artifactTransfer;
            const priorIsLarge = priorTransfer?.mode === 'large-v1';
            const priorPolicy = prior.metadata?.executionAdmission?.runnerPolicy;
            const policyMatches = runnerPolicy
                ? JSON.stringify(priorPolicy ?? null) === JSON.stringify(runnerPolicy)
                : (priorPolicy === undefined || JSON.stringify(priorPolicy) === JSON.stringify({ requiredTier: 'strict_appcontainer', requireFullSecuritySandbox: true }));
            if (prior.metadata?.stagedAdmission?.actorId !== actorId || prior.targetDeviceId !== request.targetDeviceId ||
                prior.clientRequestId !== request.clientRequestId || prior.capability !== capability ||
                JSON.stringify(prior.payload) !== JSON.stringify(payload) ||
                JSON.stringify(priorTransfer?.approved) !== JSON.stringify(rule.approvedArtifacts) ||
                priorIsLarge !== isLarge ||
                (isLarge && (priorTransfer?.maxSizeBytes !== maxLargeBytes || Boolean(priorTransfer?.cloud) !== Boolean(this.cloudLargeArtifactOnly))) ||
                !policyMatches)
                throw new Error('IDEMPOTENCY_CONFLICT: Staged request differs from durable admission.');
            return { taskId, status: prior.status, task: prior, isReplay: true };
        }
        const agents = this.connectionManager?.getConnectedAgents?.({ healthyOnly: true }) || [];
        const eligible = agents.filter((agent) => agent.deviceId === request.targetDeviceId &&
            (isLarge
                ? (agent.supportsLargeArtifactTransfer === true && agent.largeArtifactProtocolVersion === large_artifact_manifest_1.LARGE_ARTIFACT_PROTOCOL_VERSION)
                : agent.supportsArtifactTransfer === true) &&
            agent.supportsAttemptFencing === true && agent.capabilities?.includes(capability) &&
            typeof agent.sessionId === 'string' && !!agent.sessionId && /^[a-f0-9]{32}$/.test(agent.executionPolicyRevision || '') &&
            this.agentSatisfiesRunnerInventory(agent, capability, runnerPolicy));
        if (eligible.length !== 1)
            throw new Error('EXECUTION_TARGET_NOT_ELIGIBLE');
        const agent = eligible[0];
        const effectiveRunnerPolicy = runnerPolicy ?? (agent.runnerInventory ? { requiredTier: 'strict_appcontainer', requireFullSecuritySandbox: true } : undefined);
        const task = this.taskStore.createTask({ taskId, backend: 'local', capability, requiredScope, payload,
            targetDeviceId: request.targetDeviceId, clientRequestId: request.clientRequestId, maxRetries: 0, requeueOnStale: false,
            metadata: { executionAdmission: { sessionId: agent.sessionId, policyRevision: agent.executionPolicyRevision, ...(effectiveRunnerPolicy ? { runnerPolicy: effectiveRunnerPolicy } : {}) } } }, { approved: rule.approvedArtifacts, actorId, artifactMode: rule.artifactMode, maxArtifactBytes: isLarge ? maxLargeBytes : undefined, cloud: isLarge ? this.cloudLargeArtifactOnly : undefined });
        this.auditLogger.log({ actor: actorId, actorType: 'client', action: 'STAGED_TOOLCHAIN_SUBMIT', taskId,
            resource: capability, scopeUsed: requiredScope, result: 'SUCCESS' });
        return { taskId, status: task.status, task, isReplay: false };
    }
    async routeTaskSubmit(options, callerScopes, actorId) {
        const killCheck = this.killSwitch.isExecutionAllowed(options.backend);
        if (!killCheck.allowed) {
            this.auditLogger.log({ actor: actorId, actorType: 'client', action: 'TASK_SUBMIT_DENIED', result: 'DENY', details: { reason: killCheck.reason, capability: options.capability } });
            throw new Error(`KILL_SWITCH_ACTIVE: ${killCheck.reason}`);
        }
        // Generic submission cannot choose a staged execution profile or namespace.
        if (options.taskId?.startsWith('task-staged-') ||
            (options.backend === 'local' && ['local:run_tests', 'local:build_project'].includes(options.capability) &&
                Object.prototype.hasOwnProperty.call(options.payload || {}, 'profileId')))
            throw new Error('STAGED_TOOLCHAIN_DEDICATED_ROUTE_REQUIRED');
        // Reserved mutation/network names remain closed on every backend until
        // the isolated runtime and credential broker have independent acceptance.
        if (options.capability === 'local:git_write' || options.capability === 'local:git_network') {
            throw new Error('LOCAL_GIT_ACTIVATION_HELD: Git mutation and network routing are not enabled.');
        }
        if (options.capability === 'local:git_read' && options.backend !== 'local') {
            throw new Error('INVALID_ARGUMENT: Git read requires local backend.');
        }
        const requiredScope = options.backend === 'local'
            ? scope_checker_1.ScopeChecker.getRequiredScopeForCapability(options.capability)
            : options.requiredScope || scope_checker_1.ScopeChecker.getRequiredScopeForCapability(options.capability);
        const hasCapabilityScope = scope_checker_1.ScopeChecker.hasScope(callerScopes, requiredScope);
        const hasGenericSubmitScope = scope_checker_1.ScopeChecker.hasScope(callerScopes, 'tasks:submit');
        if (options.backend === 'local') {
            const missingGenericSubmit = !hasGenericSubmitScope;
            const missingCapabilityScope = !hasCapabilityScope;
            if (missingGenericSubmit || missingCapabilityScope) {
                this.auditLogger.log({
                    actor: actorId,
                    actorType: 'client',
                    action: 'TASK_SUBMIT_DENIED',
                    result: 'DENY',
                    details: {
                        backend: 'local',
                        capability: options.capability,
                        requiredCapabilityScope: requiredScope,
                        missingGenericSubmit,
                        missingCapabilityScope
                    }
                });
                const missingList = [];
                if (missingGenericSubmit)
                    missingList.push("'tasks:submit'");
                if (missingCapabilityScope)
                    missingList.push(`'${requiredScope}'`);
                throw new Error(`AUTH_FORBIDDEN: Local task submission requires both 'tasks:submit' and '${requiredScope}'. Missing: ${missingList.join(', ')}`);
            }
            if (!(0, capabilities_1.isLocalExecutableCapability)(options.capability)) {
                this.auditLogger.log({
                    actor: actorId,
                    actorType: 'client',
                    action: 'TASK_SUBMIT_DENIED',
                    result: 'DENY',
                    details: { reason: 'UNSUPPORTED_LOCAL_CAPABILITY', capability: options.capability }
                });
                throw new Error(`UNSUPPORTED_LOCAL_CAPABILITY: '${options.capability}' is not a recognized local executable capability. Supported: ${capabilities_1.LOCAL_EXECUTABLE_CAPABILITIES.join(', ')}`);
            }
            if (options.capability === 'local:git_read') {
                if (typeof options.targetDeviceId !== 'string' || !/^[a-z0-9_.-]{3,64}$/.test(options.targetDeviceId) ||
                    typeof options.clientRequestId !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(options.clientRequestId) ||
                    (options.idempotencyKey !== undefined && options.idempotencyKey !== options.clientRequestId)) {
                    throw new Error('INVALID_ARGUMENT: Explicit Git targetDeviceId and clientRequestId required.');
                }
                (0, git_read_plan_1.parseGitReadTask)(options.payload);
            }
            // Multi-device targeted routing enforcement: only consider healthy, unrevoked connected sessions
            const connected = (this.connectionManager && typeof this.connectionManager.getConnectedAgents === 'function')
                ? (this.connectionManager.getConnectedAgents({ healthyOnly: true }) || [])
                : [];
            const distinctDevices = Array.from(new Set(connected.map((a) => String(a.deviceId)).filter(Boolean)));
            const registeredDevices = (this.authManager && typeof this.authManager.listDevices === 'function')
                ? this.authManager.listDevices().filter((d) => d.status !== 'revoked')
                : [];
            const allKnownDevices = Array.from(new Set([
                ...registeredDevices.map((d) => String(d.deviceId)),
                ...distinctDevices
            ]));
            if (!options.targetDeviceId) {
                if (allKnownDevices.length > 1) {
                    this.auditLogger.log({
                        actor: actorId,
                        actorType: 'client',
                        action: 'TASK_SUBMIT_DENIED',
                        result: 'DENY',
                        details: { reason: 'AMBIGUOUS_DEVICE_TARGET', registeredDevices: registeredDevices.map((d) => d.deviceId), connectedDevices: distinctDevices, capability: options.capability }
                    });
                    throw new Error(`AMBIGUOUS_DEVICE_TARGET: Multiple local devices exist (${allKnownDevices.join(', ')}). You must explicitly specify 'targetDeviceId' for local tasks to prevent misrouting.`);
                }
                else if (allKnownDevices.length === 1) {
                    // Exactly 1 registered or connected device: auto-bind safely for backwards compatibility
                    options.targetDeviceId = allKnownDevices[0];
                }
                else {
                    // 0 registered, 0 online, no targetDeviceId specified -> fail closed!
                    this.auditLogger.log({
                        actor: actorId,
                        actorType: 'client',
                        action: 'TASK_SUBMIT_DENIED',
                        result: 'DENY',
                        details: { reason: 'DEVICE_TARGET_REQUIRED', registeredDevices: [], connectedDevices: [], capability: options.capability }
                    });
                    throw new Error(`DEVICE_TARGET_REQUIRED: No local agents are registered or online. You must register a device or explicitly specify 'targetDeviceId' for local tasks.`);
                }
            }
            else {
                if (typeof options.targetDeviceId !== 'string' || options.targetDeviceId.trim().length === 0) {
                    throw new Error('INVALID_ARGUMENT: targetDeviceId must be a non-empty string');
                }
                options.targetDeviceId = options.targetDeviceId.trim();
            }
        }
        else {
            if (!hasCapabilityScope && !hasGenericSubmitScope) {
                this.auditLogger.log({
                    actor: actorId,
                    actorType: 'client',
                    action: 'TASK_SUBMIT_DENIED',
                    result: 'DENY',
                    details: {
                        backend: options.backend,
                        requiredScope,
                        callerScopes,
                        capability: options.capability
                    }
                });
                throw new Error(`AUTH_FORBIDDEN: Required scope '${requiredScope}' or 'tasks:submit' not granted`);
            }
        }
        // Idempotency resolution: checked after authorization and parameter normalization
        const idempKey = options.idempotencyKey || options.clientRequestId || options.taskKey;
        if (idempKey) {
            const cached = await this.idempotencyStore.getDurable(idempKey);
            if (cached) {
                const reqTarget = options.targetDeviceId?.trim() || undefined;
                const cachedTarget = cached.targetDeviceId?.trim() || undefined;
                if (reqTarget !== cachedTarget) {
                    this.auditLogger.log({
                        actor: actorId,
                        actorType: 'client',
                        action: 'TASK_SUBMIT_DENIED',
                        result: 'DENY',
                        details: {
                            reason: 'IDEMPOTENCY_CONFLICT',
                            idempotencyKey: idempKey,
                            cachedTargetDeviceId: cachedTarget,
                            requestedTargetDeviceId: reqTarget
                        }
                    });
                    throw new Error(`IDEMPOTENCY_CONFLICT: Idempotency key '${idempKey}' was previously bound to targetDeviceId '${cachedTarget}', but request specified '${reqTarget}'.`);
                }
                if (options.backend && cached.backend && options.backend !== cached.backend) {
                    throw new Error(`IDEMPOTENCY_CONFLICT: Idempotency key '${idempKey}' was previously bound to backend '${cached.backend}', but request specified '${options.backend}'.`);
                }
                if (options.capability && cached.capability && options.capability !== cached.capability) {
                    throw new Error(`IDEMPOTENCY_CONFLICT: Idempotency key '${idempKey}' was previously bound to capability '${cached.capability}', but request specified '${options.capability}'.`);
                }
                if (options.payload !== undefined && cached.payload !== undefined) {
                    if (JSON.stringify(options.payload) !== JSON.stringify(cached.payload)) {
                        throw new Error(`IDEMPOTENCY_CONFLICT: Idempotency key '${idempKey}' payload mismatch.`);
                    }
                }
                const latest = this.taskStore.getTask(cached.taskId) || cached;
                return { taskId: latest.taskId, status: latest.status, task: latest, isReplay: true };
            }
        }
        // Execution tasks must not become latent work on an ineligible or offline device.
        // Existing read-only bounded wait and legacy file-task routing remain unchanged.
        if (options.backend === 'local' && (options.capability === 'local:run_tests' || options.capability === 'local:build_project' || options.capability === 'local:git_read')) {
            const agents = this.connectionManager?.getConnectedAgents?.({ healthyOnly: true }) || [];
            const eligible = agents.find((agent) => agent.deviceId === options.targetDeviceId && agent.capabilities?.includes(options.capability) &&
                typeof agent.sessionId === 'string' && !!agent.sessionId && /^[a-f0-9]{32}$/.test(agent.executionPolicyRevision || '') &&
                this.agentSatisfiesRunnerInventory(agent, options.capability, agent.runnerInventory ? { requiredTier: 'strict_appcontainer', requireFullSecuritySandbox: true } : undefined));
            if (!eligible) {
                this.auditLogger.log({ actor: actorId, actorType: 'client', action: 'TASK_SUBMIT_DENIED', result: 'DENY', details: { reason: 'EXECUTION_TARGET_NOT_ELIGIBLE', capability: options.capability, targetDeviceId: options.targetDeviceId } });
                throw new Error('EXECUTION_TARGET_NOT_ELIGIBLE: Execution requires a healthy target advertising the requested capability.');
            }
            const routeRunnerPolicy = eligible.runnerInventory ? { requiredTier: 'strict_appcontainer', requireFullSecuritySandbox: true } : undefined;
            // Server-owned binding: caller metadata cannot select a session or generation.
            options.metadata = { ...options.metadata, executionAdmission: { sessionId: eligible.sessionId, policyRevision: eligible.executionPolicyRevision, ...(routeRunnerPolicy ? { runnerPolicy: routeRunnerPolicy } : {}) } };
        }
        const task = this.taskStore.createTask({ ...options, requiredScope });
        this.auditLogger.log({ actor: actorId, actorType: 'client', action: 'TASK_SUBMIT', taskId: task.taskId, resource: options.capability, scopeUsed: hasCapabilityScope ? requiredScope : 'tasks:submit', result: 'SUCCESS' });
        if (task.backend === 'kaggle') {
            await this.kaggleBackend.submitKaggleTask(task);
        }
        // A generic backend='swarm' task remains queued for a worker to claim. The
        // dedicated swarm_dispatch tool uses SwarmOrchestrator.dispatchTask and must
        // not create a second duplicate TaskStore record here.
        const currentTask = this.taskStore.getTask(task.taskId) || task;
        const response = { taskId: task.taskId, status: currentTask.status, task: currentTask, isReplay: false };
        if (idempKey)
            await this.idempotencyStore.setDurable(idempKey, currentTask);
        return response;
    }
    cancelTask(taskId, reason, callerScopes, actorId) {
        if (!scope_checker_1.ScopeChecker.hasScope(callerScopes, 'tasks:cancel')) {
            this.auditLogger.log({
                actor: actorId,
                actorType: 'client',
                action: 'TASK_CANCEL_DENIED',
                taskId,
                result: 'DENY',
                details: { callerScopes }
            });
            throw new Error("AUTH_FORBIDDEN: Required scope 'tasks:cancel' not granted");
        }
        const task = this.taskStore.getTask(taskId);
        if (!task)
            throw new Error(`TASK_NOT_FOUND: ${taskId}`);
        if (!scope_checker_1.ScopeChecker.canAccessTask(callerScopes, task)) {
            throw new Error('AUTH_FORBIDDEN: Explicit Git task scope required.');
        }
        const cancelled = this.taskStore.cancelTask(taskId, reason);
        const current = this.taskStore.getTask(taskId) || task;
        this.auditLogger.log({
            actor: actorId,
            actorType: 'client',
            action: 'TASK_CANCEL',
            taskId,
            result: cancelled ? 'SUCCESS' : 'DENY',
            details: { reason, status: current.status }
        });
        return { taskId, status: current.status, cancelled };
    }
}
exports.TaskRouter = TaskRouter;
