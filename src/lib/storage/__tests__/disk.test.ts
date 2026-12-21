import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { text } from 'node:stream/consumers';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DiskStorage } from '../disk.js';

let root: string;
let dir: string;
let storage: DiskStorage;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'cf-storage-'));
  dir = join(root, 'data');
  storage = new DiskStorage(dir);
  await storage.ensure();
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('DiskStorage', () => {
  it('guarda Buffer y stream, los abre y los borra; directorio 0700 y archivo 0600', async () => {
    await storage.put('a.xlsx', Buffer.from('hola'));
    await storage.put('b', Readable.from([Buffer.from('mun'), Buffer.from('do')]));
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    expect((await stat(join(dir, 'a.xlsx'))).mode & 0o777).toBe(0o600);
    const b = await storage.open('b');
    expect(b?.size).toBe(5);
    expect(b && (await text(b.stream))).toBe('mundo');
    expect((await storage.list()).map((o) => o.key).sort()).toEqual(['a.xlsx', 'b']);
    const copy = await storage.localCopy('a.xlsx');
    expect(await readFile(copy.path, 'utf8')).toBe('hola');
    await copy.release();
    expect(await storage.delete('a.xlsx')).toBe(true);
    expect(await storage.delete('a.xlsx')).toBe(false);
    expect(await storage.open('a.xlsx')).toBeNull();
  });

  it('un put fallido no deja ni el archivo ni el .tmp', async () => {
    const broken = new Readable({
      read() {
        this.destroy(new Error('corte'));
      },
    });
    await expect(storage.put('x', broken)).rejects.toThrow('corte');
    expect(await readdir(dir)).toEqual([]);
  });

  it('list de un directorio inexistente es vacía y put no lo crea', async () => {
    const missing = new DiskStorage(join(root, 'no-existe'));
    expect(await missing.list()).toEqual([]);
    await expect(missing.put('x', Buffer.from('x'))).rejects.toThrow();
  });

  it.each(['../fuera', '..', '.', '/etc/passwd', 'a/b', 'a\\b', '.oculto', '', 'a\0b'])(
    'rechaza la clave %j en todas las operaciones',
    async (key) => {
      await writeFile(join(root, 'fuera'), 'secreto');
      await expect(storage.put(key, Buffer.from('x'))).rejects.toThrow('no válida');
      await expect(storage.open(key)).rejects.toThrow('no válida');
      await expect(storage.localCopy(key)).rejects.toThrow('no válida');
      await expect(storage.delete(key)).rejects.toThrow('no válida');
      expect(await readFile(join(root, 'fuera'), 'utf8')).toBe('secreto');
    },
  );
});
