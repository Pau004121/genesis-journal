import test from 'node:test';
import assert from 'node:assert/strict';
import {parseSignedPnl,buildSimpleTradePayload,getSimpleTradeDate,simpleResultSummary,tradeSideLabel,tradeSessionLabel} from '../public/simple-trade.js';
import {MAX_CASH_RISK,replayTrades} from '../worker/domain.js';

test('signed results accept profit, loss, Unicode minus and explicit zero with exact cent rounding',()=>{
  for(const [input,expected]of [[100,100],[' +100 ',100],['-89',-89],['100.50',100.5],['−89',-89],['+.50',.5],
    ['0',0],[0,0],['-0',0],['+0.004',0],['.105',.11],['-.105',-.11],[MAX_CASH_RISK,MAX_CASH_RISK],[-MAX_CASH_RISK,-MAX_CASH_RISK]])
    assert.equal(parseSignedPnl(input),expected,String(input));
  for(const input of ['', ' ',null,undefined,true,false,{},[],NaN,Infinity,-Infinity,'1e3','0x10','$100','1,000','100 USD','100%','++1','--1','1-2','− 89','1\n2',MAX_CASH_RISK+1,-MAX_CASH_RISK-1])
    assert.throws(()=>parseSignedPnl(input),/amount|range/,String(input));
});

test('new simple entries need only a valid date and net result and always record XAUUSD',()=>{
  const payload=buildSimpleTradePayload({date:'2026-11-28',pnl:'+100'});
  assert.deepEqual(payload,{date:'2026-11-28',time:'12:00',symbol:'XAUUSD',side:'long',session:'unspecified',status:'closed',remaining_percent:0,actual_pnl:100,planned_rr:null});
  assert.equal(buildSimpleTradePayload({date:'2024-02-29',pnl:'-89'}).actual_pnl,-89);
  assert.equal(buildSimpleTradePayload({date:'2026-11-28',pnl:0}).actual_pnl,0);
  for(const date of ['2026-02-29','2026-04-31','2026-13-01','0000-01-01','2101-01-01','2026-1-1','',null])
    assert.throws(()=>buildSimpleTradePayload({date,pnl:1}),/calendar date/);
});

test('unchanged full-parent edits omit every financial input and preserve historical modes and partial dates',()=>{
  const examples=[
    {date:'2026-11-28',pnl:200,actual_pnl_input:null,risk_amount_input:null,risk_percent:1,planned_rr:2,status:'closed'},
    {date:'2026-11-28',pnl:-89,actual_pnl_input:null,risk_amount_input:89,status:'closed'},
    {date:'2026-11-28',pnl:8.6,actual_pnl_input:8.6,status:'partial',remaining_percent:30,exit_time:'2026-12-02T15:00:00',partial_closes:[
      {date:'2026-11-29',time:'12:00',tp_hit:1,pnl:5.4},{date:'2026-12-02',time:'15:00',tp_hit:2,pnl:3.2}]},
  ];
  for(const current of examples){
    const before=structuredClone(current);
    assert.deepEqual(buildSimpleTradePayload({date:getSimpleTradeDate(current),pnl:String(current.pnl)},current),{});
    assert.deepEqual(current,before);
  }
});

test('changed amount or date becomes one closed actual settlement while hidden metadata remains omitted',()=>{
  const current={date:'2026-11-28',time:'09:10',symbol:'EURUSD',side:'short',pnl:8.6,status:'partial',remaining_percent:50,
    partial_closes:[{tp_hit:1,pnl:8.6}],notes:'Keep',review:{lessons:'Keep'},setup_tags:['Keep'],opened_at:'2026-11-27T08:00',planned_rr:2};
  assert.deepEqual(buildSimpleTradePayload({date:current.date,pnl:'-89'},current),{
    date:current.date,actual_pnl:-89,partial_closes:[],status:'closed',remaining_percent:0});
  const dated=buildSimpleTradePayload({date:'2026-11-29',pnl:'+8.60'},current);
  assert.deepEqual(dated,{date:'2026-11-29',actual_pnl:8.6,partial_closes:[],status:'closed',remaining_percent:0});
  assert.equal('symbol'in dated,false);assert.equal('planned_rr'in dated,false);assert.equal('opened_at'in dated,false);
  const noResult={...current,pnl:null,actual_pnl_input:null,has_realized_pnl:false,status:'open',remaining_percent:100};
  assert.equal(buildSimpleTradePayload({date:current.date,pnl:0},noResult).status,'closed');
});

test('backdating before a hidden known entry clears only that invalidated entry clock',()=>{
  const current={date:'2026-11-28',time:'09:10',pnl:5.4,opened_at:'2026-11-27T09:10',notes:'Keep private'};
  assert.equal(buildSimpleTradePayload({date:'2026-11-26',pnl:5.4},current).opened_at,null);
  assert.equal('opened_at'in buildSimpleTradePayload({date:'2026-11-27',pnl:5.4},current),false);
  assert.equal('opened_at'in buildSimpleTradePayload({date:'2026-11-28',pnl:6},current),false);
  const sameDay={...current,opened_at:'2026-11-27T09:11'};
  assert.equal(buildSimpleTradePayload({date:'2026-11-27',pnl:5.4},sameDay).opened_at,null);
});

test('unchanged simple editing cannot collapse a legacy cross-month journal or change its cash/R coverage',()=>{
  const profile={starting_balance:1000,risk_percent:1},raw=[
    {id:'risk',date:'2026-11-25',time:'10:00',symbol:'EURUSD',side:'short',risk_percent:1,planned_rr:2,outcome:'win'},
    {id:'partials',date:'2026-11-28',time:'12:00',symbol:'XAUUSD',side:'long',actual_pnl_input:8.6,status:'partial',remaining_percent:50,
      partial_closes:[{date:'2026-11-29',time:'12:00',tp_hit:1,pnl:5.4},{date:'2026-12-02',time:'15:00',tp_hit:2,pnl:3.2}]},
  ];
  const before=replayTrades(profile,raw),edits=new Map(before.trades.map(current=>[current.id,buildSimpleTradePayload({date:getSimpleTradeDate(current),pnl:current.pnl},current)]));
  assert.ok([...edits.values()].every(payload=>Object.keys(payload).length===0));
  const after=replayTrades(profile,raw.map(row=>({...row,...edits.get(row.id)})));
  assert.deepEqual(after,before);assert.deepEqual(after.close_events.map(event=>event.date),['2026-11-25','2026-11-29','2026-12-02']);
});

test('simple date uses the latest actual close and unchanged displayed totals leave the old calendar intact',()=>{
  const parent={date:'2026-11-28',time:'12:00',last_close_time:'2026-12-02T15:00:00',exit_time:'2026-12-02T15:00:00',pnl:8.6,
    status:'partial',partial_closes:[{date:'2026-11-29',time:'12:00',pnl:5.4,tp_hit:1},{date:'2026-12-02',time:'15:00',pnl:3.2,tp_hit:2}]};
  assert.equal(getSimpleTradeDate(parent),'2026-12-02');
  assert.deepEqual(buildSimpleTradePayload({date:'2026-12-02',pnl:8.6},parent),{});
  assert.deepEqual(buildSimpleTradePayload({date:'2026-12-02',pnl:9},parent),{date:'2026-12-02',actual_pnl:9,partial_closes:[],status:'closed',remaining_percent:0});
  assert.equal(getSimpleTradeDate({exit_time:'2026-11-28T09:00:00'}),'2026-11-28');
  assert.equal(getSimpleTradeDate({date:'2026-11-28'}),'2026-11-28');
});

test('simple result statistics include every recorded result regardless of hidden legacy status',()=>{
  const summary=simpleResultSummary([{status:'partial',pnl:3,has_realized_pnl:true},{status:'closed',pnl:-2},
    {status:'open',pnl:null,has_realized_pnl:false},{status:'open',pnl:100,has_realized_pnl:false},{pnl:NaN},{pnl:Infinity},{pnl:undefined}]);
  assert.deepEqual(summary,{total_trades:2,wins:1,losses:1,breakeven:0,win_rate:50,net_profit:1,profit_factor:1.5,
    avg_win:3,avg_loss:-2,best_trade:3,worst_trade:-2,expectancy:.5});
  assert.deepEqual(simpleResultSummary([{status:'open',has_realized_pnl:true,pnl:0}]),{
    total_trades:1,wins:0,losses:0,breakeven:1,win_rate:0,net_profit:0,profit_factor:null,avg_win:0,avg_loss:0,best_trade:0,worst_trade:0,expectancy:0});
  assert.equal(simpleResultSummary([{pnl:.01},{pnl:0}]).expectancy,.01);
  assert.equal(simpleResultSummary([{pnl:-.01},{pnl:0}]).expectancy,-.01);
  for(const field of ['final_balance','max_drawdown','max_drawdown_pct','deposits','withdrawals','return_pct'])assert.equal(field in summary,false);
  const empty=simpleResultSummary([]);assert.equal(empty.total_trades,0);assert.equal(empty.net_profit,0);assert.equal(empty.profit_factor,null);
});

test('simple entries support Long/Short and validated sessions with shared display labels',()=>{
  const newTrade=buildSimpleTradePayload({date:'2026-11-28',pnl:'+100',side:'short',session:'london'});
  assert.equal(newTrade.side,'short');assert.equal(newTrade.session,'london');assert.equal(newTrade.symbol,'XAUUSD');
  assert.equal(tradeSideLabel(newTrade.side),'Short');assert.equal(tradeSideLabel('long'),'Long');assert.equal(tradeSideLabel(null),'Not set');
  const labels={unspecified:'Not set',asia:'Asia',london:'London',new_york:'New York',overlap:'London / New York',other:'Other'};
  for(const[session,label]of Object.entries(labels)){
    assert.equal(buildSimpleTradePayload({date:'2026-11-28',pnl:0,session}).session,session);
    assert.equal(tradeSessionLabel(session),label);
  }
  assert.equal(tradeSessionLabel('invalid'),'Not set');
  for(const side of ['buy','sell','LONG','',null,undefined,1])
    assert.throws(()=>buildSimpleTradePayload({date:'2026-11-28',pnl:1,side}),/Long or Short/);
  for(const session of ['New York','LONDON','',null,undefined,1])
    assert.throws(()=>buildSimpleTradePayload({date:'2026-11-28',pnl:1,session}),/valid trading session/);
});

test('metadata-only direction/session changes preserve percentage, fixed risk and dated partial accounting exactly',()=>{
  const profile={starting_balance:1000,risk_percent:1},raw=[
    {id:'percent',date:'2026-11-25',time:'10:00',side:'long',session:'asia',symbol:'EURUSD',risk_percent:1,planned_rr:2,outcome:'win'},
    {id:'cash',date:'2026-11-26',time:'09:30',side:'long',session:'asia',symbol:'GBPUSD',risk_percent:1,risk_amount_input:25,planned_rr:2,outcome:'loss'},
    {id:'partials',date:'2026-11-28',time:'12:00',side:'long',session:'asia',symbol:'XAUUSD',actual_pnl_input:8.6,status:'partial',remaining_percent:50,
      opened_at:'2026-11-28T10:00',notes:'Keep private',review:{lessons:'Keep'},setup_tags:['Keep'],
      partial_closes:[{date:'2026-11-29',time:'12:00',tp_hit:1,pnl:5.4},{date:'2026-12-02',time:'15:00',tp_hit:2,pnl:3.2}]},
  ];
  const funding=[{id:'deposit',date:'2026-11-20',time:'12:00',type:'deposit',amount:100}],before=replayTrades(profile,raw,funding);
  const edits=new Map(before.trades.map(current=>{
    assert.deepEqual(buildSimpleTradePayload({date:getSimpleTradeDate(current),pnl:current.pnl,side:current.side,session:current.session},current),{});
    const edit=buildSimpleTradePayload({date:getSimpleTradeDate(current),pnl:current.pnl,side:'short',session:'london'},current);
    assert.deepEqual(edit,{side:'short',session:'london'});return[current.id,edit];
  }));
  const next=raw.map(row=>({...row,...edits.get(row.id)})),after=replayTrades(profile,next,funding);
  assert.equal(after.final_balance,before.final_balance);assert.deepEqual(after.summary,before.summary);
  const financialEvents=ledger=>ledger.cash_events.map(({side,session,...event})=>event);
  assert.deepEqual(financialEvents(after),financialEvents(before));
  assert.equal(next[0].actual_pnl_input,undefined);assert.equal(next[0].risk_percent,1);assert.equal(next[1].risk_amount_input,25);
  assert.deepEqual(next[2].partial_closes,raw[2].partial_closes);assert.equal(next[2].status,'partial');assert.equal(next[2].opened_at,raw[2].opened_at);
  assert.equal(after.trades.every(row=>row.side==='short'&&row.session==='london'),true);
  const changed=buildSimpleTradePayload({date:'2026-12-03',pnl:-89,side:'short',session:'new_york'},before.trades.find(row=>row.id==='partials'));
  assert.deepEqual(changed,{date:'2026-12-03',actual_pnl:-89,partial_closes:[],status:'closed',remaining_percent:0,side:'short',session:'new_york'});
});
