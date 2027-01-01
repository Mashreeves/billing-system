import { Router } from 'express';
import { createHealthController } from '../controllers/health.controller.js';

export function createHealthRouter(healthDeps) {
  const router = Router();
  const controller = createHealthController(healthDeps);

  router.get('/live', controller.getLiveness);
  router.get('/ready', controller.getHealth);
  router.get('/', controller.getHealth);

  return router;
}
