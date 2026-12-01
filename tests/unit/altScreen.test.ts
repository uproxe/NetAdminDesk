// Фильтр альтернативного экрана: вывод tmux, screen, mc, less остаётся в прокрутке терминала.
import test from 'node:test';
import assert from 'node:assert/strict';
import { filterAltScreen, newAltScreenState, pushScreenToScrollback } from '../../src/shared/altScreen';

const PUSH = pushScreenToScrollback(24);

test('альтернативный экран: вход заменяется сдвигом экрана в историю, выход убирается', () => {
  const st = newAltScreenState();
  assert.equal(filterAltScreen(st, 'a\x1b[?1049hb', 24), `a${PUSH}b`);
  assert.equal(filterAltScreen(st, 'c\x1b[?1049ld', 24), 'cd');
  assert.equal(filterAltScreen(st, '\x1b[?47h\x1b[?1047l', 24), PUSH);
  assert.equal(PUSH, `\x1b[r\x1b[24;1H${'\n'.repeat(24)}\x1b[H`);
});

test('альтернативный экран: другие режимы в той же последовательности сохраняются', () => {
  const st = newAltScreenState();
  assert.equal(filterAltScreen(st, '\x1b[?1049;25h', 24), `${PUSH}\x1b[?25h`);
  assert.equal(filterAltScreen(st, '\x1b[?25l\x1b[?2004h', 24), '\x1b[?25l\x1b[?2004h');
  assert.equal(filterAltScreen(st, 'обычный вывод\r\n', 24), 'обычный вывод\r\n');
});

test('альтернативный экран: последовательность, разрезанная между кусками вывода', () => {
  const st = newAltScreenState();
  assert.equal(filterAltScreen(st, 'tmux\r\n\x1b[?10', 30), 'tmux\r\n');
  assert.equal(st.carry, '\x1b[?10');
  assert.equal(filterAltScreen(st, '49h\x1b[H', 30), `${pushScreenToScrollback(30)}\x1b[H`);
  // одиночный ESC в конце куска ждёт продолжения
  assert.equal(filterAltScreen(st, 'x\x1b', 30), 'x');
  assert.equal(filterAltScreen(st, '[0m', 30), '\x1b[0m');
  // по одному символу
  const s2 = newAltScreenState();
  let out = '';
  for (const ch of 'a\x1b[?1049hb\x1b[?1049lc') out += filterAltScreen(s2, ch, 24);
  assert.equal(out, `a${PUSH}bc`);
});
