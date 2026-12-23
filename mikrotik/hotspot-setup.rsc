# =============================================================================
# WiFi Billing System - MikroTik RouterOS Hotspot Setup Script (v6 & v7)
# =============================================================================
# Configures:
#   1. Least-privilege RouterOS API group + user restricted to billing server IP
#   2. Hotspot User Profiles enforcing bandwidth & device limits in hardware
#      (matches prisma/seed.js: pkg-1hr-5m, pkg-3hr-5m, pkg-1day-10m, pkg-1wk-10m)
#   3. Hotspot Server Profile login methods (http-chap, http-pap, mac-cookie)
#   4. Walled Garden rules allowing unauthenticated clients to reach ONLY the
#      captive portal & billing API before paying via M-Pesa
#
# Usage:
#   1. Edit the 6 configuration variables below before importing.
#   2. Upload this file to the MikroTik router (Files / SCP).
#   3. Run: /import file-name=hotspot-setup.rsc
# =============================================================================

# --- EDIT THESE VALUES FOR YOUR DEPLOYMENT ---
:local billingServerIp "192.168.88.10"
:local billingPortalHost "wifi.example.com"
:local billingPortalPort "3000"
:local apiUser "billing-api"
:local apiPassword "CHANGE_ME_STRONG_ROUTER_API_PASSWORD"
:local hotspotServerProfile "hsprof1"

:log info "wifi-billing: Starting MikroTik hotspot configuration..."

# =============================================================================
# 1. Least-Privilege RouterOS API User & Service Restriction
# =============================================================================
# Only read, write, api, and test are granted (no SSH, WinBox, FTP, policy, or reboot).
:if ([:len [/user/group find name="billing-api-group"]] = 0) do={
  /user/group add name="billing-api-group" policy=read,write,api,test,!local,!telnet,!ssh,!ftp,!reboot,!policy,!winbox,!password,!web,!sniff,!sensitive,!romon
} else={
  /user/group set [find name="billing-api-group"] policy=read,write,api,test,!local,!telnet,!ssh,!ftp,!reboot,!policy,!winbox,!password,!web,!sniff,!sensitive,!romon
}

:if ([:len [/user find name=$apiUser]] = 0) do={
  /user add name=$apiUser password=$apiPassword group="billing-api-group" comment="WiFi Billing Backend API"
} else={
  /user set [find name=$apiUser] password=$apiPassword group="billing-api-group" disabled=no
}

# Restrict RouterOS API access strictly to the billing server IP.
# For cloud-hosted backends over WAN, enable api-ssl (8729) with a TLS certificate
# and set MIKROTIK_TLS=true, MIKROTIK_PORT=8729 in .env, then disable plain api (8728).
/ip/service set api disabled=no port=8728 address=($billingServerIp . "/32")

# =============================================================================
# 2. Hotspot User Profiles (Router-Enforced Speeds & Shared Devices)
# =============================================================================
# Note: MikroTik rate-limit syntax is "rx/tx" from the router's perspective, which
# corresponds to "upload/download" for the WiFi client (e.g. "2M/5M" = 2 Mbps up / 5 Mbps down).
# Exact duration is also enforced per user via limit-uptime set by the billing backend.

:local ensureProfile do={
  :if ([:len [/ip/hotspot/user/profile find name=$name]] = 0) do={
    /ip/hotspot/user/profile add \
      name=$name \
      rate-limit=$rateLimit \
      shared-users=$sharedUsers \
      idle-timeout=$idleTimeout \
      keepalive-timeout=2m \
      status-autorefresh=1m \
      add-mac-cookie=yes \
      mac-cookie-timeout=$cookieTimeout \
      comment=$comment
  } else={
    /ip/hotspot/user/profile set [find name=$name] \
      rate-limit=$rateLimit \
      shared-users=$sharedUsers \
      idle-timeout=$idleTimeout \
      keepalive-timeout=2m \
      status-autorefresh=1m \
      add-mac-cookie=yes \
      mac-cookie-timeout=$cookieTimeout \
      comment=$comment
  }
}

$ensureProfile name="pkg-1hr-5m"   rateLimit="2M/5M"  sharedUsers=1 idleTimeout="15m" cookieTimeout="1h" comment="1 Hour Express (KES 10)"
$ensureProfile name="pkg-3hr-5m"   rateLimit="2M/5M"  sharedUsers=1 idleTimeout="15m" cookieTimeout="3h" comment="3 Hours Quick Pass (KES 25)"
$ensureProfile name="pkg-1day-10m" rateLimit="5M/10M" sharedUsers=1 idleTimeout="30m" cookieTimeout="1d" comment="24 Hour Pass (KES 50)"
$ensureProfile name="pkg-1wk-10m"  rateLimit="5M/10M" sharedUsers=2 idleTimeout="30m" cookieTimeout="7d" comment="7 Day Weekly (KES 250)"

# =============================================================================
# 3. Hotspot Server Profile Login Methods
# =============================================================================
:if ([:len [/ip/hotspot/profile find name=$hotspotServerProfile]] > 0) do={
  /ip/hotspot/profile set [find name=$hotspotServerProfile] \
    login-by=http-chap,http-pap,mac-cookie \
    use-radius=no
} else={
  :log warning ("wifi-billing: Hotspot profile '" . $hotspotServerProfile . "' not found. Update login-by manually after running /ip/hotspot/setup.")
}

# =============================================================================
# 4. Walled Garden (Pre-Auth Access ONLY to Billing Portal & API)
# =============================================================================
# Remove previous managed rules to keep imports idempotent.
/ip/hotspot/walled-garden/ip remove [find comment~"^wifi-billing:"]
/ip/hotspot/walled-garden remove [find comment~"^wifi-billing:"]

# Allow unauthenticated hotspot clients to reach the billing server IP (HTTP/HTTPS + custom dev port)
/ip/hotspot/walled-garden/ip add action=accept dst-address=$billingServerIp protocol=tcp dst-port=80 comment="wifi-billing: portal HTTP"
/ip/hotspot/walled-garden/ip add action=accept dst-address=$billingServerIp protocol=tcp dst-port=443 comment="wifi-billing: portal HTTPS"
:if ($billingPortalPort != "80" && $billingPortalPort != "443") do={
  /ip/hotspot/walled-garden/ip add action=accept dst-address=$billingServerIp protocol=tcp dst-port=$billingPortalPort comment="wifi-billing: portal app port"
}

# Allow hostname-based captive portal redirect (if using DNS / reverse proxy)
:if ([:len $billingPortalHost] > 0) do={
  /ip/hotspot/walled-garden add action=accept dst-host=$billingPortalHost comment="wifi-billing: portal hostname"
}

:log info "wifi-billing: MikroTik hotspot configuration completed successfully."
