'use strict';
import { replayTrades as replayJournal, moneyCents, partialCloseTotal } from '../worker/domain.js';
import { getFxSession,formatClock } from './clock.js';

const paths = {
  users:'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2 M13 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0 M22 21v-2a4 4 0 0 0-3-4 M16 3a4 4 0 0 1 0 8',
  activity:'M3 12h4l3-8 4 16 3-8h4',grid:'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
  flask:'M9 3h6 M10 3v6l-6 10a2 2 0 0 0 2 3h12a2 2 0 0 0 2-3L14 9V3 M8 15h8 M10 18h.01',
  book:'M4 3h6a3 3 0 0 1 3 3v15a4 4 0 0 0-4-2H3V3z M13 6a3 3 0 0 1 3-3h5v16h-4a4 4 0 0 0-4 2',
  plus:'M12 5v14 M5 12h14',shield:'M12 3 4 6v6c0 5 8 9 8 9s8-4 8-9V6z M9 12l2 2 4-4',
  lock:'M6 10h12v11H6z M8 10V6a4 4 0 0 1 8 0v4',code:'m8 7-5 5 5 5 M16 7l5 5-5 5 M14 4l-4 16',
  calendar:'M4 5h16v16H4z M8 3v4 M16 3v4 M4 10h16 M8 14h1 M13 14h1 M8 17h1',
  'chevron-left':'m14 6-6 6 6 6','chevron-right':'m10 6 6 6-6 6','chevron-down':'m6 9 6 6 6-6',
  layers:'m12 3 10 5-10 5L2 8z M2 12l10 5 10-5 M2 16l10 5 10-5',database:'M20 6c0 2-16 2-16 0s16-5 16 0z M4 6v6c0 3 16 3 16 0V6 M4 12v6c0 3 16 3 16 0v-6',
  info:'M12 8h.01 M12 11v6 M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0',wallet:'M3 6h17v15H3z M3 6V3h15v3 M16 12h5v5h-5z',
  target:'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0 M18 12a6 6 0 1 1-12 0 6 6 0 0 1 12 0 M14 12a2 2 0 1 1-4 0 2 2 0 0 1 4 0',
  'trending-up':'m3 17 6-6 4 4 8-10 M15 5h6v6','trending-down':'m3 7 6 6 4-4 8 10 M15 19h6v-6',
  percent:'m5 19 14-14 M8 5a3 3 0 1 1-6 0 3 3 0 0 1 6 0 M22 19a3 3 0 1 1-6 0 3 3 0 0 1 6 0',
  external:'M14 3h7v7 M21 3l-9 9 M10 3H3v18h18v-7',cursor:'m4 3 6 18 3-8 8-3z',
  sliders:'M4 7h16 M4 17h16 M8 4v6 M16 14v6',play:'m8 4 13 8-13 8z',upload:'M12 16V3 m-5 5 5-5 5 5 M4 15v6h16v-6',
  download:'M12 3v13 m-5-5 5 5 5-5 M4 16v5h16v-5',search:'M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0 m-2 5 6 6',
  list:'M8 6h13 M8 12h13 M8 18h13 M3 6h.01 M3 12h.01 M3 18h.01',x:'m6 6 12 12 M6 18 18 6',menu:'M3 6h18 M3 12h18 M3 18h18',
  clock:'M12 7v5l3 2 M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0',check:'m5 12 4 4L19 6',dollar:'M12 2v20 M17 6H9a4 4 0 0 0 0 8h6a4 4 0 0 1 0 8H6'
};
const icon = name => `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="${paths[name] || paths.activity}"></path></svg>`;
const $ = selector => document.querySelector(selector);
const $$ = selector => [...document.querySelectorAll(selector)];
const escapeHTML = value => String(value ?? '').replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
function icons(root=document) { root.querySelectorAll('[data-icon]').forEach(el => { el.innerHTML = icon(el.dataset.icon); }); }
const usd = (value, signed=false, digits=2) => `${signed && Number(value)>0 ? '+' : Number(value)<0 ? '−' : ''}$${Math.abs(Number(value)||0).toLocaleString('en-US',{minimumFractionDigits:digits,maximumFractionDigits:digits})}`;
const num = (value,digits=2) => Number(value||0).toLocaleString('en-US',{minimumFractionDigits:digits,maximumFractionDigits:digits});
const knownNumber = value => value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value));
const rformat = value => knownNumber(value)?`${Number(value)>0?'+':Number(value)<0?'−':''}${num(Math.abs(Number(value)))}R`:'—';
const rrformat = (value,digits=2) => knownNumber(value)&&Number(value)>0?`1 : ${num(value,digits)}`:'—';
const tpName = value => value === null || value === undefined || value === '' ? 'Not recorded' : Number(value) === 0 ? 'No TP' : `TP ${Number(value)}`;
const tpChip = value => value === null || value === undefined || value === '' ? '<span class="muted">—</span>' : `<span class="tp-chip">${escapeHTML(tpName(value))}</span>`;
const tone = value => Number(value)>0 ? 'positive' : Number(value)<0 ? 'negative' : '';
const ratio = value => value == null ? '—' : num(value);
const monthTitle = month => new Date(`${month}-01T12:00:00`).toLocaleDateString('en-US',{month:'long',year:'numeric'});
const shortDate = value => new Date(value).toLocaleDateString('en-US',{month:'short',day:'numeric'});
const time = value => new Date(value).toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit'});
const sessionName = value => ({asia:'Asia',london:'London',new_york:'New York',overlap:'London / New York',other:'Other',unspecified:'Not set'})[value]||'Not set';
const sessionChip = value => `<span class="session-chip trade-session-${escapeHTML(value||'unspecified')}">${escapeHTML(sessionName(value))}</span>`;
const fullDate = value => new Date(value).toLocaleDateString('en-US',{month:'short',day:'numeric',year:'numeric'});
let state = {sessionFilter:'all',session:null,ownProfile:null,handle:'demo',community:[],accounts:[],accountId:null,month:'2026-11',view:'overview',data:null,range:'month',filter:'all',search:'',source:'sample',csv:null,result:null,requestId:0};
let toastTimer;
let previousFocus;
let manualEditId = null;
let manualImages = [];
let pendingImages = [];
let manualResultMode='single',partialCloseDraft=[],manualDefaultDay='';
let resetJournalDetail=null,journalResetBusy=false;
let authMode='login',authBusy=false,recoveryCode='',recoveryUsername='',recoveryNext='journal';

async function api(url,body) {
  const response = await fetch(url,body === undefined ? {} : {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  let data;
  try { data = await response.json(); } catch { throw new Error('The server returned an unreadable response. Please try again.'); }
  if (!response.ok) throw new Error(data.error || 'The request could not be completed.');
  return data;
}
function toast(message) { clearTimeout(toastTimer); $('#toast').textContent=message; $('#toast').classList.add('visible'); toastTimer=setTimeout(()=>$('#toast').classList.remove('visible'),4000); }
function savePreferences() { try { localStorage.setItem('genesis-web-preferences',JSON.stringify({handle:state.handle,month:state.month})); } catch {} }
function setView(view,updateHash=true) {
  if (!['overview','backtest','journal','profiles'].includes(view)) view='overview';
  state.view=view; $$('.view').forEach(el=>el.classList.toggle('active',el.id===`view-${view}`));
  $$('.nav-item').forEach(el=>el.classList.toggle('active',el.dataset.view===view));
  $('#breadcrumb-current').textContent={overview:'Overview',backtest:'Backtest studio',journal:'Trade journal',profiles:'Community profiles'}[view];
  $('#sidebar').classList.remove('mobile-open');
  if (updateHash) history.replaceState(null,'',`${location.pathname}${state.handle&&state.handle!=='demo'?'?profile='+encodeURIComponent(state.handle):''}#${view}`);
  if (view==='journal' && state.data) renderJournal();
  if (view==='overview' && state.data) renderEquity();
  if (view==='backtest' && state.result) renderBacktestChart();
  if(view==='profiles')loadCommunity().catch(error=>toast(error.message));
  updateAccessUI();
  window.scrollTo({top:0,behavior:'instant'});
}
async function loadState() {
  const data=await api('/api/session');state.session=data;state.ownProfile=data.profile||null;
  renderAccounts();return data;
}
async function loadAccount() {
  const requestId=++state.requestId;$('#loading').classList.remove('hidden');
  try{
    const endpoint=state.handle==='demo'?`/api/demo?month=${state.month}`:`/api/profile?handle=${encodeURIComponent(state.handle)}&month=${state.month}`;
    const data=await api(endpoint);if(requestId!==state.requestId)return;
    state.data={...data,account:{...data.profile,type:'demo',source:state.handle==='demo'?'demo':'manual',initial_balance:data.profile.starting_balance}};
    state.accountId=data.profile.id;savePreferences();renderOverview();renderJournal();updateAccessUI();
    $('#month-picker').value=state.month;$('#journal-month').value=state.month;return data;
  }catch(error){toast(error.message);throw error;}finally{if(requestId===state.requestId)$('#loading').classList.add('hidden');}
}
async function chooseAccount(handle,month){state.handle=handle;if(month)state.month=month;state.range='month';await loadAccount();renderAccounts();}
function renderAccounts(){
  const p=state.ownProfile;
  $('.profile .avatar').textContent=(p?.display_name||'GJ').slice(0,2).toUpperCase();
  $('.profile strong').textContent=p?.display_name||'Personal workspace';
  $('#account-list').innerHTML=p?`<button class="account-item ${state.handle===p.handle?'selected':''}" data-profile="${escapeHTML(p.handle)}"><span class="account-emoji">${icon('book')}</span><span><strong>${escapeHTML(p.display_name)}</strong><small>@${escapeHTML(p.handle)} · ${p.is_public?'Public':'Private'}</small></span></button><button class="nav-item profile-settings-link" data-edit-profile>${icon('sliders')}Balance settings</button>`:`<div class="sidebar-onboarding"><span class="square-icon">${icon('book')}</span><strong>A journal of your own.</strong><p>Save your trades and track your progress across devices.</p><button class="button secondary" data-edit-profile>Get started</button></div>`;
  const user=state.session?.user;
  if(user)$('#account-list').insertAdjacentHTML('beforeend',`<button class="nav-item profile-settings-link" data-account-security>${icon('shield')}Account security</button>`);
  $('#auth-controls').innerHTML=user?`<button class="profile-user-button" data-edit-profile><span class="avatar small">${escapeHTML((p?.display_name||user.username||'You').slice(0,2).toUpperCase())}</span><span>${escapeHTML(p?.display_name||user.username||'Set up profile')}</span></button><button class="icon-button security-top-button" data-account-security aria-label="Account security" title="Account security">${icon('shield')}</button><button class="signout-link" data-auth-logout>Sign out</button>`:'<button id="signin-link" class="button secondary sign-in-button" data-auth-open>Sign in</button>';
  $$('.profile-action-label').forEach(el=>el.textContent=p?'Profile settings':'Create your profile');
}
function updateAccessUI(){
  const owner=Boolean(state.data?.is_owner);$$('.owner-only').forEach(el=>el.classList.toggle('hidden',!owner));
  const banner=$('#view-access-banner');if(!banner||!state.data)return;
  const p=state.data.profile;
  banner.innerHTML=owner?`<div>${icon('shield')}<span>Your journal · Only you can edit these trades.</span></div><div class="profile-banner-actions">${p.is_public?`<button class="text-button" data-copy-profile>Copy profile link ${icon('external')}</button>`:''}<button class="text-button" data-edit-profile>Balance settings ${icon('sliders')}</button></div>`:`<div>${icon('lock')}<span>${state.handle==='demo'?'Example journal · Illustrative demo trades.':`Viewing @${escapeHTML(p.handle)} · Read only.`}</span></div>${state.ownProfile?`<button class="text-button" data-profile="${escapeHTML(state.ownProfile.handle)}">Open my journal ${icon('external')}</button>`:'<button class="text-button" data-edit-profile>Create your profile '+icon('plus')+'</button>'}`;
  banner.classList.toggle('owner-banner',owner);
}
function openProfileForm(){
  if(!state.session?.user){openAuth('login');return;}
  const form=$('#profile-form');form.reset();const p=state.ownProfile;
  if(p){for(const name of ['display_name','handle','bio','starting_balance'])form.elements.namedItem(name).value=p[name]??'';form.elements.namedItem('is_public').checked=p.is_public;}
  $('#profile-reset-zone').classList.toggle('hidden',!p);$('#profile-dialog-title').textContent=p?'Your starting point.':'Make it your own.';$('#profile-error').classList.add('hidden');$('#profile-dialog').showModal();
}
function clearAuthSecrets(){
  for(const id of ['auth-password','auth-confirm','auth-recovery-input'])document.getElementById(id).value='';
  for(const id of ['auth-password','auth-confirm'])document.getElementById(id).type='password';
  $$('#signin-dialog [data-toggle-password]').forEach(button=>{button.textContent='Show';button.setAttribute('aria-label','Show password');});
}
function clearRecoveryCode(){recoveryCode='';recoveryUsername='';$('#auth-recovery-code').textContent='';$('#recovery-account').textContent='';$('#recovery-saved').checked=false;$('#continue-after-recovery').disabled=true;}
function setAuthBusy(busy){authBusy=busy;$('#auth-form [type="submit"]').disabled=busy;$$('#auth-tabs button,.auth-form-links button').forEach(button=>button.disabled=busy);$('#close-signin-dialog').disabled=busy;}
function setAuthMode(mode='login',username=$('#auth-username').value){
  if(authBusy||recoveryCode)return;
  if(!['login','signup','forgot'].includes(mode))mode='login';authMode=mode;
  const signingUp=mode==='signup',forgot=mode==='forgot';
  $('#auth-form').reset();clearAuthSecrets();$('#auth-username').value=username||'';
  $('#signin-dialog').setAttribute('aria-labelledby','signin-title');$('#auth-entry-pane').classList.remove('hidden');$('#auth-recovery-pane').classList.add('hidden');$('#close-signin-dialog').classList.remove('hidden');
  $('#signin-title').innerHTML=({login:'Welcome back',signup:'Make room for your process',forgot:'Find your way back'})[mode]+'<span class="title-dot">.</span>';
  $('#auth-description').textContent=({login:'Sign in to pick up where your process left off.',signup:'One account for your trades, your progress, and your next idea.',forgot:'Use your saved recovery code to choose a new password. You’ll receive a replacement code.'})[mode];
  $('#auth-submit-label').textContent=({login:'Sign in',signup:'Create account',forgot:'Reset password'})[mode];
  $('#auth-tabs').classList.toggle('hidden',forgot);$$('[data-auth-mode]').forEach(button=>{button.classList.toggle('active',button.dataset.authMode===mode);});
  $('#auth-recovery-field').classList.toggle('hidden',!forgot);$('#auth-recovery-input').disabled=!forgot;$('#auth-recovery-input').required=forgot;
  $('#auth-confirm-field').classList.toggle('hidden',mode==='login');$('#auth-confirm').disabled=mode==='login';$('#auth-confirm').required=mode!=='login';
  $('#auth-password-caption').textContent=forgot?'New password':'Password';$('#auth-password').autocomplete=mode==='login'?'current-password':'new-password';
  $('#auth-password-help').classList.toggle('hidden',mode==='login');$('#auth-username-help').classList.toggle('hidden',!signingUp);
  $('#forgot-password-link').classList.toggle('hidden',mode!=='login');$('#back-to-login-link').classList.toggle('hidden',!forgot);
  $('#auth-error').classList.add('hidden');
  $('#auth-footnote').textContent=mode==='forgot'?'There is no email reset. If you lose both your password and recovery code, this account cannot be recovered.':'Your journal stays connected to your account. Your notes stay private.';
}
function openAuth(mode='login'){
  if(recoveryCode){if(!$('#signin-dialog').open)$('#signin-dialog').showModal();return;}
  closeDrawer();setAuthMode(mode,'');
  if(!$('#signin-dialog').open)$('#signin-dialog').showModal();
}
function showRecoveryCode(code,username,next){
  if(typeof code!=='string'||!code)throw new Error('Your recovery code could not be displayed. Open account security to generate a new one.');
  clearAuthSecrets();recoveryCode=code;recoveryUsername=username||state.session?.user?.username||'Your account';recoveryNext=next;
  $('#signin-dialog').setAttribute('aria-labelledby','recovery-title');$('#auth-entry-pane').classList.add('hidden');$('#auth-recovery-pane').classList.remove('hidden');$('#close-signin-dialog').classList.add('hidden');
  $('#recovery-title').innerHTML=(next==='login'||next==='security'?'Save your replacement code':'Keep your way back')+'<span class="title-dot">.</span>';
  $('#recovery-account').textContent=`Username: ${recoveryUsername}`;$('#auth-recovery-code').textContent=code;$('#recovery-saved').checked=false;$('#continue-after-recovery').disabled=true;
  $('#continue-after-recovery').textContent=next==='login'?'Continue to sign in':next==='security'?'Done':'Continue to journal';
  if(!$('#signin-dialog').open)$('#signin-dialog').showModal();
}
async function refreshAuthenticatedView(openSetup=false){
  await loadState();state.handle=state.ownProfile?.handle||'demo';state.range='month';state.filter='all';state.search='';state.sessionFilter='all';$('#journal-session').value='all';$('#trade-search').value='';
  $$('[data-filter]').forEach(button=>button.classList.toggle('active',button.dataset.filter==='all'));
  await loadAccount();renderAccounts();setView('overview');if(openSetup&&state.session?.user&&!state.ownProfile)openProfileForm();
}
async function submitAuth(event){
  event.preventDefault();if(authBusy)return;const mode=authMode,errorBox=$('#auth-error'),form=event.target;
  errorBox.classList.add('hidden');const password=$('#auth-password').value;
  if(mode!=='login'&&password!==$('#auth-confirm').value){errorBox.textContent='The passwords don’t match. Enter the same password in both fields.';errorBox.classList.remove('hidden');$('#auth-confirm').focus();return;}
  const username=$('#auth-username').value.trim().toLowerCase(),payload={username,password};if(mode==='forgot')payload.recovery_code=$('#auth-recovery-input').value.trim();
  const endpoint=mode==='login'?'login':mode==='forgot'?'reset':'register';setAuthBusy(true);$('#auth-submit-label').textContent=mode==='login'?'Signing in…':mode==='forgot'?'Resetting password…':'Creating your access…';clearAuthSecrets();
  try{
    const result=await api(`/api/auth/${endpoint}`,payload);
    if(mode==='login'){$('#signin-dialog').close();await refreshAuthenticatedView(true);toast('Welcome back. Your journal is ready.');}
    else showRecoveryCode(result.recovery_code,result.user?.username||username,mode==='forgot'?'login':'setup');
  }catch(error){errorBox.textContent=error.message;errorBox.classList.remove('hidden');}
  finally{payload.password='';if(payload.recovery_code)payload.recovery_code='';setAuthBusy(false);$('#auth-submit-label').textContent=({login:'Sign in',signup:'Create account',forgot:'Reset password'})[mode];}
}
function openSecurity(){
  if(!state.session?.user){openAuth('login');return;}closeDrawer();const user=state.session.user;
  $('#security-account-label').textContent=user.username?`Signed in as ${user.username}`:'Your account';
  $('#change-password-form').reset();$('#regenerate-recovery-form').reset();$('#change-password-error').classList.add('hidden');$('#regenerate-recovery-error').classList.add('hidden');
  $('#security-dialog').showModal();
}
async function signOut(){
  const buttons=$$('[data-auth-logout]');buttons.forEach(button=>button.disabled=true);
  try{await api('/api/auth/logout',{});
    closeDrawer();$('#profile-dialog').close();$('#manual-trade-dialog').close();$('#security-dialog').close();clearAuthSecrets();await refreshAuthenticatedView();toast('You’re signed out.');
  }catch(error){toast(error.message);buttons.forEach(button=>button.disabled=false);}
}
async function changePassword(event){
  event.preventDefault();const form=event.target,errorBox=$('#change-password-error'),button=form.querySelector('[type="submit"]');errorBox.classList.add('hidden');
  const payload={current_password:form.elements.namedItem('current_password').value,password:form.elements.namedItem('password').value};
  if(payload.password!==form.elements.namedItem('confirm_password').value){errorBox.textContent='The new passwords don’t match.';errorBox.classList.remove('hidden');return;}
  button.disabled=true;form.reset();try{await api('/api/auth/change-password',payload);await loadState();toast('Password updated. Other sessions have been signed out.');}
  catch(error){errorBox.textContent=error.message;errorBox.classList.remove('hidden');}finally{payload.password='';payload.current_password='';button.disabled=false;}
}
async function replaceRecoveryCode(event){
  event.preventDefault();const form=event.target,errorBox=$('#regenerate-recovery-error'),button=form.querySelector('[type="submit"]');errorBox.classList.add('hidden');
  const payload={password:form.elements.namedItem('password').value};form.reset();button.disabled=true;
  try{const result=await api('/api/auth/recovery-code',payload);$('#security-dialog').close();showRecoveryCode(result.recovery_code,state.session?.user?.username,'security');}
  catch(error){errorBox.textContent=error.message;errorBox.classList.remove('hidden');}finally{payload.password='';button.disabled=false;}
}
async function openJournalReset(){
  if(journalResetBusy)return;const triggers=$$('[data-reset-journal]');triggers.forEach(button=>button.disabled=true);
  try{
    await loadState();if(!state.ownProfile)throw new Error('Create your own profile before resetting a journal.');
    const detail=await api(`/api/profile?handle=${encodeURIComponent(state.ownProfile.handle)}&month=${state.month}`);
    if(!detail.is_owner)throw new Error('Only your own journal can be reset.');resetJournalDetail=detail;
    $('#journal-reset-profile').textContent=`${detail.profile.display_name} · @${detail.profile.handle}`;
    $('#reset-trade-count').textContent=detail.trades.length;
    $('#reset-image-count').textContent=new Set(detail.trades.flatMap(trade=>(trade.images||[]).map(image=>image.id))).size;
    $('#reset-starting-balance').textContent=usd(detail.profile.starting_balance);
    $('#journal-reset-confirmation').value='';$('#confirm-journal-reset').disabled=true;$('#journal-reset-error').classList.add('hidden');
    $('#journal-reset-dialog').showModal();$('#cancel-journal-reset').focus();
  }catch(error){toast(error.message);}finally{triggers.forEach(button=>button.disabled=false);}
}
function closeJournalReset(){if(!journalResetBusy)$('#journal-reset-dialog').close();}
$('#close-journal-reset').addEventListener('click',closeJournalReset);$('#cancel-journal-reset').addEventListener('click',closeJournalReset);
$('#journal-reset-dialog').addEventListener('cancel',event=>{if(journalResetBusy)event.preventDefault();});
$('#journal-reset-dialog').addEventListener('close',()=>{resetJournalDetail=null;$('#journal-reset-confirmation').value='';$('#confirm-journal-reset').disabled=true;});
$('#journal-reset-confirmation').addEventListener('input',event=>{$('#confirm-journal-reset').disabled=journalResetBusy||event.target.value!=='RESET';});
$('#journal-reset-form').addEventListener('submit',async event=>{
  event.preventDefault();if(journalResetBusy||!resetJournalDetail||$('#journal-reset-confirmation').value!=='RESET')return;
  const revision=resetJournalDetail.profile.revision;let completed=false;journalResetBusy=true;
  $$('#journal-reset-form button,#journal-reset-confirmation').forEach(field=>field.disabled=true);$('#journal-reset-error').classList.add('hidden');$('#confirm-journal-reset').textContent='Resetting…';
  try{
    await api('/api/journal/reset',{confirmation:'RESET',revision});completed=true;
    closeDrawer();$('#manual-trade-dialog').close();$('#profile-dialog').close();$('#journal-reset-dialog').close();
    pendingImages.forEach(item=>URL.revokeObjectURL(item.url));pendingImages=[];manualImages=[];partialCloseDraft=[];manualEditId=null;
    await refreshAuthenticatedView();toast('Journal reset. Your starting balance is restored.');
  }catch(error){if(completed)toast('Your journal was reset. Refresh the page to load the updated balance.');else{$('#journal-reset-error').textContent=`${error.message} Close and reopen this dialog to review the current totals.`;$('#journal-reset-error').classList.remove('hidden');}}
  finally{journalResetBusy=false;$$('#journal-reset-form button,#journal-reset-confirmation').forEach(field=>field.disabled=false);$('#confirm-journal-reset').disabled=$('#journal-reset-confirmation').value!=='RESET';$('#confirm-journal-reset').textContent='Reset journal';}
});
async function loadCommunity(){
  $('#community-profiles').innerHTML='<div class="empty-table">Loading public journals…</div>';
  const result=await api('/api/profiles');state.community=result.profiles||[];renderCommunity();
}
function renderCommunity(){
  const search=($('#profile-search').value||'').toLowerCase();
  const profiles=state.community.filter(p=>`${p.display_name} ${p.handle} ${p.bio}`.toLowerCase().includes(search));
  $('#community-profiles').innerHTML=profiles.map(p=>`<button class="community-card" data-profile="${escapeHTML(p.handle)}"><div class="community-card-top"><span class="profile-avatar">${escapeHTML(p.display_name.slice(0,2).toUpperCase())}</span><span class="badge subtle">${state.ownProfile?.id===p.id?'YOUR PROFILE':'PUBLIC JOURNAL'}</span></div><h3>${escapeHTML(p.display_name)}</h3><span class="community-handle">@${escapeHTML(p.handle)}</span><p>${escapeHTML(p.bio||'A trading process, one decision at a time.')}</p><div class="community-card-metrics"><div><span>NET P&L</span><strong class="${tone(p.net_profit??p.summary?.net_profit)}">${usd(p.net_profit??p.summary?.net_profit,true)}</strong></div><div><span>WIN RATE</span><strong>${num(p.win_rate??p.summary?.win_rate,1)}%</strong></div><div><span>TRADES</span><strong>${p.trade_count||0}</strong></div></div><div class="community-card-footer">Explore journal ${icon('external')}</div></button>`).join('');
  if(!profiles.length)$('#community-profiles').innerHTML=`<div class="panel community-empty">${icon('users')}<h2>${search?'No profiles match your search.':'The community starts with a process.'}</h2><p>${search?'Try another name or handle.':'Create a public profile and share your trading story.'}</p><button class="button secondary" data-edit-profile>${state.ownProfile?'Profile settings':'Create your profile'}</button></div>`;
  if(!search)$('#community-profiles').insertAdjacentHTML('beforeend',`<button class="community-card example-profile-card" data-profile="demo"><div class="community-card-top"><span class="profile-avatar">GL</span><span class="badge subtle">ILLUSTRATIVE EXAMPLE</span></div><h3>Growth portfolio</h3><span class="community-handle">@demo</span><p>A sample journal to explore the calendar, R:R, and detailed statistics before creating your own.</p><div class="community-card-footer">Explore example ${icon('external')}</div></button>`);
}
function metric(label,value,caption,iconName='',valueClass='') {
  return `<div class="metric-card"><div class="metric-label">${escapeHTML(label)}${iconName?icon(iconName):''}</div><div class="metric-value ${valueClass}">${value}</div><div class="metric-caption">${caption}</div></div>`;
}
function selectedTrades() { return state.data?.period_trades??(state.data?.trades||[]).filter(t=>t.exit_time.startsWith(state.month)); }
function totalR(trades) { const known=trades.filter(t=>knownNumber(t.r_multiple));return known.length?known.reduce((total,t)=>total+Number(t.r_multiple),0):null; }
function rCoverage(trades,field='r_multiple'){return `${trades.filter(t=>knownNumber(t[field])).length} of ${trades.length} trades with ${field==='planned_rr'?'R:R':'R'}`;}
function allCloseEvents(){
  if(Array.isArray(state.data?.close_events))return state.data.close_events;
  return (state.data?.trades||[]).flatMap(trade=>trade.partial_closes?.length?trade.partial_closes.map((close,index)=>{const date=close.date||trade.date||trade.exit_time.slice(0,10),time=close.time||trade.time||trade.exit_time.slice(11,16);return {...close,trade_id:trade.id,partial_index:index,date,time,exit_time:`${date}T${time}:00`,session:trade.session};}):[{...trade,trade_id:trade.id,date:trade.exit_time.slice(0,10),time:trade.exit_time.slice(11,16)}]).sort((a,b)=>a.exit_time.localeCompare(b.exit_time));
}
function projectEvents(events){
  const grouped=new Map();for(const event of events){const id=event.trade_id??event.id;if(!grouped.has(id))grouped.set(id,[]);grouped.get(id).push(event);}
  return [...grouped].map(([id,closes])=>{const parent=state.data.trades.find(trade=>trade.id===id);if(!parent)return null;
    const ordered=[...closes].sort((a,b)=>a.exit_time.localeCompare(b.exit_time)),indices=[...new Set(closes.flatMap(close=>close.partial_indices??(close.partial_index!=null?[close.partial_index]:[])))];
    const subset=indices.map(index=>parent.partial_closes?.[index]).filter(Boolean),pnl=closes.reduce((sum,close)=>sum+moneyCents(close.pnl),0)/100;
    const projection={...parent,period_pnl:pnl,pnl,lifetime_pnl:parent.pnl,exit_time:ordered.at(-1).exit_time,partial_closes:subset,balance_before:ordered[0].balance_before,balance_after:ordered.at(-1).balance_after};
    if(parent.partial_closes?.length){delete projection.tp_hits;projection.tp_hit=null;projection.tp_hits=tradeTPHits(subset.length?{partial_closes:subset}:{tp_hits:closes.flatMap(close=>close.tp_hits??[close.tp_hit])});}
    return projection;
  }).filter(Boolean).sort((a,b)=>a.exit_time.localeCompare(b.exit_time));
}
function spansMonths(trade){const parent=state.data?.trades.find(row=>row.id===trade.id)||trade;const first=parent.first_close_time||parent.entry_time,last=parent.last_close_time||parent.exit_time;return Boolean(first&&last&&first.slice(0,7)!==last.slice(0,7));}
function tradeTPHits(trade){
  const values=Array.isArray(trade.tp_hits)?trade.tp_hits:trade.partial_closes?.length?trade.partial_closes.map(close=>close.tp_hit):[trade.tp_hit];
  const tags=[...new Set(values.filter(knownNumber).map(Number).filter(value=>Number.isInteger(value)&&value>=0&&value<=1000))].sort((a,b)=>a-b),positive=tags.filter(tag=>tag>0);
  return positive.length?positive:tags.includes(0)?[0]:[];
}
function tradeTPChips(trade){const hits=tradeTPHits(trade);return hits.length?`<span class="tp-chip-list">${hits.map(tpChip).join('')}</span>`:'<span class="muted">—</span>';}
function tradeTargetSummary(trade){return [knownNumber(trade.r_multiple)?rformat(trade.r_multiple):'',...tradeTPHits(trade).map(tpName)].filter(Boolean).join(' · ')||'Net result';}
function partialBreakdown(trade){
  if(!trade.partial_closes?.length)return '';
  return `<div class="partial-breakdown"><div class="partial-breakdown-heading"><strong>Partial closes</strong><span>${trade.partial_closes.length} closes</span></div>${trade.partial_closes.map(close=>`<div class="partial-breakdown-row"><span>${close.tp_hit===0?'Other close / SL':escapeHTML(tpName(close.tp_hit))}<small class="partial-close-datetime">${fullDate((close.date||trade.date||trade.entry_time.slice(0,10))+'T12:00:00')} · ${escapeHTML(close.time||trade.time||trade.entry_time.slice(11,16))}</small></span><strong class="${tone(close.pnl)}">${usd(close.pnl,true)}</strong></div>`).join('')}<div class="partial-breakdown-total"><span>Total net P&L</span><strong class="${tone(trade.pnl)}">${usd(trade.pnl,true)}</strong></div></div>`;
}
function detailRow(label,value) { return `<div class="detail-row"><span>${escapeHTML(label)}</span><strong>${value}</strong></div>`; }
function statRow(label,value,cls='') { return `<div class="stat-row"><span>${escapeHTML(label)}</span><strong class="${cls}">${value}</strong></div>`; }
function renderOverview() {
  const {account:a,summary:s,lifetime_summary:l}=state.data;
  const trades=selectedTrades(), monthlyR=totalR(trades);
  $('#account-title').textContent=a.display_name; $('#account-type').textContent=state.handle==='demo'?'EXAMPLE':state.data.is_owner?'YOUR PROFILE':'READ ONLY';
  $('#account-subtitle').textContent=`@${a.handle} · USD`;
  $('#source-label').textContent=({demo:'Illustrative sample journal',manual:'Saved trading journal',mixed:'Demo & manual trades',uploaded_csv:'Imported price data'})[a.source]||'Simulated market data';
  $('#metrics').innerHTML=[
    metric('Account balance',usd(a.balance),'All-time closing balance','wallet'),
    metric('Net P&L',usd(s.net_profit,true),`${monthTitle(state.month)} · after costs`,'trending-up',tone(s.net_profit)),
    metric('Win rate',`${num(s.win_rate,1)}<span style="font-size:.62em;margin-left:2px">%</span>`,`${s.wins} wins · ${s.losses} losses`,'percent'),
    metric('Profit factor',ratio(s.profit_factor),s.profit_factor===null?'No losing trades':'Gross profit / gross loss','activity'),
    metric('Average R',rformat(s.avg_r),rCoverage(trades),'target',tone(s.avg_r)),
    metric('Max drawdown',`${s.max_drawdown_pct==null?'—':num(s.max_drawdown_pct)}<span style="font-size:.62em;margin-left:2px">%</span>`,`${usd(s.max_drawdown)} · at trade close`,'trending-down')
  ].join('');
  $('#account-details').innerHTML=`<div class="account-detail-list">${detailRow('Profile',`@${escapeHTML(a.handle)}`)}${detailRow('Visibility',`<span class="badge">${a.is_public?'PUBLIC':'PRIVATE'}</span>`)}${detailRow('Starting balance',usd(a.initial_balance))}${detailRow('Current equity',usd(a.equity))}${detailRow('All-time net P&L',`<span class="${tone(l.net_profit)}">${usd(l.net_profit,true)}</span>`)}${detailRow('Data source',({demo:'Sample journal',manual:'Manual journal',mixed:'Demo & manual',uploaded_csv:'Price CSV'})[a.source]||'Synthetic demo')}${detailRow('Currency','USD')}</div>`;
  $('#calendar-title').textContent=monthTitle(state.month);
  $('#calendar-summary').innerHTML=`<div><small>MONTH P&L</small><strong class="${tone(s.net_profit)}">${usd(s.net_profit,true)}</strong></div><div><small>WIN / LOSS</small><strong><span class="positive">${s.wins}</span> <span style="color:#496c54">/</span> <span class="negative">${s.losses}</span></strong></div><div><small>WIN RATE</small><strong>${num(s.win_rate,1)}%</strong></div><div><small>NET R</small><strong class="${tone(monthlyR)}">${rformat(monthlyR)}</strong></div>`;
  renderCalendar(); renderEquity();
  $('#stats-month-label').textContent=`${monthTitle(state.month)} · Win/loss uses this month’s portion of each trade`;
  $('#statistics').innerHTML=[
    statRow('Trades with closes',num(s.total_trades,0)),statRow('Win rate',`${num(s.win_rate)}%`),statRow('Net R-multiple',rformat(monthlyR),tone(monthlyR)),
    statRow('Winning trades',num(s.wins,0),'positive'),statRow('Average win',usd(s.avg_win,true),'positive'),statRow(`Average R:R (${rCoverage(trades,'planned_rr')})`,rrformat(s.avg_rr)),
    statRow('Losing trades',num(s.losses,0),'negative'),statRow('Average loss',usd(s.avg_loss,true),'negative'),statRow('Average win / loss size',s.realized_rr==null?'—':`${num(s.realized_rr)} : 1`),
    statRow('Breakeven trades',num(s.breakeven,0)),statRow('Best trade',usd(s.best_trade,true),tone(s.best_trade)),statRow('Expectancy / trade',usd(s.expectancy,true),tone(s.expectancy)),
    statRow('Profit factor',ratio(s.profit_factor)),statRow('Worst trade',usd(s.worst_trade,true),tone(s.worst_trade)),statRow('Maximum drawdown',usd(s.max_drawdown)),
    statRow('Longest win streak',`${s.consecutive_wins} trades`),statRow('Longest loss streak',`${s.consecutive_losses} trades`),statRow(`Average R (${rCoverage(trades)})`,rformat(s.avg_r),tone(s.avg_r))
  ].join('');
  renderTPStatistics(trades,s);
  $('#recent-count').textContent=trades.length;
  $('#recent-trades').innerHTML=tradeTable([...trades].reverse().slice(0,6),false);
  $$('.chart-ranges button').forEach(el=>el.classList.toggle('active',el.dataset.range===state.range));
}
function renderTPStatistics(trades,summary){
  const counts={},allocations={},allocationCounts={};let recorded=0;
  for(const trade of trades){const hits=tradeTPHits(trade);if(hits.length)recorded++;for(const tag of hits)counts[tag]=(counts[tag]||0)+1;
    for(const close of trade.partial_closes||[])if(knownNumber(close.tp_hit)&&Number.isInteger(Number(close.tp_hit))){const tag=Number(close.tp_hit);allocations[tag]=(allocations[tag]||0)+moneyCents(close.pnl);allocationCounts[tag]=(allocationCounts[tag]||0)+1;}}
  $('#tp-recorded-count').textContent=`${recorded} / ${trades.length} TAGGED`;
  if(!recorded&&!Object.keys(allocationCounts).length){$('#tp-statistics').innerHTML='<div class="tp-empty">No TP data recorded yet.<span>Add a TP hit or partial close to build your target breakdown.</span></div>';return;}
  const targets=[0,1,2,3,4,...new Set([...Object.keys(counts),...Object.keys(allocationCounts)].map(Number).filter(target=>target>4).sort((a,b)=>a-b))];
  $('#tp-statistics').innerHTML=targets.map(target=>`<div class="tp-stat-card"><span>${escapeHTML(tpName(target))}</span><strong>${counts[target]||0}</strong><small>${(counts[target]||0)===1?'trade':'trades'}</small><div class="tp-allocated-net"><span>${target===0?'Other close / SL net':'Partial net P&L'}</span><b class="${allocationCounts[target]?tone(allocations[target]):'muted'}">${allocationCounts[target]?usd(allocations[target]/100,true):'—'}</b><small>${allocationCounts[target]?`${allocationCounts[target]} recorded ${allocationCounts[target]===1?'close':'closes'}`:'No partial amounts recorded'}</small></div></div>`).join('')+'<p class="tp-count-note">Each TP hit counts once per trade, including trades that reached several targets. No TP counts trades without a positive TP tag. Partial net P&L uses only recorded close amounts; Other close / SL can include residual losses from trades that also hit a TP.</p>';
}
function monthDate(offset) { const d=new Date(`${state.month}-01T12:00:00`); d.setMonth(d.getMonth()+offset); return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}`; }
function renderCalendar() {
  const [year,month]=state.month.split('-').map(Number), first=new Date(year,month-1,1,12), shift=(first.getDay()+6)%7;
  const days=new Date(year,month,0).getDate(), count=Math.ceil((shift+days)/7)*7;
  const daily=new Map(state.data.daily.map(d=>[d.date,d]));
  const today=new Date().toLocaleDateString('en-CA'); let cells='';
  for (let i=0;i<count;i++) {
    const d=new Date(year,month-1,i-shift+1,12), key=`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`, current=d.getMonth()===month-1;
    const day=daily.get(key), cls=day?(day.pnl>0?'gain':day.pnl<0?'loss':''):'';
    cells+=`<button class="calendar-day ${current?'':'other-month'} ${cls} ${key===today?'today':''}" data-day="${key}" ${current?'':'disabled'} aria-label="${fullDate(key+'T12:00:00')}${!current?', outside selected month':day?`, ${usd(day.pnl,true)}, ${day.trades} trades`:', no trades'}"><span class="day-number">${d.getDate()}</span>${day?`<strong class="${tone(day.pnl)}"><span class="amount-full">${usd(day.pnl,true)}</span><span class="amount-compact">${usd(day.pnl,true,0)}</span></strong><small>${day.trades} ${day.trades===1?'trade':'trades'}${knownNumber(day.r_multiple)?`<span class="day-r">${rformat(day.r_multiple)}</span>`:''}</small>`:''}</button>`;
    if (i%7===6) {
      let cents=0;const weekDates=new Set();
      for(let k=i-6;k<=i;k++){const date=new Date(year,month-1,k-shift+1,12),key=`${year}-${String(month).padStart(2,'0')}-${String(date.getDate()).padStart(2,'0')}`;if(date.getMonth()===month-1){weekDates.add(key);const row=daily.get(key);if(row)cents+=moneyCents(row.pnl);}}
      const weekEvents=allCloseEvents().filter(event=>weekDates.has(event.exit_time.slice(0,10))),trades=new Set(weekEvents.map(event=>event.trade_id??event.id)).size,pnl=cents/100;
      cells+=`<div class="week-total"><span class="week-label">WEEK ${Math.floor(i/7)+1}</span><strong class="${tone(pnl)}">${trades?usd(pnl,true):'—'}</strong><small>${trades} ${trades===1?'trade':'trades'}</small></div>`;
    }
  }
  $('#calendar-grid').innerHTML=cells;
}
function equityForRange() {
  const all=allCloseEvents();
  if(state.range==='month')return {points:state.data.equity,trades:selectedTrades(),events:all.filter(event=>event.exit_time.startsWith(state.month))};
  const end=new Date(`${monthDate(1)}-01T00:00:00`),start=new Date(end);
  if(state.range==='7d')start.setDate(start.getDate()-7);else if(state.range==='3m')start.setMonth(start.getMonth()-3);else start.setTime(new Date(all[0]?.exit_time||`${state.month}-01T00:00:00`).getTime());
  let running=moneyCents(state.data.account.initial_balance);for(const event of all)if(new Date(event.exit_time)<start)running+=moneyCents(event.pnl);
  const events=all.filter(event=>new Date(event.exit_time)>=start&&new Date(event.exit_time)<end),points=[{date:start.toISOString(),value:running/100}];
  for(const event of events){running+=moneyCents(event.pnl);points.push({date:event.exit_time,value:running/100});}
  return {points,trades:projectEvents(events),events};
}
function renderEquity() {
  if(!state.data)return;
  const {points,trades,events}=equityForRange();
  const pnl=trades.reduce((s,t)=>s+t.pnl,0), start=points[0]?.value??state.data.account.initial_balance;
  $('#chart-value').textContent=usd(pnl,true); $('#chart-value').className=tone(pnl);
  $('#chart-change').textContent=start>0?`${pnl>=0?'+':'−'}${num(Math.abs(pnl/start*100))}%`:'—';
  $('#chart-change').className=`badge ${pnl<0?'negative':''}`;
  $('#chart-count').textContent=`${trades.length} ${trades.length===1?'trade':'trades'} · ${events.reduce((sum,event)=>sum+(event.close_count??(event.partial_indices?.length||1)),0)} recorded closes`;
  drawChart($('#equity-chart'),points,{id:'main',empty:!trades.length});
}
function drawChart(container,points,{id='equity',empty=false}={}) {
  if(!points?.length||empty){container.innerHTML=`<div class="chart-empty">${icon('activity')}<span>No trades in this period</span><small>Choose another month or run a backtest.</small></div>`;return;}
  const width=Math.max(container.clientWidth,300),height=container.clientHeight||255,pad={top:20,right:20,bottom:31,left:68},cw=width-pad.left-pad.right,ch=height-pad.top-pad.bottom;
  const values=points.map(p=>Number(p.value)),lo=Math.min(...values),hi=Math.max(...values),margin=Math.max((hi-lo)*.15,hi*.002,1),min=lo-margin,max=hi+margin;
  const start=new Date(points[0].date).getTime(),end=new Date(points[points.length-1].date).getTime(),span=Math.max(end-start,1);
  const x=p=>pad.left+(new Date(p.date).getTime()-start)/span*cw,y=value=>pad.top+(max-value)/(max-min)*ch;
  const coordinates=points.map(p=>[x(p),y(p.value)]),path=coordinates.map(([px,py],i)=>`${i?'L':'M'}${px.toFixed(2)},${py.toFixed(2)}`).join(' ');
  const grid=Array.from({length:5},(_,i)=>{const value=max-(max-min)*i/4,cy=y(value);return `<line x1="${pad.left}" y1="${cy}" x2="${width-pad.right}" y2="${cy}" stroke="#263b2b" stroke-width=".7"/><text x="${pad.left-12}" y="${cy+4}" text-anchor="end" fill="#65836f" font-size="11" font-family="Segoe UI,Arial">$${Number(value).toLocaleString('en-US',{maximumFractionDigits:0})}</text>`;}).join('');
  const ticks=[...new Set([0,Math.floor((points.length-1)/3),Math.floor((points.length-1)*2/3),points.length-1])].map(i=>`<text x="${x(points[i])}" y="${height-7}" text-anchor="${i===0?'start':i===points.length-1?'end':'middle'}" fill="#65836f" font-size="10" font-family="Segoe UI,Arial">${shortDate(points[i].date)}</text>`).join('');
  container.innerHTML=`<svg viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" role="img" aria-label="Account equity from ${usd(values[0])} to ${usd(values.at(-1))}"><defs><linearGradient id="gradient-${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#44eaa7" stop-opacity=".22"/><stop offset="100%" stop-color="#44eaa7" stop-opacity="0"/></linearGradient><filter id="glow-${id}" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="3"/></filter></defs>${grid}<path d="${path} L${coordinates.at(-1)[0]},${pad.top+ch} L${coordinates[0][0]},${pad.top+ch}Z" fill="url(#gradient-${id})"/><path d="${path}" stroke="#42e8ac" stroke-width="3.5" fill="none" opacity=".28" filter="url(#glow-${id})"/><path d="${path}" stroke="#58edb0" stroke-width="1.6" fill="none" vector-effect="non-scaling-stroke" stroke-linejoin="round"/><circle cx="${coordinates.at(-1)[0]}" cy="${coordinates.at(-1)[1]}" r="3" fill="#9eface" stroke="#234e34" stroke-width="3"/>${ticks}<line class="hover-line" y1="${pad.top}" y2="${pad.top+ch}" stroke="#87c99c" stroke-width="1" stroke-dasharray="3 4" opacity="0"/><circle class="hover-dot" r="4" fill="#b7ffda" stroke="#164d2b" stroke-width="3" opacity="0"/><rect x="${pad.left}" y="${pad.top}" width="${cw}" height="${ch}" fill="transparent" class="chart-hit"/></svg><div class="chart-tooltip hidden"></div>`;
  const svg=container.querySelector('svg'),tooltip=container.querySelector('.chart-tooltip'),line=container.querySelector('.hover-line'),dot=container.querySelector('.hover-dot');
  svg.addEventListener('pointermove',event=>{
    const box=svg.getBoundingClientRect(),px=(event.clientX-box.left)/box.width*width;
    let index=0,distance=Infinity;coordinates.forEach((c,i)=>{if(Math.abs(c[0]-px)<distance){distance=Math.abs(c[0]-px);index=i;}});
    const [cx,cy]=coordinates[index];line.setAttribute('x1',cx);line.setAttribute('x2',cx);line.setAttribute('opacity','.5');dot.setAttribute('cx',cx);dot.setAttribute('cy',cy);dot.setAttribute('opacity','1');
    tooltip.innerHTML=`<span>${shortDate(points[index].date)} · ${time(points[index].date)}</span><strong>${usd(points[index].value)}</strong>`;
    tooltip.classList.remove('hidden');tooltip.style.left=`${Math.max(5,Math.min(cx/width*box.width-55,box.width-150))}px`;tooltip.style.top=`${Math.max(0,cy/height*box.height-60)}px`;
  });
  svg.addEventListener('pointerleave',()=>{tooltip.classList.add('hidden');line.setAttribute('opacity','0');dot.setAttribute('opacity','0');});
}
function tradeTable(trades,detailed=true) {
  if(!trades.length)return `<div class="empty-table">${icon('book')}<strong>No trades to show</strong><p>Choose another month, adjust your filters, or run a backtest.</p></div>`;
  return `<div class="table-scroll"><table><thead><tr><th>INSTRUMENT</th><th>SIDE</th><th>DATE & TIME</th><th>SESSION</th>${detailed?'<th>ENTRY / EXIT</th>':''}<th>PLANNED R:R</th><th>TP HIT</th><th>RESULT</th><th>NET R</th><th>${trades.some(trade=>trade.period_pnl!=null)?'MONTH P&L':'NET P&L'}</th></tr></thead><tbody>${trades.map(t=>{
    const long=['long','buy'].includes(t.side.toLowerCase()),priceDigits=['XAUUSD','BTCUSD'].includes(t.symbol)?2:5;
    return `<tr data-trade="${escapeHTML(t.id)}" tabindex="0" aria-label="View ${escapeHTML(t.symbol)} trade ${escapeHTML(t.id)}"><td><strong>${escapeHTML(t.symbol)}</strong><small>${escapeHTML(t.id)}${t.source==='manual'?' · Manual':''}</small></td><td><span class="side-badge ${long?'':'short'}">${icon(long?'trending-up':'trending-down')}${long?'Long':'Short'}</span></td><td>${fullDate(t.exit_time)}<small>${time(t.exit_time)}</small></td><td>${sessionChip(t.session)}</td>${detailed?`<td>${t.entry_price==null?'—':num(t.entry_price,priceDigits)}<small>${t.exit_price==null?'—':num(t.exit_price,priceDigits)}</small></td>`:''}<td>${rrformat(t.planned_rr)}</td><td>${tradeTPChips(t)}${t.fib_target?`<small class="trade-fib-target">Fib ${escapeHTML(t.fib_target)}</small>`:''}</td><td><span class="result-badge ${t.pnl<0?'loss':t.pnl===0?'even':''}">${t.pnl>0?'WIN':t.pnl<0?'LOSS':'EVEN'}</span></td><td><span class="r-badge ${tone(t.r_multiple)}">${rformat(t.r_multiple)}</span></td><td><strong class="${tone(t.pnl)}">${usd(t.pnl,true)}</strong>${t.period_pnl!=null&&spansMonths(t)?`<small class="period-trade-total">Trade total ${usd(t.lifetime_pnl,true)}</small>`:''}</td></tr>`;
  }).join('')}</tbody></table></div>`;
}
function renderJournal() {
  if(!state.data)return; const s=state.data.summary,trades=selectedTrades();
  $('#journal-month').value=state.month;
  $('#journal-summary').innerHTML=[metric('Net profit / loss',usd(s.net_profit,true),monthTitle(state.month),'trending-up',tone(s.net_profit)),metric('Wins / losses',`${s.wins}<span style="color:#53725d;margin:0 7px">/</span>${s.losses}`,`${s.total_trades} trades with closes`,'list'),metric('Net R-multiple',rformat(totalR(trades)),rCoverage(trades),'target',tone(totalR(trades))),metric('Planned reward : risk',rrformat(s.avg_rr),rCoverage(trades,'planned_rr'),'sliders')].join('');
  const filtered=trades.filter(t=>(state.filter==='all'||(state.filter==='wins'?t.pnl>0:t.pnl<0))&&(state.sessionFilter==='all'||(t.session||'unspecified')===state.sessionFilter)&&`${t.id} ${t.symbol} ${t.side} ${t.strategy} ${sessionName(t.session)} ${tradeTPHits(t).map(tpName).join(' ')} ${t.fib_target||''}`.toLowerCase().includes(state.search.toLowerCase()));
  $('#journal-trades').innerHTML=tradeTable([...filtered].reverse());
  $('#journal-result-count').textContent=`${filtered.length} of ${trades.length} trades · ${state.data.account.display_name}`;
}
function showDrawer(content,eyebrow='TRADE DETAILS') {
  previousFocus=document.activeElement; $('#drawer-eyebrow').textContent=eyebrow;$('#drawer-content').innerHTML=content;
  $('#drawer-backdrop').classList.remove('hidden');$('#detail-drawer').classList.add('open');$('#detail-drawer').setAttribute('aria-hidden','false');
  document.body.style.overflow='hidden';$('#close-drawer').focus();
}
function closeDrawer() {$('#detail-drawer').classList.remove('open');$('#detail-drawer').setAttribute('aria-hidden','true');$('#drawer-backdrop').classList.add('hidden');document.body.style.overflow='';previousFocus?.focus();}
function openTrade(id) {
  const pool=state.view==='backtest'?state.result?.trades:state.data?.trades; const t=pool?.find(t=>String(t.id)===id);if(!t)return;
  if(t.source==='manual'||t.source==='demo'){openManualTrade(t);return;}
  const long=['long','buy'].includes(t.side.toLowerCase()),digits=['XAUUSD','BTCUSD'].includes(t.symbol)?2:5;
  const duration=Math.max(0,(new Date(t.exit_time)-new Date(t.entry_time))/60000);
  const durationLabel=duration>=1440?`${num(duration/1440,1)} days`:duration>=60?`${num(duration/60,1)} hours`:`${num(duration,0)} minutes`;
  const reasons={stop_loss:'Stop loss',take_profit:'Take profit',signal:'Strategy signal',end_of_data:'End of dataset'};
  showDrawer(`<div class="drawer-title"><h2>${escapeHTML(t.symbol)}</h2><span class="side-badge ${long?'':'short'}">${long?'LONG':'SHORT'}</span><span class="result-badge ${t.pnl<0?'loss':t.pnl===0?'even':''}">${t.pnl>0?'WIN':t.pnl<0?'LOSS':'EVEN'}</span></div><p class="drawer-subtitle">${escapeHTML(t.id)} · ${fullDate(t.exit_time)}</p><div class="drawer-pnl"><strong class="${tone(t.pnl)}">${usd(t.pnl,true)}</strong><p>Net realized P&L · after execution costs</p></div><div class="drawer-stats"><div class="drawer-stat"><span>Realized R-multiple</span><strong class="${tone(t.r_multiple)}">${rformat(t.r_multiple)}</strong></div><div class="drawer-stat"><span>Planned risk : reward</span><strong>${rrformat(t.planned_rr)}</strong></div></div><div class="risk-visual"><span style="width:${t.planned_rr/(1+t.planned_rr)*100}%"></span></div><div class="risk-legend"><span>Risk ${usd(t.risk_amount)}</span><span>Target ${usd(t.risk_amount*t.planned_rr)}</span></div><div style="margin-top:22px">${detailRow('Entry price',num(t.entry_price,digits))}${detailRow('Exit price',num(t.exit_price,digits))}${detailRow('Stop loss',num(t.stop_loss,digits))}${detailRow('Take profit',num(t.take_profit,digits))}${detailRow('Position size',`${num(t.quantity,2)} units`)}${detailRow('Entry time',`${shortDate(t.entry_time)} · ${time(t.entry_time)}`)}${detailRow('Exit time',`${shortDate(t.exit_time)} · ${time(t.exit_time)}`)}${detailRow('Time in market',durationLabel)}${detailRow('Exit reason',escapeHTML(reasons[t.exit_reason]||t.exit_reason))}${detailRow('Strategy',escapeHTML(t.strategy==='sma'?'SMA crossover':t.strategy==='rsi'?'RSI mean reversion':t.strategy))}${(t.commission_paid??t.commission)!=null?detailRow('Total commission',usd(t.commission_paid??t.commission)):''}</div><div class="trade-explanation">R-multiple is net P&L divided by the initial amount at risk. A result of <strong>+2R</strong> earns twice the risk; <strong>−1R</strong> loses one unit of risk. Planned R:R is set before the trade.</div>`);
}
function openDay(day) {
  const events=allCloseEvents().filter(close=>close.exit_time.startsWith(day)),trades=projectEvents(events),pnl=events.reduce((sum,close)=>sum+moneyCents(close.pnl),0)/100,wins=trades.filter(trade=>trade.pnl>0).length,losses=trades.filter(trade=>trade.pnl<0).length;
  showDrawer(`<div class="drawer-title"><h2>${fullDate(day+'T12:00:00')}</h2></div><p class="drawer-subtitle">Daily closes · ${escapeHTML(state.data.account.display_name)}</p><div class="drawer-pnl"><strong class="${tone(pnl)}">${usd(pnl,true)}</strong><p>${trades.length} trades · ${events.reduce((sum,event)=>sum+(event.close_count??(event.partial_indices?.length||1)),0)} closes · ${wins} wins · ${losses} losses for this day</p></div><div class="drawer-stats"><div class="drawer-stat"><span>Net R-multiple</span><strong class="${tone(totalR(trades))}">${rformat(totalR(trades))}</strong></div><div class="drawer-stat"><span>Win rate</span><strong>${num(trades.length?wins/trades.length*100:0,1)}%</strong></div></div>${trades.length?`<div class="day-trade-list">${trades.map(trade=>`<button class="day-trade" data-trade="${escapeHTML(trade.id)}"><div><strong>${escapeHTML(trade.symbol)} <span class="muted">· ${escapeHTML(trade.side)}</span></strong><small>${time(trade.exit_time)} · ${escapeHTML(sessionName(trade.session))}</small><small>${escapeHTML(tradeTargetSummary(trade))}</small></div><div><strong class="${tone(trade.pnl)}">${usd(trade.pnl,true)}</strong><small>This day’s portion</small>${spansMonths(trade)?`<small>Trade total ${usd(trade.lifetime_pnl,true)}</small>`:''}</div></button>`).join('')}</div>`:`<div class="empty-table">${icon('calendar')}<strong>A quiet day.</strong><p>No closes were recorded on this date.</p></div>`}`,'A DAY IN REVIEW');
  if(state.data.is_owner)$('#drawer-content').insertAdjacentHTML('beforeend',`<button class="button primary day-add-trade" data-add-trade="${day}">${icon('plus')}Add trade for this day</button>`);
}
function renderBacktestResult() {
  const r=state.result,s=r.summary,c=r.config;
  $('#backtest-output').innerHTML=`<div class="backtest-results-heading"><div><h2>Experiment complete<span class="title-dot">.</span></h2><p>${escapeHTML(c.symbol)} · ${c.strategy==='sma'?'SMA crossover':'RSI mean reversion'} · ${escapeHTML(c.start_date)} to ${escapeHTML(c.end_date)}</p></div><span class="badge subtle">RESEARCH RESULT</span></div><div class="result-metrics">${metric('Net P&L',usd(s.net_profit,true),`${s.total_trades} closed trades`,'',tone(s.net_profit))}${metric('Win rate',`${num(s.win_rate,1)}%`,`${s.wins} wins · ${s.losses} losses`)}${metric('Profit factor',ratio(s.profit_factor),'Gross profit / gross loss')}${metric('Net R-multiple',rformat(totalR(r.trades)),'After all costs','',tone(totalR(r.trades)))}${metric('Max drawdown',s.max_drawdown_pct==null?'—':`${num(s.max_drawdown_pct)}%`,`${usd(s.max_drawdown)} · at trade close`)}${metric('Expectancy',usd(s.expectancy,true),`${rformat(s.avg_r)} per trade`,'',tone(s.expectancy))}</div><article class="panel backtest-chart-panel"><div class="panel-heading"><h2>Equity curve</h2><span class="badge subtle">${r.data_source==='uploaded_csv'?'CSV PRICES':'SYNTHETIC PRICES'}</span></div><div class="chart-legend"><span class="legend-dot"></span>Marked-to-market equity<span class="muted">· USD</span></div><div id="backtest-chart" class="chart-container"></div><div class="chart-footer"><span>${icon('info')}${num(r.candles?.length||0,0)} candles analyzed</span><span>Starting balance ${usd(c.initial_balance)}</span></div></article><article class="panel trades-panel"><div class="panel-heading"><h2>Executed trades</h2><button class="text-button" id="export-backtest">Export CSV${icon('download')}</button></div><div>${tradeTable([...r.trades].reverse().slice(0,15),false)}</div></article><div class="result-assumptions"><strong>Research result.</strong> Backtests stay separate from your personal journal. Record the trades you want to track using Add trade. Signals use completed candles with next-open execution; costs and conservative intrabar stops are included. ${r.data_source==='uploaded_csv'?'Prices come from your uploaded CSV.':'Prices are synthetic sample data.'}</div>`;
  renderBacktestChart();
}
function renderBacktestChart() { const target=$('#backtest-chart');if(target&&state.result)drawChart(target,state.result.equity,{id:'backtest',empty:false}); }
function exportTrades(handle=state.handle,month=state.month){if(handle==='demo'){toast('Create a profile to export your own journal.');return;}window.location.href=`/api/trades.csv?handle=${encodeURIComponent(handle)}${month?`&month=${month}`:''}`;}
function exportBacktest(){const fields=['id','symbol','side','entry_time','exit_time','risk_amount','planned_rr','pnl','r_multiple'];const csv=[fields.join(','),...state.result.trades.map(t=>fields.map(f=>t[f]??'').join(','))].join('\r\n');const url=URL.createObjectURL(new Blob([csv],{type:'text/csv'}));const anchor=document.createElement('a');anchor.href=url;anchor.download='genesis-backtest.csv';anchor.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}

function updateTPFields(){
  const custom=manualResultMode==='single'&&$('#manual-tp-hit').value==='custom';$('#custom-tp-field').classList.toggle('hidden',!custom);$('#custom-tp-number').disabled=!custom;$('#custom-tp-number').required=custom;
}
function capturePartialDraft(){
  partialCloseDraft=$$('#partial-close-rows .partial-close-row').map(row=>({tp:row.querySelector('.partial-tp').value,custom:row.querySelector('.partial-custom-tp').value,pnl:row.querySelector('.partial-pnl').value,date:row.querySelector('.partial-date').value,time:row.querySelector('.partial-time').value}));
}
function partialTargetOptions(value){return `<option value="" ${value===''?'selected':''}>Not recorded</option><option value="0" ${value==='0'?'selected':''}>Other close / SL</option>`+Array.from({length:10},(_,i)=>`<option value="${i+1}" ${value===String(i+1)?'selected':''}>TP ${i+1}</option>`).join('')+`<option value="custom" ${value==='custom'?'selected':''}>Another TP…</option>`;}
function renderPartialCloses(){
  $('#partial-close-rows').innerHTML=partialCloseDraft.map((close,index)=>`<div class="partial-close-row" data-partial-index="${index}"><div class="partial-close-label">Close ${index+1}</div><label>TP / close<select class="partial-tp" aria-label="Close ${index+1} target">${partialTargetOptions(close.tp)}</select></label><label class="partial-custom-field ${close.tp==='custom'?'':'hidden'}">TP number<input class="partial-custom-tp" type="number" min="11" max="1000" step="1" value="${escapeHTML(close.custom||'')}" ${close.tp==='custom'?'required':'disabled'} aria-label="Close ${index+1} custom TP number"></label><label class="partial-date-field">Close date<input class="partial-date" type="date" min="1900-01-01" max="2100-12-31" required value="${escapeHTML(close.date??$('#manual-trade-form').elements.namedItem('date').value)}" aria-label="Close ${index+1} date"></label><label class="partial-time-field">Close time<input class="partial-time" type="time" required value="${escapeHTML(close.time??$('#manual-trade-form').elements.namedItem('time').value)}" aria-label="Close ${index+1} time"></label><label class="partial-amount-label">Net profit / loss ($)<input class="partial-pnl" type="number" step="0.01" required value="${escapeHTML(close.pnl)}" placeholder="+5.40 or -1.25" aria-label="Close ${index+1} net profit or loss"></label><button type="button" class="icon-button remove-partial-close" data-remove-close="${index}" aria-label="Remove close ${index+1}" ${partialCloseDraft.length===1?'disabled':''}>${icon('x')}</button></div>`).join('');
  $('#partial-close-count').textContent=`${partialCloseDraft.length} / 50`;$('#add-partial-close').disabled=partialCloseDraft.length>=50;
  $$('#partial-close-rows input,#partial-close-rows select').forEach(field=>{field.disabled=manualResultMode!=='partial'||(field.matches('.partial-custom-tp')&&!field.closest('.partial-close-row').querySelector('.partial-tp').value.includes('custom'));});
}
function readPartialCloses(){
  capturePartialDraft();if(!partialCloseDraft.length)throw new Error('Add at least one close.');
  return partialCloseDraft.map(close=>{if(close.pnl.trim()===''||!Number.isFinite(Number(close.pnl)))throw new Error('Enter the net profit or loss for every close.');
    const target=close.tp==='custom'?Number(close.custom):close.tp===''?null:Number(close.tp);
    if(target!==null&&(!Number.isInteger(target)||target<0||target>1000||(close.tp==='custom'&&(close.custom===''||target<11))))throw new Error('Choose a valid TP number for every close.');
    if(!/^\d{4}-\d{2}-\d{2}$/.test(close.date)||!Number.isFinite(new Date(close.date+'T00:00:00Z').getTime())||new Date(close.date+'T00:00:00Z').toISOString().slice(0,10)!==close.date)throw new Error('Choose a valid date for every close.');
    if(!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(close.time))throw new Error('Choose a valid time for every close.');
    return {tp_hit:target,pnl:moneyCents(Number(close.pnl))/100,date:close.date,time:close.time};});
}
function applyResultMode(){
  const partial=manualResultMode==='partial';$$('[data-result-mode]').forEach(button=>{const active=button.dataset.resultMode===manualResultMode;button.classList.toggle('active',active);button.setAttribute('aria-pressed',String(active));});
  $('#partial-closes-panel').classList.toggle('hidden',!partial);$('#single-tp-field').classList.toggle('hidden',partial);$('#manual-tp-hit').disabled=partial;$('.trade-target-fields').classList.toggle('partial-mode',partial);
  const input=$('#manual-trade-form').elements.namedItem('actual_pnl');input.readOnly=partial;input.required=!partial;
  $('#actual-pnl-caption').textContent=partial?'Total net profit / loss ($)':'Net profit / loss ($)';
  $('#manual-result-help').textContent=partial?'Your closes add up to one trade result. Each close appears on its own calendar date. Include any remaining close or stop-loss amount.':'Enter the net amount after fees: +5.40 profit or -2.25 loss. Enter 0 for breakeven.';
  renderPartialCloses();updateTPFields();
}
function setResultMode(mode){
  if(mode===manualResultMode)return;const input=$('#manual-trade-form').elements.namedItem('actual_pnl');
  if(mode==='partial'){
    let draftTotal=null;try{draftTotal=partialCloseDraft.reduce((sum,close)=>sum+moneyCents(Number(close.pnl)),0);}catch{}
    let currentTotal=null;try{if(input.value.trim()!=='')currentTotal=moneyCents(Number(input.value));}catch{}
    if(!partialCloseDraft.length||draftTotal!==currentTotal){const target=$('#manual-tp-hit').value;partialCloseDraft=[{tp:target,custom:target==='custom'?$('#custom-tp-number').value:'',pnl:input.value,date:$('#manual-trade-form').elements.namedItem('date').value,time:$('#manual-trade-form').elements.namedItem('time').value}];}
  }else{
    capturePartialDraft();let sum=0;for(const close of partialCloseDraft)if(close.pnl.trim()!==''&&Number.isFinite(Number(close.pnl)))sum+=moneyCents(Number(close.pnl));input.value=String(sum/100);
    const targets=partialCloseDraft.map(close=>close.tp==='custom'?Number(close.custom):close.tp===''?null:Number(close.tp)).filter(knownNumber),positive=targets.filter(target=>target>0),highest=positive.length?Math.max(...positive):targets.includes(0)?0:null;
    $('#manual-tp-hit').value=highest===null?'':highest>10?'custom':String(highest);$('#custom-tp-number').value=highest>10?highest:'';
  }
  manualResultMode=mode;applyResultMode();updateManualPreview();
}
function openManualForm(day='',trade=null){
  if(!state.data?.is_owner){openProfileForm();return;}closeDrawer();
  const form=$('#manual-trade-form');form.reset();manualEditId=trade?.id||null;pendingImages.forEach(item=>URL.revokeObjectURL(item.url));pendingImages=[];manualImages=trade?.images||[];renderManualImages();
  manualResultMode=trade?.partial_closes?.length?'partial':'single';partialCloseDraft=(trade?.partial_closes||[]).map(close=>({tp:close.tp_hit==null?'':close.tp_hit>10?'custom':String(close.tp_hit),custom:close.tp_hit>10?String(close.tp_hit):'',pnl:String(close.pnl),date:close.date||trade.date||trade.entry_time.slice(0,10),time:close.time||trade.time||trade.entry_time.slice(11,16)}));
  $('#manual-profile-target').innerHTML=`${icon('book')}<span>${escapeHTML(state.ownProfile.display_name)} <small>@${escapeHTML(state.ownProfile.handle)}</small></span>`;
  const localToday=new Date().toLocaleDateString('en-CA'),defaultDay=day||(localToday.startsWith(state.month)?localToday:`${state.month}-01`);manualDefaultDay=defaultDay;
  form.elements.namedItem('date').value=trade?(trade.date||trade.entry_time.slice(0,10)):defaultDay;form.elements.namedItem('actual_pnl').value=trade?(trade.actual_pnl_input??trade.pnl):'';
  if(trade){for(const key of ['symbol','side','planned_rr','notes','session','fib_target'])form.elements.namedItem(key).value=trade[key]??'';form.elements.namedItem('time').value=trade.time||trade.entry_time.slice(11,16);form.elements.namedItem('session').value=trade.session||'unspecified';$('#manual-tp-hit').value=trade.tp_hit==null?'':trade.tp_hit>10?'custom':String(trade.tp_hit);if(trade.tp_hit>10)$('#custom-tp-number').value=trade.tp_hit;}
  $('.manual-intro').textContent=trade&&trade.actual_pnl_input==null?'Saving this historical trade records the net profit or loss shown below as its actual result.':'Enter a full result or each partial close. The total updates your balance as one trade.';
  $('#manual-dialog-title').innerHTML=trade?'Edit your trade<span class="title-dot">.</span>':'Log a trade<span class="title-dot">.</span>';
  $('#manual-reset-label').textContent=trade?'Revert changes':'Reset form';$('#manual-reset-help').textContent=trade?'Reloads this saved trade':'Clears unsaved changes';
  $('#manual-save-label').textContent=trade?'Save changes':'Save trade';$('#manual-error').classList.add('hidden');applyResultMode();updateManualPreview();if(!$('#manual-trade-dialog').open)$('#manual-trade-dialog').showModal();
}
function updateManualPreview(){
  const form=$('#manual-trade-form'),pnlInput=form.elements.namedItem('actual_pnl');let amount=Number(pnlInput.value),rows=[],previewError='';
  $$('#partial-close-rows .partial-pnl').forEach(input=>input.setCustomValidity(''));pnlInput.setCustomValidity('');
  if(manualResultMode==='partial'){try{rows=readPartialCloses();amount=partialCloseTotal(rows);pnlInput.value=String(amount);}catch(error){previewError=error.message;pnlInput.value='';}}
  let valid=!previewError&&pnlInput.value.trim()!==''&&Number.isFinite(amount),pnl=0,before=0,after=0,message=previewError||'Enter your net profit or loss after fees.';
  if(valid){try{
    const edited=state.data.trades.find(trade=>trade.id===manualEditId),id=manualEditId||'__journal_preview__',rr=form.elements.namedItem('planned_rr').value;
    const candidate={...edited,id,date:form.elements.namedItem('date').value,time:form.elements.namedItem('time').value,created_at:edited?.created_at||'9999-12-31T23:59:59.999Z',symbol:form.elements.namedItem('symbol').value,side:form.elements.namedItem('side').value,session:form.elements.namedItem('session').value,source:'manual',actual_pnl_input:manualResultMode==='partial'?null:amount,actual_planned_rr_input:rr===''?null:Number(rr),partial_closes:manualResultMode==='partial'?rows:[],risk_amount_input:null};
    const selectedTP=$('#manual-tp-hit').value;candidate.tp_hit=selectedTP==='custom'?Number($('#custom-tp-number').value):selectedTP===''?null:Number(selectedTP);
    for(const field of ['entry_time','exit_time','first_close_time','last_close_time','partial_closes_json'])delete candidate[field];
    const ledger=replayJournal(state.data.profile,[...state.data.trades.filter(trade=>trade.id!==manualEditId),candidate]),events=ledger.close_events?.filter(event=>event.trade_id===id),derived=ledger.trades.find(trade=>trade.id===id);
    if(!events?.length)throw new Error('The close timeline preview is unavailable. Refresh the page.');
    pnl=derived.pnl;before=events[0].balance_before;after=events.at(-1).balance_after;
    message=`${pnl>0?'Win':pnl<0?'Loss':'Breakeven'} · Before first close: ${usd(before)}. ${manualResultMode==='partial'?'Closes settle in date and time order, including other journal trades between them.':'Your net result updates the balance at this date and time.'}`;
  }catch(error){valid=false;message=error.message||'This close timeline could not be calculated.';const validationInput=manualResultMode==='partial'?$('#partial-close-rows .partial-pnl'):pnlInput;validationInput?.setCustomValidity(message);}}
  $('#manual-preview').innerHTML=`<div><span>Net result</span><strong class="${tone(pnl)}">${valid?usd(pnl,true):'—'}</strong></div><div><span>${manualResultMode==='partial'?'Balance after last close':'Balance after close'}</span><strong>${valid?usd(after):'—'}</strong></div><span class="manual-preview-icon">${icon(pnl>0?'trending-up':pnl<0?'trending-down':'target')}</span><small class="risk-preview-note">${escapeHTML(message)}</small>`;
}
function imageGallery(images){
  if(!images?.length)return '';
  return `<div class="trade-image-gallery"><span>CHART SCREENSHOTS</span><div>${images.map(image=>`<a href="${escapeHTML(image.url)}" target="_blank" rel="noopener" title="Open ${escapeHTML(image.name)}"><img src="${escapeHTML(image.url)}" alt="${escapeHTML(image.name)}" loading="lazy"><span>${escapeHTML(image.name)}${image.is_public?'':' · Private'}</span></a>`).join('')}</div></div>`;
}
function renderManualImages(){
  const share=$('#share-trade-images').checked;
  $('#manual-images').innerHTML=manualImages.map(image=>`<div class="attachment-tile"><img src="${escapeHTML(image.url)}" alt="${escapeHTML(image.name)}"><button type="button" data-remove-image="${escapeHTML(image.id)}" aria-label="Remove ${escapeHTML(image.name)}">${icon('x')}</button><small>${image.is_public?'Public':'Private'}</small></div>`).join('')+pendingImages.map((item,index)=>`<div class="attachment-tile pending"><img src="${item.url}" alt="${escapeHTML(item.file.name)}"><button type="button" data-remove-pending="${index}" aria-label="Remove ${escapeHTML(item.file.name)}">${icon('x')}</button><small>${share?'Will be shared':'Private · New'}</small></div>`).join('');
  $('#image-count-label').textContent=`${manualImages.length+pendingImages.length} / 4`;
  $('.image-upload-box').classList.toggle('hidden',manualImages.length+pendingImages.length>=4);
}
async function uploadTradeImage(tradeId,item){
  const data=new FormData();data.append('trade_id',tradeId);data.append('file',item.file);data.append('is_public',String($('#share-trade-images').checked));
  const response=await fetch('/api/images',{method:'POST',body:data});const result=await response.json();
  if(!response.ok)throw new Error(result.error||'The image could not be saved.');return result;
}
function openManualTrade(t) {
  const outcome=t.pnl>0?'Win':t.pnl<0?'Loss':'Breakeven',actual=t.actual_pnl_input!=null;
  const legacyRisk=t.risk_amount==null?'':`${detailRow('Historical risk amount',usd(t.risk_amount))}${knownNumber(t.planned_rr)?detailRow('Historical target reward',usd(t.risk_amount*t.planned_rr)):''}`;
  showDrawer(`<div class="drawer-title"><h2>${escapeHTML(t.symbol)}</h2><span class="side-badge ${t.side==='short'?'short':''}">${t.side==='short'?'SHORT':'LONG'}</span><span class="badge">${t.source==='demo'?'EXAMPLE':actual?'ACTUAL P&L':'HISTORICAL'}</span></div><p class="drawer-subtitle">${fullDate(t.exit_time)} · ${time(t.exit_time)}</p><div class="drawer-pnl"><strong class="${tone(t.pnl)}">${usd(t.pnl,true)}</strong><p>${actual?'Whole-trade net profit / loss · after fees':'Historical calculated result'}</p></div><div class="drawer-stats"><div class="drawer-stat"><span>Realized R-multiple</span><strong class="${tone(t.r_multiple)}">${rformat(t.r_multiple)}</strong></div><div class="drawer-stat"><span>Planned R:R</span><strong>${rrformat(t.planned_rr)}</strong></div></div>${detailRow('Trade result',`<span class="${tone(t.pnl)}">${outcome}</span>`)}${detailRow(t.partial_closes?.length?'Before first close':'Balance before',usd(t.balance_before))}${detailRow('TP hits',tradeTPHits(t).length?escapeHTML(tradeTPHits(t).map(tpName).join(' · ')):'Not recorded')}${partialBreakdown(t)}${detailRow('Fib level / target',escapeHTML(t.fib_target||'—'))}${legacyRisk}${t.partial_closes?.length?`${detailRow('First close',`${fullDate(t.first_close_time||t.entry_time)} · ${time(t.first_close_time||t.entry_time)}`)}${detailRow('Last close',`${fullDate(t.last_close_time||t.exit_time)} · ${time(t.last_close_time||t.exit_time)}`)}`:`${detailRow('Trade date',fullDate(t.exit_time))}${detailRow('Time',time(t.exit_time))}`}${detailRow('Trading session',sessionChip(t.session))}${detailRow(t.partial_closes?.length?'After last close':'Balance after',usd(t.balance_after))}${imageGallery(t.images)}${t.notes?`<div class="manual-notes"><span>YOUR NOTES</span><p>${escapeHTML(t.notes)}</p></div>`:''}<div class="trade-explanation">${actual?'Your entered net profit or loss updates the balance. TP, Fib, and planned R:R are setup details. R-multiple is unrecorded because no initial risk was supplied.':'This historical entry keeps its original calculation. Editing and saving records its net result as actual profit or loss.'}</div>${state.data.is_owner?`<div class="manual-entry-actions"><button class="button secondary" data-edit-trade="${escapeHTML(t.id)}">${icon('sliders')}Edit trade</button><button class="text-button delete-entry-button" data-show-delete="${escapeHTML(t.id)}">Delete entry</button></div><div class="manual-delete-confirm hidden" id="manual-delete-confirm"><p>Delete this manual entry? Its result will be removed from the account and calendar.</p><div><button class="button danger" data-delete-trade="${escapeHTML(t.id)}">Delete trade</button><button class="button secondary" data-cancel-delete="">Keep entry</button></div></div>`:''}`,'TRADE DETAILS');
}
async function refreshAfterManual(handle,month){state.handle=handle;state.month=month;state.range='month';state.filter='all';state.search='';state.sessionFilter='all';$('#journal-session').value='all';$('#trade-search').value='';$$('[data-filter]').forEach(button=>button.classList.toggle('active',button.dataset.filter==='all'));await loadState();await loadAccount();if(state.view==='backtest')setView('overview');}

document.addEventListener('click',async event=>{
  if(event.target.closest('[data-reset-journal]')){await openJournalReset();return;}
  const mode=event.target.closest('[data-result-mode]');if(mode){setResultMode(mode.dataset.resultMode);return;}
  if(event.target.closest('#add-partial-close')){capturePartialDraft();if(partialCloseDraft.length<50){partialCloseDraft.push({tp:'',custom:'',pnl:'',date:$('#manual-trade-form').elements.namedItem('date').value,time:$('#manual-trade-form').elements.namedItem('time').value});renderPartialCloses();updateManualPreview();$('#partial-close-rows .partial-close-row:last-child .partial-pnl').focus();}return;}
  const removeClose=event.target.closest('[data-remove-close]');if(removeClose){capturePartialDraft();if(partialCloseDraft.length>1){partialCloseDraft.splice(Number(removeClose.dataset.removeClose),1);renderPartialCloses();updateManualPreview();}return;}
  if(event.target.closest('#reset-manual-form')){const saved=manualEditId?state.data?.trades.find(trade=>trade.id===manualEditId):null;openManualForm(manualDefaultDay,saved||null);toast(saved?'Loaded the saved trade.':'Unsaved form cleared.');return;}

  const authTab=event.target.closest('[data-auth-mode]');if(authTab){setAuthMode(authTab.dataset.authMode);return;}
  if(event.target.closest('[data-auth-open]')){openAuth('login');return;}
  if(event.target.closest('[data-account-security]')){openSecurity();return;}
  if(event.target.closest('[data-auth-logout]')){await signOut();return;}
  const showPassword=event.target.closest('[data-toggle-password]');if(showPassword){const field=document.getElementById(showPassword.dataset.togglePassword);field.type=field.type==='password'?'text':'password';showPassword.textContent=field.type==='password'?'Show':'Hide';showPassword.setAttribute('aria-label',field.type==='password'?'Show password':'Hide password');return;}

  if(event.target.closest('[data-copy-profile]')){try{await navigator.clipboard.writeText(`${['localhost','127.0.0.1','::1','[::1]'].includes(location.hostname)?location.origin:'https://genesis-journal-pau.vercel.app'}/?profile=${encodeURIComponent(state.handle)}`);toast('Public profile link copied.');}catch{toast('Copy the profile URL from your address bar.');}return;}
  const removePending=event.target.closest('[data-remove-pending]');if(removePending){const index=Number(removePending.dataset.removePending);URL.revokeObjectURL(pendingImages[index].url);pendingImages.splice(index,1);renderManualImages();return;}
  const removeImage=event.target.closest('[data-remove-image]');if(removeImage){removeImage.disabled=true;try{await api('/api/images/delete',{image_id:removeImage.dataset.removeImage});manualImages=manualImages.filter(image=>image.id!==removeImage.dataset.removeImage);await loadState();await loadAccount();renderManualImages();toast('Image removed.');}catch(error){removeImage.disabled=false;toast(error.message);}return;}
  const addTrade=event.target.closest('[data-add-trade]');if(addTrade){openManualForm(addTrade.dataset.addTrade);return;}
  const editTrade=event.target.closest('[data-edit-trade]');if(editTrade){const trade=state.data?.trades.find(t=>String(t.id)===editTrade.dataset.editTrade);if(trade)openManualForm('',trade);return;}
  if(event.target.closest('[data-show-delete]')){$('#manual-delete-confirm').classList.remove('hidden');return;}
  if(event.target.closest('[data-cancel-delete]')){$('#manual-delete-confirm').classList.add('hidden');return;}
  const deleteTrade=event.target.closest('[data-delete-trade]');if(deleteTrade){deleteTrade.disabled=true;try{await api('/api/trades/delete',{trade_id:deleteTrade.dataset.deleteTrade,revision:state.data.profile.revision});closeDrawer();await refreshAfterManual(state.ownProfile.handle,state.month);toast('Manual trade deleted. Calendar and stats updated.');}catch(error){deleteTrade.disabled=false;toast(error.message);}return;}
  const nav=event.target.closest('[data-view],[data-goto]');if(nav){setView(nav.dataset.view||nav.dataset.goto);return;}
  const account=event.target.closest('[data-profile]');if(account){await chooseAccount(account.dataset.profile);setView('overview');return;}
  if(event.target.closest('[data-edit-profile]')){openProfileForm();return;}
  const range=event.target.closest('[data-range]');if(range){state.range=range.dataset.range;$$('.chart-ranges button').forEach(b=>b.classList.toggle('active',b===range));renderEquity();return;}
  const trade=event.target.closest('[data-trade]');if(trade){openTrade(trade.dataset.trade);return;}
  const day=event.target.closest('[data-day]');if(day){openDay(day.dataset.day);return;}
  const filter=event.target.closest('[data-filter]');if(filter){state.filter=filter.dataset.filter;$$('[data-filter]').forEach(b=>b.classList.toggle('active',b===filter));renderJournal();return;}
  const source=event.target.closest('[data-source]');if(source){state.source=source.dataset.source;$$('[data-source]').forEach(b=>b.classList.toggle('active',b===source));$('#csv-field').classList.toggle('hidden',state.source!=='csv');return;}
  if(event.target.closest('.month-prev,.month-next')){state.month=monthDate(event.target.closest('.month-prev')?-1:1);await loadAccount();return;}
  
  if(event.target.closest('#export-backtest')){exportBacktest();return;}
});
document.addEventListener('keydown',event=>{
  if(event.key==='Escape'){closeDrawer();$('#sidebar').classList.remove('mobile-open');}
  if(event.key==='Enter'&&event.target.matches('tr[data-trade]'))openTrade(event.target.dataset.trade);
  if(event.key==='Tab'&&$('#detail-drawer').classList.contains('open')){const focusable=$$('#detail-drawer button,#detail-drawer a,#detail-drawer [tabindex="0"]');const first=focusable[0],last=focusable.at(-1);if(event.shiftKey&&document.activeElement===first){event.preventDefault();last.focus();}else if(!event.shiftKey&&document.activeElement===last){event.preventDefault();first.focus();}}
});
$('#month-picker').addEventListener('change',async event=>{if(event.target.value){state.month=event.target.value;state.range='month';await loadAccount();}});
$('#journal-month').addEventListener('change',async event=>{if(event.target.value){state.month=event.target.value;await loadAccount();}});
$('#trade-search').addEventListener('input',event=>{state.search=event.target.value;renderJournal();});
$('#journal-session').addEventListener('change',event=>{state.sessionFilter=event.target.value;renderJournal();});
$('#close-drawer').addEventListener('click',closeDrawer);$('#drawer-backdrop').addEventListener('click',closeDrawer);
$('#mobile-menu').addEventListener('click',()=>$('#sidebar').classList.toggle('mobile-open'));
$('#export-journal').addEventListener('click',()=>exportTrades());
$('#profile-search').addEventListener('input',renderCommunity);
$('#close-signin-dialog').addEventListener('click',()=>{if(!authBusy&&!recoveryCode)$('#signin-dialog').close();});
$('#signin-dialog').addEventListener('cancel',event=>{if(authBusy||recoveryCode)event.preventDefault();});
$('#signin-dialog').addEventListener('close',()=>{clearAuthSecrets();if(!recoveryCode)setAuthMode('login');});
$('#auth-form').addEventListener('submit',submitAuth);
$('#recovery-saved').addEventListener('change',event=>{$('#continue-after-recovery').disabled=!event.target.checked;});
$('#copy-recovery-code').addEventListener('click',async()=>{try{await navigator.clipboard.writeText(recoveryCode);toast('Recovery code copied. Keep it somewhere private.');}catch{toast('Select the recovery code to copy it manually.');}});
$('#download-recovery-code').addEventListener('click',()=>{if(!recoveryCode)return;const contents=`GENESIS JOURNAL — RECOVERY CODE\n\nUsername: ${recoveryUsername}\nRecovery code: ${recoveryCode}\n\nKeep this file private. Anyone with this code can reset your password.\nA replacement recovery code makes earlier codes unusable.\n`;const url=URL.createObjectURL(new Blob([contents],{type:'text/plain;charset=utf-8'}));const anchor=document.createElement('a');anchor.href=url;anchor.download='genesis-journal-recovery-code.txt';anchor.click();setTimeout(()=>URL.revokeObjectURL(url),1000);});
$('#continue-after-recovery').addEventListener('click',async()=>{if(!$('#recovery-saved').checked)return;const next=recoveryNext,username=recoveryUsername;clearRecoveryCode();if(next==='login'){setAuthMode('login',username);toast('Password reset. Sign in with your new password.');}else{$('#signin-dialog').close();try{await refreshAuthenticatedView(next==='setup');toast(next==='security'?'Your new recovery code is saved.':'You’re ready to continue.');}catch(error){toast(error.message);}}});
$('#close-security-dialog').addEventListener('click',()=>$('#security-dialog').close());
$('#security-dialog').addEventListener('close',()=>{$$('#security-dialog input[type="password"]').forEach(input=>input.value='');});
$('#change-password-form').addEventListener('submit',changePassword);
$('#regenerate-recovery-form').addEventListener('submit',replaceRecoveryCode);
$('#manual-trade-form').addEventListener('input',updateManualPreview);
$('#manual-tp-hit').addEventListener('change',updateTPFields);
$('#partial-close-rows').addEventListener('change',event=>{if(event.target.matches('.partial-tp')){const row=event.target.closest('.partial-close-row'),custom=event.target.value==='custom';row.querySelector('.partial-custom-field').classList.toggle('hidden',!custom);row.querySelector('.partial-custom-tp').disabled=!custom;row.querySelector('.partial-custom-tp').required=custom;capturePartialDraft();updateManualPreview();}});
$('#share-trade-images').addEventListener('change',renderManualImages);
$('#trade-images-upload').addEventListener('change',event=>{
  for(const file of event.target.files){
    if(manualImages.length+pendingImages.length>=4){toast('You can attach up to 4 images to a trade.');break;}
    if(!['image/jpeg','image/png','image/webp'].includes(file.type)){toast('Choose PNG, JPG, or WebP images.');continue;}
    if(file.size>5*1024*1024){toast(`${file.name} is larger than 5 MB.`);continue;}
    pendingImages.push({file,url:URL.createObjectURL(file)});
  }
  event.target.value='';renderManualImages();
});
$('#manual-trade-dialog').addEventListener('close',()=>{pendingImages.forEach(item=>URL.revokeObjectURL(item.url));pendingImages=[];});
$('#close-manual-dialog').addEventListener('click',()=>$('#manual-trade-dialog').close());
$('#cancel-manual-dialog').addEventListener('click',()=>$('#manual-trade-dialog').close());
$('#manual-trade-form').addEventListener('submit',async event=>{
  event.preventDefault();const form=event.target,button=form.querySelector('[type=submit]'),errorBox=$('#manual-error');errorBox.classList.add('hidden');button.disabled=true;
  const payload=Object.fromEntries(new FormData(form));payload.planned_rr=payload.planned_rr===''?null:Number(payload.planned_rr);payload.revision=state.data.profile.revision;
  try{if(manualResultMode==='partial'){payload.partial_closes=readPartialCloses();delete payload.actual_pnl;delete payload.tp_hit;}else{payload.partial_closes=[];payload.actual_pnl=Number(payload.actual_pnl);payload.tp_hit=payload.tp_hit==='custom'?Number($('#custom-tp-number').value):payload.tp_hit===''?null:Number(payload.tp_hit);}}
  catch(error){errorBox.textContent=error.message;errorBox.classList.remove('hidden');button.disabled=false;return;}
  const editing=Boolean(manualEditId);if(editing)payload.trade_id=manualEditId;
  try{
    $('#manual-save-label').textContent='Saving trade…';
    const result=await api(editing?'/api/trades/update':'/api/trades',payload);manualEditId=result.trade.id;$('#manual-reset-label').textContent='Revert changes';$('#manual-reset-help').textContent='Reloads this saved trade';
    let imageError=null;const originalCount=pendingImages.length;
    while(pendingImages.length){
      $('#manual-save-label').textContent=`Saving image ${originalCount-pendingImages.length+1} of ${originalCount}…`;
      const item=pendingImages[0];try{const uploaded=await uploadTradeImage(result.trade.id,item);manualImages.push(uploaded.image);URL.revokeObjectURL(item.url);pendingImages.shift();}catch(error){imageError=error;break;}
    }
    await refreshAfterManual(result.profile.handle,result.month||payload.date.slice(0,7));
    if(imageError){renderManualImages();errorBox.textContent=`Your trade was saved. ${imageError.message} Save changes to retry the remaining images.`;errorBox.classList.remove('hidden');}
    else{$('#manual-trade-dialog').close();toast(editing?'Trade updated. Calendar and stats recalculated.':'Trade saved. Calendar and stats updated.');}
  }
  catch(error){errorBox.textContent=error.message;errorBox.classList.remove('hidden');}finally{button.disabled=false;}
  $('#manual-save-label').textContent=manualEditId?'Save changes':'Save trade';
});
$('#close-profile-dialog').addEventListener('click',()=>$('#profile-dialog').close());
$('#profile-form').addEventListener('submit',async event=>{
  event.preventDefault();const form=event.target,button=form.querySelector('[type=submit]');button.disabled=true;$('#profile-error').classList.add('hidden');
  const payload=Object.fromEntries(new FormData(form));payload.starting_balance=Number(payload.starting_balance);payload.is_public=form.elements.namedItem('is_public').checked;if(state.ownProfile)payload.revision=state.ownProfile.revision;
  try{const result=await api('/api/profile',payload);state.ownProfile=result.profile;state.handle=result.profile.handle;await loadState();await loadAccount();$('#profile-dialog').close();setView('overview');toast('Profile saved. Your balances are up to date.');}catch(error){$('#profile-error').textContent=error.message;$('#profile-error').classList.remove('hidden');}finally{button.disabled=false;}
});
function updateStrategyFields() { const sma=$('#strategy-select').value==='sma';$$('.sma-fields').forEach(el=>{el.classList.toggle('hidden',!sma);el.querySelectorAll('input').forEach(input=>input.disabled=!sma);});$('.rsi-field').classList.toggle('hidden',sma);$('.rsi-field input').disabled=sma;}
$('#strategy-select').addEventListener('change',updateStrategyFields);
$('#csv-upload').addEventListener('change',async event=>{
  const file=event.target.files[0];if(!file)return;
  if(file.size>10*1024*1024){toast('Choose a CSV smaller than 10 MB.');event.target.value='';return;}
  state.csv=await file.text();$('#upload-name').textContent=file.name;toast('CSV loaded. Choose the date range and run your test.');
});
$('#backtest-form').addEventListener('submit',async event=>{
  event.preventDefault();const button=event.target.querySelector('[type=submit]'),errorBox=$('#backtest-error');errorBox.classList.add('hidden');
  if(state.source==='csv'&&!state.csv){errorBox.textContent='Choose a price CSV before running the backtest.';errorBox.classList.remove('hidden');return;}
  const config=Object.fromEntries(new FormData(event.target));
  for(const key of ['initial_balance','risk_percent','reward_risk','stop_loss_pct','fast_period','slow_period','rsi_period','commission','slippage_bps'])if(config[key]!==undefined)config[key]=Number(config[key]);
  if(config.end_date<config.start_date){errorBox.textContent='The end date must be after the start date.';errorBox.classList.remove('hidden');return;}
  if(state.source==='csv')config.csv=state.csv;
  button.disabled=true;$('#run-label').textContent='Running experiment…';
  try{state.result=await api('/api/backtest',config);await loadState(true);renderBacktestResult();toast('Backtest complete. Explore the results below.');if(innerWidth<980)$('#backtest-output').scrollIntoView({behavior:'smooth',block:'start'});}
  catch(error){errorBox.textContent=error.message;errorBox.classList.remove('hidden');}finally{button.disabled=false;$('#run-label').textContent='Run backtest';}
});
window.addEventListener('hashchange',()=>setView(location.hash.slice(1),false));
function updateLiveClock(){
  const now=new Date(),clock=formatClock(now),session=getFxSession(now);
  $('#live-time').textContent=clock.time;$('#live-time').title=clock.zone;
  $('#live-date').textContent=`${clock.date} · ${clock.zone.split('/').at(-1).replaceAll('_',' ')}`;
  $('#live-session').textContent=session.label;$('#live-session').dataset.session=session.key;
}
async function initialize(){
  icons();updateStrategyFields();updateLiveClock();setInterval(updateLiveClock,1000);
  try{let prefs={};try{prefs=JSON.parse(localStorage.getItem('genesis-web-preferences')||'{}');}catch{}
    await loadState();state.month=prefs.month&&/^\d{4}-\d{2}$/.test(prefs.month)?prefs.month:new Date().toLocaleDateString('en-CA').slice(0,7);
    state.handle=new URL(location.href).searchParams.get('profile')||prefs.handle||state.ownProfile?.handle||'demo';
    try{await loadAccount();}catch{state.handle=state.ownProfile?.handle||'demo';await loadAccount();}
    renderAccounts();setView(location.hash.slice(1)||'overview',false);
  }catch(error){$('#account-title').textContent='Unable to load journal';$('#metrics').innerHTML=`<div class="form-error" style="grid-column:1/-1">${escapeHTML(error.message)} Refresh the page to try again.</div>`;toast(error.message);}
}
initialize();
