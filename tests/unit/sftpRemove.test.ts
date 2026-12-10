// Удаление по SFTP: папки со всем содержимым, ссылки, понятные причины отказа.
// Сервер имитируется: ответы и коды ошибок — как у OpenSSH sftp-server (unlink папки и rmdir
// непустой папки дают «Failure», чужой файл в папке с битом «t» — «Permission denied»).
import test from 'node:test';
import assert from 'node:assert/strict';
import { posix } from 'node:path';
import { describeRemoveFailure, SFTP_STATUS, sftpRemoveTree, type SftpRemoveApi } from '../../src/main/ssh/sftpRemove';
import { modeString } from '../../src/main/ssh/extras';

interface Node {
  mode: number;
  uid: number;
}

function sftpErr(code: number, message: string) {
  return Object.assign(new Error(message), { code });
}

/** Файловая система «сервера»: путь → тип, права, владелец. Сеанс работает от uid 1000. */
function fakeServer(nodes: Record<string, Node>, opts: { uid?: number; readOnly?: boolean } = {}) {
  const fs = new Map(Object.entries(nodes));
  const me = opts.uid ?? 1000;
  const isDir = (n: Node) => (n.mode & 0o170000) === 0o040000;
  const children = (p: string) => [...fs.keys()].filter((k) => k !== p && posix.dirname(k) === p);
  const canDelete = (p: string) => {
    const parent = fs.get(posix.dirname(p))!;
    if (me === 0) return true;
    if (!(parent.uid === me ? parent.mode & 0o200 : parent.mode & 0o002)) return false;
    if (parent.mode & 0o1000) return fs.get(p)!.uid === me || parent.uid === me;
    return true;
  };
  const api: SftpRemoveApi = {
    lstat: (p, cb) => {
      const n = fs.get(p);
      return n ? cb(undefined, { mode: n.mode, uid: n.uid }) : cb(sftpErr(SFTP_STATUS.NO_SUCH_FILE, 'No such file'), undefined as never);
    },
    readdir: (p, cb) => cb(undefined, children(p).map((k) => ({ filename: posix.basename(k), attrs: { mode: fs.get(k)!.mode, uid: fs.get(k)!.uid } }))),
    unlink: (p, cb) => {
      const n = fs.get(p);
      if (!n) return cb(sftpErr(SFTP_STATUS.NO_SUCH_FILE, 'No such file'));
      if (opts.readOnly) return cb(sftpErr(SFTP_STATUS.FAILURE, 'Failure'));
      if (isDir(n)) return cb(sftpErr(SFTP_STATUS.FAILURE, 'Failure')); // EISDIR
      if (!canDelete(p)) return cb(sftpErr(SFTP_STATUS.PERMISSION_DENIED, 'Permission denied'));
      fs.delete(p);
      cb(null);
    },
    rmdir: (p, cb) => {
      const n = fs.get(p);
      if (!n) return cb(sftpErr(SFTP_STATUS.NO_SUCH_FILE, 'No such file'));
      if (children(p).length) return cb(sftpErr(SFTP_STATUS.FAILURE, 'Failure')); // ENOTEMPTY
      if (!canDelete(p)) return cb(sftpErr(SFTP_STATUS.PERMISSION_DENIED, 'Permission denied'));
      fs.delete(p);
      cb(null);
    },
    ext_openssh_statvfs: (_p, cb) => cb(undefined, { flag: opts.readOnly ? 1 : 0 })
  };
  return { api, fs };
}

const dir = (mode: number, uid = 1000): Node => ({ mode: 0o040000 | mode, uid });
const file = (uid = 1000): Node => ({ mode: 0o100644, uid });
const link = (uid = 1000): Node => ({ mode: 0o120777, uid });

test('папка удаляется со всем содержимым, по ссылкам удаление не переходит', async () => {
  const { api, fs } = fakeServer({
    '/': dir(0o755, 0),
    '/tmp': dir(0o1777, 0),
    '/tmp/проект': dir(0o755),
    '/tmp/проект/a.py': file(),
    '/tmp/проект/run.sh': file(),
    '/tmp/проект/вложенная': dir(0o755),
    '/tmp/проект/вложенная/b.txt': file(),
    '/tmp/проект/вложенная/пустая': dir(0o755),
    '/tmp/проект/на-дом': link(), // ссылка на /home/nad
    '/home': dir(0o755, 0),
    '/home/nad': dir(0o755),
    '/home/nad/важное.txt': file()
  });
  const r = await sftpRemoveTree(api, '/tmp/проект/');
  assert.deepEqual(r, { files: 4, dirs: 3 });
  assert.equal([...fs.keys()].some((k) => k.startsWith('/tmp/проект')), false);
  assert.ok(fs.has('/home/nad/важное.txt'), 'содержимое по ссылке не тронуто');
  assert.ok(fs.has('/tmp'));
});

test('обычный файл и ссылка удаляются; тип берётся у сервера, а не из списка', async () => {
  const { api, fs } = fakeServer({ '/': dir(0o755, 0), '/tmp': dir(0o1777, 0), '/tmp/x.py': file(), '/tmp/папка': dir(0o755), '/tmp/папка/f': file() });
  assert.deepEqual(await sftpRemoveTree(api, '/tmp/x.py'), { files: 1, dirs: 0 });
  assert.equal(fs.has('/tmp/x.py'), false);
  // даже если на экране папка показана как файл — удалится как папка
  assert.deepEqual(await sftpRemoveTree(api, '/tmp/папка'), { files: 1, dirs: 1 });
});

test('чужой файл в /tmp: объяснение про бит «t», владельца и sudo', async () => {
  const { api, fs } = fakeServer({ '/': dir(0o755, 0), '/tmp': dir(0o1777, 0), '/tmp/root.log': file(0) });
  await assert.rejects(sftpRemoveTree(api, '/tmp/root.log', 'orangepi'), (e: Error & { code?: number }) => {
    assert.equal(e.code, SFTP_STATUS.PERMISSION_DENIED);
    assert.match(e.message, /бит «t»/);
    assert.match(e.message, /uid 0/);
    assert.match(e.message, /sudo rm/);
    assert.match(e.message, /orangepi/);
    return true;
  });
  assert.ok(fs.has('/tmp/root.log'));
});

test('нет прав на папку без бита «t» — про право на запись в папку', async () => {
  const { api } = fakeServer({ '/': dir(0o755, 0), '/etc': dir(0o755, 0), '/etc/hosts': file(0) });
  await assert.rejects(sftpRemoveTree(api, '/etc/hosts'), /право на запись в папку \/etc/);
});

test('файловая система только для чтения', async () => {
  const { api } = fakeServer({ '/': dir(0o755, 0), '/mnt': dir(0o777, 0), '/mnt/f': file() }, { readOnly: true });
  await assert.rejects(sftpRemoveTree(api, '/mnt/f'), /только для чтения/);
});

test('пропавший файл и опасные пути', async () => {
  const { api } = fakeServer({ '/': dir(0o755, 0), '/tmp': dir(0o1777, 0) });
  await assert.rejects(sftpRemoveTree(api, '/tmp/нет'), /уже нет на сервере/);
  for (const p of ['/', '//', '/tmp/..', '/tmp/.', '/tmp/./x', '/tmp/../etc', '.', 'tmp/x']) await assert.rejects(sftpRemoveTree(api, p), /нельзя/, p);
});

test('«Failure» без подробностей — понятный текст вместо одного слова', () => {
  const t = describeRemoveFailure({ path: '/tmp/a.sh', isDir: false, code: SFTP_STATUS.FAILURE, message: 'Failure' });
  assert.match(t, /не сообщил причину/);
  assert.match(t, /rm -v/);
  assert.match(describeRemoveFailure({ path: '/x', isDir: false, code: 99, message: 'странно' }), /странно/);
});

test('права показываются с битами setuid, setgid и sticky', () => {
  assert.equal(modeString(0o041777), 'drwxrwxrwt');
  assert.equal(modeString(0o041776), 'drwxrwxrwT');
  assert.equal(modeString(0o104755), '-rwsr-xr-x');
  assert.equal(modeString(0o102755), '-rwxr-sr-x');
  assert.equal(modeString(0o100644), '-rw-r--r--');
  assert.equal(modeString(0o120777), 'lrwxrwxrwx');
});
