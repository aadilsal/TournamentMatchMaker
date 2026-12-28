import { Router } from 'express';
import {
  metaCurrentMatchQuerySchema,
  metaMatchIdParamSchema,
  metaPlayerCardQuerySchema,
  metaSoloTargetSchema,
  metaInningsActionSchema,
  metaStartInningsSchema,
  metaBallsSchema,
  metaSubmitScoreSchema,
  metaVerifyLinkCodeSchema,
} from '@vr-tournament/shared';
import type { Pool } from 'pg';
import type { Env } from '../../config/env.js';
import type { RedisClient } from '../../lib/redis.js';
import { metaApiKey } from '../../middleware/metaAuth.js';
import { scopedRateLimit, metaPollRateLimit, metaVerifyRateLimit } from '../../middleware/rateLimit.js';
import { authenticate } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { sendSuccess } from '../../lib/response.js';
import { MetaIntegrationService } from './meta.service.js';
import { MetaLinkService } from './meta-link.service.js';

export function createMetaIntegrationRouter(pool: Pool, redis: RedisClient, env: Env): Router {
  const router = Router();
  const service = new MetaIntegrationService(pool, redis, env);
  const linkService = new MetaLinkService(pool, redis, env);

  // 1. Web App Endpoint: Generate a new 4-digit code (Requires web login session)
  // A rate limit is applied here rather than inherited: this router is mounted
  // ahead of the v1 publicRateLimit so VR polling isn't capped by the IP bucket.
  router.get('/link-code', scopedRateLimit(env, 'meta-link'), authenticate(env), async (req, res, next) => {
    try {
      const data = await linkService.generateLinkCode(req.user!.sub);
      sendSuccess(res, data);
    } catch (err) {
      next(err);
    }
  });

  // 2. VR Headset Endpoints (Requires Meta API Key)
  const metaApiRouter = Router();
  metaApiRouter.use(metaApiKey(env));

  metaApiRouter.post(
    '/identity/verify-link-code',
    metaVerifyRateLimit(env),
    validate(metaVerifyLinkCodeSchema),
    async (req, res, next) => {
      try {
        const { code } = req.body as { code: string };
        const data = await linkService.verifyLinkCode(code);
        // The card is a bonus; a failure here must not fail the link itself.
        const player = await service.getPlayerCard(data.userId).catch((err) => {
          console.error('Player card failed after link:', err);
          return null;
        });
        sendSuccess(res, { ...data, player });
      } catch (err) {
        next(err);
      }
    }
  );

  metaApiRouter.get(
    '/matches/current',
    metaPollRateLimit(env),
    validate(metaCurrentMatchQuerySchema, 'query'),
    async (req, res, next) => {
      try {
        const { userId, tournamentId, explicitStart, matchId } = req.query as { userId: string; tournamentId?: string; explicitStart?: string; matchId?: string };
        const data = await service.getCurrentMatch(userId, tournamentId ?? null, explicitStart === 'true', matchId ?? null);
        sendSuccess(res, data);
      } catch (err) {
        next(err);
      }
    }
  );

  metaApiRouter.get(
    '/players/profile',
    metaPollRateLimit(env),
    validate(metaPlayerCardQuerySchema, 'query'),
    async (req, res, next) => {
      try {
        const { userId, timeZone } = req.query as { userId: string; timeZone?: string };
        sendSuccess(res, await service.getPlayerCard(userId, timeZone));
      } catch (err) {
        next(err);
      }
    }
  );

  metaApiRouter.get('/tournaments/live', metaPollRateLimit(env), async (_req, res, next) => {
    try {
      sendSuccess(res, await service.listLiveTournaments());
    } catch (err) {
      next(err);
    }
  });

  metaApiRouter.post(
    '/matches/:id/scores',
    metaPollRateLimit(env),
    validate(metaMatchIdParamSchema, 'params'),
    validate(metaSubmitScoreSchema),
    async (req, res, next) => {
      try {
        const match = await service.submitScore(req.params.id as string, req.body);
        sendSuccess(res, match);
      } catch (err) {
        next(err);
      }
    }
  );

  metaApiRouter.post(
    '/matches/:id/start',
    metaPollRateLimit(env),
    validate(metaMatchIdParamSchema, 'params'),
    validate(metaStartInningsSchema),
    async (req, res, next) => {
      try {
        sendSuccess(res, await service.startInnings(req.params.id as string, req.body.userId, req.body.resume));
      } catch (err) {
        next(err);
      }
    }
  );

  metaApiRouter.post(
    '/matches/:id/heartbeat',
    metaPollRateLimit(env),
    validate(metaMatchIdParamSchema, 'params'),
    validate(metaInningsActionSchema),
    async (req, res, next) => {
      try {
        sendSuccess(res, await service.heartbeat(req.params.id as string, req.body.userId));
      } catch (err) {
        next(err);
      }
    }
  );

  metaApiRouter.post(
    '/matches/:id/balls',
    metaPollRateLimit(env),
    validate(metaMatchIdParamSchema, 'params'),
    validate(metaBallsSchema),
    async (req, res, next) => {
      try {
        sendSuccess(res, await service.recordBalls(req.params.id as string, req.body));
      } catch (err) {
        next(err);
      }
    }
  );

  metaApiRouter.post('/solo-target', metaPollRateLimit(env), validate(metaSoloTargetSchema), async (req, res, next) => {
    try {
      const result = await service.submitSoloTarget(req.body);
      sendSuccess(res, result, undefined, 201);
    } catch (err) {
      next(err);
    }
  });

  router.use('/', metaApiRouter);

  return router;
}
