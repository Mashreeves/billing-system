/**
 * Lightweight, zero-dependency HTML escaping and server-side template renderer
 * for the production Captive Portal (/portal) — English-only, zero external CDNs,
 * strict CSP 'self', and under 100 KB total page weight.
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
  stkTimeoutMs,
  redirect,
}) {
  const brandName = escapeHtml(branding.brandName);
  const logoPath = escapeHtml(branding.logoPath);
  const supportPhone = branding.supportPhone ? escapeHtml(branding.supportPhone) : '';
  const supportTelHref = branding.supportPhone
    ? escapeHtml(`tel:${branding.supportPhone.replace(/[^+\d]/g, '')}`)
    : '';

  const macAttr = escapeHtml(redirect.mac || '');
  const ipAttr = escapeHtml(redirect.ip || '');
  const linkLoginAttr = escapeHtml(redirect.linkLogin || '');
  const linkOrigAttr = escapeHtml(redirect.linkOrig || '');
  const txAttr = escapeHtml(redirect.tx || '');

  const missingMacHidden = redirect.mac ? ' hidden' : '';
  const missingMacBody = redirect.macInvalid
    ? 'The device MAC address provided by the router is invalid. Reconnect to the WiFi network and try again.'
    : 'We could not detect your device MAC address from the WiFi router. Reconnect to WiFi and reopen the sign-in pop-up.';

  const supportMarkup = supportPhone
    ? `<div class="support-line">Need help? Call or WhatsApp <a href="${supportTelHref}">${supportPhone}</a></div>`
    : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${brandName} — WiFi Portal</title>
  <link rel="icon" href="${logoPath}" type="image/svg+xml">
  <link rel="stylesheet" href="/portal/portal.css">
</head>
<body>
  <a class="skip-link" href="#portal-app">Skip to content</a>

  <header class="portal-header">
    <div class="header-inner">
      <div class="brand">
        <img class="brand-logo" src="${logoPath}" alt="${brandName}" width="40" height="40">
        <div>
          <h1 class="brand-name">${brandName}</h1>
          <p class="brand-sub">Instant prepaid WiFi via M-Pesa or Voucher</p>
        </div>
      </div>

      <div class="header-controls">
        <button type="button" class="theme-btn" id="theme-toggle" aria-pressed="false">Dark</button>
      </div>
    </div>
  </header>

  <main
    class="portal-main"
    id="portal-app"
    data-mac="${macAttr}"
    data-mac-invalid="${redirect.macInvalid ? 'true' : 'false'}"
    data-ip="${ipAttr}"
    data-link-login="${linkLoginAttr}"
    data-link-orig="${linkOrigAttr}"
    data-tx="${txAttr}"
    data-stk-timeout-ms="${Number(stkTimeoutMs) || 300000}"
  >
    <div class="banner banner-offline" id="offline-banner" role="alert" hidden>
      You appear to be offline. Check your WiFi connection and try again.
    </div>

    <section class="banner banner-warning" id="missing-mac-banner" role="alert"${missingMacHidden}>
      <strong>Device not detected</strong>
      <p id="missing-mac-text">${escapeHtml(missingMacBody)}</p>
    </section>

    <div class="device-row" id="device-row"${redirect.mac ? '' : ' hidden'}>
      <span class="device-pill">
        <span class="dot" aria-hidden="true"></span>
        <span id="device-mac-label">${macAttr}</span>
      </span>
    </div>

    <section class="card active-card" id="active-session-card" aria-live="polite" hidden>
      <span class="pill pill-success">Welcome back</span>
      <h2 id="active-pkg-name">Active WiFi Session</h2>
      <p class="muted" id="active-pkg-meta"></p>
      <div class="banner banner-warning" id="tether-banner" role="alert" hidden>
        <strong>Hotspot sharing detected</strong>
        <p id="tether-banner-text">Hotspot sharing detected. Turn it off to reconnect.</p>
      </div>
      <div class="countdown-box">
        <span class="countdown-label">Time Remaining</span>
        <strong class="countdown-value" id="active-countdown">--:--:--</strong>
      </div>
      <div class="active-actions">
        <button type="button" class="btn btn-primary btn-full" id="router-login-btn" hidden>Connect to Internet</button>
        <a class="btn btn-primary btn-full" id="continue-browsing-link" href="${linkOrigAttr || 'http://detectportal.firefox.com/'}">Start Browsing</a>
      </div>
    </section>

    <section class="card" id="portal-main-card">
      <div class="tabs" role="tablist">
        <button type="button" class="tab active" id="tab-buy" role="tab" aria-selected="true" aria-controls="panel-buy">M-Pesa</button>
        <button type="button" class="tab" id="tab-voucher" role="tab" aria-selected="false" aria-controls="panel-voucher">Voucher</button>
        <button type="button" class="tab" id="tab-reconnect" role="tab" aria-selected="false" aria-controls="panel-reconnect">Already Paid</button>
      </div>

      <div class="alert" id="portal-alert" role="alert" hidden></div>

      <div id="panel-buy" role="tabpanel" aria-labelledby="tab-buy">
        <div class="section-head">
          <h2>1. Choose a Package</h2>
          <span class="muted" id="packages-count"></span>
        </div>

        <div class="packages-grid" id="packages-grid" aria-live="polite">
          <div class="state-box">Loading WiFi packages...</div>
        </div>

        <section class="hourly-card" id="hourly-box" hidden>
          <div class="hourly-head">
            <div>
              <strong>Or buy by the hour</strong>
              <p class="muted" id="hourly-rate-note"></p>
            </div>
            <div class="pkg-price" id="hourly-price-preview">KES 10</div>
          </div>
          <div class="hourly-controls">
            <div class="stepper-ctrl" role="group" aria-label="Select hours">
              <button type="button" class="step-btn" id="hourly-dec-btn" aria-label="Decrease hours">&minus;</button>
              <strong class="step-val" id="hourly-hours-label">1 Hour</strong>
              <button type="button" class="step-btn" id="hourly-inc-btn" aria-label="Increase hours">+</button>
            </div>
            <button type="button" class="btn btn-secondary btn-sm" id="hourly-select-btn">Choose Custom Hours</button>
          </div>
          <div class="pkg-specs">
            <span class="badge" id="hourly-device-badge">1 device per payment</span>
            <span class="badge">Unlimited</span>
          </div>
        </section>

        <form id="checkout-form" class="form-stack" novalidate>
          <div class="section-head">
            <h2>2. Pay with M-Pesa</h2>
          </div>

          <div class="field">
            <label for="phone-input">M-Pesa Phone Number</label>
            <input type="tel" id="phone-input" name="phone" placeholder="0712 345 678" inputmode="tel" autocomplete="tel" aria-describedby="phone-feedback" required>
            <p class="field-hint" id="phone-feedback">Enter Safaricom 07XX, 01XX, or 2547XX / 2541XX.</p>
          </div>

          <label class="terms-row" for="terms-checkbox">
            <input type="checkbox" id="terms-checkbox" name="acceptedTerms" required>
            <span>I accept the WiFi terms: one device per payment (hotspot sharing is not allowed).</span>
          </label>

          <button type="submit" class="btn btn-primary btn-full" id="pay-submit-btn" disabled>Select a package to continue</button>
        </form>
      </div>

      <div id="panel-voucher" role="tabpanel" aria-labelledby="tab-voucher" hidden>
        <div class="section-head">
          <h2>Redeem a WiFi Voucher</h2>
        </div>
        <p class="muted intro-copy">Enter your voucher code to connect immediately.</p>

        <form id="voucher-form" class="form-stack" novalidate>
          <div class="field">
            <label for="voucher-code-input">Voucher Code</label>
            <input type="text" id="voucher-code-input" name="code" placeholder="e.g. WIFI-ABCD-1234" autocomplete="off" autocapitalize="characters" spellcheck="false" required>
          </div>

          <button type="submit" class="btn btn-primary btn-full" id="voucher-submit-btn">Redeem Voucher</button>
        </form>
      </div>

      <div id="panel-reconnect" role="tabpanel" aria-labelledby="tab-reconnect" hidden>
        <div class="section-head">
          <h2>I Already Paid</h2>
        </div>
        <p class="muted intro-copy">Enter your M-Pesa phone number or receipt code to restore an active pass without paying again.</p>

        <form id="reconnect-form" class="form-stack" novalidate>
          <div class="field">
            <label for="recover-identifier-input">Phone Number or M-Pesa Receipt</label>
            <input type="text" id="recover-identifier-input" name="identifier" placeholder="0712345678 or QGR7X8Y9Z0" autocomplete="off" spellcheck="false" required>
          </div>

          <button type="submit" class="btn btn-primary btn-full" id="reconnect-submit-btn">Find &amp; Restore Pass</button>
        </form>

        <section class="switch-box" id="switch-device-box" hidden>
          <h3 id="switch-box-title">Pass active on another device</h3>
          <p class="muted" id="switch-box-desc"></p>
          <p class="field-hint" id="switch-box-meta"></p>

          <form id="switch-request-form" class="form-stack" hidden novalidate>
            <div class="field">
              <label for="switch-phone-input">Confirm M-Pesa Phone Number</label>
              <input type="tel" id="switch-phone-input" name="phone" placeholder="0712 345 678" inputmode="tel" autocomplete="tel" required>
            </div>
            <button type="submit" class="btn btn-primary btn-full" id="switch-send-btn">Send SMS Code</button>
          </form>

          <form id="switch-verify-form" class="form-stack" hidden novalidate>
            <div class="field">
              <label for="switch-code-input">6-Digit SMS Verification Code</label>
              <input type="text" id="switch-code-input" name="code" placeholder="123456" inputmode="numeric" maxlength="6" autocomplete="one-time-code" required>
            </div>
            <button type="submit" class="btn btn-primary btn-full" id="switch-verify-btn">Verify &amp; Switch Device</button>
            <button type="button" class="btn btn-secondary btn-full btn-sm" id="switch-resend-btn">Resend SMS Code</button>
          </form>
        </section>

        <details class="mac-tip">
          <summary>Asked to sign in again? (Randomised MAC)</summary>
          <p class="muted">Android and iPhone devices rotate WiFi MAC addresses ("Private Wi-Fi Address"). Use recovery above with SMS verification to restore access without paying again, or set this WiFi network to "Phone MAC" in your WiFi settings to stay connected automatically.</p>
        </details>
      </div>
    </section>

    <section class="card status-card" id="payment-status-card" aria-live="polite" hidden>
      <div class="spinner" id="status-spinner" aria-hidden="true"></div>
      <h2 id="status-title">Check your phone</h2>
      <p class="muted status-msg" id="status-message">Enter your M-Pesa PIN on the prompt sent to your phone.</p>

      <div class="stk-timer" id="stk-timer-box">
        <span>Expires in</span>
        <strong id="stk-countdown">05:00</strong>
      </div>

      <div class="expiry-box" id="status-expiry-box" hidden>
        <span id="status-expiry-label"></span>
        <strong id="status-expiry-value"></strong>
        <small id="status-receipt-value"></small>
      </div>

      <ol class="stepper">
        <li class="step active" id="step-stk">
          <span class="step-dot">1</span>
          <div>
            <strong>M-Pesa Prompt Sent</strong>
            <small id="step-stk-sub">Waiting for PIN confirmation</small>
          </div>
        </li>
        <li class="step" id="step-paid">
          <span class="step-dot">2</span>
          <div>
            <strong>Payment Confirmed</strong>
            <small id="step-paid-sub">Waiting for M-Pesa confirmation</small>
          </div>
        </li>
        <li class="step" id="step-active">
          <span class="step-dot">3</span>
          <div>
            <strong>Internet Connected</strong>
            <small id="step-active-sub">Activating your device on the hotspot</small>
          </div>
        </li>
      </ol>

      <div class="status-actions">
        <button type="button" class="btn btn-primary btn-full" id="status-retry-btn" hidden>Try Again</button>
        <button type="button" class="btn btn-secondary btn-full" id="status-reset-btn" hidden>Back to Packages</button>
      </div>
    </section>

    <form id="mikrotik-login-form" method="post" hidden>
      <input type="hidden" name="username" id="mt-username">
      <input type="hidden" name="password" id="mt-password">
      <input type="hidden" name="dst" id="mt-dst">
      <input type="hidden" name="popup" value="true">
    </form>

    <footer class="portal-footer">
      ${supportMarkup}
      <div class="footer-meta">
        <span>${brandName}</span>
        <span aria-hidden="true">&middot;</span>
        <span>Secured by M-Pesa</span>
      </div>
    </footer>
  </main>

  <script src="/socket.io/socket.io.min.js" defer></script>
  <script src="/portal/portal.js" defer></script>
</body>
</html>`.replace(/\s{2,}/g, ' ').replace(/>\s+</g, '><').trim();
}
