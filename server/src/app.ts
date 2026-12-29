import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type Express } from 'express';
import helmet from 'helmet';
import type { AppConfig } from './config/environment';
import { createAnswerController } from './controllers/answer.controller';
import { createErrorHandler, notFoundHandler, requestContext } from './middleware/error-handler';
import { createCors, createOriginGuard } from './middleware/origin-guard';
import { createRateLimiter } from './middleware/rate-limiter';
import { createAnswerRoutes } from './routes/answer.routes';
import type { AiProvider } from './services/ai/provider';
import { AiRouter } from './services/ai-router.service';
import { CacheService } from './services/cache.service';
import { FeedbackService } from './services/feedback.service';
import { GeminiService } from './services/gemini.service';
import { AnthropicService } from './services/anthropic.service';
import { OpenRouterService, XaiService } from './services/openrouter.service';
import { GroqService } from './services/groq.service';
import { type CachedAnswer, QuestionService } from './services/question.service';
import { type CachedScreen, ScreenService, type WebSearcher } from './services/screen.service';
import { type Logger, createLogger } from './utils/logger';

const here = dirname(fileURLToPath(import.meta.url));
/** Racine du monorepo (identique depuis src/ et dist/). */
export const REPO_ROOT = resolve(here, '..', '..');

export interface AppDeps {
  config: AppConfig;
  logger?: Logger;
  /** Fournisseurs injectables (tests). Par défaut : Groq et Gemini selon AI_PROVIDERS. */
  providers?: AiProvider[];
  /**
   * Recherche web de secours (tests). undefined => instance Gemini par défaut
   * si AI_WEB_SEARCH et GEMINI_API_KEY ; null => désactivée.
   */
  searcher?: WebSearcher | null;
  /** Fichier JSONL des signalements ; null pour ne rien écrire sur disque. */
  feedbackFile?: string | null;
}

export interface AppInstance {
  app: Express;
  router: AiRouter;
  questions: QuestionService;
  screens: ScreenService;
  cache: CacheService<CachedAnswer>;
  feedback: FeedbackService;
}

/** Instancie les fournisseurs dans l'ordre de priorité configuré. */
export function createProviders(config: AppConfig): AiProvider[] {
  return config.providers.order.map((name): AiProvider => {
    switch (name) {
      case 'groq':
        return new GroqService({ apiKey: config.providers.groq.apiKey, model: config.providers.groq.model });
      case 'anthropic':
        return new AnthropicService({ apiKey: config.providers.anthropic.apiKey, model: config.providers.anthropic.model });
      case 'xai':
        return new XaiService({ apiKey: config.providers.xai.apiKey, model: config.providers.xai.model });
      case 'openrouter':
        return new OpenRouterService({
          apiKey: config.providers.openrouter.apiKey,
          model: config.providers.openrouter.model,
          reasoning: config.providers.openrouter.reasoning,
        });
      default:
        return new GeminiService({
          apiKey: config.providers.gemini.apiKey,
          model: config.providers.gemini.model,
          thinkingBudget: config.providers.gemini.thinkingBudget,
        });
    }
  });
}

export function createApp(deps: AppDeps): AppInstance {
  const { config } = deps;
  const logger = deps.logger ?? createLogger(config.logLevel);
  const providers = deps.providers ?? createProviders(config);

  const router = new AiRouter(providers, config.ai, logger);
  const cache = new CacheService<CachedAnswer>(config.cache.maxEntries, config.cache.ttlMs);
  const questions = new QuestionService(router, cache, logger, {
    consensus: config.ai.consensus === true,
    timeoutMs: config.ai.timeoutMs,
  });
  const searcher =
    deps.searcher !== undefined
      ? deps.searcher
      : config.ai.webSearch && config.providers.gemini.apiKey
        ? new GeminiService({
            apiKey: config.providers.gemini.apiKey,
            model: config.providers.gemini.model,
            thinkingBudget: config.providers.gemini.thinkingBudget,
          })
        : null;
  const screens = new ScreenService(router, new CacheService<CachedScreen>(100, config.cache.ttlMs), logger, searcher);
  const feedback = new FeedbackService(
    deps.feedbackFile === undefined ? resolve(REPO_ROOT, 'server', 'data', 'feedback.jsonl') : deps.feedbackFile,
  );
  const controller = createAnswerController({ config, router, questions, screens, feedback, startedAt: Date.now() });

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', false);

  app.use(requestContext(logger));
  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: 'same-origin' },
    }),
  );

  const policy = {
    allowedOrigins: config.security.allowedOrigins,
    allowNoOrigin: config.security.allowNoOrigin,
  };

  const api = express.Router();
  api.use(createCors(policy));
  api.use(createOriginGuard(policy));
  // 3 Mo : une question peut contenir quelques images (≈ 50 à 150 ko chacune en base64)
  // ou une capture d'écran du téléphone (≈ 150 à 400 ko en base64).
  api.use(express.json({ limit: '3mb', strict: true, type: 'application/json' }));
  api.use(createAnswerRoutes(controller, createRateLimiter(config.security.rateLimit)));
  app.use('/api/v1', api);

  if (config.serveDemo) {
    // Page de démonstration pour tester l'extension sans site tiers.
    // demo/cadre.html intègre le quiz depuis l'autre nom d'hôte local
    // (localhost ↔ 127.0.0.1) : la démo seule accepte d'être affichée dans une
    // iframe de ces deux origines. L'API garde la protection par défaut.
    const LOCAL_ORIGINS = "'self' http://localhost:* http://127.0.0.1:*";
    app.use('/demo', (_req, res, next) => {
      res.removeHeader('X-Frame-Options');
      const csp = res.getHeader('Content-Security-Policy');
      if (typeof csp === 'string') {
        res.setHeader(
          'Content-Security-Policy',
          `${csp.replace(/frame-ancestors [^;]*/, `frame-ancestors ${LOCAL_ORIGINS}`)};frame-src ${LOCAL_ORIGINS}`,
        );
      }
      next();
    });
    app.use('/demo', express.static(resolve(REPO_ROOT, 'demo'), { index: 'index.html', maxAge: 0 }));
    app.get('/', (_req, res) => res.redirect('/demo/'));
  }

  app.use(notFoundHandler);
  app.use(createErrorHandler(logger));

  return { app, router, questions, screens, cache, feedback };
}
