import { Router } from 'express';
import { createHealthController } from '../controllers/health.controller.js';

export function createHealthRouter(healthDeps) {
  const router = Router();
  const controller = createHealthController(healthDeps);

  router.get('/', controller.getHealth);

  return router;
}
