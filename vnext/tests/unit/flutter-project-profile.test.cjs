const assert=require('node:assert/strict');
const {preparedFlutterProjectArgs:args}=require('../../scripts/flutter-project-profile');
assert.deepEqual(args('flutter_pub_get_offline',true),['pub','get','--offline']);
assert.throws(()=>args('flutter_pub_get_offline',false),/MUTATION_DENIED/);
assert.throws(()=>args('flutter_pub_get_offline','true'),/MUTATION_DENIED/);
assert.deepEqual(args('flutter_analyze',false),['analyze','--no-pub','--fatal-infos']);
assert.throws(()=>args('flutter_test',true),/FLUTTER_TEST_PREPARED_SANDBOX_BLOCKED/);
for(const bad of ['flutter_build_apk_debug','flutter upgrade','__proto__','constructor',null,{args:['test']}])
  assert.throws(()=>args(bad,true),/PROFILE_DENIED/);
const vector=args('flutter_analyze',true);
assert.ok(Object.isFrozen(vector));
assert.deepEqual(args('flutter_analyze',true),['analyze','--no-pub','--fatal-infos']);
console.log('FLUTTER_PROJECT_PROFILE_CONTRACT PASS 13 assertions');
