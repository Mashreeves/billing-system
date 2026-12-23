/**
 * Server-side HTML renderer for the Captive Portal (/portal).
 * Stage 1 redesign: mobile-first single-column layout, compact header with EN/SW switcher,
 * live status banners, touch-friendly package cards (no speeds, optional DB-driven Popular
 * badge), phone input under plans, sticky bottom pay bar with NO accept checkbox, quiet
 * secondary links ("Have a voucher?", "Already paid?"), and lightweight Terms modal.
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

export function renderPortalHtml({
  branding,
  lang = 'en',
  stkTimeoutMs,
  redirect,
}) {
  const sw = lang === 'sw';
  const initialLang = sw ? 'sw' : 'en';
  const brandName = escapeHtml(branding.brandName || 'WiFi Hotspot');
  const logoPath = escapeHtml(branding.logoPath || '/portal/logo.svg');
  const supportPhone = branding.supportPhone ? escapeHtml(branding.supportPhone) : '';
  const supportTelHref = branding.supportPhone
    ? escapeHtml(`tel:${branding.supportPhone.replace(/[^+\d]/g, '')}`)
    : '';
  const termsVersion = escapeHtml(branding.termsVersion || '2026-01');
  const termsEn = escapeHtml(
    branding.termsTextEn ||
      'WiFi access is prepaid via M-Pesa or voucher and non-refundable once activated. One device per payment unless a multi-device plan is selected. Hotspot sharing is not permitted and may temporarily suspend access. Session time runs continuously.',
  );
  const termsSw = escapeHtml(
    branding.termsTextSw ||
      'Huduma ya WiFi hulipwa kabla kwa M-Pesa au vocha na hairudishwi ikishawashwa. Malipo moja ni kwa kifaa kimoja isipokuwa kifurushi cha vifaa vingi. Kugawana hotspot hakuruhusiwi na kunaweza kusitisha huduma kwa muda. Muda unaendelea kuhesabiwa.',
  );

  const macAttr = escapeHtml(redirect.mac || '');
  const ipAttr = escapeHtml(redirect.ip || '');
  const linkLoginAttr = escapeHtml(redirect.linkLogin || '');
  const linkOrigAttr = escapeHtml(redirect.linkOrig || '');
  const txAttr = escapeHtml(redirect.tx || '');

  const missingMacHidden = redirect.mac ? ' hidden' : '';
  const missingMacBody = redirect.macInvalid
    ? 'The device MAC address from the router is invalid. Reconnect to WiFi and try again.'
    : 'We could not detect your device from the WiFi router. Reconnect to WiFi and reopen this page.';

  const supportMarkup = supportPhone
    ? `<span class="fs"><span data-i18n="nh">Need help?</span> <a href="${supportTelHref}">${supportPhone}</a></span>`
    : '';

  return `<!DOCTYPE html>
<html lang="${initialLang}">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
  <title>${brandName} — WiFi</title>
  <link rel="icon" href="${logoPath}" type="image/svg+xml">
  <link rel="stylesheet" href="/portal/portal.css">
</head>
<body>
  <a class="sk" href="#portal-app">Skip to content</a>
  <header class="hd">
    <div class="hi">
      <div class="br">
        <img class="bl" src="${logoPath}" alt="${brandName}" width="32" height="32">
        <span class="bn">${brandName}</span>
      </div>
      <div class="hc">
        <div class="ls" role="group" aria-label="Language">
          <button type="button" class="lb${sw ? '' : ' on'}" id="lang-en" aria-pressed="${sw ? 'false' : 'true'}">EN</button>
          <button type="button" class="lb${sw ? ' on' : ''}" id="lang-sw" aria-pressed="${sw ? 'true' : 'false'}">SW</button>
        </div>
        <button type="button" class="tg" id="theme-toggle" aria-pressed="false">${sw ? 'Giza' : 'Dark'}</button>
      </div>
    </div>
  </header>
  <main class="pm" id="portal-app" data-lang="${initialLang}" data-mac="${macAttr}" data-mac-invalid="${redirect.macInvalid ? 'true' : 'false'}" data-ip="${ipAttr}" data-link-login="${linkLoginAttr}" data-link-orig="${linkOrigAttr}" data-tx="${txAttr}" data-stk-timeout-ms="${Number(stkTimeoutMs) || 300000}" data-terms-version="${termsVersion}">
    <div class="ba be" id="offline-banner" role="alert" hidden data-i18n="of">You are offline. Check your WiFi connection and try again.</div>
    <section class="ba bw" id="missing-mac-banner" role="alert"${missingMacHidden}>
      <strong data-i18n="dn">Device not detected</strong>
      <p id="missing-mac-text">${escapeHtml(missingMacBody)}</p>
    </section>
    <section class="sb sbc" id="connecting-banner" aria-live="polite" hidden>
      <span class="ms" aria-hidden="true"></span>
      <div><strong id="connecting-banner-title" data-i18n="pc">Payment received, connecting...</strong><p class="mu" id="connecting-banner-sub" data-i18n="ad">Activating your device on the WiFi router.</p></div>
    </section>
    <section class="sb" id="active-session-card" aria-live="polite" hidden>
      <div class="abt">
        <div class="abc"><strong class="ah" id="active-welcome-line">Welcome back</strong><p class="mu" id="active-pkg-meta"></p></div>
        <strong class="atp" id="active-countdown">--:--:--</strong>
      </div>
      <div class="ba bw ti" id="tether-banner" role="alert" hidden>
        <strong data-i18n="tt">Hotspot sharing detected</strong>
        <p id="tether-banner-text">Hotspot sharing detected. Turn it off to reconnect.</p>
      </div>
      <div class="aa">
        <button type="button" class="bt bp bf" id="router-login-btn" hidden data-i18n="ci">Connect to Internet</button>
        <a class="bt bp bf" id="continue-browsing-link" href="${linkOrigAttr || 'http://detectportal.firefox.com/'}" data-i18n="sb">Start Browsing</a>
      </div>
    </section>
    <div id="portal-flow">
      <section class="he" id="portal-hero">
        <h1 class="ht" data-i18n="ht">${sw ? 'Ingia mtandaoni haraka' : 'Get online in seconds'}</h1>
        <p class="hs" data-i18n="hs">${sw ? 'Chagua kifurushi cha WiFi na ulipe papo hapo kwa M-Pesa.' : 'Pick a WiFi plan and pay instantly with M-Pesa.'}</p>
      </section>
      <div class="al" id="portal-alert" role="alert" hidden></div>
      <section class="ps" aria-labelledby="plans-heading">
        <div class="sh"><h2 id="plans-heading" data-i18n="cp">${sw ? 'Chagua kifurushi' : 'Choose a plan'}</h2><span class="mu" id="packages-count"></span></div>
        <div class="pg" id="packages-grid" aria-live="polite"><div class="sx" data-i18n="lp">Loading WiFi plans...</div></div>
        <section class="hr" id="hourly-box" hidden>
          <div class="hh"><div><strong data-i18n="bh">Or buy by the hour</strong><p class="mu" id="hourly-rate-note"></p></div><div class="pp" id="hourly-price-preview">KES 10</div></div>
          <div class="hl">
            <div class="sc" role="group" aria-label="Select hours">
              <button type="button" class="sbtn" id="hourly-dec-btn" aria-label="Decrease hours">&minus;</button>
              <strong class="sv" id="hourly-hours-label">1 Hour</strong>
              <button type="button" class="sbtn" id="hourly-inc-btn" aria-label="Increase hours">+</button>
            </div>
            <button type="button" class="bt bs bsm" id="hourly-select-btn" data-i18n="ch">Choose Hours</button>
          </div>
          <div class="pme"><span class="ch" id="hourly-device-badge">1 device</span><span class="ch" data-i18n="ul">Unlimited</span><span class="pod" data-i18n="od">One device per payment</span></div>
        </section>
      </section>
      <form id="checkout-form" class="cs" novalidate>
        <div class="fd">
          <label for="phone-input" data-i18n="pl">M-Pesa Phone Number</label>
          <input type="tel" id="phone-input" name="phone" class="plg" placeholder="0712 345 678" inputmode="tel" autocomplete="tel" aria-describedby="phone-feedback" required>
          <p class="fh" id="phone-feedback" data-i18n="ph">Safaricom 07XX, 01XX, or 2547XX.</p>
        </div>
        <div class="spb" id="pay-bar">
          <button type="submit" class="bt bp bpy bf" id="pay-submit-btn" disabled>Select a plan and enter phone</button>
          <p class="ptl"><span data-i18n="tp">By paying you agree to the</span> <button type="button" class="il" id="open-terms-btn" data-i18n="tl">Terms of use</button><span data-i18n="ts">. One device per payment.</span></p>
        </div>
      </form>
      <nav class="sl" id="secondary-bar" aria-label="Other connection options">
        <button type="button" class="ql" id="open-voucher-btn" aria-expanded="false" aria-controls="panel-voucher" data-i18n="hv">Have a voucher?</button>
        <span class="ls2" aria-hidden="true">&middot;</span>
        <button type="button" class="ql" id="open-recover-btn" aria-expanded="false" aria-controls="panel-reconnect" data-i18n="ap">Already paid?</button>
      </nav>
      <section class="cd sp" id="panel-voucher" hidden>
        <div class="ph"><h2 data-i18n="vt">Redeem a WiFi Voucher</h2><button type="button" class="cb" id="close-voucher-btn" aria-label="Close">&times;</button></div>
        <p class="mu ic" data-i18n="vi">Enter your voucher code to connect immediately.</p>
        <form id="voucher-form" class="fm" novalidate>
          <div class="fd"><label for="voucher-code-input" data-i18n="vl">Voucher Code</label><input type="text" id="voucher-code-input" name="code" placeholder="WIFI-ABCD-1234" autocomplete="off" autocapitalize="characters" spellcheck="false" required></div>
          <button type="submit" class="bt bp bf" id="voucher-submit-btn" data-i18n="vb">Redeem Voucher</button>
        </form>
      </section>
      <section class="cd sp" id="panel-reconnect" hidden>
        <div class="ph"><h2 data-i18n="rt">Restore Paid Access</h2><button type="button" class="cb" id="close-recover-btn" aria-label="Close">&times;</button></div>
        <p class="mu ic" data-i18n="ri">Enter your M-Pesa phone number or receipt code to reconnect without paying again.</p>
        <form id="reconnect-form" class="fm" novalidate>
          <div class="fd"><label for="recover-identifier-input" data-i18n="rl">Phone Number or M-Pesa Receipt</label><input type="text" id="recover-identifier-input" name="identifier" placeholder="0712345678 or QGR7X8Y9Z0" autocomplete="off" spellcheck="false" required></div>
          <button type="submit" class="bt bp bf" id="reconnect-submit-btn" data-i18n="rb">Find &amp; Restore Pass</button>
        </form>
        <section class="sw" id="switch-device-box" hidden>
          <h3 id="switch-box-title" data-i18n="swt">Pass active on another device</h3>
          <p class="mu" id="switch-box-desc"></p><p class="fh" id="switch-box-meta"></p>
          <form id="switch-request-form" class="fm" hidden novalidate>
            <div class="fd"><label for="switch-phone-input" data-i18n="cph">Confirm M-Pesa Phone Number</label><input type="tel" id="switch-phone-input" name="phone" placeholder="0712 345 678" inputmode="tel" autocomplete="tel" required></div>
            <button type="submit" class="bt bp bf" id="switch-send-btn" data-i18n="ssb">Send SMS Code</button>
          </form>
          <form id="switch-verify-form" class="fm" hidden novalidate>
            <div class="fd"><label for="switch-code-input" data-i18n="scl">6-Digit SMS Verification Code</label><input type="text" id="switch-code-input" name="code" placeholder="123456" inputmode="numeric" maxlength="6" autocomplete="one-time-code" required></div>
            <button type="submit" class="bt bp bf" id="switch-verify-btn" data-i18n="svb">Verify &amp; Switch Device</button>
            <button type="button" class="bt bs bf bsm" id="switch-resend-btn" data-i18n="srb">Resend SMS Code</button>
          </form>
        </section>
        <details class="mt">
          <summary data-i18n="mts">Asked to sign in again? (Randomised MAC)</summary>
          <p class="mu" data-i18n="mtb">Android and iPhone devices rotate WiFi MAC addresses ("Private Wi-Fi Address"). Use recovery above with SMS verification to restore access without paying again, or set this network to "Phone MAC" in WiFi settings.</p>
        </details>
      </section>
    </div>
    <section class="cd stc" id="payment-status-card" aria-live="polite" hidden>
      <div class="spn" id="status-spinner" aria-hidden="true"></div>
      <h2 id="status-title">Check your phone</h2>
      <p class="mu stm" id="status-message">Enter your M-Pesa PIN on the prompt sent to your phone.</p>
      <div class="skt" id="stk-timer-box"><span data-i18n="ei">Expires in</span> <strong id="stk-countdown">05:00</strong></div>
      <div class="exb" id="status-expiry-box" hidden><span id="status-expiry-label"></span><strong id="status-expiry-value"></strong><small id="status-receipt-value"></small></div>
      <ol class="stp">
        <li class="st on" id="step-stk"><span class="sd">1</span><div><strong data-i18n="s1">M-Pesa Prompt Sent</strong><small id="step-stk-sub">Waiting for PIN confirmation</small></div></li>
        <li class="st" id="step-paid"><span class="sd">2</span><div><strong data-i18n="s2">Payment Confirmed</strong><small id="step-paid-sub">Waiting for M-Pesa confirmation</small></div></li>
        <li class="st" id="step-active"><span class="sd">3</span><div><strong data-i18n="s3">Internet Connected</strong><small id="step-active-sub">Activating your device on the hotspot</small></div></li>
      </ol>
      <div class="aa">
        <button type="button" class="bt bp bf" id="status-retry-btn" hidden data-i18n="ta">Try Again</button>
        <button type="button" class="bt bs bf" id="status-reset-btn" hidden data-i18n="bp">Back to Plans</button>
      </div>
    </section>
    <div class="mb" id="terms-modal" role="dialog" aria-modal="true" aria-labelledby="terms-modal-title" hidden>
      <div class="mo">
        <div class="ph"><h2 id="terms-modal-title" data-i18n="tm">Terms of Use</h2><button type="button" class="cb" id="close-terms-btn" aria-label="Close">&times;</button></div>
        <p class="tb" id="terms-modal-body">${sw ? termsSw : termsEn}</p>
        <p class="mu ic tv" id="terms-modal-version">${sw ? 'Toleo' : 'Version'} ${termsVersion}</p>
        <button type="button" class="bt bp bf bsm" id="terms-ok-btn" data-i18n="cl">Close</button>
      </div>
    </div>
    <form id="mikrotik-login-form" method="post" hidden><input type="hidden" name="username" id="mt-username"><input type="hidden" name="password" id="mt-password"><input type="hidden" name="dst" id="mt-dst"><input type="hidden" name="popup" value="true"></form>
    <footer class="ft">
      ${supportMarkup}
      <div class="fm2"><span>${brandName}</span><span aria-hidden="true">&middot;</span><button type="button" class="il" id="footer-terms-btn" data-i18n="tl">Terms of use</button><span aria-hidden="true">&middot;</span><span data-i18n="sm">Secured by M-Pesa</span></div>
    </footer>
  </main>
  <script src="/socket.io/socket.io.min.js" defer></script>
  <script src="/portal/portal.js" defer></script>
</body>
</html>`.replace(/\s{2,}/g, ' ').replace(/>\s+</g, '><').trim();
}
