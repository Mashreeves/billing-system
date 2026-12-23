/* Captive Portal Stage 1 client: mobile-first flow, EN/SW i18n, sticky pay bar, zero checkbox. ES5-safe. */
(function(){'use strict';
var D=document,W=window,A=D.getElementById('portal-app');if(!A)return;
var LS=W.localStorage,SS=W.sessionStorage,E=encodeURIComponent;
var KT='wifi_portal_tx',KH='wifi_portal_theme',KL='wifi_portal_lang',KA='wifi_portal_auto';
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

var I18N={
en:{dk:'Dark',lt:'Light',ht:'Get online in seconds',hs:'Pick a WiFi plan and pay instantly with M-Pesa.',cp:'Choose a plan',mm:'We could not detect your device from the WiFi router. Reconnect to WiFi and reopen this page.',mi:'The device MAC address from the router is invalid. Reconnect to WiFi and try again.',td:'Hotspot sharing detected. Turn it off to reconnect.',np:'No WiFi plans available right now.',pe:'Could not load plans: ',ry:'Retry',p1:'plan',pN:'plans',pop:'Popular',d1:'1 device',dN:' devices',sl:'Selected',pr:'Enter your M-Pesa phone number (e.g. 0712345678).',pi:'Enter a valid Kenyan number (07XX, 01XX, or 2547XX).',pv:'M-Pesa number: ',pd:'Select a plan and enter phone',ps:'Sending M-Pesa prompt...',pb1:'Pay KES ',pb2:' with M-Pesa',vlb:'Version ',vs:'Activating voucher...',vx:'Enter a valid voucher code (6-32 chars).',rc:'Checking payment...',rr:'Enter your phone number or M-Pesa receipt.',rk:'Welcome back! WiFi restored.',sss:'Sending SMS...',svs:'Switching device...',oi:'Enter the 6-digit SMS code.',sdn:'Device switched! Connecting...',s1s:'Waiting for PIN confirmation',s2s:'Waiting for M-Pesa confirmation',s3s:'Activating your device on the hotspot',cpt:'Check your phone',cpm:'Enter your M-Pesa PIN on the prompt sent to your phone.',cfp:'Confirmed on phone',pvf:'Payment verified',rcp:'Receipt: ',aru:'Authorizing device on WiFi router...',pcf:'Payment confirmed!',acn:'Activating your WiFi now...',tot:'M-Pesa prompt timed out',tom:'No confirmation received. Tap Try Again, or use "Already paid?" if you paid.',flt:'Payment not completed',flm:'The M-Pesa prompt was cancelled or failed. You have not been charged.',cnt:'Welcome back!',cnm:'Your WiFi pass is active.',au:'Active Until',dlt:'Activation delayed',dlm:'Payment succeeded. Wait a moment or use "Already paid?" to retry.',wbl:'Welcome back, ',lsf:' left',wb:'Welcome back',ep:'Expires ',cn:'Connected',ma:'Reconnect to WiFi so your device MAC can be detected.',ne:'Network error. Check your WiFi and try again.',oe:'You are offline. Reconnect to WiFi and try again.'},
sw:{dk:'Giza',lt:'Mwanga',of:'Huna mtandao. Hakikisha umeunganishwa WiFi kisha jaribu tena.',dn:'Kifaa hakijatambuliwa',mm:'Hatukuweza kutambua kifaa chako. Unganisha tena WiFi kisha fungua ukurasa huu.',mi:'Anwani ya MAC si sahihi. Unganisha tena WiFi kisha jaribu tena.',pc:'Malipo yamepokelewa, inaunganisha...',ad:'Inawasha intaneti kwenye kifaa chako.',tt:'Kugawana intaneti kumegunduliwa',td:'Kugawana intaneti (hotspot) kumegunduliwa. Zima hotspot ili uunganishwe tena.',ci:'Unganisha Mtandao',sb:'Anza Kuvinjari',ht:'Ingia mtandaoni haraka',hs:'Chagua kifurushi cha WiFi na ulipe papo hapo kwa M-Pesa.',cp:'Chagua kifurushi',lp:'Inapakia vifurushi...',np:'Hakuna vifurushi kwa sasa.',pe:'Imeshindwa kupakia: ',ry:'Jaribu tena',p1:'kifurushi',pN:'vifurushi',pop:'Maarufu',d1:'Kifaa 1',dN:' vifaa',od:'Kifaa kimoja kwa malipo',ul:'Bila kikomo',bh:'Au nunua kwa saa',ch:'Chagua Saa',sl:'Imechaguliwa',pl:'Nambari ya Simu ya M-Pesa',ph:'Safaricom 07XX, 01XX, au 2547XX.',pr:'Weka nambari ya M-Pesa (mf. 0712345678).',pi:'Weka nambari halali ya Kenya (07XX, 01XX, au 2547XX).',pv:'Nambari ya M-Pesa: ',pd:'Chagua kifurushi na weka nambari',ps:'Inatuma ombi la M-Pesa...',pb1:'Lipa KES ',pb2:' kwa M-Pesa',tp:'Kwa kulipa unakubali',tl:'Masharti ya matumizi',ts:'. Kifaa kimoja kwa malipo.',tm:'Masharti ya Matumizi',vlb:'Toleo ',cl:'Funga',hv:'Una vocha?',ap:'Umeshalipa?',vt:'Tumia Vocha ya WiFi',vi:'Weka nambari ya vocha ili uunganishwe.',vl:'Nambari ya Vocha',vb:'Washa Vocha',vs:'Inawasha vocha...',vx:'Weka msimbo halali wa vocha (herufi/nambari 6-32).',rt:'Rejesha Kifurushi Ulicholipa',ri:'Weka nambari ya M-Pesa au risiti ili uunganishwe bila kulipa upya.',rl:'Nambari ya Simu au Risiti ya M-Pesa',rb:'Tafuta na Rejesha',rc:'Inakagua malipo...',rr:'Weka nambari ya simu au risiti ya M-Pesa.',rk:'Karibu tena! WiFi imerejeshwa.',swt:'Kifurushi kinatumika kwenye kifaa kingine',cph:'Thibitisha Nambari ya M-Pesa',ssb:'Tuma Msimbo wa SMS',sss:'Inatuma SMS...',scl:'Msimbo wa SMS (Tarakimu 6)',svb:'Thibitisha na Badilisha',svs:'Inabadilisha kifaa...',srb:'Tuma Tena SMS',oi:'Weka msimbo wa tarakimu 6 wa SMS.',sdn:'Kifaa kimebadilishwa! Inaunganisha...',mts:'Unaombwa kuingia tena? (MAC inayobadilika)',mtb:'Android na iPhone hubadilisha WiFi MAC ("Private Wi-Fi Address"). Tumia urejeshaji hapo juu kwa SMS bila kulipa tena, au chagua "Phone MAC" kwenye mipangilio ya WiFi.',ei:'Inaisha baada ya',s1:'Ombi la M-Pesa Limetumwa',s1s:'Inasubiri PIN yako',s2:'Malipo Yamethibitishwa',s2s:'Inasubiri uthibitisho wa M-Pesa',s3:'Mtandao Umeunganishwa',s3s:'Inawasha kifaa chako',cpt:'Angalia simu yako',cpm:'Weka PIN yako ya M-Pesa kwenye ujumbe uliotumwa.',cfp:'Imethibitishwa kwenye simu',pvf:'Malipo yamehakikiwa',rcp:'Risiti: ',aru:'Inaruhusu kifaa kwenye router...',pcf:'Malipo yamethibitishwa!',acn:'Inawasha WiFi yako...',tot:'Muda wa M-Pesa umeisha',tom:'Hakuna uthibitisho. Bonyeza Jaribu tena au "Umeshalipa?" kama ulilipa.',flt:'Malipo hayajakamilika',flm:'Ombi la M-Pesa lilighairiwa au kushindwa. Hujakatwa pesa.',cnt:'Karibu tena!',cnm:'Kifurushi chako kiko hai.',au:'Kinatumika Hadi',dlt:'Kuunganisha kumechelewa',dlm:'Malipo yamefanikiwa. Subiri kidogo au tumia "Umeshalipa?".',ta:'Jaribu Tena',bp:'Rudi kwenye Vifurushi',nh:'Unahitaji msaada?',sm:'Imelindwa na M-Pesa',wbl:'Karibu tena, imebaki ',lsf:'',wb:'Karibu tena',ep:'Inaisha ',cn:'Imeunganishwa',ma:'Unganisha tena WiFi ili kifaa kitambuliwe.',ne:'Tatizo la mtandao. Jaribu tena.',oe:'Huna mtandao. Unganisha WiFi kisha jaribu tena.'}
};

var initN=D.querySelectorAll('[data-i18n]');
for(var ni=0;ni<initN.length;ni+=1){var ik=initN[ni].getAttribute('data-i18n');if(ik&&I18N.en[ik]===undefined)I18N.en[ik]=initN[ni].textContent;}
var qL=/[?&]lang=(en|sw)(?:&|$)/i.exec(W.location.search||''),svL=sg(LS,KL);
var st={lang:qL?qL[1].toLowerCase():(at('data-lang')==='sw'||svL==='sw'?'sw':'en'),mac:at('data-mac'),macInv:at('data-mac-invalid')==='true',ip:at('data-ip'),ll:at('data-link-login'),lo:at('data-link-orig'),itx:at('data-tx'),stkMs:parseInt(at('data-stk-timeout-ms'),10)||300000,tVer:at('data-terms-version')||'2026-01',tEn:'',tSw:'',pkgs:[],pSt:'loading',pErr:'',mode:'pkg',pId:null,hr:{enabled:false,baseHourlyRateKes:10,roundingStepKes:1,minimumChargeKes:5,minHours:1,maxHours:24,maxDevices:1},hours:1,sec:'',sess:null,txId:null,txAt:0,lastPay:null,lastUrl:'/api/payments/stk-push',rcpt:'',busy:false,done:false,sock:null,pollT:null,stkT:null,sessT:null,provT:null,tthT:null,sw:null,chId:null,swPh:''};
var el={},ps='off:offline-banner,mmT:missing-mac-text,cb:connecting-banner,ac:active-session-card,aw:active-welcome-line,am:active-pkg-meta,tthB:tether-banner,tthT:tether-banner-text,acd:active-countdown,lb:router-login-btn,cl:continue-browsing-link,fl:portal-flow,al:portal-alert,pc:packages-count,pg:packages-grid,hb:hourly-box,hrn:hourly-rate-note,hpv:hourly-price-preview,hdb:hourly-dec-btn,hlb:hourly-hours-label,hib:hourly-inc-btn,hsb:hourly-select-btn,hdv:hourly-device-badge,pf:checkout-form,ph:phone-input,pfb:phone-feedback,pB:pay-submit-btn,ovB:open-voucher-btn,orB:open-recover-btn,cvB:close-voucher-btn,crB:close-recover-btn,pv:panel-voucher,pr:panel-reconnect,vf:voucher-form,vi:voucher-code-input,vB:voucher-submit-btn,rf:reconnect-form,ri:recover-identifier-input,rB:reconnect-submit-btn,swB:switch-device-box,swD:switch-box-desc,swM:switch-box-meta,swRF:switch-request-form,swPh:switch-phone-input,swSB:switch-send-btn,swVF:switch-verify-form,swCd:switch-code-input,swVB:switch-verify-btn,swRB:switch-resend-btn,sc:payment-status-card,sp:status-spinner,stT:status-title,stM:status-message,sb:stk-timer-box,scd:stk-countdown,eb:status-expiry-box,ebl:status-expiry-label,ebv:status-expiry-value,rv:status-receipt-value,s1:step-stk,s1s:step-stk-sub,s2:step-paid,s2s:step-paid-sub,s3:step-active,s3s:step-active-sub,ryB:status-retry-btn,rsB:status-reset-btn,otB:open-terms-btn,ftB:footer-terms-btn,tmM:terms-modal,tmB:terms-modal-body,tmV:terms-modal-version,ctB:close-terms-btn,okTB:terms-ok-btn,mf:mikrotik-login-form,mu:mt-username,mp:mt-password,md:mt-dst,lEn:lang-en,lSw:lang-sw,thB:theme-toggle'.split(',');
for(var pi=0;pi<ps.length;pi+=1){var kv=ps[pi].split(':');el[kv[0]]=$(kv[1]);}
if(el.tmB){if(at('data-lang')==='sw')st.tSw=el.tmB.textContent;else st.tEn=el.tmB.textContent;}

function t(k){var d=I18N[st.lang]||I18N.en;return d[k]!==undefined?d[k]:(I18N.en[k]||k);}
function nPh(v){var c=trm(v).replace(/[\s\-()]/g,'').replace(/^\+/,'');return /^254[17]\d{8}$/.test(c)?c:/^0[17]\d{8}$/.test(c)?'254'+c.slice(1):/^[17]\d{8}$/.test(c)?'254'+c:null;}
function fDur(m){var sw=st.lang==='sw';if(m<60)return sw?'Dakika '+m:m+' min';if(m%1440===0){var dy=m/1440;return sw?(dy===1?'Masaa 24':'Siku '+dy):(dy===1?'24 Hours':dy+' Days');}if(m%60===0){var hr=m/60;return sw?(hr===1?'Saa 1':'Masaa '+hr):(hr===1?'1 Hour':hr+' Hours');}return Math.floor(m/60)+'h '+(m%60)+'m';}
function fShort(s){s=Math.max(0,Math.floor(s));var d=Math.floor(s/86400),h=Math.floor((s%86400)/3600),m=Math.floor((s%3600)/60);return d>0?d+'d '+h+'h':h>0?h+'h '+m+'m':m>0?m+'m '+(s%60)+'s':s+'s';}
function fSpd(k){if(k>=1024){var m=k/1024;return(Math.floor(m)===m?m:m.toFixed(1))+' Mbps';}return k+' Kbps';}
function fCd(s){s=Math.max(0,Math.floor(s));var d=Math.floor(s/86400),h=Math.floor((s%86400)/3600),m=Math.floor((s%3600)/60);return(d>0?d+'d ':'')+p2(h)+':'+p2(m)+':'+p2(s%60);}
function fExp(i){if(!i)return'';try{return new Date(i).toLocaleString([],{month:'short',day:'2-digit',hour:'2-digit',minute:'2-digit'});}catch(e){return String(i);}}
function cHr(hrs){var h=st.hr,step=h.roundingStepKes||1,raw=(h.baseHourlyRateKes||10)*hrs;return Math.max(1,h.minimumChargeKes||1,Math.round(Math.round(raw/step)*step));}

function req(m,u,b,cb){
  if(typeof navigator!=='undefined'&&navigator.onLine===false){cb({status:0,code:'',message:t('oe'),details:null},null);return;}
  var x=new XMLHttpRequest();x.open(m,u,true);x.setRequestHeader('Accept','application/json');
  if(b!==null)x.setRequestHeader('Content-Type','application/json');x.timeout=20000;
  x.onreadystatechange=function(){
    if(x.readyState!==4)return;var d={};if(x.responseText){try{d=JSON.parse(x.responseText);}catch(e){}}
    if(x.status>=200&&x.status<300){cb(null,d);return;}
    var er=(d&&d.error)||{},msg=(er.details&&er.details[0]&&er.details[0].message)||er.message||(x.status>0?'Request failed ('+x.status+')':t('ne'));
    cb({status:x.status,code:er.code||'',message:msg,details:er.details||null},null);
  };
  x.onerror=x.ontimeout=function(){cb({status:0,code:'',message:t('ne'),details:null},null);};
  x.send(b!==null?JSON.stringify(b):null);
}
function alrt(m,k){tx(el.al,m);cl(el.al,'al '+(k==='info'?'ali':'ale'));sh(el.al,1);}
function clrA(){sh(el.al,0);tx(el.al,'');}
function uOff(){var o=typeof navigator!=='undefined'&&navigator.onLine===false;sh(el.off,o);if(!o&&st.txId&&!st.done)pollTx(st.txId,false);}
function gThm(){var s=sg(LS,KH);return(s==='light'||s==='dark')?s:((W.matchMedia&&W.matchMedia('(prefers-color-scheme: dark)').matches)?'dark':'light');}
function aThm(x){var R=D.documentElement;if(x==='light'||x==='dark')sa(R,'data-theme',x);else R.removeAttribute('data-theme');var d=gThm()==='dark';tx(el.thB,d?t('lt'):t('dk'));sa(el.thB,'aria-pressed',d?'true':'false');}

function applyLang(l){
  st.lang=l==='sw'?'sw':'en';sa(D.documentElement,'lang',st.lang);ss(LS,KL,st.lang);
  cl(el.lEn,'lb'+(st.lang==='en'?' on':''));sa(el.lEn,'aria-pressed',st.lang==='en'?'true':'false');
  cl(el.lSw,'lb'+(st.lang==='sw'?' on':''));sa(el.lSw,'aria-pressed',st.lang==='sw'?'true':'false');
  for(var i=0;i<initN.length;i+=1){var k=initN[i].getAttribute('data-i18n');if(k)tx(initN[i],t(k));}
  tx(el.mmT,st.macInv?t('mi'):t('mm'));var tb=st.lang==='sw'?(st.tSw||st.tEn):(st.tEn||st.tSw);if(tb)tx(el.tmB,tb);
  tx(el.tmV,t('vlb')+st.tVer);aThm(sg(LS,KH));cPh(false);rPkgs();if(st.sess&&st.sess.status==='ACTIVE')uSessText();
}
function syTx(id){if(!W.history||!W.history.replaceState)return;try{var q=[];if(st.mac)q.push('mac='+E(st.mac));if(st.ip)q.push('ip='+E(st.ip));if(st.ll)q.push('link-login-only='+E(st.ll));if(st.lo)q.push('link-orig='+E(st.lo));if(st.lang==='sw')q.push('lang=sw');if(id)q.push('tx='+E(id));W.history.replaceState(null,'',W.location.pathname+(q.length?'?'+q.join('&'):''));}catch(e){}}
function svTx(id,ms){ss(LS,KT,JSON.stringify({txId:id,mac:st.mac,ms:ms}));syTx(id);}
function clTx(){sd(LS,KT);syTx('');}
function rdTx(){if(st.itx)return{txId:st.itx,ms:0};var r=sg(LS,KT);if(!r)return null;try{var p=JSON.parse(r);return(p&&p.txId&&(!st.mac||!p.mac||p.mac===st.mac))?p:null;}catch(e){return null;}}

function openSec(w){
  clrA();st.sec=(st.sec===w)?'':w;var v=st.sec==='voucher',r=st.sec==='recover';
  sh(el.pv,v);sh(el.pr,r);cl(el.ovB,'ql'+(v?' on':''));sa(el.ovB,'aria-expanded',v?'true':'false');
  cl(el.orB,'ql'+(r?' on':''));sa(el.orB,'aria-expanded',r?'true':'false');
  if(v&&el.vi)el.vi.focus();if(r&&el.ri)el.ri.focus();
}
function openTerms(){var tb=st.lang==='sw'?(st.tSw||st.tEn):(st.tEn||st.tSw);if(tb)tx(el.tmB,tb);tx(el.tmV,t('vlb')+st.tVer);sh(el.tmM,1);if(el.ctB)el.ctB.focus();}
function closeTerms(){sh(el.tmM,0);}
function cPh(s){
  var r=trm(el.ph.value);
  if(!r){cl(el.ph,'plg'+(s?' inv':''));cl(el.pfb,'fh'+(s?' err':''));tx(el.pfb,s?t('pr'):t('ph'));uLck();return null;}
  var n=nPh(r);cl(el.ph,'plg'+(n?'':' inv'));cl(el.pfb,'fh '+(n?'ok':'err'));tx(el.pfb,n?t('pv')+n:t('pi'));uLck();return n;
}
function selPkg(){for(var i=0;i<st.pkgs.length;i+=1)if(st.pkgs[i].id===st.pId)return st.pkgs[i];return null;}
function rHourly(){
  var h=st.hr;if(!h||!h.enabled){sh(el.hb,0);if(st.mode==='hourly')st.mode='pkg';return;}
  sh(el.hb,1);if(st.hours<h.minHours)st.hours=h.minHours;if(st.hours>h.maxHours)st.hours=h.maxHours;
  var s=st.mode==='hourly';cl(el.hb,'hr'+(s?' selected':''));
  tx(el.hrn,'KES '+h.baseHourlyRateKes+'/hr ('+h.minHours+'-'+h.maxHours+')');tx(el.hlb,fDur(st.hours*60));tx(el.hpv,'KES '+cHr(st.hours));
  el.hdb.disabled=st.hours<=h.minHours;el.hib.disabled=st.hours>=h.maxHours;tx(el.hsb,s?t('sl'):t('ch'));tx(el.hdv,(h.maxDevices||1)===1?t('d1'):h.maxDevices+t('dN'));
}
function uLck(){
  var nm=!st.mac,okPh=Boolean(nPh(el.ph.value)),hasP=false,prc=0;
  if(st.mode==='hourly'&&st.hr.enabled){hasP=true;prc=cHr(st.hours);}else{var p=selPkg();if(p){hasP=true;prc=p.priceKes;}}
  el.pB.disabled=st.busy||!(hasP&&okPh&&!nm);sa(el.pB,'aria-busy',st.busy?'true':'false');
  tx(el.pB,st.busy?t('ps'):hasP?(t('pb1')+prc+t('pb2')):t('pd'));
  el.vB.disabled=el.rB.disabled=el.swSB.disabled=el.swVB.disabled=el.swRB.disabled=st.busy||nm;
}
function rPkgs(){
  while(el.pg.firstChild)el.pg.removeChild(el.pg.firstChild);
  if(st.pSt!=='ready'||!st.pkgs.length){
    var b=mk('div','sx');
    if(st.pSt==='loading')tx(b,t('lp'));
    else if(st.pSt==='error'){b.appendChild(mk('div','',t('pe')+(st.pErr||t('ne'))));var bt=mk('button','bt bs bsm',t('ry'));bt.type='button';on(bt,'click',lPkgs);b.appendChild(bt);}
    else tx(b,t('np'));
    el.pg.appendChild(b);tx(el.pc,'');rHourly();uLck();return;
  }
  tx(el.pc,st.pkgs.length+' '+(st.pkgs.length===1?t('p1'):t('pN')));
  for(var i=0;i<st.pkgs.length;i+=1)(function(p){
    var s=st.mode==='pkg'&&p.id===st.pId,c=mk('button','pkg-card'+(s?' selected':''));c.type='button';sa(c,'aria-pressed',s?'true':'false');
    var top=mk('div','pt'),tw=mk('div','ptw'),rt=mk('div','pr');
    tw.appendChild(mk('span','pn',p.name));tw.appendChild(mk('div','pp','KES '+p.priceKes));
    if(p.isPopular)rt.appendChild(mk('span','pop',t('pop')));
    var chk=mk('span','pk','\u2713');sa(chk,'aria-hidden','true');rt.appendChild(chk);top.appendChild(tw);top.appendChild(rt);c.appendChild(top);
    var sp=mk('div','pme'),md=p.maxDevices||1,tg=[fDur(p.durationMinutes)];
    if(typeof p.downloadSpeedKbps==='number'&&typeof p.uploadSpeedKbps==='number')tg.push(fSpd(p.downloadSpeedKbps)+' / '+fSpd(p.uploadSpeedKbps));
    tg.push(md===1?t('d1'):md+t('dN'));tg.push(p.dataLimitMb?p.dataLimitMb+' MB':t('ul'));
    for(var j=0;j<tg.length;j+=1)sp.appendChild(mk('span','ch',tg[j]));
    if(md===1)sp.appendChild(mk('span','pod',t('od')));
    c.appendChild(sp);on(c,'click',function(){st.mode='pkg';st.pId=p.id;rPkgs();});el.pg.appendChild(c);
  })(st.pkgs[i]);
  rHourly();uLck();
}
function lCfg(){req('GET','/api/portal/config',null,function(e,r){if(e||!r||!r.data)return;var d=r.data;if(d.termsVersion)st.tVer=d.termsVersion;if(d.termsTextEn)st.tEn=d.termsTextEn;if(d.termsTextSw)st.tSw=d.termsTextSw;if(d.hourlyPricing){st.hr=d.hourlyPricing;st.hours=st.hr.minHours||1;rHourly();uLck();}});}
function lPkgs(){
  st.pSt='loading';rPkgs();
  req('GET','/api/packages',null,function(e,r){if(e){st.pSt='error';st.pErr=e.message;rPkgs();return;}st.pkgs=(r&&r.data)||[];st.pSt='ready';if(!st.pId&&st.pkgs.length){var pop=null;for(var i=0;i<st.pkgs.length;i+=1)if(st.pkgs[i].isPopular){pop=st.pkgs[i];break;}st.pId=(pop||st.pkgs[0]).id;}rPkgs();});
}
function pMt(l){if(!l||!l.username||!l.password||!/^https?:\/\//i.test(st.ll))return false;el.mf.action=st.ll;el.mu.value=l.username;el.mp.value=l.password;el.md.value=st.lo||'';el.mf.submit();return true;}

function uSessText(){
  var s=st.sess;if(!s||s.status!=='ACTIVE')return;
  var m=[];if(s.package&&s.package.name)m.push(s.package.name);
  if(s.package&&typeof s.package.downloadSpeedKbps==='number'&&typeof s.package.uploadSpeedKbps==='number')m.push(fSpd(s.package.downloadSpeedKbps)+' / '+fSpd(s.package.uploadSpeedKbps));
  if(s.expiresAt)m.push(t('ep')+fExp(s.expiresAt));tx(el.am,m.join(' · '));
  if(!s.expiresAt){tx(el.aw,t('wb'));tx(el.acd,t('cn'));return;}
  var r=Math.floor((new Date(s.expiresAt).getTime()-Date.now())/1000);
  if(r<=0){ci('sessT');st.sess=null;sh(el.ac,0);sh(el.fl,1);return;}
  tx(el.aw,t('wbl')+fShort(r)+t('lsf'));tx(el.acd,fCd(r));
}
function rSess(s){
  ci('sessT');ci('tthT');st.sess=s;
  if(!s||s.status!=='ACTIVE'){sh(el.ac,0);sh(el.tthB,0);if(el.sc.hidden)sh(el.fl,1);return;}
  stpT();clTx();sh(el.cb,0);sh(el.sc,0);sh(el.fl,0);sh(el.ac,1);
  var sus=Boolean(s.tetherSuspended);sh(el.tthB,sus);
  if(sus){tx(el.tthT,st.lang==='sw'?t('td'):(s.tetherMessage||t('td')));st.tthT=setInterval(function(){chkSt(false);},10000);}
  var hl=Boolean(s.routerLogin&&st.ll)&&!sus;sh(el.lb,hl);sh(el.cl,!hl&&!sus);if(!hl&&!sus&&/^https?:\/\//i.test(st.lo))el.cl.href=st.lo;
  uSessText();if(s.expiresAt)st.sessT=setInterval(uSessText,1000);
}
function autoIn(s){if(!s||s.status!=='ACTIVE'||s.tetherSuspended||!s.routerLogin||!st.ll)return;if(sg(SS,KA)!==s.sessionId){ss(SS,KA,s.sessionId);pMt(s.routerLogin);}}
function stpT(){ci('pollT');ci('stkT');ci('provT');if(st.sock){try{st.sock.disconnect();}catch(e){}st.sock=null;}}
function sStp(a,b,c){cl(el.s1,'st'+(a?' '+a:''));cl(el.s2,'st'+(b?' '+b:''));cl(el.s3,'st'+(c?' '+c:''));}
function subS(id,all){
  if(!id||typeof W.io!=='function')return;
  try{var s=W.io({transports:['websocket','polling']});st.sock=s;s.on('connect',function(){s.emit('transaction:subscribe',{transactionId:id});});
    if(all){s.on('payment:updated',function(d){if(d&&d.status==='PAID')onPd(d);else if(d&&d.status==='FAILED')onFl(d.userMessage||d.resultDesc,false,d.failureTitle);});s.on('session:provisioning',function(){cl(el.s3,'st on');});}
    s.on('session:active',onAct);s.on('session:failed',function(d){onDly(d&&d.message);});}catch(e){}
}
function rstSt(){stpT();clTx();st.txId=null;st.rcpt='';st.done=false;sh(el.sc,0);sh(el.cb,0);sh(el.fl,!(st.sess&&st.sess.status==='ACTIVE'));sh(el.eb,0);sh(el.sb,1);sh(el.ryB,0);sh(el.rsB,0);cl(el.sp,'spn');sStp('on','','');tx(el.s1s,t('s1s'));tx(el.s2s,t('s2s'));tx(el.s3s,t('s3s'));uLck();}
function onPd(d){if(d&&d.mpesaReceiptNumber)st.rcpt=d.mpesaReceiptNumber;ci('stkT');sh(el.sb,0);sStp('ok','ok',st.done?'ok':'on');tx(el.s1s,t('cfp'));tx(el.s2s,st.rcpt?t('rcp')+st.rcpt:t('pvf'));if(!st.done){tx(el.s3s,t('aru'));tx(el.stT,t('pcf'));tx(el.stM,t('acn'));}}
function onFl(rs,to,tl){if(st.done)return;st.done=true;stpT();clTx();sh(el.cb,0);sh(el.sb,0);sh(el.eb,0);cl(el.sp,'spn no');sStp('no','','');var h=to?t('tot'):(tl||t('flt')),b=to?t('tom'):(rs||t('flm'));tx(el.s1s,h);tx(el.stT,h);tx(el.stM,b);sh(el.ryB,1);sh(el.rsB,1);}
function onAct(d){if(st.done)return;st.done=true;stpT();clTx();sh(el.cb,0);sh(el.sb,0);cl(el.sp,'spn ok');sStp('ok','ok','ok');tx(el.s3s,t('cn'));tx(el.stT,t('cnt'));tx(el.stM,t('cnm'));sh(el.ryB,0);sh(el.rsB,1);var ex=(d&&d.expiresAt)||(d&&d.session&&d.session.expiresAt)||'';if(ex){tx(el.ebl,t('au'));tx(el.ebv,fExp(ex));tx(el.rv,st.rcpt?t('rcp')+st.rcpt:'');sh(el.eb,1);}if(!(d&&!d.loggedInImmediately&&d.routerLogin&&pMt(d.routerLogin)))chkSt(true);}
function onDly(m){if(st.done)return;st.done=true;stpT();clTx();sh(el.cb,0);sh(el.sb,0);cl(el.sp,'spn no');sStp('ok','ok','no');tx(el.s3s,t('dlt'));tx(el.stT,t('dlt'));tx(el.stM,m||t('dlm'));sh(el.rsB,1);}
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
  sh(el.ac,0);sh(el.cb,0);sh(el.fl,0);sh(el.sc,1);sh(el.eb,0);sh(el.sb,1);sh(el.ryB,0);sh(el.rsB,0);
  cl(el.sp,'spn');sStp('on','','');tx(el.stT,t('cpt'));tx(el.stM,msg||t('cpm'));tx(el.s1s,t('s1s'));tx(el.s2s,t('s2s'));tx(el.s3s,t('s3s'));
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
  tx(el.swD,(d.packageName||'WiFi')+' ('+(d.maskedBoundMac||'**')+'). '+(st.lang==='sw'?'Thibitisha ':'Verify ')+(d.maskedPhone||'****')+(st.lang==='sw'?' kwa SMS kubadilisha hapa.':' via SMS to switch it here.'));
  if(!d.canSwitchDevice){sh(el.swRF,0);sh(el.swVF,0);cl(el.swM,'fh err');tx(el.swM,d.switchBlockedReason==='SWITCH_COOLDOWN_ACTIVE'?'Wait '+(d.cooldownRemainingSeconds||0)+'s before switching again.':'Maximum of '+(d.maxSwitches||1)+' device switch(es) reached.');return;}
  cl(el.swM,'fh');tx(el.swM,'Switches remaining: '+d.switchesRemaining+' / '+d.maxSwitches);sh(el.swRF,!st.chId);sh(el.swVF,st.chId);
}
function sendOtp(ph){
  if(!st.sw||!st.sw.sessionId||st.busy)return;st.busy=true;tx(el.swSB,t('sss'));uLck();
  var p={sessionId:st.sw.sessionId,phone:ph,newMacAddress:st.mac};if(st.ip)p.ipAddress=st.ip;
  req('POST','/api/sessions/switch-device/request',p,function(e,r){st.busy=false;tx(el.swSB,t('ssb'));uLck();if(e){alrt(e.message);return;}var d=(r&&r.data)||{};st.chId=d.challengeId;st.swPh=ph;el.swCd.value='';rSw(st.sw);alrt('SMS -> '+(d.maskedPhone||st.sw.maskedPhone||''),'info');el.swCd.focus();});
}
function subStk(url,p,onE){if(st.busy)return;st.busy=true;uLck();el.ryB.disabled=true;req('POST',url,p,function(e,r){st.busy=false;uLck();el.ryB.disabled=false;if(e){onE(e.message);return;}strtT(r.transactionId||(r.data&&r.data.transactionId),r.data&&r.data.customerMessage,Date.now());});}

on(el.lEn,'click',function(){applyLang('en');});on(el.lSw,'click',function(){applyLang('sw');});
on(el.thB,'click',function(){var n=gThm()==='dark'?'light':'dark';ss(LS,KH,n);aThm(n);});
on(el.ovB,'click',function(){openSec('voucher');});on(el.orB,'click',function(){openSec('recover');});
on(el.cvB,'click',function(){openSec('');});on(el.crB,'click',function(){openSec('');});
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
  e.preventDefault();if(st.busy)return;clrA();if(!st.mac){alrt(t('ma'));return;}
  var ph=cPh(true);if(!ph){el.ph.focus();return;}
  if(st.mode==='hourly'&&st.hr.enabled){var hp={hours:st.hours,phone:ph,mac:st.mac};if(st.ip)hp.ipAddress=st.ip;st.lastPay=hp;st.lastUrl='/api/payments/hourly-stk-push';subStk(st.lastUrl,hp,function(m){alrt(m);});return;}
  if(!st.pId){alrt(t('pd'));return;}
  var p={packageId:st.pId,phone:ph,mac:st.mac};if(st.ip)p.ipAddress=st.ip;st.lastPay=p;st.lastUrl='/api/payments/stk-push';subStk(st.lastUrl,p,function(m){alrt(m);});
});
on(el.vf,'submit',function(e){
  e.preventDefault();if(st.busy)return;clrA();if(!st.mac){alrt(t('ma'));return;}
  var c=trm(el.vi.value).replace(/[\s-]+/g,'').toUpperCase();if(!/^[A-Z0-9]{6,32}$/.test(c)){alrt(t('vx'));el.vi.focus();return;}
  var p={code:c,mac:st.mac};if(st.ip)p.ipAddress=st.ip;st.busy=true;tx(el.vB,t('vs'));uLck();
  req('POST','/api/vouchers/redeem',p,function(er,r){st.busy=false;tx(el.vB,t('vb'));uLck();if(er){alrt(er.message);return;}el.vi.value='';openSec('');var s=r&&r.data;if(s&&s.status==='PROVISIONING')shConn('','');else if(s){rSess(s);if(!s.loggedInImmediately&&s.routerLogin)pMt(s.routerLogin);}});
});
on(el.rf,'submit',function(e){
  e.preventDefault();if(st.busy)return;clrA();rSw(null);if(!st.mac){alrt(t('ma'));return;}
  var v=trm(el.ri.value);if(!v){alrt(t('rr'));el.ri.focus();return;}
  var p={identifier:v,mac:st.mac};if(st.ip)p.ipAddress=st.ip;st.busy=true;tx(el.rB,t('rc'));uLck();
  req('POST','/api/portal/recover',p,function(er,r){st.busy=false;tx(el.rB,t('rb'));uLck();
    if(er){if(er.code==='SESSION_BOUND_TO_OTHER_DEVICE'&&er.details){if(nPh(v))el.swPh.value=v;rSw(er.details);return;}if(er.code==='PAYMENT_PENDING'&&er.details&&er.details.transactionId){strtT(er.details.transactionId,'',Date.now());return;}alrt(er.message);return;}
    var d=r&&r.data;if(d&&d.outcome==='PROVISIONING')shConn(d.transactionId||'',d.mpesaReceiptNumber||'');else if(d){openSec('');alrt(t('rk'),'info');rSess(d);if(d.routerLogin)pMt(d.routerLogin);}
  });
});
on(el.swRF,'submit',function(e){e.preventDefault();if(st.busy)return;clrA();var ph=nPh(el.swPh.value);if(!ph){alrt(t('pi'));el.swPh.focus();return;}sendOtp(ph);});
on(el.swRB,'click',function(){clrA();var ph=st.swPh||nPh(el.swPh.value);if(!ph){st.chId=null;rSw(st.sw);el.swPh.focus();return;}sendOtp(ph);});
on(el.swVF,'submit',function(e){
  e.preventDefault();if(st.busy||!st.chId)return;clrA();var cd=trm(el.swCd.value).replace(/\s+/g,'');if(!/^\d{6}$/.test(cd)){alrt(t('oi'));el.swCd.focus();return;}
  var p={challengeId:st.chId,code:cd,macAddress:st.mac};if(st.ip)p.ipAddress=st.ip;st.busy=true;tx(el.swVB,t('svs'));uLck();
  req('POST','/api/sessions/switch-device/verify',p,function(er,r){st.busy=false;tx(el.swVB,t('svb'));uLck();if(er){alrt(er.message);return;}var d=r&&r.data;rSw(null);openSec('');if(d&&d.status==='PROVISIONING')shConn(d.transactionId||'','');else if(d){alrt(t('sdn'),'info');rSess(d);if(!d.loggedInImmediately&&d.routerLogin)pMt(d.routerLogin);}});
});
on(W,'online',uOff);on(W,'offline',uOff);
applyLang(st.lang);uOff();lCfg();lPkgs();chkSt(true);
})();
