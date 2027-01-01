/**
 * Server-side HTML renderer for the Captive Portal (/portal).
 * Stage B (English-only): post-payment voucher code with Copy & localStorage persistence
 * on the connected screen, "Enter your voucher code", "Lost your code?" SMS OTP replacement,
 * "Add time" stacking, automatic connection states, and plain-language randomised MAC help.
 * Zero external resources, strict CSP 'self', under 100 KB total weight.
 */

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const SKELETON_CARDS_HTML =
  '<div class="sk-card" aria-hidden="true"><div class="kr"><span class="kl kw1"></span><span class="kd"></span></div><span class="kl kw2"></span><div class="kc"><span class="kch"></span><span class="kch"></span></div></div>';

const CHECK_SVG =
  '<svg class="is" viewBox="0 0 24 24" width="24" height="24" fill="none" aria-hidden="true"><circle class="ir" cx="12" cy="12" r="10"/><path class="ik" d="M7.5 12.5l3 3 6-6.5"/></svg>';

const FAIL_SVG =
  '<svg class="is" viewBox="0 0 24 24" width="24" height="24" fill="none" aria-hidden="true"><circle class="ir" cx="12" cy="12" r="10"/><path class="ix" d="M9 9l6 6M15 9l-6 6"/></svg>';

export function renderPortalHtml({
  branding,
  stkTimeoutMs,
  redirect,
}) {
  const brandName = escapeHtml(branding.brandName || 'WiFi Hotspot');
  const logoPath = escapeHtml(branding.logoPath || '/portal/logo.svg');
  const supportPhone = branding.supportPhone ? escapeHtml(branding.supportPhone) : '';
  const supportTelHref = branding.supportPhone
    ? escapeHtml(`tel:${branding.supportPhone.replace(/[^+\d]/g, '')}`)
    : '';
  const termsVersion = escapeHtml(branding.termsVersion || '2026-01');
  const termsText = escapeHtml(
    branding.termsText ||
      'WiFi access is prepaid via M-Pesa or voucher and is non-refundable once activated. Each payment covers one device unless a multi-device plan is selected. Hotspot sharing or reselling is not permitted and may temporarily suspend access. Session time runs continuously from activation.',
  );

  const macAttr = escapeHtml(redirect.mac || '');
  const ipAttr = escapeHtml(redirect.ip || '');
  const nasIdAttr = escapeHtml(redirect.nasId || '');
  const linkLoginAttr = escapeHtml(redirect.linkLogin || '');
  const linkOrigAttr = escapeHtml(redirect.linkOrig || '');
  const txAttr = escapeHtml(redirect.tx || '');

  const missingMacHidden = redirect.mac ? ' hidden' : '';
  const missingMacBody = redirect.macInvalid
    ? 'Invalid device MAC from router. Reconnect to WiFi and try again.'
    : 'Could not detect your device from the WiFi router. Reconnect to WiFi and reopen this page.';

  const supportMarkup = supportPhone
    ? `<span class="fs">Need help? <a href="${supportTelHref}">${supportPhone}</a></span>`
    : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${brandName} — WiFi</title>
<link rel="icon" href="${logoPath}" type="image/svg+xml">
<link rel="stylesheet" href="/portal/portal.css">
</head>
<body>
<a class="sk" href="#portal-app">Skip to content</a>
<header class="hd"><div class="hi"><div class="br"><img class="bl" src="${logoPath}" alt="${brandName}" width="32" height="32"><span class="bn">${brandName}</span></div><div class="hc"><button type="button" class="tg" id="theme-toggle" aria-pressed="false">Dark</button></div></div></header>
<main class="pm" id="portal-app" data-mac="${macAttr}" data-mac-invalid="${redirect.macInvalid ? 'true' : 'false'}" data-ip="${ipAttr}" data-nas-id="${nasIdAttr}" data-link-login="${linkLoginAttr}" data-link-orig="${linkOrigAttr}" data-tx="${txAttr}" data-stk-timeout-ms="${Number(stkTimeoutMs) || 300000}" data-terms-version="${termsVersion}">
<div class="ba be" id="offline-banner" role="alert" hidden>You are offline. Check your WiFi and try again.</div>
<section class="ba bw" id="missing-mac-banner" role="alert"${missingMacHidden}><strong>Device not detected</strong><p>${escapeHtml(missingMacBody)}</p></section>
<section class="sb sbc" id="connecting-banner" aria-live="polite" hidden><span class="ms" aria-hidden="true"></span><div class="sc2"><strong>Payment received, connecting...</strong><p class="mu">Activating your device on the WiFi router.</p><div class="prg ps2" aria-hidden="true"><span class="pb"></span></div></div></section>
<section class="sb" id="active-session-card" aria-live="polite" hidden>
<div class="abt"><div class="al2"><span class="oi" aria-hidden="true">${CHECK_SVG}</span><div class="abc"><span class="cp">You are connected</span><strong class="ah" id="awl">Welcome back</strong><p class="mu" id="apm"></p></div></div><strong class="atp" id="acd">--:--:--</strong></div>
<div class="vb" id="active-voucher-box" hidden><div class="vt"><div class="vc"><span class="vl">Your reconnect code</span><code class="vd" id="active-voucher-code"></code></div><button type="button" class="bt bs bsm" id="copy-voucher-btn">Copy</button></div><p class="vn" id="active-voucher-note">Keep this code to reconnect</p><button type="button" class="il vlo" id="active-lost-code-btn" hidden>Lost your code? Get a replacement</button></div>
<div class="ba bw ti" id="tether-banner" role="alert" hidden><strong>Hotspot sharing detected</strong><p id="tbt">Hotspot sharing detected. Turn it off to reconnect.</p></div>
<div class="ar"><button type="button" class="bt bp bf" id="rlb" hidden>Connect to Internet</button><a class="bt bp bf" id="cbl" href="${linkOrigAttr || 'http://detectportal.firefox.com/'}">Start Browsing</a><button type="button" class="bt bs bf" id="add-time-btn">Add time</button></div>
</section>
<div id="portal-flow">
<section class="ba bw eb2" id="expired-banner" role="status" hidden><div><strong>Your time has ended</strong><p id="expm">Choose a plan below to get back online.</p></div><button type="button" class="bt bp bsm" id="buy-again-btn">Buy another package</button></section>
<section class="he"><h1 class="ht">Get online in seconds</h1><p class="hs">Pick a WiFi plan and pay instantly with M-Pesa.</p></section>
<div class="al ali ab2" id="add-time-banner" hidden><span>Adding time to your active pass.</span><button type="button" class="il" id="cancel-add-time-btn">Done</button></div>
<div class="al" id="portal-alert" role="alert" hidden></div>
<section class="ps" aria-labelledby="plans-heading">
<div class="sh"><h2 id="plans-heading">Choose a plan</h2><span class="mu" id="pkc"></span></div>
<div class="pg" id="packages-grid" aria-live="polite" aria-busy="true">${SKELETON_CARDS_HTML}</div>
<section class="hr" id="hourly-box" hidden><div class="hh"><div><strong>Or buy by the hour</strong><p class="mu" id="hrn"></p></div><div class="pp" id="hpv">KES 10</div></div><div class="hl"><div class="sc" role="group" aria-label="Select hours"><button type="button" class="sbtn" id="hdb" aria-label="Decrease hours">&minus;</button><strong class="sv" id="hlb">1 Hour</strong><button type="button" class="sbtn" id="hib" aria-label="Increase hours">+</button></div><button type="button" class="bt bs bsm" id="hsb">Choose Hours</button></div><div class="pme"><span class="ch" id="hdv">1 device</span><span class="ch">Unlimited</span><span class="pod">One device per payment</span></div></section>
</section>
<form id="checkout-form" class="cs" novalidate>
<div class="fd"><label for="phone-input">M-Pesa Phone Number</label><input type="tel" id="phone-input" name="phone" class="plg" placeholder="0712 345 678" inputmode="tel" autocomplete="tel" aria-describedby="phone-feedback" required><p class="fh" id="phone-feedback">Safaricom 07XX, 01XX, or 2547XX.</p></div>
<div class="spb" id="pay-bar"><button type="submit" class="bt bp bpy bf" id="pay-submit-btn" disabled>Select a plan and enter phone</button><p class="ptl">By paying you agree to the <button type="button" class="il" id="open-terms-btn">Terms of use</button>. One device per payment.</p></div>
</form>
<nav class="sl" aria-label="Other options"><button type="button" class="ql" id="open-voucher-btn" aria-expanded="false" aria-controls="panel-voucher">Enter voucher code</button><span class="ls2" aria-hidden="true">&middot;</span><button type="button" class="ql" id="open-recover-btn" aria-expanded="false" aria-controls="panel-reconnect">Already paid?</button><span class="ls2" aria-hidden="true">&middot;</span><button type="button" class="ql" id="open-lost-code-btn" aria-expanded="false" aria-controls="panel-lost-code">Lost your code?</button></nav>
<section class="cd sp" id="panel-voucher" hidden>
<div class="ph"><h2>Enter your voucher code</h2><button type="button" class="cb" id="cvb" aria-label="Close">&times;</button></div>
<p class="mu ic">Enter your 12-character code from M-Pesa payment or a printed voucher.</p>
<form id="voucher-form" class="fm" novalidate><div class="fd"><label for="voucher-code-input">Voucher Code</label><input id="voucher-code-input" name="code" class="vi" placeholder="K7M2-9QXD-4TRH" autocomplete="off" autocapitalize="characters" spellcheck="false" required></div><button type="submit" class="bt bp bf" id="voucher-submit-btn">Connect with Code</button></form>
<div class="sf2"><button type="button" class="il" id="vll">Lost your code? Get a replacement via SMS</button></div>
</section>
<section class="cd sp" id="panel-reconnect" hidden>
<div class="ph"><h2>Already paid? Restore access</h2><button type="button" class="cb" id="crb" aria-label="Close">&times;</button></div>
<p class="mu ic">Enter your M-Pesa phone number or receipt code to reconnect without paying again.</p>
<form id="reconnect-form" class="fm" novalidate><div class="fd"><label for="recover-identifier-input">Phone Number or M-Pesa Receipt</label><input id="recover-identifier-input" name="identifier" placeholder="0712345678 or QGR7X8Y9Z0" autocomplete="off" spellcheck="false" required></div><button type="submit" class="bt bp bf" id="rsb">Find &amp; Restore Pass</button></form>
<section class="sw" id="switch-device-box" hidden><h3>Pass active on another device</h3><p class="mu" id="swd"></p><p class="fh" id="swm"></p><form id="swrf" class="fm" hidden novalidate><div class="fd"><label for="swp">Confirm M-Pesa Phone Number</label><input type="tel" id="swp" name="phone" placeholder="0712 345 678" inputmode="tel" autocomplete="tel" required></div><button type="submit" class="bt bp bf" id="sws">Send SMS Code</button></form><form id="swvf" class="fm" hidden novalidate><div class="fd"><label for="swc">6-Digit SMS Code</label><input id="swc" name="code" placeholder="123456" inputmode="numeric" maxlength="6" autocomplete="one-time-code" required></div><button type="submit" class="bt bp bf" id="swv">Verify &amp; Switch Device</button><button type="button" class="bt bs bf bsm" id="swr">Resend SMS Code</button></form></section>
<div class="mt"><strong>Not connected automatically? (Randomised MAC)</strong><p class="mu">Phones often change their Wi-Fi ID ("Private Wi-Fi Address"), making them look like a new device. Enter your code or recover above without paying again, or choose "Phone MAC" in Wi-Fi settings.</p></div>
</section>
<section class="cd sp" id="panel-lost-code" hidden>
<div class="ph"><h2>Lost your code?</h2><button type="button" class="cb" id="clb" aria-label="Close">&times;</button></div>
<p class="mu ic">Verify your M-Pesa phone with an SMS code for a replacement. Your old code stops working.</p>
<form id="lost-req-form" class="fm" novalidate><div class="fd"><label for="lost-phone-input">M-Pesa Phone Number</label><input type="tel" id="lost-phone-input" name="phone" placeholder="0712 345 678" inputmode="tel" autocomplete="tel" required></div><button type="submit" class="bt bp bf" id="lost-send-btn">Send SMS Code</button></form>
<form id="lost-ver-form" class="fm" hidden novalidate><p class="fh ok" id="lom"></p><div class="fd"><label for="lost-otp-input">6-Digit SMS Code</label><input id="lost-otp-input" name="code" placeholder="123456" inputmode="numeric" maxlength="6" autocomplete="one-time-code" required></div><button type="submit" class="bt bp bf" id="lost-verify-btn">Verify &amp; Issue Replacement Code</button><button type="button" class="bt bs bf bsm" id="lrb">Resend SMS Code</button></form>
<div class="vb" id="lost-result-box" hidden><div class="vt"><div class="vc"><span class="vl">Replacement code</span><code class="vd" id="lost-new-code"></code></div><button type="button" class="bt bs bsm" id="lost-copy-btn">Copy</button></div><p class="vn">Keep this code to reconnect. Your old code no longer works.</p><button type="button" class="bt bp bf bsm" id="lost-connect-btn">Connect with this code</button></div>
</section>
</div>
<section class="cd stc" id="payment-status-card" aria-live="polite" hidden>
<div class="sv2" aria-hidden="true"><div class="spn" id="spn"></div><span class="si sio" id="sok" hidden>${CHECK_SVG}</span><span class="si sin" id="sno" hidden>${FAIL_SVG}</span></div>
<h2 id="status-title">Check your phone</h2>
<p class="mu stm" id="stm">Check your phone and enter your M-Pesa PIN.</p>
<div class="prg" id="status-progress" aria-hidden="true"><span class="pb"></span></div>
<div class="skt" id="skb"><span>Expires in</span> <strong id="skc">05:00</strong></div>
<div class="exb" id="exb" hidden><span id="exl"></span><strong id="exv"></strong><small id="exr"></small></div>
<div class="vb" id="status-voucher-box" hidden><div class="vt"><div class="vc"><span class="vl">Your reconnect code</span><code class="vd" id="status-voucher-code"></code></div><button type="button" class="bt bs bsm" id="status-copy-voucher-btn">Copy</button></div><p class="vn">Keep this code to reconnect</p></div>
<ol class="stp"><li class="st on" id="st1"><span class="sd">1</span><div><strong>M-Pesa Prompt Sent</strong><small id="ss1">Waiting for PIN confirmation</small></div></li><li class="st" id="st2"><span class="sd">2</span><div><strong>Payment Confirmed</strong><small id="ss2">Waiting for M-Pesa confirmation</small></div></li><li class="st" id="st3"><span class="sd">3</span><div><strong>Internet Connected</strong><small id="ss3">Activating your device on the hotspot</small></div></li></ol>
<div class="aa"><button type="button" class="bt bp bf" id="sry" hidden>Try Again</button><button type="button" class="bt bs bf" id="sat" hidden>Add time</button><button type="button" class="bt bs bf" id="srs">Cancel</button></div>
</section>
<div class="mb" id="terms-modal" role="dialog" aria-modal="true" aria-labelledby="tmt" hidden><div class="mo"><div class="ph"><h2 id="tmt">Terms of Use</h2><button type="button" class="cb" id="ctb" aria-label="Close">&times;</button></div><p class="tb" id="tmb">${termsText}</p><p class="mu ic tv" id="tmv">Version ${termsVersion}</p><button type="button" class="bt bp bf bsm" id="terms-ok-btn">Close</button></div></div>
<form id="mlf" method="post" hidden><input type="hidden" name="username" id="mtu"><input type="hidden" name="password" id="mtp"><input type="hidden" name="dst" id="mtd"><input type="hidden" name="popup" value="true"></form>
<footer class="ft">${supportMarkup}<div class="fm2"><span>${brandName}</span><span aria-hidden="true">&middot;</span><button type="button" class="il" id="ftb">Terms of use</button><span aria-hidden="true">&middot;</span><span>Secured by M-Pesa</span></div></footer>
</main>
<script src="/socket.io/socket.io.min.js" defer></script>
<script src="/portal/portal.js" defer></script>
</body>
</html>`.replace(/\s{2,}/g, ' ').replace(/>\s+</g, '><').trim();
}