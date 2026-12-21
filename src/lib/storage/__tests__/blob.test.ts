import { access, readFile } from 'node:fs/promises';
import { text } from 'node:stream/consumers';
import { BlobNotFoundError, del, get, getDownloadUrl, head, issueSignedToken, list, presignUrl, put } from '@vercel/blob';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BlobStorage } from '../blob.js';

vi.mock('@vercel/blob', () => ({
  put: vi.fn(),
  get: vi.fn(),
  head: vi.fn(),
  del: vi.fn(),
  list: vi.fn(),
  issueSignedToken: vi.fn(),
  presignUrl: vi.fn(),
  getDownloadUrl: vi.fn((u: string) => `${u}&download=1`),
  BlobNotFoundError: class extends Error {},
}));

const storage = new BlobStorage('uploads', 'token-de-prueba');

const found = (content: string) =>
  ({ statusCode: 200, stream: new Response(content).body, blob: { size: content.length } }) as unknown as Awaited<ReturnType<typeof get>>;

beforeEach(() => {
  vi.resetAllMocks();
});

describe('BlobStorage (SDK simulado)', () => {
  it('put: privado, sin sufijo aleatorio y bajo el prefijo', async () => {
    const body = Buffer.from('x');
    await storage.put('abc', body, { contentType: 'text/csv' });
    expect(put).toHaveBeenCalledWith('uploads/abc', body, {
      access: 'private',
      token: 'token-de-prueba',
      addRandomSuffix: false,
      allowOverwrite: true,
      contentType: 'text/csv',
    });
  });

  it('open devuelve stream y tamaño, o null si no existe', async () => {
    vi.mocked(get).mockResolvedValueOnce(found('hola')).mockResolvedValueOnce(null);
    const res = await storage.open('abc');
    expect(res?.size).toBe(4);
    expect(res && (await text(res.stream))).toBe('hola');
    expect(await storage.open('abc')).toBeNull();
    expect(get).toHaveBeenCalledWith('uploads/abc', { access: 'private', token: 'token-de-prueba', useCache: false });
  });

  it('localCopy descarga a un temporal que release borra; si no existe, ENOENT', async () => {
    vi.mocked(get).mockResolvedValueOnce(found('a,b')).mockResolvedValueOnce(null);
    const copy = await storage.localCopy('abc');
    expect(await readFile(copy.path, 'utf8')).toBe('a,b');
    await copy.release();
    await expect(access(copy.path)).rejects.toThrow();
    await expect(storage.localCopy('abc')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('delete informa si existía', async () => {
    vi.mocked(head)
      .mockResolvedValueOnce({} as Awaited<ReturnType<typeof head>>)
      .mockRejectedValueOnce(new BlobNotFoundError());
    expect(await storage.delete('abc')).toBe(true);
    expect(await storage.delete('abc')).toBe(false);
    expect(del).toHaveBeenCalledTimes(1);
    expect(del).toHaveBeenCalledWith('uploads/abc', { token: 'token-de-prueba' });
  });

  it('signedUrl: enlace de solo lectura, con caducidad y limitado al objeto; null si no existe', async () => {
    vi.useFakeTimers({ now: 1000 });
    const signed = { delegationToken: 'd', clientSigningToken: 'c', validUntil: 61_000 };
    vi.mocked(head)
      .mockResolvedValueOnce({} as Awaited<ReturnType<typeof head>>)
      .mockRejectedValueOnce(new BlobNotFoundError());
    vi.mocked(issueSignedToken).mockResolvedValue(signed);
    vi.mocked(presignUrl).mockResolvedValue({ presignedUrl: 'https://s.private.blob/uploads/abc?firma=1' });
    vi.mocked(getDownloadUrl).mockImplementation((u) => `${u}&download=1`);
    expect(await storage.signedUrl('abc', 60)).toBe('https://s.private.blob/uploads/abc?firma=1&download=1');
    expect(issueSignedToken).toHaveBeenCalledWith({
      pathname: 'uploads/abc',
      operations: ['get'],
      validUntil: 61_000,
      token: 'token-de-prueba',
    });
    expect(presignUrl).toHaveBeenCalledWith(signed, {
      operation: 'get',
      pathname: 'uploads/abc',
      validUntil: 61_000,
      access: 'private',
      useCache: false,
    });
    expect(await storage.signedUrl('abc', 60)).toBeNull();
    expect(issueSignedToken).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it('list recorre las páginas y quita el prefijo', async () => {
    const page = (name: string, hasMore: boolean) =>
      ({ blobs: [{ pathname: `uploads/${name}`, uploadedAt: new Date(1000) }], hasMore, cursor: 'c1' }) as unknown as Awaited<
        ReturnType<typeof list>
      >;
    vi.mocked(list).mockResolvedValueOnce(page('a', true)).mockResolvedValueOnce(page('b', false));
    expect(await storage.list()).toEqual([
      { key: 'a', mtimeMs: 1000 },
      { key: 'b', mtimeMs: 1000 },
    ]);
    expect(list).toHaveBeenLastCalledWith({ prefix: 'uploads/', token: 'token-de-prueba', cursor: 'c1' });
  });

  it('rechaza claves que se salen del prefijo sin llamar al SDK', async () => {
    await expect(storage.put('../exports/x', Buffer.from('x'))).rejects.toThrow('no válida');
    await expect(storage.open('a/b')).rejects.toThrow('no válida');
    expect(put).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
  });
});

describe('BlobStorage sin token (OIDC)', () => {
  it('no pasa `token` al SDK en ninguna operación', async () => {
    const oidc = new BlobStorage('uploads');
    vi.mocked(get).mockResolvedValue(null);
    vi.mocked(head).mockResolvedValue({} as Awaited<ReturnType<typeof head>>);
    vi.mocked(list).mockResolvedValue({ blobs: [], hasMore: false });
    vi.mocked(issueSignedToken).mockResolvedValue({ delegationToken: 'd', clientSigningToken: 'c', validUntil: 1 });
    vi.mocked(presignUrl).mockResolvedValue({ presignedUrl: 'https://s.private.blob/x?f=1' });
    await oidc.put('abc', Buffer.from('x'));
    await oidc.open('abc');
    await oidc.delete('abc');
    await oidc.list();
    await oidc.signedUrl('abc', 60);
    const calls = [put, get, head, del, list, issueSignedToken].flatMap((f) => vi.mocked(f).mock.calls as unknown[][]);
    expect(calls.length).toBeGreaterThanOrEqual(6);
    for (const args of calls) for (const a of args) expect(Object.keys(Object(a))).not.toContain('token');
  });
});
