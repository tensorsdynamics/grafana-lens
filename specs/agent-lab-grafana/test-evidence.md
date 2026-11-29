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


## Повтор после независимого review: два P1

29.11.2026 выполнен только затронутый набор:

```sh
npm test -- --run src/grafana-client-safety.test.ts src/grafana-client.test.ts src/grafana-dashboard-v2.test.ts src/tools/create-dashboard.test.ts src/tools/get-dashboard.test.ts src/tools/update-dashboard.test.ts
npm run typecheck
npm run build
NODE_BINARY=/home/aurora/.nvm/versions/node/v24.18.0/bin/node npm run package:smoke
git diff --check
sha256sum .package-smoke/openclaw-grafana-lens-0.5.6.tgz
```

Результат: 6 файлов, 190/190 тестов PASS; из них 24 новых теста в grafana-client-safety.test.ts. Остальные команды завершились с кодом 0. Полная карусель не запускалась.

Проверены коллизии заголовков без UID, с новым UID и с существующим grid UID; исключение stale numeric id из POST; create tool с удалением id и явным overwrite=true; запрет POST для существующего TabsLayout. Все classic POST используют overwrite=false, сохраняя UID/version из запроса и не изменяя объект запроса на границе клиента.

Синтетический credential marker проверен в HTTP 422/500, transport, JSON parse и PNG stream ошибках; также в GET raw V2 tool, render, readback и update_layout_v2 tool output. HTTP body вообще не читается. Ошибки не содержат marker, Authorization/Bearer, raw body или исходный cause. Динамические операции проверены на очистку точного активного ключа и ограничение длины. Readback по-прежнему сообщает outcome unknown; сравнение PUT подтверждает сохранение полного V2 ресурса с opaque metadata/spec/top-level полями.

Package smoke: Node v24.18.0, 17 tools, selfContained=true, 94 файла. Новый tarball SHA256: 15b4f50c2eec50b7c39c753b154714f11299103b2351e827f07d3b487b5b76d7. Smoke сам вызывает npm pack --ignore-scripts после отдельного успешного build; runtime bare imports запрещены. При воспроизведении из чистого checkout сначала выполните npm ci и npm run build, либо npm pack (со сборкой через prepack), затем package:smoke.

Добавлен минимальный CI workflow для Node 24.22.1 с теми же шестью файлами. Удалённый CI и точная Node 24.22.1 локально не запускались. Ранее выполненный parent base-smoke не заменяет проверку нового архива в целевом контейнере. Ни live API, ни SSH, ни установка/rollout, ни push/PR не выполнялись. Независимый review и его counterexample script оставлены без изменений; новые regression fixtures отражают исправленное поведение вместо прежних утверждений о наличии дефекта.
