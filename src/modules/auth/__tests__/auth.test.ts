import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { pino } from 'pino';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../../app.js';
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

describe('sessionVersion: cambiar la contraseña cierra las sesiones abiertas', () => {
  const NUEVA = 'otra-contrasena-larga-456';
  const me = (cookie: string) => request(ctx.app).get('/api/v1/auth/me').set('Cookie', cookie);
  const redisKey = (cookie: string) =>
    `cf:sess:${createHash('sha256').update(cookie.split('=')[1] ?? '').digest('hex')}`;
  const setPassword = (args: string[], password: string) =>
    promisify(execFile)(process.execPath, ['--import', 'tsx', 'scripts/set-password.ts', ...args], {
      env: {
        PATH: process.env.PATH, // eslint-disable-line no-restricted-properties
        NODE_ENV: 'test',
        TRUST_PROXY: 'false',
        CORS_ORIGINS: TEST_ORIGIN,
        MONGO_URI: ctx.env.MONGO_URI,
        REDIS_URL: ctx.env.REDIS_URL,
        CF_NEW_PASSWORD: password,
      },
    });
  const newUser = (email: string) =>
    usersService.createUser({ businessId: owner.businessId, email, name: 'SV', role: 'reviewer', password: PASSWORD });

  it('si la versión del usuario no coincide → el mismo 401 que una sesión inválida, y la sesión se destruye', async () => {
    const user = await newUser('sv1@ejemplo.com');
    const cookie = sessionCookie((await login('sv1@ejemplo.com')).headers['set-cookie']);
    expect((await me(cookie)).status).toBe(200);
    await UserModel.updateOne({ _id: user.id }, { $inc: { sessionVersion: 1 } });
    const res = await me(cookie);
    const invalid = await me(`__Host-cf_sid=${'a'.repeat(43)}`);
    expect(res.status).toBe(401);
    expect({ ...res.body.error, requestId: '' }).toEqual({ ...invalid.body.error, requestId: '' });
    expect(await ctx.redis.exists(redisKey(cookie))).toBe(0);
    const again = sessionCookie((await login('sv1@ejemplo.com')).headers['set-cookie']);
    expect((await me(again)).status).toBe(200);
  });

  it('usuarios y sesiones anteriores sin el campo cuentan como versión 0', async () => {
    const user = await newUser('sv2@ejemplo.com');
    const _id = (await UserModel.findById(user.id).lean())?._id;
    await UserModel.collection.updateOne({ _id }, { $unset: { sessionVersion: '' } });
    const cookie = sessionCookie((await login('sv2@ejemplo.com')).headers['set-cookie']);
    const stored = JSON.parse((await ctx.redis.get(redisKey(cookie))) ?? '{}') as Record<string, unknown>;
    expect(stored.sv).toBe(0);
    delete stored.sv;
    await ctx.redis.set(redisKey(cookie), JSON.stringify(stored), 'EX', 600);
    expect((await me(cookie)).status).toBe(200);
    await UserModel.updateOne({ _id }, { $inc: { sessionVersion: 1 } });
    expect((await me(cookie)).status).toBe(401);
  });

  it('scripts/set-password.ts cambia la contraseña e invalida las sesiones', async () => {
    await newUser('sv3@ejemplo.com');
    const cookie = sessionCookie((await login('sv3@ejemplo.com')).headers['set-cookie']);
    const { stdout } = await setPassword(['--email', 'SV3@ejemplo.com'], NUEVA);
    expect(stdout).not.toContain(NUEVA);
    expect((await me(cookie)).status).toBe(401);
    expect((await login('sv3@ejemplo.com')).status).toBe(401);
    expect((await login('sv3@ejemplo.com', NUEVA)).status).toBe(200);
    expect(await UserModel.findOne({ email: 'sv3@ejemplo.com' }).lean()).toMatchObject({ sessionVersion: 1 });
  });

  it('scripts/set-password.ts falla con contraseña corta o usuario inexistente, sin cambiar nada', async () => {
    await expect(setPassword(['--email', 'duena@ejemplo.com'], 'corta')).rejects.toMatchObject({ code: 1 });
    await expect(setPassword(['--email', 'nadie@ejemplo.com'], NUEVA)).rejects.toMatchObject({ code: 1 });
    expect((await login('duena@ejemplo.com')).status).toBe(200);
  });
});

describe('límite de login por cuenta y registro de fallos', () => {
  const lines: string[] = [];
  const sha = (v: string) => createHash('sha256').update(v).digest('hex');
  let app: TestContext['app'];
  const send = (email: string, password = 'clave-equivocada') =>
    request(app).post('/api/v1/auth/login').send({ email, password });

  beforeAll(async () => {
    app = createApp({
      env: { ...ctx.env, LOGIN_RATE_LIMIT_MAX: 1000, LOGIN_ACCOUNT_RATE_LIMIT_MAX: 3 },
      logger: pino({ level: 'info' }, { write: (l: string) => void lines.push(l) }),
      redis: ctx.redis,
    });
    await usersService.createUser({ email: 'acct@ejemplo.com', name: 'A', role: 'owner', password: PASSWORD });
  });

  it('por defecto admite 20 fallos por ventana', () => {
    expect(ctx.env.LOGIN_ACCOUNT_RATE_LIMIT_MAX).toBe(20);
  });

  it('los logins correctos no consumen cupo', async () => {
    for (let i = 0; i < 6; i++) expect((await send('acct@ejemplo.com', PASSWORD)).status).toBe(200);
  });

  it('bloquea por cuenta (sin distinguir mayúsculas) igual exista o no, y no afecta a otras cuentas', async () => {
    const run = async (email: string) => {
      const out = [];
      for (const e of [email, email.toUpperCase(), email, email]) {
        const r = await send(e);
        out.push({ status: r.status, error: { ...r.body.error, requestId: '' }, headers: Object.keys(r.headers).sort() });
      }
      return out;
    };
    const real = await run('acct@ejemplo.com');
    const ghost = await run('fantasma@ejemplo.com');
    expect(real.map((r) => r.status)).toEqual([401, 401, 401, 429]);
    expect(real[3]?.error.code).toBe('RATE_LIMITED');
    expect(ghost).toEqual(real);
    expect((await send('acct@ejemplo.com', PASSWORD)).status).toBe(429);
    expect((await send('duena@ejemplo.com', PASSWORD)).status).toBe(200);
  });

  it('cada fallo se registra con IP y hash del correo, nunca el correo ni la contraseña', () => {
    const fails = lines.map((l) => JSON.parse(l)).filter((l) => l.msg === 'login fallido');
    const mine = fails.filter((l) => l.emailHash === sha('acct@ejemplo.com'));
    expect(mine.map((l) => l.code)).toEqual(['UNAUTHORIZED', 'UNAUTHORIZED', 'UNAUTHORIZED', 'RATE_LIMITED', 'RATE_LIMITED']);
    expect(fails.filter((l) => l.emailHash === sha('fantasma@ejemplo.com'))).toHaveLength(4);
    expect(fails.every((l) => typeof l.ip === 'string' && l.ip.length > 0)).toBe(true);
    const all = lines.join('').toLowerCase();
    for (const secret of ['acct@ejemplo.com', 'fantasma@ejemplo.com', 'clave-equivocada', PASSWORD]) {
      expect(all).not.toContain(secret);
    }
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
