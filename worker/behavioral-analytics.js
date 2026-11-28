import {moneyCents} from './domain.js';

const DAYS=[['mon','Monday'],['tue','Tuesday'],['wed','Wednesday'],['thu','Thursday'],['fri','Friday'],['sat','Saturday'],['sun','Sunday']];
const DURATIONS=[['under_15m','Under 15 minutes',15],['15_to_60m','15–60 minutes',60],['1_to_4h','1–4 hours',240],
  ['4_to_24h','4–24 hours',1440],['1_to_7d','1–7 days',10080],['7d_plus','7 days or more',Infinity]];
const empty=(key,label)=>({key,label,trade_count:0,closed_trades:0,wins:0,losses:0,breakeven:0,win_rate:0,net_profit:0,_cents:0n});
function entryClock(value){
  if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d$/.test(value))return null;
  const date=new Date(value+':00Z');
  if(!Number.isFinite(+date)||date.toISOString().slice(0,16)!==value)return null;
  return{weekday:(date.getUTCDay()+6)%7,hour:date.getUTCHours()};
}
function add(row,trade,pnl){
  row.trade_count++;row._cents+=pnl;
  if((trade.status??'closed')==='closed'){
    row.closed_trades++;
    if(pnl>0n)row.wins++;else if(pnl<0n)row.losses++;else row.breakeven++;
  }
}
function dollars(cents){const value=Number(cents);if(!Number.isSafeInteger(value))throw new Error('Behavioral P&L exceeds the supported money range.');return value/100;}
function finish(row){const{_cents,...result}=row;result.net_profit=dollars(_cents);result.win_rate=row.closed_trades?Math.round(row.wins/row.closed_trades*10000)/100:0;return result;}

/** Entry clocks are explicit metadata; legacy close/default clocks are never entries. */
export function buildBehavioralAnalytics(periodTrades=[],selectedCloseEvents=[]){
  if(!Array.isArray(periodTrades)||periodTrades.length>5000||!Array.isArray(selectedCloseEvents))throw new Error('Behavioral analytics needs a bounded trade list and close events.');
  const weekdays=DAYS.map(([key,label])=>empty(key,label));
  const hours=Array.from({length:24},(_,hour)=>empty(String(hour).padStart(2,'0'),String(hour).padStart(2,'0')+':00'));
  const dayHours=DAYS.flatMap(([weekday,label])=>hours.map(hour=>({...empty(weekday+'-'+hour.key,label+' '+hour.label),weekday,hour:hour.key})));
  const durations=DURATIONS.map(([key,label])=>empty(key,label));
  const entry={trade_count:0,known_count:0,unknown_count:0,known_net_profit:0,unknown_net_profit:0};
  const duration={closed_trades:0,known_count:0,unknown_count:0,known_net_profit:0,unknown_net_profit:0};
  let entryKnown=0n,entryUnknown=0n,durationKnown=0n,durationUnknown=0n;
  const ids=new Set();
  for(let i=0;i<periodTrades.length;i++){
    const trade=periodTrades[i];if(!trade||typeof trade!=='object')throw new Error('Behavioral trade rows must be objects.');
    const id=String(trade.id??`row-${i}`);if(ids.has(id))throw new Error('Behavioral analytics expects one selected-month projection per parent trade.');ids.add(id);
    const realized=trade.has_realized_pnl!==false&&trade.has_realized_pnl!==0&&trade.pnl!==null&&trade.pnl!==undefined;
    const pnl=realized?BigInt(moneyCents(trade.pnl)):0n,clock=entryClock(trade.opened_at);
    entry.trade_count++;
    if(clock){entry.known_count++;entryKnown+=pnl;add(weekdays[clock.weekday],trade,pnl);add(hours[clock.hour],trade,pnl);add(dayHours[clock.weekday*24+clock.hour],trade,pnl);}
    else{entry.unknown_count++;entryUnknown+=pnl;}
    if((trade.status??'closed')==='closed'){
      duration.closed_trades++;
      // duration_minutes is computed once on the FULL parent before projection.
      const minutes=trade.duration_minutes;
      if(clock&&typeof minutes==='number'&&Number.isFinite(minutes)&&minutes>=0){
        duration.known_count++;durationKnown+=pnl;add(durations[DURATIONS.findIndex(([, ,maximum])=>minutes<maximum)],trade,pnl);
      }else{duration.unknown_count++;durationUnknown+=pnl;}
    }
  }
  entry.known_net_profit=dollars(entryKnown);entry.unknown_net_profit=dollars(entryUnknown);
  duration.known_net_profit=dollars(durationKnown);duration.unknown_net_profit=dollars(durationUnknown);
  return{basis:'recorded_entry_wall_clock',weekdays:weekdays.map(finish),hours:hours.map(finish),day_hours:dayHours.map(finish),
    durations:durations.map(finish),entry_coverage:entry,duration_coverage:duration,
    notes:['Weekday and hour use only explicitly recorded entry times. Missing entries are excluded and shown in coverage.',
      'Entry times are recorded wall clocks; no timezone or daylight-saving conversion is inferred.',
      'P&L is the selected month’s realized portion. Each parent is counted once per bucket; unfinished positions do not enter closed-trade outcomes.',
      'Duration uses the full closed parent’s recorded entry through its final actual close, even when the report shows a monthly portion.']};
}
