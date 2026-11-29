# Поставка Grafana Lens в Agent Lab

## Состояние

Подготовлено локально в ветке feat/agent-lab-grafana-20261129 от origin/main 0dc5ade. Push, PR, установка в Lab и rollout не выполнялись. Рабочая копия /home/aurora/projects/grafana-lens с пользовательскими изменениями не изменялась.

Входной prior-v2-work.patch применён и проверен как материал для этой ветки; это не свидетельство его отдельной приёмки. SHA256: 00a9380588c5f2d6076b9197adb932201ee6a6bc669b09e94073448af1da764c.

## Сборка и установка

Из корня этой рабочей копии:

```sh
npm ci
npm run typecheck
npm pack
NODE_BINARY=/home/aurora/.nvm/versions/node/v24.18.0/bin/node npm run package:smoke
```

npm ci нужен только на сборочном узле. Для текущего локального прохода используется symlink на существующие build/test dependencies, они не изменялись. npm pack вызывает prebuild и сборку. В tarball main и openclaw.extensions указывают на ./dist/index.js. OTel и шаблоны включены в ESM bundle, runtime dependencies отсутствуют; установка дополнительных npm-пакетов в контейнере не нужна. SDK — необязательный peer от хоста; диагностический SDK загружается только при явном включении метрик. Не копируйте исходный index.ts вместо compiled entry.

Целевой core: /home/aurora/projects/worktrees/openclaw-department-core-invited-20261129, HEAD ef6b9b7d562764b11b810badd41f00ad52bcdd23. Его Dockerfile закрепляет Node 24.22.1. Bundle собран для node24; локальный smoke выполнен Node 24.18.0, не точным целевым контейнером.

## Конфигурация

Plugin id: openclaw-grafana-lens.

- grafana.url, grafana.apiKey, grafana.orgId — один экземпляр.
- grafana.instances — массив объектов name/url/apiKey/orgId; grafana.default — имя основного.
- apiKey принимает строку или SecretRef source/provider/id. Пути manifest secretInputs: grafana.apiKey и grafana.instances.*.apiKey.
- metrics.enabled: false; alloy.enabled: false; proactive.enabled: false. Для Lab также явно задать customMetrics.enabled: false, если ручная отправка метрик не нужна.
- Метрики теперь выключены по умолчанию. Alloy уже был opt-in. Настройки Lab задаёт родитель отдельно.

Исходный origin/main не импортирует config-runtime: SecretInput импортирован только как тип, а startup materialization выполняет хост по manifest contract. Эта модель сохранена: unresolved SecretRef основного экземпляра блокирует активацию; ссылки не преобразуются в строки и не заменяются ambient fallback. Поэтому для SecretRef не добавлен request-time resolver через secret-input-runtime или старый config-runtime. Целевой core экспортирует современный secret-input-runtime и не экспортирует config-runtime; runtime entry с metrics=false проверен при полном запрете любых bare package imports, включая оба SDK-пути.

SDK compat диагностических hooks исправлен: fallback допускается только при отсутствующем точном entry/exports subpath. Ошибки выполнения, отсутствующая транзитивная зависимость и отсутствующий обязательный export прекращают разрешение.

## Инструменты V2

grafana_get_dashboard: rawV2=true, namespace, name, instance? возвращает полный resource с layout/elements/queries/metadata/status. Audit в этом режиме не запускает запросы; для проверки запросов используйте отдельный classic audit=true с uid.

grafana_update_dashboard:

- operation=update_layout_v2: namespace/name/layout; заменяется только spec.layout.
- operation=upsert_elements: namespace/name/elements; слияние spec.elements по ключу.
- operation=update_variables_v2: namespace/name/variables; заменяется только spec.variables.
- audit по умолчанию true; возвращаются resourceVersion до/после, raw readback и компактная проверка структуры.

V2 использует GET → clone → PUT → обязательный GET по /apis/dashboard.grafana.app/v2beta1/namespaces/{namespace}/dashboards/{name}. Сохраняются resourceVersion, status и непрозрачные поля. Конфликт 409 не повторяется автоматически; успешный PUT с неудачным GET явно сообщает неизвестный итог и требует чтения до повтора. Валидатор проверяет ASCII slug вкладок и канонические ElementReference.name против spec.elements.

Все generic classic сохранения проходят защиту в GrafanaClient.createDashboard: TabsLayout в payload запрещён; при uid сначала читается raw V2 и проверяется layout. При недоступном/неполном V2 запись существующего UID запрещена. V2 404 допускает создание стабильного UID только после classic GET 404. Запись существующего id без uid запрещена. Для orgId=1 используется namespace default, для остальных org-{orgId}. Для V2 tools namespace указывается явно.

Ограничение: generic classic редактирование существующих dashboard на старой Grafana без V2 API теперь fail-closed. Создание нового dashboard остаётся доступно. Live совместимость namespace и прав токена проверяется при отдельной приёмке Lab.
