"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.parseGitNetworkIntent = parseGitNetworkIntent;
exports.validateGitNetworkEndpoint = validateGitNetworkEndpoint;
exports.authorizeGitNetworkIntent = authorizeGitNetworkIntent;
function oid(v) {
    return typeof v === 'string' && /^[a-f0-9]{40}$/.test(v) && !/^0+$/.test(v);
}
function id(v) {
    return typeof v === 'string' && /^[a-z0-9_.-]{1,128}$/.test(v);
}
function parseGitNetworkIntent(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) {
        throw new Error('GIT_NETWORK_INTENT_DENIED');
    }
    const v = value;
    const keys = ['projectId', 'operation', 'remoteId', 'branch', 'expectedLocalHead', 'expectedRemoteHead'];
    if (Object.keys(v).length !== keys.length || keys.some(k => !Object.prototype.hasOwnProperty.call(v, k)) ||
        !id(v.projectId) || !id(v.remoteId) || !['git_fetch', 'git_pull_ff', 'git_push'].includes(v.operation) ||
        typeof v.branch !== 'string' || v.branch.length > 128 ||
        !/^(?:feat|feature|fix|chore|test)\/[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*$/.test(v.branch) ||
        v.branch.split('/').some((p) => /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/.test(p)) ||
        !oid(v.expectedLocalHead) || !oid(v.expectedRemoteHead)) {
        throw new Error('GIT_NETWORK_INTENT_DENIED');
    }
    return {
        projectId: v.projectId,
        operation: v.operation,
        remoteId: v.remoteId,
        branch: v.branch,
        expectedLocalHead: v.expectedLocalHead,
        expectedRemoteHead: v.expectedRemoteHead
    };
}
function validateGitNetworkEndpoint(raw) {
    // Exact canonical HTTPS DNS endpoint, no userinfo, IP literals, custom port,
    // encoded path, query, fragment, dot segments, credential helper or SSH.
    if (typeof raw !== 'string' || raw.length > 512 ||
        !/^https:\/\/[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\/[A-Za-z0-9_-][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9_.-]*)+\.git$/.test(raw)) {
        throw new Error('GIT_NETWORK_ENDPOINT_DENIED');
    }
    const url = new URL(raw);
    if (url.href !== raw || !url.hostname.includes('.') || /^[0-9.]+$/.test(url.hostname) ||
        url.hostname.endsWith('.localhost') || url.hostname.endsWith('.local') ||
        url.hostname.split('.').some(p => !p || p.startsWith('-') || p.endsWith('-')) ||
        url.pathname.split('/').some(p => p === '.' || p === '..' || p.endsWith('.'))) {
        throw new Error('GIT_NETWORK_ENDPOINT_DENIED');
    }
    // DNS resolution, proxy isolation, TLS and actual destination validation
    // are broker responsibilities, not established by this syntax check.
    return raw;
}
function authorizeGitNetworkIntent(payload, policy, state) {
    const intent = parseGitNetworkIntent(payload);
    const matching = policy.remotes.filter(r => r.id === intent.remoteId);
    if (policy.projectId !== intent.projectId || matching.length !== 1 ||
        !matching[0].approvedBranches.includes(intent.branch) || !matching[0].operations.includes(intent.operation)) {
        throw new Error('GIT_NETWORK_POLICY_DENIED');
    }
    const endpoint = validateGitNetworkEndpoint(matching[0].url);
    if (state.currentBranch !== intent.branch || state.localHead !== intent.expectedLocalHead ||
        state.remoteHead !== intent.expectedRemoteHead || state.operationInProgress !== false) {
        throw new Error('GIT_NETWORK_STATE_CONFLICT');
    }
    if (intent.operation === 'git_pull_ff' && (state.clean !== true || state.localIsAncestorOfRemote !== true)) {
        throw new Error('GIT_NETWORK_NOT_FAST_FORWARD');
    }
    if (intent.operation === 'git_push' && (state.clean !== true || state.remoteIsAncestorOfLocal !== true)) {
        throw new Error('GIT_NETWORK_NOT_FAST_FORWARD');
    }
    return { intent, endpoint, ref: 'refs/heads/' + intent.branch };
}
