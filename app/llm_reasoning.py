"""Reasoning policy shared by configured and legacy LLM callers."""
def reasoning_mode(profile, model):
    if profile.get('provider_type', 'local') != 'local':
        return 'default'
    return profile.get('reasoning_mode') or ('off' if 'qwen' in model.lower() else 'default')


def provider_mode(provider, model):
    return reasoning_mode(getattr(provider, 'profile', {}), model)


def reasoning_env(provider, model):
    return {'MEETING_LMSTUDIO_REASONING_OFF': '1' if provider_mode(provider, model) == 'off' else '0'}


def request_chat(provider, payload, send):
    """Apply the same policy to in-process callers while retaining their timeouts."""
    from scripts.lmstudio_analyze import request_without_reasoning
    url = provider.base_url.rstrip('/') + '/chat/completions'
    headers = provider._headers()
    if provider_mode(provider, payload['model']) == 'off':
        return request_without_reasoning(url, headers, payload, send=send)
    return send(url, headers, payload)
