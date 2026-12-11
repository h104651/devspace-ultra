"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.parseStagedToolchainRequest = parseStagedToolchainRequest;
exports.stagedToolchainCapability = stagedToolchainCapability;
exports.normalizeStagedToolchainRules = normalizeStagedToolchainRules;
exports.stagedTaskId = stagedTaskId;
const task_store_1 = require("../storage/task-store");
const large_artifact_manifest_1 = require("../storage/large-artifact-manifest");
const crypto = require('crypto');
// Explicit trusted configuration only. Never accept paths, executables,
// arbitrary arguments, credentials or policy from the MCP caller.
const profiles = Object.freeze({
    flutter_analyze: 'local:run_tests', flutter_test: 'local:run_tests',
    flutter_build_apk_debug: 'local:build_project', flutter_pub_get_offline: 'local:build_project',
    dart_pub_get_offline: 'local:build_project', dart_analyze: 'local:run_tests', dart_test: 'local:run_tests', dart_format_check: 'local:run_tests',
    gradle_test: 'local:run_tests', gradle_assemble_debug: 'local:build_project',
    npm_test: 'local:run_tests', npm_build: 'local:build_project', npm_ci_offline: 'local:build_project',
    node_version: 'local:run_tests', python_pytest: 'local:run_tests', python_version: 'local:run_tests',
    java_version: 'local:run_tests', adb_version: 'local:run_tests'
});
function exact(value, keys) {
    return !!value && typeof value === 'object' && !Array.isArray(value) &&
        Object.keys(value).length === keys.length && keys.every(key => Object.prototype.hasOwnProperty.call(value, key));
}
function parseStagedToolchainRequest(value) {
    if (!exact(value, ['targetDeviceId', 'clientRequestId', 'projectId', 'profileId']) ||
        typeof value.targetDeviceId !== 'string' || !/^[a-z0-9_-]{3,64}$/.test(value.targetDeviceId) ||
        typeof value.clientRequestId !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(value.clientRequestId) ||
        typeof value.projectId !== 'string' || !/^[a-z0-9_.-]{1,128}$/.test(value.projectId) ||
        typeof value.profileId !== 'string' || !Object.prototype.hasOwnProperty.call(profiles, value.profileId))
        throw new Error('STAGED_TOOLCHAIN_REQUEST_DENIED');
    return { targetDeviceId: value.targetDeviceId, clientRequestId: value.clientRequestId,
        projectId: value.projectId, profileId: value.profileId };
}
function stagedToolchainCapability(profileId) {
    if (!Object.prototype.hasOwnProperty.call(profiles, profileId))
        throw new Error('STAGED_TOOLCHAIN_PROFILE_DENIED');
    return profiles[profileId];
}
function normalizeStagedToolchainRules(input) {
    if (input === undefined)
        return [];
    if (!Array.isArray(input) || input.length < 1 || input.length > 128)
        throw new Error('STAGED_TOOLCHAIN_CONFIGURATION_DENIED');
    const seen = new Set();
    return input.map(rule => {
        if (!rule || typeof rule !== 'object' || Array.isArray(rule)) {
            throw new Error('STAGED_TOOLCHAIN_CONFIGURATION_DENIED');
        }
        const allowedKeys = new Set([
            'actorId', 'targetDeviceId', 'projectId', 'profileId', 'approvedArtifacts',
            'artifactMode', 'maxArtifactBytes', 'requiredTier', 'requireFullSecuritySandbox', 'allowCompatibility'
        ]);
        const requiredKeys = ['actorId', 'targetDeviceId', 'projectId', 'profileId', 'approvedArtifacts'];
        const ruleKeys = Object.keys(rule);
        if (!requiredKeys.every(k => Object.prototype.hasOwnProperty.call(rule, k)) ||
            ruleKeys.some(k => !allowedKeys.has(k)) ||
            typeof rule.actorId !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(rule.actorId))
            throw new Error('STAGED_TOOLCHAIN_CONFIGURATION_DENIED');
        const raw = rule;
        if (raw.requiredTier !== undefined && !['strict_appcontainer', 'isolated_build', 'compatibility_runner'].includes(raw.requiredTier)) {
            throw new Error('STAGED_TOOLCHAIN_CONFIGURATION_DENIED');
        }
        if (raw.requireFullSecuritySandbox !== undefined && typeof raw.requireFullSecuritySandbox !== 'boolean') {
            throw new Error('STAGED_TOOLCHAIN_CONFIGURATION_DENIED');
        }
        if (raw.allowCompatibility !== undefined && typeof raw.allowCompatibility !== 'boolean') {
            throw new Error('STAGED_TOOLCHAIN_CONFIGURATION_DENIED');
        }
        if (raw.requireFullSecuritySandbox === true && raw.requiredTier && raw.requiredTier !== 'strict_appcontainer') {
            throw new Error('STAGED_TOOLCHAIN_CONFIGURATION_DENIED');
        }
        if (raw.allowCompatibility === true && raw.requiredTier !== 'compatibility_runner') {
            throw new Error('STAGED_TOOLCHAIN_CONFIGURATION_DENIED');
        }
        if (raw.requiredTier === 'compatibility_runner' && raw.allowCompatibility !== true) {
            throw new Error('STAGED_TOOLCHAIN_CONFIGURATION_DENIED');
        }
        const request = parseStagedToolchainRequest({ targetDeviceId: raw.targetDeviceId, clientRequestId: 'config',
            projectId: raw.projectId, profileId: raw.profileId });
        const key = JSON.stringify([raw.actorId, request.targetDeviceId, request.projectId, request.profileId]);
        if (seen.has(key))
            throw new Error('STAGED_TOOLCHAIN_CONFIGURATION_DENIED');
        seen.add(key);
        const approved = Object.freeze((0, task_store_1.approvedArtifactNames)(raw.approvedArtifacts));
        if (raw.artifactMode !== undefined && raw.artifactMode !== 'staged-v1' && raw.artifactMode !== 'large-v1') {
            throw new Error('STAGED_TOOLCHAIN_CONFIGURATION_DENIED');
        }
        if (raw.maxArtifactBytes !== undefined && raw.artifactMode !== 'large-v1') {
            throw new Error('STAGED_TOOLCHAIN_CONFIGURATION_DENIED');
        }
        const normalizedRequiredTier = raw.requiredTier !== undefined
            ? raw.requiredTier
            : (raw.requireFullSecuritySandbox === true ? 'strict_appcontainer' : undefined);
        const runnerPolicyFields = {
            ...(normalizedRequiredTier !== undefined ? { requiredTier: normalizedRequiredTier } : {}),
            ...(raw.requireFullSecuritySandbox !== undefined ? { requireFullSecuritySandbox: raw.requireFullSecuritySandbox } : {}),
            ...(raw.allowCompatibility !== undefined ? { allowCompatibility: raw.allowCompatibility } : {})
        };
        if (raw.artifactMode === 'large-v1') {
            const maxBytes = raw.maxArtifactBytes === undefined ? large_artifact_manifest_1.LARGE_ARTIFACT_CLOUD_MAX_BYTES : raw.maxArtifactBytes;
            if (approved.length !== 1 || !(0, large_artifact_manifest_1.validLargeArtifactName)(approved[0]) || !(0, large_artifact_manifest_1.validLargeArtifactLimit)(maxBytes)) {
                throw new Error('STAGED_TOOLCHAIN_CONFIGURATION_DENIED');
            }
            return Object.freeze({
                actorId: raw.actorId,
                targetDeviceId: request.targetDeviceId,
                projectId: request.projectId,
                profileId: request.profileId,
                approvedArtifacts: approved,
                artifactMode: 'large-v1',
                maxArtifactBytes: maxBytes,
                ...runnerPolicyFields
            });
        }
        return Object.freeze({
            actorId: raw.actorId,
            targetDeviceId: request.targetDeviceId,
            projectId: request.projectId,
            profileId: request.profileId,
            approvedArtifacts: approved,
            ...(raw.artifactMode ? { artifactMode: raw.artifactMode } : {}),
            ...runnerPolicyFields
        });
    });
}
function stagedTaskId(actorId, clientRequestId) {
    return 'task-staged-' + crypto.createHash('sha256').update(JSON.stringify([actorId, clientRequestId])).digest('hex');
}
