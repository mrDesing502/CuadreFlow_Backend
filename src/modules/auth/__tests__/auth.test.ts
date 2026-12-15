import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setupTestApp, sessionCookie, TEST_ORIGIN, type TestContext } from '../../../../test/helpers.js';
import { usersService } from '../../users/users.service.js';
import { UserModel } from '../../users/users.model.js';
import { ActivityModel } from '../../activity/activity.model.js';

const PASSWORD = 'contrasena-de-prueba-123';
let ctx: TestContext;
let owner: Awaited<ReturnType<typeof usersService.createUser>>;

beforeAll(async () => {
  ctx = await setupTestApp({ LOGIN_RATE_LIMIT_MAX: '50' });
  owner = await usersService.createUser({ email: 'Duena@Ejemplo.com', name: 'Dueña', role: 'owner', password: PASSWORD });
  await usersService.createUser({
    businessId: owner.businessId,
    email: 'contador@ejemplo.com',
    name: 'Contador',
    role: 'reviewer',
    password: PASSWORD,
  });
});
afterAll(async () => {
  await ctx.close();
});

const login = (email: string, password = PASSWORD) =>
  request(ctx.app).post('/api/v1/auth/login').send({ email, password });

describe('POST /api/v1/auth/login', () => {
  it('con credenciales válidas devuelve el usuario y una cookie segura', async () => {
    const res = await login('duena@ejemplo.com');
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      id: owner.id,
      businessId: owner.businessId,
      email: 'duena@ejemplo.com',
      name: 'Dueña',
      role: 'owner',
    });
    expect(JSON.stringify(res.body)).not.toContain('passwordHash');
    const cookie = String(res.headers['set-cookie']);
    expect(cookie).toMatch(/^__Host-cf_sid=[\w-]{43};/);
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('Secure');
    expect(cookie).toContain('SameSite=Strict');
    expect(cookie).toContain('Path=/');
  });

  it('contraseña incorrecta y email inexistente dan el mismo 401 genérico', async () => {
    const wrong = await login('duena@ejemplo.com', 'otra-contrasena');
    const missing = await login('nadie@ejemplo.com');
    for (const res of [wrong, missing]) {
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('UNAUTHORIZED');
      expect(res.headers['set-cookie']).toBeUndefined();
    }
    expect(wrong.body.error.message).toBe(missing.body.error.message);
  });

  it('rechaza campos extra y operadores Mongo en el body (zod strict)', async () => {
    const extra = await request(ctx.app)
      .post('/api/v1/auth/login')
      .send({ email: 'duena@ejemplo.com', password: PASSWORD, role: 'owner' });
    expect(extra.status).toBe(400);
    expect(extra.body.error.code).toBe('VALIDATION_ERROR');
    const nosql = await request(ctx.app)
      .post('/api/v1/auth/login')
      .send({ email: { $ne: null }, password: { $ne: null } });
    expect(nosql.status).toBe(400);
  });

  it('JSON mal formado → 400 y body demasiado grande → 413', async () => {
    const bad = await request(ctx.app).post('/api/v1/auth/login').set('Content-Type', 'application/json').send('{"x":');
    expect(bad.status).toBe(400);
    const big = await request(ctx.app)
      .post('/api/v1/auth/login')
      .send({ email: 'a@b.com', password: 'x'.repeat(200_000) });
    expect(big.status).toBe(413);
    expect(big.body.error.code).toBe('PAYLOAD_TOO_LARGE');
  });

  it('rechaza peticiones que mutan desde un origen fuera de la lista blanca', async () => {
    const res = await login('duena@ejemplo.com').set('Origin', 'https://evil.example');
    expect(res.status).toBe(403);
    const ok = await login('duena@ejemplo.com').set('Origin', TEST_ORIGIN);
    expect(ok.status).toBe(200);
  });

  it('registra el login en activity', async () => {
    const count = await ActivityModel.countDocuments({ action: 'auth.login', userId: owner.id });
    expect(count).toBeGreaterThan(0);
  });
});

describe('rutas protegidas (deny-by-default)', () => {
  it('sin cookie → 401 en /me y en cualquier ruta de /api/v1, exista o no', async () => {
    for (const path of ['/api/v1/auth/me', '/api/v1/imports', '/api/v1/cualquier/cosa']) {
      const res = await request(ctx.app).get(path);
      expect(res.status, path).toBe(401);
      expect(res.body.error.code).toBe('UNAUTHORIZED');
    }
  });

  it('cookie inventada → 401', async () => {
    const res = await request(ctx.app).get('/api/v1/auth/me').set('Cookie', `__Host-cf_sid=${'a'.repeat(43)}`);
    expect(res.status).toBe(401);
  });

  it('con sesión válida → /me 200 y ruta inexistente 404', async () => {
    const cookie = sessionCookie((await login('contador@ejemplo.com')).headers['set-cookie']);
    const me = await request(ctx.app).get('/api/v1/auth/me').set('Cookie', cookie);
    expect(me.status).toBe(200);
    expect(me.body.data).toMatchObject({ email: 'contador@ejemplo.com', role: 'reviewer' });
    const missing = await request(ctx.app).get('/api/v1/no-existe').set('Cookie', cookie);
    expect(missing.status).toBe(404);
  });

  it('logout invalida la sesión en el servidor y lo registra', async () => {
    const cookie = sessionCookie((await login('duena@ejemplo.com')).headers['set-cookie']);
    const out = await request(ctx.app).post('/api/v1/auth/logout').set('Cookie', cookie);
    expect(out.status).toBe(204);
    expect(String(out.headers['set-cookie'])).toMatch(/__Host-cf_sid=;/);
    const after = await request(ctx.app).get('/api/v1/auth/me').set('Cookie', cookie);
    expect(after.status).toBe(401);
    expect(await ActivityModel.countDocuments({ action: 'auth.logout', userId: owner.id })).toBe(1);
  });

  it('un usuario desactivado pierde el acceso con su sesión abierta', async () => {
    const cookie = sessionCookie((await login('contador@ejemplo.com')).headers['set-cookie']);
    await UserModel.updateOne({ email: 'contador@ejemplo.com' }, { $set: { active: false } });
    const res = await request(ctx.app).get('/api/v1/auth/me').set('Cookie', cookie);
    expect(res.status).toBe(401);
    expect((await login('contador@ejemplo.com')).status).toBe(401);
    await UserModel.updateOne({ email: 'contador@ejemplo.com' }, { $set: { active: true } });
  });

  it('en Redis solo se guarda el hash del token, no el token', async () => {
    const cookie = sessionCookie((await login('duena@ejemplo.com')).headers['set-cookie']);
    const token = cookie.split('=')[1] ?? '';
    const keys = await ctx.redis.keys('cf:sess:*');
    expect(keys.length).toBeGreaterThan(0);
    expect(keys.some((k) => k.includes(token))).toBe(false);
  });
});

describe('rate limit de login (Redis)', () => {
  it('responde 429 RATE_LIMITED al superar el límite', async () => {
    const limited = await setupTestApp({ LOGIN_RATE_LIMIT_MAX: '2' });
    await usersService.createUser({ email: 'rl@ejemplo.com', name: 'RL', role: 'owner', password: PASSWORD });
    const send = () => request(limited.app).post('/api/v1/auth/login').send({ email: 'rl@ejemplo.com', password: 'x' });
    expect((await send()).status).toBe(401);
    expect((await send()).status).toBe(401);
    const third = await send();
    expect(third.status).toBe(429);
    expect(third.body.error.code).toBe('RATE_LIMITED');
    await limited.redis.quit();
  });
});
