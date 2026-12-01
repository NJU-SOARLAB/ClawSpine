import json,os,sys,tempfile,unittest
from pathlib import Path
from unittest.mock import patch
import httpx
import numpy as np
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from providers import CloudBindings
class EmbeddingBatchTests(unittest.TestCase):
 def test_provider_limit_preserves_every_item_order_and_cache(self):
  calls=[]
  def transport(request):
   payload=json.loads(request.content);items=payload['input']['contents'];calls.append(len(items))
   if len(items)>20:return httpx.Response(400,json={'code':'BadRequest','message':'contents count exceeds limit (20)'})
   rows=[]
   for i,item in enumerate(items):
    value=int(item['text'].split('-')[-1])+1;rows.append({'index':i,'embedding':[value,1]+[0]*766})
   return httpx.Response(200,json={'output':{'embeddings':list(reversed(rows))},'usage':{'total_tokens':len(items)}})
  with tempfile.TemporaryDirectory()as directory,patch.dict(os.environ,{'CLAWSPINE_EMBEDDING_API_KEY':'synthetic-test-only'}):
   client=CloudBindings('qwen3.8-flash',Path(directory),transport=httpx.MockTransport(transport))
   inputs=['item-'+str(i)for i in range(43)]+['item-2','item-42'];vectors=client.encode(inputs)
   self.assertEqual(calls,[20,20,3]);self.assertEqual(vectors.shape,(45,768))
   for value,vector in zip([*range(1,44),3,43],vectors):self.assertTrue(np.allclose(vector[:2],np.asarray([value,1])/np.linalg.norm([value,1])))
   self.assertTrue(np.allclose(client.encode(['item-42','item-0']),vectors[[42,0]]));self.assertEqual(calls,[20,20,3]);client.close()
if __name__=='__main__':unittest.main()
