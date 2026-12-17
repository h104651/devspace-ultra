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
exports.REQUIRED_NEGATIVE_SECURITY_IDS_BY_TIER = exports.DEFAULT_MAX_EVIDENCE_AGE_MS = void 0;
exports.expectedIsolationForTier = expectedIsolationForTier;
exports.normalizeCpuArchitecture = normalizeCpuArchitecture;
exports.inspectPeMachineArchitecture = inspectPeMachineArchitecture;
exports.inspectRunnerExecutable = inspectRunnerExecutable;
exports.isRunnerSecurityEvidenceFresh = isRunnerSecurityEvidenceFresh;
exports.classifyRunnerDescriptor = classifyRunnerDescriptor;
exports.computeRunnerInventoryRevision = computeRunnerInventoryRevision;
exports.buildRunnerInventory = buildRunnerInventory;
exports.sanitizeRunnerInventory = sanitizeRunnerInventory;
const crypto = __importStar(require("crypto"));
const fs = __importStar(require("fs"));
const os = __importStar(require("os"));
const path = __importStar(require("path"));
const APP_CONTAINER_SID_RE = /^S-1-15-2-(?:[0-9]+-){6,14}[0-9]+$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
exports.DEFAULT_MAX_EVIDENCE_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_EVIDENCE_CLOCK_SKEW_MS = 60_000;
const MAX_REPORT_FILE_BYTES = 512 * 1024;
exports.REQUIRED_NEGATIVE_SECURITY_IDS_BY_TIER = Object.freeze({
    strict_appcontainer: Object.freeze([
        'ac_dotnet_root_non_leakage',
        'ac_core_boundary',
        'ac_ipc_boundary'
    ]),
    isolated_build: Object.freeze([
        'job_dotnet_root_non_leakage',
        'job_process_tree_drain',
        'job_host_fallback_denied'
    ]),
    compatibility_runner: Object.freeze([
        'compat_job_object_boundary',
        'compat_dotnet_root_non_leakage',
        'compat_host_fallback_denied'
    ])
});
function expectedIsolationForTier(tier) {
    if (tier === 'strict_appcontainer')
        return 'appcontainer_job';
    if (tier === 'isolated_build')
        return 'job_object';
    return 'compat_job_object';
}
function normalizeCpuArchitecture(arch) {
    if (!arch)
        return 'unknown';
    const low = arch.toLowerCase();
    if (low === 'arm64' || low === 'aarch64')
        return 'arm64';
    if (low === 'x64' || low === 'x86_64' || low === 'amd64')
        return 'x64';
    if (low === 'x86' || low === 'ia32' || low === 'i386')
        return 'x86';
    return 'unknown';
}
function inspectPeMachineArchitecture(filePath) {
    if (!filePath || typeof filePath !== 'string' || !path.isAbsolute(filePath))
        return 'unknown';
    let fd;
    try {
        const stat = fs.lstatSync(filePath);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 64)
            return 'unknown';
        fd = fs.openSync(filePath, 'r');
        const dos = Buffer.alloc(64);
        if (fs.readSync(fd, dos, 0, 64, 0) !== 64 || dos[0] !== 0x4d || dos[1] !== 0x5a) {
            return 'unknown';
        }
        const peOffset = dos.readUInt32LE(60);
        if (peOffset < 64 || peOffset + 6 > stat.size)
            return 'unknown';
        const pe = Buffer.alloc(6);
        if (fs.readSync(fd, pe, 0, 6, peOffset) !== 6 || pe.toString('ascii', 0, 4) !== 'PE\0\0') {
            return 'unknown';
        }
        const machine = pe.readUInt16LE(4);
        if (machine === 0xaa64)
            return 'arm64';
        if (machine === 0x8664)
            return 'x64';
        if (machine === 0x014c)
            return 'x86';
        return 'unknown';
    }
    catch {
        return 'unknown';
    }
    finally {
        if (fd !== undefined) {
            try {
                fs.closeSync(fd);
            }
            catch { }
        }
    }
}
function inspectRunnerExecutable(filePath) {
    if (!filePath || typeof filePath !== 'string' || !path.isAbsolute(filePath)) {
        return { valid: false, peArch: 'unknown' };
    }
    try {
        const stat = fs.lstatSync(filePath);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 ||
            path.relative(path.resolve(filePath), fs.realpathSync(filePath)) !== '') {
            return { valid: false, peArch: 'unknown' };
        }
        const peArch = inspectPeMachineArchitecture(filePath);
        const bytes = fs.readFileSync(filePath);
        if (bytes.byteLength !== stat.size) {
            return { valid: false, peArch: 'unknown' };
        }
        const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
        return { valid: true, sha256, peArch };
    }
    catch {
        return { valid: false, peArch: 'unknown' };
    }
}
function isRunnerSecurityEvidenceFresh(evidence, now = Date.now(), maxEvidenceAgeMs = exports.DEFAULT_MAX_EVIDENCE_AGE_MS) {
    if (!evidence)
        return false;
    if (typeof evidence.acceptedAt !== 'number' || !Number.isSafeInteger(evidence.acceptedAt) || evidence.acceptedAt <= 0) {
        return false;
    }
    if (evidence.acceptedAt > now + MAX_EVIDENCE_CLOCK_SKEW_MS)
        return false;
    if (!Number.isFinite(maxEvidenceAgeMs) || maxEvidenceAgeMs <= 0 || now - evidence.acceptedAt > maxEvidenceAgeMs) {
        return false;
    }
    if (evidence.expiresAt !== undefined) {
        if (typeof evidence.expiresAt !== 'number' || !Number.isSafeInteger(evidence.expiresAt) ||
            evidence.expiresAt <= evidence.acceptedAt || evidence.expiresAt <= now) {
            return false;
        }
    }
    return true;
}
function isTrustedProtectedDir(dir) {
    if (typeof dir !== 'string' || !path.isAbsolute(dir))
        return undefined;
    try {
        const stat = fs.lstatSync(dir);
        if (!stat.isDirectory() || stat.isSymbolicLink())
            return undefined;
        const realDir = fs.realpathSync(dir);
        if (path.relative(path.resolve(dir), realDir) !== '')
            return undefined;
        const realTmp = fs.realpathSync(os.tmpdir());
        if (path.relative(realTmp, realDir) === '')
            return undefined;
        if (process.platform !== 'win32' && (stat.mode & 0o022) !== 0)
            return undefined;
        return realDir;
    }
    catch {
        return undefined;
    }
}
function isWithinTrustedDirs(realFilePath, trustedReportDirs) {
    return trustedReportDirs.some(dir => {
        const realDir = isTrustedProtectedDir(dir);
        if (!realDir)
            return false;
        try {
            const rel = path.relative(realDir, realFilePath);
            return rel !== '' && !rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel);
        }
        catch {
            return false;
        }
    });
}
function isValidSecurityEvidence(evidence, tier, executableSha256, expectedPolicyFingerprint, options) {
    if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) {
        return { valid: false, reason: 'RUNNER_SECURITY_EVIDENCE_REQUIRED' };
    }
    const ev = evidence;
    if (typeof ev.reportSha256 !== 'string' || !SHA256_HEX_RE.test(ev.reportSha256)) {
        return { valid: false, reason: 'RUNNER_SECURITY_EVIDENCE_REQUIRED' };
    }
    if (typeof ev.executableSha256 !== 'string' || !SHA256_HEX_RE.test(ev.executableSha256)) {
        return { valid: false, reason: 'RUNNER_SECURITY_EVIDENCE_REQUIRED' };
    }
    if (!executableSha256 || ev.executableSha256 !== executableSha256) {
        return { valid: false, reason: 'RUNNER_SECURITY_EVIDENCE_DIGEST_MISMATCH' };
    }
    if (typeof ev.policyFingerprint !== 'string' || !SHA256_HEX_RE.test(ev.policyFingerprint)) {
        return { valid: false, reason: 'RUNNER_SECURITY_EVIDENCE_REQUIRED' };
    }
    if (options?.requireLocalReport) {
        if (!expectedPolicyFingerprint || !SHA256_HEX_RE.test(expectedPolicyFingerprint) ||
            ev.policyFingerprint !== expectedPolicyFingerprint) {
            return { valid: false, reason: 'RUNNER_POLICY_FINGERPRINT_MISMATCH' };
        }
    }
    else if (expectedPolicyFingerprint !== undefined && ev.policyFingerprint !== expectedPolicyFingerprint) {
        return { valid: false, reason: 'RUNNER_POLICY_FINGERPRINT_MISMATCH' };
    }
    if (ev.verifiedIsolation !== expectedIsolationForTier(tier)) {
        return { valid: false, reason: 'RUNNER_SECURITY_ISOLATION_MISMATCH' };
    }
    const now = options?.now ?? Date.now();
    const maxAge = options?.maxEvidenceAgeMs ?? exports.DEFAULT_MAX_EVIDENCE_AGE_MS;
    if (!isRunnerSecurityEvidenceFresh(ev, now, maxAge)) {
        return { valid: false, reason: 'RUNNER_SECURITY_EVIDENCE_EXPIRED' };
    }
    if (tier === 'strict_appcontainer') {
        if (typeof ev.appContainerSid !== 'string' || !APP_CONTAINER_SID_RE.test(ev.appContainerSid) ||
            !options?.appContainerSid || ev.appContainerSid !== options.appContainerSid) {
            return { valid: false, reason: 'RUNNER_SECURITY_SID_MISMATCH' };
        }
    }
    else if (ev.appContainerSid !== undefined) {
        return { valid: false, reason: 'RUNNER_SECURITY_SID_CONTRADICTORY' };
    }
    if (options?.requireLocalReport) {
        if (typeof ev.reportPath !== 'string' || !path.isAbsolute(ev.reportPath)) {
            return { valid: false, reason: 'RUNNER_SECURITY_REPORT_MISSING' };
        }
        let realReportPath;
        let rawBytes;
        try {
            const stat = fs.lstatSync(ev.reportPath);
            if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 ||
                stat.size <= 0 || stat.size > MAX_REPORT_FILE_BYTES) {
                return { valid: false, reason: 'RUNNER_SECURITY_REPORT_INVALID' };
            }
            realReportPath = fs.realpathSync(ev.reportPath);
            if (path.relative(path.resolve(ev.reportPath), realReportPath) !== '') {
                return { valid: false, reason: 'RUNNER_SECURITY_REPORT_INVALID' };
            }
            if (!options.trustedReportDirs || options.trustedReportDirs.length === 0 ||
                !isWithinTrustedDirs(realReportPath, options.trustedReportDirs)) {
                return { valid: false, reason: 'RUNNER_SECURITY_REPORT_UNTRUSTED' };
            }
            rawBytes = fs.readFileSync(realReportPath);
            if (rawBytes.byteLength !== stat.size) {
                return { valid: false, reason: 'RUNNER_SECURITY_REPORT_INVALID' };
            }
        }
        catch {
            return { valid: false, reason: 'RUNNER_SECURITY_REPORT_MISSING' };
        }
        const actualReportSha = crypto.createHash('sha256').update(rawBytes).digest('hex');
        if (actualReportSha !== ev.reportSha256) {
            return { valid: false, reason: 'RUNNER_SECURITY_REPORT_TAMPERED' };
        }
        let report;
        try {
            report = JSON.parse(rawBytes.toString('utf8'));
        }
        catch {
            return { valid: false, reason: 'RUNNER_SECURITY_REPORT_INVALID' };
        }
        if (!report || typeof report !== 'object' || Array.isArray(report) || report.schemaVersion !== 1) {
            return { valid: false, reason: 'RUNNER_SECURITY_REPORT_INVALID' };
        }
        if (report.overallStatus !== 'PASS') {
            return { valid: false, reason: 'RUNNER_SECURITY_REPORT_NOT_PASSED' };
        }
        if (!report.counts || typeof report.counts !== 'object' || Array.isArray(report.counts) ||
            report.counts.FAIL !== 0 || report.counts.BLOCKED !== 0 ||
            !Number.isSafeInteger(report.counts.PASS) || report.counts.PASS <= 0) {
            return { valid: false, reason: 'RUNNER_SECURITY_REPORT_NOT_PASSED' };
        }
        if (!Array.isArray(report.items) || report.items.length === 0 ||
            report.counts.PASS !== report.items.length) {
            return { valid: false, reason: 'RUNNER_SECURITY_REPORT_NOT_PASSED' };
        }
        const itemStatusById = new Map();
        for (const item of report.items) {
            if (!item || typeof item !== 'object' || Array.isArray(item) ||
                typeof item.id !== 'string' || item.id.length === 0 ||
                item.status !== 'PASS' || itemStatusById.has(item.id)) {
                return { valid: false, reason: 'RUNNER_SECURITY_REPORT_NOT_PASSED' };
            }
            itemStatusById.set(item.id, item.status);
        }
        const requiredSecurityIds = exports.REQUIRED_NEGATIVE_SECURITY_IDS_BY_TIER[tier];
        for (const reqId of requiredSecurityIds) {
            if (itemStatusById.get(reqId) !== 'PASS') {
                return { valid: false, reason: 'RUNNER_SECURITY_REPORT_NOT_PASSED' };
            }
        }
        if (report.negativeSecurityAccepted !== true ||
            report.negativeSecurityTestsFailed !== 0 ||
            !Number.isSafeInteger(report.negativeSecurityTestsPassed) ||
            report.negativeSecurityTestsPassed < requiredSecurityIds.length) {
            return { valid: false, reason: 'RUNNER_SECURITY_REPORT_NOT_PASSED' };
        }
        if (report.executableSha256 !== executableSha256) {
            return { valid: false, reason: 'RUNNER_SECURITY_EVIDENCE_DIGEST_MISMATCH' };
        }
        try {
            if (typeof report.executablePath !== 'string' || !options.executablePath ||
                path.relative(fs.realpathSync(report.executablePath), fs.realpathSync(options.executablePath)) !== '') {
                return { valid: false, reason: 'RUNNER_SECURITY_REPORT_INAPPLICABLE' };
            }
        }
        catch {
            return { valid: false, reason: 'RUNNER_SECURITY_REPORT_INAPPLICABLE' };
        }
        if (report.verifiedIsolation !== expectedIsolationForTier(tier)) {
            return { valid: false, reason: 'RUNNER_SECURITY_ISOLATION_MISMATCH' };
        }
        if (report.tier !== tier) {
            return { valid: false, reason: 'RUNNER_SECURITY_REPORT_INAPPLICABLE' };
        }
        const reportArch = report.cpuArchitecture ?? report.arch;
        if (reportArch === undefined || normalizeCpuArchitecture(String(reportArch)) !== options.cpuArchitecture) {
            return { valid: false, reason: 'RUNNER_SECURITY_REPORT_INAPPLICABLE' };
        }
        if (typeof report.policyFingerprint !== 'string' || !SHA256_HEX_RE.test(report.policyFingerprint) ||
            report.policyFingerprint !== ev.policyFingerprint) {
            return { valid: false, reason: 'RUNNER_POLICY_FINGERPRINT_MISMATCH' };
        }
        if (report.acceptedAt !== ev.acceptedAt) {
            return { valid: false, reason: 'RUNNER_SECURITY_REPORT_MISMATCH' };
        }
        if (report.expiresAt !== undefined || ev.expiresAt !== undefined) {
            if (typeof report.expiresAt !== 'number' || typeof ev.expiresAt !== 'number' ||
                report.expiresAt !== ev.expiresAt || !isRunnerSecurityEvidenceFresh({ acceptedAt: report.acceptedAt, expiresAt: report.expiresAt }, now, maxAge)) {
                return { valid: false, reason: 'RUNNER_SECURITY_EVIDENCE_EXPIRED' };
            }
        }
        if (tier === 'strict_appcontainer') {
            if (typeof report.appContainerSid !== 'string' || report.appContainerSid !== options.appContainerSid) {
                return { valid: false, reason: 'RUNNER_SECURITY_SID_MISMATCH' };
            }
            if (report.isFullSecuritySandbox !== true) {
                return { valid: false, reason: 'RUNNER_SECURITY_REPORT_INAPPLICABLE' };
            }
        }
        else {
            if (report.appContainerSid !== undefined || report.isFullSecuritySandbox !== false) {
                return { valid: false, reason: 'RUNNER_SECURITY_REPORT_INAPPLICABLE' };
            }
        }
    }
    else {
        if (ev.overallStatus !== 'PASS' || ev.negativeSecurityVerified !== true) {
            return { valid: false, reason: 'RUNNER_SECURITY_EVIDENCE_REQUIRED' };
        }
    }
    const sanitized = Object.freeze({
        reportSha256: ev.reportSha256,
        executableSha256: ev.executableSha256,
        policyFingerprint: ev.policyFingerprint,
        acceptedAt: ev.acceptedAt,
        ...(ev.expiresAt !== undefined ? { expiresAt: ev.expiresAt } : {}),
        verifiedIsolation: ev.verifiedIsolation,
        ...(tier === 'strict_appcontainer' && ev.appContainerSid ? { appContainerSid: ev.appContainerSid } : {}),
        overallStatus: 'PASS',
        negativeSecurityVerified: true
    });
    return { valid: true, evidence: sanitized };
}
function classifyRunnerDescriptor(input, hostArch = normalizeCpuArchitecture(os.arch()), options) {
    if (!input || typeof input.runnerId !== 'string' || !/^[A-Za-z0-9_.:-]{1,64}$/.test(input.runnerId)) {
        throw new Error('RUNNER_DESCRIPTOR_INVALID');
    }
    if (!['strict_appcontainer', 'isolated_build', 'compatibility_runner'].includes(input.tier)) {
        throw new Error('RUNNER_TIER_INVALID');
    }
    const execProbe = inspectRunnerExecutable(input.executablePath);
    const declaredArch = input.cpuArchitecture ? normalizeCpuArchitecture(input.cpuArchitecture) : undefined;
    // Never replace an unknown PE architecture with hostArch.
    const cpuArchitecture = input.executablePath
        ? execProbe.peArch
        : (declaredArch ?? 'unknown');
    const archMismatch = Boolean(input.executablePath &&
        declaredArch &&
        declaredArch !== 'unknown' &&
        execProbe.peArch !== 'unknown' &&
        declaredArch !== execProbe.peArch);
    const isArm64Native = cpuArchitecture === 'arm64';
    const capabilities = Object.freeze(Array.from(new Set(input.capabilities.filter(c => typeof c === 'string' && c.length > 0))));
    const jobObjectEnforced = input.jobObjectEnforced === true;
    const compatibilityAuthorized = input.compatibilityAuthorized === true;
    const negativeSecurityAccepted = input.negativeSecurityAccepted === true;
    const validSid = typeof input.appContainerSid === 'string' && APP_CONTAINER_SID_RE.test(input.appContainerSid);
    const evidenceCheck = isValidSecurityEvidence(input.securityEvidence, input.tier, execProbe.sha256, options?.expectedPolicyFingerprint, {
        requireLocalReport: true,
        executablePath: input.executablePath,
        cpuArchitecture,
        appContainerSid: validSid ? input.appContainerSid : undefined,
        trustedReportDirs: options?.trustedReportDirs,
        maxEvidenceAgeMs: options?.maxEvidenceAgeMs,
        now: options?.now
    });
    const evidenceValid = evidenceCheck.valid;
    let securityStatus = 'ADMITTED';
    let blockReason = input.blockReason;
    let isFullSecuritySandbox = false;
    if (capabilities.length === 0) {
        securityStatus = 'BLOCKED';
        blockReason = blockReason || 'RUNNER_NO_CAPABILITIES';
    }
    else if (!execProbe.valid) {
        securityStatus = 'BLOCKED';
        blockReason = blockReason || 'RUNNER_EXECUTABLE_UNVERIFIED';
    }
    else if (archMismatch) {
        securityStatus = 'BLOCKED';
        blockReason = blockReason || 'RUNNER_ARCHITECTURE_MISMATCH';
    }
    else if (cpuArchitecture === 'unknown') {
        securityStatus = 'BLOCKED';
        blockReason = blockReason || 'RUNNER_ARCHITECTURE_UNKNOWN';
    }
    if (input.tier === 'strict_appcontainer') {
        if (!validSid) {
            securityStatus = 'BLOCKED';
            blockReason = blockReason || 'RUNNER_APPCONTAINER_SID_MISSING';
        }
        else if (!jobObjectEnforced) {
            securityStatus = 'BLOCKED';
            blockReason = blockReason || 'RUNNER_JOB_OBJECT_REQUIRED';
        }
        else if (hostArch === 'arm64' && !isArm64Native) {
            securityStatus = 'BLOCKED';
            blockReason = blockReason || 'RUNNER_STRICT_APPCONTAINER_REQUIRES_ARM64_NATIVE';
        }
    }
    else if (input.tier === 'isolated_build') {
        // Explicit hard guarantee: Job Object / restricted token containment is NEVER a complete security sandbox.
        isFullSecuritySandbox = false;
        if (!jobObjectEnforced) {
            securityStatus = 'BLOCKED';
            blockReason = blockReason || 'RUNNER_JOB_OBJECT_REQUIRED';
        }
    }
    else if (input.tier === 'compatibility_runner') {
        // Compatibility (e.g. x64/x86 emulation on ARM64) is never a complete security sandbox,
        // and still requires explicit Job Object isolation + explicit compatibility authorization.
        isFullSecuritySandbox = false;
        if (!jobObjectEnforced) {
            securityStatus = 'BLOCKED';
            blockReason = blockReason || 'RUNNER_JOB_OBJECT_REQUIRED';
        }
        else if (!compatibilityAuthorized) {
            securityStatus = 'BLOCKED';
            blockReason = blockReason || 'RUNNER_COMPATIBILITY_AUTHORIZATION_REQUIRED';
        }
    }
    if (!negativeSecurityAccepted) {
        securityStatus = 'BLOCKED';
        blockReason = blockReason || 'RUNNER_NEGATIVE_SECURITY_ACCEPTANCE_REQUIRED';
    }
    else if (!evidenceValid) {
        securityStatus = 'BLOCKED';
        blockReason = blockReason || evidenceCheck.reason || 'RUNNER_SECURITY_EVIDENCE_REQUIRED';
    }
    if (blockReason && securityStatus === 'ADMITTED') {
        securityStatus = 'BLOCKED';
    }
    if (securityStatus === 'ADMITTED' && input.tier === 'strict_appcontainer') {
        isFullSecuritySandbox = true;
    }
    else {
        isFullSecuritySandbox = false;
    }
    const sanitizedEvidence = evidenceValid ? evidenceCheck.evidence : undefined;
    return Object.freeze({
        runnerId: input.runnerId,
        tier: input.tier,
        ...(input.version ? { version: input.version } : {}),
        cpuArchitecture,
        isArm64Native,
        isFullSecuritySandbox,
        ...(execProbe.sha256 ? { executableSha256: execProbe.sha256 } : {}),
        ...(input.tier === 'strict_appcontainer' && validSid ? { appContainerSid: input.appContainerSid } : {}),
        jobObjectEnforced,
        ...(input.tier === 'compatibility_runner' ? { compatibilityAuthorized } : {}),
        negativeSecurityAccepted,
        ...(sanitizedEvidence ? { securityEvidence: sanitizedEvidence } : {}),
        securityStatus,
        ...(securityStatus === 'BLOCKED' && blockReason ? { blockReason } : {}),
        capabilities
    });
}
function computeRunnerInventoryRevision(input) {
    return crypto
        .createHash('sha256')
        .update(JSON.stringify({
        hostArchitecture: input.hostArchitecture,
        externalPolicyFingerprint: input.externalPolicyFingerprint || null,
        runners: input.runners,
        toolchains: Object.keys(input.toolchains).sort().reduce((acc, k) => {
            const entry = input.toolchains[k];
            acc[k] = {
                available: entry.available,
                version: entry.version,
                cpuArchitecture: entry.cpuArchitecture
            };
            return acc;
        }, {})
    }))
        .digest('hex')
        .slice(0, 32);
}
function buildRunnerInventory(options) {
    const hostArchitecture = options.hostArchitecture || normalizeCpuArchitecture(os.arch());
    const expectedPolicyFingerprint = options.externalPolicyFingerprint !== undefined
        ? (SHA256_HEX_RE.test(options.externalPolicyFingerprint) ? options.externalPolicyFingerprint : '__INVALID_POLICY_FINGERPRINT__')
        : undefined;
    const runners = Object.freeze(options.runners.map(r => classifyRunnerDescriptor(r, hostArchitecture, {
        expectedPolicyFingerprint,
        trustedReportDirs: options.trustedReportDirs,
        maxEvidenceAgeMs: options.maxEvidenceAgeMs,
        now: options.now
    })));
    const toolchains = {};
    for (const [k, v] of Object.entries(options.toolchains || {})) {
        toolchains[k] = Object.freeze({
            available: !!v.available,
            ...(v.version ? { version: v.version } : {}),
            cpuArchitecture: v.cpuArchitecture || 'unknown'
        });
    }
    const policyRevision = computeRunnerInventoryRevision({
        hostArchitecture,
        runners,
        toolchains,
        externalPolicyFingerprint: options.externalPolicyFingerprint
    });
    return Object.freeze({
        hostArchitecture,
        policyRevision,
        runners,
        toolchains: Object.freeze(toolchains),
        capturedAt: Date.now()
    });
}
function sanitizeRunnerInventory(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input))
        return undefined;
    const raw = input;
    if (typeof raw.policyRevision !== 'string' || !/^[a-f0-9]{32}$/.test(raw.policyRevision) ||
        !Array.isArray(raw.runners) || raw.runners.length > 32) {
        return undefined;
    }
    const hostArchitecture = normalizeCpuArchitecture(raw.hostArchitecture);
    const runners = [];
    for (const r of raw.runners) {
        if (!r || typeof r !== 'object' || typeof r.runnerId !== 'string' || !/^[A-Za-z0-9_.:-]{1,64}$/.test(r.runnerId) ||
            !['strict_appcontainer', 'isolated_build', 'compatibility_runner'].includes(r.tier) ||
            !['ADMITTED', 'BLOCKED'].includes(r.securityStatus) || !Array.isArray(r.capabilities) || r.capabilities.length > 32) {
            return undefined;
        }
        const cpuArch = normalizeCpuArchitecture(r.cpuArchitecture);
        const caps = Object.freeze(r.capabilities.filter((c) => typeof c === 'string' && c.length > 0 && c.length <= 64).slice(0, 32));
        const executableSha256 = typeof r.executableSha256 === 'string' && SHA256_HEX_RE.test(r.executableSha256)
            ? r.executableSha256
            : undefined;
        const validSid = typeof r.appContainerSid === 'string' && APP_CONTAINER_SID_RE.test(r.appContainerSid);
        const jobObjectEnforced = r.jobObjectEnforced === true;
        const compatibilityAuthorized = r.compatibilityAuthorized === true;
        const accepted = r.negativeSecurityAccepted === true;
        const evidenceCheck = executableSha256
            ? isValidSecurityEvidence(r.securityEvidence, r.tier, executableSha256, undefined, {
                requireLocalReport: false,
                cpuArchitecture: cpuArch,
                appContainerSid: validSid ? r.appContainerSid : undefined
            })
            : { valid: false, reason: 'RUNNER_EXECUTABLE_UNVERIFIED' };
        const evidenceValid = evidenceCheck.valid;
        // Gateway Inventory defense: prevent contradictory or incomplete ADMITTED / isFullSecuritySandbox claims.
        let status = r.securityStatus;
        let blockReason = typeof r.blockReason === 'string' && r.blockReason.length > 0 && r.blockReason.length <= 128
            ? r.blockReason
            : undefined;
        let isFullSandbox = false;
        const claimContradictions = [];
        if (caps.length === 0)
            claimContradictions.push('RUNNER_NO_CAPABILITIES');
        if (cpuArch === 'unknown')
            claimContradictions.push('RUNNER_ARCHITECTURE_UNKNOWN');
        if (!executableSha256)
            claimContradictions.push('RUNNER_EXECUTABLE_UNVERIFIED');
        if (!jobObjectEnforced)
            claimContradictions.push('RUNNER_JOB_OBJECT_REQUIRED');
        if (!accepted)
            claimContradictions.push('RUNNER_NEGATIVE_SECURITY_ACCEPTANCE_REQUIRED');
        if (!evidenceValid)
            claimContradictions.push(evidenceCheck.reason || 'RUNNER_SECURITY_EVIDENCE_REQUIRED');
        if (r.tier === 'strict_appcontainer') {
            if (!validSid)
                claimContradictions.push('RUNNER_APPCONTAINER_SID_MISSING');
            if (hostArchitecture === 'arm64' && cpuArch !== 'arm64')
                claimContradictions.push('RUNNER_STRICT_APPCONTAINER_REQUIRES_ARM64_NATIVE');
            if (status === 'ADMITTED' && r.isFullSecuritySandbox !== true)
                claimContradictions.push('RUNNER_SANDBOX_CLAIM_CONTRADICTORY');
        }
        else {
            if (r.isFullSecuritySandbox === true)
                claimContradictions.push('RUNNER_SANDBOX_CLAIM_CONTRADICTORY');
            if (r.tier === 'compatibility_runner' && !compatibilityAuthorized) {
                claimContradictions.push('RUNNER_COMPATIBILITY_AUTHORIZATION_REQUIRED');
            }
        }
        if (status === 'ADMITTED' && blockReason) {
            claimContradictions.push('RUNNER_BLOCK_REASON_CONTRADICTORY');
        }
        if (claimContradictions.length > 0) {
            status = 'BLOCKED';
            blockReason = blockReason || claimContradictions[0];
        }
        if (status === 'ADMITTED' && r.tier === 'strict_appcontainer') {
            isFullSandbox = true;
        }
        const sanitizedEvidence = evidenceValid ? evidenceCheck.evidence : undefined;
        runners.push(Object.freeze({
            runnerId: r.runnerId,
            tier: r.tier,
            ...(typeof r.version === 'string' && r.version.length <= 64 ? { version: r.version } : {}),
            cpuArchitecture: cpuArch,
            isArm64Native: cpuArch === 'arm64',
            isFullSecuritySandbox: isFullSandbox,
            ...(executableSha256 ? { executableSha256 } : {}),
            ...(r.tier === 'strict_appcontainer' && validSid ? { appContainerSid: r.appContainerSid } : {}),
            jobObjectEnforced,
            ...(r.tier === 'compatibility_runner' ? { compatibilityAuthorized } : {}),
            negativeSecurityAccepted: accepted,
            ...(sanitizedEvidence ? { securityEvidence: sanitizedEvidence } : {}),
            securityStatus: status,
            ...(status === 'BLOCKED' && blockReason ? { blockReason } : {}),
            capabilities: caps
        }));
    }
    const toolchains = {};
    if (raw.toolchains && typeof raw.toolchains === 'object' && !Array.isArray(raw.toolchains)) {
        for (const key of Object.keys(raw.toolchains).slice(0, 24)) {
            if (!/^[a-z0-9_.-]{1,32}$/i.test(key))
                continue;
            const t = raw.toolchains[key];
            if (!t || typeof t !== 'object')
                continue;
            toolchains[key] = Object.freeze({
                available: t.available === true,
                ...(typeof t.version === 'string' && t.version.length <= 64 ? { version: t.version } : {}),
                cpuArchitecture: normalizeCpuArchitecture(t.cpuArchitecture)
            });
        }
    }
    return Object.freeze({
        hostArchitecture,
        policyRevision: raw.policyRevision,
        runners: Object.freeze(runners),
        toolchains: Object.freeze(toolchains),
        capturedAt: typeof raw.capturedAt === 'number' && Number.isSafeInteger(raw.capturedAt) ? raw.capturedAt : Date.now()
    });
}
