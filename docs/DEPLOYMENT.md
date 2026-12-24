# Развёртывание KOSATKA

Документ описывает порядок развёртывания с нуля и порядок обновления. Команды
приведены так, как они выглядят в репозитории: сначала ручной путь через
установщики, потом путь через Ansible, который эти же установщики вызывает.

## Предусловия

- Ubuntu 22.04 или новее на каждом хосте, вход под `root` по ключу.
- DNS: `A`-запись домена панели указывает на её VPS. Для режима с Caddy запись
  должна быть без проксирования в Cloudflare, иначе проверка HTTP-01 не
  пройдёт.
- Публичные адреса панели и хоста бота известны: без них нельзя собрать
  списки доступа для SSH и для mTLS-порта нод.
- Репозитории `iceslab` и `under-behind` доступны с управляющей машины и с
  хостов.

## Порядок

1. Панель. Она источник истины для нод, поэтому поднимается первой.
2. Хост бота: приложение бота.
3. Мониторинг на том же хосте.
4. Ноды, по одной.

## Панель вручную

```bash
sudo -i
PANEL_DOMAIN=panel.kosatka.tech \
  bash <(curl -fsSL https://raw.githubusercontent.com/KOSATKA-Tech/iceslab/main/scripts/install-iceslab.sh)
```

Установщик идемпотентен и не перезаписывает существующий `.env.production`.
Он ставит Docker из официального apt-репозитория, клонирует репозиторий,
собирает образы, прогоняет `prisma migrate deploy`, поднимает стек и, если
задан `PANEL_DOMAIN`, настраивает Caddy с автоматическим TLS.

Проверка после установки:

```bash
docker compose -f docker-compose.prod.yml --env-file .env.production ps
curl -fsS https://panel.kosatka.tech/health
```

Порт SPA по умолчанию публикуется на `127.0.0.1:8080`
(`FRONTEND_BIND` в `.env.production`). Это не настройка firewall: Docker
публикует порт через DNAT до цепочек ufw, поэтому закрыть его правилом
нельзя. Менять `FRONTEND_BIND` на `0.0.0.0` можно только когда обратного
прокси нет вовсе.

## Обновление панели

```bash
cd /opt/iceslab
./scripts/ops/deploy.sh              # пересборка без кэша, миграции, рестарт, Caddy
./scripts/ops/deploy.sh --cache      # быстрее, когда менялся только код
./scripts/ops/deploy.sh --caddy-only # только перерисовать Caddyfile
```

Скрипт синхронизирует исходники на `ICESLAB_REF` (по умолчанию текущая ветка
или `main`), собирает образы, прогоняет миграции, перезапускает сервисы,
перерисовывает Caddyfile и печатает хвост лога бэкенда. Перед сборкой он
делает резервную копию `.env.production` и держит последние пять.

## Хост бота вручную

```bash
cd /home/bot/under-behind
cp .env.example .env && chmod 600 .env   # заполнить руками
docker compose up -d --build
docker compose ps -a migrations          # должно быть Exited (0)
```

Сборка образа не требует приватных клонов: `kosatka-mesh-sdk` вендорен в Git
(`vendor/`), ssh-агент не нужен.

## Мониторинг вручную

```bash
mkdir -p /opt/kosatka-monitoring && cd /opt/kosatka-monitoring
# скопировать содержимое monitoring/ из репозитория
cp .env.example .env && chmod 600 .env   # GRAFANA_ADMIN_PASSWORD, TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID
docker compose up -d
```

Grafana привязана к адресу управления `10.78.0.2`, поэтому интерфейс `mon0`
должен быть поднят до запуска стека. Наружу Grafana не выставлена: доступ
идёт через авторизованный прокси панели `/api/monitoring/grafana/`.

## Нода вручную

В панели: Nodes → Create node, указать имя и адрес, выбрать ядра. Панель
покажет готовую команду с одноразовым bootstrap-токеном (живёт 15 минут).
Дальше на VPS ноды от root:

```bash
bash <(curl -fsSL https://raw.githubusercontent.com/KOSATKA-Tech/iceslab/main/scripts/install-iceslab-node.sh) \
  --panel-url https://panel.kosatka.tech \
  --bootstrap bs_... \
  --panel-ip <публичный IP панели> \
  --engines xray,hysteria
```

Токен в аргументах виден любому локальному процессу через
`/proc/<pid>/cmdline`. Для аудируемых хостов есть `--bootstrap-file`.

Установщик сам пишет правила ufw, но жёстко на порт 22. Флот работает на 2222,
поэтому в Ansible установщик запускается с `SKIP_FIREWALL=1`, а firewall
настраивает роль.

## Путь через Ansible

```bash
cd deploy/ansible
ansible-playbook --syntax-check site.yml
ansible-playbook site.yml --check --diff
ansible-playbook site.yml
```

Что делает каждая роль, описано в `deploy/ansible/README.md`. Здесь важны три
вещи.

Первая: роль панели сама делает checkout на закреплённый коммит и только
потом запускает установщик. Установщик клонирует ветку или тег, но не
произвольный коммит, поэтому закрепление на коммит возможно только на уже
существующем checkout.

Вторая: `--check` не трогает firewall и не поднимает стек бота. У `ufw` нет
сухого режима, а `docker compose up` без контейнеров не имеет смысла.

Третья: перед первым запуском нужно заполнить заглушки.

## Что нужно заполнить перед первым запуском

| Переменная | Где | Как узнать значение |
|---|---|---|
| `panel_public_ip` | `inventory/production.yml`, хост `panel-01` | публичный адрес панели |
| `ansible_host` хоста `bot-01` | там же | публичный адрес хоста бота |
| `kosatka_panel_public_ips`, `kosatka_bot_public_ips` | `group_vars/all.yml` | те же адреса, списком |
| `kosatka_mgmt_wg_port` | там же | `wg show mgmt` на любой ноде |
| `node_agent_ref_sha` | там же | `git ls-remote https://github.com/KOSATKA-Tech/iceslab.git 'refs/tags/v0.3.1^{}'` |
| `node_exporter_version`, `node_exporter_sha256_amd64`, `node_exporter_sha256_arm64` | там же | `node_exporter --version` на хостах и sha256 релизного архива |
| `node_mgmt_address` | инвентарь, у каждой ноды | адрес ноды в сети 10.77.0.0/24 |
| `node_mgmt_peer_endpoint`, `node_mgmt_peer_public_key` | `group_vars/vpn_nodes.yml` | конфигурация hub-стороны на панели |
| `node_wg_private_keys` | зашифрованный файл | приватные ключи нод |
| `probe_xray_sha256` | `group_vars/monitoring.yml` | sha256 архива Xray 26.11.9 |
| `probe_hysteria_version`, `probe_hysteria_url`, `probe_hysteria_sha256` | там же | релиз Hysteria для пробы |
| `panel_env.ACME_DEFAULT_EMAIL` | `group_vars/panel.yml` | контактный адрес для ACME |
| `bot_env.ICESLAB_SQUAD_IDS` | `group_vars/bot.yml` | идентификаторы сквадов в панели |

Пока в переменной стоит `REPLACE_ME`, плей падает на предварительной проверке
и называет переменную. Это сделано, чтобы заглушка не уехала в конфиг
рабочего хоста.

## Проверки после развёртывания

```bash
# панель
curl -fsS https://panel.kosatka.tech/health
curl -fsS https://sub.kosatka.tech/ -o /dev/null -w '%{http_code}\n'

# ноды: агент на месте и запущен
systemctl is-active iceslab-node
sha256sum /usr/local/bin/iceslab-node

# бот
docker compose ps -a migrations

# мониторинг
curl -fsS http://127.0.0.1:9090/-/healthy
curl -fsS http://127.0.0.1:9093/-/healthy
systemctl list-timers 'kosatka-*' 'iceslab-*'
```

## Откат

Панель: вернуть checkout на предыдущий коммит и перезапустить стек.

```bash
cd /opt/iceslab
git checkout --force <предыдущий коммит>
docker compose -f docker-compose.prod.yml --env-file .env.production up -d --build
```

Миграции базы назад не откатываются автоматически. Если новая версия
применила миграцию, откат кода без восстановления базы оставит схему впереди
кода. В этом случае нужен restore из бэкапа, см. `docs/DISASTER_RECOVERY.md`.

Нода: `install-iceslab-node.sh --uninstall` убирает агента и ядра;
`--reset` переустанавливает с чистого листа, если панель перевыпустила
сертификат.
