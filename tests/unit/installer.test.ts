import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(__dirname, '..', '..');
const read = (p: string) => readFileSync(join(root, p));

test('установщик Windows: закреплённая версия NetLoom описана без ошибок', () => {
  const text = read('build/netloom.nsh').toString('utf8');
  const def = (name: string) => {
    const m = text.match(new RegExp(`^!define ${name} "([^"]*)"`, 'm'));
    assert.ok(m, `нет !define ${name}`);
    return m[1];
  };
  const version = def('NETLOOM_VERSION');
  assert.match(version, /^\d+\.\d+\.\d+$/);
  assert.equal(
    def('NETLOOM_URL'),
    `https://github.com/uproxe/NetLoom/releases/download/v${version}/NetLoom-${version}-windows-x64-setup.exe`,
    'адрес должен указывать на установщик этой же версии в релизах NetLoom'
  );
  assert.match(def('NETLOOM_SHA256'), /^[0-9a-f]{64}$/);
  const bytes = Number(def('NETLOOM_BYTES'));
  assert.ok(Number.isInteger(bytes) && bytes > 1_000_000, 'размер файла в байтах');
  assert.equal(Number(def('NETLOOM_SIZE_MB')), Math.round(bytes / 1048576), 'размер в МБ для текста на странице');
});

test('установщик Windows: файлы с русским текстом сохранены в UTF-8 с BOM', () => {
  // NSIS и Windows PowerShell 5.1 читают файлы без BOM в кодировке системы — русский текст исказится
  for (const f of ['build/installer.nsh', 'build/netloom.nsh', 'build/netloom-install.ps1']) {
    const b = read(f);
    assert.deepEqual([...b.subarray(0, 3)], [0xef, 0xbb, 0xbf], `${f}: нет BOM`);
  }
});

test('установщик Windows: сценарий NetLoom узнаёт последнюю версию и проверяет контрольную сумму', () => {
  const ps = read('build/netloom-install.ps1').toString('utf8');
  assert.match(ps, /\[switch\]\$Resolve/);
  assert.match(ps, /api\.github\.com\/repos\/uproxe\/NetLoom\/releases\/latest/);
  assert.match(ps, /digest[\s\S]*sha256:/, 'SHA-256 берётся из сведений релиза');
  assert.match(ps, /без проверки файл не скачивается/, 'без контрольной суммы — отказ');
  // командлеты из модулей-сценариев не используются (см. комментарий о PSModulePath в сценарии)
  const code = ps
    .split('\n')
    .filter((l) => !l.trim().startsWith('#'))
    .join('\n');
  for (const c of ['Get-FileHash', 'Invoke-RestMethod', 'Invoke-WebRequest', 'ConvertFrom-Json', 'Select-Object']) assert.ok(!code.includes(c), c);
});

test('установщик Windows: NetLoom по умолчанию не ставится, предупреждение про интернет есть', () => {
  const nsh = read('build/installer.nsh').toString('utf8');
  assert.match(nsh, /^!ifndef BUILD_UNINSTALLER$/m, 'в деинсталлятор дополнения не попадают');
  assert.match(nsh, /StrCpy \$NetLoomWanted 0/, 'по умолчанию галочка снята');
  assert.match(nsh, /\$\{If\} \$NetLoomWanted == 1\s+\$\{NSD_Check\}/, 'галочка ставится только по ключу /NETLOOM=1');
  assert.match(nsh, /Понадобится интернет/);
  assert.match(nsh, /-Url "\$5" -Sha256 "\$6"/, 'загрузка проверяется по контрольной сумме');
  // предлагается последняя версия NetLoom: установщик спрашивает GitHub, netloom.nsh — запасной вариант
  assert.match(nsh, /Function NetLoomResolve[\s\S]*-Resolve -Out/, 'запрос последней версии на GitHub');
  assert.match(nsh, /Call NetLoomGetInstalled\s+Call NetLoomResolve/, 'версия узнаётся при показе шага');
  assert.match(nsh, /Function NetLoomInstallMain[\s\S]*Call NetLoomResolve/, 'и при тихой установке');
  assert.match(nsh, /StrCpy \$NetLoomVer "\$\{NETLOOM_VERSION\}"/, 'без связи с GitHub — версия из netloom.nsh');
  assert.doesNotMatch(nsh.slice(nsh.indexOf('Function NetLoomPageShow')), /\$\{NETLOOM_VERSION\}/, 'на шаге показывается найденная версия, а не зашитая');
  assert.match(nsh, /AtLeastWin10/, 'на старых Windows установщик сразу объясняет, почему нельзя');
});

test('удаление программы в Windows удаляет данные и предупреждает об этом', () => {
  const yml = read('electron-builder.yml').toString('utf8');
  assert.match(yml, /^\s+deleteAppDataOnUninstall: true$/m);
  const nsh = read('build/installer.nsh').toString('utf8');
  const un = nsh.slice(nsh.lastIndexOf('!else'));
  assert.match(un, /!macro customUnWelcomePage/, 'страница деинсталлятора с предупреждением');
  assert.match(un, /будут удалены все её данные/);
});

test('пакеты Linux: deb, rpm, pacman и AppImage', () => {
  const yml = read('electron-builder.yml').toString('utf8');
  const linux = yml.slice(yml.indexOf('\nlinux:'), yml.indexOf('\ndeb:'));
  for (const t of ['deb', 'rpm', 'pacman', 'AppImage']) assert.match(linux, new RegExp(`- target: ${t}\\b`), `нет цели ${t}`);
  for (const s of ['rpm:', 'pacman:']) assert.ok(yml.includes(`\n${s}`), `нет раздела ${s} с зависимостями`);
});
