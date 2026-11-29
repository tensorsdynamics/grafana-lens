# Проверки поставки

Дата: 29.11.2026. Только локальные проверки; реальные секреты, HTTP, SSH и rollout не использовались.

## Успешные команды

- npm install --package-lock-only --offline --ignore-scripts --no-audit --no-fund — обновлён только lockfile в этой ветке, существующие зависимости не изменялись.
- npm run typecheck — exit 0.
- npm run build — exit 0, TypeScript declarations и ESM bundle для Node24.
- npm test -- --run src/config.test.ts src/sdk-compat.test.ts src/grafana-dashboard-v2-layout.test.ts src/grafana-dashboard-v2.test.ts src/tools/update-dashboard.test.ts src/tools/get-dashboard.test.ts src/grafana-client.test.ts — 7 файлов, 191 тест, все прошли.
- NODE_BINARY=/home/aurora/.nvm/versions/node/v24.18.0/bin/node npm run package:smoke — exit 0.
- git diff --check — exit 0.

Тесты подтверждают opaque V2 GET/PUT/readback, сохранение элементов и запросов при смене layout, канонические ElementReference.name и tab slug, недопустимость classic overwrite TabsLayout, fail-closed при ошибках preflight, разрешение нового UID только после двух 404, raw V2 tool без classic чтений и query execution. SDK-тесты различают missing exact import и транзитивную/evaluation ошибку. SecretRef проверен синтетическими fixtures, включая contract loader/matcher установленного SDK.

## Package smoke

Артефакт: .package-smoke/openclaw-grafana-lens-0.5.6.tgz (94 файла, около 460 КиБ), entry dist/index.js (около 2,2 МиБ).

Пакет извлечён без node_modules. Проверены отсутствие dependencies, compiled extension path и esbuild import graph: только builtins/host SDK. Node24 resolve hook запрещает все bare package imports, включая ambient зависимости и SDK. Bundle загружается, register с синтетической конфигурацией регистрирует 17 инструментов, без Alloy и lifecycle telemetry; hooks содержит только before_agent_start. Raw V2 tool возвращает TabsLayout. fetch подменён в памяти; сетевых запросов нет.

Первый smoke обнаружил слишком строгую проверку builtin perf_hooks без node:; проверка исправлена через isBuiltin, повтор прошёл. Первые SDK mock-тесты обнаружили отсутствующие optional exports в Vitest mock; mock исправлен, повтор 191/191 прошёл. Полная тестовая карусель не запускалась.

## Границы

Установленный build SDK: openclaw 2026.7.1-2. Target core изучен по исходникам, но не запускался. Точная версия Node целевого Dockerfile 24.22.1 локально отсутствует; smoke выполнен на 24.18.0. Актуальная Grafana13, секреты, права, SSO и доставка в Agent Lab не проверены. Приёмку dirty patch эти проверки не подменяют.
