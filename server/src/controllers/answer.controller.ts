import type { Request, Response } from 'express';
import type { HealthResponse, PublicConfig } from '@quickanswer/shared';
import type { AppConfig } from '../config/environment';
import type { AiRouter } from '../services/ai-router.service';
import type { FeedbackService } from '../services/feedback.service';
import type { QuestionService } from '../services/question.service';
import type { ScreenService } from '../services/screen.service';
import { AnswerRequestSchema, FeedbackRequestSchema, ScreenRequestSchema } from '../validators/answer.schema';

export interface ControllerDeps {
  config: AppConfig;
  router: AiRouter;
  questions: QuestionService;
  screens: ScreenService;
  feedback: FeedbackService;
  startedAt: number;
}

export function createAnswerController({ config, router, questions, screens, feedback, startedAt }: ControllerDeps) {
  return {
    /** POST /api/v1/answer */
    async answer(req: Request, res: Response) {
      const body = AnswerRequestSchema.parse(req.body);

      // Si le client abandonne (requête obsolète annulée par l'extension), on annule l'appel IA.
      const controller = new AbortController();
      res.on('close', () => {
        if (!res.writableFinished) controller.abort();
      });

      const result = await questions.answer(body, controller.signal);
      res.setHeader('Cache-Control', 'no-store');
      res.json(result);
    },

    /** POST /api/v1/screen — capture de l'écran projeté (mode téléphone). */
    async screen(req: Request, res: Response) {
      const body = ScreenRequestSchema.parse(req.body);
      const controller = new AbortController();
      res.on('close', () => {
        if (!res.writableFinished) controller.abort();
      });
      const result = await screens.analyze(body, controller.signal);
      res.setHeader('Cache-Control', 'no-store');
      res.json(result);
    },

    /** GET /api/v1/health */
    health(_req: Request, res: Response) {
      const providers = router.health();
      const configured = providers.filter((p) => p.configured);
      const available = configured.filter((p) => p.available);
      const status: HealthResponse['status'] =
        available.length === 0 ? 'down' : available.length < configured.length ? 'degraded' : 'ok';
      const body: HealthResponse = {
        status,
        version: config.version,
        uptimeSec: Math.round((Date.now() - startedAt) / 1000),
        providers,
      };
      res.setHeader('Cache-Control', 'no-store');
      res.status(status === 'down' ? 503 : 200).json(body);
    },

    /** GET /api/v1/config — aucune information sensible (jamais de clé). */
    config(_req: Request, res: Response) {
      const body: PublicConfig = {
        version: config.version,
        providers: router.health().map((p) => ({ name: p.name, model: p.model, configured: p.configured })),
        providerOrder: config.providers.order,
        limits: { ...config.limits },
        timeoutMs: config.ai.timeoutMs,
      };
      res.json(body);
    },

    /** POST /api/v1/feedback */
    async feedback(req: Request, res: Response) {
      const body = FeedbackRequestSchema.parse(req.body);
      await feedback.record(body);
      res.status(202).json({ ok: true });
    },
  };
}
