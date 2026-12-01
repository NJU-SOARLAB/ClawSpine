// Message IDs are idempotency keys, not authentication tokens. LAN HTTP pages
// may lack randomUUID(), while getRandomValues() is available there.
export function messageId(cryptoImpl=globalThis.crypto){
  if(typeof cryptoImpl?.randomUUID==='function')return cryptoImpl.randomUUID();
  const bytes=new Uint8Array(16);
  if(typeof cryptoImpl?.getRandomValues==='function')cryptoImpl.getRandomValues(bytes);
  else for(let i=0;i<bytes.length;i++)bytes[i]=Math.floor(Math.random()*256);
  return 'msg_'+Date.now().toString(36)+'_'+Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('');
}
