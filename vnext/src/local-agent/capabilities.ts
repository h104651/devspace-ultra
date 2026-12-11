import { StandardScope } from '../types/auth';
import { ScopeChecker } from '../security/scope-checker';

export const LOCAL_EXECUTABLE_CAPABILITIES = [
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
  'local:git_read',
  'local:run_tests',
  'local:build_project',
  'local:raw_shell'
] as const;

export const SIDE_EFFECT_CAPABILITIES = [
  'local:write_file',
  'local:patch_file',
  'local:create_directory',
  'local:git_read',
  'local:git_write',
  'local:git_network',
  'local:run_tests',
  'local:build_project',
  'local:raw_shell'
] as const;

export type LocalExecutableCapability = typeof LOCAL_EXECUTABLE_CAPABILITIES[number];
export type SideEffectCapability = typeof SIDE_EFFECT_CAPABILITIES[number];

export function isLocalExecutableCapability(capability: string): capability is LocalExecutableCapability {
  return (LOCAL_EXECUTABLE_CAPABILITIES as readonly string[]).includes(capability);
}

export function isSideEffectCapability(capability: string): capability is SideEffectCapability {
  return (SIDE_EFFECT_CAPABILITIES as readonly string[]).includes(capability);
}

export function getRequiredScopeForLocalCapability(capability: string): StandardScope {
  return ScopeChecker.getRequiredScopeForCapability(capability);
}

export function isCapabilityAuthorized(tokenScopes: string[], capability: string): boolean {
  if (!isLocalExecutableCapability(capability)) return false;
  const requiredScope = getRequiredScopeForLocalCapability(capability);
  return ScopeChecker.hasScope(tokenScopes, requiredScope);
}
