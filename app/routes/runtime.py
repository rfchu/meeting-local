"""Runtime HTTP routes; shared services are supplied by the composition root."""
import json, os, shutil, sqlite3
from pathlib import Path
from typing import Literal
from fastapi import HTTPException, Query, Request, Response
from starlette.concurrency import run_in_threadpool
from ..chinese_record import LiveTranslationProfileChanged, TranslationInput, live_source, translate_live_segment
from ..llm_reasoning import reasoning_mode
from ..resources import ResourceBusy
from ..db import uid
from .. import companion, workspace_readiness
from ..host_bridge import identity as host_identity, maintenance_busy, workspace_proof
from ..release_readiness import source_digest, frontend_delivery, inspect_bundle
from ..native_capture import HELPER
from ..providers import WhisperCpp, engine_catalog, LocalDiarization, LocalPunctuation
from ..analysis import OpenAICompatibleProvider, validate_llm_endpoint, public_llm_config, analysis_chunk_chars
from ..http_schemas import LLMConfigInput
from ..application_services import ApplicationServices

def ensure_reasoning_column(db):
    if 'reasoning_mode' not in {row['name'] for row in db.execute('PRAGMA table_info(llm_configs)')}:
        db.execute('ALTER TABLE llm_configs ADD COLUMN reasoning_mode TEXT')


def register_routes(app,services:ApplicationServices):
    llm_config=services.configurations.get
    checked_config=services.configurations.checked
    lifecycle=services.lifecycle
    minutes_template=services.meetings.minutes_template
    store=services.store
    LMStudioProvider=services.providers.llm

    loaded_backend = source_digest(Path(__file__).resolve().parents[2])

    def proof(request, purpose):
        return workspace_proof(app.state.workspace_key, purpose, request.headers.get('x-tingji-challenge', ''))

    @app.get('/api/runtime/workspace')
    def workspace_status():
        return workspace_readiness.inspect(app.state.paths)

    @app.get('/api/runtime/host')
    def host_connection(request: Request):
        return host_identity(app.state.paths) | proof(request, 'host')

    @app.get('/api/runtime/companion')
    async def companion_status(request: Request, mode:Literal['status','original','bilingual','highlights']='status',
                               rid:str|None=Query(default=None,pattern=r'^[0-9a-f]{32}$'),
                               follow:str|None=Query(default=None,pattern=r'^[0-9a-f]{32}$'),
                               after:int|None=Query(default=None,ge=0)):
        if mode in ('original', 'bilingual') and follow and after is not None and (not rid or rid == follow):
            await services.live_sessions.wait_for_change(follow, after)
        view = await run_in_threadpool(companion.snapshot, services, mode, rid)
        return {'host':host_identity(app.state.paths),'snapshot':view} | proof(request, 'companion')

    @app.post('/api/runtime/companion/translation', status_code=204)
    def companion_translation(rid:str=Query(pattern=r'^[0-9a-f]{32}$'),
                              aid:str=Query(pattern=r'^[0-9a-f]{32}$'),
                              index:int=Query(ge=0),
                              profile_id:str=Query(min_length=1,max_length=100)):
        def read_source():
            return live_source(services, rid, aid, index)

        try:
            if services.recording_runtime.read(rid)['phase'] not in ('recording', 'paused'):
                raise HTTPException(409, '当前录音已结束')
            source, _ = read_source()
            body = TranslationInput(profile_id=profile_id, expected_text=source['text'])
            translate_live_segment(services, rid, aid, index, body)
        except FileNotFoundError as error:
            raise HTTPException(404, '录音会话不存在') from error
        except (ResourceBusy, LiveTranslationProfileChanged) as error:
            raise HTTPException(429, '本地模型忙碌') from error
        except (ValueError, RuntimeError, OSError, TypeError) as error:
            raise HTTPException(503, '本地翻译暂不可用，原文已保留') from error
        return Response(status_code=204)

    @app.get('/api/runtime/host-diagnostics')
    def host_diagnostics():
        paths = app.state.paths
        root = paths.repository
        try:
            busy = maintenance_busy(paths.data)
        except (OSError, ValueError, sqlite3.Error):
            busy = None
        capture = inspect_bundle(HELPER.parents[2], 'capture', root)
        return {'host': host_identity(paths), 'running_backend': loaded_backend,
                'disk_backend': source_digest(root), 'frontend': frontend_delivery(root),
                'capture': capture, 'busy': busy}

    @app.get('/api/runtime/service')
    def service_identity(request: Request):
        return {'pid':os.getpid(),'instance_id':os.getenv('TINGJI_INSTANCE_ID'),
                'mode':os.getenv('TINGJI_SERVICE_MODE','foreground'),'journal_available':lifecycle.available} | proof(request, 'service')


    @app.get('/api/runtime/lifecycle')
    def service_lifecycle():return {'available':lifecycle.available,'events':lifecycle.events(),'mode':os.getenv('TINGJI_SERVICE_MODE','foreground')}


    @app.get('/api/status')
    def status():
        engine=WhisperCpp(); diar=LocalDiarization()
        profiles=[public_llm_config(row) for row in store.all('SELECT * FROM llm_configs ORDER BY is_default DESC,created,rowid')]
        if profiles:
            default=next((row for row in profiles if row['is_default']),profiles[0])
            analysis={'ready':True,'models':[row['model'] for row in profiles],'error':'','base_url':default['base_url'],'profiles':profiles,'default_profile_id':default['id']}
        else:
            try:analysis=LMStudioProvider().status()
            except ValueError as error:analysis={'ready':False,'models':[],'error':str(error),'base_url':''}
            analysis.update(profiles=[],default_profile_id=None)
        return {'engines':engine_catalog(),'default_engine':'whisper','engine_ready':engine.ready(),'engine':'whisper.cpp / Metal','model':Path(engine.model).name,'diarization_ready':diar.ready(),'punctuation_ready':LocalPunctuation().ready(),'ffmpeg_ready':bool(shutil.which('ffmpeg')),'data_dir':str(store.root),'offline':True,'analysis':analysis,'qa_ready':True,'meeting_flow_ready':True,'auto_minutes_ready':True}


    @app.get('/api/minutes-templates')
    def list_minutes_templates():
        return [json.loads(row['definition']) for row in store.all(
            "SELECT definition FROM minutes_templates WHERE status='active' ORDER BY builtin DESC,rowid")]


    @app.get('/api/minutes-templates/{template_id}')
    def get_minutes_template(template_id:str):
        return minutes_template(template_id).model_dump()


    @app.get('/api/llm-configs')
    def list_llm_configs():
        return [public_llm_config(row) for row in store.all('SELECT * FROM llm_configs ORDER BY is_default DESC,created,rowid')]


    @app.post('/api/llm-configs/test')
    def test_llm_config(body:LLMConfigInput):
        try:base_url=validate_llm_endpoint(body.provider_type,body.base_url)
        except ValueError as error:raise HTTPException(400,str(error))
        old=llm_config(body.config_id) if body.config_id else None
        same_destination=old and old['provider_type']==body.provider_type and old['base_url']==base_url
        api_key='' if body.clear_api_key else ((body.api_key or '').strip() or (old['api_key'] if same_destination else ''))
        if body.provider_type=='cloud' and not api_key:raise HTTPException(400,'云端模型需要 API Key')
        profile={'provider_type':body.provider_type,'base_url':base_url,'model':body.model.strip(),'api_key':api_key}
        provider=OpenAICompatibleProvider(profile);result=provider.status()
        if not result['ready']:raise HTTPException(409,result['error'])
        detected=provider.model_context_window(body.model.strip()) if body.model.strip() in result['models'] else None
        effective=detected or body.context_window
        try:max_chars=analysis_chunk_chars(effective,body.analysis_chunk_mode,body.analysis_chunk_chars)
        except ValueError as error:raise HTTPException(400,str(error))
        return {'ok':True,'models':result['models'],'model_available':body.model.strip() in result['models'],
            'detected_context_window':detected,'effective_context_window':effective,'analysis_max_chars':max_chars}


    @app.post('/api/llm-configs/{cid}/test')
    def test_saved_llm_config(cid:str):
        profile=llm_config(cid);provider=OpenAICompatibleProvider(profile);result=provider.status()
        if not result['ready']:raise HTTPException(409,result['error'])
        detected=provider.model_context_window(profile['model']) if profile['model'] in result['models'] else None
        effective=detected or profile['context_window']
        max_chars=analysis_chunk_chars(effective,profile['analysis_chunk_mode'],profile['analysis_chunk_chars'])
        return {'ok':True,'models':result['models'],'model_available':profile['model'] in result['models'],
            'detected_context_window':detected,'effective_context_window':effective,'analysis_max_chars':max_chars}


    @app.post('/api/llm-configs',status_code=201)
    def create_llm_config(body:LLMConfigInput):
        base_url,api_key,context_window=checked_config(body);cid=uid()
        with store.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            make_default=body.is_default or not db.execute('SELECT 1 FROM llm_configs LIMIT 1').fetchone()
            if make_default:db.execute('UPDATE llm_configs SET is_default=0')
            ensure_reasoning_column(db)
            db.execute('INSERT INTO llm_configs(id,name,provider_type,base_url,model,api_key,is_default,context_window,analysis_chunk_mode,analysis_chunk_chars,reasoning_mode) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
                (cid,body.name.strip(),body.provider_type,base_url,body.model.strip(),api_key,int(make_default),context_window,body.analysis_chunk_mode,body.analysis_chunk_chars,body.reasoning_mode))
        return public_llm_config(llm_config(cid))


    @app.put('/api/llm-configs/{cid}')
    def update_llm_config(cid:str,body:LLMConfigInput):
        old=llm_config(cid)
        mode = body.reasoning_mode if 'reasoning_mode' in body.model_fields_set else old.get('reasoning_mode')
        if body.provider_type != 'local':
            mode = None
        previous_mode = reasoning_mode(old, old['model'])
        next_mode = reasoning_mode({'provider_type':body.provider_type, 'reasoning_mode':mode}, body.model)
        changed=(next_mode != previous_mode or body.provider_type!=old['provider_type'] or body.base_url.rstrip('/')!=old['base_url'].rstrip('/') or body.model.strip()!=old['model'] or
            body.context_window!=old['context_window'] or body.analysis_chunk_mode!=old['analysis_chunk_mode'] or body.analysis_chunk_chars!=old['analysis_chunk_chars'] or
            body.clear_api_key or bool(body.api_key and body.api_key.strip()!=old['api_key']))
        if changed:
            for job in store.all("SELECT config FROM jobs WHERE state IN ('queued','running')"):
                if json.loads(job['config']).get('profile_id')==cid:raise HTTPException(409,'此模型正被任务使用，请在任务完成后修改连接或推理参数；功能默认方案仍可独立调整')
        try:base_url=validate_llm_endpoint(body.provider_type,body.base_url)
        except ValueError as error:raise HTTPException(400,str(error))
        same_destination=old['provider_type']==body.provider_type and old['base_url']==base_url
        api_key='' if body.clear_api_key else ((body.api_key or '').strip() or (old['api_key'] if same_destination else ''))
        if body.provider_type=='cloud' and not api_key:raise HTTPException(400,'云端模型需要 API Key')
        try:analysis_chunk_chars(body.context_window,body.analysis_chunk_mode,body.analysis_chunk_chars)
        except ValueError as error:raise HTTPException(400,str(error))
        with store.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            if body.is_default:db.execute('UPDATE llm_configs SET is_default=0')
            ensure_reasoning_column(db)
            db.execute('UPDATE llm_configs SET name=?,provider_type=?,base_url=?,model=?,api_key=?,is_default=?,context_window=?,analysis_chunk_mode=?,analysis_chunk_chars=?,reasoning_mode=?,updated=CURRENT_TIMESTAMP WHERE id=?',
                (body.name.strip(),body.provider_type,base_url,body.model.strip(),api_key,int(body.is_default or old['is_default']),body.context_window,body.analysis_chunk_mode,body.analysis_chunk_chars,mode,cid))
        return public_llm_config(llm_config(cid))


    @app.delete('/api/llm-configs/{cid}')
    def delete_llm_config(cid:str):
        old=llm_config(cid)
        for job in store.all("SELECT config FROM jobs WHERE state IN ('queued','running')"):
            if json.loads(job['config']).get('profile_id')==cid:raise HTTPException(409,'该配置正在被分析任务使用')
        with store.connect() as db:
            db.execute('BEGIN IMMEDIATE');db.execute('DELETE FROM llm_configs WHERE id=?',(cid,))
            if old['is_default']:
                replacement=db.execute('SELECT id FROM llm_configs ORDER BY created,rowid LIMIT 1').fetchone()
                if replacement:db.execute('UPDATE llm_configs SET is_default=1 WHERE id=?',(replacement['id'],))
        return {'ok':True}
