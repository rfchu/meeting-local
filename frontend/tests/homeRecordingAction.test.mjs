import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

const compiled = await build({entryPoints:[new URL('../src/features/notes/homeRecordingAction.ts', import.meta.url).pathname],bundle:true,format:'esm',write:false});
const {homeRecordingAction} = await import('data:text/javascript;base64,' + Buffer.from(compiled.outputFiles[0].text).toString('base64'));
const inventory = {sessions:[],serverAvailable:true,localAvailable:true,unverifiedCount:0};
const session = {id:'current',source:'macos',chunk_count:1,notes:[],health:{native_running:true,source:'native',audio:{saved_bytes:1000}}};

test('only an inspected empty inventory offers a fresh recording', () => {
  assert.equal(homeRecordingAction().kind,'loading');
  assert.equal(homeRecordingAction(inventory).kind,'start');
  for (const change of [{serverAvailable:false},{localAvailable:false},{unverifiedCount:1}])
    assert.equal(homeRecordingAction({...inventory,...change}).kind,'inspect');
});
test('resume the identified native session and avoid guessing among competing sessions', () => {
  assert.equal(homeRecordingAction({...inventory,sessions:[session]}).id,'current');
  assert.equal(homeRecordingAction({...inventory,sessions:[session,{...session,id:'other'}]}).kind,'inspect');
  assert.equal(homeRecordingAction({...inventory,serverAvailable:false,sessions:[session]}).kind,'inspect');
});
test('recover saved audio, skip archived failures', () => {
  const stopped={...session,health:{...session.health,native_running:false,state:'interrupted'}};
  assert.equal(homeRecordingAction({...inventory,sessions:[stopped]}).kind,'recover');
  assert.equal(homeRecordingAction({...inventory,sessions:[{...stopped,health:{...stopped.health,recovery_archived:true}}]}).kind,'start');
});
