// Local-only Flutter profile selection. No remote caller arguments, shell,
// network exception or general-purpose SDK invocation.
export function preparedFlutterProjectArgs(profile:unknown,allowDependencyMutation:boolean):readonly string[] {
  if(profile==='flutter_pub_get_offline') {
    if(allowDependencyMutation!==true)throw new Error('FLUTTER_DEPENDENCY_MUTATION_DENIED');
    return Object.freeze(['pub','get','--offline']);
  }
  if(profile==='flutter_analyze')return Object.freeze(['analyze','--no-pub','--fatal-infos']);
  // Upstream flutter_tester_device.dart binds an HTTP/WebSocket server;
  // the zero-network AppContainer cannot be weakened to make this pass.
  if(profile==='flutter_test')throw new Error('FLUTTER_TEST_LOOPBACK_TRANSPORT_BLOCKED');
  throw new Error('FLUTTER_PREPARED_PROFILE_DENIED');
}
