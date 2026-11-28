import test from 'node:test';
import assert from 'node:assert/strict';
import {inspectTradeCsv,parseTradeCsv,CSV_IMPORT_LIMIT} from '../worker/csv-import.js';
import {replayTrades} from '../worker/domain.js';

const parse=(body,options={})=>parseTradeCsv(body,{...options});
const header='Date,Time,Symbol,Side,Net P&L,TP';
const row='2026-11-28,08:30,EURUSD,long,5.40,1';

test('inspection handles BOM and chooses amount rather than percentage/cumulative columns',()=>{
  const result=inspectTradeCsv('\uFEFFTrade #,Type,Date/Time,Net P&L USD,Net P&L %,Cumulative P&L USD\n1,Exit long,2026-11-28 10:30,5.4,1,5.4');
  assert.deepEqual(result.auto_mapping,{date:'Date/Time',time:'',pnl:'Net P&L USD',symbol:'',side:'',group_id:'Trade #',tp_hit:'',session:'',type:'Type'});
  assert.equal(result.row_count,1);
});

test('strategy exit rows import once and entry P&L rows are excluded',()=>{
  const csv='Trade #,Type,Date/Time,Net P&L USD,Commission\n1,Exit long,2026-11-28 10:30,5.40,2\n1,Entry long,2026-11-27 09:00,5.40,2';
  const result=parse(csv,{default_symbol:'NASDAQ:AAPL'});
  assert.equal(result.trades.length,1);assert.equal(result.skipped_rows,1);
  assert.equal(result.trades[0].actual_pnl,5.4);assert.equal(result.trades[0].symbol,'NASDAQ:AAPL');assert.equal(result.trades[0].side,'long');
  assert.deepEqual(result.trades[0].import_lines,[2]);assert.match(result.warnings.join(' '),/fees are not deducted again/);
  assert.throws(()=>parse(csv),/explicit instrument/);
});

test('grouped closes keep dates, exact half-up cents, tags and chronological parent anchor',()=>{
  const csv='Position ID,Close date,Time,Symbol,Side,Net P&L,TP,Session\np1,2026-12-01,00:01,EURUSD,long,3.205,TP2,London\np1,2026-11-30,23:59,EURUSD,long,5.405,TP1,London';
  const result=parse(csv),trade=result.trades[0];assert.equal(result.trades.length,1);
  assert.equal(trade.date,'2026-11-30');assert.equal(trade.time,'23:59');assert.equal(trade.status,'closed');
  assert.deepEqual(trade.partial_closes,[{date:'2026-11-30',time:'23:59',pnl:5.41,tp_hit:1},{date:'2026-12-01',time:'00:01',pnl:3.21,tp_hit:2}]);
  assert.deepEqual(trade.import_lines,[3,2]);assert.equal(trade.session,'london');
  const replay=replayTrades({starting_balance:100},[{...trade,id:'import',actual_pnl_input:8.62}]);
  assert.equal(replay.final_balance,108.62);assert.equal(replay.close_events.length,2);assert.equal(replay.summary.total_trades,1);
});

test('stable group seed ignores reordered rows and later appended closes',()=>{
  const csv='Position ID,Date,Symbol,Side,PnL\np1,2026-11-28,EURUSD,long,1\np1,2026-11-29,EURUSD,long,2';
  const first=parse(csv).trades[0],reordered=parse(csv.split('\n').slice(0,1).concat(csv.split('\n').slice(1).reverse()).join('\n')).trades[0];
  const appended=parse(csv+'\np1,2026-11-30,EURUSD,long,3').trades[0];
  assert.equal(first.import_key_seed,reordered.import_key_seed);assert.equal(first.import_key_seed,appended.import_key_seed);
  assert.match(parse(csv).warnings.join(' '),/even if its exported totals change/);
});

test('reused strategy trade numbers on different close dates are distinct import identities',()=>{
  const make=date=>parse(`Trade #,Type,Date/Time,Net P&L USD\n1,Exit long,${date} 10:30,5.40`,{default_symbol:'EURUSD'}).trades[0];
  assert.notEqual(make('2026-11-28').import_key_seed,make('2026-12-01').import_key_seed);
});

test('order IDs distinguish closes without grouping them and reject conflicting identities',()=>{
  const csv='Order ID,Date,Symbol,Side,PnL\na,2026-11-28,EURUSD,long,5\nb,2026-11-28,EURUSD,long,5';
  const result=parse(csv);assert.equal(result.trades.length,2);assert.notEqual(result.trades[0].import_key_seed,result.trades[1].import_key_seed);
  const repeated=parse(csv+'\na,2026-11-28,EURUSD,long,5');assert.equal(repeated.trades.length,2);assert.equal(repeated.skipped_rows,1);
  assert.throws(()=>parse(csv+'\na,2026-11-28,EURUSD,long,6'),/conflicting close values/);
});

test('ungrouped exact duplicates collapse with warning and stable scalar fingerprints',()=>{
  const result=parse(header+'\n'+row+'\n'+row);assert.equal(result.trades.length,1);assert.equal(result.skipped_rows,1);
  assert.match(result.warnings.join(' '),/Repeated identical/);
  const again=parse(header+'\n'+row).trades[0];assert.equal(result.trades[0].import_key_seed,again.import_key_seed);
});

test('semicolon and tab CSV support quoted money, escaped quotes and multiline unused text',()=>{
  const semi=parse('Date;Symbol;Side;Net P&L;Memo\n2026-11-28;EURUSD;long;"USD 1.234,56";"a; b\nHe said ""done"""');
  assert.equal(semi.trades[0].actual_pnl,1234.56);assert.deepEqual(semi.trades[0].import_lines,[2]);
  const tab=parse('Date\tSymbol\tSide\tPnL\n2026-11-28\tEURUSD\tshort\t(2.25)');assert.equal(tab.trades[0].actual_pnl,-2.25);
});

test('explicit mapping overrides aliases and does not evaluate formula-like text',()=>{
  const csv='When,Instrument,Direction,Result,Group\n2026-11-28,GBPUSD,Sell,-4.5,x';
  const result=parse(csv,{mapping:{date:'When',pnl:'Result',group_id:'Group'}});assert.equal(result.trades[0].side,'short');assert.equal(result.trades[0].actual_pnl,-4.5);
  assert.throws(()=>parse(csv,{mapping:{date:'missing'}}),/Invalid column mapping/);
  assert.throws(()=>parse(header+'\n2026-11-28,08:30,EURUSD,long,=1+2,1'),/percentage or formula/);
  assert.throws(()=>parse(csv,{mapping:{pnl:'Result',date:'When',__unknown:'Group'}}),/Invalid column mapping/);
});

test('ambiguous numeric dates require explicit MDY/DMY, ISO and unambiguous numeric stay safe',()=>{
  const csv=header+'\n03/04/2026,08:30,EURUSD,long,0,0';
  assert.throws(()=>parse(csv),/Ambiguous numeric date.*MDY or DMY/);
  assert.equal(parse(csv,{date_format:'mdy'}).trades[0].date,'2026-03-04');assert.equal(parse(csv,{date_format:'dmy'}).trades[0].date,'2026-04-03');
  assert.equal(parse(csv.replace('03/04/2026','13/04/2026')).trades[0].date,'2026-04-13');
  assert.equal(parse(csv.replace('03/04/2026','04/13/2026')).trades[0].date,'2026-04-13');
  assert.equal(parse(csv.replace('03/04/2026','04/04/2026')).trades[0].date,'2026-04-04');
  assert.throws(()=>parse(csv,{date_format:'ymd'}),/Date format/);
});

test('English month dates, AM/PM, ISO timezone wall clock and missing time warnings',()=>{
  assert.equal(parse(header+'\n28 Nov 2026,1:05 PM,EURUSD,long,1,').trades[0].time,'13:05');
  assert.equal(parse(header+'\n"Nov 28, 2026",12:05 AM,EURUSD,long,1,').trades[0].date,'2026-11-28');
  const iso=parse('Date,Symbol,Side,PnL\n2026-11-28T23:59:20+08:00,EURUSD,long,1');assert.equal(iso.trades[0].date,'2026-11-28');assert.equal(iso.trades[0].time,'23:59');assert.match(iso.warnings.join(' '),/timezone suffixes are not converted/);
  const missing=parse('Date,Symbol,Side,PnL\n2026-11-28,EURUSD,long,1');assert.equal(missing.trades[0].time,'00:00');assert.match(missing.warnings.join(' '),/without a close time/);
});

test('date/time validation rejects rollover and unsupported timestamps with line numbers',()=>{
  for(const bad of ['2026-02-30','1899-12-31','2101-01-01','11-28-26','not-a-date','28 Novelty 2026'])assert.throws(()=>parse(header+'\n'+row.replace('2026-11-28',bad)),/CSV line 2:.*date/i);
  for(const bad of ['24:00','09:60','0:15 PM'])assert.throws(()=>parse(header+'\n'+row.replace('08:30',bad)),/CSV line 2:.*time/i);
  assert.throws(()=>parse('Date,Symbol,Side,PnL\n2026-11-28T08:00+99:99,EURUSD,long,1'),/Invalid timezone offset/);
});

test('net dollars accept currency/sign formats and reject ambiguous commas, percentages and nonfinite values',()=>{
  for(const [value,amount]of [['+$5.40',5.4],['USD -2.25',-2.25],['(3.5)',-3.5],['"1,234.56"',1234.56],['"1 234,56"',1234.56],['"5,40"',5.4],['0',0],['-0.005',-0.01]]){
    assert.equal(parse(header+'\n'+row.replace('5.40',value)).trades[0].actual_pnl,amount);
  }
  for(const value of ['"1,234"','5%','NaN','Infinity','1e3','€5','++2','1.2.3'])assert.throws(()=>parse(header+'\n'+row.replace('5.40',value)),/P&L/);
  assert.throws(()=>parse('Date,Symbol,Side,Net P&L %\n2026-11-28,EURUSD,long,3'),/net P&L amount column/);
  assert.throws(()=>parse('Date,Symbol,Side,Cumulative P&L\n2026-11-28,EURUSD,long,3',{mapping:{pnl:'Cumulative P&L'}}),/not percent, cumulative, or gross/);
  for(const currency of ['EUR','GBP','JPY','PHP','€','USDT'])assert.throws(()=>parse(`Date,Symbol,Side,Net P&L ${currency}\n2026-11-28,EURUSD,long,3`,{mapping:{pnl:`Net P&L ${currency}`}}),/non-USD currency/);
});

test('explicit defaults resolve symbol and non-direction type without guessing',()=>{
  const csv='Date,Type,PnL\n2026-11-28,Market Close,4';assert.throws(()=>parse(csv),/explicit instrument/);
  assert.throws(()=>parse(csv,{default_symbol:'EURUSD'}),/Direction/);
  const result=parse(csv,{default_symbol:'EURUSD',default_side:'short'});assert.equal(result.trades[0].side,'short');assert.equal(result.trades[0].symbol,'EURUSD');
  assert.equal(parse('Date,Type,PnL\n2026-11-28,Long,0',{default_symbol:'EURUSD'}).trades[0].actual_pnl,0);
  assert.throws(()=>parse(header+'\n'+row.replace(',long,',',long/short,')),/Direction is ambiguous/);
});

test('skip absent P&L rows but reject unsupported files and conflicting groups',()=>{
  const result=parse(header+'\n'+row+'\n2026-11-27,09:00,EURUSD,long,,1');assert.equal(result.skipped_rows,1);
  const csv='Position ID,Date,Symbol,Side,PnL\np,2026-11-28,EURUSD,long,1\np,2026-11-29,GBPUSD,long,2';assert.throws(()=>parse(csv),/sharing a group ID must agree/);
  assert.throws(()=>parse('Date,Type,PnL\n2026-11-28,Entry long,4',{default_symbol:'EURUSD'}),/No closed-result rows/);
  assert.throws(()=>parse('Date,Symbol,Side,PnL\n2026-11-28,EURUSD,long,'),/No closed-result rows/);
});

test('CSV syntax, unique headers, width, byte and row bounds are enforced',()=>{
  for(const csv of ['', 'Date,Date\na,b','Date,,PnL\na,b,1','Date,PnL\n"unclosed,1','Date,PnL\na,1,extra','Date,PnL\n"a"extra,1'])assert.throws(()=>inspectTradeCsv(csv));
  assert.throws(()=>inspectTradeCsv('Date,PnL\n'+ 'x'.repeat(CSV_IMPORT_LIMIT)),/512 KB/);
  assert.throws(()=>inspectTradeCsv('Date,PnL\n'+('2026-11-28,1\n').repeat(1001)),/1,000/);
  assert.throws(()=>inspectTradeCsv('Date,PnL\n2026-11-28,\u0000'),/null character/);
});

test('parent and partial-row limits reject oversized grouped and ungrouped imports',()=>{
  const grouped='Position ID,Date,Symbol,Side,PnL\n'+Array.from({length:51},()=> 'p,2026-11-28,EURUSD,long,1').join('\n');assert.throws(()=>parse(grouped),/at most 50/);
  const many='Order ID,Date,Symbol,Side,PnL\n'+Array.from({length:501},(_,i)=>`${i},2026-11-28,EURUSD,long,1`).join('\n');assert.throws(()=>parse(many),/at most 500/);
});
