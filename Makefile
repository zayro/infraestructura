REBUILD_SERVICES = app-fastapi-service app-fastify-service microfrontend traefik \
	otel-collector prometheus loki tempo grafana cadvisor kafka-exporter \
	postgres redis kafka kafka-init kafka-ui
REBUILD_TARGETS = $(addprefix rebuild-,$(REBUILD_SERVICES))

ifeq ($(OS),Windows_NT)
ifneq ($(wildcard $(LOCALAPPDATA)/Programs/Git/bin/bash.exe),)
BASH ?= $(LOCALAPPDATA)/Programs/Git/bin/bash.exe
endif
endif
BASH ?= bash

.PHONY: up down reset ps logs traefik-logs backup-auth token token-admin token-user postman-tokens test-ok test-unauthorized test-fail $(REBUILD_TARGETS)

up:
	docker compose up -d --build

$(REBUILD_TARGETS): rebuild-%:
	docker compose up -d --no-deps --build --force-recreate $*

down:
	docker compose down

reset:
	docker compose down -v

ps:
	docker compose ps

logs:
	docker compose logs -f traefik app-fastapi-service app-fastify-service otel-collector

traefik-logs:
	docker compose logs -f traefik

backup-auth:
	"$(BASH)" postgres/script/backup-auth.sh

# Generacion ligera de tokens JWT para pruebas RBAC (zero dependencias externas)
TOKEN_CMD = python scripts/jwt_tool.py generate --sub app-service --roles service
TOKEN_ADMIN_CMD = python scripts/jwt_tool.py generate --sub app-admin --roles admin,user
TOKEN_USER_CMD = python scripts/jwt_tool.py generate --sub app-user --roles user

token:
	@$(TOKEN_CMD)

token-admin:
	@$(TOKEN_ADMIN_CMD)

token-user:
	@$(TOKEN_USER_CMD)

# Genera los 3 tokens y actualiza las variables de postman/app-etapa1.postman_collection.json
postman-tokens:
	python scripts/update_postman_tokens.py

test-ok:
	curl -H "Authorization: Bearer $$($(TOKEN_CMD))" "http://localhost:8000/api/fastify?delay_ms=150&fail=0"

app-fastapi:
	curl -H "Authorization: Bearer $$($(TOKEN_ADMIN_CMD))" "http://localhost:8000/api/fastapi?delay_ms=50&fail=0"

test-fastify:
	curl -H "Authorization: Bearer $$($(TOKEN_CMD))" "http://localhost:8000/api/fastify?delay_ms=50&fail=0"

test-public-fastapi:
	curl -i "http://localhost:8000/api/fastapi/public"

test-public-fastify:
	curl -i "http://localhost:8000/api/fastify/public"

test-public: test-public-fastapi test-public-fastify

test-unauthorized:
	curl -i "http://localhost:8000/api/fastify"

test-fail:
	curl -i -H "Authorization: Bearer $$($(TOKEN_CMD))" "http://localhost:8000/api/fastify?delay_ms=100&fail=1"
