#!/usr/bin/env node
// Обновляет версию браузера NetLoom, которую предлагает установщик NetAdmin Desk для Windows.
//
//   node scripts/update-netloom.mjs 1.0.4
//   node scripts/update-netloom.mjs --latest   (последний релиз NetLoom; так делает сборка в CI)
//
// Скачивает установщик NetLoom этой версии из релиза GitHub, считает SHA-256 и размер
// и переписывает build/netloom.nsh. Файл установщика никуда не сохраняется.
// Это запасной вариант: при установке установщик сам узнаёт последнюю версию NetLoom на GitHub,
// а версия из build/netloom.nsh используется, только если узнать не удалось.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

let version = process.argv[2];
if (version === '--latest') {
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'NetAdminDesk-build' };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const r = await fetch('https://api.github.com/repos/uproxe/NetLoom/releases/latest', { headers });
  if (!r.ok) {
    console.error(`Не удалось узнать последний релиз NetLoom: HTTP ${r.status}`);
    process.exit(1);
  }
  version = String((await r.json()).tag_name ?? '').replace(/^v/, '');
  console.log(`Последний релиз NetLoom: ${version}`);
}
if (!/^\d+\.\d+\.\d+$/.test(version ?? '')) {
  console.error('Укажите версию NetLoom, например: node scripts/update-netloom.mjs 1.0.4 (или --latest)');
  process.exit(1);
}

const file = `NetLoom-${version}-windows-x64-setup.exe`;
const url = `https://github.com/uproxe/NetLoom/releases/download/v${version}/${file}`;
const target = join(dirname(fileURLToPath(import.meta.url)), '..', 'build', 'netloom.nsh');

console.log(`Скачиваю ${url}`);
const res = await fetch(url, { redirect: 'follow' });
if (!res.ok || !res.body) {
  console.error(`Не удалось скачать: HTTP ${res.status}. Есть ли в релизе v${version} файл ${file}?`);
  process.exit(1);
}
const hash = createHash('sha256');
let bytes = 0;
for await (const chunk of res.body) {
  hash.update(chunk);
  bytes += chunk.length;
}
const sha256 = hash.digest('hex');
const sizeMb = Math.round(bytes / 1048576);

const text = readFileSync(target, 'utf8');
const set = (src, name, value) => {
  const re = new RegExp(`^(!define ${name} )"[^"]*"`, 'm');
  if (!re.test(src)) throw new Error(`В build/netloom.nsh нет строки !define ${name}`);
  return src.replace(re, `$1"${value}"`);
};
let out = text;
out = set(out, 'NETLOOM_VERSION', version);
out = set(out, 'NETLOOM_URL', url);
out = set(out, 'NETLOOM_SHA256', sha256);
out = set(out, 'NETLOOM_BYTES', String(bytes));
out = set(out, 'NETLOOM_SIZE_MB', String(sizeMb));
writeFileSync(target, out, 'utf8');

console.log(`NetLoom ${version}: ${bytes} байт (~${sizeMb} МБ), SHA-256 ${sha256}`);
console.log('build/netloom.nsh обновлён.');
