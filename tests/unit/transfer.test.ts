// Перенос файлов и папок по SFTP: проверка на имитации сервера (папка на диске вместо SFTP).
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { promises as fsp, mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SFTPWrapper } from 'ssh2';
import { SftpTransfers, localSafeName } from '../../src/main/ssh/transfer';
import type { SftpTransferProgress } from '../../src/shared/types';

/** Имитация SFTP: пути сервера отображаются в папку root. */
class FakeSftp extends EventEmitter {
  closed = false;
  constructor(private root: string, private delayMs = 0) {
    super();
  }
  private p(remote: string) {
    return join(this.root, remote);
  }
  private fail(cb: (e: Error) => void) {
    cb(new Error('канал закрыт'));
  }
  private attrs(st: import('node:fs').Stats) {
    return { mode: st.mode, size: st.size, mtime: 0, atime: 0, uid: 0, gid: 0 };
  }
  private wrap(e: NodeJS.ErrnoException): Error {
    return Object.assign(new Error(e.code === 'ENOENT' ? 'No such file' : e.message), { code: e.code === 'ENOENT' ? 2 : 4 });
  }
  lstat(r: string, cb: (e: Error | undefined, st: ReturnType<FakeSftp['attrs']>) => void) {
    if (this.closed) return this.fail(cb as never);
    fsp.lstat(this.p(r)).then((st) => cb(undefined, this.attrs(st)), (e) => cb(this.wrap(e), undefined as never));
  }
  stat(r: string, cb: (e: Error | undefined, st: ReturnType<FakeSftp['attrs']>) => void) {
    if (this.closed) return this.fail(cb as never);
    fsp.stat(this.p(r)).then((st) => cb(undefined, this.attrs(st)), (e) => cb(this.wrap(e), undefined as never));
  }
  readdir(r: string, cb: (e: Error | undefined, list: { filename: string; longname: string; attrs: ReturnType<FakeSftp['attrs']> }[]) => void) {
    if (this.closed) return this.fail(cb as never);
    fsp
      .readdir(this.p(r))
      .then(async (names) => cb(undefined, await Promise.all(names.map(async (n) => ({ filename: n, longname: n, attrs: this.attrs(await fsp.lstat(join(this.p(r), n))) })))))
      .catch((e) => cb(this.wrap(e), []));
  }
  mkdir(r: string, cb: (e?: Error) => void) {
    if (this.closed) return this.fail(cb);
    fsp.mkdir(this.p(r)).then(() => cb(), (e) => cb(this.wrap(e)));
  }
  unlink(r: string, cb: (e?: Error) => void) {
    fsp.unlink(this.p(r)).then(() => cb(), (e) => cb(this.wrap(e)));
  }
  open(r: string, _f: string, cb: (e: Error | undefined, h: Buffer) => void) {
    if (this.closed) return this.fail(cb as never);
    fsp.writeFile(this.p(r), '').then(() => cb(undefined, Buffer.from('h')), (e) => cb(this.wrap(e), Buffer.alloc(0)));
  }
  close(_h: Buffer, cb: (e?: Error) => void) {
    cb();
  }
  private async copy(from: string, to: string, step: ((t: number, n: number, f: number) => void) | undefined) {
    const data = await fsp.readFile(from);
    const out = await fsp.open(to, 'w');
    try {
      for (let i = 0; i < data.length; i += 65536) {
        if (this.closed) throw new Error('канал закрыт');
        if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
        const chunk = data.subarray(i, i + 65536);
        await out.write(chunk);
        step?.(i + chunk.length, chunk.length, data.length);
      }
    } finally {
      await out.close();
    }
  }
  fastPut(l: string, r: string, o: { step?: (t: number, n: number, f: number) => void }, cb: (e?: Error) => void) {
    this.copy(l, this.p(r), o.step).then(() => cb(), (e) => cb(e));
  }
  fastGet(r: string, l: string, o: { step?: (t: number, n: number, f: number) => void }, cb: (e?: Error) => void) {
    this.copy(this.p(r), l, o.step).then(() => cb(), (e) => cb(e));
  }
  end() {
    if (this.closed) return;
    this.closed = true;
    this.emit('close');
  }
}

function setup(delayMs = 0) {
  const base = mkdtempSync(join(tmpdir(), 'nad-xfer-'));
  const server = join(base, 'server');
  mkdirSync(join(server, 'home'), { recursive: true });
  const events: SftpTransferProgress[] = [];
  const done = new Map<string, (p: SftpTransferProgress) => void>();
  const mgr = new SftpTransfers(async () => new FakeSftp(server, delayMs) as unknown as SFTPWrapper, { emitMs: 0, keepFinished: 5 });
  mgr.onProgress = (p) => events.push(p);
  mgr.onFinish = (p) => done.get(p.id)?.(p);
  const wait = (id: string) => new Promise<SftpTransferProgress>((res) => done.set(id, res));
  return { base, server, mgr, events, wait };
}

function makeTree(dir: string) {
  mkdirSync(join(dir, 'проект', 'src', 'глубже'), { recursive: true });
  mkdirSync(join(dir, 'проект', 'пустая'), { recursive: true });
  writeFileSync(join(dir, 'проект', 'README.md'), '# привет\n');
  writeFileSync(join(dir, 'проект', 'src', 'пусто.txt'), '');
  writeFileSync(join(dir, 'проект', 'src', 'глубже', 'data.bin'), Buffer.alloc(300 * 1024, 7));
  symlinkSync(join(dir, 'проект', 'README.md'), join(dir, 'проект', 'ссылка'));
}

test('перенос: папка целиком на сервер и обратно, ход переноса', async () => {
  const { base, server, mgr, events, wait } = setup();
  const local = join(base, 'pc');
  makeTree(local);
  const start = mgr.start({ sessionId: 's1', direction: 'upload', sources: [join(local, 'проект')], targetDir: '/home' });
  assert.equal(start.state, 'scanning');
  assert.equal(start.title, 'проект');
  const up = await wait(start.id);
  assert.equal(up.state, 'done', up.errors.join('; '));
  assert.equal(up.filesTotal, 3);
  assert.equal(up.filesDone, 3);
  assert.equal(up.dirsTotal, 4);
  assert.equal(up.skipped, 1, 'символическая ссылка пропущена');
  assert.equal(up.bytesTotal, 300 * 1024 + Buffer.byteLength('# привет\n'));
  assert.equal(up.bytesDone, up.bytesTotal);
  assert.equal(readFileSync(join(server, 'home', 'проект', 'README.md'), 'utf8'), '# привет\n');
  assert.equal(readFileSync(join(server, 'home', 'проект', 'src', 'пусто.txt'), 'utf8'), '');
  assert.equal(readFileSync(join(server, 'home', 'проект', 'src', 'глубже', 'data.bin')).length, 300 * 1024);
  assert.ok(existsSync(join(server, 'home', 'проект', 'пустая')), 'пустая папка создана');
  // ход переноса: байты не убывают, есть состояния подсчёта и переноса
  const mine = events.filter((e) => e.id === start.id);
  assert.ok(mine.some((e) => e.state === 'scanning'));
  assert.ok(mine.some((e) => e.state === 'running' && e.bytesDone > 0 && e.bytesDone < e.bytesTotal), 'есть промежуточный прогресс');
  for (let i = 1; i < mine.length; i++) assert.ok(mine[i].bytesDone >= mine[i - 1].bytesDone || mine[i].state !== mine[i - 1].state);
  // обратно: скачать папку с сервера
  const dl = join(base, 'download');
  mkdirSync(dl);
  const d = mgr.start({ sessionId: 's1', direction: 'download', sources: ['/home/проект'], targetDir: dl });
  const down = await wait(d.id);
  assert.equal(down.state, 'done', down.errors.join('; '));
  assert.equal(down.filesDone, 3);
  assert.equal(readFileSync(join(dl, 'проект', 'src', 'глубже', 'data.bin')).length, 300 * 1024);
  assert.equal(readFileSync(join(dl, 'проект', 'src', 'пусто.txt'), 'utf8'), '');
  assert.ok(existsSync(join(dl, 'проект', 'пустая')));
  assert.equal(mgr.list('s1').length, 2);
});

test('перенос: несколько файлов и «сохранить как»', async () => {
  const { base, server, mgr, wait } = setup();
  writeFileSync(join(base, 'a.txt'), 'A');
  writeFileSync(join(base, 'b.txt'), 'BB');
  const up = await wait(mgr.start({ sessionId: 's1', direction: 'upload', sources: [join(base, 'a.txt'), join(base, 'b.txt')], targetDir: '/home' }).id);
  assert.equal(up.title, 'a.txt и ещё 1');
  assert.equal(up.filesDone, 2);
  assert.equal(readFileSync(join(server, 'home', 'b.txt'), 'utf8'), 'BB');
  const d = await wait(mgr.start({ sessionId: 's1', direction: 'download', sources: ['/home/a.txt'], targetDir: base, targetName: 'копия.txt' }).id);
  assert.equal(d.state, 'done');
  assert.equal(readFileSync(join(base, 'копия.txt'), 'utf8'), 'A');
  assert.throws(() => mgr.start({ sessionId: 's1', direction: 'upload', sources: [], targetDir: '/home' }));
  assert.throws(() => mgr.start({ sessionId: 's1', direction: 'upload', sources: ['a', 'b'], targetDir: '/home', targetName: 'x' }));
});

test('перенос: отмена обрывает передачу и удаляет недокачанный файл', async () => {
  const { base, server, mgr, events, wait } = setup(5);
  writeFileSync(join(base, 'big.bin'), Buffer.alloc(4 * 1024 * 1024, 1));
  const s = mgr.start({ sessionId: 's1', direction: 'upload', sources: [join(base, 'big.bin')], targetDir: '/home' });
  const fin = wait(s.id);
  // дождаться начала передачи
  while (!events.some((e) => e.id === s.id && e.bytesDone > 0)) await new Promise((r) => setTimeout(r, 5));
  assert.equal(mgr.cancel(s.id), true);
  const r = await fin;
  assert.equal(r.state, 'cancelled');
  assert.ok(r.bytesDone < r.bytesTotal);
  assert.ok(!existsSync(join(server, 'home', 'big.bin')), 'обрезанный файл удалён');
  assert.equal(mgr.cancel(s.id), false, 'завершённый перенос не отменяется');
  mgr.dismiss(s.id);
  assert.equal(mgr.list().some((p) => p.id === s.id), false);
});

test('перенос: ошибки по отдельным файлам не останавливают остальные', async () => {
  const { base, server, mgr, wait } = setup();
  makeTree(join(base, 'pc'));
  // на сервере уже есть файл с именем папки «src» — папку не создать
  mkdirSync(join(server, 'home', 'проект'));
  writeFileSync(join(server, 'home', 'проект', 'src'), 'мешает');
  const r = await wait(mgr.start({ sessionId: 's1', direction: 'upload', sources: [join(base, 'pc', 'проект')], targetDir: '/home' }).id);
  assert.equal(r.state, 'done');
  assert.equal(r.filesDone, 1, 'README загружен');
  assert.equal(r.filesFailed, 2, 'файлы внутри src не загружены');
  assert.equal(r.errorCount, 1);
  assert.match(r.errors[0], /src: не удалось создать папку/);
  // несуществующий источник — ошибка всего переноса
  const bad = await wait(mgr.start({ sessionId: 's1', direction: 'download', sources: ['/нет/такой'], targetDir: base }).id);
  assert.equal(bad.state, 'error');
  assert.equal(bad.errorCount, 1);
});

test('перенос: если сервер не дал отдельный канал, используется общий канал окна SFTP', async () => {
  const base = mkdtempSync(join(tmpdir(), 'nad-xfer-'));
  const server = join(base, 'server');
  mkdirSync(join(server, 'home'), { recursive: true });
  writeFileSync(join(base, 'a.txt'), 'AAA');
  const shared = new FakeSftp(server);
  let openTries = 0;
  const done = new Map<string, (p: SftpTransferProgress) => void>();
  const mgr = new SftpTransfers(
    async () => {
      openTries++;
      throw new Error('(SSH) Channel open failure: open failed');
    },
    { emitMs: 0, keepFinished: 5 },
    async () => shared as unknown as SFTPWrapper
  );
  mgr.onFinish = (p) => done.get(p.id)?.(p);
  const s = mgr.start({ sessionId: 's1', direction: 'upload', sources: [join(base, 'a.txt')], targetDir: '/home' });
  const r = await new Promise<SftpTransferProgress>((res) => done.set(s.id, res));
  assert.equal(openTries, 1);
  assert.equal(r.state, 'done', r.message ?? '');
  assert.equal(readFileSync(join(server, 'home', 'a.txt'), 'utf8'), 'AAA');
  assert.equal(shared.closed, false, 'общий канал после переноса не закрывается — окно SFTP продолжает им пользоваться');
});

test('имена с сервера для Windows', () => {
  assert.equal(localSafeName('a:b?.txt', 'win32'), 'a_b_.txt');
  assert.equal(localSafeName('con', 'win32'), '_con');
  assert.equal(localSafeName('точка.', 'win32'), 'точка_');
  assert.equal(localSafeName('a:b', 'linux'), 'a:b');
});
