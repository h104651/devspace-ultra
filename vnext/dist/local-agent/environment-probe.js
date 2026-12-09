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
exports.EnvironmentProbe = void 0;
const os = __importStar(require("os"));
const child_process_1 = require("child_process");
const runner_inventory_1 = require("./runner-inventory");
function resolveExecutableArch(name, platform, hostArch) {
    if (name === 'node') {
        if (platform === 'windows') {
            const detected = (0, runner_inventory_1.inspectPeMachineArchitecture)(process.execPath);
            if (detected !== 'unknown')
                return detected;
        }
        return (0, runner_inventory_1.normalizeCpuArchitecture)(process.arch);
    }
    if (platform === 'windows') {
        try {
            const res = (0, child_process_1.spawnSync)('where.exe', [name], { encoding: 'utf8', timeout: 2000, windowsHide: true });
            if (res.status === 0 && res.stdout) {
                const first = res.stdout.split(/\r?\n/).map(s => s.trim()).find(s => /\.exe$/i.test(s));
                if (first) {
                    const detected = (0, runner_inventory_1.inspectPeMachineArchitecture)(first);
                    if (detected !== 'unknown')
                        return detected;
                }
            }
        }
        catch { }
    }
    return hostArch;
}
class EnvironmentProbe {
    static probe(options) {
        const platform = os.platform() === 'win32' ? 'windows' : os.platform() === 'darwin' ? 'darwin' : 'linux';
        const hostArchitecture = (0, runner_inventory_1.normalizeCpuArchitecture)(os.arch());
        const capabilities = [
            'local:list_projects',
            'local:project_status',
            'local:git_status',
            'local:read_file',
            'local:write_file',
            'local:patch_file',
            'local:list_directory',
            'local:find_files',
            'local:search_text',
            'local:find_repositories',
            'local:create_directory',
            'local:run_tests'
        ];
        const tools = {};
        const checkTool = (name, cmd) => {
            try {
                const out = (0, child_process_1.execSync)(cmd, { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'ignore'], timeout: 3000 }).trim();
                tools[name] = {
                    available: true,
                    version: out.split('\n')[0],
                    cpuArchitecture: resolveExecutableArch(name, platform, hostArchitecture)
                };
            }
            catch {
                tools[name] = { available: false };
            }
        };
        checkTool('git', 'git --version');
        checkTool('node', 'node --version');
        checkTool('python', 'python --version');
        checkTool('flutter', 'flutter --version');
        if (tools['flutter']?.available || tools['node']?.available || tools['python']?.available || tools['git']?.available) {
            capabilities.push('local:build_project');
        }
        if (options?.allowRawShell) {
            capabilities.push('local:raw_shell');
        }
        return {
            platform,
            osVersion: os.release(),
            architecture: os.arch(),
            hostArchitecture,
            hostname: os.hostname(),
            capabilities,
            tools,
            timestamp: Date.now()
        };
    }
}
exports.EnvironmentProbe = EnvironmentProbe;
