import io,json,wave,zipfile
import pytest
from fastapi.testclient import TestClient
from app.analysis import AnalysisItem,MeetingAnalysis,AIMinutesBasicInfo,AIMinutesResult,chunk_segments,sanitize_citations,LMStudioProvider,analysis_chunk_chars,context_window_from_metadata
from app.db import uid,encode
from app.main import create_app
from app.minutes import MeetingMinutes,MinutesItem,minutes_markdown


@pytest.fixture
def client(tmp_path):
    with TestClient(create_app(tmp_path,start_worker=False)) as value:yield value


def upload(client):
    output=io.BytesIO()
    with wave.open(output,'wb') as audio:
        audio.setnchannels(1);audio.setsampwidth(2);audio.setframerate(16000);audio.writeframes(b'\0\0'*16000)
    response=client.post('/api/meetings',files={'file':('测试会议.wav',output.getvalue(),'audio/wav')})
    return response.json()['id']


def sample():return [{'id':'seg1','start':0,'end':.5,'text':'确定周五交付。','speaker':'发言人 1','boundary_review':False}]


class FakeEndpointProvider:
    def resolve_model(self,requested=None):return requested or 'local-model'


def test_analysis_status_explains_missing_token(client,monkeypatch):
    monkeypatch.delenv('LM_API_TOKEN',raising=False)
    status=client.get('/api/status').json()['analysis']
    assert not status['ready'] and 'LM_API_TOKEN' in status['error']


def test_analysis_job_binds_current_revision(client,monkeypatch):
    monkeypatch.setattr('app.main.LMStudioProvider',FakeEndpointProvider)
    mid=upload(client);client.app.state.store.save_revision(mid,sample(),'manual',expected=0)
    response=client.post(f'/api/meetings/{mid}/analysis-jobs',json={'model':'local-model'})
    assert response.status_code==201
    job=client.app.state.store.one('SELECT * FROM jobs WHERE id=?',(response.json()['id'],))
    assert job['kind']=='analysis'
    assert json.loads(job['config'])['revision']==1


def test_analysis_worker_checkpoints_citations_staleness_and_export(client,monkeypatch):
    class FakeProvider:
        def models(self):return ['local-model']
        def analyze_chunk(self,model,segments,work,run):
            sid=segments[0]['id']
            return MeetingAnalysis(summary=[AnalysisItem(content='确定周五交付',source_segment_ids=[sid])],
                decisions=[AnalysisItem(content='按计划交付',source_segment_ids=[sid])],
                action_items=[AnalysisItem(content='完成交付',source_segment_ids=[sid],owner='发言人 1',due_date='周五')])
        def reduce(self,*_):raise AssertionError('单块不应归并')
    monkeypatch.setattr('app.worker.LMStudioProvider',FakeProvider)
    mid=upload(client);store=client.app.state.store;store.save_revision(mid,sample(),'manual',expected=0)
    jid=uid();config={'revision':1,'model':'local-model','template_version':'test','max_chars':8000}
    store.execute('INSERT INTO jobs(id,meeting_id,state,stage,config,kind) VALUES(?,?,?,?,?,?)',(jid,mid,'running','test',encode(config),'analysis'))
    client.app.state.worker.process(store.one('SELECT * FROM jobs WHERE id=?',(jid,)))
    detail=client.get(f'/api/meetings/{mid}').json();artifact=detail['artifacts'][0]
    assert artifact['kind']=='meeting_analysis' and not artifact['stale']
    assert artifact['provenance']['model']=='local-model'
    markdown=client.get(f'/api/meetings/{mid}/analysis/export/md')
    assert markdown.status_code==200 and '确定周五交付' in markdown.text and '依据：00:00' in markdown.text
    assert (store.directory(mid)/jid/'map-0000.c3.json').is_file()
    store.save_revision(mid,sample(),'manual',expected=1)
    assert client.get(f'/api/meetings/{mid}').json()['artifacts'][0]['stale']
    assert client.get(f'/api/meetings/{mid}/analysis/export/md').status_code==404


def test_analysis_rejects_model_citation_outside_input(client,monkeypatch):
    class BadProvider:
        def models(self):return ['local-model']
        def analyze_chunk(self,*_):return MeetingAnalysis(summary=[AnalysisItem(content='虚构',source_segment_ids=['missing'])])
    monkeypatch.setattr('app.worker.LMStudioProvider',BadProvider)
    mid=upload(client);store=client.app.state.store;store.save_revision(mid,sample(),'manual',expected=0)
    jid=uid();store.execute('INSERT INTO jobs(id,meeting_id,state,stage,config,kind) VALUES(?,?,?,?,?,?)',
        (jid,mid,'running','test',encode({'revision':1,'model':'local-model'}),'analysis'))
    with pytest.raises(ValueError,match='不存在'):client.app.state.worker.process(store.one('SELECT * FROM jobs WHERE id=?',(jid,)))


def test_analysis_chunking_preserves_every_segment():
    segments=[dict(sample()[0],id=f's{i}',text='字'*20) for i in range(10)]
    chunks=chunk_segments(segments,max_chars=250)
    assert len(chunks)>1
    assert [s['id'] for chunk in chunks for s in chunk]==[s['id'] for s in segments]


def test_analysis_chunk_budget_scales_with_context_window():
    assert analysis_chunk_chars(32768)==8000
    assert 20000<analysis_chunk_chars(65536)<30000
    assert analysis_chunk_chars(262144)==48000
    assert analysis_chunk_chars(524288)==64000
    assert analysis_chunk_chars(1_000_000)==96000
    assert analysis_chunk_chars(1_000_000,'quality')==48000
    assert analysis_chunk_chars(1_000_000,'speed')==96000
    assert analysis_chunk_chars(1_000_000,'custom',120000)==120000
    with pytest.raises(ValueError,match='安全预算'):analysis_chunk_chars(32768,'custom',120000)
    assert context_window_from_metadata({'id':'x','max_context_length':262144})==262144
    assert context_window_from_metadata({'id':'x','capabilities':{'context_window':131072}})==131072
    assert context_window_from_metadata({'id':'x'}) is None


def test_analysis_schema_restricts_and_sanitizes_citations():
    schema=LMStudioProvider._response_format({'seg1','seg2'})
    ids=schema['json_schema']['schema']['properties']['summary']['items']['properties']['source_segment_ids']['items']['enum']
    assert ids==['seg1','seg2']
    raw=MeetingAnalysis(
        summary=[AnalysisItem(content='保留',source_segment_ids=['seg1','missing','seg1'])],
        decisions=[AnalysisItem(content='删除',source_segment_ids=['missing'])])
    result=sanitize_citations(raw,{'seg1','seg2'})
    assert result.summary[0].source_segment_ids==['seg1']
    assert result.decisions==[]


def test_lmstudio_response_accepts_json_code_fence():
    from scripts.lmstudio_analyze import extract_json
    result=extract_json({'choices':[{'message':{'content':'```json\n{"summary": []}\n```'}}]})
    assert result=={'summary':[]}


def test_analysis_json_retry_recovers_from_truncated_response(monkeypatch):
    from scripts import lmstudio_analyze
    sections={'summary':[],'key_points':[],'decisions':[],'action_items':[],'open_questions':[]}
    responses=[
        {'choices':[{'finish_reason':'stop','message':{'content':'{"summary":[{"content":"截断'}}]},
        {'choices':[{'finish_reason':'stop','message':{'content':'说明文字\n'+json.dumps(sections,ensure_ascii=False)}}]},
    ]
    monkeypatch.setattr(lmstudio_analyze,'request_once',lambda *_:responses.pop(0))
    result=lmstudio_analyze.complete_json('http://localhost/v1/chat/completions',{},
        {'messages':[],'max_tokens':4096,'response_format':{'type':'json_object'}})
    assert result==sections


def test_analysis_json_reads_reasoning_field_and_downgrades_format(monkeypatch):
    from scripts import lmstudio_analyze
    sections={'summary':[],'key_points':[],'decisions':[],'action_items':[],'open_questions':[]}
    payloads=[]
    responses=[
        {'choices':[{'finish_reason':'stop','message':{'content':''}}]},
        {'choices':[{'finish_reason':'stop','message':{'content':'','reasoning_content':json.dumps(sections)}}]},
    ]
    def fake_request(_url,_headers,payload):
        payloads.append(payload);return responses.pop(0)
    monkeypatch.setattr(lmstudio_analyze,'request_once',fake_request)
    result=lmstudio_analyze.complete_json('http://localhost/v1/chat/completions',{},
        {'messages':[],'max_tokens':4096,'response_format':{'type':'json_schema','json_schema':{}}})
    assert result==sections
    assert payloads[0]['response_format']['type']=='json_schema'
    assert payloads[1]['response_format']['type']=='json_object'


@pytest.mark.parametrize('malformed_first',[False,True])
def test_interview_minutes_uses_its_own_shape_and_preserves_it_on_retry(malformed_first):
    from app.analysis import LMStudioProvider
    from app.interview import response_schema
    from scripts.lmstudio_analyze import complete_json

    basic=LMStudioProvider._ai_minutes_response_format({'s1'},set())['json_schema']['schema']['properties']['basic_info']
    format_spec=response_schema({'s1'},basic)
    result={'basic_info':{'topic':'面试','meeting_form':'','attendees':[],'purpose':'','source_segment_ids':[]},
            'interview':{'background':[],'qa':[],'competencies':[],'concerns':[],'followups':[],
                         'summary':[{'content':'介绍项目','evidence':[{'segment_id':'s1','quote':'介绍项目'}]}]}}
    requests=[]
    def request(_url,_headers,payload):
        requests.append(payload)
        body={'basic_info':result['basic_info']} if malformed_first and len(requests)==1 else result
        return {'choices':[{'finish_reason':'stop','message':{'content':json.dumps(body)}}]}

    assert complete_json('http://localhost',{}, {'response_format':format_spec,'messages':[]},
                         requester=request)==result
    assert len(requests)==(2 if malformed_first else 1)
    if malformed_first:
        correction=requests[1]['messages'][-1]['content']
        assert '缺少结构化面试纪要' in correction
        assert '"question_evidence"' in correction


def test_llm_config_crud_hides_secret_and_binds_analysis_job(client):
    local={'name':'本机模型','provider_type':'local','base_url':'http://127.0.0.1:1234/v1',
        'model':'qwen-local','api_key':'local-secret','is_default':True,'context_window':262144}
    created=client.post('/api/llm-configs',json=local)
    assert created.status_code==201
    profile=created.json()
    assert profile['has_api_key'] and 'api_key' not in profile
    assert 'local-secret' not in client.get('/api/llm-configs').text
    saved=client.app.state.store.one('SELECT * FROM llm_configs WHERE id=?',(profile['id'],))
    assert saved['api_key']=='local-secret'
    assert saved['context_window']==262144 and profile['analysis_max_chars']==48000

    mid=upload(client);client.app.state.store.save_revision(mid,sample(),'manual',expected=0)
    response=client.post(f'/api/meetings/{mid}/analysis-jobs',json={'profile_id':profile['id']})
    assert response.status_code==201
    job=client.app.state.store.one('SELECT config FROM jobs WHERE id=?',(response.json()['id'],))
    config=json.loads(job['config'])
    assert config['profile_id']==profile['id'] and config['model']=='qwen-local'
    assert config['context_window']==262144 and config['max_chars']==48000
    assert 'local-secret' not in job['config']


def test_llm_config_rejects_unsafe_endpoints(client):
    base={'name':'bad','model':'x','api_key':'secret'}
    assert client.post('/api/llm-configs',json=base|{'provider_type':'local','base_url':'http://192.168.1.5:1234/v1'}).status_code==400
    assert client.post('/api/llm-configs',json=base|{'provider_type':'cloud','base_url':'http://api.example.com/v1'}).status_code==400


def test_minutes_generate_edit_and_export_word(client):
    from app.analysis import save_meeting_analysis
    mid=upload(client);store=client.app.state.store;store.save_revision(mid,sample(),'manual',expected=0)
    analysis=MeetingAnalysis(
        summary=[AnalysisItem(content='讨论交付安排',source_segment_ids=['seg1'])],
        key_points=[AnalysisItem(content='交付时间明确',source_segment_ids=['seg1'])],
        decisions=[AnalysisItem(content='周五交付',source_segment_ids=['seg1'])],
        action_items=[AnalysisItem(content='完成交付',source_segment_ids=['seg1'],owner='发言人 1',due_date='周五')])
    source_id=save_meeting_analysis(store,mid,1,analysis,{'model':'test'})
    generated=client.post(f'/api/meetings/{mid}/minutes',json={'style':'formal'})
    assert generated.status_code==201
    artifact=generated.json();document=artifact['payload']
    assert artifact['provenance']['source_analysis_id']==source_id
    assert document['action_items'][0]['owner']=='发言人 1'
    document['location']='第一会议室';document['title']='项目会议纪要'
    saved=client.put(f'/api/meetings/{mid}/minutes',json={'source_analysis_id':source_id,'document':document})
    assert saved.status_code==201 and saved.json()['provenance']['edited']
    markdown=client.get(f'/api/meetings/{mid}/minutes/export/md?include_citations=true')
    assert markdown.status_code==200 and '第一会议室' in markdown.text and '原文：00:00' in markdown.text
    word=client.get(f'/api/meetings/{mid}/minutes/export/docx?include_citations=true')
    assert word.status_code==200 and word.headers['content-type'].startswith('application/vnd.openxmlformats')
    with zipfile.ZipFile(io.BytesIO(word.content)) as archive:
        xml=archive.read('word/document.xml').decode()
        assert '项目会议纪要' in xml and '完成交付' in xml and '原文依据' in xml
        assert 'w:pgSz w:w="11906" w:h="16838"' in xml
    pdf=client.get(f'/api/meetings/{mid}/minutes/export/pdf?include_citations=true&inline=true')
    assert pdf.status_code==200 and pdf.headers['content-type']=='application/pdf'
    assert pdf.content.startswith(b'%PDF')
    assert pdf.headers['content-disposition'].startswith('inline;')
    assert pdf.headers['cache-control']=='no-store'


def test_minutes_require_current_analysis_and_reject_unknown_citation(client):
    from app.analysis import save_meeting_analysis
    mid=upload(client);store=client.app.state.store;store.save_revision(mid,sample(),'manual',expected=0)
    assert client.post(f'/api/meetings/{mid}/minutes',json={'style':'formal'}).status_code==409
    source_id=save_meeting_analysis(store,mid,1,MeetingAnalysis(summary=[AnalysisItem(content='摘要',source_segment_ids=['seg1'])]),{'model':'test'})
    document=client.post(f'/api/meetings/{mid}/minutes',json={'style':'brief'}).json()['payload']
    document['summary']=[]
    document['overview'][0]['source_segment_ids']=['missing']
    response=client.put(f'/api/meetings/{mid}/minutes',json={'source_analysis_id':source_id,'document':document})
    assert response.status_code==400 and '不存在' in response.text


def test_minutes_styles_have_distinct_structure_and_action_status(client):
    from app.analysis import save_meeting_analysis
    mid=upload(client);store=client.app.state.store;store.save_revision(mid,sample(),'manual',expected=0)
    items=[AnalysisItem(content=f'要点{i}',source_segment_ids=['seg1']) for i in range(5)]
    analysis=MeetingAnalysis(summary=items,key_points=items,decisions=items,action_items=items,open_questions=items)
    save_meeting_analysis(store,mid,1,analysis,{'model':'test'})

    formal=client.post(f'/api/meetings/{mid}/minutes',json={'style':'formal'}).json()['payload']
    brief=client.post(f'/api/meetings/{mid}/minutes',json={'style':'brief'}).json()['payload']
    internal=client.post(f'/api/meetings/{mid}/minutes',json={'style':'internal'}).json()['payload']
    assert formal['conclusions']==[] and len(formal['overview'])==2
    assert brief['conclusions']==[] and len(brief['overview'])==1 and len(brief['decisions'])==3
    assert len(internal['conclusions'])==5
    assert all(item['status']=='待开始' for item in formal['action_items'])

    document=MeetingMinutes.model_validate(formal)
    markdown=minutes_markdown(document,sample())
    assert '## 核心内容' in markdown and '| 决策事项 | 负责人 | 生效/完成时间 |' in markdown
    assert '| 行动项 | 负责人 | 截止时间 | 状态 |' in markdown
    assert '## 讨论要点' not in markdown


def test_builtin_minutes_templates_are_versioned_and_drive_sections(client):
    from app.analysis import save_meeting_analysis
    templates=client.get('/api/minutes-templates')
    assert templates.status_code==200
    values=templates.json()
    assert [item['id'] for item in values]==['general-meeting','project-weekly','customer-interview','online-interview']
    assert all(item['builtin'] and item['version']>=1 for item in values)
    assert next(item for item in values if item['id']=='online-interview')['version']==2

    mid=upload(client);store=client.app.state.store;store.save_revision(mid,sample(),'manual',expected=0)
    item=AnalysisItem(content='项目按计划推进',source_segment_ids=['seg1'])
    source_id=save_meeting_analysis(store,mid,1,MeetingAnalysis(
        summary=[item],key_points=[item],decisions=[item],action_items=[item],open_questions=[item]),{'model':'test'})
    response=client.post(f'/api/meetings/{mid}/minutes',json={'style':'formal','template_id':'project-weekly'})
    assert response.status_code==201
    artifact=response.json();document=artifact['payload']
    assert artifact['provenance']['source_analysis_id']==source_id
    assert artifact['provenance']['template_id']=='project-weekly'
    assert document['template_id']=='project-weekly' and document['template_version']==1
    assert document['template_snapshot']['name']=='项目例会'
    assert document['conclusions'][0]['content']=='项目按计划推进'
    markdown=client.get(f'/api/meetings/{mid}/minutes/export/md').text
    assert '## 项目状态摘要' in markdown
    assert '## 本期工作进展' in markdown
    assert '## 下一步行动' in markdown

    document['template_snapshot']['name']='历史项目模板'
    saved=client.put(f'/api/meetings/{mid}/minutes',json={'source_analysis_id':source_id,'document':document})
    assert saved.status_code==201
    assert saved.json()['payload']['template_snapshot']['name']=='历史项目模板'

    legacy=MeetingMinutes(title='旧版纪要',overview=[MinutesItem(content='旧版内容')])
    assert '## 会议成果' in minutes_markdown(legacy,[])


def test_llm_polish_minutes_keeps_citations_and_rejects_invented_fields(client,monkeypatch):
    from app.analysis import save_meeting_analysis
    class FakePolisher:
        base_url='http://127.0.0.1:1234/v1'
        def resolve_model(self,requested=None):return requested or 'polish-model'
        def polish_minutes(self,model,document,work,run):
            return MeetingAnalysis(
                summary=[AnalysisItem(content='已整理的会议结果',source_segment_ids=['seg1'])],
                decisions=[AnalysisItem(content='已整理的决策',source_segment_ids=['seg1'],owner='虚构负责人',due_date='虚构日期')],
                action_items=[AnalysisItem(content='已整理的行动',source_segment_ids=['seg1'],owner='发言人 1',due_date='周五')])
    monkeypatch.setattr('app.main.LMStudioProvider',FakePolisher)
    mid=upload(client);store=client.app.state.store;store.save_revision(mid,sample(),'manual',expected=0)
    source_id=save_meeting_analysis(store,mid,1,MeetingAnalysis(
        summary=[AnalysisItem(content='原摘要',source_segment_ids=['seg1'])],
        decisions=[AnalysisItem(content='原决策',source_segment_ids=['seg1'])],
        action_items=[AnalysisItem(content='原行动',source_segment_ids=['seg1'],owner='发言人 1',due_date='周五')]),{'model':'test'})
    client.post(f'/api/meetings/{mid}/minutes',json={'style':'formal'})

    response=client.post(f'/api/meetings/{mid}/minutes/polish',json={'model':'polish-model'})
    assert response.status_code==201
    artifact=response.json();document=artifact['payload']
    assert artifact['provenance']['llm_polished'] and artifact['provenance']['source_analysis_id']==source_id
    assert document['overview'][0]['content']=='已整理的会议结果'
    assert document['decisions'][0]['owner'] is None and document['decisions'][0]['due_date'] is None
    assert document['action_items'][0]['owner']=='发言人 1' and document['action_items'][0]['status']=='待开始'
    assert document['action_items'][0]['source_segment_ids']==['seg1']


def test_ai_minutes_are_generated_directly_from_transcript_and_can_be_edited(client,monkeypatch):
    class FakeAIMinutesProvider:
        base_url='http://127.0.0.1:1234/v1'
        def resolve_model(self,requested=None):return requested or 'minutes-model'
        def generate_ai_minutes(self,model,segments,metadata,work,run):
            assert segments[0]['text']=='确定周五交付。'
            assert metadata['title']=='测试会议'
            return AIMinutesResult(
                basic_info=AIMinutesBasicInfo(topic='项目交付会',meeting_form='线上会议',attendees=['发言人 1'],purpose='确认交付安排',source_segment_ids=['seg1']),
                core_content=[AnalysisItem(content='讨论交付安排',source_segment_ids=['seg1'])],
                action_items=[AnalysisItem(content='完成交付',source_segment_ids=['seg1'],owner='发言人 1',due_date='周五')],
                summary=[AnalysisItem(content='交付安排已明确',source_segment_ids=['seg1'])])
    monkeypatch.setattr('app.main.LMStudioProvider',FakeAIMinutesProvider)
    mid=upload(client);store=client.app.state.store;store.save_revision(mid,sample(),'manual',expected=0)

    response=client.post(f'/api/meetings/{mid}/minutes/ai',json={'model':'minutes-model'})
    assert response.status_code==201
    artifact=response.json();document=artifact['payload']
    assert artifact['provenance']['ai_generated'] and artifact['provenance']['source_transcript_revision']==1
    assert artifact['provenance']['generation_mode']=='quick'
    assert 'source_analysis_id' not in artifact['provenance']
    assert document['style']=='ai' and document['meeting_form']=='线上会议'
    assert document['title']=='项目交付会会议纪要' and document['attendees']=='发言人 1'
    assert document['overview'][0]['content']=='讨论交付安排'
    assert document['action_items'][0]['status']=='待开始'
    assert document['conclusions'][0]['content']=='交付安排已明确'
    detail=client.get(f'/api/meetings/{mid}').json()
    assert not any(item['kind']=='meeting_analysis' for item in detail['artifacts'])

    document['purpose']='确认最终交付安排'
    saved=client.put(f'/api/meetings/{mid}/minutes',json={'source_analysis_id':None,'document':document})
    assert saved.status_code==201 and saved.json()['provenance']['ai_generated']


def test_full_ai_minutes_require_and_bind_current_analysis(client,monkeypatch):
    from app.analysis import save_meeting_analysis
    class FakeAIMinutesProvider:
        base_url='http://127.0.0.1:1234/v1'
        def resolve_model(self,requested=None):return requested or 'minutes-model'
        def generate_ai_minutes(self,model,segments,metadata,work,run):
            return AIMinutesResult(
                basic_info=AIMinutesBasicInfo(topic='项目会',attendees=['发言人 1'],source_segment_ids=['seg1']),
                core_content=[AnalysisItem(content='讨论交付',source_segment_ids=['seg1'])],
                summary=[AnalysisItem(content='形成结论',source_segment_ids=['seg1'])])
    monkeypatch.setattr('app.main.LMStudioProvider',FakeAIMinutesProvider)
    mid=upload(client);store=client.app.state.store;store.save_revision(mid,sample(),'manual',expected=0)
    assert client.post(f'/api/meetings/{mid}/minutes/ai',json={'model':'minutes-model','mode':'full'}).status_code==409
    source_id=save_meeting_analysis(store,mid,1,MeetingAnalysis(summary=[AnalysisItem(content='摘要',source_segment_ids=['seg1'])]),{'model':'test'})
    response=client.post(f'/api/meetings/{mid}/minutes/ai',json={'model':'minutes-model','mode':'full'})
    assert response.status_code==201
    provenance=response.json()['provenance']
    assert provenance['generation_mode']=='full' and provenance['source_analysis_id']==source_id


def test_minutes_citations_distinguish_tracks_without_overwriting_confirmed_speaker():
    segments = [
        {'id':'s', 'start':8, 'text':'周五发布', 'speaker':'未分配', 'source_track':'system'},
        {'id':'m', 'start':8, 'text':'明早核对', 'speaker':'未分配', 'source_track':'microphone'},
        {'id':'named', 'start':9, 'text':'我来核对', 'speaker':'小陈', 'speaker_locked':True, 'source_track':'microphone'},
    ]
    document = MeetingMinutes(title='双轨纪要', decisions=[
        MinutesItem(content='确定发布与核对安排', source_segment_ids=['s','m','named']),
    ])
    markdown = minutes_markdown(document, segments, include_citations=True, citation_appendix=True)
    assert '00:08 线上发言' in markdown
    assert '00:08 现场发言' in markdown
    assert '00:09 小陈' in markdown


def test_legacy_model_discovery_uses_non_redirecting_transport(monkeypatch):
    import io
    import urllib.request
    from types import SimpleNamespace
    from app.analysis import LMStudioProvider
    from scripts.lmstudio_analyze import NoRedirect
    handlers = []
    def opener(*args):
        handlers.extend(args)
        return SimpleNamespace(open=lambda req,timeout:io.BytesIO(b'{"data":[{"id":"sample"}]}'))
    monkeypatch.setattr(urllib.request,'build_opener',opener)
    monkeypatch.setenv('LM_API_TOKEN','fixture')
    assert LMStudioProvider().models()==['sample']
    assert any(isinstance(handler,NoRedirect) for handler in handlers)


def test_review_worker_verifies_quotes_and_exports_questions(client,monkeypatch):
    class Local:
        def models(self):return ['sample']
        def analyze_chunk(self,model,segments,work,run):
            return MeetingAnalysis(key_points=[AnalysisItem(content='发布安排', source_segment_ids=['s1','s2'])])
        def decision_review(self,model,sources,work,run):
            assert [s['id'] for s in sources]==['s1','s2']
            finding=dict(issue='评审需要哪些输入？',implication='如果依赖完整回归，需要先明确接口稳定时间。',
                         question='周四要看完整回归还是阶段结果？',evidence=[dict(segment_id='s2',quote='周四再决定')])
            return {'findings':[finding,dict(finding,evidence=[dict(segment_id='s1',quote='周五已获批')])]}
    monkeypatch.setattr('app.worker.LMStudioProvider',Local)
    mid=upload(client)
    store=client.app.state.store
    segments=[dict(id='s1',start=0,end=1,speaker='甲',source_track='system',text='希望周五上线。'),
              dict(id='s2',start=1,end=3,speaker='乙',source_track='microphone',text='周四再决定，先看回归。')]
    store.save_revision(mid,segments,'manual')
    jid=uid()
    store.execute("INSERT INTO jobs(id,meeting_id,state,stage,config,kind) VALUES(?,?,'running','test',?,'analysis')",
                  (jid,mid,encode(dict(revision=1,model='sample',decision_review=True))))
    client.app.state.worker.process(store.one('SELECT * FROM jobs WHERE id=?',(jid,)))
    review=client.get(f'/api/meetings/{mid}/analysis/export/json').json()['analysis']['decision_review']
    assert (review['source_count'],review['total_segments'],review['unverified'])==(2,2,1)
    assert len(review['findings'])==1 and review['findings'][0]['evidence'][0]['segment_id']=='s2'
    markdown=client.get(f'/api/meetings/{mid}/analysis/export/md').text
    assert '周四要看完整回归还是阶段结果' in markdown and '00:01 周四再决定' in markdown
    assert '周五已获批' not in markdown
    aid=store.one("SELECT id FROM artifacts WHERE meeting_id=? AND kind='meeting_analysis'",(mid,))['id']
    endpoint=f'/api/meetings/{mid}/analysis/{aid}/questions/0'
    finding=review['findings'][0]
    for evidence in ([],[{'segment_id':'missing','quote':'周四'}],[{'segment_id':'s2','quote':'未说过的话'}]):
        payload={'decision_review':{'findings':[dict(finding,evidence=evidence)]}}
        store.execute('UPDATE artifacts SET payload=? WHERE id=?',(encode(payload),aid))
        assert client.post(endpoint).status_code==409
        assert client.get(f'/api/meetings/{mid}').json()['notes']==[]
    store.execute('UPDATE artifacts SET payload=? WHERE id=?',(encode({'decision_review':review}),aid))
    assert client.post(endpoint).json()==client.post(endpoint).json()
    notes=client.get(f'/api/meetings/{mid}').json()['notes']
    assert len(notes)==1 and notes[0]['raw_text']==review['findings'][0]['question']
    assert notes[0]['note_scope']=='personal' and notes[0]['captured_at']==1
    store.save_revision(mid,segments,'manual')
    assert client.post(endpoint).status_code==409


def test_review_can_be_empty_and_selects_closing_statement_under_budget():
    from app.decision_review import select_sources,verify_review
    segments=[dict(id=f's{i}',text='议题讨论'*15) for i in range(20)]
    picked=select_sources(segments,MeetingAnalysis(),220)
    assert 0<len(picked)<20 and picked[-1]['id']=='s19'
    assert verify_review({'findings':[]},picked)=={'findings':[],'unverified':0}


@pytest.mark.parametrize('kind,model,reasoning_off', [
    ('legacy', 'qwen-fixture', True), ('local', 'Qwen-fixture', True),
    ('local', 'other-model', False), ('cloud', 'qwen-fixture', False),
])
def test_map_and_reduce_pass_local_qwen_reasoning_control(tmp_path, kind, model, reasoning_off):
    from pathlib import Path
    from app.analysis import OpenAICompatibleProvider

    provider = LMStudioProvider() if kind == 'legacy' else OpenAICompatibleProvider({
        'provider_type': kind, 'api_key': 'fixture',
        'base_url': 'https://example.com/v1' if kind == 'cloud' else 'http://localhost:1234/v1',
    })
    def run(args, env=None):
        env = env or {}
        assert env.get('MEETING_LMSTUDIO_REASONING_OFF') == ('1' if reasoning_off else '0')
        if kind != 'legacy':
            assert env['MEETING_LLM_API_KEY'] == 'fixture'
        Path(args[-1]).write_text(MeetingAnalysis().model_dump_json())

    chunk = provider.analyze_chunk(model, sample(), tmp_path/'map', run)
    provider.reduce(model, [chunk], tmp_path/'reduce', run)
