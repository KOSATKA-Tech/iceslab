# Autonomous CI/CD deploy (GitHub Actions → restricted SSH gateway)

Доставка бота (`under-behind`) и лендинга (`kosatka-landing`) выполняется из GitHub Actions без операторского SSH и локальных git bundle.

## Схема

1. Workflow тестирует коммит и упаковывает проверенный артефакт (`git archive HEAD` для бота; `dist/` для лендинга) + файл `.deploy-sha` с SHA коммита.
2. GitHub Actions подключается к bot host `95.182.80.221:2222` по отдельному SSH-ключу на пользователя `bot`. В `authorized_keys` ключ ограничен `command="/usr/local/bin/kosatka-deploy-gateway bot|landing"`, `no-pty`, без forwarding/X11. Приватные ключи лежат только в GitHub Secrets (`DEPLOY_SSH_KEY`) и на серверах с правами 600; хост-ключ закреплён в `DEPLOY_KNOWN_HOSTS`.
3. `kosatka-deploy-gateway` принимает режим только `bot` или `landing`:
   - `bot`: `/usr/local/bin/kosatka-deploy-bot` проверяет архив, удаляет macOS metadata, синхронизирует файлы (сохраняя `.env`, `.git`, `.venv`, `assets`, `vpn_configs`, `backups`), компилирует `.mo` на хосте, собирает образы, применяет миграции, пересоздаёт `app` с `--force-recreate --renew-anon-volumes` (обновляет anonymous-volume `/app/.venv`, иначе старые пакеты остаются после смены lockfile), проверяет порт 8000 и при ошибке откатывается на предыдущий снапшот. Бэкапы source — `/home/bot/deploy-backups/`.
   - `landing`: gateway пересылает артефакт на landing host (exit5, 78.153.149.192:2222) по ключу `/home/bot/.ssh/kosatka-exit5-deploy`, ограниченному на exit5 `from="95.182.80.221"`, forced command `/usr/local/bin/kosatka-exit5-deploy`. Тот через NOPASSWD sudoers запускает `/usr/local/bin/kosatka-landing-deploy-root`, который валидирует архив и атомарно заменяет `/var/www/kosatka` (предыдущая версия — `/var/www/kosatka.prev`).

## Workflow-триггеры

- `KOSATKA-Tech/under-behind/.github/workflows/ci.yml`: push в production-ветку `fix/setup-client-links` (после `test`), deploy job.
- `KOSATKA-Tech/kosatka-landing/.github/workflows/ci.yml`: push в `main` или `workflow_dispatch`, deploy job.

## Установленные файлы

- bot host `/usr/local/bin/kosatka-deploy-gateway`, `kosatka-deploy-bot`, `kosatka-deploy-landing`
- bot host `/home/bot/.ssh/kosatka-exit5-deploy` (600)
- exit5 `/usr/local/bin/kosatka-exit5-deploy`, `/usr/local/bin/kosatka-landing-deploy-root`, `/etc/sudoers.d/kosatka-landing-deploy` (440)
- GitHub Secrets в обоих репозиториях: `DEPLOY_SSH_KEY`, `DEPLOY_KNOWN_HOSTS`.

## Проверка

- `KOSATKA-Tech/under-behind` run #51590891335 (commit 1390dc95) — success, production `/home/bot/under-behind/.deploy-sha` = 1390dc95…
- `KOSATKA-Tech/kosatka-landing` run #51591432202 (workflow_dispatch, commit 5b029041) — success, production `/var/www/kosatka/.deploy-sha` = 5b029041…

Скрипты в этом каталоге — копия установленных; при изменении обновлять файлы на хостах и проверять gateway вручную ключом из Secrets (или через тестовый workflow_dispatch).
