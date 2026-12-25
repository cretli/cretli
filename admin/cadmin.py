#!/usr/bin/python3 -I
"""Unprivileged terminal client: ask Cretli Admin to run one command as root.

The command runs only after the owner approves its full text with a passkey on the Admin page.
"""
import hashlib
import json
import os
import shlex
import shutil
import signal
import socket
import subprocess
import sys
import time

SOCKET = '/run/cretli-admin/broker.sock'
USAGE = '''Użycie:
  cadmin 'polecenie powłoki'       jeden argument trafia do bash bez zmian
  cadmin program arg1 arg2 ...     argumenty są cytowane osobno
  cadmin --script plik.sh          treść pliku uruchamiana przez bash'''


class Refused(Exception):
    pass


def call(data, path=None):
    with socket.socket(socket.AF_UNIX) as sock:
        sock.settimeout(10)
        sock.connect(path or SOCKET)
        sock.sendall(json.dumps(data).encode() + b'\n')
        line = sock.makefile('rb').readline(1 << 20)
    value = json.loads(line)
    if 'error' in value:
        raise Refused()
    return value


def payload(argv):
    """Return (field, text) exactly as it will be shown and executed."""
    if argv[:1] == ['--script']:
        if len(argv) != 2:
            raise ValueError(USAGE)
        with open(argv[1], 'rb') as file:
            data = file.read(16385)
        key, text, limit = 'script', data.decode('latin-1'), 16384
    else:
        if argv[:1] == ['--']:
            argv = argv[1:]
        elif argv[:1] and argv[0].startswith('-'):
            raise ValueError(USAGE)
        if not argv:
            raise ValueError(USAGE)
        key, text, limit = 'command', argv[0] if len(argv) == 1 else shlex.join(argv), 4096
    if not 1 <= len(text) <= limit:
        raise ValueError(f'Treść musi mieć od 1 do {limit} znaków.')
    if any(not (' ' <= char <= '~' or char in '\n\t') for char in text):
        raise ValueError('Obsługiwane są tylko drukowalne znaki ASCII, tabulator i nowa linia.')
    return key, text


def note(*lines):
    print(*lines, sep='\n', file=sys.stderr, flush=True)


def wait(token, send, sleep):
    while True:
        state = send({'op': 'status', 'token': token})
        if state['status'] == 'done':
            return state['result']
        sleep(1)


def report(result):
    sys.stdout.write(result.get('output', ''))
    sys.stdout.flush()
    reason = result.get('reason')
    if reason == 'exit':
        return result['code']
    if reason == 'timeout':
        note('cadmin: przekroczono limit czasu, ale zatrzymanie nie jest potwierdzone: polecenie może nadal działać.',
             'Kolejne operacje roota są zablokowane, dopóki broker nie potwierdzi, że się zakończyło.')
        return 124
    note({'cwd-changed': 'cadmin: katalog roboczy zmienił się po wysłaniu żądania; nic nie uruchomiono.',
          'cancelled': 'cadmin: anulowano.'}.get(reason, 'cadmin: nie udało się wykonać polecenia.'))
    return 126


def cancel(token, send, sleep):
    """Request cancellation and report what actually happened to the command."""
    try:
        try:
            reply = send({'op': 'cancel', 'token': token})
        except Refused:
            reply = {}  # The job may have just finished; its status tells.
        if reply.get('status') == 'cancelled':
            note('', 'cadmin: anulowano.')
            return 126
        note('', 'cadmin: czekam na zakończenie polecenia (Ctrl+C przerywa czekanie)...')
        return report(wait(token, send, sleep))
    except (KeyboardInterrupt, Refused, OSError, ValueError):
        note('', 'cadmin: nie potwierdzono anulowania, polecenie może nadal działać.')
        return 126


def interrupt(*_):
    raise KeyboardInterrupt()


def main(argv, send=call, sleep=time.sleep):
    if argv[:1] in (['-h'], ['--help']):
        print(USAGE)
        return 0
    try:
        key, text = payload(argv)
        cwd = os.path.realpath(os.getcwd())
        info = os.stat(cwd)
    except (OSError, ValueError) as error:
        note(f'cadmin: {error}')
        return 2
    try:
        ticket = send({'op': 'request', 'action': 'shell', 'chat': f'terminal-{os.getpid()}', 'cwd': cwd,
                       'cwd_id': [info.st_dev, info.st_ino], key: text})
    except Refused:
        note('cadmin: broker odrzucił żądanie (brak sparowanego klucza, niedozwolony katalog lub trwa aktualizacja).')
        return 126
    except (OSError, ValueError):
        note('cadmin: brak połączenia z Cretli Admin.')
        return 126
    token = ticket['token']
    try:
        link = ticket['origin'] + '/#' + token
        note('Do uruchomienia jako root:', text.rstrip('\n'), '',
             f'Katalog: «{cwd}»', f'ID:      {ticket["id"]}',
             f'SHA-256 treści (bez katalogu): {hashlib.sha256(text.encode()).hexdigest()}', '',
             'Potwierdź kluczem dostępu w osobnej karcie (5 minut):', link)
        if send is call and sys.stderr.isatty() and shutil.which('qrencode'):
            subprocess.run(['qrencode', '-t', 'ANSIUTF8', link], stdout=sys.stderr, check=False)
        note('Czekam na zgodę i wynik (Ctrl+C anuluje)...')
        result = wait(token, send, sleep)
    except KeyboardInterrupt:
        return cancel(token, send, sleep)
    except Refused:
        note('cadmin: odmowa albo żądanie wygasło.')
        return 126
    except (OSError, ValueError):
        note('cadmin: utracono połączenie z Cretli Admin; wynik nieznany.')
        return 126
    return report(result)


if __name__ == '__main__':
    signal.signal(signal.SIGTERM, interrupt)
    signal.signal(signal.SIGHUP, interrupt)
    sys.exit(main(sys.argv[1:]))
