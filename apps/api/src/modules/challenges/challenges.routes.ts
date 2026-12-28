import { Router, type Request, type Response, type NextFunction } from 'express';
import type { Pool } from 'pg';
import { z } from 'zod';
import { createChallengeSchema } from '@vr-tournament/shared';
import type { Env } from '../../config/env.js';
import { authenticate } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { sendSuccess } from '../../lib/response.js';
import { ChallengesService } from './challenges.service.js';

const idParams = z.object({ id: z.string().uuid() });

export function createChallengesRouter(pool: Pool, env: Env): Router {
  const router = Router();
  const service = new ChallengesService(pool, env);
  const handle =
    (work: (req: Request) => Promise<unknown>, status = 200) =>
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        sendSuccess(res, await work(req), {}, status);
      } catch (err) {
        next(err);
      }
    };
  const id = (req: Request) => req.params.id as string;

  router.use(authenticate(env));
  router.get('/', handle((req) => service.list(req.user!.sub)));
  router.post('/', validate(createChallengeSchema), handle((req) => service.create(req.user!.sub, req.body), 201));
  router.post('/:id/accept', validate(idParams, 'params'), handle((req) => service.accept(req.user!.sub, id(req))));
  router.post('/:id/decline', validate(idParams, 'params'), handle((req) => service.close(req.user!.sub, id(req), 'declined')));
  router.post('/:id/cancel', validate(idParams, 'params'), handle((req) => service.close(req.user!.sub, id(req), 'cancelled')));
  return router;
}
