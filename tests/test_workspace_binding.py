"""E3 optional native cookie binds every request before route side effects."""
import json
import pytest
from fastapi.testclient import TestClient
from app.main import create_app
from app.host_bridge import workspace_binding

@pytest.fixture
def pair(tmp_path):
    left=create_app(tmp_path/'left',start_worker=False);right=create_app(tmp_path/'right',start_worker=False)
    with TestClient(left) as a,TestClient(right) as b:yield left,right,a,b

def test_legacy_browser_contract_is_unchanged(pair):
    _,_,a,_=pair
    assert a.get('/api/runtime/host').status_code==200
    assert 'permissions-policy' not in a.get('/').headers
    for entry in ('/', '/index.html'):
        assert a.get(entry).headers['cache-control'] == 'no-store'


def test_matching_binding_and_permission_policy(pair):
    left,_,a,_=pair;a.cookies.set('tingji_workspace_binding',workspace_binding(left.state.paths))
    assert a.get('/api/meetings').status_code==200
    assert 'microphone=()' in a.get('/').headers['permissions-policy']

@pytest.mark.parametrize('path',['/','/index.html','/api/meetings','/api/runtime/host','/assets/missing.js'])
def test_mismatched_binding_blocks_all_routes(pair,path):
    left,_,_,b=pair;b.cookies.set('tingji_workspace_binding',workspace_binding(left.state.paths))
    response=b.get(path);assert response.status_code==409 and response.json()['detail']['code']=='workspace_mismatch'


def test_wrong_workspace_write_is_rejected_before_mutation(pair):
    left,right,_,b=pair;b.cookies.set('tingji_workspace_binding',workspace_binding(left.state.paths))
    assert b.put('/api/meeting-preparation',json={'title':'must not write'}).status_code==409
    assert not right.state.store.one('SELECT * FROM meeting_preparation')


def test_empty_or_forged_cookie_cannot_fall_back_to_legacy(pair):
    _,_,a,_=pair
    for value in ('','forged','0'*64):
        a.cookies.set('tingji_workspace_binding',value)
        assert a.get('/api/meetings').status_code==409


def test_binding_changes_with_project_and_data_not_backup_path(tmp_path):
    from app.paths import RuntimePaths
    a=RuntimePaths(tmp_path/'repo',tmp_path/'data',tmp_path/'backup')
    assert workspace_binding(a)!=workspace_binding(RuntimePaths(a.repository,tmp_path/'other',a.backups))
    assert workspace_binding(a)!=workspace_binding(RuntimePaths(tmp_path/'other',a.data,a.backups))
    assert workspace_binding(a)==workspace_binding(RuntimePaths(a.repository,a.data,tmp_path/'elsewhere'))


def test_portable_requires_private_authorization_before_workbench_and_companion_writes(tmp_path, monkeypatch):
    import hmac
    monkeypatch.setenv('TINGJI_PORTABLE_SERVICE', '1')
    secret = bytes(range(32))
    keyfile = tmp_path/'workspace.key'
    keyfile.write_bytes(secret)
    keyfile.chmod(0o600)
    app = create_app(tmp_path/'data', start_worker=False)
    with TestClient(app) as client:
        challenge = 'a'*32
        host = client.get('/api/runtime/host', headers={'X-Tingji-Challenge': challenge})
        assert host.json()['proof'] == hmac.digest(secret, b'host:'+challenge.encode(), 'sha256').hex()
        write = '/api/meeting-preparation'
        translation = '/api/runtime/companion/translation'
        for token in (None, workspace_binding(app.state.paths), '0'*64):
            headers = {'X-Tingji-Authorization': token} if token is not None else {}
            assert client.put(write, json={'title': 'unauthorized'}, headers=headers).status_code == 403
            assert client.post(translation, headers=headers).status_code == 403
            assert client.post('/api/native-capture', json={}, headers=headers).status_code == 403
            assert client.get('/api/runtime/companion', headers=headers).status_code == 403
        assert not app.state.store.one('SELECT * FROM meeting_preparation')
        token = hmac.digest(secret, ('request:'+workspace_binding(app.state.paths)).encode(), 'sha256').hex()
        client.cookies.set('tingji_workspace_authorization', token)
        assert client.put(write, json={'title': 'authorized'}).status_code == 200
        client.cookies.clear()
        headers = {'X-Tingji-Authorization': token, 'X-Tingji-Challenge': challenge}
        companion = client.get('/api/runtime/companion', headers=headers)
        assert companion.status_code == 200
        assert companion.json()['proof'] == hmac.digest(secret, b'companion:'+challenge.encode(), 'sha256').hex()
        assert client.post(translation, headers=headers).status_code == 422


def test_browser_ticket_grants_meeting_access_without_recording_control(tmp_path, monkeypatch):
    from app.host_bridge import workspace_mac

    monkeypatch.setenv('TINGJI_PORTABLE_SERVICE', '1')
    secret = b'b' * 32
    keyfile = tmp_path / 'workspace.key'
    keyfile.write_bytes(secret)
    keyfile.chmod(0o600)
    app = create_app(tmp_path / 'data', start_worker=False)
    landing = '/_tingji/browser'
    with TestClient(app, base_url='http://127.0.0.1:18876') as browser:
        assert browser.get('/').status_code == 403
        assert browser.post(landing).status_code == 403
        native = {'X-Tingji-Authorization': workspace_mac(secret, 'request:' + workspace_binding(app.state.paths))}
        code = browser.post(landing, headers=native).json()['code']
        page = browser.get(landing)
        assert page.status_code == 200 and code not in page.text
        redemption = {'Origin': 'http://127.0.0.1:18876', 'X-Tingji-Browser-Code': code}
        assert browser.post(landing, headers={**redemption, 'Origin': 'https://other.example'}).status_code == 403
        response = browser.post(landing, headers=redemption)
        assert response.status_code == 200 and 'HttpOnly' in response.headers['set-cookie']
        assert browser.post(landing, headers=redemption).status_code == 403
        assert browser.get('/api/runtime/workspace-mode').json() == {'mode': 'browser'}
        assert browser.get('/').status_code == 200
        assert browser.get('/api/meetings').status_code == 200
        for path in ('/api/native-capture', '/api/recordings', '/api/recordings/test/commands', '/api/capture-tests'):
            assert browser.post(path, headers={'Origin': redemption['Origin']}, json={}).status_code == 403
        assert browser.post('/api/meetings', headers={'Origin': redemption['Origin']}).status_code == 422
        assert browser.post('/api/meetings').status_code == 403
        assert browser.get('/api/runtime/workspace-mode', headers=native).status_code == 200
        from app.minutes import MeetingMinutes
        mid = 'a' * 32
        store = app.state.store
        store.execute('INSERT INTO meetings(id,title,filename) VALUES(?,?,?)',(mid,'sample','sample.wav'))
        store.execute('INSERT INTO artifacts(id,meeting_id,revision,kind,payload,provenance) VALUES(?,?,0,?,?,?)',
                      ('draft',mid,'meeting_minutes',MeetingMinutes(title='sample').model_dump_json(),'{}'))
        path = f'/api/meetings/{mid}/minutes/export/pdf?artifact_id=draft'
        pdf = browser.get(path + '&inline=true')
        assert pdf.status_code == 200 and pdf.content.startswith(b'%PDF')
        assert pdf.headers['x-frame-options'] == 'SAMEORIGIN'
        assert pdf.headers['content-security-policy'] == "frame-ancestors 'self'"
        assert browser.get(path).headers['x-frame-options'] == 'DENY'
        assert browser.get('/api/meetings').headers['x-frame-options'] == 'DENY'


def test_detail_poll_skips_decoration_and_observes_cross_client_write(pair):
    app,_,client,_=pair
    mid='c'*32
    store=app.state.store
    store.execute('INSERT INTO meetings(id,title,filename) VALUES(?,?,?)',(mid,'first','sample.wav'))
    path='/api/meetings/'+mid
    initial=client.get(path,params={'poll_token':''}).json()
    token=initial['poll_token']
    assert initial['title']=='first'
    assert client.get(path,params={'poll_token':token}).json()=={'unchanged':True}
    store.execute("UPDATE meetings SET title='second' WHERE id=?",(mid,))
    updated=client.get(path,params={'poll_token':token}).json()
    assert updated['title']=='second' and updated['poll_token']!=token


def test_library_compact_jobs_preserve_latest_order(pair):
    app,_,client,_=pair
    mid='d'*32
    store=app.state.store
    store.execute("INSERT INTO meetings(id,title,filename) VALUES(?,?,?)",(mid,'sample','sample.wav'))
    for jid,state in (('one','completed'),('two','running')):
        store.execute('INSERT INTO jobs(id,meeting_id,state,created,config) VALUES(?,?,?,?,?)',(jid,mid,state,'2026-11-01','{}'))
    assert client.get('/api/meetings?compact=true').json()[0]['job']=={'meeting_id':mid,'state':'running'}
    assert client.get('/api/meetings').json()[0]['job']['id']=='two'
