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
exports.normalizeCpuArchitecture = normalizeCpuArchitecture;
exports.inspectPeMachineArchitecture = inspectPeMachineArchitecture;
exports.classifyRunnerDescriptor = classifyRunnerDescriptor;
exports.computeRunnerInventoryRevision = computeRunnerInventoryRevision;
exports.buildRunnerInventory = buildRunnerInventory;
exports.sanitizeRunnerInventory = sanitizeRunnerInventory;
const crypto = __importStar(require("crypto"));
const fs = __importStar(require("fs"));
const os = __importStar(require("os"));
const path = __importStar(require("path"));
const APP_CONTAINER_SID_RE = /^S-1-15-2-(?:[0-9]+-){6,14}[0-9]+$/;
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
        const stat = fs.statSync(filePath);
        if (!stat.isFile() || stat.size < 64)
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
function classifyRunnerDescriptor(input, hostArch = normalizeCpuArchitecture(os.arch())) {
    if (!input || typeof input.runnerId !== 'string' || !/^[A-Za-z0-9_.:-]{1,64}$/.test(input.runnerId)) {
        throw new Error('RUNNER_DESCRIPTOR_INVALID');
    }
    const detectedArch = input.cpuArchitecture
        ? normalizeCpuArchitecture(input.cpuArchitecture)
        : (input.executablePath ? inspectPeMachineArchitecture(input.executablePath) : hostArch);
    const cpuArchitecture = detectedArch === 'unknown' ? hostArch : detectedArch;
    const isArm64Native = cpuArchitecture === 'arm64';
    const capabilities = Object.freeze(Array.from(new Set(input.capabilities.filter(c => typeof c === 'string' && c.length > 0))));
    const jobObjectEnforced = input.jobObjectEnforced === true;
    const negativeSecurityAccepted = input.negativeSecurityAccepted === true;
    let securityStatus = 'ADMITTED';
    let blockReason = input.blockReason;
    let isFullSecuritySandbox = false;
    if (capabilities.length === 0) {
        securityStatus = 'BLOCKED';
        blockReason = blockReason || 'RUNNER_NO_CAPABILITIES';
    }
    else if (!negativeSecurityAccepted) {
        securityStatus = 'BLOCKED';
        blockReason = blockReason || 'RUNNER_NEGATIVE_SECURITY_ACCEPTANCE_REQUIRED';
    }
    if (input.tier === 'strict_appcontainer') {
        const validSid = typeof input.appContainerSid === 'string' && APP_CONTAINER_SID_RE.test(input.appContainerSid);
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
        else if (securityStatus === 'ADMITTED') {
            isFullSecuritySandbox = true;
        }
    }
    else if (input.tier === 'isolated_build') {
        // Explicit hard guarantee: Job Object / restricted token containment is NEVER a complete security sandbox.
        isFullSecuritySandbox = false;
        if (!jobObjectEnforced && securityStatus === 'ADMITTED') {
            securityStatus = 'BLOCKED';
            blockReason = blockReason || 'RUNNER_JOB_OBJECT_REQUIRED';
        }
    }
    else if (input.tier === 'compatibility_runner') {
        // Compatibility (e.g. x64/x86 emulation on ARM64) is never a complete security sandbox.
        isFullSecuritySandbox = false;
    }
    else {
        throw new Error('RUNNER_TIER_INVALID');
    }
    return Object.freeze({
        runnerId: input.runnerId,
        tier: input.tier,
        ...(input.version ? { version: input.version } : {}),
        cpuArchitecture,
        isArm64Native,
        isFullSecuritySandbox,
        jobObjectEnforced,
        negativeSecurityAccepted,
        securityStatus,
        ...(blockReason ? { blockReason } : {}),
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
    const runners = Object.freeze(options.runners.map(r => classifyRunnerDescriptor(r, hostArchitecture)));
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
        // Re-enforce hard invariant: only verified strict_appcontainer may ever claim full security sandbox;
        // Job Object / compatibility runners are ALWAYS false, and unaccepted runners remain BLOCKED.
        const accepted = r.negativeSecurityAccepted === true;
        const isFullSandbox = r.tier === 'strict_appcontainer' && r.isFullSecuritySandbox === true && accepted && r.securityStatus === 'ADMITTED';
        const status = accepted ? r.securityStatus : 'BLOCKED';
        runners.push(Object.freeze({
            runnerId: r.runnerId,
            tier: r.tier,
            ...(typeof r.version === 'string' && r.version.length <= 64 ? { version: r.version } : {}),
            cpuArchitecture: cpuArch,
            isArm64Native: cpuArch === 'arm64',
            isFullSecuritySandbox: isFullSandbox,
            jobObjectEnforced: r.jobObjectEnforced === true,
            negativeSecurityAccepted: accepted,
            securityStatus: status,
            ...(status === 'BLOCKED' && typeof r.blockReason === 'string' && r.blockReason.length <= 128 ? { blockReason: r.blockReason } : {}),
            capabilities: Object.freeze(r.capabilities.filter((c) => typeof c === 'string' && c.length <= 64).slice(0, 32))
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
