/* Captive Portal Stage 2 client (English-only): skeletons, waiting/success/failure polish, Add time, zero checkbox. ES5-safe. */
(function(){'use strict';
var D=document,W=window,A=D.getElementById('portal-app');if(!A)return;
var LS=W.localStorage,SS=W.sessionStorage,E=encodeURIComponent;
var KT='wifi_portal_tx',KH='wifi_portal_theme',KA='wifi_portal_auto';
function $(i){return D.getElementById(i);}
function on(n,e,f){if(n)n.addEventListener(e,f);}
function mk(g,c,x){var n=D.createElement(g);if(c)n.className=c;if(x!==undefined)n.textContent=x;return n;}
function tx(n,s){if(n)n.textContent=s;}
function sa(n,k,v){if(n)n.setAttribute(k,v);}
function sh(n,v){if(n)n.hidden=!v;}
function cl(n,c){if(n)n.className=c;}
function p2(n){return n<10?'0'+n:String(n);}
function trm(v){return String(v||'').replace(/^\s+|\s+$/g,'');}
function sg(s,k){try{return s.getItem(k);}catch(e){return null;}}
function ss(s,k,v){try{s.setItem(k,v);}catch(e){}}
function sd(s,k){try{s.removeItem(k);}catch(e){}}
function at(k){return A.getAttribute(k)||'';}
function ci(k){if(st[k]){clearInterval(st[k]);st[k]=null;}}
function redM(){return Boolean(W.matchMedia&&W.matchMedia('(prefers-reduced-motion: reduce)').matches);}

var st={mac:at('data-mac'),ip:at('data-ip'),ll:at('data-link-login'),lo:at('data-link-orig'),itx:at('data-tx'),stkMs:parseInt(at('data-stk-timeout-ms'),10)||300000,tVer:at('data-terms-version')||'2026-01',tTxt:'',pkgs:[],pSt:'loading',pErr:'',mode:'pkg',pId:null,hr:{enabled:false,baseHourlyRateKes:10,roundingStepKes:1,minimumChargeKes:5,minHours:1,maxHours:24,maxDevices:1},hours:1,sec:'',sess:null,txId:null,txAt:0,lastPay:null,lastUrl:'/api/payments/stk-push',rcpt:'',busy:false,done:false,sock:null,pollT:null,stkT:null,sessT:null,provT:null,tthT:null,stExT:null,sw:null,chId:null,swPh:''};
var el={},ps='off:offline-banner,cb:connecting-banner,ac:active-session-card,aw:active-welcome-line,am:active-pkg-meta,tthB:tether-banner,tthT:tether-banner-text,acd:active-countdown,lb:router-login-btn,cl:continue-browsing-link,atB:add-time-btn,fl:portal-flow,al:portal-alert,phH:plans-heading,pc:packages-count,pg:packages-grid,hb:hourly-box,hrn:hourly-rate-note,hpv:hourly-price-preview,hdb:hourly-dec-btn,hlb:hourly-hours-label,hib:hourly-inc-btn,hsb:hourly-select-btn,hdv:hourly-device-badge,pf:checkout-form,ph:phone-input,pfb:phone-feedback,pB:pay-submit-btn,ovB:open-voucher-btn,orB:open-recover-btn,cvB:close-voucher-btn,crB:close-recover-btn,pv:panel-voucher,pr:panel-reconnect,vf:voucher-form,vi:voucher-code-input,vB:voucher-submit-btn,rf:reconnect-form,ri:recover-identifier-input,rB:reconnect-submit-btn,swB:switch-device-box,swD:switch-box-desc,swM:switch-box-meta,swRF:switch-request-form,swPh:switch-phone-input,swSB:switch-send-btn,swVF:switch-verify-form,swCd:switch-code-input,swVB:switch-verify-btn,swRB:switch-resend-btn,sc:payment-status-card,sp:status-spinner,okI:status-ok-icon,noI:status-no-icon,prg:status-progress,stT:status-title,stM:status-message,sb:stk-timer-box,scd:stk-countdown,eb:status-expiry-box,ebl:status-expiry-label,ebv:status-expiry-value,rv:status-receipt-value,s1:step-stk,s1s:step-stk-sub,s2:step-paid,s2s:step-paid-sub,s3:step-active,s3s:step-active-sub,ryB:status-retry-btn,satB:status-add-time-btn,rsB:status-reset-btn,otB:open-terms-btn,ftB:footer-terms-btn,tmM:terms-modal,tmB:terms-modal-body,tmV:terms-modal-version,ctB:close-terms-btn,okTB:terms-ok-btn,mf:mikrotik-login-form,mu:mt-username,mp:mt-password,md:mt-dst,thB:theme-toggle'.split(',');
for(var pi=0;pi<ps.length;pi+=1){var kv=ps[pi].split(':');el[kv[0]]=$(kv[1]);}
if(el.tmB)st.tTxt=el.tmB.textContent;

function nPh(v){var c=trm(v).replace(/[\s\-()]/g,'').replace(/^\+/,'');return /^254[17]\d{8}$/.test(c)?c:/^0[17]\d{8}$/.test(c)?'254'+c.slice(1):/^[17]\d{8}$/.test(c)?'254'+c:null;}
function fDur(m){if(m<60)return m+' min';if(m%1440===0){var dy=m/1440;return dy===1?'24 Hours':dy+' Days';}if(m%60===0){var hr=m/60;return hr===1?'1 Hour':hr+' Hours';}return Math.floor(m/60)+'h '+(m%60)+'m';}
function fShort(s){s=Math.max(0,Math.floor(s));var d=Math.floor(s/86400),h=Math.floor((s%86400)/3600),m=Math.floor((s%3600)/60);return d>0?d+'d '+h+'h':h>0?h+'h '+m+'m':m>0?m+'m '+(s%60)+'s':s+'s';}
function fSpd(k){if(k>=1024){var m=k/1024;return(Math.floor(m)===m?m:m.toFixed(1))+' Mbps';}return k+' Kbps';}
function fCd(s){s=Math.max(0,Math.floor(s));var d=Math.floor(s/86400),h=Math.floor((s%86400)/3600),m=Math.floor((s%3600)/60);return(d>0?d+'d ':'')+p2(h)+':'+p2(m)+':'+p2(s%60);}
function fExp(i){if(!i)return'';try{return new Date(i).toLocaleString([],{month:'short',day:'2-digit',hour:'2-digit',minute:'2-digit'});}catch(e){return String(i);}}
function cHr(hrs){var h=st.hr,step=h.roundingStepKes||1,raw=(h.baseHourlyRateKes||10)*hrs;return Math.max(1,h.minimumChargeKes||1,Math.round(Math.round(raw/step)*step));}

function req(m,u,b,cb){
  if(typeof navigator!=='undefined'&&navigator.onLine===false){cb({status:0,code:'',message:'You are offline. Reconnect to WiFi and try again.',details:null},null);return;}
  var x=new XMLHttpRequest();x.open(m,u,true);x.setRequestHeader('Accept','application/json');
  if(b!==null)x.setRequestHeader('Content-Type','application/json');x.timeout=20000;
  x.onreadystatechange=function(){
    if(x.readyState!==4)return;var d={};if(x.responseText){try{d=JSON.parse(x.responseText);}catch(e){}}
    if(x.status>=200&&x.status<300){cb(null,d);return;}
    var er=(d&&d.error)||{},msg=(er.details&&er.details[0]&&er.details[0].message)||er.message||(x.status>0?'Request failed ('+x.status+')':'Network error. Check your WiFi and try again.');
    cb({status:x.status,code:er.code||'',message:msg,details:er.details||null},null);
  };
  x.onerror=x.ontimeout=function(){cb({status:0,code:'',message:'Network error. Check your WiFi and try again.',details:null},null);};
  x.send(b!==null?JSON.stringify(b):null);
}
function alrt(m,k){tx(el.al,m);cl(el.al,'al '+(k==='info'?'ali':'ale'));sh(el.al,1);}
function clrA(){sh(el.al,0);tx(el.al,'');}
function uOff(){var o=typeof navigator!=='undefined'&&navigator.onLine===false;sh(el.off,o);if(!o&&st.txId&&!st.done)pollTx(st.txId,false);}
function gThm(){var s=sg(LS,KH);return(s==='light'||s==='dark')?s:((W.matchMedia&&W.matchMedia('(prefers-color-scheme: dark)').matches)?'dark':'light');}
function aThm(x){var R=D.documentElement;if(x==='light'||x==='dark')sa(R,'data-theme',x);else R.removeAttribute('data-theme');var d=gThm()==='dark';tx(el.thB,d?'Light':'Dark');sa(el.thB,'aria-pressed',d?'true':'false');}

function syTx(id){if(!W.history||!W.history.replaceState)return;try{var q=[];if(st.mac)q.push('mac='+E(st.mac));if(st.ip)q.push('ip='+E(st.ip));if(st.ll)q.push('link-login-only='+E(st.ll));if(st.lo)q.push('link-orig='+E(st.lo));if(id)q.push('tx='+E(id));W.history.replaceState(null,'',W.location.pathname+(q.length?'?'+q.join('&'):''));}catch(e){}}
function svTx(id,ms){ss(LS,KT,JSON.stringify({txId:id,mac:st.mac,ms:ms}));syTx(id);}
function clTx(){sd(LS,KT);syTx('');}
function rdTx(){if(st.itx)return{txId:st.itx,ms:0};var r=sg(LS,KT);if(!r)return null;try{var p=JSON.parse(r);return(p&&p.txId&&(!st.mac||!p.mac||p.mac===st.mac))?p:null;}catch(e){return null;}}

function openSec(w){
  clrA();st.sec=(st.sec===w)?'':w;var v=st.sec==='voucher',r=st.sec==='recover';
  sh(el.pv,v);sh(el.pr,r);cl(el.ovB,'ql'+(v?' on':''));sa(el.ovB,'aria-expanded',v?'true':'false');
  cl(el.orB,'ql'+(r?' on':''));sa(el.orB,'aria-expanded',r?'true':'false');
  if(v&&el.vi)el.vi.focus();if(r&&el.ri)el.ri.focus();
}
function openTerms(){if(st.tTxt)tx(el.tmB,st.tTxt);tx(el.tmV,'Version '+st.tVer);sh(el.tmM,1);if(el.ctB)el.ctB.focus();}
function closeTerms(){sh(el.tmM,0);}
function openAddTime(){
  sh(el.sc,0);sh(el.fl,1);
  if(el.phH&&el.phH.scrollIntoView){try{el.phH.scrollIntoView({behavior:redM()?'auto':'smooth',block:'start'});}catch(e){el.phH.scrollIntoView();}}
}
function cPh(s){
  var r=trm(el.ph.value);
  if(!r){cl(el.ph,'plg'+(s?' inv':''));cl(el.pfb,'fh'+(s?' err':''));tx(el.pfb,s?'Enter your M-Pesa phone number (e.g. 0712345678).':'Safaricom 07XX, 01XX, or 2547XX.');uLck();return null;}
  var n=nPh(r);cl(el.ph,'plg'+(n?'':' inv'));cl(el.pfb,'fh '+(n?'ok':'err'));tx(el.pfb,n?'M-Pesa number: '+n:'Enter a valid Kenyan number (07XX, 01XX, or 2547XX).');uLck();return n;
}
function selPkg(){for(var i=0;i<st.pkgs.length;i+=1)if(st.pkgs[i].id===st.pId)return st.pkgs[i];return null;}
function rHourly(){
  var h=st.hr;if(!h||!h.enabled){sh(el.hb,0);if(st.mode==='hourly')st.mode='pkg';return;}
  sh(el.hb,1);if(st.hours<h.minHours)st.hours=h.minHours;if(st.hours>h.maxHours)st.hours=h.maxHours;
  var s=st.mode==='hourly';cl(el.hb,'hr'+(s?' selected':''));
  tx(el.hrn,'KES '+h.baseHourlyRateKes+'/hr ('+h.minHours+'-'+h.maxHours+')');tx(el.hlb,fDur(st.hours*60));tx(el.hpv,'KES '+cHr(st.hours));
  el.hdb.disabled=st.hours<=h.minHours;el.hib.disabled=st.hours>=h.maxHours;tx(el.hsb,s?'Selected':'Choose Hours');tx(el.hdv,(h.maxDevices||1)===1?'1 device':h.maxDevices+' devices');
}
function uLck(){
  var nm=!st.mac,okPh=Boolean(nPh(el.ph.value)),hasP=false,prc=0;
  if(st.mode==='hourly'&&st.hr.enabled){hasP=true;prc=cHr(st.hours);}else{var p=selPkg();if(p){hasP=true;prc=p.priceKes;}}
  el.pB.disabled=st.busy||!(hasP&&okPh&&!nm);sa(el.pB,'aria-busy',st.busy?'true':'false');
  tx(el.pB,st.busy?'Sending M-Pesa prompt...':hasP?('Pay KES '+prc+' with M-Pesa'):'Select a plan and enter phone');
  el.vB.disabled=el.rB.disabled=el.swSB.disabled=el.swVB.disabled=el.swRB.disabled=st.busy||nm;
}
function mkSkel(){
  var c=mk('div','sk-card');sa(c,'aria-hidden','true');
  var r=mk('div','sk-row');r.appendChild(mk('span','sk-l sk-w1'));r.appendChild(mk('span','sk-dot'));c.appendChild(r);
  c.appendChild(mk('span','sk-l sk-w2'));
  var ch=mk('div','sk-chips');ch.appendChild(mk('span','sk-c'));ch.appendChild(mk('span','sk-c'));ch.appendChild(mk('span','sk-c'));c.appendChild(ch);
  return c;
}
function rPkgs(){
  while(el.pg.firstChild)el.pg.removeChild(el.pg.firstChild);
  sa(el.pg,'aria-busy',st.pSt==='loading'?'true':'false');
  if(st.pSt==='loading'){for(var k=0;k<4;k+=1)el.pg.appendChild(mkSkel());tx(el.pc,'');rHourly();uLck();return;}
  if(st.pSt!=='ready'||!st.pkgs.length){
    var b=mk('div','sx');
    if(st.pSt==='error'){b.appendChild(mk('div','','Could not load plans: '+(st.pErr||'Network error.')));var bt=mk('button','bt bs bsm','Retry');bt.type='button';on(bt,'click',lPkgs);b.appendChild(bt);}
    else tx(b,'No WiFi plans available right now.');
    el.pg.appendChild(b);tx(el.pc,'');rHourly();uLck();return;
  }
  tx(el.pc,st.pkgs.length+' '+(st.pkgs.length===1?'plan':'plans'));
  for(var i=0;i<st.pkgs.length;i+=1)(function(p){
    var s=st.mode==='pkg'&&p.id===st.pId,c=mk('button','pkg-card'+(s?' selected':''));c.type='button';sa(c,'aria-pressed',s?'true':'false');
    var top=mk('div','pt'),tw=mk('div','ptw'),rt=mk('div','pr');
    tw.appendChild(mk('span','pn',p.name));tw.appendChild(mk('div','pp','KES '+p.priceKes));
    if(p.isPopular)rt.appendChild(mk('span','pop','Popular'));
    var chk=mk('span','pk','\u2713');sa(chk,'aria-hidden','true');rt.appendChild(chk);top.appendChild(tw);top.appendChild(rt);c.appendChild(top);
    var sp=mk('div','pme'),md=p.maxDevices||1,tg=[fDur(p.durationMinutes)];
    if(typeof p.downloadSpeedKbps==='number'&&typeof p.uploadSpeedKbps==='number')tg.push(fSpd(p.downloadSpeedKbps)+' / '+fSpd(p.uploadSpeedKbps));
    tg.push(md===1?'1 device':md+' devices');tg.push(p.dataLimitMb?p.dataLimitMb+' MB':'Unlimited');
    for(var j=0;j<tg.length;j+=1)sp.appendChild(mk('span','ch',tg[j]));
    if(md===1)sp.appendChild(mk('span','pod','One device per payment'));
    c.appendChild(sp);on(c,'click',function(){st.mode='pkg';st.pId=p.id;rPkgs();});el.pg.appendChild(c);
  })(st.pkgs[i]);
  rHourly();uLck();
}
function lCfg(){req('GET','/api/portal/config',null,function(e,r){if(e||!r||!r.data)return;var d=r.data;if(d.termsVersion)st.tVer=d.termsVersion;if(d.termsText)st.tTxt=d.termsText;if(d.hourlyPricing){st.hr=d.hourlyPricing;st.hours=st.hr.minHours||1;rHourly();uLck();}});}
function lPkgs(){
  st.pSt='loading';rPkgs();
  req('GET','/api/packages',null,function(e,r){if(e){st.pSt='error';st.pErr=e.message;rPkgs();return;}st.pkgs=(r&&r.data)||[];st.pSt='ready';if(!st.pId&&st.pkgs.length){var pop=null;for(var i=0;i<st.pkgs.length;i+=1)if(st.pkgs[i].isPopular){pop=st.pkgs[i];break;}st.pId=(pop||st.pkgs[0]).id;}rPkgs();});
}
function pMt(l){if(!l||!l.username||!l.password||!/^https?:\/\//i.test(st.ll))return false;el.mf.action=st.ll;el.mu.value=l.username;el.mp.value=l.password;el.md.value=st.lo||'';el.mf.submit();return true;}

function uSessText(){
  var s=st.sess;if(!s||s.status!=='ACTIVE')return;
  var m=[];if(s.package&&s.package.name)m.push(s.package.name);
  if(s.package&&typeof s.package.downloadSpeedKbps==='number'&&typeof s.package.uploadSpeedKbps==='number')m.push(fSpd(s.package.downloadSpeedKbps)+' / '+fSpd(s.package.uploadSpeedKbps));
  if(s.expiresAt)m.push('Expires '+fExp(s.expiresAt));tx(el.am,m.join(' · '));
  if(!s.expiresAt){tx(el.aw,'Welcome back');tx(el.acd,'Connected');return;}
  var r=Math.floor((new Date(s.expiresAt).getTime()-Date.now())/1000);
  if(r<=0){ci('sessT');st.sess=null;sh(el.ac,0);sh(el.fl,1);return;}
  tx(el.aw,'Welcome back, '+fShort(r)+' left');tx(el.acd,fCd(r));
}
function rSess(s){
  ci('sessT');ci('tthT');st.sess=s;
  if(!s||s.status!=='ACTIVE'){sh(el.ac,0);sh(el.tthB,0);if(el.sc.hidden)sh(el.fl,1);return;}
  stpT();clTx();sh(el.cb,0);sh(el.sc,0);sh(el.fl,0);sh(el.ac,1);
  var sus=Boolean(s.tetherSuspended);sh(el.tthB,sus);
  if(sus){tx(el.tthT,s.tetherMessage||'Hotspot sharing detected. Turn it off to reconnect.');st.tthT=setInterval(function(){chkSt(false);},10000);}
  var hl=Boolean(s.routerLogin&&st.ll)&&!sus;sh(el.lb,hl);sh(el.cl,!hl&&!sus);if(!hl&&!sus&&/^https?:\/\//i.test(st.lo))el.cl.href=st.lo;
  uSessText();if(s.expiresAt)st.sessT=setInterval(uSessText,1000);
}
function autoIn(s){if(!s||s.status!=='ACTIVE'||s.tetherSuspended||!s.routerLogin||!st.ll)return;if(sg(SS,KA)!==s.sessionId){ss(SS,KA,s.sessionId);pMt(s.routerLogin);}}
function stpT(){ci('pollT');ci('stkT');ci('provT');ci('stExT');if(st.sock){try{st.sock.disconnect();}catch(e){}st.sock=null;}}
function sStp(a,b,c){cl(el.s1,'st'+(a?' '+a:''));cl(el.s2,'st'+(b?' '+b:''));cl(el.s3,'st'+(c?' '+c:''));}
function sVis(m){sh(el.sp,m==='wait');sh(el.okI,m==='ok');sh(el.noI,m==='no');cl(el.prg,'prg'+(m==='ok'?' ok':m==='no'?' no':''));}
function subS(id,all){
  if(!id||typeof W.io!=='function')return;
  try{var s=W.io({transports:['websocket','polling']});st.sock=s;s.on('connect',function(){s.emit('transaction:subscribe',{transactionId:id});});
    if(all){s.on('payment:updated',function(d){if(d&&d.status==='PAID')onPd(d);else if(d&&d.status==='FAILED')onFl(d.userMessage||d.resultDesc,false,d.failureTitle);});s.on('session:provisioning',function(){cl(el.s3,'st on');});}
    s.on('session:active',onAct);s.on('session:failed',function(d){onDly(d&&d.message);});}catch(e){}
}
function rstSt(){stpT();clTx();st.txId=null;st.rcpt='';st.done=false;sh(el.sc,0);sh(el.cb,0);sh(el.fl,!(st.sess&&st.sess.status==='ACTIVE'));sh(el.eb,0);sh(el.sb,1);sh(el.ryB,0);sh(el.satB,0);sh(el.rsB,1);tx(el.rsB,'Cancel');sVis('wait');sStp('on','','');tx(el.s1s,'Waiting for PIN confirmation');tx(el.s2s,'Waiting for M-Pesa confirmation');tx(el.s3s,'Activating your device on the hotspot');uLck();}
function onPd(d){if(d&&d.mpesaReceiptNumber)st.rcpt=d.mpesaReceiptNumber;ci('stkT');sh(el.sb,0);sStp('ok','ok',st.done?'ok':'on');tx(el.s1s,'Confirmed on phone');tx(el.s2s,st.rcpt?'Receipt: '+st.rcpt:'Payment verified');if(!st.done){tx(el.s3s,'Authorizing device on WiFi router...');tx(el.stT,'Payment confirmed!');tx(el.stM,'Activating your WiFi now...');}}
function onFl(rs,to,tl){if(st.done)return;st.done=true;stpT();clTx();sh(el.cb,0);sh(el.sb,0);sh(el.eb,0);sVis('no');sStp('no','','');var h=to?'M-Pesa prompt timed out':(tl||'Payment not completed'),b=to?'No confirmation received. Tap Try Again, or use "Already paid?" if you paid.':(rs||'The M-Pesa prompt was cancelled or failed. You have not been charged.');tx(el.s1s,h);tx(el.stT,h);tx(el.stM,b);sh(el.ryB,1);sh(el.satB,0);tx(el.rsB,'Back to Plans');sh(el.rsB,1);}
function onAct(d){
  if(st.done)return;st.done=true;stpT();clTx();sh(el.cb,0);sh(el.sb,0);sVis('ok');sStp('ok','ok','ok');
  tx(el.s3s,'Connected');tx(el.stT,'You are connected');tx(el.stM,'Your WiFi pass is active.');sh(el.ryB,0);sh(el.satB,1);tx(el.rsB,'Back to Plans');sh(el.rsB,0);
  var ex=(d&&d.expiresAt)||(d&&d.session&&d.session.expiresAt)||'';
  if(ex){
    var tickEx=function(){var rem=Math.floor((new Date(ex).getTime()-Date.now())/1000);tx(el.ebl,'Expires '+fExp(ex));tx(el.ebv,rem>0?fCd(rem)+' left':'Active');};
    tickEx();st.stExT=setInterval(tickEx,1000);tx(el.rv,st.rcpt?'Receipt: '+st.rcpt:'');sh(el.eb,1);
  }
  if(!(d&&!d.loggedInImmediately&&d.routerLogin&&pMt(d.routerLogin)))chkSt(true);
}
function onDly(m){if(st.done)return;st.done=true;stpT();clTx();sh(el.cb,0);sh(el.sb,0);sVis('no');sStp('ok','ok','no');tx(el.s3s,'Activation delayed');tx(el.stT,'Activation delayed');tx(el.stM,m||'Payment succeeded. Wait a moment or use "Already paid?" to retry.');sh(el.ryB,0);sh(el.satB,0);tx(el.rsB,'Back to Plans');sh(el.rsB,1);}
function shConn(id,rc){stpT();st.txId=id||null;st.rcpt=rc||'';st.done=false;sh(el.ac,0);sh(el.sc,0);sh(el.fl,1);sh(el.cb,1);subS(id,false);st.provT=setInterval(function(){chkSt(true);},3000);}
function pollTx(id,fin){
  req('GET','/api/payments/'+E(id)+'/status',null,function(e,r){
    if(e){if(e.status===404)rstSt();else if(fin)onFl('',true);return;}
    var x=(r&&r.data)||r;if(!x)return;if(x.createdAt&&!st.txAt)st.txAt=new Date(x.createdAt).getTime();
    if(x.status==='FAILED')onFl(x.userMessage||x.resultDesc,false,x.failureTitle);
    else if(x.status==='PAID'){onPd(x);if(x.session&&x.session.status==='ACTIVE')onAct({expiresAt:x.session.expiresAt,loggedInImmediately:true});}
    else if(fin)onFl('',true);
  });
}
function strtT(id,msg,ms){
  stpT();st.txId=id;st.txAt=ms||Date.now();st.rcpt='';st.done=false;svTx(id,st.txAt);
  sh(el.ac,0);sh(el.cb,0);sh(el.fl,0);sh(el.sc,1);sh(el.eb,0);sh(el.sb,1);sh(el.ryB,0);sh(el.satB,0);tx(el.rsB,'Cancel');sh(el.rsB,1);
  sVis('wait');sStp('on','','');tx(el.stT,'Check your phone');tx(el.stM,msg||'Check your phone and enter your M-Pesa PIN.');tx(el.s1s,'Waiting for PIN confirmation');tx(el.s2s,'Waiting for M-Pesa confirmation');tx(el.s3s,'Activating your device on the hotspot');
  var end=st.txAt+st.stkMs;
  function tkS(){var r=Math.ceil((end-Date.now())/1000);if(r<=0){tx(el.scd,'00:00');ci('stkT');pollTx(id,true);return;}tx(el.scd,p2(Math.floor(r/60))+':'+p2(r%60));}
  tkS();st.stkT=setInterval(tkS,1000);subS(id,true);pollTx(id,false);st.pollT=setInterval(function(){pollTx(id,false);},3000);
}
function chkSt(auto){
  if(!st.mac){var pr=rdTx();if(pr&&pr.txId)strtT(pr.txId,'',pr.ms||0);return;}
  req('GET','/api/portal/status?mac='+E(st.mac)+(st.ip?'&ip='+E(st.ip):''),null,function(e,r){
    if(e||!r||!r.data)return;var d=r.data;
    if(d.state==='ACTIVE'&&d.session){rSess(d.session);if(auto)autoIn(d.session);return;}
    if(d.state==='PROVISIONING'){if(!st.provT)shConn((d.transaction&&d.transaction.transactionId)||(d.session&&d.session.transactionId)||'',(d.transaction&&d.transaction.mpesaReceiptNumber)||'');return;}
    if(d.state==='PENDING'&&d.transaction&&d.transaction.transactionId){var c=d.transaction.createdAt?new Date(d.transaction.createdAt).getTime():Date.now();if(st.txId!==d.transaction.transactionId||el.sc.hidden)strtT(d.transaction.transactionId,'',c);return;}
    if(st.provT){stpT();sh(el.cb,0);}
    rSess(null);var p=rdTx();if(p&&p.txId&&!st.txId)strtT(p.txId,'',p.ms||0);
  });
}
function rSw(d){
  st.sw=d;if(!d){sh(el.swB,0);st.chId=null;return;}sh(el.swB,1);
  tx(el.swD,(d.packageName||'WiFi')+' ('+(d.maskedBoundMac||'**')+'). Verify '+(d.maskedPhone||'****')+' via SMS to switch it here.');
  if(!d.canSwitchDevice){sh(el.swRF,0);sh(el.swVF,0);cl(el.swM,'fh err');tx(el.swM,d.switchBlockedReason==='SWITCH_COOLDOWN_ACTIVE'?'Wait '+(d.cooldownRemainingSeconds||0)+'s before switching again.':'Maximum of '+(d.maxSwitches||1)+' device switch(es) reached.');return;}
  cl(el.swM,'fh');tx(el.swM,'Switches remaining: '+d.switchesRemaining+' / '+d.maxSwitches);sh(el.swRF,!st.chId);sh(el.swVF,st.chId);
}
function sendOtp(ph){
  if(!st.sw||!st.sw.sessionId||st.busy)return;st.busy=true;tx(el.swSB,'Sending SMS...');uLck();
  var p={sessionId:st.sw.sessionId,phone:ph,newMacAddress:st.mac};if(st.ip)p.ipAddress=st.ip;
  req('POST','/api/sessions/switch-device/request',p,function(e,r){st.busy=false;tx(el.swSB,'Send SMS Code');uLck();if(e){alrt(e.message);return;}var d=(r&&r.data)||{};st.chId=d.challengeId;st.swPh=ph;el.swCd.value='';rSw(st.sw);alrt('SMS -> '+(d.maskedPhone||st.sw.maskedPhone||''),'info');el.swCd.focus();});
}
function subStk(url,p,onE){if(st.busy)return;st.busy=true;uLck();el.ryB.disabled=true;req('POST',url,p,function(e,r){st.busy=false;uLck();el.ryB.disabled=false;if(e){onE(e.message);return;}strtT(r.transactionId||(r.data&&r.data.transactionId),r.data&&r.data.customerMessage,Date.now());});}

on(el.thB,'click',function(){var n=gThm()==='dark'?'light':'dark';ss(LS,KH,n);aThm(n);});
on(el.ovB,'click',function(){openSec('voucher');});on(el.orB,'click',function(){openSec('recover');});
on(el.cvB,'click',function(){openSec('');});on(el.crB,'click',function(){openSec('');});
on(el.atB,'click',openAddTime);on(el.satB,'click',openAddTime);
on(el.otB,'click',openTerms);on(el.ftB,'click',openTerms);on(el.ctB,'click',closeTerms);on(el.okTB,'click',closeTerms);
on(el.tmM,'click',function(e){if(e.target===el.tmM)closeTerms();});
on(D,'keydown',function(e){if((e.key==='Escape'||e.keyCode===27)&&!el.tmM.hidden)closeTerms();});
on(el.ph,'input',function(){cPh(false);});on(el.ph,'blur',function(){cPh(false);});
on(el.lb,'click',function(){if(st.sess&&st.sess.routerLogin)pMt(st.sess.routerLogin);});
on(el.rsB,'click',function(){rstSt();chkSt(false);});
on(el.ryB,'click',function(){if(!st.lastPay){rstSt();return;}subStk(st.lastUrl,st.lastPay,function(m){rstSt();alrt(m,'error');});});
on(el.hdb,'click',function(){if(st.hours>st.hr.minHours){st.hours-=1;st.mode='hourly';rPkgs();}});
on(el.hib,'click',function(){if(st.hours<st.hr.maxHours){st.hours+=1;st.mode='hourly';rPkgs();}});
on(el.hsb,'click',function(){st.mode='hourly';rPkgs();});
on(el.pf,'submit',function(e){
  e.preventDefault();if(st.busy)return;clrA();if(!st.mac){alrt('Reconnect to WiFi so your device MAC can be detected.');return;}
  var ph=cPh(true);if(!ph){el.ph.focus();return;}
  if(st.mode==='hourly'&&st.hr.enabled){var hp={hours:st.hours,phone:ph,mac:st.mac};if(st.ip)hp.ipAddress=st.ip;st.lastPay=hp;st.lastUrl='/api/payments/hourly-stk-push';subStk(st.lastUrl,hp,function(m){alrt(m);});return;}
  if(!st.pId){alrt('Select a plan and enter phone');return;}
  var p={packageId:st.pId,phone:ph,mac:st.mac};if(st.ip)p.ipAddress=st.ip;st.lastPay=p;st.lastUrl='/api/payments/stk-push';subStk(st.lastUrl,p,function(m){alrt(m);});
});
on(el.vf,'submit',function(e){
  e.preventDefault();if(st.busy)return;clrA();if(!st.mac){alrt('Reconnect to WiFi so your device MAC can be detected.');return;}
  var c=trm(el.vi.value).replace(/[\s-]+/g,'').toUpperCase();if(!/^[A-Z0-9]{6,32}$/.test(c)){alrt('Enter a valid voucher code (6-32 chars).');el.vi.focus();return;}
  var p={code:c,mac:st.mac};if(st.ip)p.ipAddress=st.ip;st.busy=true;tx(el.vB,'Activating voucher...');uLck();
  req('POST','/api/vouchers/redeem',p,function(er,r){st.busy=false;tx(el.vB,'Redeem Voucher');uLck();if(er){alrt(er.message);return;}el.vi.value='';openSec('');var s=r&&r.data;if(s&&s.status==='PROVISIONING')shConn('','');else if(s){rSess(s);if(!s.loggedInImmediately&&s.routerLogin)pMt(s.routerLogin);}});
});
on(el.rf,'submit',function(e){
  e.preventDefault();if(st.busy)return;clrA();rSw(null);if(!st.mac){alrt('Reconnect to WiFi so your device MAC can be detected.');return;}
  var v=trm(el.ri.value);if(!v){alrt('Enter your phone number or M-Pesa receipt.');el.ri.focus();return;}
  var p={identifier:v,mac:st.mac};if(st.ip)p.ipAddress=st.ip;st.busy=true;tx(el.rB,'Checking payment...');uLck();
  req('POST','/api/portal/recover',p,function(er,r){st.busy=false;tx(el.rB,'Find & Restore Pass');uLck();
    if(er){if(er.code==='SESSION_BOUND_TO_OTHER_DEVICE'&&er.details){if(nPh(v))el.swPh.value=v;rSw(er.details);return;}if(er.code==='PAYMENT_PENDING'&&er.details&&er.details.transactionId){strtT(er.details.transactionId,'',Date.now());return;}alrt(er.message);return;}
    var d=r&&r.data;if(d&&d.outcome==='PROVISIONING')shConn(d.transactionId||'',d.mpesaReceiptNumber||'');else if(d){openSec('');alrt('Welcome back! WiFi restored.','info');rSess(d);if(d.routerLogin)pMt(d.routerLogin);}
  });
});
on(el.swRF,'submit',function(e){e.preventDefault();if(st.busy)return;clrA();var ph=nPh(el.swPh.value);if(!ph){alrt('Enter a valid Kenyan number (07XX, 01XX, or 2547XX).');el.swPh.focus();return;}sendOtp(ph);});
on(el.swRB,'click',function(){clrA();var ph=st.swPh||nPh(el.swPh.value);if(!ph){st.chId=null;rSw(st.sw);el.swPh.focus();return;}sendOtp(ph);});
on(el.swVF,'submit',function(e){
  e.preventDefault();if(st.busy||!st.chId)return;clrA();var cd=trm(el.swCd.value).replace(/\s+/g,'');if(!/^\d{6}$/.test(cd)){alrt('Enter the 6-digit SMS code.');el.swCd.focus();return;}
  var p={challengeId:st.chId,code:cd,macAddress:st.mac};if(st.ip)p.ipAddress=st.ip;st.busy=true;tx(el.swVB,'Switching device...');uLck();
  req('POST','/api/sessions/switch-device/verify',p,function(er,r){st.busy=false;tx(el.swVB,'Verify & Switch Device');uLck();if(er){alrt(er.message);return;}var d=r&&r.data;rSw(null);openSec('');if(d&&d.status==='PROVISIONING')shConn(d.transactionId||'','');else if(d){alrt('Device switched! Connecting...','info');rSess(d);if(!d.loggedInImmediately&&d.routerLogin)pMt(d.routerLogin);}});
});
on(W,'online',uOff);on(W,'offline',uOff);
aThm(sg(LS,KH));uOff();uLck();lCfg();lPkgs();chkSt(true);
})();
