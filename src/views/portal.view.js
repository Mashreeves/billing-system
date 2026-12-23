/**
 * Server-side HTML renderer for the Captive Portal (/portal).
 * Stage 2 (English-only): clean modern visual style, design tokens, smooth lightweight
 * animations (prefers-reduced-motion), skeleton cards while plans load, polished waiting
 * screen (progress bar, STK countdown, cancel/retry), success/connected screen (animated
 * checkmark, "You are connected", live countdown, expiry time, "Add time"), plain failure
 * screen, sticky pay bar with NO accept checkbox, quiet secondary links, Terms modal.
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

const SKELETON_CARDS_HTML = [0, 1]
  .map(
    () =>
      '<div class="sk-card" aria-hidden="true"><div class="sk-row"><span class="sk-l sk-w1"></span><span class="sk-dot"></span></div><span class="sk-l sk-w2"></span><div class="sk-chips"><span class="sk-c"></span><span class="sk-c"></span></div></div>',
  )
  .join('');

const CHECK_SVG =
  '<svg class="ic-svg" viewBox="0 0 24 24" width="24" height="24" fill="none" aria-hidden="true"><circle class="ic-ring" cx="12" cy="12" r="10"/><path class="ic-chk" d="M7.5 12.5l3 3 6-6.5"/></svg>';

const FAIL_SVG =
  '<svg class="ic-svg" viewBox="0 0 24 24" width="24" height="24" fill="none" aria-hidden="true"><circle class="ic-ring" cx="12" cy="12" r="10"/><path class="ic-x" d="M9 9l6 6M15 9l-6 6"/></svg>';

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
  const linkLoginAttr = escapeHtml(redirect.linkLogin || '');
  const linkOrigAttr = escapeHtml(redirect.linkOrig || '');
  const txAttr = escapeHtml(redirect.tx || '');

  const missingMacHidden = redirect.mac ? ' hidden' : '';
  const missingMacBody = redirect.macInvalid
    ? 'The device MAC address from the router is invalid. Reconnect to WiFi and try again.'
    : 'We could not detect your device from the WiFi router. Reconnect to WiFi and reopen this page.';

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
  <header class="hd">
    <div class="hi">
      <div class="br">
        <img class="bl" src="${logoPath}" alt="${brandName}" width="32" height="32">
        <span class="bn">${brandName}</span>
      </div>
      <div class="hc">
        <button type="button" class="tg" id="theme-toggle" aria-pressed="false">Dark</button>
      </div>
    </div>
  </header>
  <main class="pm" id="portal-app" data-mac="${macAttr}" data-mac-invalid="${redirect.macInvalid ? 'true' : 'false'}" data-ip="${ipAttr}" data-link-login="${linkLoginAttr}" data-link-orig="${linkOrigAttr}" data-tx="${txAttr}" data-stk-timeout-ms="${Number(stkTimeoutMs) || 300000}" data-terms-version="${termsVersion}">
    <div class="ba be" id="offline-banner" role="alert" hidden>You are offline. Check your WiFi connection and try again.</div>
    <section class="ba bw" id="missing-mac-banner" role="alert"${missingMacHidden}>
      <strong>Device not detected</strong>
      <p id="missing-mac-text">${escapeHtml(missingMacBody)}</p>
    </section>
    <section class="sb sbc" id="connecting-banner" aria-live="polite" hidden>
      <span class="ms" aria-hidden="true"></span>
      <div class="sbc-copy">
        <strong id="connecting-banner-title">Payment received, connecting...</strong>
        <p class="mu" id="connecting-banner-sub">Activating your device on the WiFi router.</p>
        <div class="prg prg-sm" aria-hidden="true"><span class="prg-bar"></span></div>
      </div>
    </section>
    <section class="sb sb-ok" id="active-session-card" aria-live="polite" hidden>
      <div class="abt">
        <div class="ab-lead">
          <span class="ok-ico" aria-hidden="true">${CHECK_SVG}</span>
          <div class="abc">
            <span class="conn-pill" id="active-connected-label">You are connected</span>
            <strong class="ah" id="active-welcome-line">Welcome back</strong>
            <p class="mu" id="active-pkg-meta"></p>
          </div>
        </div>
        <strong class="atp" id="active-countdown">--:--:--</strong>
      </div>
      <div class="ba bw ti" id="tether-banner" role="alert" hidden>
        <strong>Hotspot sharing detected</strong>
        <p id="tether-banner-text">Hotspot sharing detected. Turn it off to reconnect.</p>
      </div>
      <div class="aa-row">
        <button type="button" class="bt bp bf" id="router-login-btn" hidden>Connect to Internet</button>
        <a class="bt bp bf" id="continue-browsing-link" href="${linkOrigAttr || 'http://detectportal.firefox.com/'}">Start Browsing</a>
        <button type="button" class="bt bs bf" id="add-time-btn">Add time</button>
      </div>
    </section>
    <div id="portal-flow">
      <section class="he" id="portal-hero">
        <h1 class="ht">Get online in seconds</h1>
        <p class="hs">Pick a WiFi plan and pay instantly with M-Pesa.</p>
      </section>
      <div class="al" id="portal-alert" role="alert" hidden></div>
      <section class="ps" aria-labelledby="plans-heading">
        <div class="sh"><h2 id="plans-heading">Choose a plan</h2><span class="mu" id="packages-count"></span></div>
        <div class="pg" id="packages-grid" aria-live="polite" aria-busy="true">${SKELETON_CARDS_HTML}</div>
        <section class="hr" id="hourly-box" hidden>
          <div class="hh"><div><strong>Or buy by the hour</strong><p class="mu" id="hourly-rate-note"></p></div><div class="pp" id="hourly-price-preview">KES 10</div></div>
          <div class="hl">
            <div class="sc" role="group" aria-label="Select hours">
              <button type="button" class="sbtn" id="hourly-dec-btn" aria-label="Decrease hours">&minus;</button>
              <strong class="sv" id="hourly-hours-label">1 Hour</strong>
              <button type="button" class="sbtn" id="hourly-inc-btn" aria-label="Increase hours">+</button>
            </div>
            <button type="button" class="bt bs bsm" id="hourly-select-btn">Choose Hours</button>
          </div>
          <div class="pme"><span class="ch" id="hourly-device-badge">1 device</span><span class="ch">Unlimited</span><span class="pod">One device per payment</span></div>
        </section>
      </section>
      <form id="checkout-form" class="cs" novalidate>
        <div class="fd">
          <label for="phone-input">M-Pesa Phone Number</label>
          <input type="tel" id="phone-input" name="phone" class="plg" placeholder="0712 345 678" inputmode="tel" autocomplete="tel" aria-describedby="phone-feedback" required>
          <p class="fh" id="phone-feedback">Safaricom 07XX, 01XX, or 2547XX.</p>
        </div>
        <div class="spb" id="pay-bar">
          <button type="submit" class="bt bp bpy bf" id="pay-submit-btn" disabled>Select a plan and enter phone</button>
          <p class="ptl">By paying you agree to the <button type="button" class="il" id="open-terms-btn">Terms of use</button>. One device per payment.</p>
        </div>
      </form>
      <nav class="sl" id="secondary-bar" aria-label="Other connection options">
        <button type="button" class="ql" id="open-voucher-btn" aria-expanded="false" aria-controls="panel-voucher">Have a voucher?</button>
        <span class="ls2" aria-hidden="true">&middot;</span>
        <button type="button" class="ql" id="open-recover-btn" aria-expanded="false" aria-controls="panel-reconnect">Already paid?</button>
      </nav>
      <section class="cd sp" id="panel-voucher" hidden>
        <div class="ph"><h2>Redeem a WiFi Voucher</h2><button type="button" class="cb" id="close-voucher-btn" aria-label="Close">&times;</button></div>
        <p class="mu ic">Enter your voucher code to connect immediately.</p>
        <form id="voucher-form" class="fm" novalidate>
          <div class="fd"><label for="voucher-code-input">Voucher Code</label><input type="text" id="voucher-code-input" name="code" placeholder="WIFI-ABCD-1234" autocomplete="off" autocapitalize="characters" spellcheck="false" required></div>
          <button type="submit" class="bt bp bf" id="voucher-submit-btn">Redeem Voucher</button>
        </form>
      </section>
      <section class="cd sp" id="panel-reconnect" hidden>
        <div class="ph"><h2>Restore Paid Access</h2><button type="button" class="cb" id="close-recover-btn" aria-label="Close">&times;</button></div>
        <p class="mu ic">Enter your M-Pesa phone number or receipt code to reconnect without paying again.</p>
        <form id="reconnect-form" class="fm" novalidate>
          <div class="fd"><label for="recover-identifier-input">Phone Number or M-Pesa Receipt</label><input type="text" id="recover-identifier-input" name="identifier" placeholder="0712345678 or QGR7X8Y9Z0" autocomplete="off" spellcheck="false" required></div>
          <button type="submit" class="bt bp bf" id="reconnect-submit-btn">Find &amp; Restore Pass</button>
        </form>
        <section class="sw" id="switch-device-box" hidden>
          <h3 id="switch-box-title">Pass active on another device</h3>
          <p class="mu" id="switch-box-desc"></p><p class="fh" id="switch-box-meta"></p>
          <form id="switch-request-form" class="fm" hidden novalidate>
            <div class="fd"><label for="switch-phone-input">Confirm M-Pesa Phone Number</label><input type="tel" id="switch-phone-input" name="phone" placeholder="0712 345 678" inputmode="tel" autocomplete="tel" required></div>
            <button type="submit" class="bt bp bf" id="switch-send-btn">Send SMS Code</button>
          </form>
          <form id="switch-verify-form" class="fm" hidden novalidate>
            <div class="fd"><label for="switch-code-input">6-Digit SMS Verification Code</label><input type="text" id="switch-code-input" name="code" placeholder="123456" inputmode="numeric" maxlength="6" autocomplete="one-time-code" required></div>
            <button type="submit" class="bt bp bf" id="switch-verify-btn">Verify &amp; Switch Device</button>
            <button type="button" class="bt bs bf bsm" id="switch-resend-btn">Resend SMS Code</button>
          </form>
        </section>
        <details class="mt">
          <summary>Asked to sign in again? (Randomised MAC)</summary>
          <p class="mu">Android and iPhone devices rotate WiFi MAC addresses ("Private Wi-Fi Address"). Use recovery above with SMS verification to restore access without paying again, or set this network to "Phone MAC" in WiFi settings.</p>
        </details>
      </section>
    </div>
    <section class="cd stc" id="payment-status-card" aria-live="polite" hidden>
      <div class="st-vis" id="status-visual" aria-hidden="true">
        <div class="spn" id="status-spinner"></div>
        <span class="st-ico st-ico-ok" id="status-ok-icon" hidden>${CHECK_SVG}</span>
        <span class="st-ico st-ico-no" id="status-no-icon" hidden>${FAIL_SVG}</span>
      </div>
      <h2 id="status-title">Check your phone</h2>
      <p class="mu stm" id="status-message">Check your phone and enter your M-Pesa PIN.</p>
      <div class="prg" id="status-progress" aria-hidden="true"><span class="prg-bar"></span></div>
      <div class="skt" id="stk-timer-box"><span>Expires in</span> <strong id="stk-countdown">05:00</strong></div>
      <div class="exb" id="status-expiry-box" hidden><span id="status-expiry-label"></span><strong id="status-expiry-value"></strong><small id="status-receipt-value"></small></div>
      <ol class="stp">
        <li class="st on" id="step-stk"><span class="sd">1</span><div><strong>M-Pesa Prompt Sent</strong><small id="step-stk-sub">Waiting for PIN confirmation</small></div></li>
        <li class="st" id="step-paid"><span class="sd">2</span><div><strong>Payment Confirmed</strong><small id="step-paid-sub">Waiting for M-Pesa confirmation</small></div></li>
        <li class="st" id="step-active"><span class="sd">3</span><div><strong>Internet Connected</strong><small id="step-active-sub">Activating your device on the hotspot</small></div></li>
      </ol>
      <div class="aa">
        <button type="button" class="bt bp bf" id="status-retry-btn" hidden>Try Again</button>
        <button type="button" class="bt bs bf" id="status-add-time-btn" hidden>Add time</button>
        <button type="button" class="bt bs bf" id="status-reset-btn">Cancel</button>
      </div>
    </section>
    <div class="mb" id="terms-modal" role="dialog" aria-modal="true" aria-labelledby="terms-modal-title" hidden>
      <div class="mo">
        <div class="ph"><h2 id="terms-modal-title">Terms of Use</h2><button type="button" class="cb" id="close-terms-btn" aria-label="Close">&times;</button></div>
        <p class="tb" id="terms-modal-body">${termsText}</p>
        <p class="mu ic tv" id="terms-modal-version">Version ${termsVersion}</p>
        <button type="button" class="bt bp bf bsm" id="terms-ok-btn">Close</button>
      </div>
    </div>
    <form id="mikrotik-login-form" method="post" hidden><input type="hidden" name="username" id="mt-username"><input type="hidden" name="password" id="mt-password"><input type="hidden" name="dst" id="mt-dst"><input type="hidden" name="popup" value="true"></form>
    <footer class="ft">
      ${supportMarkup}
      <div class="fm2"><span>${brandName}</span><span aria-hidden="true">&middot;</span><button type="button" class="il" id="footer-terms-btn">Terms of use</button><span aria-hidden="true">&middot;</span><span>Secured by M-Pesa</span></div>
    </footer>
  </main>
  <script src="/socket.io/socket.io.min.js" defer></script>
  <script src="/portal/portal.js" defer></script>
</body>
</html>`.replace(/\s{2,}/g, ' ').replace(/>\s+</g, '><').trim();
}
