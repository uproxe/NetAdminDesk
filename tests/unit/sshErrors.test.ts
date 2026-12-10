// Понятный текст, когда сервер отказывает в новом канале SSH (лимит MaxSessions).
import test from 'node:test';
import assert from 'node:assert/strict';
import { explainChannelError } from '../../src/main/ssh/channelError';

test('отказ в канале SSH объясняется по-русски, остальные ошибки не меняются', () => {
  const e = explainChannelError(new Error('(SSH) Channel open failure: open failed'));
  assert.match(e.message, /MaxSessions/);
  assert.match(e.message, /Сервер отказал в новом канале SSH/);
  const other = new Error('Permission denied');
  assert.equal(explainChannelError(other), other);
});
