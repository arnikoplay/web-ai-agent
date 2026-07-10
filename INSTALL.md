# Установка после скачивания с GitHub

Инструкция рассчитана на Windows и Chrome/Chromium-браузеры. Репозиторий уже содержит `.env` с настройками моделей, но без API-ключей. API-ключ передаётся отдельно.

## 1. Что должно быть установлено

- Python 3.11 или новее.
- Google Chrome, Chromium, Microsoft Edge, Brave, Vivaldi или Yandex Browser.
- Git нужен только если проект скачивается через `git clone`. Если скачиваешь ZIP с GitHub, Git не нужен.

Проверка Python:

```powershell
python --version
```

## 2. Скачать проект

Вариант через ZIP:

1. Открой страницу репозитория на GitHub.
2. Нажми `Code`.
3. Нажми `Download ZIP`.
4. Распакуй архив в постоянную папку, например:

```text
C:\WebAIAgent
```

Не запускай расширение из временной папки архива или из `Downloads`, если планируешь пользоваться им постоянно.

Вариант через Git:

```powershell
git clone https://github.com/<user>/<repo>.git C:\WebAIAgent
cd C:\WebAIAgent
```

Если скачал ZIP:

```powershell
cd C:\WebAIAgent
```

## 3. Быстрый запуск

Перед запуском открой `.env` и вставь API-ключ, который передан отдельно:

```env
AGENT_API_KEY=полученный_ключ
VOICE_API_KEY=полученный_ключ
```

Если для текста и голоса используется один AITUNNEL-ключ, вставь его в обе строки.

Самый простой вариант: дважды кликни `START_HERE.bat`.

То же самое из PowerShell:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\setup_windows.ps1
```

Скрипт:

- проверит наличие `.env`;
- предупредит, если API-ключи ещё не вставлены;
- установит Python-зависимости;
- установит native-host под текущую папку проекта;
- прогонит базовые проверки;
- покажет путь к папке расширения.

## 4. Ручная установка, если нужен контроль по шагам

Зависимости:

```powershell
python -m pip install --upgrade pip
python -m pip install -r requirements.txt
```

Native-host:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\native_host\install_native_host.ps1
```

Скрипт сам создаст локальный файл:

```text
native_host\com.web_ai_agent.host.json
```

и пропишет native messaging host в реестр Windows для поддерживаемых браузеров.

## 5. Загрузить расширение в браузер

1. Открой в браузере:

```text
chrome://extensions
```

Для Edge:

```text
edge://extensions
```

2. Включи `Режим разработчика`.
3. Нажми `Загрузить распакованное расширение`.
4. Выбери папку:

```text
C:\WebAIAgent\extension
```

5. Открой расширение через иконку в браузере.

## 6. Проверить запуск

В PowerShell из папки проекта:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\check_project.ps1
```

В интерфейсе расширения отправь короткую задачу:

```text
Открой youtube.com
```

## 7. API-ключ

Файл `.env` отправляется вместе с репозиторием, но без API-ключа. Ключ отправляется отдельно и вставляется в `AGENT_API_KEY` и `VOICE_API_KEY`.

Для личных локальных переопределений используй `.env.local` или `.env.demo.local`: такие файлы игнорируются Git.

## 8. Частые проблемы

Если расширение пишет, что native-host не найден:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\native_host\install_native_host.ps1
```

Если поменял папку проекта, native-host нужно установить заново этой же командой.

Если обновил файлы расширения, открой `chrome://extensions` и нажми `Обновить` на карточке `Web AI Agent`.
