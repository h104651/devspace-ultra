import * as os from 'os';
import { execSync, spawnSync } from 'child_process';
import {
  CpuArchitecture,
  inspectPeMachineArchitecture,
  normalizeCpuArchitecture
} from './runner-inventory';

export interface LocalEnvironmentReport {
  platform: 'windows' | 'linux' | 'darwin';
  osVersion: string;
  architecture: string;
  hostArchitecture: CpuArchitecture;
  hostname: string;
  capabilities: string[];
  tools: Record<string, { available: boolean; version?: string; cpuArchitecture?: CpuArchitecture }>;
  timestamp: number;
}

export interface ProbeOptions {
  allowRawShell?: boolean;
}

function resolveExecutableArch(name: string, platform: 'windows' | 'linux' | 'darwin', hostArch: CpuArchitecture): CpuArchitecture {
  if (name === 'node') {
    if (platform === 'windows') {
      const detected = inspectPeMachineArchitecture(process.execPath);
      if (detected !== 'unknown') return detected;
    }
    return normalizeCpuArchitecture(process.arch);
  }
  if (platform === 'windows') {
    try {
      const res = spawnSync('where.exe', [name], { encoding: 'utf8', timeout: 2000, windowsHide: true });
      if (res.status === 0 && res.stdout) {
        const first = res.stdout.split(/\r?\n/).map(s => s.trim()).find(s => /\.exe$/i.test(s));
        if (first) {
          const detected = inspectPeMachineArchitecture(first);
          if (detected !== 'unknown') return detected;
        }
      }
    } catch {}
  }
  return hostArch;
}

export class EnvironmentProbe {
  static probe(options?: ProbeOptions): LocalEnvironmentReport {
    const platform = os.platform() === 'win32' ? 'windows' : os.platform() === 'darwin' ? 'darwin' : 'linux';
    const hostArchitecture = normalizeCpuArchitecture(os.arch());
    const capabilities: string[] = [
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

    const tools: Record<string, { available: boolean; version?: string; cpuArchitecture?: CpuArchitecture }> = {};

    const checkTool = (name: string, cmd: string) => {
      try {
        const out = execSync(cmd, { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'ignore'], timeout: 3000 }).trim();
        tools[name] = {
          available: true,
          version: out.split('\n')[0],
          cpuArchitecture: resolveExecutableArch(name, platform, hostArchitecture)
        };
      } catch {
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
