# Добавление VPN-ноды

Документ описывает полный цикл: от записи в панели до работающей ноды, и то,
что делает каждый шаг.

## Роли нод

| Роль | Что делает | Примеры |
|---|---|---|
| Вход (entry) | Принимает клиентов и передаёт трафик дальше по релею или каскаду | exit3 (Рига), exit4 (Прага) |
| Транзит (transit) | Промежуточное звено, клиентов не принимает | exit5 (Новосибирск), exit11 (Москва) |
| Выход (exit) | Отдаёт трафик в интернет | exit6 (Стамбул), exit7 (Франкфурт), exit12 (Нидерланды) |

Роль влияет на набор ядер и на то, нужен ли на ноде обратный туннель
управления. На exit7 и на панели `AllowTcpForwarding` в sshd оставлен
включённым, на остальных нодах выключен.

## Шаги

### 1. Создать ноду в панели

Через интерфейс: Nodes → Create node, указать имя и адрес, отметить ядра.

Через API:

```bash
curl -fsS -X POST https://panel.kosatka.tech/api/nodes \
  -H "Authorization: Bearer <админский токен>" \
  -H 'Content-Type: application/json' \
  -d '{"name":"exit13","address":"198.51.100.40","engines":["xray","hysteria"]}'
```

Поле `address` — это mTLS-эндпоинт, по которому панель ходит на агента (порт
1337 по умолчанию). Для ядер, которым нужен домен (Hysteria, Naive, MTProto),
это FQDN; для IP-ядер (Xray REALITY, AmneziaWG) — голый IP. Сменить адрес
потом можно только через Refresh bootstrap с перевыпуском сертификата под
новый SAN.

### 2. Выпустить bootstrap-токен

В интерфейсе: Refresh bootstrap в строке ноды. Через API:

```bash
curl -fsS -X POST https://panel.kosatka.tech/api/nodes/<id>/bootstrap \
  -H "Authorization: Bearer <админский токен>"
```

Ответ содержит `token`, `expiresAt` и готовую команду установки. Токен живёт
15 минут и одноразовый. Установщик забирает payload по
`GET /api/internal/bootstrap/<token>`.

### 3. Добавить хост в инвентарь

В `deploy/ansible/inventory/production.yml`, в группу по роли:

```yaml
exit13:
  ansible_host: 198.51.100.40
  node_role: exit
  node_country: de
  node_engines: [xray, hysteria]
  node_mgmt_address: "10.77.0.14/32"
  ssh_allow_tcp_forwarding: false
```

### 4. Запустить плей

```bash
cd deploy/ansible
ansible-playbook provision-node.yml \
  -e target_host=exit13 \
  -e node_bootstrap_token=bs_...
```

Плей отказывается работать с хостом, которого нет в группе `vpn_nodes`, и с
переменными, которые остались заглушками.

### 5. Добавить ноду в мониторинг

Цели скрапинга в `monitoring/prometheus/prometheus.yml` — литеральные адреса.
Ansible их не трогает, поэтому ноду надо дописать туда руками и перезапустить
стек:

```bash
cd /opt/kosatka-monitoring
docker compose up -d
```

## Что делает установщик

`scripts/install-iceslab-node.sh` в закреплённой версии:

1. Проверяет Go и git, при необходимости ставит их.
2. Клонирует репозиторий в `/opt/iceslab-node` и собирает статический бинарь
   `/usr/local/bin/iceslab-node`.
3. Пишет `/etc/iceslab-node/env` с payload и флагами установки.
4. Запускает bootstrap каждого ядра из `--engines`. Каждый bootstrap ставит
   своё ядро и пишет свой блок env и свой юнит. Версии и контрольные суммы
   берутся из `packages/shared/src/core-versions.ts`, панель может прислать
   свои значения в payload.
5. Кладёт `/etc/systemd/system/iceslab-node.service`, включает и запускает его.

Ядра и их bootstrap-скрипты:

| Ядро | Скрипт | Что ставит |
|---|---|---|
| xray, shadowsocks | `bootstrap-xray.sh` | Xray; Shadowsocks 2022 работает внутри него |
| sing-box (tuic, anytls, shadowtls) | `bootstrap-singbox.sh` | sing-box |
| hysteria | `bootstrap-hysteria.sh` | Hysteria 2 и его юнит |
| amneziawg | `bootstrap-amneziawg.sh` | модуль ядра DKMS и утилиты `awg` |
| naive | `bootstrap-naive.sh` | Caddy с плагином |
| mtproto | `bootstrap-mtg.sh` | mtg |
| mieru | `bootstrap-mieru.sh` | mita и его юнит |

Пустой `--engines` ставит только агента: ядра добавляются позже со страницы
ноды.

## Что делает роль

`roles/vpn_node` поднимает интерфейс управления WireGuard из шаблона, а
`roles/common` приводит хост к общему виду:

- базовые пакеты и часовой пояс;
- drop-in sshd: вход только по ключам, `AllowTcpForwarding` по значению из
  инвентаря;
- fail2ban с тюрьмой sshd на реальном порту;
- node_exporter с проверкой sha256 и каталогом textfile-коллектора;
- таймер метрик хоста и ротацию логов;
- firewall.

Firewall открывает только то, что нужно для управления: SSH с адресов панели
и хоста бота, mTLS-порт 1337 с адреса панели, node_exporter с адреса хоста
мониторинга и порт management WireGuard. Порты протоколов роль не открывает:
их открывает сам node-agent, когда панель присылает привязку, потому что
порты живут в панели и копия в Ansible рано или поздно разойдётся с
реальностью.

## Защита ноды

| Что | Как сделано |
|---|---|
| SSH | порт 2222, только ключи, `PermitRootLogin prohibit-password`, `MaxAuthTries 3` |
| Доступ по SSH | только с адресов панели и хоста бота, `ufw limit` |
| mTLS-порт агента | только с адреса панели (`--panel-ip`) |
| Перебор паролей | fail2ban, тюрьма sshd, чтение из journald |
| Форвардинг через sshd | выключен, кроме exit7 и панели |
| Секреты на ноде | `/etc/iceslab-node/env` и `/etc/wireguard/mgmt.conf` с правами `0600` |
| Bootstrap-токен | передаётся через файл `0600`, не через argv, и удаляется после установки |

## Проверка после установки

```bash
systemctl is-active iceslab-node
systemctl is-active wg-quick@mgmt
sha256sum /usr/local/bin/iceslab-node
ss -lntp | grep -E ':(1337|443|2053)\b'
ufw status verbose
```

В панели нода должна стать `online`. Метрики ноды появляются в
`kosatka_service_up` и `kosatka_process_up` на хосте мониторинга.

## Переустановка и удаление

Панель пересоздана или нода зарегистрирована заново — старый сертификат на
VPS не пройдёт проверку против нового CA панели:

```bash
bash install-iceslab-node.sh --reset \
  --panel-url https://panel.kosatka.tech --bootstrap bs_... --engines xray
```

Полное удаление:

```bash
bash install-iceslab-node.sh --uninstall
```

Удаление останавливает агента и каждое ядро, снимает ядра их же
bootstrap-скриптами с `--remove`, убирает юнит, бинарь, `/etc/iceslab-node`,
`/opt/iceslab-node` и правило ufw для порта агента.

## Частые ошибки

- **Токен истёк.** 15 минут жизни, одно использование. Нужен Refresh
  bootstrap.
- **Токен в argv.** Виден любому локальному процессу. Используйте
  `--bootstrap-file`.
- **Старый checkout.** Если каталог `/opt/iceslab-node` остался от старой
  версии, установщик предупреждает и предлагает обновить его. Установщик
  отказывается трогать checkout с незакоммиченными правками, пока не задан
  `FORCE_RESET=1`.
- **Версия ядра не совпадает с пин-кодом.** Панель показывает расхождение.
  Причина может быть в том, что пин в `core-versions.ts` и версия на ноде
  разошлись, как сейчас с Hysteria (в коде 2.12.3, в проде 2.13.0).
- **Ядро выше потолка.** У Xray потолок 26.7.28, а версии от 26.9.8
  помечены как заведомо плохие. Панель не предлагает и не принимает такие
  версии как намерение.
- **Порт не открыт.** Если агент не смог записать правило в
  `/etc/ufw/user.rules`, он падает. Юнит агента специально оставляет
  `/etc/ufw` и `/run` доступными на запись.
