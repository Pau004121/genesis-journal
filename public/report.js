import {moneyCents} from '../worker/domain.js';

const GREEN=[0,116,82],INK=[23,42,35],MUTED=[100,117,109],LIGHT=[239,246,242],RED=[185,56,63];
const LIMIT_IMAGES=12,MAX_IMAGE_BYTES=5*1024*1024,MAX_PIXELS=10000000;
const known=value=>typeof value==='number'&&Number.isFinite(value);
const safe=value=>String(value??'').normalize('NFKD').replace(/\p{M}/gu,'').replace(/[\u2010-\u2015\u2212]/g,'-').replace(/[\u2018\u2019]/g,"'").replace(/[\u201c\u201d]/g,'"').replace(/[^\x20-\x7e\n]/g,'?');
const cash=value=>known(value)?`${value<0?'-':''}$${Math.abs(value).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2})}`:'N/A';
const signed=value=>known(value)?`${value>0?'+':''}${cash(value)}`:'N/A';
const rr=value=>known(value)&&value>0?`1:${value.toFixed(2)}`:'N/A';
const rValue=value=>known(value)?`${value>0?'+':''}${value.toFixed(2)}R`:'N/A';
const centsSum=rows=>Number(rows.reduce((sum,row)=>sum+BigInt(moneyCents(known(row.pnl)?row.pnl:0)),0n))/100;

function imageDimensions(bytes,type){
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  if(type==='image/png'&&bytes.length>=24&&bytes[0]===137&&bytes[1]===80&&bytes[2]===78&&bytes[3]===71)return{width:view.getUint32(16),height:view.getUint32(20)};
  if(type==='image/jpeg'&&bytes.length>4&&bytes[0]===255&&bytes[1]===216){
    let i=2;
    while(i+8<bytes.length){
      if(bytes[i]!==255){i++;continue;}const marker=bytes[i+1];i+=2;
      if(marker===217||marker===218)break;if(marker===0||marker===255||marker===216||(marker>=208&&marker<=215))continue;
      if(i+2>bytes.length)break;const size=view.getUint16(i);if(size<2||i+size>bytes.length)break;
      if([192,193,194,195,197,198,199,201,202,203,205,206,207].includes(marker))return{width:view.getUint16(i+5),height:view.getUint16(i+3)};i+=size;
    }
  }
  if(type==='image/webp'&&bytes.length>=30&&String.fromCharCode(...bytes.slice(0,4))==='RIFF'&&String.fromCharCode(...bytes.slice(8,12))==='WEBP'){
    const kind=String.fromCharCode(...bytes.slice(12,16));
    if(kind==='VP8X')return{width:1+bytes[24]+(bytes[25]<<8)+(bytes[26]<<16),height:1+bytes[27]+(bytes[28]<<8)+(bytes[29]<<16)};
    if(kind==='VP8 ')return{width:view.getUint16(26,true)&16383,height:view.getUint16(28,true)&16383};
    if(kind==='VP8L'&&bytes[20]===47){const bits=view.getUint32(21,true);return{width:(bits&16383)+1,height:((bits>>>14)&16383)+1};}
  }
  throw new Error('Unsupported or invalid image dimensions.');
}

/** Fetch only the app's authenticated image route, never arbitrary export URLs. */
async function readImage(image,fetcher){
  if(typeof image.url!=='string'||!/^\/api\/images\/[A-Za-z0-9-]{1,100}$/.test(image.url))throw new Error('Image URL is outside the journal.');
  const response=await fetcher(image.url,{credentials:'same-origin',cache:'no-store',redirect:'error',signal:AbortSignal.timeout(12000)});
  if(!response.ok)throw new Error('Image is unavailable or private.');
  const type=(response.headers.get('content-type')||'').split(';')[0].toLowerCase();
  if(!['image/png','image/jpeg','image/webp'].includes(type))throw new Error('Unsupported image format.');
  if(Number(response.headers.get('content-length'))>MAX_IMAGE_BYTES)throw new Error('Image exceeds 5 MB.');
  const bytes=new Uint8Array(await response.arrayBuffer());if(!bytes.length||bytes.length>MAX_IMAGE_BYTES)throw new Error('Image exceeds the supported size.');
  const dimensions=imageDimensions(bytes,type);
  if(!dimensions.width||!dimensions.height||dimensions.width>10000||dimensions.height>10000||dimensions.width*dimensions.height>MAX_PIXELS)throw new Error('Image exceeds the report pixel limit.');
  return{bytes,type,...dimensions};
}

/** Generate a PDF locally. Detail must already represent the requested account/month. */
export async function createMonthlyReport(detail,month,{includeScreenshots=false,selectedTradeIds=null,onWarning,fetch:fetcher=globalThis.fetch,jsPDF:Pdf=globalThis.jspdf?.jsPDF}={}){
  if(!detail||typeof detail!=='object'||!/^\d{4}-(0[1-9]|1[0-2])$/.test(month))throw new Error('Choose a valid monthly journal report.');
  if(detail.selected_month&&detail.selected_month!==month)throw new Error('The journal month changed. Refresh before exporting.');
  if(typeof Pdf!=='function')throw new Error('The PDF library did not load. Refresh the page and try again.');
  if(selectedTradeIds!==null&&!Array.isArray(selectedTradeIds))throw new Error('Selected trades must be a list.');
  const ids=selectedTradeIds===null?null:new Set(selectedTradeIds.map(String));
  const all=detail.period_trades??(detail.trades||[]).filter(trade=>String(trade.exit_time||'').startsWith(month));
  const trades=all.filter(trade=>(ids===null||ids.has(String(trade.id)))&&String(trade.exit_time||`${trade.date}T`).startsWith(month));
  if(trades.length>5000)throw new Error('This report supports up to 5,000 selected monthly trades.');
  const profile=detail.profile||detail.account||{},summary=detail.summary||{},daily=(detail.daily||[]).filter(day=>String(day.date).startsWith(month));
  const title=new Intl.DateTimeFormat('en-US',{month:'long',year:'numeric',timeZone:'UTC'}).format(new Date(month+'-01T12:00:00Z'));
  const account=profile.display_name||profile.name||profile.handle||'Trading journal',accountType=profile.account_type||'demo';
  const doc=new Pdf({unit:'mm',format:'a4',compress:false,putOnlyUsedFonts:true});
  doc.setProperties({title:`Genesis Journal - ${month}`,subject:safe(account),author:'Genesis Journal',creator:'Genesis Journal monthly report'});
  const warnings=[],warn=message=>{warnings.push(message);onWarning?.(message);};
  const W=210,H=297,M=16,RIGHT=W-M,BOTTOM=280;let y=0;
  function text(value,x,at,size=9,style='normal',color=INK,options={}){doc.setFont('helvetica',style);doc.setFontSize(size);doc.setTextColor(...color);doc.text(Array.isArray(value)?value.map(safe):safe(value),x,at,options);}
  function paragraph(value,width=178,size=8,color=MUTED){doc.setFont('helvetica','normal');doc.setFontSize(size);const lines=doc.splitTextToSize(safe(value),width);const height=lines.length*size*.43;ensure(height+2);text(lines,M,y,size,'normal',color);y+=height+2;}
  function header(first=false){doc.setFillColor(...GREEN);doc.rect(0,0,W,first?35:22,'F');text('GENESIS JOURNAL',M,first?12:10,9,'bold',[255,255,255]);text(first?'MONTHLY PERFORMANCE REPORT':title,RIGHT,first?12:10,8,'normal',[224,245,235],{align:'right'});if(first)text(title,M,27,19,'bold',[255,255,255]);y=first?46:33;}
  function newPage(){doc.addPage();header();}
  function ensure(height){if(y+height>BOTTOM)newPage();}
  function heading(label){ensure(13);text(label,M,y,11,'bold',GREEN);y+=8;}
  function rule(){doc.setDrawColor(220,230,224);doc.setLineWidth(.2);doc.line(M,y,RIGHT,y);y+=4;}
  function tableHead(labels,widths){ensure(11);doc.setFillColor(...LIGHT);doc.rect(M,y-5,178,9,'F');let x=M;labels.forEach((label,i)=>{text(label,x+2,y,7,'bold',MUTED);x+=widths[i];});y+=9;}
  function row(cells,widths,{bold=false,pnl=null,onPageBreak}={}){
    doc.setFont('helvetica',bold?'bold':'normal');doc.setFontSize(8);const wrapped=cells.map((cell,i)=>doc.splitTextToSize(safe(cell),widths[i]-4));
    const h=Math.max(...wrapped.map(lines=>lines.length))*3.8+4;if(y+h>BOTTOM){newPage();onPageBreak?.();}let x=M;
    wrapped.forEach((lines,i)=>{const color=pnl!==null&&i===1?(pnl<0?RED:GREEN):INK;text(lines,x+2,y,8,bold?'bold':'normal',color);x+=widths[i];});y+=h;doc.setDrawColor(232,238,234);doc.line(M,y-4,RIGHT,y-4);
  }
  header(true);
  doc.setFont('helvetica','bold');doc.setFontSize(12);const accountLines=doc.splitTextToSize(safe(account),178);text(accountLines,M,y,12,'bold');y+=accountLines.length*5.2;
  text(`Account: ${profile.handle?'@'+profile.handle+' | ':''}${accountType} | USD | ${detail.is_owner?'Owner export':'Public journal export'}`,M,y,8,'normal',MUTED);y+=9;
  const cards=[['REALIZED NET P&L',signed(summary.net_profit)],['CLOSED TRADES',String(summary.total_trades??0)],['CLOSED WIN RATE',known(summary.win_rate)?summary.win_rate.toFixed(1)+'%':'N/A'],
    ['PROFIT FACTOR',known(summary.profit_factor)?summary.profit_factor.toFixed(2):'N/A'],['TRADING DRAWDOWN',cash(summary.max_drawdown)],['AVERAGE REALIZED R',rValue(summary.avg_r)]];
  const cardTop=y;
  cards.forEach(([label,value],i)=>{const x=M+(i%3)*61,at=cardTop+Math.floor(i/3)*23;doc.setFillColor(...LIGHT);doc.roundedRect(x,at,56,19,2,2,'F');text(label,x+3,at+6,6.8,'bold',MUTED);text(value,x+3,at+14,12,'bold',i===0&&known(summary.net_profit)&&summary.net_profit<0?RED:GREEN);});
  y=cardTop+51;
  const funding=detail.period_cash_flow_summary||{},knownR=summary.r_trades_count??0;
  paragraph(`R coverage: ${knownR} closed trades. Actual P&L without recorded initial risk remains N/A. Planned R:R never implies realized R.`);
  paragraph(`Period funding: deposits ${cash(funding.deposits??summary.deposits??0)}; withdrawals ${cash(funding.withdrawals??summary.withdrawals??0)}. Period closing account cash: ${cash(summary.final_balance)}. Funding is separate from trading P&L and drawdown.`);
  heading('Trading performance equity');
  const points=(detail.performance_equity||detail.equity||[]).filter(point=>known(point.value));
  const chartY=y,chartH=43,chartX=M+17,chartW=161;
  doc.setDrawColor(214,226,218);doc.setLineWidth(.2);
  if(points.length){
    let low=Infinity,high=-Infinity;for(const point of points){low=Math.min(low,point.value);high=Math.max(high,point.value);}const spread=Math.max(high-low,1),pad=spread*.12,min=low-pad,max=high+pad;
    for(let i=0;i<=3;i++){const at=chartY+i*chartH/3;doc.setDrawColor(230,237,233);doc.line(chartX,at,chartX+chartW,at);text(cash(max-(max-min)*i/3),chartX-2,at+1.2,6.5,'normal',MUTED,{align:'right'});}
    const start=Date.parse(points[0].date+'Z'.repeat(!/[Zz]|[+-]\d{2}:\d{2}$/.test(points[0].date))),last=Date.parse(points.at(-1).date+'Z'.repeat(!/[Zz]|[+-]\d{2}:\d{2}$/.test(points.at(-1).date))),span=Math.max(last-start,1);
    const xy=point=>[chartX+Math.max(0,Math.min(1,(Date.parse(point.date+'Z'.repeat(!/[Zz]|[+-]\d{2}:\d{2}$/.test(point.date)))-start)/span))*chartW,chartY+chartH-(point.value-min)/(max-min)*chartH];
    doc.setDrawColor(...GREEN);doc.setLineWidth(.65);
    for(let i=1;i<points.length;i++){const a=xy(points[i-1]),b=xy(points[i]);doc.line(a[0],a[1],b[0],b[1]);}
    if(points.length===1){const a=xy(points[0]);doc.setFillColor(...GREEN);doc.circle(a[0],a[1],.8,'F');}
    text(points[0].date.slice(0,10),chartX,chartY+chartH+5,6.5,'normal',MUTED);text(points.at(-1).date.slice(0,10),RIGHT,chartY+chartH+5,6.5,'normal',MUTED,{align:'right'});
  }else{text('No realized performance recorded this month.',M,chartY+18,9,'normal',MUTED);}
  y=chartY+chartH+13;paragraph('Trading-performance equity excludes deposits and withdrawals. This report does not calculate time-weighted or money-weighted investment returns.');
  heading('Monthly close calendar');
  const first=new Date(month+'-01T12:00:00Z'),dayCount=new Date(Date.UTC(first.getUTCFullYear(),first.getUTCMonth()+1,0)).getUTCDate(),offset=(first.getUTCDay()+6)%7,weeks=Math.ceil((offset+dayCount)/7),cellW=178/7,cellH=10;
  ensure(weeks*cellH+9);['MON','TUE','WED','THU','FRI','SAT','SUN'].forEach((label,i)=>text(label,M+i*cellW+2,y,6.5,'bold',MUTED));y+=4;
  const byDay=new Map(daily.map(day=>[day.date,day]));
  for(let index=0;index<weeks*7;index++){const day=index-offset+1,x=M+(index%7)*cellW,at=y+Math.floor(index/7)*cellH;if(day<1||day>dayCount)continue;
    const date=month+'-'+String(day).padStart(2,'0'),activity=byDay.get(date),pnl=activity?.pnl;
    doc.setFillColor(...(known(pnl)&&pnl<0?[253,239,240]:known(pnl)&&pnl>0?[231,246,237]:[246,248,246]));doc.roundedRect(x,at,cellW-1,cellH-1,1,1,'F');text(String(day),x+1.5,at+3,6.3,'bold',MUTED);
    if(activity)text(signed(pnl),x+1.5,at+7.3,6.5,'bold',pnl<0?RED:GREEN);
  }
  y+=weeks*cellH+5;
  newPage();heading('Daily realized closes');
  paragraph('Daily P&L follows actual close dates. A parent closing on several days appears once on each active day. Closed win/loss statistics exclude unfinished positions.');
  const dayWidths=[37,37,28,28,48],dayLabels=['CLOSE DATE','NET P&L','PARENTS','CLOSED','W / L / BE'];tableHead(dayLabels,dayWidths);
  if(!daily.length)paragraph('No closes recorded in this month.');
  for(const day of daily){if(y+12>BOTTOM){newPage();heading('Daily realized closes - continued');tableHead(dayLabels,dayWidths);}
    row([day.date,signed(day.pnl),String(day.trades??0),String(day.closed_trades??day.trades??0),`${day.wins??0} / ${day.losses??0} / ${day.breakeven??0}`],dayWidths,{pnl:day.pnl,onPageBreak:()=>{heading('Daily realized closes - continued');tableHead(dayLabels,dayWidths);}});}
  y+=3;rule();heading('Selected-month trade ledger');
  paragraph(`${trades.length} parent trades in this ledger; net selected portion ${signed(centsSum(trades))}. ${ids===null?'All recorded monthly parents are included.':'The ledger follows your selected trade IDs.'} Month totals and calendar above always describe the full month.`);
  const widths=[31,29,20,28,17,20,33],labels=['LAST CLOSE','INSTRUMENT','STATUS','MONTH NET','R','PLAN R:R','TP HITS'];
  tableHead(labels,widths);
  if(!trades.length)paragraph('No selected-month trades to list.');
  for(const trade of trades){
    const hits=Array.isArray(trade.tp_hits)?trade.tp_hits:trade.tp_hit==null?[]:[trade.tp_hit],tp=hits.length?hits.map(hit=>hit===0?'No TP':'TP'+hit).join(', '):'N/A';
    const total=known(trade.lifetime_pnl)&&known(trade.pnl)&&moneyCents(trade.lifetime_pnl)!==moneyCents(trade.pnl)?'\nFull '+signed(trade.lifetime_pnl):'';
    if(y+23>BOTTOM){newPage();heading('Trade ledger - continued');tableHead(labels,widths);}
    row([String(trade.exit_time||trade.date||'').slice(0,10)+'\n'+String(trade.exit_time||'').slice(11,16),String(trade.symbol||'')+'\n'+String(trade.side||''),trade.status||'closed',signed(trade.pnl)+total,rValue(trade.r_multiple),rr(trade.planned_rr),tp],widths,{onPageBreak:()=>{heading('Trade ledger - continued');tableHead(labels,widths);}});
  }
  paragraph('R and initial risk are not inferred from a profit amount. A multi-month parent may have different monthly portions and one lifetime total. This PDF is a report, not an import payload.');

  if(includeScreenshots){
    const images=trades.flatMap(trade=>(trade.images||[]).map(image=>({trade,image}))),selected=images.slice(0,LIMIT_IMAGES);
    if(images.length>LIMIT_IMAGES)warn(`Only the first ${LIMIT_IMAGES} selected screenshots were included.`);
    for(const {trade,image}of selected){
      newPage();heading('Selected trade screenshot');
      paragraph(`${trade.symbol||''} ${trade.side||''} | close ${String(trade.exit_time||'').replace('T',' ')} | month portion ${signed(trade.pnl)}`);
      const caption=image.caption||image.name||'Chart screenshot';paragraph(`${image.stage||'other'}: ${caption}`,178,9,INK);
      try{
        const asset=await readImage(image,fetcher),scale=Math.min(178/asset.width,180/asset.height),width=asset.width*scale,height=asset.height*scale,x=M+(178-width)/2,top=y;
        doc.addImage(asset.bytes,asset.type==='image/png'?'PNG':asset.type==='image/jpeg'?'JPEG':'WEBP',x,top,width,height,undefined,'FAST');
        const annotations=(image.annotations||[]).slice(0,20);doc.setFillColor(...GREEN);doc.setDrawColor(255,255,255);
        annotations.forEach((point,index)=>{if(!known(point.x)||!known(point.y)||point.x<0||point.x>1||point.y<0||point.y>1)return;
          const px=Math.max(x+2,Math.min(x+width-2,x+point.x*width)),py=Math.max(top+2,Math.min(top+height-2,top+point.y*height));doc.setFillColor(...GREEN);doc.circle(px,py,2,'FD');text(String(index+1),px,py+.7,6.5,'bold',[255,255,255],{align:'center'});});
        y+=height+7;
        for(let i=0;i<annotations.length;i++)paragraph(`${i+1}. ${annotations[i].text||''}`,178,8);
      }catch(error){warn(`Screenshot unavailable: ${caption}`);paragraph('Image unavailable or outside the report size limit. Its metadata is retained above.',178,9,RED);}
    }
    if(!selected.length)paragraph('No screenshots were selected for this report.');
  }
  if(warnings.length){ensure(15);heading('Export notes');for(const warning of warnings)paragraph(warning);}
  if(/[\u0100-\uffff]/.test(JSON.stringify({account,trades:trades.map(trade=>({symbol:trade.symbol,images:trade.images}))})))paragraph('Portable PDF text uses Latin transliteration where possible and ? for unsupported characters. Original journal text remains unchanged.');
  const pages=doc.getNumberOfPages();
  for(let page=1;page<=pages;page++){doc.setPage(page);doc.setDrawColor(220,230,224);doc.line(M,285,RIGHT,285);text(safe(account).slice(0,75)+' | '+month,M,290,6.5,'normal',MUTED);text(`${page} / ${pages}`,RIGHT,290,6.5,'normal',MUTED,{align:'right'});}
  return new Uint8Array(doc.output('arraybuffer'));
}

export async function downloadMonthlyReport(detail,month,options={}){
  const bytes=await createMonthlyReport(detail,month,options);
  const blob=new Blob([bytes],{type:'application/pdf'}),url=URL.createObjectURL(blob),link=document.createElement('a');
  link.href=url;link.download=`genesis-${String(detail.profile?.handle||'journal').replace(/[^a-z0-9-]/gi,'')}-${month}.pdf`;
  document.body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);
}
