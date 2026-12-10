// Интеграционная проверка SSH против настоящего OpenSSH-сервера (в CI — docker-контейнер, см. .github/workflows/build.yml).
// Локально: NAD_SSH_HOST=127.0.0.1 NAD_SSH_PORT=2222 NAD_SSH_USER=nad NAD_SSH_PASS=... npm run test:ssh
// Без переменных окружения тесты пропускаются.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import { freshDb } from '../unit/helpers';
import { Vault } from '../../src/main/vault';
import { SessionManager, type PromptBridge } from '../../src/main/ssh/manager';
import { blankDevice } from '../../src/main/importExport';
import { TunnelManager, sftpDownload, sftpList, sftpMkdir, sftpRealpath, sftpRemove, sftpUpload } from '../../src/main/ssh/extras';
import { SftpTransfers } from '../../src/main/ssh/transfer';
import type { HostKeyPrompt, SftpTransferProgress } from '../../src/shared/types';

const HOST = process.env.NAD_SSH_HOST;
const PORT = Number(process.env.NAD_SSH_PORT ?? 2222);
const USER = process.env.NAD_SSH_USER ?? 'nad';
const PASS = process.env.NAD_SSH_PASS ?? '';
const skip = HOST ? false : 'NAD_SSH_HOST не задан: тест выполняется в CI против docker sshd';

async function setup(answer: 'accept' | 'reject' | 'replace' = 'accept') {
  const db = await freshDb();
  const vault = new Vault(db, null);
  vault.setupMaster('integration-test-master');
  const dev = db.saveDevice({ ...blankDevice(), name: 'ci-sshd', host: HOST!, port: PORT, username: USER, platform: 'linux', deviceType: 'linux', authMethod: 'password', disablePagerOnConnect: false });
  vault.store(dev.id, 'password', PASS);
  const prompts: HostKeyPrompt[] = [];
  const bridge: PromptBridge = {
    hostKey: async (p) => (prompts.push(p), answer),
    kbd: async () => [PASS],
    credentials: async () => PASS
  };
  const mgr = new SessionManager(db, vault, bridge);
  return { db, vault, dev, prompts, mgr, setAnswer: (a: typeof answer) => (answer = a) };
}

test('первое подключение: запрос отпечатка, сохранение ключа, exec', { skip }, async () => {
  const { db, dev, prompts, mgr } = await setup('accept');
  const info = await mgr.connect(dev.id, { cols: 120, rows: 32 });
  assert.equal(info.status, 'ready');
  assert.equal(prompts.length, 1, 'при первом подключении должен быть запрос ключа');
  assert.equal(prompts[0].mismatch, false);
  assert.match(prompts[0].fingerprint, /^SHA256:[A-Za-z0-9+/]{43}$/);
  assert.ok(db.getKnownHost(HOST!, PORT), 'ключ должен быть сохранён');
  const r = await mgr.exec(info.id, 'echo nad-$((40+2)); uname -s', { source: 'diagnostic', risk: 'info' });
  assert.equal(r.code, 0);
  assert.match(r.stdout, /nad-42\s+Linux/);
  mgr.disconnect(info.id);

  // Повторное подключение: ключ известен, запроса нет
  const info2 = await mgr.connect(dev.id, { cols: 120, rows: 32 });
  assert.equal(prompts.length, 1);
  mgr.disconnect(info2.id);
});

test('изменившийся ключ хоста блокирует подключение без явного подтверждения', { skip }, async () => {
  const { db, dev, prompts, mgr, setAnswer } = await setup('accept');
  const a = await mgr.connect(dev.id, { cols: 80, rows: 24 });
  mgr.disconnect(a.id);
  const real = db.getKnownHost(HOST!, PORT)!;
  db.saveKnownHost(HOST!, PORT, real.keyType, 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', 'AAAA');
  // 'accept' не подходит для смены ключа — подключение отклоняется
  await assert.rejects(mgr.connect(dev.id, { cols: 80, rows: 24 }));
  assert.equal(prompts.at(-1)?.mismatch, true);
  assert.equal(db.getKnownHost(HOST!, PORT)?.fingerprint, 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', 'ключ не должен меняться без «replace»');
  setAnswer('reject');
  await assert.rejects(mgr.connect(dev.id, { cols: 80, rows: 24 }));
  // Явная замена — после сверки пользователем
  setAnswer('replace');
  const b = await mgr.connect(dev.id, { cols: 80, rows: 24 });
  assert.equal(db.getKnownHost(HOST!, PORT)?.fingerprint, real.fingerprint);
  mgr.disconnect(b.id);
});

test('интерактивная оболочка: ввод, вывод и захват команды', { skip }, async () => {
  const { dev, mgr } = await setup('accept');
  const info = await mgr.connect(dev.id, { cols: 120, rows: 32 });
  let out = '';
  mgr.on('data', (_id: string, chunk: string) => (out += chunk));
  mgr.write(info.id, 'echo marker-$((6*7))\r');
  const t0 = Date.now();
  while (!/marker-42/.test(out) && Date.now() - t0 < 10000) await new Promise((r) => setTimeout(r, 100));
  assert.match(out, /marker-42/);
  mgr.disconnect(info.id);
});

test('история: пароли в командах маскируются', { skip }, async () => {
  const { db, dev, mgr } = await setup('accept');
  const info = await mgr.connect(dev.id, { cols: 120, rows: 32 });
  await mgr.exec(info.id, 'echo "mysql -u root -pSecret123" >/dev/null', { source: 'reference', risk: 'info' });
  const h = db.listHistory({ limit: 20 });
  assert.ok(h.length > 0);
  assert.ok(h.every((e) => !e.command.includes('Secret123')), 'пароль не должен попадать в историю');
  mgr.disconnect(info.id);
});

test('SFTP: загрузка, список, скачивание, удаление', { skip }, async () => {
  const { dev, mgr } = await setup('accept');
  const info = await mgr.connect(dev.id, { cols: 120, rows: 32 });
  const sftp = await mgr.session(info.id).sftp();
  const home = await sftpRealpath(sftp, '.');
  const dir = mkdtempSync(join(tmpdir(), 'nad-sftp-'));
  const local = join(dir, 'up.txt');
  writeFileSync(local, 'привет, sftp\n');
  await sftpUpload(sftp, local, `${home}/nad-up.txt`);
  const list = await sftpList(sftp, home);
  assert.ok(list.some((e) => e.name === 'nad-up.txt' && !e.isDir));
  await sftpDownload(sftp, `${home}/nad-up.txt`, join(dir, 'down.txt'));
  assert.equal(readFileSync(join(dir, 'down.txt'), 'utf8'), 'привет, sftp\n');
  await sftpRemove(sftp, `${home}/nad-up.txt`, false);
  mgr.disconnect(info.id);
});

test('SFTP: удаление папки со всем содержимым и в /tmp; чужой файл в /tmp — понятная причина', { skip }, async () => {
  const { dev, mgr } = await setup('accept');
  const info = await mgr.connect(dev.id, { cols: 120, rows: 32 });
  const sftp = await mgr.session(info.id).sftp();
  const home = await sftpRealpath(sftp, '.');
  const dir = mkdtempSync(join(tmpdir(), 'nad-rm-'));
  const local = join(dir, 'f.py');
  writeFileSync(local, 'print(42)\n');
  const symlink = (target: string, path: string) => new Promise<void>((res, rej) => sftp.symlink(target, path, (e) => (e ? rej(e) : res())));

  for (const base of [home, '/tmp']) {
    const root = `${base}/nad-rm-${Date.now()}`;
    await sftpMkdir(sftp, root);
    await sftpMkdir(sftp, `${root}/вложенная`);
    await sftpMkdir(sftp, `${root}/вложенная/пустая`);
    await sftpUpload(sftp, local, `${root}/a.py`);
    await sftpUpload(sftp, local, `${root}/вложенная/run.sh`);
    // ссылка на файл вне папки: удаляется сама ссылка, а не файл
    await sftpUpload(sftp, local, `${base}/nad-keep-${Date.now()}.txt`);
    const keep = (await sftpList(sftp, base)).find((e) => e.name.startsWith('nad-keep-'))!.path;
    await symlink(keep, `${root}/ссылка`);
    assert.deepEqual(await sftpRemove(sftp, root, true), { files: 3, dirs: 3 }, base);
    const after = await sftpList(sftp, base);
    assert.ok(!after.some((e) => e.path === root), `${root} удалена`);
    assert.ok(after.some((e) => e.path === keep), 'файл по ссылке не тронут');
    assert.deepEqual(await sftpRemove(sftp, keep, false), { files: 1, dirs: 0 });
  }

  // Как было до 1.7.0: rmdir непустой папки — сервер отвечает одним словом «Failure» (код 4)
  const raw = `/tmp/nad-raw-${Date.now()}`;
  await sftpMkdir(sftp, raw);
  await sftpUpload(sftp, local, `${raw}/x.sh`);
  await assert.rejects(new Promise<void>((res, rej) => sftp.rmdir(raw, (e) => (e ? rej(e) : res()))), (e: Error & { code?: number }) => {
    assert.equal(e.code, 4);
    assert.match(e.message, /failure/i);
    return true;
  });
  assert.deepEqual(await sftpRemove(sftp, raw, true), { files: 1, dirs: 1 });

  // /tmp с битом «t» и чужой файл (его создаёт root перед тестами — шаг «Запуск тестового sshd»)
  const tmp = await sftpList(sftp, '/');
  assert.equal(tmp.find((e) => e.name === 'tmp')?.mode, 'drwxrwxrwt');
  if ((await sftpList(sftp, '/tmp')).some((e) => e.name === 'nad-root-owned.txt')) {
    await assert.rejects(sftpRemove(sftp, '/tmp/nad-root-owned.txt', false, USER), (e: Error & { code?: number }) => {
      assert.equal(e.code, 3);
      assert.match(e.message, /бит «t»/);
      assert.match(e.message, /uid 0/);
      return true;
    });
  } else {
    assert.fail('нет /tmp/nad-root-owned.txt — его должен создать шаг CI');
  }
  // непустая папка через «Failure» больше не падает, а «..» и корень отклоняются
  await assert.rejects(sftpRemove(sftp, '/tmp/..', true), /нельзя/);
  mgr.disconnect(info.id);
});

test('SFTP: общий канал не расходует лимит сессий сервера (MaxSessions)', { skip }, async () => {
  const { dev, mgr } = await setup('accept');
  const info = await mgr.connect(dev.id, { cols: 120, rows: 32 });
  const home = await sftpRealpath(await mgr.session(info.id).sftp(), '.');
  // раньше каждый вызов открывал новый канал, и после ~9 переходов сервер отказывал
  for (let i = 0; i < 25; i++) await sftpList(await mgr.session(info.id).sftp(), home);
  mgr.disconnect(info.id);
});

test('SFTP: перенос папки целиком туда и обратно, ход переноса, отмена', { skip }, async () => {
  const { dev, mgr } = await setup('accept');
  const info = await mgr.connect(dev.id, { cols: 120, rows: 32 });
  const home = await sftpRealpath(await mgr.session(info.id).sftp(), '.');
  const xfer = new SftpTransfers((sid) => mgr.session(sid).openSftp(), { emitMs: 0, keepFinished: 10 });
  const events: SftpTransferProgress[] = [];
  const done = new Map<string, (p: SftpTransferProgress) => void>();
  xfer.onProgress = (p) => events.push(p);
  xfer.onFinish = (p) => done.get(p.id)?.(p);
  const wait = (id: string) => new Promise<SftpTransferProgress>((res) => done.set(id, res));

  const dir = mkdtempSync(join(tmpdir(), 'nad-xfer-'));
  const name = `nad-папка-${Date.now()}`;
  mkdirSync(join(dir, name, 'вложенная', 'ещё'), { recursive: true });
  writeFileSync(join(dir, name, 'файл.txt'), 'привет\n');
  writeFileSync(join(dir, name, 'вложенная', 'пусто'), '');
  writeFileSync(join(dir, name, 'вложенная', 'ещё', 'big.bin'), Buffer.alloc(3 * 1024 * 1024, 5));

  const up = await wait(xfer.start({ sessionId: info.id, direction: 'upload', sources: [join(dir, name)], targetDir: home }).id);
  assert.equal(up.state, 'done', up.errors.join('; '));
  assert.equal(up.filesDone, 3);
  assert.equal(up.bytesDone, up.bytesTotal);
  assert.ok(events.some((e) => e.state === 'running' && e.bytesDone > 0 && e.bytesDone < e.bytesTotal), 'промежуточный прогресс приходит');
  const remote = await sftpList(await mgr.session(info.id).sftp(), `${home}/${name}/вложенная/ещё`);
  assert.equal(remote.find((e) => e.name === 'big.bin')?.size, 3 * 1024 * 1024);

  const back = join(dir, 'back');
  mkdirSync(back);
  const down = await wait(xfer.start({ sessionId: info.id, direction: 'download', sources: [`${home}/${name}`], targetDir: back }).id);
  assert.equal(down.state, 'done', down.errors.join('; '));
  assert.equal(readFileSync(join(back, name, 'файл.txt'), 'utf8'), 'привет\n');
  assert.equal(readFileSync(join(back, name, 'вложенная', 'пусто'), 'utf8'), '');
  assert.equal(readFileSync(join(back, name, 'вложенная', 'ещё', 'big.bin')).length, 3 * 1024 * 1024);

  // отмена большого файла: канал закрывается, обрезанный файл удаляется
  writeFileSync(join(dir, 'huge.bin'), Buffer.alloc(256 * 1024 * 1024, 1));
  const c = xfer.start({ sessionId: info.id, direction: 'upload', sources: [join(dir, 'huge.bin')], targetDir: home });
  const cFin = wait(c.id);
  while (!events.some((e) => e.id === c.id && (e.bytesDone > 0 || e.state === 'done'))) await new Promise((r) => setTimeout(r, 2));
  const cancelled = xfer.cancel(c.id);
  const cr = await cFin;
  if (cancelled) {
    assert.equal(cr.state, 'cancelled');
    const after = await sftpList(await mgr.session(info.id).sftp(), home);
    assert.ok(!after.some((e) => e.name === 'huge.bin'), 'обрезанный файл удалён');
  } else assert.equal(cr.state, 'done');
  // уборка на сервере
  await mgr.exec(info.id, `rm -rf "${home}/${name}" "${home}/huge.bin"`, { source: 'diagnostic', risk: 'info' });
  assert.ok(existsSync(join(back, name)));
  mgr.disconnect(info.id);
});

test('локальный туннель: порт пробрасывается к sshd внутри сервера', { skip }, async () => {
  const { dev, mgr } = await setup('accept');
  const info = await mgr.connect(dev.id, { cols: 120, rows: 32 });
  const tunnels = new TunnelManager();
  const t = await tunnels.start({ sessionId: info.id, type: 'local', bindHost: '127.0.0.1', bindPort: 0, targetHost: '127.0.0.1', targetPort: Number(process.env.NAD_SSH_INNER_PORT ?? 22) }, mgr.session(info.id).sshClient);
  assert.equal(t.status, 'listening');
  const banner = await new Promise<string>((resolve, reject) => {
    const sock = net.connect(t.bindPort, '127.0.0.1');
    sock.once('data', (d) => (resolve(d.toString()), sock.destroy()));
    sock.once('error', reject);
    setTimeout(() => reject(new Error('нет ответа через туннель')), 8000);
  });
  assert.match(banner, /^SSH-2\.0-/);
  tunnels.stopAll();
  mgr.disconnect(info.id);
});
