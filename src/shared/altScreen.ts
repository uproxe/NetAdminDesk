// Отключение «альтернативного экрана» в выводе сервера (как настройка PuTTY
// «Disable switching to alternate terminal screen»).
//
// Полноэкранные программы и оболочки-мультиплексоры (tmux, screen, mc, less, nano…) переключают
// терминал на альтернативный экран командой ESC[?1049h (или ?47h, ?1047h). У альтернативного экрана
// нет истории прокрутки: полоса прокрутки пропадает, а колесо мыши терминал превращает в стрелки
// вверх/вниз — и в оболочке внутри tmux или screen колесо листает историю команд вместо вывода.
// Фильтр убирает эти переключения: всё рисуется в основном экране, вывод уходит в прокрутку,
// колесо и полоса прокрутки листают его. Перед входом в программу видимый экран сдвигается
// в историю, чтобы программа, очищая экран, не стёрла последний вывод.

/** Состояние фильтра одного терминала: начало escape-последовательности, разрезанной между кусками. */
export interface AltScreenState {
  carry: string;
}

const ALT_MODES = new Set(['47', '1047', '1049']);
const DECSET = /\x1b\[\?([\d;]*)([hl])/g;
/** Незавершённое начало DECSET/DECRST в конце куска: ESC, ESC[, ESC[?, ESC[?104… */
const TAIL = /\x1b(?:\[(?:\?[\d;]*)?)?$/;
const MAX_CARRY = 24;

export function newAltScreenState(): AltScreenState {
  return { carry: '' };
}

/** Последовательность, которая сдвигает видимый экран (rows строк) в историю прокрутки. */
export function pushScreenToScrollback(rows: number): string {
  const n = Math.max(1, Math.floor(rows) || 1);
  // сброс области прокрутки, курсор в последнюю строку, n переводов строки, курсор в начало
  return `\x1b[r\x1b[${n};1H${'\n'.repeat(n)}\x1b[H`;
}

/**
 * Убирает из вывода переключения на альтернативный экран и обратно.
 * Остальные режимы в той же последовательности (например, ESC[?1049;25h) сохраняются.
 */
export function filterAltScreen(st: AltScreenState, chunk: string, rows: number): string {
  let data = st.carry + chunk;
  st.carry = '';
  const tail = TAIL.exec(data);
  if (tail && tail[0].length <= MAX_CARRY) {
    st.carry = tail[0];
    data = data.slice(0, tail.index);
  }
  if (!data.includes('\x1b[?')) return data;
  return data.replace(DECSET, (all: string, params: string, hl: string) => {
    const list = params.split(';');
    const keep = list.filter((p) => !ALT_MODES.has(p));
    if (keep.length === list.length) return all;
    const rest = keep.length ? `\x1b[?${keep.join(';')}${hl}` : '';
    return hl === 'h' ? pushScreenToScrollback(rows) + rest : rest;
  });
}
