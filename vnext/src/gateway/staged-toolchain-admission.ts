import { approvedArtifactNames } from '../storage/task-store';

export interface StagedToolchainRule {
    actorId: string;
    targetDeviceId: string;
    projectId: string;
    profileId: string;
    approvedArtifacts: readonly string[];
}
const crypto: typeof import('crypto') = require('crypto');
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
function exact(value: any, keys: string[]): boolean {
    return !!value && typeof value === 'object' && !Array.isArray(value) &&
        Object.keys(value).length === keys.length && keys.every(key => Object.prototype.hasOwnProperty.call(value, key));
}
export function parseStagedToolchainRequest(value: any) {
    if (!exact(value, ['targetDeviceId', 'clientRequestId', 'projectId', 'profileId']) ||
        typeof value.targetDeviceId !== 'string' || !/^[a-z0-9_-]{3,64}$/.test(value.targetDeviceId) ||
        typeof value.clientRequestId !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(value.clientRequestId) ||
        typeof value.projectId !== 'string' || !/^[a-z0-9_.-]{1,128}$/.test(value.projectId) ||
        typeof value.profileId !== 'string' || !Object.prototype.hasOwnProperty.call(profiles, value.profileId))
        throw new Error('STAGED_TOOLCHAIN_REQUEST_DENIED');
    return { targetDeviceId: value.targetDeviceId, clientRequestId: value.clientRequestId,
        projectId: value.projectId, profileId: value.profileId };
}
export function stagedToolchainCapability(profileId: string): string {
    if (!Object.prototype.hasOwnProperty.call(profiles, profileId))
        throw new Error('STAGED_TOOLCHAIN_PROFILE_DENIED');
    return profiles[profileId];
}
export function normalizeStagedToolchainRules(input: unknown): StagedToolchainRule[] {
    if (input === undefined)
        return [];
    if (!Array.isArray(input) || input.length < 1 || input.length > 128)
        throw new Error('STAGED_TOOLCHAIN_CONFIGURATION_DENIED');
    const seen = new Set();
    return input.map(rule => {
        if (!exact(rule, ['actorId', 'targetDeviceId', 'projectId', 'profileId', 'approvedArtifacts']) ||
            typeof rule.actorId !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(rule.actorId))
            throw new Error('STAGED_TOOLCHAIN_CONFIGURATION_DENIED');
        const request = parseStagedToolchainRequest({ targetDeviceId: rule.targetDeviceId, clientRequestId: 'config',
            projectId: rule.projectId, profileId: rule.profileId });
        const key = JSON.stringify([rule.actorId, request.targetDeviceId, request.projectId, request.profileId]);
        if (seen.has(key))
            throw new Error('STAGED_TOOLCHAIN_CONFIGURATION_DENIED');
        seen.add(key);
        return Object.freeze({ actorId: rule.actorId, targetDeviceId: request.targetDeviceId,
            projectId: request.projectId, profileId: request.profileId,
            approvedArtifacts: Object.freeze(approvedArtifactNames(rule.approvedArtifacts)) });
    });
}
export function stagedTaskId(actorId: string, clientRequestId: string): string {
    return 'task-staged-' + crypto.createHash('sha256').update(JSON.stringify([actorId, clientRequestId])).digest('hex');
}
