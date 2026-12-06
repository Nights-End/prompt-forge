import { Router } from 'express';
import { emptyTrash, getTrashStats } from '../trash.js';

export function createTrashRouter(uploadsDir: string): Router {
  const router = Router();

  router.get('/', (_req, res) => {
    res.json(getTrashStats(uploadsDir));
  });

  router.delete('/', (_req, res) => {
    res.json(emptyTrash(uploadsDir));
  });

  return router;
}
