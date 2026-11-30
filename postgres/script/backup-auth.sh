#!/usr/bin/env bash
set -euo pipefail

# Ejecutar con Bash y Docker disponibles. Usa las herramientas del contenedor PostgreSQL.
# PGPASSWORD se solicita si no esta definida; no se guarda en este archivo.
# Opcional: CONTAINER=pgdata DB_NAME=enterprise DB_USER=postgres ./backup-auth.sh
# DB_HOST y DB_PORT se interpretan dentro del contenedor.
CONTAINER="${CONTAINER:-app-postgres}"
DB_HOST="${DB_HOST:-127.0.0.1}"
DB_PORT="${DB_PORT:-5432}"
DB_NAME="${DB_NAME:-enterprise}"
DB_USER="${DB_USER:-postgres}"
DB_SCHEMA="${DB_SCHEMA:-auth}"
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
OUTPUT_DIR="${OUTPUT_DIR:-$SCRIPT_DIR}"

command -v docker >/dev/null 2>&1 || { echo 'Error: Docker no esta disponible.' >&2; exit 1; }
if [[ -z "${PGPASSWORD:-}" ]]; then
  read -r -s -p "Clave de PostgreSQL para $DB_USER: " PGPASSWORD
  printf '\n'
fi
export PGPASSWORD
umask 077
mkdir -p -- "$OUTPUT_DIR"
backup_dir="$(mktemp -d "$OUTPUT_DIR/${DB_NAME}_${DB_SCHEMA}_$(date +%Y%m%d_%H%M%S)_XXXXXX")"
completed=false

cleanup() {
  unset PGPASSWORD
  rm -f -- "$backup_dir/snapshot.dump"
  if [[ "$completed" != true ]]; then
    rm -f -- "$backup_dir/structure.sql" "$backup_dir/data.sql"
    rmdir -- "$backup_dir"
  fi
}
trap cleanup EXIT

# Una sola captura mantiene estructura y datos en el mismo punto en el tiempo.
# Las comillas internas seleccionan el nombre exacto del esquema.
schema_pattern="\"${DB_SCHEMA//\"/\"\"}\""
docker exec --env PGPASSWORD "$CONTAINER" pg_dump \
  --host="$DB_HOST" --port="$DB_PORT" --username="$DB_USER" \
  --dbname="$DB_NAME" --schema="$schema_pattern" --strict-names \
  --format=custom --no-password > "$backup_dir/snapshot.dump"

docker exec -i "$CONTAINER" pg_restore --schema-only --file=- \
  < "$backup_dir/snapshot.dump" > "$backup_dir/structure.sql"
docker exec -i "$CONTAINER" pg_restore --data-only --file=- \
  < "$backup_dir/snapshot.dump" > "$backup_dir/data.sql"

for backup_file in "$backup_dir/structure.sql" "$backup_dir/data.sql"; do
  if [[ ! -s "$backup_file" ]] || ! grep -q '^-- PostgreSQL database dump complete' "$backup_file"; then
    echo "Error: respaldo incompleto: $backup_file" >&2
    exit 1
  fi
done

completed=true
printf 'Estructura: %s\nDatos: %s\n' "$backup_dir/structure.sql" "$backup_dir/data.sql"
# Para restaurar en una base vacia con los roles y dependencias necesarios:
# docker exec -i --env PGPASSWORD "$CONTAINER" psql --host="$DB_HOST" --port="$DB_PORT" --username="$DB_USER" --dbname="$DB_NAME" --no-password -X -v ON_ERROR_STOP=1 < structure.sql
# docker exec -i --env PGPASSWORD "$CONTAINER" psql --host="$DB_HOST" --port="$DB_PORT" --username="$DB_USER" --dbname="$DB_NAME" --no-password -X -v ON_ERROR_STOP=1 < data.sql
