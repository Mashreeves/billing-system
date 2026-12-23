// =============================================================================
// WiFi Billing System - PM2 Production Process Config
// Usage: pm2 start deploy/ecosystem.config.cjs --env production && pm2 save
// =============================================================================
// NOTE: Keep instances=1 unless a Redis Socket.IO adapter is configured and
// workers are split onto a separate process (ENABLE_WORKERS=false on web pods).
module.exports = {
  apps: [
    {
      name: 'wifi-billing',
      script: 'src/server.js',
      cwd: '/opt/wifi-billing',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      watch: false,
      max_memory_restart: '512M',
      kill_timeout: 12000,
      listen_timeout: 10000,
      exp_backoff_restart_delay: 2000,
      env_production: {
        NODE_ENV: 'production',
        HOST: '127.0.0.1',
        PORT: 3000,
      },
      out_file: '/var/log/wifi-billing/out.log',
      error_file: '/var/log/wifi-billing/error.log',
      merge_logs: true,
      time: false,
    },
  ],
};
