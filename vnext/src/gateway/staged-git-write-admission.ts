import { GitWriteIntent, parseGitWriteIntent, targetBranch, safePath } from '../local-agent/git-write-intent';

export interface StagedGitWriteRule {
    actorId: string;
    targetDeviceId: string;
    projectId: string;
    branches: readonly string[];
    paths: readonly string[];
    operations: readonly string[];
}
const operations = ['git_branch_create', 'git_switch', 'git_stage', 'git_commit'];
function exact(value: any, keys: string[]): boolean {
    return !!value && typeof value === 'object' && !Array.isArray(value) &&
        Object.keys(value).length === keys.length && keys.every(key => Object.prototype.hasOwnProperty.call(value, key));
}
export function parseStagedGitWriteRequest(value: any) {
    if (!exact(value, ['targetDeviceId', 'clientRequestId', 'intent']) ||
        typeof value.targetDeviceId !== 'string' || !/^[a-z0-9_-]{3,64}$/.test(value.targetDeviceId) ||
        typeof value.clientRequestId !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(value.clientRequestId))
        throw new Error('STAGED_GIT_WRITE_REQUEST_DENIED');
    return { targetDeviceId: value.targetDeviceId, clientRequestId: value.clientRequestId,
        intent: parseGitWriteIntent(value.intent) };
}
export function normalizeStagedGitWriteRules(input: unknown): StagedGitWriteRule[] {
    if (input === undefined)
        return [];
    if (!Array.isArray(input) || input.length < 1 || input.length > 128)
        throw new Error('STAGED_GIT_WRITE_CONFIGURATION_DENIED');
    const seen = new Set();
    return input.map(rule => {
        if (!exact(rule, ['actorId', 'targetDeviceId', 'projectId', 'branches', 'paths', 'operations']) ||
            typeof rule.actorId !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(rule.actorId) ||
            typeof rule.targetDeviceId !== 'string' || !/^[a-z0-9_-]{3,64}$/.test(rule.targetDeviceId) ||
            typeof rule.projectId !== 'string' || !/^[a-z0-9_.-]{1,128}$/.test(rule.projectId) ||
            !Array.isArray(rule.branches) || rule.branches.length < 1 || rule.branches.length > 32 ||
            !Array.isArray(rule.paths) || rule.paths.length > 32 ||
            !Array.isArray(rule.operations) || rule.operations.length < 1 ||
            rule.operations.some(op => !operations.includes(op)))
            throw new Error('STAGED_GIT_WRITE_CONFIGURATION_DENIED');
        const branches = rule.branches.map(targetBranch);
        const paths = rule.paths.map(safePath);
        const key = JSON.stringify([rule.actorId, rule.targetDeviceId, rule.projectId]);
        if (seen.has(key) || new Set(branches).size !== branches.length ||
            new Set(paths.map(p => p.toLowerCase())).size !== paths.length ||
            new Set(rule.operations).size !== rule.operations.length)
            throw new Error('STAGED_GIT_WRITE_CONFIGURATION_DENIED');
        seen.add(key);
        return Object.freeze({ actorId: rule.actorId, targetDeviceId: rule.targetDeviceId, projectId: rule.projectId,
            branches: Object.freeze(branches), paths: Object.freeze(paths), operations: Object.freeze([...rule.operations]) });
    });
}
export function permitsGitWrite(rule: StagedGitWriteRule | undefined, intent: GitWriteIntent): boolean {
    if (!rule || rule.projectId !== intent.projectId || !rule.branches.includes(intent.branch) || !rule.operations.includes(intent.operation))
        return false;
    if (intent.operation === 'git_stage')
        return ('files' in intent) && intent.files.every(file => rule.paths.includes(file.path));
    if (intent.operation === 'git_commit')
        return ('paths' in intent) && intent.paths.every(file => rule.paths.includes(file));
    return true;
}
