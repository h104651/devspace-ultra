// Local-only Flutter profile selection. No remote caller arguments, shell,
// network exception or general-purpose SDK invocation.
export function preparedFlutterProjectArgs(profile:unknown,allowDependencyMutation:boolean):readonly string[] {
  if(profile==='flutter_pub_get_offline') {
    if(allowDependencyMutation!==true)throw new Error('FLUTTER_DEPENDENCY_MUTATION_DENIED');
    return Object.freeze(['pub','get','--offline']);
  }
  if(profile==='flutter_analyze')return Object.freeze(['analyze','--no-pub','--fatal-infos']);
  // Same-AppContainer 127.0.0.1 HTTP/WebSocket transport succeeds without a loopback exemption
  // (empirically verified via AC_FLUTTER_TESTER_WS), so loopback is NOT the blocker.
  // However, flutter_tools.snapshot test orchestration inside strict AppContainer remains blocked by
  // P0 (\GLOBAL?? / GetFinalPathNameByHandleW DOS canonicalization) without host-wide DACL leases
  // and unactivated full flutter_tools child orchestration in the prepared snapshot runner.
  if(profile==='flutter_test')throw new Error('FLUTTER_TEST_PREPARED_SANDBOX_BLOCKED');
  throw new Error('FLUTTER_PREPARED_PROFILE_DENIED');
}
