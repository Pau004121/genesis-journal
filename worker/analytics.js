import {summarizeTrades, closeEventDrawdown} from './domain.js';

const SESSION_LABELS = {asia:'Asia',london:'London',new_york:'New York',overlap:'London / New York',other:'Other',unspecified:'Not set'};
const MAX_GROUPS = 200;

/** Period projections keep one parent per group; a setup tag may overlap other tags. */
export function buildAnalytics(periodTrades = [], openingPerformanceBalance = 25000, selectedCloseEvents = []) {
  const eligible = periodTrades.filter(trade => typeof trade.pnl === 'number' && Number.isFinite(trade.pnl));
  const eventIndex = new Map();
  selectedCloseEvents.forEach((event,index) => {
    const key = String(event.trade_id ?? event.id);
    if (!eventIndex.has(key)) eventIndex.set(key,[]);
    eventIndex.get(key).push({event,index});
  });
  function rows(kind) {
    const groups = new Map();
    for (const trade of eligible) {
      let entries;
      if (kind === 'sessions') {
        const key = Object.hasOwn(SESSION_LABELS,trade.session) ? trade.session : 'unspecified';
        entries = [[key,SESSION_LABELS[key]]];
      } else if (kind === 'instruments') {
        const symbol = String(trade.symbol || 'Unknown').toUpperCase(); entries = [[symbol,symbol]];
      } else {
        const tags = new Map();
        for (const tag of Array.isArray(trade.setup_tags) ? trade.setup_tags : [])
          if (typeof tag === 'string' && tag.trim()) tags.set(tag.trim().toLowerCase(),tags.get(tag.trim().toLowerCase()) || tag.trim());
        entries = tags.size ? [...tags] : [['','Untagged']];
      }
      for (const [key,label] of entries) {
        if (!groups.has(key)) groups.set(key,{key,label,trades:new Map()});
        groups.get(key).trades.set(String(trade.id),trade);
      }
    }
    const active = [...groups.values()].sort((a,b) => b.trades.size-a.trades.size || a.key.localeCompare(b.key)).slice(0,MAX_GROUPS);
    const results = active.map(group => {
      const members = [...group.trades.values()];
      const events = [...group.trades.keys()].flatMap(id => eventIndex.get(id) || [])
        .sort((a,b) => String(a.event.exit_time).localeCompare(String(b.event.exit_time)) || a.index-b.index).map(item => item.event);
      const summary = summarizeTrades(members,openingPerformanceBalance);
      return {key:group.key,label:group.label,trade_count:members.length,closed_trades:summary.total_trades,
        ...summary,...closeEventDrawdown(events,openingPerformanceBalance)};
    }).sort((a,b) => b.trade_count-a.trade_count || b.net_profit-a.net_profit || a.key.localeCompare(b.key));
    return {rows:results,total:groups.size};
  }
  const sessions=rows('sessions'),instruments=rows('instruments'),setups=rows('setups');
  return {sessions:sessions.rows,instruments:instruments.rows,setups:setups.rows,
    group_totals:{sessions:sessions.total,instruments:instruments.total,setups:setups.total},
    truncated:{sessions:sessions.total>MAX_GROUPS,instruments:instruments.total>MAX_GROUPS,setups:setups.total>MAX_GROUPS}};
}
