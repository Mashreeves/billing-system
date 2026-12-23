import { config } from '../config/index.js';
import { logger } from '../lib/logger.js';
import { createMikrotikRouter } from './drivers/mikrotik.router.js';
import { createMockRouter } from './drivers/mock.router.js';

/**
 * Router service factory selected by ROUTER_DRIVER ("mock" | "mikrotik").
 * Keeps all business logic decoupled from hardware-specific RouterOS commands.
 */
export function createRouterService({
  driver = config.routerDriver,
  routerConfig = config.router,
  log = logger,
} = {}) {
  if (driver === 'mock') {
    return createMockRouter({ log });
  }

  if (driver === 'mikrotik') {
    return createMikrotikRouter({ routerConfig, log });
  }

  throw new Error(`Unsupported ROUTER_DRIVER: "${driver}". Expected "mock" or "mikrotik".`);
}

export const routerService = createRouterService();
export default routerService;
