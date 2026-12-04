# App Etapa 1 - Microservicios, Traefik y observabilidad con Docker Compose

Entorno autocontenido de desarrollo para validar un API Gateway, dos microservicios HTTP, datos, mensajeria y observabilidad.

- Traefik como punto unico de entrada.
- Servicios de prueba en FastAPI y Fastify.
- Microfrontend Vue servido por Nginx a traves de Traefik.
- PostgreSQL, Redis y Kafka.
- OpenTelemetry Collector, Prometheus, Loki, Tempo y Grafana.
- JWT y RBAC validados directamente en Traefik.

> El proyecto no despliega un proveedor de identidad. Los JWT para desarrollo se generan localmente con `scripts/jwt_tool.py` y Traefik valida su firma HMAC y sus roles.

## Arquitectura

```text
Cliente
  |
  | HTTP :8000
  v
Traefik (JWT/RBAC, rate limit, concurrencia, headers)
  |-- /api/fastapi --> app-fastapi-service :8083
  |-- /api/fastify --> app-fastify-service :8084
  `-- /web/*    --> microfrontend :80

FastAPI -- eventos Kafka --> Kafka --> Fastify --> PostgreSQL
   |                         |
   `-- PostgreSQL + Redis ---'

Servicios -- metricas --> Prometheus --\
Servicios -- OTLP -------> Collector --> Tempo + Loki --> Grafana
Traefik -- metricas ------------------/
```

Todos los contenedores comparten la red Docker `app-observability-net`. Los microservicios no publican puertos al host.

## Componentes

| Componente | Responsabilidad | Exposicion |
|---|---|---|
| `traefik` | Gateway HTTP, enrutado, JWT/RBAC, rate limit y headers | `:8000`, dashboard `:8088` |
| `app-fastapi-service` | API Python/FastAPI y publicador Kafka | Interna, `:8083` |
| `app-fastify-service` | API Node/Fastify y consumidor Kafka | Interna, `:8084` |
| `microfrontend` | Aplicaciones web de login, HV y firma | Interna, `:80` |
| `postgres` | Persistencia de items y eventos | `127.0.0.1:5432` |
| `redis` | Cache-aside con TTL de 30 s | `127.0.0.1:6379` |
| `kafka` | Mensajeria con topics configurables | `127.0.0.1:29092` |
| `kafka-ui` | Interfaz Kafbat para topics, mensajes y grupos de consumidores | `127.0.0.1:8180` |
| `otel-collector` | Recibe OTLP y reenvia senales | Interna |
| `prometheus` | Metricas | `:9090` |
| `loki` / `tempo` | Logs / trazas | `:3100` / `:3200` |
| `grafana` | Visualizacion unificada | `:3000` |

Los dos servicios exponen `/metrics`, `/health/live` y `/health/ready` dentro de la red Docker. Las APIs incluyen CRUD de items, cache Redis y un flujo asincrono FastAPI -> Kafka -> Fastify.

## Mensajeria Kafka

Kafka 4.1.2 utiliza KRaft con un broker/controlador para desarrollo. No requiere ZooKeeper.
Los topics configurados tienen tres particiones, replica unica y retencion de siete dias; `kafka-init` los crea antes de iniciar las aplicaciones. Los valores de ejemplo son `test.events` y `test.events.dlq`.
Los nombres se configuran con `KAFKA_TOPIC` y `KAFKA_DLQ_TOPIC`; el grupo con `KAFKA_CONSUMER_GROUP`.
Para Compose, defina los topics en el `.env` de la raiz: sus valores prevalecen
sobre los `.env` de los servicios incluidos y tambien los usa `kafka-init`.
Cambiar de topic no traslada los mensajes del topic anterior.
Los clientes de contenedores usan `kafka:9092`; los del host, `localhost:29092`.

Kafka UI (Kafbat 1.5.0) se inicia como `app-kafka-ui` y se conecta al cluster `local`.
Abra http://localhost:8180 para consultar topics, mensajes, particiones y grupos de consumidores.
La interfaz permite administrar el cluster y esta disponible sin autenticacion solo en la interfaz local `127.0.0.1`, para este entorno de desarrollo.
El puerto se configura con `KAFKA_UI_PORT` en `.env` (predeterminado: `8180`).
Para levantar solo la interfaz y sus dependencias: `docker compose up -d kafka-ui`.

Compose incluye los checkouts locales de ambos repositorios. Si no existen, prepararlos desde la raiz:

```powershell
git clone https://github.com/zayro/api-telemetria-fastapi.git services/api-telemetria-fastapi
git clone https://github.com/zayro/api-telemetria-fastify.git services/api-telemetria-fastify
```

Ambos checkouts deben contener la migracion Kafka. Cada servicio conserva su propio repositorio Git: sus cambios se versionan alli, porque `/services/*` esta excluido del repositorio de infraestructura.

FastAPI publica con `aiokafka`, idempotencia y `acks=all`. Fastify consume con KafkaJS, grupo estable y confirmacion manual del siguiente offset despues de PostgreSQL. La entrega es al menos una vez; el `event_id` unico evita duplicar filas. Los grupos nuevos leen desde el principio del historial retenido. El orden es por particion, usando `event_id` como clave.

La escritura de FastAPI en PostgreSQL y su publicacion siguen siendo dos operaciones separadas; la migracion no implementa un outbox transaccional. Una interrupcion entre ambas puede requerir reconciliacion.

No se transfieren automaticamente mensajes pendientes de RabbitMQ ni se elimina su volumen anterior. Antes de migrar un entorno con mensajes pendientes, detener publicaciones y drenar la cola con los servicios anteriores.

`kafka-exporter` expone metricas de brokers, topics y offsets a Prometheus; Grafana incluye **Kafka - Mensajeria** con lag por grupo/particion, tasas, errores, DLQ y latencias. No incluye metricas JVM/JMX.
Las cabeceras W3C de OpenTelemetry conectan el span productor con el consumidor en Tempo; los logs de consumo en Loki incluyen el mismo `trace_id`.

```powershell
docker compose up -d --build
# Sustituya el grupo por el valor configurado en KAFKA_CONSUMER_GROUP.
docker compose exec kafka /opt/kafka/bin/kafka-consumer-groups.sh --bootstrap-server kafka:9092 --describe --group test-fastify-service
```

Validacion reproducible (Node.js en el host para el primer comando):

```powershell
node scripts/verify_kafka.cjs
docker compose cp scripts/verify_kafka_delivery.py app-fastapi-service:/tmp/verify_kafka_delivery.py
docker compose exec -T app-fastapi-service python /tmp/verify_kafka_delivery.py
```

La primera prueba comprueba HTTP, persistencia, metricas, logs, trazas y salud de Grafana;
si se proporciona `GRAFANA_API_TOKEN`, tambien valida el dashboard mediante su API.
la segunda comprueba duplicados, DLQ y offsets. Crean eventos de prueba y conservan sus registros.

Es un despliegue local con PLAINTEXT y replica unica, sin alta disponibilidad. OpenTelemetry Collector, Tempo, Loki y Grafana conservan sus responsabilidades.

## Organizacion de Compose

`docker-compose.yml` compone una unica plataforma:

| Archivo o directorio | Contenido |
|---|---|
| `compose/infra.yml` | PostgreSQL, Kafka y Redis |
| `compose/gateway.yml` | Traefik y sus middlewares compartidos |
| `compose/observability.yml` | Collector, Prometheus, cAdvisor, Loki, Tempo y Grafana |
| `traefik/dynamic/jwt-middlewares.yml` | Middlewares JWT/RBAC de Traefik |
| `services/<servicio>/compose.yaml` | Contenedor, healthcheck y routers de cada servicio y del microfrontend |

Los dos microservicios se incluyen desde sus checkouts locales en `services/`. Deben actualizarse junto con la infraestructura para conservar el contrato Kafka.

## Requisitos e inicio

- Docker Engine o Docker Desktop.
- Docker Compose v2.
- Puertos libres: 3000, 3100, 3200, 5432, 6379, 8000, 8081, 8088,
  9090, 29092 y el puerto de Kafka UI (8180 por defecto).
- Git Bash en Windows para los scripts de backup y restauracion.

```bash
# Solo al configurar el proyecto por primera vez; no sobrescriba un .env existente.
cp .env.example .env
docker compose up -d --build
docker compose ps
```

Edite el `.env` de la raiz antes de iniciar: configure `POSTGRES_USER`,
`POSTGRES_PASSWORD`, `POSTGRES_DB`, los topics Kafka y las credenciales de
Grafana. Compose solo aplica las variables de inicializacion de PostgreSQL
cuando el volumen de datos esta vacio; cambiar el `.env` no modifica los
usuarios ni contrasenas de una base existente. Con Make tambien puede usar
`make up` y `make ps`.

### Reconstruccion individual

Con el stack y las dependencias del servicio ya iniciados, use el target
correspondiente para reconstruir y recrear solo ese servicio:

```bash
make rebuild-app-fastapi-service
make rebuild-app-fastify-service
make rebuild-microfrontend
make rebuild-otel-collector
make rebuild-prometheus
make rebuild-loki
make rebuild-tempo
make rebuild-grafana
```

Tambien hay targets para `rebuild-traefik`, `rebuild-cadvisor`,
`rebuild-kafka-exporter`, `rebuild-postgres`, `rebuild-redis`, `rebuild-kafka`,
`rebuild-kafka-init` y `rebuild-kafka-ui`. Estos servicios usan imagenes
preconstruidas: el target recrea su contenedor, pero no recompila ni actualiza
la imagen. `kafka-init` es una tarea de inicializacion que termina al completar.

Los targets usan `--no-deps`: no arrancan ni comprueban las dependencias, que
deben estar disponibles y saludables antes de ejecutarlos. La recreacion
interrumpe brevemente el servicio elegido, pero no elimina volumenes ni recrea
otros contenedores. Compruebe el resultado con `make ps` o
`docker compose ps <servicio>`.

FastAPI puede iniciar sin una clave Gemini valida. La consulta de protocolos
sin generar respuesta (`generate_answer: false`) sigue disponible; generar
respuestas con Gemini y procesar imagenes o PDF escaneados requiere una clave
valida. Los errores de Gemini se registran y no deben confundirse con un
procesamiento exitoso.

Logs principales:

```bash
docker compose logs -f traefik app-fastapi-service app-fastify-service otel-collector
```

## Autenticacion y RBAC

Traefik utiliza el plugin `agilezebra/jwt-middleware` para validar JWT firmados con `JWT_SECRET`. Valida la expiracion, exige los roles configurados e inyecta `X-Auth-User`, `X-Auth-Email` y `X-Auth-Roles` al servicio de destino.

Los middlewares de `traefik/dynamic/jwt-middlewares.yml` son:

| Middleware | Uso |
|---|---|
| `app-jwt-auth@file` | Rutas protegidas |
| `app-jwt-admin@file` | Requiere `admin` |
| `app-jwt-service@file` | Requiere `service` |
| `app-jwt-user@file` | Requiere `user` o `admin` |

Las rutas `/api/fastapi/public` y `/api/fastify/public` no requieren token. El resto de las rutas de los servicios requiere un JWT Bearer.

Genere tokens de desarrollo sin dependencias externas:

Con `make`:

```bash
make token        # app-service, rol service
make token-admin  # app-admin, roles admin,user
make token-user   # app-user, rol user
```

O directamente con Python (recomendado en Windows PowerShell o para definir tiempo de expiración `--ttl`):

```bash
# Token de servicio (sub: app-service, rol: service, TTL: 1 año = 31536000 s)
python scripts/jwt_tool.py generate --sub app-service --roles service --ttl 31536000

# Token de administrador (sub: app-admin, roles: admin, user, TTL: 1 año)
python scripts/jwt_tool.py generate --sub app-admin --roles admin,user --ttl 31536000

# Token de usuario regular (sub: app-user, rol: user, TTL: 1 año)
python scripts/jwt_tool.py generate --sub app-user --roles user --ttl 31536000
```

En PowerShell:

```powershell
$token = python scripts/jwt_tool.py generate --sub app-service --roles service
curl.exe -i -H "Authorization: Bearer $token" "http://localhost:8000/api/fastify?delay_ms=0&fail=0"
```

En shells POSIX:

```bash
TOKEN=$(python scripts/jwt_tool.py generate --sub app-service --roles service)
curl -i -H "Authorization: Bearer $TOKEN" "http://localhost:8000/api/fastify?delay_ms=0&fail=0"
```

`JWT_SECRET` debe cambiarse en `.env` antes de compartir el entorno. El generador debe usar el mismo valor; exporte la variable de entorno antes de ejecutar la generación si modificó el secreto.

## Pruebas funcionales

Primero cree un token (`TOKEN=$(make token)` o `$token = make token`).

```bash
# Ruta protegida sin token: 401
curl -i http://localhost:8000/api/fastify

# Rutas publicas: 200 sin token
curl http://localhost:8000/api/fastapi/public
curl http://localhost:8000/api/fastify/public

# Ruta protegida correcta: 200
curl -H "Authorization: Bearer $TOKEN" "http://localhost:8000/api/fastify?delay_ms=150&fail=0"

# Error controlado: 500
curl -i -H "Authorization: Bearer $TOKEN" "http://localhost:8000/api/fastify?delay_ms=100&fail=1"
```

### Datos y cache

```bash
curl -X POST http://localhost:8000/api/fastapi/items \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"name":"app"}'
curl -H "Authorization: Bearer $TOKEN" http://localhost:8000/api/fastapi/items

curl -X POST http://localhost:8000/api/fastify/items \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"name":"app"}'
curl -H "Authorization: Bearer $TOKEN" http://localhost:8000/api/fastify/items
```

El primer `GET` devuelve `source: "db"`; las consultas posteriores durante 30 segundos devuelven `source: "cache"`. El `POST` invalida la cache. Los datos persisten en `postgres-data` y Redis usa AOF.

### Eventos asincronos

```bash
curl -i -X POST http://localhost:8000/api/fastapi/events \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"name":"app-event"}'
curl -H "Authorization: Bearer $TOKEN" http://localhost:8000/api/fastify/events
```

FastAPI espera la confirmacion de Kafka al publicar en el topic `KAFKA_TOPIC`. Fastify confirma el offset despues de guardar de forma idempotente en `node_events`; ante fallos de persistencia, el consumidor reintenta desde el ultimo offset confirmado. Los mensajes invalidos se conservan en `KAFKA_DLQ_TOPIC`.

### Rate limit

Los limites por defecto son 10 solicitudes/s por IP, rafaga de 20 y 50 solicitudes simultaneas. Se ajustan con `RATE_LIMIT_AVERAGE`, `RATE_LIMIT_BURST` y `MAX_INFLIGHT_REQUESTS` en `.env`.

```powershell
1..80 | ForEach-Object -Parallel {
  (Invoke-WebRequest "http://localhost:8000/api/fastify?delay_ms=0" -SkipHttpErrorCheck).StatusCode
} -ThrottleLimit 40 | Group-Object
```

Las solicitudes que superen el limite reciben `429`.

### Colección de Postman y pruebas automatizadas (Newman)

El proyecto incluye la colección lista para usar en `postman/app-etapa1.postman_collection.json`, con pruebas funcionales de autenticación, validación RBAC, rutas públicas vs. protegidas, operaciones CRUD con caché Redis, mensajería asíncrona Kafka y trazas en Tempo.

#### Variables requeridas en la colección

La colección requiere 3 tokens en sus variables (`Collection Variables`):
- `access_token`: JWT con rol `service` y usuario `app-service`.
- `admin_token`: JWT con roles `admin,user` y usuario `app-admin`.
- `user_token`: JWT con rol `user` y usuario `app-user`.

#### Actualizar tokens manualmente en Postman

1. Genere tokens válidos con la duración deseada (por ejemplo, 1 año con `--ttl 31536000`):
   ```bash
   python scripts/jwt_tool.py generate --sub app-service --roles service --ttl 31536000
   python scripts/jwt_tool.py generate --sub app-admin --roles admin,user --ttl 31536000
   python scripts/jwt_tool.py generate --sub app-user --roles user --ttl 31536000
   ```
2. En Postman:
   - Abra la colección **App Etapa 1 - Infraestructura Microservicios**.
   - Vaya a la pestaña **Variables**.
   - Pegue cada token correspondiente en las columnas **Initial value** y **Current value**.
   - Guarde los cambios (**Ctrl + S**).

*(Alternativa: Reimporte el archivo `postman/app-etapa1.postman_collection.json`, el cual ya cuenta con tokens válidos preconfigurados).*

#### Ejecución de la suite completa por CLI (Newman)

Para validar todos los endpoints y aserciones de la colección de Postman directamente desde la terminal:

```bash
npx -y newman run postman/app-etapa1.postman_collection.json --bail
```

## Observabilidad

| Senal | Flujo | Uso |
|---|---|---|
| Metricas | Servicios y Traefik -> Prometheus | Trafico, errores y latencia |
| Trazas | Servicios -> Collector -> Tempo | Recorrido de una solicitud |
| Logs | Servicios -> Collector -> Loki | Detalle de eventos |

Grafana une las tres senales por `trace_id`. Flujo de diagnostico: detecte el problema en Prometheus, ubique el tramo afectado en Tempo y consulte los logs asociados en Loki.

Traefik tambien envia sus trazas por OTLP/gRPC a `otel-collector:4317`; el Collector las reenvia a Tempo. Esta configuracion es independiente de las metricas Prometheus. `TRAEFIK_TRACING_SAMPLE_RATE` controla el muestreo (`1.0` en desarrollo, `0.1` como punto de partida para un trafico mayor).

Consultas utiles:

```promql
sum by (service) (rate(app_http_requests_total[1m]))
```

```promql
histogram_quantile(0.95, sum by (le, service) (rate(app_http_request_duration_seconds_bucket[5m])))
```

```logql
{service_name="app-fastify-service"}
```

## Interfaces locales

| Componente | URL |
|---|---|
| API / Traefik | http://localhost:8000 |
| Microfrontend login / HV / firma | http://localhost:8000/web/login/ / http://localhost:8000/web/frontHv/ / http://localhost:8000/web/frontfirma/ |
| Dashboard de Traefik | http://localhost:8088/dashboard/ |
| Grafana | http://localhost:3000 |
| Kafka UI | http://localhost:8180 |
| Prometheus | http://localhost:9090 |
| cAdvisor | http://localhost:8081 |
| Loki | http://localhost:3100/ready |
| Tempo | http://localhost:3200/ready |

Grafana utiliza `GRAFANA_ADMIN_USER` y `GRAFANA_ADMIN_PASSWORD` del `.env`.
Sus valores de ejemplo son solo para desarrollo. En un volumen Grafana ya
inicializado, cambiar estas variables no restablece la contrasena existente.

## Backup y restauracion de PostgreSQL

Los scripts respaldan los esquemas `auth` y `hv`, no toda la base ni los
volumenes de Kafka, Redis o observabilidad. Cada esquema se captura por
separado; las dos copias no representan necesariamente el mismo instante.
Los roles, extensiones y dependencias externas al esquema no se incluyen.
Proteja los respaldos: pueden contener credenciales y datos personales, y
no deben agregarse al repositorio.

### Generar los respaldos

Para respaldar `auth` desde la raiz con Make y Bash disponibles:

```bash
make backup-auth
```

En Windows, Make usa Git Bash si esta instalado en
`%LOCALAPPDATA%\Programs\Git\bin\bash.exe`; de lo contrario, busca `bash` en
el PATH. Para otra ubicacion, indique `BASH` al ejecutar Make. Configure las
variables de origen indicadas abajo antes de ejecutar el target; si no define
`PGPASSWORD`, el script solicitara la contrasena.

Con Docker y Git Bash disponibles, desde PowerShell en la raiz del proyecto:

```powershell
cd D:\infraestructura
$bash = "$env:LOCALAPPDATA\Programs\Git\bin\bash.exe"

# Indique el contenedor, la base y el usuario de origen reales.
$env:CONTAINER = "app-postgres"
$env:DB_NAME = "BASE_ORIGEN"
$env:DB_USER = "USUARIO_ORIGEN"

& $bash .\postgres\script\backup-auth.sh
& $bash .\postgres\script\backup-hv.sh
```

En Linux, desde Bash:

```bash
cd /ruta/a/infraestructura
export CONTAINER=app-postgres
export DB_NAME=BASE_ORIGEN
export DB_USER=USUARIO_ORIGEN

bash postgres/script/backup-auth.sh
bash postgres/script/backup-hv.sh
```

Cada script solicita la contrasena si `PGPASSWORD` no esta definida y muestra
la carpeta creada con `structure.sql` y `data.sql`. El directorio por defecto
es `postgres/script`; puede definir `OUTPUT_DIR` para guardarlas en una
ubicacion protegida fuera del repositorio. Los scripts usan por defecto el
contenedor `app-postgres` y la base `enterprise`; el usuario es `postgres` para
auth y `admin` para hv. No usan las variables del `.env` de Compose.
`DB_HOST` y `DB_PORT` se interpretan desde el contenedor. Si usa `DB_SCHEMA`,
este reemplaza el esquema predeterminado del script.
Si Git esta instalado en otra ubicacion, ajuste la ruta de `$bash`.

### Restaurar los respaldos

Primero prepare una **base de destino existente**, los roles y extensiones
necesarios y cualquier dependencia de otros esquemas. El esquema incluido en
cada copia no debe existir en el destino. Revise las rutas y el destino antes
de ejecutar; restaure solo copias confiables.

```powershell
# En la misma sesion PowerShell, ajuste el destino antes de restaurar.
$env:CONTAINER = "app-postgres"
$env:DB_NAME = "BASE_DESTINO"
$env:DB_USER = "USUARIO_DESTINO"

$auth = (Resolve-Path "D:\ruta\al\respaldo_auth").Path -replace '\\', '/'
$hv = (Resolve-Path "D:\ruta\al\respaldo_hv").Path -replace '\\', '/'
& $bash .\postgres\script\restore-auth.sh $auth
& $bash .\postgres\script\restore-hv.sh $hv
```

En Linux, desde Bash en la raiz del proyecto:

```bash
export CONTAINER=app-postgres
export DB_NAME=BASE_DESTINO
export DB_USER=USUARIO_DESTINO

bash postgres/script/restore-auth.sh "/ruta/al/respaldo_auth"
bash postgres/script/restore-hv.sh "/ruta/al/respaldo_hv"
```

Si comienza una nueva sesion, vuelva a definir `$bash` como en el ejemplo de
backup. Use las carpetas que imprimieron los scripts de respaldo. Cada
restauracion carga estructura y datos en una transaccion independiente y
valida las claves foraneas despues de cargar los datos: si falla, se revierten
los cambios de ese esquema; no elimina esquemas existentes.
El nombre restaurado es el incluido en la copia.

## Operacion

```bash
# Detener y conservar datos
docker compose down

# Detener y eliminar todos los volumenes del app (destructivo)
docker compose down -v
```

El script `postgres/init/script.sql` solo se ejecuta cuando se crea `postgres-data`; para volver a cargar las filas semilla debe recrear el volumen. Los healthchecks se consultan con `docker compose ps`; `/health/*` permanece interno y no se publica por Traefik.

## Alcance y limites

- Es un entorno de demostracion y desarrollo, no una configuracion de produccion.
- El dashboard de Traefik usa `api.insecure=true` y los secretos de `.env.example` son valores de desarrollo.
- Antes de produccion se requieren TLS, gestion de secretos, control de acceso al dashboard, imagenes con versiones inmutables y alta disponibilidad.
- Traefik monta el socket Docker como solo lectura para descubrir servicios; aun asi es una superficie sensible y debe revisarse en entornos compartidos.
- No se usa Kubernetes/Istio porque esta etapa valida Compose, enrutamiento y observabilidad local.

## Referencias

- [OpenTelemetry](https://opentelemetry.io/docs/)
- [Prometheus](https://prometheus.io/docs/)
- [Grafana Loki](https://grafana.com/docs/loki/latest/)
- [Grafana Tempo](https://grafana.com/docs/tempo/latest/)
- [Traefik Proxy](https://doc.traefik.io/traefik/)