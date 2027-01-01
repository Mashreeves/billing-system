import { Router } from 'express';
import { createPackagesController } from '../controllers/packages.controller.js';
import { catalogReadRateLimiter } from '../middleware/rateLimit.js';
import { validate } from '../middleware/validate.js';
import { listPackagesQuerySchema } from '../validators/packages.validator.js';

export function createPackagesRouter(packagesService) {
  const router = Router();
  const controller = createPackagesController(packagesService);

  router.get(
    '/',
    catalogReadRateLimiter,
    validate({ query: listPackagesQuerySchema }),
    controller.listPackages,
  );

  return router;
}
