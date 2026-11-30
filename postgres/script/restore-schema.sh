#!/usr/bin/env bash
set -euo pipefail

# Restaura los archivos generados por los scripts de backup en una base preparada.
CONTAINER="${CONTAINER:-app-postgres}"
DB_HOST="${DB_HOST:-127.0.0.1}"
DB_PORT="${DB_PORT:-5432}"
DB_NAME="${DB_NAME:-enterprise}"
DB_USER="${DB_USER:-postgres}"

if [[ $# -ne 1 ]]; then
  echo "Uso: bash ${0##*/} <carpeta-del-respaldo>" >&2
  exit 1
fi

backup_dir="$1"
for backup_file in "$backup_dir/structure.sql" "$backup_dir/data.sql"; do
  if [[ ! -r "$backup_file" || ! -s "$backup_file" ]] ||
     ! grep -q '^-- PostgreSQL database dump complete' "$backup_file"; then
    echo "Error: respaldo ausente o incompleto: $backup_file" >&2
    exit 1
  fi
done

command -v docker >/dev/null 2>&1 || { echo 'Error: Docker no esta disponible.' >&2; exit 1; }
if [[ -z "${PGPASSWORD:-}" ]]; then
  read -r -s -p "Clave de PostgreSQL para $DB_USER: " PGPASSWORD
  printf '\n'
fi
export PGPASSWORD
umask 077
combined_file="$(mktemp)"
cleanup() {
  unset PGPASSWORD
  rm -f -- "$combined_file" "$combined_file.fk"
}
trap cleanup EXIT

# pg_restore genera las claves foraneas en la estructura, antes de los datos.
# Aplazarlas permite cargar los COPY en cualquier orden y validarlas al final.
: > "$combined_file.fk"
awk -v deferred="$combined_file.fk" '
  /^-- Name: .*; Type: FK CONSTRAINT; / { collecting = 1 }
  collecting && (/^-- Name: .*; Type: [^;]+; / && !/; Type: FK CONSTRAINT; / ||
                 /^-- PostgreSQL database dump complete/ || /^\\unrestrict /) {
    collecting = 0
  }
  { if (collecting) print >> deferred; else print }
' "$backup_dir/structure.sql" > "$combined_file"
cat -- "$backup_dir/data.sql" "$combined_file.fk" >> "$combined_file"
printf 'Restaurando en %s, base %s, usuario %s.\n' "$CONTAINER" "$DB_NAME" "$DB_USER"
docker exec -i --env PGPASSWORD "$CONTAINER" psql \
  --host="$DB_HOST" --port="$DB_PORT" --username="$DB_USER" \
  --dbname="$DB_NAME" --no-password -X --single-transaction \
  -v ON_ERROR_STOP=1 < "$combined_file"
echo 'Restauracion completada.'
