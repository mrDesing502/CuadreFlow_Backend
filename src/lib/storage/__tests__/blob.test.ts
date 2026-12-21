import { access, readFile } from 'node:fs/promises';
import { text } from 'node:stream/consumers';
import { BlobNotFoundError, del, get, head, list, put } from '@vercel/blob';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BlobStorage } from '../blob.js';

vi.mock('@vercel/blob', () => ({
  put: vi.fn(),
  get: vi.fn(),
  head: vi.fn(),
  del: vi.fn(),
  list: vi.fn(),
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
