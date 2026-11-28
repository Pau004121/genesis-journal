import { ASSETS } from './assets.generated.js';
import { handleApi } from './api.js';
import { getDemoDetail } from './demo.js';
import { runBacktest, parseCsv } from './backtest.js';
import { isAllowedOrigin, configuredPublicOrigin } from './origin.js';

const JSON_HEADERS={'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'};
async function boundedText(request,limit){
  if(Number(request.headers.get('Content-Length'))>limit){const error=new RangeError('The price CSV is too large.');error.status=413;throw error;}
  const reader=request.body?.getReader();if(!reader)return '';
  const chunks=[];let size=0;
  while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>limit){await reader.cancel();const error=new RangeError('The price CSV is too large.');error.status=413;throw error;}chunks.push(value);}
  const joined=new Uint8Array(size);let offset=0;for(const chunk of chunks){joined.set(chunk,offset);offset+=chunk.byteLength;}
  return new TextDecoder('utf-8',{fatal:true}).decode(joined);
}
export default {
  async fetch(request,env,ctx){
    const url=new URL(request.url);
    try{
      // The public homepage lives on the canonical host. Vercel proxies its
      // homepage to /index.html, which stays accessible here without a redirect.
      const publicOrigin=configuredPublicOrigin(env);
      if(url.pathname==='/'&&['GET','HEAD'].includes(request.method)&&publicOrigin&&url.origin!==publicOrigin){
        return new Response(null,{status:308,headers:{Location:publicOrigin+'/'+url.search,'Cache-Control':'no-store'}});
      }
      if(url.pathname==='/api/demo'&&request.method==='GET'){
        const month=url.searchParams.get('month')||new Date().toISOString().slice(0,7);
        if(!/^\d{4}-(0[1-9]|1[0-2])$/.test(month))return Response.json({error:'Choose a valid month.'},{status:400,headers:JSON_HEADERS});
        return Response.json(getDemoDetail(month),{headers:JSON_HEADERS});
      }
      if(url.pathname==='/api/backtest'&&request.method==='POST'){
        if(!isAllowedOrigin(request,env))return Response.json({error:'Submit this request from the journal.'},{status:403,headers:JSON_HEADERS});
        if(!request.headers.get('Content-Type')?.startsWith('application/json'))return Response.json({error:'JSON is required.'},{status:400,headers:JSON_HEADERS});
        try{const text=await boundedText(request,12*1024*1024);const config=JSON.parse(text),bars=config.csv?parseCsv(config.csv):null;delete config.csv;return Response.json(runBacktest(config,bars),{headers:JSON_HEADERS});}catch(error){return Response.json({error:error.message},{status:error.status||400,headers:JSON_HEADERS});}
      }
      const apiResponse=await handleApi(request,env);if(apiResponse)return apiResponse;
      if(request.method!=='GET'&&request.method!=='HEAD')return new Response('Method not allowed',{status:405});
      const path=url.pathname==='/'?'/index.html':url.pathname;
      const content=ASSETS[path];
      if(content===undefined)return new Response('Not found',{status:404});
      const type=path.endsWith('.css')?'text/css':path.endsWith('.js')?'text/javascript':path.endsWith('.txt')?'text/plain':'text/html';
      return new Response(request.method==='HEAD'?null:content,{headers:{'Content-Type':type+'; charset=utf-8','X-Content-Type-Options':'nosniff','Referrer-Policy':'same-origin','Cache-Control':'no-cache','Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; base-uri 'self'; form-action 'self'"}});
    }catch(error){
      const expected=error instanceof TypeError||error instanceof RangeError||error instanceof SyntaxError||error.status===400;
      return Response.json({error:expected?error.message:'The request could not be completed. Please try again.'},{status:expected?400:500,headers:JSON_HEADERS});
    }
  }
};
