"""Send an authenticated request to a configured OpenAI-compatible server."""
import argparse,json,os,urllib.error,urllib.request
from pathlib import Path
from urllib.parse import urlparse

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self,*args,**kwargs):raise RuntimeError('模型接口不允许重定向，请确认配置的最终服务地址')

def request_once(url,headers,payload,timeout=600):
    request=urllib.request.Request(url,data=json.dumps(payload).encode(),headers=headers,method='POST')
    with urllib.request.build_opener(NoRedirect()).open(request,timeout=timeout) as response:return json.load(response)

def message_candidates(payload):
    choices=payload.get('choices') or []
    if not choices:raise RuntimeError('LM Studio 没有返回候选结果')
    message=choices[0].get('message',{})
    result=[]
    for key in ('content','reasoning_content','reasoning'):
        content=message.get(key,'') or ''
        if isinstance(content,list):content=''.join(x.get('text','') for x in content if isinstance(x,dict))
        if isinstance(content,str) and content.strip():result.append((key,content.strip()))
    return result

def extract_json(payload, *, strict=True):
    errors=[]
    for _,content in message_candidates(payload):
        if content.startswith('```'):
            content=content.partition('\n')[2].rsplit('```',1)[0].strip()
        try:return json.loads(content,strict=strict)
        except json.JSONDecodeError as original:
            errors.append(original)
            # Some reasoning models add prose or thinking before an otherwise valid object.
            decoder=json.JSONDecoder(strict=strict)
            for index,char in enumerate(content):
                if char!='{':continue
                try:value,end=decoder.raw_decode(content,index)
                except json.JSONDecodeError:continue
                if not content[end:].strip().strip('`'):return value
    if errors:raise errors[0]
    raise json.JSONDecodeError('模型返回内容为空','',0)

def validate_minutes_shape(result, schema):
    basic_info = result.get('basic_info') if isinstance(result, dict) else None
    if not isinstance(basic_info, dict) or not isinstance(basic_info.get('topic'), str) or not basic_info['topic'].strip():
        raise ValueError('缺少会议基本信息（basic_info.topic）')

    basic_properties = schema.get('properties', {}).get('basic_info', {}).get('properties', {})
    source_enum = basic_properties.get('source_segment_ids', {}).get('items', {}).get('enum')
    valid_ids = set(source_enum) if source_enum is not None else None

    def check_sources(item, path, required=True):
        ids = item.get('source_segment_ids', [] if not required else None)
        if not isinstance(ids, list) or (required and not ids) or any(not isinstance(sid, str) or not sid.strip() for sid in ids):
            raise ValueError(f'{path} 缺少有效的原文引用（source_segment_ids）')
        if valid_ids is not None and not valid_ids.issuperset(ids):
            raise ValueError(f'{path} 引用了不存在的原文片段（source_segment_ids）')

    check_sources(basic_info, 'basic_info', required=False)
    required = {'core_content', 'action_items', 'summary'} | set(schema.get('required', []))
    for name in ('core_content', 'action_items', 'summary', 'overview', 'decisions', 'open_questions'):
        if name not in result and name not in required:
            continue
        items = result.get(name)
        if not isinstance(items, list):
            raise ValueError(f'纪要缺少数组栏目 {name}')
        for index, item in enumerate(items, 1):
            path = f'{name}[{index}]'
            if not isinstance(item, dict) or not isinstance(item.get('content'), str) or not item['content'].strip():
                raise ValueError(f'{path} 缺少条目内容（content）')
            check_sources(item, path)
    return result


def validate_shape(result,schema_name='meeting_analysis',schema=None):
    if schema_name=='decision_review':
        findings=result.get('findings') if isinstance(result,dict) else None
        if not isinstance(findings,list) or len(findings)>3:raise ValueError('复盘发现结构不完整')
        for item in findings:
            if not isinstance(item,dict) or not all(isinstance(item.get(k),str) and item[k].strip() for k in ('issue','implication','question')):
                raise ValueError('复盘条目缺少问题、影响或追问')
            refs=item.get('evidence')
            if not isinstance(refs,list) or not 1<=len(refs)<=4 or any(not isinstance(r,dict) or not all(isinstance(r.get(k),str) and r[k].strip() for k in ('segment_id','quote')) for r in refs):
                raise ValueError('复盘条目缺少原话依据')
        return result
    if schema_name=='meeting_overview':
        if not isinstance(result,dict) or not isinstance(result.get('items'),list):raise ValueError('缺少会中概览条目')
        return result
    if schema_name=='meeting_terms':
        if not isinstance(result,dict) or not isinstance(result.get('terms'),list):raise ValueError('缺少术语候选列表')
        return result
    if schema_name=='retrieval_answer':
        if not isinstance(result,dict) or result.get('status') not in ('answered','insufficient') or not isinstance(result.get('claims'),list):
            raise ValueError('引用问答结构不完整')
        return result
    if schema_name=='speaker_review':
        if not isinstance(result,dict) or not isinstance(result.get('suggestions'),list):
            raise ValueError('缺少发言人建议列表')
        return result
    if schema_name=='interview_minutes':
        basic_info=result.get('basic_info') if isinstance(result,dict) else None
        if not isinstance(basic_info,dict) or not isinstance(basic_info.get('topic'),str) or not basic_info['topic'].strip():
            raise ValueError('面试纪要缺少会议主题（basic_info.topic）')
        interview=result.get('interview')
        if not isinstance(interview,dict):
            raise ValueError('缺少结构化面试纪要（interview）')
        for name in ('background','qa','competencies','concerns','followups','summary'):
            if not isinstance(interview.get(name),list):
                raise ValueError(f'面试纪要缺少数组栏目（interview.{name}）')
        return result
    if schema_name=='ai_meeting_minutes':
        return validate_minutes_shape(result,schema or {})
    if schema_name=='note_expansion':
        if not isinstance(result,dict) or result.get('status') not in ('supported','insufficient') or not isinstance(result.get('text'),str) or not isinstance(result.get('reason'),str) or not isinstance(result.get('evidence'),list):
            raise ValueError('简记扩写结构不完整')
        return result
    sections=('summary','key_points','decisions','action_items','open_questions')
    if not isinstance(result,dict) or any(not isinstance(result.get(name),list) for name in sections):
        raise ValueError('缺少必需的分析栏目')
    for name in sections:
        for item in result[name]:
            if not isinstance(item,dict) or not isinstance(item.get('content'),str) or not item.get('content').strip():
                raise ValueError('分析条目缺少 content')
            if not isinstance(item.get('source_segment_ids'),list) or not item['source_segment_ids']:
                raise ValueError('分析条目缺少原文引用')
    return result

def request_compatible(url,headers,payload):
    variants=[payload]
    if payload.get('response_format',{}).get('type')=='json_schema':
        simple=dict(payload);simple['response_format']={'type':'json_object'};variants.append(simple)
    plain=dict(payload);plain.pop('response_format',None);variants.append(plain)
    last=None
    for variant in variants:
        try:return request_once(url,headers,variant)
        except urllib.error.HTTPError as error:
            last=error
            if error.code!=400:raise
    raise last


def minutes_format_example(schema):
    item = {'content': '一条有原文依据的内容', 'source_segment_ids': ['原文片段 id'],
            'owner': None, 'due_date': None}
    example = {'basic_info': {'topic': '会议主题', 'meeting_form': '', 'attendees': [],
                              'purpose': '', 'source_segment_ids': []}}
    example.update({name: [item] for name in schema['required'] if name != 'basic_info'})
    return ('\n只输出一个 JSON 对象，使用如下固定字段名和层级。示例值只说明格式，不得照抄。'
            '没有原文依据的条目直接省略，空栏目返回 []。逐条填写 source_segment_ids，'
            '必须使用上面文字稿的实际 id，不要改成其他字段或写成时间戳。\n'
            + json.dumps(example, ensure_ascii=False, separators=(',', ':')))


def native_minutes_requester(request_fn=None, fallback=None):
    """Native LM Studio can disable reasoning; unsupported servers retain compatibility."""
    request_fn=request_fn or request_once
    fallback=fallback or request_compatible
    supported=True
    def request(url,headers,payload):
        nonlocal supported
        if supported:
            root=url.removesuffix('/chat/completions').removesuffix('/v1')
            system='\n'.join(m['content'] for m in payload['messages'] if m['role']=='system')
            input_text='\n'.join(m['content'] for m in payload['messages'] if m['role']!='system')
            schema_spec=payload.get('response_format',{}).get('json_schema',{})
            schema=schema_spec.get('schema')
            if schema_spec.get('name')=='ai_meeting_minutes' and schema:
                # The native endpoint treats the schema as prompt text. Avoid repeating all source IDs per section.
                example=minutes_format_example(schema)
                system+=example
                input_text+=example
            elif schema:system+='\n只返回满足以下结构的完整 JSON：'+json.dumps(schema,ensure_ascii=False)
            native={'model':payload['model'],'system_prompt':system,
                    'input':input_text,
                    'temperature':payload.get('temperature',0),'max_output_tokens':payload.get('max_tokens',12288),
                    'reasoning':'off','store':False,'integrations':[]}
            try:response=request_fn(root+'/api/v1/chat',headers,native)
            except urllib.error.HTTPError as error:
                if error.code not in (400,404,405,422):raise
                supported=False
            else:
                content='\n'.join(item.get('content','') for item in response.get('output',[]) if item.get('type')=='message')
                return {'choices':[{'finish_reason':'stop','message':{'content':content}}]}
        return fallback(url,headers,payload)
    return request


def complete_json(url,headers,payload,attempts=3,requester=None,*,last_requester=None):
    current=dict(payload);diagnostics=[]
    schema_spec=payload.get('response_format',{}).get('json_schema',{})
    schema_name=schema_spec.get('name','meeting_analysis')
    for attempt in range(attempts):
        send = last_requester if attempt and attempt == attempts-1 and last_requester else requester
        response=(send or request_compatible)(url,headers,current)
        choice=(response.get('choices') or [{}])[0]
        candidates=message_candidates(response)
        try:return validate_shape(extract_json(response),schema_name,schema_spec.get('schema'))
        except (json.JSONDecodeError,ValueError) as error:
            diagnostics.append({'attempt':attempt+1,'finish_reason':choice.get('finish_reason'),
                'fields':{key:len(value) for key,value in candidates},
                'error':error.msg if isinstance(error,json.JSONDecodeError) else str(error)})
            if attempt+1>=attempts:break
            current=dict(current);current['temperature']=0;current['max_tokens']=int(payload.get('max_tokens',2048)) if schema_name in ('retrieval_answer','meeting_terms','meeting_overview') else min(16384,max(8192,int(current.get('max_tokens',4096))*2))
            if schema_name!='ai_meeting_minutes':
                response_type=current.get('response_format',{}).get('type')
                if response_type=='json_schema':current['response_format']={'type':'json_object'}
                elif response_type=='json_object':current.pop('response_format',None)
            correction='/no_think\n上一份输出未通过校验：'+diagnostics[-1]['error']+'。请重新生成完整 JSON；不要解释，不要使用 Markdown。'
            if schema_name=='ai_meeting_minutes':
                correction+='\n顶层必须包含带 topic 的 basic_info 和所有要求的数组栏目。每条正文使用 content 和非空 source_segment_ids，引用只能填写文字稿中确实支持该条的 id。没有依据的条目请省略，空栏目返回 []。'
            if schema_name=='interview_minutes' and schema_spec.get('schema'):
                correction+='\n请保留面试纪要结构，无依据的栏目返回空数组：'+json.dumps(schema_spec['schema'],ensure_ascii=False)
            current['messages']=[*payload.get('messages',[]),{'role':'user','content':correction}]
    raise RuntimeError('模型连续返回不完整或不符合结构的 JSON：'+json.dumps(diagnostics,ensure_ascii=False))

def main():
    parser=argparse.ArgumentParser()
    parser.add_argument('--base-url',required=True);parser.add_argument('--request',required=True);parser.add_argument('--output',required=True)
    args=parser.parse_args();parsed=urlparse(args.base_url)
    local=parsed.hostname in ('127.0.0.1','localhost','::1')
    if not ((parsed.scheme=='http' and local) or parsed.scheme=='https'):
        raise RuntimeError('模型地址必须是本机 HTTP 或云端 HTTPS')
    token=os.getenv('MEETING_LLM_API_KEY',os.getenv('LM_API_TOKEN',''))
    headers={'Content-Type':'application/json'}
    if token:headers['Authorization']='Bearer '+token
    payload=json.loads(Path(args.request).read_text())
    requester=native_minutes_requester() if local and os.getenv('MEETING_LMSTUDIO_REASONING_OFF')=='1' else None
    schema_name=payload.get('response_format',{}).get('json_schema',{}).get('name')
    # Native chat controls reasoning, while the compatible endpoint accepts a decoding schema.
    last_requester=request_compatible if requester and schema_name=='ai_meeting_minutes' else None
    try:result=complete_json(args.base_url.rstrip('/')+'/chat/completions',headers,payload,requester=requester,last_requester=last_requester)
    except urllib.error.HTTPError as error:
        if error.code in (401,403):raise RuntimeError('模型服务 API Key 无效') from error
        raise
    output=Path(args.output);temporary=output.with_suffix('.tmp')
    temporary.write_text(json.dumps(result,ensure_ascii=False,indent=2));temporary.replace(output)
    print(json.dumps({'model':payload['model'],'sections':len(result)},ensure_ascii=False),flush=True)

if __name__=='__main__':main()
