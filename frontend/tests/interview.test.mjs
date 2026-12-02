import test from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';
const bundle=await build({entryPoints:[new URL('../src/features/minutes/InterviewMinutesBody.tsx',import.meta.url).pathname],bundle:true,format:'esm',write:false});
const {projectInterview}=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].text).toString('base64'));
const evidence=[{segment_id:'a',quote:'我负责接口'}];
const concern={content:'基线待核对',reason:'缺少测量方法',followup:'请说明测量方法',evidence};
const doc={title:'合成面试',interview:{background:[],qa:[{question:'本人职责？',content:'候选人表示负责接口',evidence}],competencies:[{dimension:'项目经历',coverage:'covered',content:'已获得具体回答',evidence}],concerns:[concern],followups:[],summary:[]},interview_reviews:{},interviewer_evaluation:'人工判断',interview_context:{candidate:'候选人代称',role:'后端岗位'}};
test('Interview exports contain only confirmed concerns and preserve candidate attribution',()=>{
 const pending=projectInterview(doc);assert.equal(pending.open_questions.length,0);
 assert.match(pending.conclusions[0].content,/候选人表示/);
 const kept=projectInterview({...doc,interview_reviews:{0:'kept'}});assert.match(kept.open_questions[0].content,/建议追问：请说明测量方法/);
 assert.equal(projectInterview({...doc,interview_reviews:{0:'ignored'}}).open_questions.length,0);
 assert.deepEqual(doc.interview_reviews,{});
});
test('Preparation is labeled as human input and unreviewed evaluation stays outside export',()=>{
 const ready=projectInterview(doc);assert.match(ready.overview[0].content,/面试准备（人工填写）/);
 assert.match(ready.summary[0].content,/面试官评价（人工填写）：人工判断/);
 const stale=projectInterview({...doc,interview_evaluation_needs_review:true});assert.equal(stale.summary.length,0);assert.equal(stale.interviewer_evaluation,'人工判断');
});

const trackBundle = await build({entryPoints: [new URL('../src/features/minutes/interviewTracks.ts', import.meta.url).pathname], bundle: true, format: 'esm', write: false});
const {lastCandidateTrack, rememberCandidateTrack, trackRole} = await import('data:text/javascript;base64,' + Buffer.from(trackBundle.outputFiles[0].text).toString('base64'));
test('remember only confirmed directions; opting out keeps the last direction', () => {
  const values = new Map();
  const storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {configurable: true, value: {
    getItem: key => values.get(key), setItem: (key, value) => values.set(key, value),
  }});
  try {
    assert.equal(lastCandidateTrack(), undefined);
    rememberCandidateTrack('microphone');
    rememberCandidateTrack('none');
    assert.equal(lastCandidateTrack(), 'microphone');
    rememberCandidateTrack('system');
    assert.equal(lastCandidateTrack(), 'system');
  } finally {
    if (storage) Object.defineProperty(globalThis, 'localStorage', storage);
    else delete globalThis.localStorage;
  }
});
test('source review matches track roles and gives explicit segment roles precedence', () => {
  assert.equal(trackRole({source_track:'system', speaker:'未分配'}, 'system'), 'candidate');
  assert.equal(trackRole({source_track:'system', speaker:'面试官'}, 'system'), 'interviewer');
  assert.equal(trackRole({source_track:'microphone', speaker:'候选人'}, 'system'), 'candidate');
  assert.equal(trackRole({source_track:'microphone', speaker:'未分配', speaker_locked:true}, 'microphone'), undefined);
  assert.equal(trackRole({speaker:'未分配'}, 'system'), undefined);
});

const displayBundle = await build({entryPoints: [new URL('../src/features/transcript/speakerDisplay.ts', import.meta.url).pathname], bundle:true, format:'esm', write:false});
const {meetingRoles,speakerDisplay,matchesSpeaker} = await import('data:text/javascript;base64,' + Buffer.from(displayBundle.outputFiles[0].text).toString('base64'));
test('speaker display uses confirmed roles, preserves names and avoids duplicate source labels', () => {
  const roles = {revision:2,candidate_track:'system',candidate:'线上发言',interviewers:['现场发言']};
  const mic = {speaker:'现场发言',source_track:'microphone'};
  assert.equal(speakerDisplay(mic).primary,'现场麦克风');
  assert.equal(speakerDisplay(mic).source,'');
  assert.equal(speakerDisplay(mic,roles).primary,'面试官');
  assert.equal(speakerDisplay({...mic,speaker:'李明'},roles).primary,'李明');
  assert.equal(speakerDisplay({...mic,speaker:'李明'},roles).role,'面试官');
  assert.equal(speakerDisplay({...mic,speaker:'候选人'},roles).primary,'候选人');
  assert.ok(matchesSpeaker(mic,'面试官',roles));
  assert.ok(matchesSpeaker(mic,'现场麦克风',roles));
  assert.equal(speakerDisplay({speaker:'甲'}, {candidate:'甲',interviewers:['乙']}).role,'候选人');
  const flow={brief:{interview:{speaker_roles:roles}}};
  assert.equal(meetingRoles({revision:2,flow}),roles);
  assert.equal(meetingRoles({revision:3,flow}),undefined);
  assert.equal(meetingRoles({revision:2,flow:{brief:{interview:{speaker_roles:roles,track_roles_disabled:true}}}}),undefined);
});
