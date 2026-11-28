// Dependency-free OHLC simulator. Synthetic prices are illustrative only.
// Signals use completed closes and fill at the NEXT open. If both stop and
// target are touched in one bar, the stop wins. Stops gap adversely; targets
// fill at their requested level. Commission is flat USD per side.
import {roundMoney, moneyCents, multiplyCents, summarizeTrades} from './domain.js';

const MAX_BARS = 50000;
const BASE = {EURUSD:1.085,GBPUSD:1.272,XAUUSD:2650,BTCUSD:76500};
const iso = date => date.toISOString().slice(0,19);
const rounded = (v,n=8) => Number(v.toFixed(n));

function number(value,name,min=-Infinity,max=Infinity) {
  const result=Number(value);
  if(value===null || value==='' || !Number.isFinite(result) || result<min || result>max)
    throw new Error(`${name} must be a finite number between ${min} and ${max}.`);
  return result;
}

function date(value) {
  if(value instanceof Date) { if(!Number.isFinite(value.getTime()))throw new Error('Invalid date.'); return value; }
  let text=String(value??'').trim();
  if(!text)throw new Error('A date or timestamp is missing.');
  if(/^\d{10,}(\.\d+)?$/.test(text)) {
    const raw=Number(text),parsed=new Date(raw>1e11?raw:raw*1000);
    if(!Number.isFinite(parsed.getTime()))throw new Error('Invalid numeric timestamp.');
    return parsed;
  }
  text=text.replace(/\//g,'-').replace(' ','T');
  if(/^\d{4}\.\d{2}\.\d{2}/.test(text))text=text.slice(0,10).replace(/\./g,'-')+text.slice(10);
  if(!/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/.test(text))throw new Error(`Invalid timestamp: ${text.slice(0,40)}`);
  const local=new Date(text.slice(0,10)+'T00:00:00Z');
  if(!Number.isFinite(local.getTime()) || iso(local).slice(0,10)!==text.slice(0,10))throw new Error('Invalid calendar date.');
  const parsed=new Date(text.length===10?text+'T00:00:00Z':(/[Zz]|[+-]\d{2}:\d{2}$/.test(text)?text:text+'Z'));
  if(!Number.isFinite(parsed.getTime()))throw new Error('Invalid timestamp.');
  return parsed;
}

function randomSource(symbol) {
  let state=2166136261;
  for(const char of symbol)state=Math.imul(state^char.charCodeAt(0),16777619)>>>0;
  const uniform=()=>{state^=state<<13;state^=state>>>17;state^=state<<5;return ((state>>>0)+0.5)/4294967296;};
  const normal=()=>Math.sqrt(-2*Math.log(uniform()))*Math.cos(2*Math.PI*uniform());
  return {uniform,normal};
}

export function generateBars(symbol='EURUSD',start='2026-08-01',end='2026-11-28') {
  symbol=String(symbol).toUpperCase();
  if(!Object.hasOwn(BASE,symbol))throw new Error('Choose EURUSD, GBPUSD, XAUUSD, or BTCUSD for sample data.');
  const from=date(start).getTime(),to=date(end).getTime()+(String(end).length<=10?86400000-1:0);
  const anchor=Date.UTC(2024,0,1);
  if(from>to)throw new Error('Start date must be on or before end date.');
  if(from<anchor || to>=Date.UTC(2031,0,1))throw new Error('Sample dates must be between 2024-01-01 and 2030-12-31.');
  const rng=randomSource(symbol),volatility={EURUSD:.0014,GBPUSD:.0016,XAUUSD:.0035,BTCUSD:.008}[symbol];
  let price=BASE[symbol],index=0;
  const bars=[];
  for(let moment=anchor;moment<=to;moment+=4*3600000) {
    const instant=new Date(moment),weekday=instant.getUTCDay();
    if(symbol!=='BTCUSD' && (weekday===0 || weekday===6))continue;
    const open=price*Math.exp(rng.normal()*volatility*.08);
    const drift=volatility*(.32*Math.sin(index/19)+.2*Math.sin(index/71));
    const close=open*Math.exp(drift+rng.normal()*volatility*.72);
    const high=Math.max(open,close)*(1+Math.abs(volatility*.35+rng.normal()*volatility*.2));
    const low=Math.min(open,close)*(1-Math.abs(volatility*.35+rng.normal()*volatility*.2));
    const volume=rounded(600+rng.uniform()*15400,2);
    if(moment>=from) {
      const digits=price<10?6:3;
      bars.push({time:iso(instant),open:rounded(open,digits),high:rounded(high,digits),low:rounded(low,digits),close:rounded(close,digits),volume});
    }
    price=close;index++;
  }
  return bars;
}

function validatedBars(bars) {
  if(!Array.isArray(bars)||!bars.length)throw new Error('Price data must contain at least one candle.');
  if(bars.length>MAX_BARS)throw new Error('Price data is limited to 50,000 candles.');
  let previous=-Infinity;
  return bars.map((bar,index)=>{
    const stamp=date(bar.time),moment=stamp.getTime();
    if(moment<=previous)throw new Error(`Candle ${index+1}: timestamps must be unique and in ascending order.`);
    previous=moment;
    const values={};
    for(const key of ['open','high','low','close'])values[key]=number(bar[key],`Candle ${index+1} ${key}`,1e-9);
    if(values.low>Math.min(values.open,values.close)||values.high<Math.max(values.open,values.close)||values.low>values.high)
      throw new Error(`Candle ${index+1}: high/low must contain the open and close prices.`);
    return {time:iso(stamp),...values,volume:number(bar.volume||0,'Volume',0)};
  });
}

export function parseCsv(text) {
  if(typeof text!=='string'||!text.trim())throw new Error('The uploaded CSV is empty.');
  if(new TextEncoder().encode(text).length>10*1024*1024)throw new Error('CSV files must be 10 MB or smaller.');
  text=text.replace(/^\uFEFF/,'');
  const first=text.split(/\r?\n/,1)[0];
  const delimiter=[',',';','\t'].sort((a,b)=>first.split(b).length-first.split(a).length)[0];
  const rows=[];let row=[],field='',quoted=false;
  for(let i=0;i<=text.length;i++) {
    const char=text[i];
    if(quoted) {
      if(char===undefined)throw new Error('CSV has an unclosed quoted field.');
      if(char==='"'&&text[i+1]==='"'){field+='"';i++;}
      else if(char==='"')quoted=false;
      else field+=char;
    } else if(char==='"'&&field==='')quoted=true;
    else if(char===delimiter){row.push(field);field='';}
    else if(char==='\n'||char===undefined){row.push(field.replace(/\r$/,''));if(row.some(x=>x.trim()))rows.push(row);row=[];field='';}
    else field+=char;
    if(rows.length>MAX_BARS+1)throw new Error('CSV is limited to 50,000 candles.');
  }
  if(rows.length<2)throw new Error('CSV needs a header and price rows.');
  const header={};rows.shift().forEach((key,index)=>header[key.trim().toLowerCase().replace(/[<>]/g,'')]=index);
  for(const key of ['open','high','low','close'])if(!(key in header))throw new Error('CSV requires open, high, low, and close columns.');
  const timeKey=['datetime','timestamp','time','date'].find(key=>key in header);
  if(!timeKey)throw new Error('CSV requires a time, date, datetime, or timestamp column.');
  return validatedBars(rows.map(values=>{
    const time=('date'in header&&'time'in header)?`${values[header.date]}T${values[header.time]}`:values[header[timeKey]];
    const volumeKey=['volume','tickvol','tick_volume'].find(key=>key in header);
    return {time,open:values[header.open],high:values[header.high],low:values[header.low],close:values[header.close],volume:volumeKey?values[header[volumeKey]]:0};
  }));
}

function settings(raw={}) {
  const strategy=String(raw.strategy||'sma').toLowerCase();
  if(!['sma','rsi'].includes(strategy))throw new Error('Strategy must be sma or rsi.');
  const period=(value,label,min=2)=>{const v=number(value,label,min,500);if(!Number.isInteger(v))throw new Error(`${label} must be a whole number.`);return v;};
  const result={strategy,symbol:String(raw.symbol||'EURUSD').toUpperCase().slice(0,24),
    start_date:iso(date(raw.start_date||'2026-08-01')).slice(0,10),end_date:iso(date(raw.end_date||'2026-11-28')).slice(0,10),
    initial_balance:roundMoney(number(raw.initial_balance??25000,'Initial balance',100,1e8)),
    risk_percent:number(raw.risk_percent??1,'Risk per trade (%)',.01,10),reward_risk:number(raw.reward_risk??2,'Reward/risk',.01,100),
    stop_loss_pct:number(raw.stop_loss_pct??.6,'Stop distance (%)',.01,50),fast_period:period(raw.fast_period??10,'Fast SMA period'),
    slow_period:period(raw.slow_period??30,'Slow SMA period',3),rsi_period:period(raw.rsi_period??14,'RSI period'),
    commission:roundMoney(number(raw.commission??0,'Commission per side',0,10000)),slippage_bps:number(raw.slippage_bps??1,'Slippage (bps)',0,100)};
  if(result.start_date>result.end_date)throw new Error('Start date must be on or before end date.');
  if(strategy==='sma'&&result.fast_period>=result.slow_period)throw new Error('Fast SMA period must be smaller than the slow SMA period.');
  return result;
}

function signals(bars,config) {
  const result=Array(bars.length).fill(null),closes=bars.map(bar=>bar.close),prefix=[0],gain=[0],loss=[0];
  for(let i=0;i<closes.length;i++) {
    prefix.push(prefix.at(-1)+closes[i]);
    const change=i?closes[i]-closes[i-1]:0;
    gain.push(gain.at(-1)+Math.max(change,0));loss.push(loss.at(-1)+Math.max(-change,0));
  }
  if(config.strategy==='sma') {
    const f=config.fast_period,s=config.slow_period;
    for(let i=s;i<closes.length;i++) {
      const nf=(prefix[i+1]-prefix[i+1-f])/f,ns=(prefix[i+1]-prefix[i+1-s])/s;
      const pf=(prefix[i]-prefix[i-f])/f,ps=(prefix[i]-prefix[i-s])/s;
      if(nf>ns&&pf<=ps)result[i]='long';else if(nf<ns&&pf>=ps)result[i]='short';
    }
  } else {
    const p=config.rsi_period;let previous=null;
    for(let i=p;i<closes.length;i++) {
      const g=gain[i+1]-gain[i+1-p],l=loss[i+1]-loss[i+1-p];
      const current=!g&&!l?50:!l?100:100-100/(1+g/l);
      if(previous!==null) {
        if(previous<30&&current>=30)result[i]='long';else if(previous>70&&current<=70)result[i]='short';
      }
      previous=current;
    }
  }
  return result;
}

export function runBacktest(raw={},inputBars=null) {
  const config=settings(raw),source=inputBars===null?'synthetic':'uploaded_csv';
  let bars=inputBars===null?generateBars(config.symbol,config.start_date,config.end_date):validatedBars(inputBars);
  bars=bars.filter(bar=>bar.time.slice(0,10)>=config.start_date&&bar.time.slice(0,10)<=config.end_date);
  const warmup=config.strategy==='sma'?config.slow_period:config.rsi_period+1;
  if(bars.length<warmup+2)throw new Error(`Choose a longer date range: this strategy needs at least ${warmup+2} candles.`);
  const signal=signals(bars,config),slip=config.slippage_bps/10000,commission=config.commission;
  let cash=moneyCents(config.initial_balance),position=null;
  const trades=[],equity=[];
  function close(price,time,reason) {
    const direction=position.side==='long'?1:-1,exit=price*(1-direction*slip);
    const pnl=moneyCents(direction*(exit-position.entry_price)*position.quantity-commission*2);
    cash+=pnl;
    trades.push({...position,id:trades.length+1,entry_price:rounded(position.entry_price),stop_loss:rounded(position.stop_loss),
      take_profit:rounded(position.take_profit),quantity:rounded(position.quantity),exit_time:time,exit_price:rounded(exit),
      pnl:pnl/100,r_multiple:rounded((pnl/100)/position.risk_amount,4),exit_reason:reason,
      commission_paid:roundMoney(commission*2),outcome:pnl>0?'win':pnl<0?'loss':'breakeven',source:'backtest'});
    position=null;
  }
  for(let i=0;i<bars.length;i++) {
    const bar=bars[i],pending=i?signal[i-1]:null;
    if(pending&&position&&position.side!==pending)close(bar.open,bar.time,'signal');
    if(pending&&!position&&cash>moneyCents(commission*2)) {
      const direction=pending==='long'?1:-1,entry=bar.open*(1+direction*slip),distance=entry*config.stop_loss_pct/100;
      const risk=multiplyCents(cash,config.risk_percent,100);
      if(risk>0)position={symbol:config.symbol,side:pending,entry_time:bar.time,entry_price:entry,
        stop_loss:entry-direction*distance,take_profit:entry+direction*distance*config.reward_risk,
        quantity:(risk/100)/distance,risk_amount:risk/100,risk_percent:config.risk_percent,
        planned_rr:config.reward_risk,strategy:config.strategy};
    }
    if(position) {
      const long=position.side==='long',stop=position.stop_loss,target=position.take_profit;
      const hitStop=long?bar.low<=stop:bar.high>=stop,hitTarget=long?bar.high>=target:bar.low<=target;
      if(hitStop)close(long?Math.min(stop,bar.open):Math.max(stop,bar.open),bar.time,'stop_loss');
      else if(hitTarget)close(target,bar.time,'take_profit');
    }
    if(i===bars.length-1&&position)close(bar.close,bar.time,'end_of_data');
    let value=cash/100;
    if(position) {
      const direction=position.side==='long'?1:-1;
      value+=direction*(bar.close*(1-direction*slip)-position.entry_price)*position.quantity-commission*2;
    }
    equity.push({date:bar.time,value:roundMoney(value)});
  }
  const summary=summarizeTrades(trades,config.initial_balance);
  let peak=config.initial_balance,dd=0,ddPct=0;
  for(const point of equity){peak=Math.max(peak,point.value);dd=Math.max(dd,peak-point.value);ddPct=Math.max(ddPct,(peak-point.value)/peak*100);}
  summary.marked_max_drawdown=roundMoney(dd);summary.marked_max_drawdown_pct=rounded(ddPct,2);
  return {config,trades,equity,candles:bars,summary,data_source:source};
}
