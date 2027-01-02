# Эксплуатация KOSATKA

Документ описывает повседневную работу: что крутится по таймерам, как
обновлять, как читать алерты и что делать, когда что-то сломалось.

## Таймеры и сервисы

| Юнит | Период | Что делает |
|---|---|---|
| `iceslab-backup-age.timer` | 03:40 UTC | шифрованный дамп базы панели |
| `kosatka-bot-backup.timer` | 04:15 UTC | шифрованный дамп базы бота |
| `kosatka-metrics.timer` | 30 секунд | метрики хоста в textfile-коллектор |
| `kosatka-vpn-probe.timer` | 300 секунд | сквозная проба профилей с хоста мониторинга |
| `kosatka-external-probe.timer` (опционально, только на внешнем хосте оператора) | 300 секунд | необязательная внешняя probe-проверка; отсутствие агента = «нет данных», без алертов |
| `kosatka-reconcile.timer` | 15 минут | повторная выдача активных пользователей на online-ноды (идемпотентно) |
| `docker-prune-safe.timer` | раз в неделю | безопасная очистка build cache/dangling образов (тома не трогает) |
| `refresh-happ-geo.timer` | раз в сутки | обновление geo-зеркала Happ по pinned sha256 |
| `kosatka-logrotate.timer` | ежедневно | ротация логов KOSATKA |
| `node_exporter.service` | постоянно | метрики хоста |

Панель использует `iceslab-backup-age.timer` из репозитория; на боте —
`kosatka-bot-backup.timer`/cron со скриптом `scripts/backup-db-age.sh`.

Проверка:

```bash
systemctl list-timers --all | grep -E 'kosatka|iceslab'
systemctl status iceslab-backup-age.service
journalctl -u iceslab-backup-age.service -n 50
```

## Обновление панели

```bash
cd /opt/iceslab
./scripts/ops/deploy.sh
```

Скрипт синхронизирует исходники, собирает образы, прогоняет миграции,
перезапускает стек, перерисовывает Caddyfile и печатает хвост лога бэкенда.
Перед сборкой он делает резервную копию `.env.production`.

Через Ansible:

```bash
cd deploy/ansible
ansible-playbook panel.yml -e panel_force_deploy=true
```

Без флага роль сама решит, нужен ли запуск установщика: она смотрит на
закреплённый коммит, на изменение `.env.production` и на то, запущен ли
backend.

## Обновление нод

Версии ядер задаются в панели: у ноды есть намерение (`coreVersions`), а
панель присылает версии и контрольные суммы в payload. Чтобы обновить ядро на
ноде, достаточно поменять намерение в панели и переустановить ноду с новым
bootstrap-токеном.

Пин-коды лежат в `packages/shared/src/core-versions.ts`. У Xray есть потолок
26.7.28 и список заведомо плохих версий от 26.9.8: панель не предлагает и не
принимает такие версии как намерение.

Сейчас пин Hysteria в коде (2.12.3) и версия на нодах (2.13.0) разошлись.
Пока это не сведено, обновление пина не приведёт ноды в соответствие.

## Ротация сертификата ноды

```bash
curl -fsS -X POST https://panel.kosatka.tech/api/nodes/<id>/cert/rotate \
  -H "Authorization: Bearer <админский токен>"
```

Панель выпускает новую пару и отправляет её на ноду по mTLS. Отдельный
эндпоинт есть для TLS-сертификата Hysteria:
`POST /api/nodes/<id>/hysteria-tls/rotate`.

Если панель пересоздана и CA сменился, ротация не поможет: нода не примет
новый CA. Нужна переустановка с `--reset`.

## Бэкапы

Ручной запуск:

```bash
systemctl start iceslab-backup-age.service
systemctl start kosatka-bot-backup.service
ls -l /opt/iceslab/backups /home/bot/backups
```

Проверка, что дамп читается:

```bash
age -d -i "$AGE_KEY" -o /tmp/check.sql.gz /opt/iceslab/backups/iceslab-<ts>.sql.gz.age
gunzip -t /tmp/check.sql.gz && echo ok
rm -f /tmp/check.sql.gz
```

Учебное восстановление в изолированную базу описано в
`docs/DISASTER_RECOVERY.md`. Его стоит прогонять после каждого изменения
схемы или скрипта бэкапа.

## Мониторинг

Prometheus собирает метрики раз в 30 секунд, хранит их 90 дней. Alertmanager
группирует алерты по хосту и важности, ждёт 30 секунд перед отправкой и
повторяет раз в 4 часа. Мост отправляет карточки инцидентов в Telegram и
склеивает дубликаты за 30 секунд.

Grafana доступна через панель: `/api/monitoring/grafana/`.

### Алерты

| Алерт | Условие | Что смотреть |
|---|---|---|
| `NodeExporterDown` | экспортёр недоступен больше минуты | хост, сеть, сам экспортёр |
| `VpnServiceDown` | сервис на ноде не активен 2 минуты | `systemctl status iceslab-node`, ядра |
| `VpnCoreProcessDown` | процесс ядра не запущен 2 минуты | логи ядра, конфиг, который прислала панель |
| `VpnEndpointProbeFailed` | blackbox-проба точки входа не проходит 3 минуты | порт, сертификат, маршрут |
| `PanelHealthDown` | `/health` панели не отвечает 2 минуты | Caddy, backend, postgres, redis |
| `BotContainerDown` | контейнер бота остановлен 2 минуты | `docker compose ps`, логи app |
| `RelayRouteHighLatency` | средняя задержка релея выше 1,5 с | входная и выходная ноды, канал между ними |
| `RelayHostDegraded` | на хосте не проходят две и больше проб релеев | та же пара нод |
| `VpnProfileMassFailure` | три и больше профилей не проходят сквозную пробу | подписка, ядра, сеть |
| `VpnSpeedDegraded` | средняя скорость ниже 2 Мбит/с | канал, нагрузка, лимиты |
| `ExternalProbeProfileDown` / `ExternalProbeMassFailure` | профиль(и) не проходят проверку опционального внешнего агента, данные свежие (<20 мин) | внешняя сеть/агент; при отсутствии агента алертов нет |
| `HighCpuSteal`, `BurstableCpuThrottled`, `HighCpuUsage`, `HighLoadAverage` | `HighCpuSteal`: steal выше 20 % на узлах с выделенным CPU; `BurstableCpuThrottled` (info): steal выше 30 % на burstable-тарифе; `HighCpuUsage`: загрузка выше 90 %; `HighLoadAverage`: load выше 2 при steal ниже 30 % | хостер, квота burstable-тарифа, нагрузка и клиентские VPN-пробы |
| `LowMemoryAvailable` | свободной памяти меньше 10 % | утечки, лимиты контейнеров |
| `DiskAlmostFull` | диск заполнен больше чем на 85 % | логи, образы Docker, бэкапы |

Зависимости от метрик:

- `VpnProfileMassFailure` и `VpnSpeedDegraded` читают `kosatka_vpn_probe_*`.
  Их пишет обязательная серверная проба (`kosatka-vpn-probe.timer`) с хоста
  мониторинга. Она не выдаёт себя за проверку из абонентской сети.
- `ExternalProbeProfileDown`/`ExternalProbeMassFailure` читают
  `kosatka_external_probe_*` и срабатывают только при свежем timestamp
  (<20 минут). Внешние агенты опциональны и регистрируются декларативно
  (`monitoring/probes/agents.example.json`, `monitoring/probes/README.md`).
  Нет агента/данных — «нет данных», алертов и Telegram-уведомлений об
  отключении агента нет; давность видна только в Grafana (панель
  «Внешние probe-агенты: давность данных»).

### Сквозная проба

Проба берёт подписку пробного пользователя из `/etc/kosatka-probe/sub_url`,
поднимает локальный Xray или Hysteria на свободном порту и проверяет выход
через профиль. Результат пишется в textfile-коллектор.

Если хост пробы не может открыть публичный `sub.kosatka.tech:443` (на exit12
SYN-ACK панели теряется на обратном пути), `/etc/kosatka-probe/sub_url`
остаётся прежним, а переменная `KOSATKA_PROBE_SUB_CONNECT_TO=127.0.0.1:9443`
направляет запрос подписки в локальный SSH-форвард до `62.60.187.171:443`
через exit7. `curl --connect-to` меняет только адрес подключения; Host, SNI и
проверка сертификата остаются для `sub.kosatka.tech`. Форвард обслуживает
`kosatka-probe-sub-tunnel.service` на exit12, ключ ограничен адресом exit12 и
единственным назначением `62.60.187.171:443`. Проверку доступности подписки
снаружи Prometheus теперь делает с bot host (`blackbox_http`), а не через
exit3.

Юнит падает до запуска, если нет бинарей или файла подписки: молчаливый
пропуск выглядел бы как «все профили работают».

## Разбор инцидента

Порядок, который экономит время:

1. Понять, чья это проблема: сервер или внешний путь. Если
   `VpnProfileMassFailure` есть, проблема точно на сервере/подписке. Если
   внешний агент не настроен, его молчание — «нет данных», а не отказ.
2. Открыть Grafana и посмотреть метрики хоста: CPU steal, память, диск,
   перезапуски ядра.
3. Проверить, что панель видит ноду и что последний пуш применился: у ноды
   есть отметка `lastInboundSyncAt` и текст последней ошибки.
4. Посмотреть логи на ноде:

```bash
journalctl -u iceslab-node -n 200 --no-pager
journalctl -u iceslab-xhttp -n 100 --no-pager
```

5. Логи панели:

```bash
cd /opt/iceslab
./scripts/ops/logs.sh be          # backend
./scripts/ops/logs.sh caddy       # Caddy, это journalctl, не Docker
./scripts/ops/logs.sh -f          # все сервисы в реальном времени
```

6. Сетевая диагностика запускается с управляемого хоста/новой машины по SSH-алиасам из вашего `~/.ssh/config`; личный Mac для эксплуатации не требуется.

## Место на диске

```bash
cd /opt/iceslab
./scripts/ops/cleanup.sh --dry    # посмотреть, что будет удалено
./scripts/ops/cleanup.sh          # удалить висячие образы и кэш сборки
```

Скрипт не трогает именованные тома с базой и Redis. `docker volume prune` на
этом хосте запускать нельзя.

## Auto · Optimal

`/sub/:token` с `?format=xrayjson-array` (правило для INCY) отдаёт первым
профиль «🌐 Auto · Optimal ⚡» — один Xray-конфиг с балансером из иностранных
кандидатов. Кандидаты задаются в панели:

1. На экране «Метаданные» подписки в блоке Auto · Optimal: страны выхода,
   протоколы (VLESS Reality/TLS/XHTTP, Hysteria2, Hysteria2 R), разрешённые и
   исключённые релеи, исключённые кандидаты, стратегия `leastPing`/`leastLoad`,
   URL/интервал/параллельность проб и пороги качества.
2. Набор кандидатов — профили/хосты с флагом `autoOptimal: true` в конфиге
   профиля или `overrides.autoOptimal` у привязки. Релеи раскрываются в
   отдельные выходы по декларативным relay routes.
3. Российские выходы и выходы с неизвестной страной исключаются всегда, даже
   если политика перечисляет RU. Российские релеи допустимы только как
   промежуточные, если выход иностранный.
4. Итоговый маршрут выбирает клиент (observatory/burstObservatory) по своим
   пробам. Серверные метрики Prometheus (`AUTO_PROMETHEUS_URL`) только
   отсекают свежие явно плохие пробы по успешности/TTFB/скорости и сортируют
   кандидатов; устаревшие или отсутствующие метрики никого не исключают.
   `leastLoad`/`burstObservatory` не измеряют реальную пропускную способность.
5. При отсутствии кандидатов Auto-профиль не отдаётся; `catchAll` указывает на
   балансер, а не на `direct`. `fallbackTag` всегда прокси-выход. Правила
   `direct` остаются только явным сплит-правилам пользователя.

AmneziaWG в Auto не входит: у INCY это отдельный движок, переключать его вместе
с Xray одним конфигом нельзя. Публичного доступа к Prometheus хоста мониторинга
панель не получает: для включения серверных метрик нужен внутренний адрес
Prometheus (не публичный `:9090`) и `AUTO_PROMETHEUS_URL` в окружении панели.

## Что не автоматизировано

Этот список — не жалоба, а перечень ручных шагов, которые нужно помнить:

1. Добавление ноды в `monitoring/prometheus/prometheus.yml`. Инвентарь Ansible
   на этот файл не влияет.
2. Загрузка метрик клиентской пробы на хост мониторинга.
3. Установка `scripts/kosatka-auto-*.sh`, `kosatka-observe.py` и
   `kosatka-geo-mirror.sh` на конкретные хосты. Скрипты лежат в Git, но их
   развёртывание не описано.
4. Заполнение `REPLACE_ME` в Ansible-дереве. Полный список — в
   `docs/DEPLOYMENT.md`.
5. Переключение панели со старого `iceslab-backup.timer` на новый.
6. Сверка пина Hysteria в коде с версией на нодах.
