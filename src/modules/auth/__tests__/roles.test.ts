import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { requireRole } from '../auth.middleware.js';
import { errorHandler } from '../../../lib/http/errorHandler.js';
import type { Role } from '../../users/users.model.js';

const appWith = (role?: Role) => {
  const app = express();
  app.use((req, _res, next) => {
    if (role) req.auth = { userId: 'u', businessId: 'b', role, sessionToken: 't' };
    next();
  });
  app.get('/solo-owner', requireRole('owner'), (_req, res) => {
    res.json({ ok: true });
  });
  app.use(errorHandler);
  return app;
};

describe('requireRole', () => {
  it('permite al rol indicado y niega a los demás con 403', async () => {
    expect((await request(appWith('owner')).get('/solo-owner')).status).toBe(200);
    const res = await request(appWith('reviewer')).get('/solo-owner');
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
    expect((await request(appWith()).get('/solo-owner')).status).toBe(403);
  });
});
