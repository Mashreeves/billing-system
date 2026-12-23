/* Production Captive Portal client (English-only, speed hidden by default, optional hourly stepper). ES5-safe. */
(function(){'use strict';
var D=document,W=window,A=D.getElementById('portal-app');if(!A)return;
var LS=W.localStorage,SS=W.sessionStorage,E=encodeURIComponent;
var KT='wifi_portal_tx',KH='wifi_portal_theme',KA='wifi_portal_auto';
function $(i){return D.getElementById(i);}
function on(n,e,f){if(n)n.addEventListener(e,f);}
function mk(g,c,x){var n=D.createElement(g);if(c)n.className=c;if(x!==undefined)n.textContent=x;return n;}
function tx(n,s){if(n)n.textContent=s;}
function sa(n,k,v){if(n)n.setAttribute(k,v);}
function p2(n){return n<10?'0'+n:String(n);}
function trm(v){return String(v||'').replace(/^\s+|\s+$/g,'');}
function sg(s,k){try{return s.getItem(k);}catch(e){return null;}}
function ss(s,k,v){try{s.setItem(k,v);}catch(e){}}
function sd(s,k){try{s.removeItem(k);}catch(e){}}
function at(k){return A.getAttribute(k)||'';}

var st={
  mac:at('data-mac'),ip:at('data-ip'),ll:at('data-link-login'),lo:at('data-link-orig'),itx:at('data-tx'),
  stkMs:parseInt(at('data-stk-timeout-ms'),10)||300000,
  pkgs:[],pSt:'loading',pErr:'',mode:'pkg',pId:null,
  hr:{enabled:false,baseHourlyRateKes:10,roundingStepKes:1,minimumChargeKes:5,minHours:1,maxHours:24,maxDevices:1},
  hours:1,
  sess:null,txId:null,txAt:0,lastPay:null,lastUrl:'/api/payments/stk-push',rcpt:'',
  busy:false,done:false,sock:null,pollT:null,stkT:null,sessT:null,provT:null,tthT:null,sw:null,chId:null,swPh:''
};
var el={},pairs='off:offline-banner,ac:active-session-card,an:active-pkg-name,am:active-pkg-meta,tthB:tether-banner,tthT:tether-banner-text,acd:active-countdown,lb:router-login-btn,cl:continue-browsing-link,mc:portal-main-card,al:portal-alert,tb:tab-buy,tv:tab-voucher,tr:tab-reconnect,pb:panel-buy,pv:panel-voucher,pr:panel-reconnect,pc:packages-count,pg:packages-grid,hb:hourly-box,hrn:hourly-rate-note,hpv:hourly-price-preview,hdb:hourly-dec-btn,hlb:hourly-hours-label,hib:hourly-inc-btn,hsb:hourly-select-btn,hdv:hourly-device-badge,pf:checkout-form,ph:phone-input,pfb:phone-feedback,tm:terms-checkbox,pB:pay-submit-btn,vf:voucher-form,vi:voucher-code-input,vB:voucher-submit-btn,rf:reconnect-form,ri:recover-identifier-input,rB:reconnect-submit-btn,swB:switch-device-box,swD:switch-box-desc,swM:switch-box-meta,swRF:switch-request-form,swPh:switch-phone-input,swSB:switch-send-btn,swVF:switch-verify-form,swCd:switch-code-input,swVB:switch-verify-btn,swRB:switch-resend-btn,sc:payment-status-card,sp:status-spinner,stT:status-title,stM:status-message,sb:stk-timer-box,scd:stk-countdown,eb:status-expiry-box,ebl:status-expiry-label,ebv:status-expiry-value,rv:status-receipt-value,s1:step-stk,s1s:step-stk-sub,s2:step-paid,s2s:step-paid-sub,s3:step-active,s3s:step-active-sub,ryB:status-retry-btn,rsB:status-reset-btn,mf:mikrotik-login-form,mu:mt-username,mp:mt-password,md:mt-dst,thB:theme-toggle'.split(',');
for(var pi=0;pi<pairs.length;pi+=1){var kv=pairs[pi].split(':');el[kv[0]]=$(kv[1]);}

function nPh(v){var c=trm(v).replace(/[\s\-()]/g,'').replace(/^\+/,'');return /^254[17]\d{8}$/.test(c)?c:/^0[17]\d{8}$/.test(c)?'254'+c.slice(1):/^[17]\d{8}$/.test(c)?'254'+c:null;}
function fDur(m){return m<60?m+' min':m%1440===0?(m===1440?'24 Hours':(m/1440)+' Days'):m%60===0?(m===60?'1 Hour':(m/60)+' Hours'):Math.floor(m/60)+'h '+(m%60)+'m';}
function fSpd(k){if(k>=1024){var m=k/1024;return(Math.floor(m)===m?m:m.toFixed(1))+' Mbps';}return k+' Kbps';}
function fCd(s){s=Math.max(0,Math.floor(s));var d=Math.floor(s/86400),h=Math.floor((s%86400)/3600),m=Math.floor((s%3600)/60);return(d>0?d+'d ':'')+p2(h)+':'+p2(m)+':'+p2(s%60);}
function fExp(i){if(!i)return'';try{return new Date(i).toLocaleString([],{month:'short',day:'2-digit',hour:'2-digit',minute:'2-digit'});}catch(e){return String(i);}}
function calcHrKes(hrs){
  var h=st.hr,step=h.roundingStepKes||1,raw=(h.baseHourlyRateKes||10)*hrs;
  var rnd=Math.round(raw/step)*step;
  return Math.max(1,h.minimumChargeKes||1,Math.round(rnd));
}

function req(m,u,b,cb){
  if(typeof navigator!=='undefined'&&navigator.onLine===false){cb({status:0,code:'',message:'You are offline. Reconnect to WiFi and try again.',details:null},null);return;}
  var x=new XMLHttpRequest();x.open(m,u,true);x.setRequestHeader('Accept','application/json');
  if(b!==null)x.setRequestHeader('Content-Type','application/json');x.timeout=20000;
  x.onreadystatechange=function(){
    if(x.readyState!==4)return;var d={};if(x.responseText){try{d=JSON.parse(x.responseText);}catch(e){}}
    if(x.status>=200&&x.status<300){cb(null,d);return;}
    var er=(d&&d.error)||{},msg=(er.details&&er.details[0]&&er.details[0].message)||er.message||(x.status>0?'Request failed ('+x.status+')':'Network error. Check your WiFi connection and try again.');
    cb({status:x.status,code:er.code||'',message:msg,details:er.details||null},null);
  };
  x.onerror=x.ontimeout=function(){cb({status:0,code:'',message:'Network error. Check your WiFi connection and try again.',details:null},null);};
  x.send(b!==null?JSON.stringify(b):null);
}
function alrt(m,k){tx(el.al,m);el.al.className='alert alert-'+(k||'error');el.al.hidden=false;}
function clrA(){el.al.hidden=true;tx(el.al,'');}
function uOff(){var o=typeof navigator!=='undefined'&&navigator.onLine===false;el.off.hidden=!o;if(!o&&st.txId&&!st.done)pollTx(st.txId,false);}
function gThm(){var s=sg(LS,KH);return(s==='light'||s==='dark')?s:((W.matchMedia&&W.matchMedia('(prefers-color-scheme: dark)').matches)?'dark':'light');}
function aThm(x){
  var R=D.documentElement;if(x==='light'||x==='dark')sa(R,'data-theme',x);else R.removeAttribute('data-theme');
  var d=gThm()==='dark';tx(el.thB,d?'Light':'Dark');sa(el.thB,'aria-pressed',d?'true':'false');
}
function syTx(id){
  if(!W.history||!W.history.replaceState)return;
  try{
    var q=[];if(st.mac)q.push('mac='+E(st.mac));if(st.ip)q.push('ip='+E(st.ip));if(st.ll)q.push('link-login-only='+E(st.ll));
    if(st.lo)q.push('link-orig='+E(st.lo));if(id)q.push('tx='+E(id));
    W.history.replaceState(null,'',W.location.pathname+(q.length?'?'+q.join('&'):''));
  }catch(e){}
}
function svTx(id,ms){ss(LS,KT,JSON.stringify({txId:id,mac:st.mac,ms:ms}));syTx(id);}
function clTx(){sd(LS,KT);syTx('');}
function rdTx(){if(st.itx)return{txId:st.itx,ms:0};var r=sg(LS,KT);if(!r)return null;try{var p=JSON.parse(r);return(p&&p.txId&&(!st.mac||!p.mac||p.mac===st.mac))?p:null;}catch(e){return null;}}
function sTab(nm){clrA();var ls=[['buy',el.tb,el.pb],['voucher',el.tv,el.pv],['reconnect',el.tr,el.pr]];for(var i=0;i<ls.length;i+=1){var a=ls[i][0]===nm;ls[i][1].className='tab'+(a?' active':'');sa(ls[i][1],'aria-selected',a?'true':'false');ls[i][2].hidden=!a;}}
function cPh(sh){
  var r=trm(el.ph.value);
  if(!r){el.ph.className=sh?'input-invalid':'';el.pfb.className='field-hint'+(sh?' is-error':'');tx(el.pfb,sh?'Please enter your M-Pesa phone number (e.g. 0712345678).':'Enter Safaricom 07XX, 01XX, or 2547XX / 2541XX.');return null;}
  var n=nPh(r);el.ph.className=n?'':'input-invalid';el.pfb.className='field-hint '+(n?'is-valid':'is-error');
  tx(el.pfb,n?'M-Pesa number: '+n:'Enter a valid Kenyan number (07XX, 01XX, or 2547XX/2541XX).');return n;
}
function selPkg(){for(var i=0;i<st.pkgs.length;i+=1)if(st.pkgs[i].id===st.pId)return st.pkgs[i];return null;}

function rHourly(){
  var h=st.hr;
  if(!h||!h.enabled){el.hb.hidden=true;if(st.mode==='hourly')st.mode='pkg';return;}
  el.hb.hidden=false;
  if(st.hours<h.minHours)st.hours=h.minHours;
  if(st.hours>h.maxHours)st.hours=h.maxHours;
  var sel=st.mode==='hourly';
  el.hb.className='hourly-card'+(sel?' selected':'');
  tx(el.hrn,'KES '+h.baseHourlyRateKes+'/hour ('+h.minHours+'–'+h.maxHours+' hrs)');
  tx(el.hlb,st.hours===1?'1 Hour':st.hours+' Hours');
  tx(el.hpv,'KES '+calcHrKes(st.hours));
  el.hdb.disabled=st.hours<=h.minHours;
  el.hib.disabled=st.hours>=h.maxHours;
  tx(el.hsb,sel?'Selected':'Choose Custom Hours');
  tx(el.hdv,(h.maxDevices||1)===1?'1 device per payment':'Up to '+h.maxDevices+' devices per payment');
}

function uLck(){
  var nm=!st.mac,canPay=false,price=0;
  if(st.mode==='hourly'&&st.hr.enabled){canPay=true;price=calcHrKes(st.hours);}
  else{var p=selPkg();if(p){canPay=true;price=p.priceKes;}}
  el.pB.disabled=st.busy||!canPay||nm;sa(el.pB,'aria-busy',st.busy?'true':'false');
  tx(el.pB,st.busy?'Sending M-Pesa prompt...':(!canPay?'Select a package to continue':'Pay KES '+price+' with M-Pesa'));
  el.vB.disabled=el.rB.disabled=el.swSB.disabled=el.swVB.disabled=el.swRB.disabled=st.busy||nm;
}

function rPkgs(){
  while(el.pg.firstChild)el.pg.removeChild(el.pg.firstChild);
  if(st.pSt!=='ready'||!st.pkgs.length){
    var b=mk('div','state-box');
    if(st.pSt==='loading')tx(b,'Loading WiFi packages...');
    else if(st.pSt==='error'){b.appendChild(mk('div','','Could not load packages: '+(st.pErr||'Network error')));var bt=mk('button','btn btn-secondary btn-sm','Retry');bt.type='button';on(bt,'click',lPkgs);b.appendChild(bt);}
    else tx(b,'No WiFi packages available right now.');
    el.pg.appendChild(b);tx(el.pc,'');rHourly();uLck();return;
  }
  tx(el.pc,st.pkgs.length+(st.pkgs.length===1?' plan':' plans'));
  for(var i=0;i<st.pkgs.length;i+=1)(function(p){
    var s=st.mode==='pkg'&&p.id===st.pId,c=mk('button','pkg-card'+(s?' selected':''));c.type='button';sa(c,'aria-pressed',s?'true':'false');
    c.appendChild(mk('span','pkg-name',p.name));c.appendChild(mk('div','pkg-price','KES '+p.priceKes));
    var sp=mk('div','pkg-specs'),md=p.maxDevices||1;
    var tg=[fDur(p.durationMinutes)];
    // Only display speed chip when the operator explicitly enabled showSpeedOnPortal (fields present in API).
    if(typeof p.downloadSpeedKbps==='number'&&typeof p.uploadSpeedKbps==='number'){
      tg.push(fSpd(p.downloadSpeedKbps)+' / '+fSpd(p.uploadSpeedKbps));
    }
    tg.push(md===1?'1 device per payment':'Up to '+md+' devices per payment');
    tg.push(p.dataLimitMb?p.dataLimitMb+' MB':'Unlimited');
    for(var j=0;j<tg.length;j+=1)sp.appendChild(mk('span','badge',tg[j]));
    c.appendChild(sp);if(p.description)c.appendChild(mk('div','pkg-desc',p.description));
    on(c,'click',function(){st.mode='pkg';st.pId=p.id;rPkgs();});el.pg.appendChild(c);
  })(st.pkgs[i]);
  rHourly();uLck();
}

function lCfg(){
  req('GET','/api/portal/config',null,function(e,r){
    if(e||!r||!r.data)return;
    if(r.data.hourlyPricing){
      st.hr=r.data.hourlyPricing;
      st.hours=st.hr.minHours||1;
      rHourly();uLck();
    }
  });
}
function lPkgs(){
  st.pSt='loading';rPkgs();
  req('GET','/api/packages',null,function(e,r){if(e){st.pSt='error';st.pErr=e.message;rPkgs();return;}st.pkgs=(r&&r.data)||[];st.pSt='ready';if(!st.pId&&st.pkgs.length)st.pId=st.pkgs[0].id;rPkgs();});
}
function pMt(l){if(!l||!l.username||!l.password||!/^https?:\/\//i.test(st.ll))return false;el.mf.action=st.ll;el.mu.value=l.username;el.mp.value=l.password;el.md.value=st.lo||'';el.mf.submit();return true;}

function rSess(s){
  if(st.sessT){clearInterval(st.sessT);st.sessT=null;}if(st.tthT){clearInterval(st.tthT);st.tthT=null;}st.sess=s;
  if(!s||s.status!=='ACTIVE'){el.ac.hidden=true;if(el.tthB)el.tthB.hidden=true;if(el.sc.hidden)el.mc.hidden=false;return;}
  stpT();clTx();el.sc.hidden=el.mc.hidden=true;el.ac.hidden=false;
  tx(el.an,s.package?s.package.name:'Active WiFi Session');
  var m=[];
  if(s.package&&typeof s.package.downloadSpeedKbps==='number'&&typeof s.package.uploadSpeedKbps==='number'){
    m.push(fSpd(s.package.downloadSpeedKbps)+' down / '+fSpd(s.package.uploadSpeedKbps)+' up');
  }
  if(s.expiresAt)m.push('Expires '+fExp(s.expiresAt));
  tx(el.am,m.join(' · '));
  var sus=Boolean(s.tetherSuspended);
  if(el.tthB){
    el.tthB.hidden=!sus;
    if(sus){
      tx(el.tthT,s.tetherMessage||'Hotspot sharing detected. Turn it off to reconnect.');
      st.tthT=setInterval(function(){chkSt(false);},10000);
    }
  }
  var hl=Boolean(s.routerLogin&&st.ll)&&!sus;el.lb.hidden=!hl;el.cl.hidden=hl||sus;
  if(!hl&&!sus){tx(el.cl,'Start Browsing');if(/^https?:\/\//i.test(st.lo))el.cl.href=st.lo;}
  function tk(){
    if(!s.expiresAt){tx(el.acd,'Connected');return;}
    var r=Math.floor((new Date(s.expiresAt).getTime()-Date.now())/1000);
    if(r<=0){clearInterval(st.sessT);st.sessT=null;st.sess=null;el.ac.hidden=true;el.mc.hidden=false;return;}
    tx(el.acd,fCd(r));
  }
  tk();st.sessT=setInterval(tk,1000);
}
function autoIn(s){if(!s||s.status!=='ACTIVE'||s.tetherSuspended||!s.routerLogin||!st.ll)return;if(sg(SS,KA)!==s.sessionId){ss(SS,KA,s.sessionId);pMt(s.routerLogin);}}
function stpT(){
  if(st.pollT){clearInterval(st.pollT);st.pollT=null;}if(st.stkT){clearInterval(st.stkT);st.stkT=null;}
  if(st.provT){clearInterval(st.provT);st.provT=null;}if(st.sock){try{st.sock.disconnect();}catch(e){}st.sock=null;}
}
function sStp(a,b,c){el.s1.className='step'+(a?' '+a:'');el.s2.className='step'+(b?' '+b:'');el.s3.className='step'+(c?' '+c:'');}
function subS(id,all){
  if(!id||typeof W.io!=='function')return;
  try{
    var s=W.io({transports:['websocket','polling']});st.sock=s;
    s.on('connect',function(){s.emit('transaction:subscribe',{transactionId:id});});
    if(all){s.on('payment:updated',function(d){if(d&&d.status==='PAID')onPd(d);else if(d&&d.status==='FAILED')onFl(d.userMessage||d.resultDesc,false,d.failureTitle);});s.on('session:provisioning',function(){el.s3.className='step active';});}
    s.on('session:active',onAct);s.on('session:failed',function(d){onDly(d&&d.message);});
  }catch(e){}
}
function rstSt(){
  stpT();clTx();st.txId=null;st.rcpt='';st.done=false;el.sc.hidden=true;el.mc.hidden=Boolean(st.sess&&st.sess.status==='ACTIVE');
  el.eb.hidden=true;el.sb.hidden=false;el.ryB.hidden=el.rsB.hidden=true;el.sp.className='spinner';
  sStp('active','','');tx(el.s1s,'Waiting for PIN confirmation');tx(el.s2s,'Waiting for M-Pesa confirmation');tx(el.s3s,'Activating your device on the hotspot');uLck();
}
function onPd(d){
  if(d&&d.mpesaReceiptNumber)st.rcpt=d.mpesaReceiptNumber;if(st.stkT){clearInterval(st.stkT);st.stkT=null;}
  el.sb.hidden=true;sStp('completed','completed',st.done?'completed':'active');
  tx(el.s1s,'Confirmed on phone');tx(el.s2s,st.rcpt?'Receipt: '+st.rcpt:'Payment verified');
  if(!st.done){tx(el.s3s,'Authorizing device on WiFi router...');tx(el.stT,'Payment confirmed!');tx(el.stM,'Activating your WiFi now...');}
}
function onFl(rs,to,tl){
  if(st.done)return;st.done=true;stpT();clTx();el.sb.hidden=el.eb.hidden=true;el.sp.className='spinner failed';sStp('error','','');
  var fallback='The M-Pesa prompt was cancelled or failed. You have not been charged.';
  var head=to?'M-Pesa prompt timed out':(tl||'Payment not completed');
  var body=to?'No confirmation received. Keep your phone unlocked and tap Try Again, or use "Already Paid" if you completed payment.':(rs||fallback);
  tx(el.s1s,head);tx(el.stT,head);tx(el.stM,body);el.ryB.hidden=el.rsB.hidden=false;
}
function onAct(d){
  if(st.done)return;st.done=true;stpT();clTx();el.sb.hidden=true;el.sp.className='spinner done';sStp('completed','completed','completed');
  tx(el.s3s,'Device authorized on hotspot');tx(el.stT,'Welcome back!');tx(el.stM,'Your WiFi pass is active.');el.ryB.hidden=true;el.rsB.hidden=false;
  var ex=(d&&d.expiresAt)||(d&&d.session&&d.session.expiresAt)||'';
  if(ex){tx(el.ebl,'Active Until');tx(el.ebv,fExp(ex));tx(el.rv,st.rcpt?'Receipt: '+st.rcpt:'');el.eb.hidden=false;}
  if(!(d&&!d.loggedInImmediately&&d.routerLogin&&pMt(d.routerLogin)))chkSt(true);
}
function onDly(m){
  if(st.done)return;st.done=true;stpT();clTx();el.sb.hidden=true;el.sp.className='spinner failed';sStp('completed','completed','error');
  tx(el.s3s,'Activation delayed');tx(el.stT,'Activation delayed');tx(el.stM,m||'Payment succeeded. Wait a moment or use "Already Paid" to retry.');el.rsB.hidden=false;
}
function shConn(id,rc){
  stpT();st.txId=id||null;st.rcpt=rc||'';st.done=false;el.ac.hidden=el.mc.hidden=true;el.sc.hidden=false;
  el.eb.hidden=el.sb.hidden=el.ryB.hidden=true;el.rsB.hidden=false;el.sp.className='spinner';sStp('completed','completed','active');
  tx(el.s1s,'Confirmed on phone');tx(el.s2s,st.rcpt?'Receipt: '+st.rcpt:'Payment verified');
  tx(el.s3s,'Authorizing device on WiFi router...');tx(el.stT,'Connecting...');tx(el.stM,'Payment confirmed. Activating your device on WiFi...');
  subS(id,false);st.provT=setInterval(function(){chkSt(true);},3000);
}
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
  el.ac.hidden=el.mc.hidden=true;el.sc.hidden=false;el.eb.hidden=true;el.sb.hidden=false;el.ryB.hidden=el.rsB.hidden=true;
  el.sp.className='spinner';sStp('active','','');tx(el.stT,'Check your phone');tx(el.stM,msg||'Enter your M-Pesa PIN on the prompt sent to your phone.');
  tx(el.s1s,'Waiting for PIN confirmation');tx(el.s2s,'Waiting for M-Pesa confirmation');tx(el.s3s,'Activating your device on the hotspot');
  var end=st.txAt+st.stkMs;
  function tkS(){var r=Math.ceil((end-Date.now())/1000);if(r<=0){tx(el.scd,'00:00');clearInterval(st.stkT);st.stkT=null;pollTx(id,true);return;}tx(el.scd,p2(Math.floor(r/60))+':'+p2(r%60));}
  tkS();st.stkT=setInterval(tkS,1000);subS(id,true);pollTx(id,false);st.pollT=setInterval(function(){pollTx(id,false);},3000);
}
function chkSt(auto){
  if(!st.mac){var pr=rdTx();if(pr&&pr.txId)strtT(pr.txId,'',pr.ms||0);return;}
  req('GET','/api/portal/status?mac='+E(st.mac)+(st.ip?'&ip='+E(st.ip):''),null,function(e,r){
    if(e||!r||!r.data)return;var d=r.data;
    if(d.state==='ACTIVE'&&d.session){rSess(d.session);if(auto)autoIn(d.session);return;}
    if(d.state==='PROVISIONING'){if(!st.provT)shConn((d.transaction&&d.transaction.transactionId)||(d.session&&d.session.transactionId)||'',(d.transaction&&d.transaction.mpesaReceiptNumber)||'');return;}
    if(d.state==='PENDING'&&d.transaction&&d.transaction.transactionId){var c=d.transaction.createdAt?new Date(d.transaction.createdAt).getTime():Date.now();if(st.txId!==d.transaction.transactionId||el.sc.hidden)strtT(d.transaction.transactionId,'',c);return;}
    if(st.provT){stpT();el.sc.hidden=true;el.mc.hidden=false;}
    rSess(null);var p=rdTx();if(p&&p.txId&&!st.txId)strtT(p.txId,'',p.ms||0);
  });
}
function rSw(d){
  st.sw=d;if(!d){el.swB.hidden=true;st.chId=null;return;}
  el.swB.hidden=false;tx(el.swD,'Pass ('+(d.packageName||'WiFi')+') is bound to '+(d.maskedBoundMac||'**')+'. One payment works on one device at a time. Verify '+(d.maskedPhone||'****')+' via SMS to switch it here.');
  if(!d.canSwitchDevice){el.swRF.hidden=el.swVF.hidden=true;el.swM.className='field-hint is-error';tx(el.swM,d.switchBlockedReason==='SWITCH_COOLDOWN_ACTIVE'?'Wait '+(d.cooldownRemainingSeconds||0)+'s before switching this pass again.':'Maximum of '+(d.maxSwitches||1)+' device switch(es) reached for this pass.');return;}
  el.swM.className='field-hint';tx(el.swM,'Switches remaining for this pass: '+d.switchesRemaining+' of '+d.maxSwitches+'.');
  el.swRF.hidden=Boolean(st.chId);el.swVF.hidden=!st.chId;
}
function sendOtp(ph){
  if(!st.sw||!st.sw.sessionId||st.busy)return;st.busy=true;tx(el.swSB,'Sending SMS...');uLck();
  var p={sessionId:st.sw.sessionId,phone:ph,newMacAddress:st.mac};if(st.ip)p.ipAddress=st.ip;
  req('POST','/api/sessions/switch-device/request',p,function(e,r){
    st.busy=false;tx(el.swSB,'Send SMS Code');uLck();if(e){alrt(e.message);return;}
    var d=(r&&r.data)||{};st.chId=d.challengeId;st.swPh=ph;el.swCd.value='';rSw(st.sw);
    alrt('A 6-digit SMS code was sent to '+(d.maskedPhone||st.sw.maskedPhone||'')+'. Enter it below.','info');el.swCd.focus();
  });
}
function subStk(url,p,onE){
  if(st.busy)return;st.busy=true;uLck();el.ryB.disabled=true;
  req('POST',url,p,function(e,r){st.busy=false;uLck();el.ryB.disabled=false;if(e){onE(e.message);return;}strtT(r.transactionId||(r.data&&r.data.transactionId),r.data&&r.data.customerMessage,Date.now());});
}

on(el.thB,'click',function(){var n=gThm()==='dark'?'light':'dark';ss(LS,KH,n);aThm(n);});
on(el.tb,'click',function(){sTab('buy');});on(el.tv,'click',function(){sTab('voucher');});on(el.tr,'click',function(){sTab('reconnect');});
on(el.ph,'input',function(){cPh(false);});on(el.ph,'blur',function(){cPh(false);});
on(el.lb,'click',function(){if(st.sess&&st.sess.routerLogin)pMt(st.sess.routerLogin);});
on(el.rsB,'click',function(){rstSt();chkSt(false);});
on(el.ryB,'click',function(){if(!st.lastPay){rstSt();return;}subStk(st.lastUrl,st.lastPay,function(m){rstSt();alrt(m,'error');});});
on(el.hdb,'click',function(){if(st.hours>st.hr.minHours){st.hours-=1;st.mode='hourly';rPkgs();}});
on(el.hib,'click',function(){if(st.hours<st.hr.maxHours){st.hours+=1;st.mode='hourly';rPkgs();}});
on(el.hsb,'click',function(){st.mode='hourly';rPkgs();});
on(el.pf,'submit',function(e){
  e.preventDefault();if(st.busy)return;clrA();
  if(!st.mac){alrt('Reconnect to WiFi so your device MAC address can be detected.');return;}
  var ph=cPh(true);if(!ph){el.ph.focus();return;}
  if(el.tm&&!el.tm.checked){alrt('Please accept the one-device-per-payment WiFi terms before paying.');el.tm.focus();return;}
  if(st.mode==='hourly'&&st.hr.enabled){
    var hp={hours:st.hours,phone:ph,mac:st.mac,acceptedTerms:true};if(st.ip)hp.ipAddress=st.ip;
    st.lastPay=hp;st.lastUrl='/api/payments/hourly-stk-push';subStk(st.lastUrl,hp,function(m){alrt(m);});return;
  }
  if(!st.pId){alrt('Please choose a WiFi package first.');return;}
  var p={packageId:st.pId,phone:ph,mac:st.mac,acceptedTerms:true};if(st.ip)p.ipAddress=st.ip;
  st.lastPay=p;st.lastUrl='/api/payments/stk-push';subStk(st.lastUrl,p,function(m){alrt(m);});
});
on(el.vf,'submit',function(e){
  e.preventDefault();if(st.busy)return;clrA();if(!st.mac){alrt('Reconnect to WiFi so your device MAC address can be detected.');return;}
  var c=trm(el.vi.value).replace(/[\s-]+/g,'').toUpperCase();if(!/^[A-Z0-9]{6,32}$/.test(c)){alrt('Enter a valid voucher code (6 to 32 letters and numbers).');el.vi.focus();return;}
  var p={code:c,mac:st.mac};if(st.ip)p.ipAddress=st.ip;st.busy=true;tx(el.vB,'Activating voucher...');uLck();
  req('POST','/api/vouchers/redeem',p,function(er,r){
    st.busy=false;tx(el.vB,'Redeem Voucher');uLck();if(er){alrt(er.message);return;}el.vi.value='';var s=r&&r.data;
    if(s&&s.status==='PROVISIONING')shConn('','');else if(s){rSess(s);if(!s.loggedInImmediately&&s.routerLogin)pMt(s.routerLogin);}
  });
});
on(el.rf,'submit',function(e){
  e.preventDefault();if(st.busy)return;clrA();rSw(null);if(!st.mac){alrt('Reconnect to WiFi so your device MAC address can be detected.');return;}
  var v=trm(el.ri.value);if(!v){alrt('Enter your M-Pesa phone number or receipt code.');el.ri.focus();return;}
  var p={identifier:v,mac:st.mac};if(st.ip)p.ipAddress=st.ip;st.busy=true;tx(el.rB,'Checking payment...');uLck();
  req('POST','/api/portal/recover',p,function(er,r){
    st.busy=false;tx(el.rB,'Find & Restore Pass');uLck();
    if(er){
      if(er.code==='SESSION_BOUND_TO_OTHER_DEVICE'&&er.details){if(nPh(v))el.swPh.value=v;rSw(er.details);return;}
      if(er.code==='PAYMENT_PENDING'&&er.details&&er.details.transactionId){strtT(er.details.transactionId,'',Date.now());return;}
      alrt(er.message);return;
    }
    var d=r&&r.data;if(d&&d.outcome==='PROVISIONING')shConn(d.transactionId||'',d.mpesaReceiptNumber||'');else if(d){alrt('Welcome back! WiFi restored.','info');rSess(d);if(d.routerLogin)pMt(d.routerLogin);}
  });
});
on(el.swRF,'submit',function(e){e.preventDefault();if(st.busy)return;clrA();var ph=nPh(el.swPh.value);if(!ph){alrt('Enter a valid Kenyan number (07XX, 01XX, or 2547XX/2541XX).');el.swPh.focus();return;}sendOtp(ph);});
on(el.swRB,'click',function(){clrA();var ph=st.swPh||nPh(el.swPh.value);if(!ph){st.chId=null;rSw(st.sw);el.swPh.focus();return;}sendOtp(ph);});
on(el.swVF,'submit',function(e){
  e.preventDefault();if(st.busy||!st.chId)return;clrA();var cd=trm(el.swCd.value).replace(/\s+/g,'');
  if(!/^\d{6}$/.test(cd)){alrt('Enter the 6-digit SMS code sent to your phone.');el.swCd.focus();return;}
  var p={challengeId:st.chId,code:cd,macAddress:st.mac};if(st.ip)p.ipAddress=st.ip;st.busy=true;tx(el.swVB,'Switching device...');uLck();
  req('POST','/api/sessions/switch-device/verify',p,function(er,r){
    st.busy=false;tx(el.swVB,'Verify & Switch Device');uLck();if(er){alrt(er.message);return;}var d=r&&r.data;rSw(null);
    if(d&&d.status==='PROVISIONING')shConn(d.transactionId||'','');else if(d){alrt('Device switched! Connecting now...','info');rSess(d);if(!d.loggedInImmediately&&d.routerLogin)pMt(d.routerLogin);}
  });
});
on(W,'online',uOff);on(W,'offline',uOff);
aThm(sg(LS,KH));uOff();uLck();lCfg();lPkgs();chkSt(true);
})();
