export type GitBranchIntent = {projectId:string; operation:'git_branch_create'|'git_switch'; expectedBranch:string; expectedHead:string; branch:string; expectedTargetHead?:string};
export type GitIndexIntent = {projectId:string; operation:'git_stage'|'git_commit'; branch:string; expectedHead:string; files?:{path:string;sha256:string}[]; paths?:string[]; expectedTree?:string; message?:string};
export type GitWriteIntent = GitBranchIntent | GitIndexIntent;

// Shared pure intent grammar: identical validation at gateway and native executor.
function record(value: unknown): value is Record<string, any> {
    return !!value && typeof value === 'object' && !Array.isArray(value) &&
        (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}
function exact(value: Record<string, any>, keys: string[], code: string): void {
    if (Object.keys(value).length !== keys.length || keys.some(k => !Object.prototype.hasOwnProperty.call(value, k)))
        throw new Error(code);
}
function branchName(value: unknown): string {
    if (typeof value !== 'string' || value.length > 128 ||
        !/^[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*$/.test(value) ||
        value.split('/').some(part => /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/.test(part)))
        throw new Error('INVALID_GIT_BRANCH');
    return value;
}
export function targetBranch(value: unknown): string {
    const branch = branchName(value);
    if (!/^(?:feat|feature|fix|chore|test)\//.test(branch))
        throw new Error('GIT_BRANCH_TARGET_DENIED');
    return branch;
}
function branchOid(value: unknown): string {
    if (typeof value !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value) || /^0+$/.test(value))
        throw new Error('INVALID_GIT_OBJECT_ID');
    return value;
}
export function indexOid(value: unknown): string {
    if (typeof value !== 'string' || !/^[a-f0-9]{40}$/.test(value) || /^0+$/.test(value))
        throw new Error('GIT_INDEX_OID_DENIED');
    return value;
}
export function safePath(value: unknown): string {
    if (typeof value !== 'string' || value.length > 240 ||
        !/^[A-Za-z0-9_-][A-Za-z0-9_. -]*(?:\/[A-Za-z0-9_-][A-Za-z0-9_. -]*)*$/.test(value) ||
        value.split('/').some(p => /[. ]$/.test(p) || /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(p)))
        throw new Error('GIT_INDEX_PATH_DENIED');
    return value;
}
function paths(value: unknown): string[] {
    if (!Array.isArray(value) || value.length < 1 || value.length > 32)
        throw new Error('GIT_INDEX_PATH_COUNT_DENIED');
    const result = value.map(safePath);
    if (new Set(result.map(p => p.toLowerCase())).size !== result.length)
        throw new Error('GIT_INDEX_DUPLICATE_PATH');
    return result;
}
export function parseGitBranchIntent(payload: unknown): GitBranchIntent {
    if (!record(payload) || typeof payload.projectId !== 'string' ||
        !/^[a-z0-9_.-]{1,128}$/.test(payload.projectId) ||
        (payload.operation !== 'git_branch_create' && payload.operation !== 'git_switch'))
        throw new Error('INVALID_GIT_BRANCH_INTENT');
    const keys = ['projectId', 'operation', 'expectedBranch', 'expectedHead', 'branch'];
    if (payload.operation === 'git_switch')
        keys.push('expectedTargetHead');
    exact(payload, keys, 'INVALID_GIT_BRANCH_INTENT_FIELDS');
    const expectedBranch = branchName(payload.expectedBranch);
    const branch = targetBranch(payload.branch);
    const expectedHead = branchOid(payload.expectedHead);
    if (branch === expectedBranch)
        throw new Error('GIT_BRANCH_TARGET_DENIED');
    const intent: GitBranchIntent = { projectId: payload.projectId, operation: payload.operation, expectedBranch, expectedHead, branch };
    if (payload.operation === 'git_switch') {
        const expectedTargetHead = branchOid(payload.expectedTargetHead);
        if (expectedTargetHead.length !== expectedHead.length)
            throw new Error('GIT_OBJECT_FORMAT_MISMATCH');
        intent.expectedTargetHead = expectedTargetHead;
    }
    return intent;
}
export function parseGitIndexIntent(payload: unknown): GitIndexIntent {
    if (!record(payload) || typeof payload.projectId !== 'string' || !/^[a-z0-9_.-]{1,128}$/.test(payload.projectId) ||
        typeof payload.branch !== 'string' || payload.branch.length > 128 ||
        !/^(?:feat|feature|fix|chore|test)\/[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*$/.test(payload.branch) ||
        payload.branch.split('/').some(p => /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/.test(p)))
        throw new Error('GIT_INDEX_INTENT_DENIED');
    const base = { projectId: payload.projectId, branch: payload.branch, expectedHead: indexOid(payload.expectedHead) };
    if (payload.operation === 'git_stage') {
        exact(payload, ['projectId', 'branch', 'expectedHead', 'operation', 'files'], 'GIT_INDEX_FIELDS_DENIED');
        if (!Array.isArray(payload.files) || payload.files.length < 1 || payload.files.length > 32)
            throw new Error('GIT_INDEX_FIELDS_DENIED');
        const files = payload.files.map(f => {
            if (!record(f))
                throw new Error('GIT_INDEX_FIELDS_DENIED');
            exact(f, ['path', 'sha256'], 'GIT_INDEX_FIELDS_DENIED');
            if (typeof f.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(f.sha256))
                throw new Error('GIT_INDEX_HASH_DENIED');
            return { path: safePath(f.path), sha256: f.sha256 };
        });
        paths(files.map(f => f.path));
        return { ...base, operation: 'git_stage', files };
    }
    if (payload.operation === 'git_commit') {
        exact(payload, ['projectId', 'branch', 'expectedHead', 'operation', 'paths', 'expectedTree', 'message'], 'GIT_INDEX_FIELDS_DENIED');
        if (typeof payload.message !== 'string' || !payload.message.trim() || payload.message.length > 200 ||
            /[\u0000-\u001f\u007f]/.test(payload.message))
            throw new Error('GIT_COMMIT_MESSAGE_DENIED');
        return { ...base, operation: 'git_commit', paths: paths(payload.paths), expectedTree: indexOid(payload.expectedTree), message: payload.message };
    }
    throw new Error('GIT_INDEX_INTENT_DENIED');
}
export function parseGitWriteIntent(payload: unknown): GitWriteIntent {
    if (record(payload) && (payload.operation === 'git_branch_create' || payload.operation === 'git_switch'))
        return parseGitBranchIntent(payload);
    return parseGitIndexIntent(payload);
}
