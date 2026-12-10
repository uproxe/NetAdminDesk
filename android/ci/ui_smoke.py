#!/usr/bin/env python3
"""Проверка интерфейса приложения на эмуляторе (CI): список подключений → пароль → новый ключ
сервера → терминал → команда. Снимки экрана печатаются в журнал строками «NAD-SCREENSHOT имя base64».

    python3 ci/ui_smoke.py app/build/outputs/apk/debug/app-debug.apk
"""
import base64
import re
import subprocess
import sys
import time
import xml.etree.ElementTree as ET

PKG = 'com.uproxe.netadmindesk'
PASSWORD = 'nad-ci-only-password'  # одноразовый пароль тестового контейнера, существующего только в CI


def adb(*args, binary=False, data=None):
    r = subprocess.run(['adb', *args], input=data, capture_output=True, check=True)
    return r.stdout if binary else r.stdout.decode('utf-8', 'replace')


def shot(name):
    png = adb('exec-out', 'screencap', '-p', binary=True)
    print(f'NAD-SCREENSHOT {name} {base64.b64encode(png).decode()}', flush=True)


def nodes():
    # Старый файл удаляется: если снимок разметки не удался (экран не «успокоился»), не читать прошлый
    adb('shell', 'rm', '-f', '/sdcard/ui.xml')
    out = adb('shell', 'uiautomator', 'dump', '/sdcard/ui.xml')
    if 'ERROR' in out:
        raise RuntimeError(out.strip())
    xml = adb('shell', 'cat', '/sdcard/ui.xml')
    return list(ET.fromstring(xml[xml.index('<'):]).iter('node'))


def find(text=None, cls=None, timeout=25):
    end = time.time() + timeout
    seen = []
    while time.time() < end:
        try:
            all_nodes = nodes()
        except Exception as e:  # экран мог смениться во время снимка разметки
            print('uiautomator:', e)
            time.sleep(1)
            continue
        seen = [n.get('text') for n in all_nodes if n.get('text')]
        for n in all_nodes:
            label = (n.get('text') or '') + ' ' + (n.get('content-desc') or '')
            if text and text not in label:
                continue
            if cls and n.get('class') != cls:
                continue
            return n
        time.sleep(1)
    shot('ошибка')
    sys.exit(f'Не найдено на экране: {text or cls}. Видно: {seen}')


def wait_log(text, timeout=40):
    """Ждать строку в журнале приложения (тег NAD, пишет только отладочная сборка)."""
    end = time.time() + timeout
    while time.time() < end:
        log = adb('logcat', '-d', '-s', 'NAD:D')
        if text in log:
            return
        time.sleep(1)
    shot('ошибка')
    sys.exit(f'В журнале нет «{text}»')


def tap(node):
    x1, y1, x2, y2 = map(int, re.findall(r'\d+', node.get('bounds')))
    adb('shell', 'input', 'tap', str((x1 + x2) // 2), str((y1 + y2) // 2))


def flow(n):
    """Весь сценарий; n — номер попытки (в именах файлов на сервере)."""
    adb('shell', 'pm', 'clear', PKG)
    seed = '[{"id":"ci","name":"CI-сервер","host":"10.0.2.2","port":2222,"user":"nad"}]'
    adb('shell', f'run-as {PKG} sh -c "mkdir -p files && cat > files/connections.json"', data=seed.encode())
    adb('logcat', '-c')
    adb('shell', 'am', 'start', '-W', '-n', f'{PKG}/.MainActivity')

    row = find('CI-сервер')
    shot('1-список')
    tap(row)
    find('Подключиться')
    tap(find(cls='android.widget.EditText'))
    adb('shell', 'input', 'text', PASSWORD)
    shot('2-пароль')
    tap(find('Подключиться'))
    find('Новый сервер')
    shot('3-ключ-сервера')
    tap(find('Доверять и подключиться'))
    # При открытом терминале снимок разметки (uiautomator) получается не всегда — ждём по журналу
    wait_log('состояние: Connected')
    time.sleep(4)
    shot('4-терминал')
    # Касание терминала, как сделал бы человек; точка — по размеру экрана
    w, h = map(int, re.findall(r'(\d+)x(\d+)', adb('shell', 'wm', 'size'))[-1])
    adb('shell', 'input', 'tap', str(w // 2), str(h * 2 // 5))
    time.sleep(1)
    # Команды создают файлы на сервере: так видно, что набранное действительно дошло до SSH
    adb('shell', 'input', 'text', f'touch%snad-typed-a{n}')
    adb('shell', 'input', 'keyevent', 'ENTER')
    time.sleep(3)
    shot('5-команда')
    typed_text = on_server(f'nad-typed-a{n}')
    print('Ввод строкой дошёл до сервера:', 'да' if typed_text else 'нет')
    # Второй способ — отдельные нажатия клавиш (как аппаратная клавиатура)
    keys = ['T', 'O', 'U', 'C', 'H', 'SPACE', 'N', 'A', 'D', 'MINUS', 'B', str(n), 'ENTER']
    for k in keys:
        adb('shell', 'input', 'keyevent', 'KEYCODE_' + k)
    time.sleep(3)
    shot('6-клавиши')
    typed_keys = on_server(f'nad-b{n}')
    print('Ввод отдельными клавишами дошёл до сервера:', 'да' if typed_keys else 'нет')
    # Размер терминала, который видит сервер (строки × столбцы)
    adb('shell', f"input text 'stty%ssize%s>nad-size{n}'")  # кавычки: «>» не должен достаться оболочке adb
    adb('shell', 'input', 'keyevent', 'ENTER')
    time.sleep(2)
    size = subprocess.run(['docker', 'exec', 'sshd', 'cat', f'/home/nad/nad-size{n}'], capture_output=True, text=True).stdout.strip()
    print('Размер терминала на сервере (строки столбцы):', size or 'не получен')
    shot('7-размер')
    rows = int(size.split()[0]) if size else 0
    if rows < 5:
        sys.exit(f'Терминал слишком низкий: {size!r}')
    if 'состояние: Closed' in adb('logcat', '-d', '-s', 'NAD:D'):
        sys.exit('Соединение закрылось во время проверки.')
    if not (typed_text and typed_keys):
        sys.exit('Набранная в терминале команда не дошла до сервера.')
    print('Интерфейс: список, пароль, ключ сервера, терминал и ввод команд работают.')


def killed_by_system():
    """Система закрыла приложение из-за перезапуска сервисов Google (бывает сразу после запуска эмулятора:
    от их шрифтов зависит WebView). Это не ошибка приложения — сценарий можно повторить."""
    log = adb('logcat', '-d')
    return any('Killing' in l and PKG in l and 'depends on provider' in l for l in log.splitlines())


def main():
    adb('install', '-r', sys.argv[1])
    try:
        flow(1)
    except SystemExit:
        if not killed_by_system():
            raise
        print('Приложение закрыто системой из-за перезапуска сервисов Google — сценарий повторяется.')
        time.sleep(15)
        flow(2)


def on_server(name):
    """Есть ли файл в домашней папке пользователя тестового sshd (контейнер на этом же раннере)."""
    return subprocess.run(['docker', 'exec', 'sshd', 'test', '-f', f'/home/nad/{name}']).returncode == 0


if __name__ == '__main__':
    try:
        main()
    finally:
        log = subprocess.run(['adb', 'logcat', '-d'], capture_output=True).stdout.decode('utf-8', 'replace')
        keys = (' NAD ', 'AndroidRuntime', 'chromium', 'CONSOLE', 'libc ', ' DEBUG ', 'cr_', PKG)
        lines = [l for l in log.splitlines() if any(k in l for k in keys)]
        print('\n'.join(lines[-150:]))
