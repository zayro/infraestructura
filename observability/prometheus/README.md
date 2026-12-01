# Prometheus

`prometheus.yml` indica a Prometheus que recoja metricas cada cinco segundos y evalua reglas con la misma frecuencia. Carga las reglas de alerta de `rules/*.yml`, copiadas a la imagen durante el build.

## Objetivos configurados

| Trabajo (`job_name`) | Destino interno | Informacion recogida |
|---|---|---|
| `kafka` | `kafka-exporter:9308/metrics` | Brokers, topics, particiones y retraso de consumidores. |
| `traefik` | `traefik:8082/metrics` | Trafico de entrada, estados HTTP y latencia del proxy. |
| `test-fastapi-service` | `test-fastapi-service:8083/metrics` | Metricas de la aplicacion FastAPI. |
| `app-fastify-service` | `app-fastify-service:8084/metrics` | Metricas de la aplicacion Fastify. |
| `cadvisor` | `cadvisor:8080/metrics` | CPU, memoria y uso de los contenedores Docker. |

Todos los destinos son servicios de Docker Compose dentro de `app-observability-net`. Prometheus publica `http://localhost:9090` y almacena datos en `prometheus-data`. Compose limita la retencion a tres dias mediante `--storage.tsdb.retention.time=3d`.

## Alertas de disponibilidad

La regla `InstanceDown` (`rules/availability.yml`) genera una alerta de severidad `critical` por cada destino cuyo `up == 0` se mantenga durante un minuto. Aplica a los cinco trabajos anteriores y a cualquier nuevo destino que se incorpore a `scrape_configs`.

Abra `http://localhost:9090/alerts` para ver los estados `Inactive`, `Pending` (fallo detectado durante menos de un minuto) y `Firing` (fallo sostenido). La alerta incluye `job` e `instance` y se resuelve en la siguiente evaluacion tras un scrape exitoso. La deteccion tambien depende del intervalo de scrape y de su timeout.

Para aplicar cambios desde la raiz del repositorio:

```bash
docker compose up -d --build --no-deps prometheus
```

Las alertas se consultan solo en Prometheus; no se configura Alertmanager ni se envian notificaciones externas.

`up == 0` indica que no se pudo recoger el endpoint de metricas: puede deberse a una caida del servicio, del exporter o de la red. En particular, el trabajo `kafka` comprueba el exporter, no garantiza la salud del broker. Esta regla no comprueba directamente PostgreSQL, Redis ni otros contenedores sin un destino de scrape. Tampoco detecta destinos eliminados de la configuracion. Si cae el host que ejecuta Prometheus o el propio Prometheus, se necesita monitorizacion externa para avisar.

Esta configuracion no descubre contenedores dinamicamente ni raspa el Collector. Para incorporar un servicio, agregue un `scrape_config` que apunte a su endpoint `/metrics` y reconstruya Prometheus.

## Validacion de reglas

Desde la raiz del repositorio, usando la imagen de Prometheus ya construida:

```bash
docker compose run --rm --no-deps --entrypoint promtool prometheus check config /etc/prometheus/prometheus.yml
docker compose run --rm --no-deps --entrypoint promtool -v "./observability/prometheus:/tests:ro" -w /tests prometheus test rules tests/availability.test.yml
```

La prueba comprueba que una caida sostenida dispara la alerta al minuto, que un corte breve no la dispara, que un destino sano no alerta y que la recuperacion la resuelve.

## Comprobacion y consultas

Abra `http://localhost:9090/targets`: todos los trabajos deben aparecer como `UP`.

```promql
sum by (service) (rate(app_http_requests_total[1m]))

histogram_quantile(
  0.95,
  sum by (le, service) (rate(app_http_request_duration_seconds_bucket[5m]))
)
```

La fuente de datos se aprovisiona en Grafana; vea [`../grafana/README.md`](../grafana/README.md).

Referencias oficiales: [reglas de alerta](https://prometheus.io/docs/prometheus/latest/configuration/alerting_rules/) y [pruebas con promtool](https://prometheus.io/docs/prometheus/latest/configuration/unit_testing_rules/).
