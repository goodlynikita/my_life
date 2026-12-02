"""Выкладка успешна только тогда, когда опубликованные файлы доступны пользователю."""
import sys
import urllib.error
import urllib.request


def check(base):
    files = {
        'index.html': ('text/html',),
        'js/screens/training.js': ('text/javascript', 'application/javascript'),
        'js/vendor/pdfjs-4.10.38/pdf.min.js': ('text/javascript', 'application/javascript'),
        'img/m/body.png': ('image/png',),
    }
    failures = []
    for path, expected in files.items():
        url = base.rstrip('/') + '/' + path
        try:
            request = urllib.request.Request(url, headers={'Cache-Control': 'no-cache'})
            with urllib.request.urlopen(request, timeout=20) as response:
                if response.status != 200 or response.headers.get_content_type() not in expected:
                    failures.append(f'{path}: HTTP {response.status}, {response.headers.get_content_type()}')
                else:
                    print(f'Доступен: {path}')
        except urllib.error.HTTPError as error:
            failures.append(f'{path}: HTTP {error.code}')
        except (urllib.error.URLError, TimeoutError) as error:
            failures.append(f'{path}: {error}')
    if failures:
        for failure in failures:
            print('::error::' + failure)
        print('Проверь статус платёжного аккаунта и доступ к опубликованным файлам в Yandex Cloud.')
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(check(sys.argv[1] if len(sys.argv) > 1 else 'https://you-app.ru'))
