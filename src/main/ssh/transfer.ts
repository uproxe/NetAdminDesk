// Перенос файлов и целых папок по SFTP: подсчёт объёма, ход переноса, скорость, отмена.
// Каждый перенос работает в своём SFTP-канале: отмена закрывает канал, и текущая
// передача обрывается сразу, а не после окончания файла.
import { randomUUID } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import { basename, join, posix } from 'node:path';
import type { SFTPWrapper } from 'ssh2';
import type { SftpTransferProgress, SftpTransferSpec } from '../../shared/types';

/** Нужные поля атрибутов файла на сервере. */
interface Attrs {
  mode: number;
  size: number;
}

const S_IFMT = 0o170000;
const S_IFDIR = 0o040000;
const S_IFREG = 0o100000;
const MAX_ERRORS = 50;
/** Окно для расчёта скорости, мс. */
const SPEED_WINDOW = 5000;

interface PlanItem {
  kind: 'dir' | 'file';
  from: string;
  to: string;
  size: number;
  /** Путь для показа: имя корня и путь внутри него. */
  rel: string;
}

interface Job {
  p: SftpTransferProgress;
  spec: SftpTransferSpec;
  cancelled: boolean;
  /** Канал закрылся сам (обрыв соединения). */
  lost: boolean;
  sftp?: SFTPWrapper;
  /** Перенос идёт в общем канале сессии (свой открыть не удалось): по окончании его не закрываем. */
  shared?: boolean;
  samples: [number, number][];
  lastEmit: number;
  /** Вызывается при отмене: страховка, если закрытый канал не вернул ответ на запрос. */
  onCancel?: () => void;
}

/** Сколько ждать ответа на прерванный запрос после отмены, мс. */
const CANCEL_GRACE = 3000;

export type SftpOpener = (sessionId: string) => Promise<SFTPWrapper>;

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const isNoSuchFile = (e: unknown) => (e as { code?: unknown })?.code === 2 || /no such file/i.test(errText(e));

/** Имя файла с сервера, допустимое на этом компьютере. */
export function localSafeName(name: string, platform: NodeJS.Platform = process.platform): string {
  let n = name.replace(/\0/g, '_');
  if (platform === 'win32') {
    n = n.replace(/[<>:"\\|?*\x01-\x1f]/g, '_').replace(/[. ]+$/, '_');
    if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(n)) n = `_${n}`;
  }
  return n || '_';
}

// ---------- обёртки SFTP в промисы ----------

const attrs = (st: Attrs): Attrs => ({ mode: st.mode, size: st.size });
const rLstat = (s: SFTPWrapper, p: string) => new Promise<Attrs>((res, rej) => s.lstat(p, (e, st) => (e ? rej(e) : res(attrs(st)))));
const rStat = (s: SFTPWrapper, p: string) => new Promise<Attrs | null>((res, rej) => s.stat(p, (e, st) => (e ? (isNoSuchFile(e) ? res(null) : rej(e)) : res(attrs(st)))));
const rReaddir = (s: SFTPWrapper, p: string) =>
  new Promise<{ filename: string; attrs: Attrs }[]>((res, rej) => s.readdir(p, (e, list) => (e ? rej(e) : res(list.map((x) => ({ filename: x.filename, attrs: attrs(x.attrs) }))))));
const rMkdir = (s: SFTPWrapper, p: string) => new Promise<void>((res, rej) => s.mkdir(p, (e) => (e ? rej(e) : res())));
const rUnlink = (s: SFTPWrapper, p: string) => new Promise<void>((res, rej) => s.unlink(p, (e) => (e ? rej(e) : res())));
const rTouch = (s: SFTPWrapper, p: string) =>
  new Promise<void>((res, rej) =>
    s.open(p, 'w', (e, h) => {
      if (e) return rej(e);
      s.close(h, (e2) => (e2 ? rej(e2) : res()));
    })
  );
const rPut = (s: SFTPWrapper, local: string, remote: string, step: (done: number) => void) =>
  new Promise<void>((res, rej) => s.fastPut(local, remote, { step: (t: number) => step(t) }, (e) => (e ? rej(e) : res())));
const rGet = (s: SFTPWrapper, remote: string, local: string, step: (done: number) => void) =>
  new Promise<void>((res, rej) => s.fastGet(remote, local, { step: (t: number) => step(t) }, (e) => (e ? rej(e) : res())));

async function ensureRemoteDir(s: SFTPWrapper, p: string): Promise<void> {
  const st = await rStat(s, p);
  if (st) {
    if ((st.mode & S_IFMT) !== S_IFDIR) throw new Error('на сервере уже есть файл с таким именем');
    return;
  }
  await rMkdir(s, p);
}

export class SftpTransfers {
  private jobs = new Map<string, Job>();
  onProgress: (p: SftpTransferProgress) => void = () => {};
  onFinish: (p: SftpTransferProgress, spec: SftpTransferSpec) => void = () => {};

  constructor(
    private open: SftpOpener,
    private opts: { emitMs: number; keepFinished: number } = { emitMs: 200, keepFinished: 20 },
    /** Общий канал сессии — запасной вариант, если сервер не даёт открыть отдельный. */
    private openShared?: SftpOpener
  ) {}

  list(sessionId?: string): SftpTransferProgress[] {
    return [...this.jobs.values()].filter((j) => !sessionId || j.p.sessionId === sessionId).map((j) => this.snapshot(j));
  }

  cancel(id: string): boolean {
    const j = this.jobs.get(id);
    if (!j || !['scanning', 'running'].includes(j.p.state)) return false;
    j.cancelled = true;
    try {
      j.sftp?.end();
    } catch {
      /* канал уже закрыт */
    }
    j.onCancel?.();
    return true;
  }

  dismiss(id: string): void {
    const j = this.jobs.get(id);
    if (j && !['scanning', 'running'].includes(j.p.state)) this.jobs.delete(id);
  }

  /** Начинает перенос и сразу возвращает его начальное состояние. */
  start(spec: SftpTransferSpec): SftpTransferProgress {
    const sources = spec.sources.filter((s) => s && s.trim());
    if (!sources.length) throw new Error('Не выбрано, что переносить');
    if (!spec.targetDir) throw new Error('Не указана папка назначения');
    if (spec.targetName && sources.length > 1) throw new Error('Новое имя можно задать только для одного объекта');
    const nameOf = (s: string) => (spec.direction === 'upload' ? basename(s) : posix.basename(s)) || s;
    const id = randomUUID();
    const p: SftpTransferProgress = {
      id,
      sessionId: spec.sessionId,
      direction: spec.direction,
      title: nameOf(sources[0]) + (sources.length > 1 ? ` и ещё ${sources.length - 1}` : ''),
      targetDir: spec.targetDir,
      state: 'scanning',
      filesTotal: 0,
      filesDone: 0,
      filesFailed: 0,
      dirsTotal: 0,
      bytesTotal: 0,
      bytesDone: 0,
      bytesFailed: 0,
      skipped: 0,
      current: '',
      speed: 0,
      startedAt: Date.now(),
      errors: [],
      errorCount: 0
    };
    const job: Job = { p, spec: { ...spec, sources }, cancelled: false, lost: false, samples: [], lastEmit: 0 };
    this.jobs.set(id, job);
    this.prune();
    void this.run(job);
    return this.snapshot(job);
  }

  private snapshot(j: Job): SftpTransferProgress {
    return { ...j.p, errors: [...j.p.errors] };
  }

  private emit(j: Job, force = false): void {
    const now = Date.now();
    if (!force && now - j.lastEmit < this.opts.emitMs) return;
    j.lastEmit = now;
    // скорость по последним секундам
    j.samples.push([now, j.p.bytesDone]);
    while (j.samples.length > 2 && now - j.samples[0][0] > SPEED_WINDOW) j.samples.shift();
    const [t0, b0] = j.samples[0];
    if (j.p.state === 'running' && now - t0 >= 400) j.p.speed = Math.max(0, ((j.p.bytesDone - b0) * 1000) / (now - t0));
    this.onProgress(this.snapshot(j));
  }

  private error(j: Job, text: string): void {
    j.p.errorCount++;
    if (j.p.errors.length < MAX_ERRORS) j.p.errors.push(text);
  }

  private prune(): void {
    const finished = [...this.jobs.values()].filter((j) => !['scanning', 'running'].includes(j.p.state));
    for (const j of finished.slice(0, Math.max(0, finished.length - this.opts.keepFinished))) this.jobs.delete(j.p.id);
  }

  private async run(j: Job): Promise<void> {
    const { spec, p } = j;
    try {
      try {
        j.sftp = await this.open(spec.sessionId);
      } catch (e) {
        // Сервер не дал отдельный канал (лимит MaxSessions) — переносим через общий канал окна SFTP
        if (!this.openShared) throw e;
        j.sftp = await this.openShared(spec.sessionId);
        j.shared = true;
      }
      j.sftp.on('close', () => {
        if (!j.cancelled && ['scanning', 'running'].includes(p.state)) j.lost = true;
      });
      const plan: PlanItem[] = [];
      for (const src of spec.sources) {
        if (this.stopped(j)) break;
        if (spec.direction === 'upload') {
          const name = spec.targetName || basename(src) || 'folder';
          await this.scanLocal(j, plan, src, posix.join(spec.targetDir, name), name);
        } else {
          const name = localSafeName(spec.targetName || posix.basename(src) || 'root');
          let st: Attrs;
          try {
            st = await this.guarded(j, rLstat(j.sftp, src));
          } catch (e) {
            if (this.stopped(j)) break;
            this.error(j, `${src}: ${errText(e)}`);
            continue;
          }
          await this.scanRemote(j, plan, src, join(spec.targetDir, name), name, st);
        }
      }
      if (!this.stopped(j)) {
        p.state = 'running';
        j.samples = [];
        this.emit(j, true);
        await this.transfer(j, plan);
      }
      if (j.cancelled) p.state = 'cancelled';
      else if (j.lost) {
        p.state = 'error';
        p.message = 'Соединение с сервером прервалось';
      } else p.state = p.errorCount > 0 && p.filesDone === 0 ? 'error' : 'done';
    } catch (e) {
      p.state = j.cancelled ? 'cancelled' : 'error';
      if (!j.cancelled) p.message = errText(e);
    } finally {
      p.current = '';
      p.speed = 0;
      p.finishedAt = Date.now();
      try {
        // общий канал после отмены тоже закрывается (так передача обрывается сразу) — сессия откроет новый
        if (!j.shared || j.cancelled) j.sftp?.end();
      } catch {
        /* уже закрыт */
      }
      j.sftp = undefined;
      this.emit(j, true);
      try {
        this.onFinish(this.snapshot(j), spec);
      } catch {
        /* запись в историю не должна ломать перенос */
      }
    }
  }

  private stopped(j: Job): boolean {
    return j.cancelled || j.lost;
  }

  /** Ждёт операцию; после отмены — не дольше CANCEL_GRACE (на случай, если ответа не будет). */
  private guarded<T>(j: Job, op: Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      op.then(
        (v) => ((settled = true), resolve(v)),
        (e) => ((settled = true), reject(e))
      );
      const arm = () => setTimeout(() => !settled && reject(new Error('перенос отменён')), CANCEL_GRACE).unref?.();
      if (j.cancelled) arm();
      else j.onCancel = arm;
    });
  }

  private async scanLocal(j: Job, plan: PlanItem[], from: string, to: string, rel: string): Promise<void> {
    if (this.stopped(j)) return;
    let st;
    try {
      st = await fsp.lstat(from);
    } catch (e) {
      this.error(j, `${rel}: ${errText(e)}`);
      return;
    }
    if (st.isSymbolicLink()) {
      j.p.skipped++;
    } else if (st.isDirectory()) {
      plan.push({ kind: 'dir', from, to, size: 0, rel });
      j.p.dirsTotal++;
      let names: string[] = [];
      try {
        names = (await fsp.readdir(from)).sort((a, b) => a.localeCompare(b));
      } catch (e) {
        this.error(j, `${rel}: ${errText(e)}`);
      }
      for (const n of names) await this.scanLocal(j, plan, join(from, n), posix.join(to, n), `${rel}/${n}`);
    } else if (st.isFile()) {
      plan.push({ kind: 'file', from, to, size: st.size, rel });
      j.p.filesTotal++;
      j.p.bytesTotal += st.size;
    } else {
      j.p.skipped++;
    }
    j.p.current = rel;
    this.emit(j);
  }

  private async scanRemote(j: Job, plan: PlanItem[], from: string, to: string, rel: string, st: Attrs): Promise<void> {
    if (this.stopped(j)) return;
    const type = st.mode & S_IFMT;
    if (type === S_IFDIR) {
      plan.push({ kind: 'dir', from, to, size: 0, rel });
      j.p.dirsTotal++;
      let list: { filename: string; attrs: Attrs }[] = [];
      try {
        list = (await this.guarded(j, rReaddir(j.sftp!, from))).filter((e) => e.filename !== '.' && e.filename !== '..').sort((a, b) => a.filename.localeCompare(b.filename));
      } catch (e) {
        if (!this.stopped(j)) this.error(j, `${rel}: ${errText(e)}`);
      }
      for (const e of list) {
        const n = localSafeName(e.filename);
        await this.scanRemote(j, plan, posix.join(from, e.filename), join(to, n), `${rel}/${e.filename}`, e.attrs);
      }
    } else if (type === S_IFREG) {
      plan.push({ kind: 'file', from, to, size: st.size, rel });
      j.p.filesTotal++;
      j.p.bytesTotal += st.size;
    } else {
      j.p.skipped++;
    }
    j.p.current = rel;
    this.emit(j);
  }

  private async transfer(j: Job, plan: PlanItem[]): Promise<void> {
    const { p } = j;
    const up = j.spec.direction === 'upload';
    const sftp = j.sftp!;
    const failedDirs: string[] = [];
    const sep = up ? '/' : process.platform === 'win32' ? '\\' : '/';
    const underFailed = (to: string) => failedDirs.some((d) => to.startsWith(d + sep));
    for (const it of plan) {
      if (this.stopped(j)) break;
      p.current = it.rel;
      if (underFailed(it.to)) {
        if (it.kind === 'file') {
          p.filesFailed++;
          p.bytesFailed += it.size;
        }
        continue;
      }
      if (it.kind === 'dir') {
        try {
          if (up) await this.guarded(j, ensureRemoteDir(sftp, it.to));
          else await fsp.mkdir(it.to, { recursive: true });
        } catch (e) {
          if (this.stopped(j)) break;
          failedDirs.push(it.to);
          this.error(j, `${it.rel}: не удалось создать папку — ${errText(e)}`);
        }
        this.emit(j);
        continue;
      }
      const base = p.bytesDone;
      try {
        if (it.size === 0) {
          if (up) await this.guarded(j, rTouch(sftp, it.to));
          else await fsp.writeFile(it.to, '');
        } else if (up) {
          await this.guarded(
            j,
            rPut(sftp, it.from, it.to, (t) => {
              p.bytesDone = base + Math.min(t, it.size);
              this.emit(j);
            })
          );
        } else {
          await this.guarded(
            j,
            rGet(sftp, it.from, it.to, (t) => {
              p.bytesDone = base + Math.min(t, it.size);
              this.emit(j);
            })
          );
        }
        p.bytesDone = base + it.size;
        p.filesDone++;
      } catch (e) {
        p.bytesDone = base;
        if (this.stopped(j)) {
          await this.removePartial(j, it);
          break;
        }
        p.filesFailed++;
        p.bytesFailed += it.size;
        this.error(j, `${it.rel}: ${errText(e)}`);
      }
      this.emit(j);
    }
  }

  /** После отмены удаляет недокачанный файл, чтобы не остался обрезанный. */
  private async removePartial(j: Job, it: PlanItem): Promise<void> {
    try {
      if (j.spec.direction === 'download') {
        await fsp.unlink(it.to);
      } else if (j.cancelled) {
        const s = await this.open(j.spec.sessionId);
        try {
          await rUnlink(s, it.to);
        } finally {
          s.end();
        }
      }
    } catch {
      /* файла могло ещё не быть */
    }
  }
}
