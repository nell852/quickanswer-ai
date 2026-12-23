import { Router, type RequestHandler } from 'express';
import type { createAnswerController } from '../controllers/answer.controller';

export function createAnswerRoutes(
  controller: ReturnType<typeof createAnswerController>,
  limiter: RequestHandler,
): Router {
  const router = Router();
  router.post('/answer', limiter, controller.answer);
  router.post('/screen', limiter, controller.screen);
  router.post('/feedback', limiter, controller.feedback);
  router.get('/health', controller.health);
  router.get('/config', controller.config);
  return router;
}
