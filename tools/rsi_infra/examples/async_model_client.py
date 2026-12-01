"""Async image/tool fixture client; optional httpx and no implicit retries."""
import hashlib
import json
import time


class ModelClient:
    def __init__(self,route,key,*,max_connections=1024,max_keepalive_connections=32,timeout=90):
        import httpx
        self.route,self.key=route,key
        self.client=httpx.AsyncClient(timeout=httpx.Timeout(timeout),
              limits=httpx.Limits(max_connections=max_connections,max_keepalive_connections=max_keepalive_connections),
              follow_redirects=False)

    async def close(self):
        await self.client.aclose()

    async def call(self,image,request_id):
        schema={'type':'function','function':{'name':'report_frame',
            'description':'Report only the current infrastructure fixture image.',
            'parameters':{'type':'object','properties':{'description':{'type':'string'}},
                          'required':['description'],'additionalProperties':False}}}
        payload={'model':self.route['model'],'temperature':0,'max_tokens':256,'stream':False,
            'tools':[schema],'tool_choice':{'type':'function','function':{'name':'report_frame'}},
            'messages':[{'role':'user','content':[
                {'type':'text','text':'Infrastructure fixture '+request_id+'. Describe this image in at most 8 English words using report_frame. No navigation scoring.'},
                {'type':'image_url','image_url':{'url':'data:image/png;base64,'+image}}]}]}
        if self.route['id']=='deepseek_direct':payload['thinking']={'type':'disabled'}
        else:payload['enable_thinking']=False
        wire=json.dumps(payload,separators=(',',':')).encode()
        start=time.monotonic()
        row={'request_id':request_id,'route':self.route['id'],'configured_model':self.route['model'],
            'payload_bytes':len(wire),'payload_sha256':hashlib.sha256(wire).hexdigest(),
            'started_epoch':time.time(),'started_mono':start,'status':None,'valid_tool':False,'retry_count':0}
        async def trace(event,info):
            if event in ('http11.send_request_body.complete','http11.receive_response_headers.complete'):
                row[event]=time.monotonic()
        try:
            response=await self.client.post(self.route['base_url'].rstrip('/')+'/chat/completions',content=wire,
                headers={'Content-Type':'application/json','Authorization':'Bearer '+self.key},extensions={'trace':trace})
            row['status']=response.status_code
            if response.status_code==200:
                data=response.json();row['response_model']=data.get('model');row['usage']=data.get('usage')
                row['provider_request_id']=data.get('id')
                choices=data.get('choices') or [];row['finish_reasons']=[c.get('finish_reason') for c in choices]
                calls=choices[0].get('message',{}).get('tool_calls',[]) if choices else []
                if len(calls)==1 and calls[0]['function']['name']=='report_frame':
                    args=json.loads(calls[0]['function']['arguments'])
                    row['valid_tool']=isinstance(args.get('description'),str) and bool(args['description'])
            else:
                row['retry_after']=response.headers.get('Retry-After')
                try:
                    error=response.json().get('error',{})
                    row['error_code']=error.get('code');row['error_type']=error.get('type')
                except Exception:pass
        except Exception as error:row['exception']=type(error).__name__
        row['finished_mono']=time.monotonic();row['elapsed_s']=row['finished_mono']-start
        return row
