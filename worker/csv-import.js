// Trade-result CSV import. This parses data only: no evaluation, network, or storage.
import {moneyCents, MAX_CASH_RISK} from './domain.js';

export const CSV_IMPORT_LIMIT = 512 * 1024;
const MAX_ROWS = 1000, MAX_TRADES = 500;
const FIELDS = ['date','time','pnl','symbol','side','group_id','tp_hit','session','type'];
const normalize = value => String(value).trim().toLowerCase().replace(/[^a-z0-9]/g, '');
const ALIASES = {
  date: ['closeddatetime','closedatetime','closingdatetime','closedtime','exittime','closingtime','closetime','exitdatetime','dateandtime','datetime','closeddate','closingdate','exitdate','closedate','date'],
  time: ['closetimeonly','exittimeonly','time'],
  pnl: ['netpnlusd','netplusd','netprofitusd','profitusd','netpnl','netpl','netprofit','realizedpnl','realizedpl','realizedprofitloss','realizedprofit','profitloss','pnl','pl','profit','actualpnl'],
  symbol: ['symbol','ticker','instrument','market'],
  side: ['positionside','direction','side','marketposition'],
  group_id: ['positionid','trade','tradenumber','tradeid'],
  tp_hit: ['tphit','tpstage','takeprofit','tp'],
  session: ['session','tradingsession'],
  type: ['type','tradetype','entryexit'],
};

function fail(message, line) { throw new Error(line ? `CSV line ${line}: ${message}` : message); }

function readCsv(csv) {
  if (typeof csv !== 'string') fail('CSV must be text.');
  if (new TextEncoder().encode(csv).byteLength > CSV_IMPORT_LIMIT) fail('CSV must be no larger than 512 KB.');
  if (/[\u0000]/.test(csv)) fail('CSV contains an invalid null character.');
  csv = csv.replace(/^\uFEFF/, '');
  // Count only delimiters outside quoted header cells.
  const counts = new Map([[',',0],['\t',0],[';',0]]); let quoted = false;
  for (let i = 0; i < csv.length; i++) {
    const ch = csv[i];
    if (ch === '"') { if (quoted && csv[i+1] === '"') i++; else quoted = !quoted; }
    else if (!quoted && (ch === '\n' || ch === '\r')) break;
    else if (!quoted && counts.has(ch)) counts.set(ch, counts.get(ch)+1);
  }
  const delimiter = [...counts].sort((a,b) => b[1]-a[1])[0][0];
  const rows = []; let cells = [], value = '', inQuotes = false, closedQuote = false, line = 1, rowLine = 1;
  function endCell() { cells.push(value); value = ''; closedQuote = false; }
  function endRow() {
    endCell(); if (cells.some(cell => cell.trim())) rows.push({cells, line:rowLine}); cells=[];
    if (rows.length > MAX_ROWS+1) fail('CSV supports at most 1,000 data rows.');
  }
  for (let i = 0; i < csv.length; i++) {
    const ch = csv[i];
    if (inQuotes) {
      if (ch === '"') { if (csv[i+1] === '"') { value+='"'; i++; } else { inQuotes=false; closedQuote=true; } }
      else { value+=ch; if (ch === '\n' || (ch === '\r' && csv[i+1] !== '\n')) line++; }
    } else if (ch === '"') {
      if (value.length || closedQuote) fail('Unexpected quote in an unquoted cell.', line);
      inQuotes=true;
    } else if (ch === delimiter) endCell();
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && csv[i+1] === '\n') i++;
      endRow(); line++; rowLine=line;
    } else if (closedQuote) {
      if (!/[ \t]/.test(ch)) fail('Unexpected text after a quoted cell.', line);
    } else value+=ch;
  }
  if (inQuotes) fail('Unclosed quoted CSV cell.', rowLine);
  if (value.length || cells.length || closedQuote) endRow();
  if (!rows.length) fail('Choose a CSV with a header and closed-trade rows.');
  const headers = rows.shift().cells.map(cell => cell.trim());
  if (headers.length < 2 || headers.length > 100) fail('CSV must have between 2 and 100 named columns.');
  if (headers.some(header => !header || header.length > 150)) fail('CSV columns need nonempty names of at most 150 characters.');
  if (new Set(headers.map(header => header.toLowerCase())).size !== headers.length) fail('CSV column names must be unique.');
  for (const row of rows) if (row.cells.length !== headers.length) fail(`Expected ${headers.length} columns, found ${row.cells.length}.`, row.line);
  if (!rows.length) fail('CSV has no data rows.');
  const auto_mapping = {};
  for (const field of FIELDS) {
    // Currency-value columns are eligible; percentage/cumulative columns never are.
    auto_mapping[field] = ALIASES[field].map(alias => headers.find(header =>
      normalize(header) === alias && (field !== 'pnl' || !/%|percent|cumul|gross/i.test(header)))).find(Boolean) || '';
  }
  return {headers, auto_mapping, rows};
}

export function inspectTradeCsv(csv) {
  const {headers, auto_mapping, rows} = readCsv(csv);
  return {headers, auto_mapping, row_count:rows.length};
}

function clock(raw, line) {
  const match = String(raw).trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?\s*(AM|PM)?$/i);
  if (!match) fail('Time must use HH:MM, optionally seconds or AM/PM.', line);
  let hour = +match[1]; const minute=+match[2], second=+(match[3] || 0);
  if (match[4]) { if (hour < 1 || hour > 12) fail('Invalid 12-hour time.',line); hour=hour%12+(match[4].toUpperCase()==='PM'?12:0); }
  if (hour > 23 || minute > 59 || second > 59) fail('Invalid close time.',line);
  return `${String(hour).padStart(2,'0')}:${String(minute).padStart(2,'0')}`;
}

function validDate(year, month, day, line) {
  const value=`${String(year).padStart(4,'0')}-${String(month).padStart(2,'0')}-${String(day).padStart(2,'0')}`;
  const parsed = new Date(value+'T00:00:00Z');
  if (year < 1900 || year > 2100 || !Number.isFinite(+parsed) || parsed.toISOString().slice(0,10)!==value) fail('Invalid close date; use a date between 1900 and 2100.',line);
  return value;
}

const MONTHS = ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];
const FULL_MONTHS = ['january','february','march','april','may','june','july','august','september','october','november','december'];
function dateTime(raw, format, line) {
  let value=String(raw).trim(), datePart=value, time='';
  // Keep the exported wall clock. No timezone is silently converted.
  const suffix=value.match(/[ T](\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?\s*(?:AM|PM)?)(?:\s*(Z|[+-]\d{2}:?\d{2}|UTC|GMT))?$/i);
  if (suffix?.[2] && /^[+-]/.test(suffix[2])) {
    const digits=suffix[2].slice(1).replace(':','');
    if (+digits.slice(0,2)>23 || +digits.slice(2)>59) fail('Invalid timezone offset in close date/time.',line);
  }
  if (suffix) { time=clock(suffix[1],line); datePart=value.slice(0,suffix.index).trim(); }
  let match=datePart.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
  if (match) return {date:validDate(+match[1],+match[2],+match[3],line),time,zone:Boolean(suffix?.[2])};
  match=datePart.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/);
  if (match) {
    let a=+match[1],b=+match[2],day,month;
    if (format==='auto' && a<=12 && b<=12 && a!==b) fail('Ambiguous numeric date. Choose MDY or DMY before importing.',line);
    if (format==='mdy' || (format==='auto' && a<=12)) {month=a;day=b;} else {day=a;month=b;}
    return {date:validDate(+match[3],month,day,line),time,zone:Boolean(suffix?.[2])};
  }
  match=datePart.match(/^(\d{1,2})[ -]([A-Za-z]+)[ ,.-]+(\d{4})$/) || datePart.match(/^([A-Za-z]+)[ -](\d{1,2}),?\s+(\d{4})$/);
  if (match) {
    const firstIsDay=/^\d+$/.test(match[1]),name=(firstIsDay?match[2]:match[1]).toLowerCase();
    const month=(MONTHS.includes(name)?MONTHS.indexOf(name):FULL_MONTHS.includes(name)?FULL_MONTHS.indexOf(name):name==='sept'?8:-1)+1;
    return {date:validDate(+match[3],month,+(firstIsDay?match[1]:match[2]),line),time,zone:Boolean(suffix?.[2])};
  }
  fail('Unsupported close date. Use ISO YYYY-MM-DD or select MDY/DMY for numeric dates.',line);
}

function money(raw,line) {
  let text=String(raw).trim().replace(/\u2212/g,'-'),negative=false;
  if (/^\(.*\)$/.test(text)) {negative=true;text=text.slice(1,-1).trim();}
  text=text.replace(/^(?:USD|US\$|\$)\s*/i,'').replace(/\s*(?:USD|US\$|\$)$/i,'').trim();
  // Permit a leading sign before a currency marker too.
  text=text.replace(/^([+-])\s*(?:USD|US\$|\$)\s*/i,'$1').replace(/[\u00a0\u202f]/g,' ');
  if (negative && /^[+-]/.test(text)) fail('P&L has conflicting signs.',line);
  if (/%|[a-zA-Z]|[^\d.,+\- ]/.test(text)) fail('P&L must be a signed net dollar amount, not a percentage or formula.',line);
  if (text.includes(' ')) {
    if (!/^[+-]?\d{1,3}(?: \d{3})+(?:[.,]\d+)?$/.test(text)) fail('Invalid P&L digit grouping.',line);
    text=text.replace(/ /g,'');
  }
  const comma=text.includes(','),dot=text.includes('.');
  if (comma && dot) {
    const decimal=text.lastIndexOf(',')>text.lastIndexOf('.')?',':'.',group=decimal===','?'.':',';
    const pattern=decimal===','?/^[+-]?\d{1,3}(?:\.\d{3})+,\d+$/:/^[+-]?\d{1,3}(?:,\d{3})+\.\d+$/;
    if (!pattern.test(text)) fail('Invalid P&L decimal/grouping format.',line);
    text=text.split(group).join('').replace(decimal,'.');
  } else if (comma) {
    const commas=(text.match(/,/g)||[]).length;
    if (commas===1 && /^[+-]?\d+,\d{1,2}$/.test(text)) text=text.replace(',','.');
    else if (commas>1 && /^[+-]?\d{1,3}(?:,\d{3})+$/.test(text)) text=text.replace(/,/g,'');
    else fail('Ambiguous comma P&L. Use a decimal point, two decimal places, or explicit thousands and decimal separators.',line);
  }
  if (!/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(text)) fail('P&L must be a finite signed net dollar amount.',line);
  const amount=Number(text)*(negative?-1:1);
  if (!Number.isFinite(amount)||Math.abs(amount)>MAX_CASH_RISK) fail('P&L exceeds the supported money range.',line);
  return moneyCents(amount)/100;
}

function direction(raw,line) {
  const value=String(raw).trim().toLowerCase();
  const long=/\b(long|buy)\b/.test(value),short=/\b(short|sell)\b/.test(value);
  if (long && short) fail('Direction is ambiguous; map an unambiguous position direction column.',line);
  if (long) return 'long';
  if (short) return 'short';
  fail('Direction must identify long/buy or short/sell; map a direction column or choose a default.',line);
}

function target(raw,line) {
  const value=String(raw).trim(); if(!value)return null;
  if (/^(?:no\s*tp|sl|stop\s*loss|other(?:\s*close)?)$/i.test(value))return 0;
  const match=value.match(/^(?:TP\s*)?(\d+)$/i),number=match?+match[1]:NaN;
  if(!Number.isInteger(number)||number<0||number>1000)fail('TP must be unrecorded, No TP/SL, or a whole target number from 0 to 1000.',line);
  return number;
}

function session(raw,line) {
  const value=normalize(raw),map={asia:'asia',tokyo:'asia',london:'london',newyork:'new_york',ny:'new_york',overlap:'overlap',londonnewyork:'overlap',other:'other',unspecified:'unspecified',notset:'unspecified','':'unspecified'};
  if(!Object.hasOwn(map,value))fail('Unknown session label. Map Asia, London, New York, overlap, Other, or Not set.',line);
  return map[value];
}

export function parseTradeCsv(csv, options={}) {
  const {headers,auto_mapping,rows}=readCsv(csv);
  if (!options || typeof options!=='object' || Array.isArray(options)) fail('CSV import options must be an object.');
  const format=options.date_format??'auto';if(!['auto','mdy','dmy'].includes(format))fail('Date format must be auto, mdy, or dmy.');
  const override=options.mapping??{};
  if (!override||typeof override!=='object'||Array.isArray(override))fail('Column mapping must be an object.');
  for(const [key,value]of Object.entries(override))if(!FIELDS.includes(key)||typeof value!=='string'||(value&&!headers.includes(value)))fail(`Invalid column mapping: ${key}. Choose a CSV header or leave it blank.`);
  const mapping={...auto_mapping,...override};
  if(!mapping.date||!mapping.pnl)fail('Map a close date/date-time column and a net P&L amount column.');
  if (/%|percent|cumul|gross/i.test(mapping.pnl))fail('Choose a net P&L amount column, not percent, cumulative, or gross P&L.');
  if (/\b(?:EUR|GBP|JPY|CHF|CAD|AUD|NZD|CNY|CNH|HKD|SGD|KRW|INR|PHP|THB|IDR|MYR|VND|RUB|TRY|BRL|MXN|ZAR|SEK|NOK|DKK|PLN|CZK|HUF|AED|SAR|BTC|ETH|USDT|USDC)\b|[€£¥₹₱]|(?:C|A|NZ|HK|SG)\$/i.test(mapping.pnl))
    fail('The mapped P&L column indicates a non-USD currency. Convert net results to USD before importing; no currency conversion is performed.');
  const at=Object.fromEntries(FIELDS.map(field=>[field,mapping[field]?headers.indexOf(mapping[field]):-1]));
  // Order/execution IDs distinguish individual closes, never parent positions.
  const closeIdIndex=headers.findIndex(header=>['orderid','executionid','dealid'].includes(normalize(header)));
  const cell=(row,field)=>at[field]<0?'':row.cells[at[field]].trim();
  const warnings=[],warn=message=>{if(!warnings.includes(message))warnings.push(message);};
  const hasEntryExit=Boolean(mapping.type)&&rows.some(row=>/\b(entry|enter|exit|close|closed|closing)\b/i.test(cell(row,'type')));
  const groups=new Map();let skipped=0;
  for(const row of rows) {
    const type=cell(row,'type'),rawPnl=cell(row,'pnl');
    if(mapping.type && hasEntryExit && !/\b(exit|close|closed|closing)\b/i.test(type)) {skipped++;continue;}
    if(!rawPnl||/^(?:n\/a|na|--|\u2014)$/i.test(rawPnl)){skipped++;continue;}
    try {
      const parsed=dateTime(cell(row,'date'),format,row.line),time=cell(row,'time')?clock(cell(row,'time'),row.line):parsed.time||'00:00';
      if(!parsed.time&&!cell(row,'time'))warn('Rows without a close time use 00:00. Verify the dates before importing.');
      if(parsed.zone)warn('Exported wall-clock dates and times are retained; timezone suffixes are not converted.');
      if(/\d{1,2}:\d{2}:\d{2}/.test(cell(row,'date')+' '+cell(row,'time')))warn('Close times are kept to minute precision, matching the journal.');
      const symbol=String(cell(row,'symbol')||options.default_symbol||'').trim().toUpperCase();
      if(!/^[A-Z0-9][A-Z0-9._:/-]{0,19}$/.test(symbol))fail('Map a symbol column or choose an explicit instrument (up to 20 ticker characters).',row.line);
      const side=direction(cell(row,'side')||(/\b(long|short|buy|sell)\b/i.test(type)?type:'')||options.default_side||'',row.line);
      const amount=money(rawPnl,row.line),tp=target(cell(row,'tp_hit'),row.line),chosenSession=session(cell(row,'session'),row.line),group=cell(row,'group_id');
      if(group.length>200)fail('Group ID must be at most 200 characters.',row.line);
      const closeId=closeIdIndex<0?'':row.cells[closeIdIndex].trim();
      if(closeId.length>200)fail('Order/execution ID must be at most 200 characters.',row.line);
      const item={date:parsed.date,time,symbol,side,session:chosenSession,pnl:amount,tp_hit:tp,line:row.line,closeId};
      const identity=group?JSON.stringify(['group',group]):JSON.stringify(closeId?['close',closeId,symbol,side]:['row',item.date,item.time,symbol,side,amount,tp]);
      if(!groups.has(identity))groups.set(identity,{group,items:[]});
      const parent=groups.get(identity);
      const sameClose=closeId?parent.items.find(old=>old.closeId===closeId):null;
      if(sameClose && ['date','time','symbol','side','pnl','tp_hit','session'].some(key=>sameClose[key]!==item[key]))fail('The same order/execution ID has conflicting close values.',row.line);
      if(sameClose || (parent.items.length && !group)){skipped++;warn('Repeated identical close rows were collapsed to avoid double counting.');continue;}
      if(parent.items.length && parent.items.some(old=>old.symbol!==symbol||old.side!==side||old.session!==chosenSession))fail('Rows sharing a group ID must agree on instrument, direction, and session.',row.line);
      parent.items.push(item);if(parent.items.length>50)fail('A grouped trade supports at most 50 close rows.',row.line);
    } catch(error) {if(/^CSV line /.test(error.message))throw error;fail(error.message,row.line);}
  }
  if(hasEntryExit)warn('Entry/non-close rows are skipped; only explicit exit/close rows with recorded P&L are imported.');
  else if(mapping.type)warn('No entry/exit markers were found. Every row with net P&L is treated as a closed result; verify the preview.');
  if(!mapping.group_id)warn('No reliable position/trade group is mapped. Each distinct result row imports as a separate trade.');
  if(mapping.group_id)warn('An existing group with the same instrument, direction, and first close is skipped on later imports, even if its exported totals change. Verify reused IDs or changed first-close times; use the journal editor for corrections.');
  warn('Amounts are imported as net USD results; fees are not deducted again. Verify currency, direction, and dates in the preview.');
  const trades=[...groups.values()].map(({group,items})=>{
    items.sort((a,b)=>(a.date+'T'+a.time).localeCompare(b.date+'T'+b.time)||a.line-b.line);
    const first=items[0],last=items.at(-1),base={date:first.date,time:first.time,symbol:first.symbol,side:first.side,session:first.session,planned_rr:null,status:'closed'};
    const seed=group?['csv-group-v1',normalize(mapping.group_id),group,first.symbol,first.side,first.date,first.time]:first.closeId?['csv-close-v1',first.closeId,first.symbol,first.side]:['csv-row-v1',first.date,first.time,first.symbol,first.side,first.pnl,first.tp_hit];
    const result={...base,...(items.length>1?{partial_closes:items.map(({date,time,pnl,tp_hit})=>({date,time,pnl,tp_hit}))}:{actual_pnl:first.pnl,tp_hit:first.tp_hit}),import_key_seed:JSON.stringify(seed),import_lines:items.map(item=>item.line)};
    // Check the grouped signed-cent total without unsafe intermediate addition.
    const total=items.reduce((sum,item)=>sum+BigInt(moneyCents(item.pnl)),0n);
    if(total>BigInt(moneyCents(MAX_CASH_RISK))||total< -BigInt(moneyCents(MAX_CASH_RISK)))fail('Grouped P&L exceeds the supported money range.',last.line);
    return result;
  });
  if(trades.length>MAX_TRADES)fail('One import supports at most 500 parent trades.');
  if(!trades.length)fail('No closed-result rows with net P&L were found. Check the mapped columns and report tab.');
  return {trades,warnings,skipped_rows:skipped,row_count:rows.length};
}
