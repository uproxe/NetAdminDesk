// Удаление по SFTP: файлы, ссылки и папки со всем содержимым — и понятное объяснение, если сервер отказал.
//
// Сервер OpenSSH (sftp-server) сообщает о причине отказа одним из немногих кодов. Всё, что не «нет файла»
// и не «нет прав», он отправляет как «Failure» без подробностей — например, удаление непустой папки
// (ENOTEMPTY), занятый файл (EBUSY) или файловую систему только для чтения (EROFS). Поэтому после отказа
// здесь уточняется, что именно лежит по пути и какие права у папки, и сообщение пишется по-русски.
import { posix } from 'node:path';

/** Коды статуса SFTP (draft-ietf-secsh-filexfer-02), которые ssh2 кладёт в err.code. */
export const SFTP_STATUS = { NO_SUCH_FILE: 2, PERMISSION_DENIED: 3, FAILURE: 4, OP_UNSUPPORTED: 8 } as const;

/** Флаг ST_RDONLY из statvfs: файловая система смонтирована только для чтения. */
const ST_RDONLY = 1;

const S_IFMT = 0o170000;
const S_IFDIR = 0o040000;
const S_ISVTX = 0o1000;

interface Attrs {
  mode: number;
  uid?: number;
}

/** Нужная здесь часть SFTPWrapper из ssh2 (так её можно проверить и без сервера). */
export interface SftpRemoveApi {
  lstat(path: string, cb: (err: Error | undefined, attrs: Attrs) => void): unknown;
  readdir(path: string, cb: (err: Error | undefined, list: { filename: string; attrs: Attrs }[]) => void): unknown;
  unlink(path: string, cb: (err: Error | undefined | null) => void): unknown;
  rmdir(path: string, cb: (err: Error | undefined | null) => void): unknown;
  ext_openssh_statvfs?(path: string, cb: (err: Error | undefined, info: { flag: number }) => void): unknown;
}

export interface SftpRemoveResult {
  files: number;
  dirs: number;
}

/** Что известно об отказе — из этого пишется сообщение. */
export interface RemoveFailure {
  path: string;
  /** Удалялась папка (rmdir) или файл/ссылка (unlink). */
  isDir: boolean;
  code?: number;
  message: string;
  /** Права папки, в которой лежит удаляемое (число mode), если удалось узнать. */
  parentMode?: number;
  /** Владелец удаляемого (uid), если удалось узнать. */
  ownerUid?: number;
  /** Файловая система только для чтения (по statvfs), если сервер это сообщает. */
  readOnly?: boolean;
  /** Логин, под которым открыт сеанс. */
  user?: string;
}

const isDirMode = (mode: number) => (mode & S_IFMT) === S_IFDIR;

export function describeRemoveFailure(f: RemoveFailure): string {
  const name = posix.basename(f.path) || f.path;
  const parent = posix.dirname(f.path);
  const what = f.isDir ? 'папку' : 'файл';
  switch (f.code) {
    case SFTP_STATUS.NO_SUCH_FILE:
      return `«${f.path}» уже нет на сервере — его удалили или переименовали. Обновите список.`;
    case SFTP_STATUS.PERMISSION_DENIED:
      if (f.parentMode !== undefined && f.parentMode & S_ISVTX) {
        const owner = f.ownerUid !== undefined ? ` «${name}» принадлежит пользователю с uid ${f.ownerUid}.` : '';
        return (
          `Нет прав удалить ${what} «${name}». В папке ${parent} стоит бит «t»${parent === '/tmp' ? '' : ' (как у /tmp)'}: ` +
          `в ней каждый может удалять только своё.${owner} Удалить может владелец, владелец папки ${parent} или root — ` +
          `например, командой sudo rm в терминале${f.user ? ` (вы вошли как ${f.user})` : ''}.`
        );
      }
      return `Нет прав удалить ${what} «${name}»: для удаления нужно право на запись в папку ${parent}${f.user ? ` у пользователя ${f.user}` : ''}.`;
    case SFTP_STATUS.OP_UNSUPPORTED:
      return `Сервер не поддерживает удаление по SFTP (${f.message}).`;
    case SFTP_STATUS.FAILURE:
      if (f.readOnly) return `Не удалось удалить ${what} «${name}»: файловая система, где он лежит, смонтирована только для чтения.`;
      if (f.isDir) {
        return (
          `Сервер не удалил папку «${f.path}» (ответ «Failure»). Обычно так бывает, если в папке что-то появилось ` +
          `во время удаления или она занята (точка монтирования). Обновите список и повторите.`
        );
      }
      return (
        `Сервер не удалил файл «${f.path}» и не сообщил причину (ответ «Failure»). Так сервер OpenSSH отвечает, ` +
        `например, если файл занят или это точка монтирования. Точную причину покажет команда rm -v в терминале.`
      );
    default:
      return `Не удалось удалить ${what} «${f.path}»: ${f.message}`;
  }
}

const call = <T>(fn: (cb: (err: Error | undefined | null, v?: T) => void) => unknown) =>
  new Promise<T>((resolve, reject) => {
    try {
      fn((err, v) => (err ? reject(err) : resolve(v as T)));
    } catch (e) {
      reject(e);
    }
  });

/** Ошибка с понятным текстом: уточняет права папки, владельца и «только чтение». */
async function explain(sftp: SftpRemoveApi, path: string, isDir: boolean, err: Error & { code?: unknown }, user?: string): Promise<Error> {
  const code = typeof err.code === 'number' ? err.code : undefined;
  const f: RemoveFailure = { path, isDir, code, message: err.message, user };
  if (code === SFTP_STATUS.PERMISSION_DENIED || code === SFTP_STATUS.FAILURE) {
    f.parentMode = await call<Attrs>((cb) => sftp.lstat(posix.dirname(path), cb)).then((a) => a.mode, () => undefined);
    f.ownerUid = await call<Attrs>((cb) => sftp.lstat(path, cb)).then((a) => a.uid, () => undefined);
  }
  if (code === SFTP_STATUS.FAILURE && sftp.ext_openssh_statvfs) {
    f.readOnly = await call<{ flag: number }>((cb) => sftp.ext_openssh_statvfs!(path, cb)).then((i) => (i.flag & ST_RDONLY) !== 0, () => undefined);
  }
  const e = new Error(describeRemoveFailure(f)) as Error & { code?: number };
  e.code = code;
  return e;
}

/**
 * Удаляет файл, ссылку или папку со всем содержимым. Тип берётся у сервера (lstat), а не из списка на экране.
 * Символические ссылки удаляются сами, без перехода по ним: содержимое, на которое они указывают, не трогается.
 */
export async function sftpRemoveTree(sftp: SftpRemoveApi, path: string, user?: string): Promise<SftpRemoveResult> {
  // «.» и «..» в пути не допускаются вовсе: /tmp/. после нормализации — это сама /tmp
  const segments = path.split('/').filter(Boolean);
  const p = posix.normalize(path).replace(/(.)\/+$/, '$1');
  if (!path.startsWith('/') || p === '/' || segments.some((x) => x === '.' || x === '..')) {
    throw new Error(`Удалить «${path}» нельзя: нужен полный путь к файлу или папке, не корень и не «..».`);
  }
  const res: SftpRemoveResult = { files: 0, dirs: 0 };
  let attrs: Attrs;
  try {
    attrs = await call<Attrs>((cb) => sftp.lstat(p, cb));
  } catch (e) {
    throw await explain(sftp, p, false, e as Error, user);
  }
  const walk = async (q: string, mode: number): Promise<void> => {
    if (!isDirMode(mode)) {
      try {
        await call<void>((cb) => sftp.unlink(q, cb));
      } catch (e) {
        throw await explain(sftp, q, false, e as Error, user);
      }
      res.files++;
      return;
    }
    let list: { filename: string; attrs: Attrs }[];
    try {
      list = await call((cb) => sftp.readdir(q, cb));
    } catch (e) {
      throw await explain(sftp, q, true, e as Error, user);
    }
    // readdir у OpenSSH отдаёт свойства как lstat: ссылка на папку — это ссылка, а не папка
    for (const e of list) if (e.filename !== '.' && e.filename !== '..') await walk(posix.join(q, e.filename), e.attrs.mode);
    try {
      await call<void>((cb) => sftp.rmdir(q, cb));
    } catch (e) {
      throw await explain(sftp, q, true, e as Error, user);
    }
    res.dirs++;
  };
  await walk(p, attrs.mode);
  return res;
}
