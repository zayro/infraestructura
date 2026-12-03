# Login con enterprise.auth

El login consulta las tablas existentes; no restaura el backup ni modifica usuarios.
Se requiere Node.js 24 o superior. Las claves deben ser hashes bcrypt `$2a$`,
`$2b$` o `$2y$`. Se rechazan las claves en texto plano. Para iniciar sesion el
usuario necesita al menos un rol en `auth.users_validation` con `status = 1` y
`verified = 1`; solo esos roles aportan permisos y menus.

## Configuracion

Para Docker Compose, definir en el `.env` de la raiz de infraestructura:

```dotenv
AUTH_DATABASE_URL=postgresql://postgres:REEMPLAZAR@host.docker.internal:5432/enterprise
JWT_SECRET=REEMPLAZAR_POR_UN_SECRETO_ALEATORIO_DE_AL_MENOS_32_BYTES
AUTH_TOKEN_TTL_SECONDS=3600
```

Generar el secreto con `openssl rand -hex 32`. Traefik y Fastify deben recibir
el mismo `JWT_SECRET`. `DATABASE_URL` sigue correspondiendo a los datos de
telemetria; `AUTH_DATABASE_URL` permite usar enterprise por separado. Si no se
define esta ultima variable, se usa `DATABASE_URL`. Nunca publicar el `.env`.

Si el contenedor `pgdata` publica `enterprise` en el puerto 5432 del host,
configure `POSTGRES_HOST_PORT=5433` en el `.env` de infraestructura para
ejecutar ambos PostgreSQL simultaneamente con `make up`. No hace falta
restaurar el backup si se apunta a la base enterprise existente.

## Restaurar una copia de auth o hv

Ejecute con Bash y Docker, indicando la carpeta generada por el backup:

```bash
# Copia generada por backup-auth.sh
bash postgres/script/restore-auth.sh /ruta/a/enterprise_auth_fecha

# Copia generada por backup-hv.sh
bash postgres/script/restore-hv.sh /ruta/a/enterprise_hv_fecha
```

Se usan por defecto el contenedor `app-postgres`, la base `enterprise` y el usuario
`postgres`. Se pueden cambiar con `CONTAINER`, `DB_NAME`, `DB_USER`, `DB_HOST`
y `DB_PORT`, igual que en el backup; host y puerto se interpretan dentro del
contenedor. La clave se solicita si `PGPASSWORD` no esta definida.

La base de destino debe existir y no contener el esquema restaurado. Antes de
ejecutar, prepare los roles, extensiones y dependencias de otros esquemas que
requiera la copia. Estructura y datos se cargan en una sola transaccion: ante
un error se revierten los cambios. No se eliminan esquemas existentes. El
nombre del esquema es el incluido en la copia, no se puede cambiar al restaurar.
Restaure solo archivos confiables y protejalos: pueden contener credenciales
y datos personales. No agregue las copias al repositorio.

Para ejecutar sin Docker, definir las variables del `.env.example` de este
servicio en el entorno (usar `localhost` como host de enterprise). Redis,
Kafka y el PostgreSQL de telemetria deben estar disponibles para iniciar `app.ts`.

## Endpoints

| Metodo | Ruta                   | Autorizacion                                   |
| ------ | ---------------------- | ---------------------------------------------- |
| POST   | `/api/fastify/auth/login` | Publico; 10 intentos por minuto y direccion IP |
| GET    | `/api/fastify/auth/me`    | `Authorization: Bearer <token>`                |
| GET    | `/api/fastify/auth/menu`  | `Authorization: Bearer <token>`                |

```bash
curl -X POST http://localhost/api/fastify/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"username":"TU_USUARIO","password":"TU_CLAVE"}'

curl http://localhost/api/fastify/auth/me -H "Authorization: Bearer $TOKEN"
curl http://localhost/api/fastify/auth/menu -H "Authorization: Bearer $TOKEN"
```

Login devuelve `token`, `access_token` (el mismo JWT), `token_type`, `expires_in`,
`user`, `roles` y `conf: { permissions, menu }`. Los JWT usan HS256, emisor
`enterprise-auth`, audiencia `module-login` y caducan por defecto en una hora.
`/me` y `/menu` vuelven a consultar los roles activos. Las credenciales invalidas
y cuentas no habilitadas devuelven el mismo error 401; solicitudes invalidas 400,
demasiados intentos 429 y fallos de base de datos 503 sin detalles internos.

El limite de intentos es local a cada proceso. Detras de Traefik, sin configurar
proxies de confianza, se aplica a la IP del proxy; configurar `trustProxy` solo
con proxies de confianza si se necesita distinguir clientes. El gateway aporta
su propio limite adicional.

## module-login

La pantalla principal usa este login para ambos modulos y conserva la redireccion
y las claves de almacenamiento `conf_hv` y `conf`. Guarda tambien `conf` con el
menu y los permisos. Por defecto llama `/api/fastify/auth` en el mismo origen.
En desarrollo, el proxy de autenticacion de Vite apunta a `http://localhost:8000`;
se puede usar `VITE_AUTH_TARGET` para cambiar ese destino.
`VITE_AUTH_API_URL` permite cambiar
la ruta base publica. No incluir credenciales de PostgreSQL en variables `VITE_*`.

La sesion autentica usuarios de enterprise. Los servicios de HV y firma deben
aceptar el mismo contrato JWT y los identificadores de enterprise para autorizar
sus propias operaciones; la redireccion no convierte el JWT a sus sesiones previas.
El cierre de sesion se realiza eliminando el token del cliente; no hay renovacion
ni revocacion individual de JWT en estos endpoints.

## Validacion

En el servicio API: `npm run check`. En `module-login`: `npm run build`.
Las pruebas HTTP usan cuentas sinteticas; no cambian la base real.

### Comprobacion anterior a la integracion de HV en Fastify

Se ejecuto `scripts/validate-login-flows.mjs` desde infraestructura con una cuenta
temporal CONSUMER en enterprise, eliminada y comprobada al terminar. Esta prueba
adicional si inserta temporalmente un usuario y su validacion; no modifica cuentas
existentes. Usa el build de Fastify, PostgreSQL real y un servidor HTTP local de
autenticacion aislado de Kafka y Redis. La transferencia de almacenamiento y
redireccion se prueba con el helper real y un navegador simulado.

- Login, `/me` y `/menu`: correctos; el token invalido se rechaza.
- HV: falta `user.identificacion` para consultar los registros.
- Backend HV candidato `D:/GitHub/api_nodejs_fastify`: su clave configurada es
  diferente; rechaza el JWT con 401. El middleware acepta el mismo JWT si se
  alinea la clave solo en memoria. Al reproducir el registro de sus rutas de
  records, una consulta sin token devuelve 200: el hook de autenticacion no queda
  aplicado por las opciones de `register`.
- Backend firma candidato `D:/GitHub/Backend-GenteUtil-Firma/BackEnd-GenteUtil`:
  clave diferente y llamada antigua a `JWT::decode` incompatible con la libreria
  instalada. El middleware devuelve 400 incluso con la clave alineada. La
  llamada con `new Key(secret, 'HS256')` si acepta el JWT en una prueba aislada.
- Firma utiliza username como identificacion: falta establecer su correspondencia
  con la persona de negocio de enterprise.
- El gateway en el puerto 8000 no esta disponible. No se ejecuto el recorrido
  completo en navegador ni una operacion real de HV o firma.

Los repositorios de backend encontrados son candidatos; falta confirmar que sean
los usados por este despliegue. Sus archivos y secretos no fueron modificados.
El resultado de aquella comprobacion fue **no aprobado**. El detalle historico sin tokens ni contrasenas queda
en `output/login-flow-validation.json` de infraestructura.

### Flujo actual module-login → module-hv → Fastify

HV utiliza `/api/fastify/records` en desarrollo y produccion, con el JWT recibido
del login en `conf_hv`. En desarrollo su proxy apunta al gateway de puerto 8000
y conserva `/api/fastify`. El helper lee el token vigente en cada peticion y ante
un 401 vuelve al login. Los endpoints de registros usan la conexion enterprise
de `AUTH_DATABASE_URL`; el gateway exige JWT para leer y escribir.

La sesion conserva `identificacion` o `nroidentificacion` cuando existen. Como el
esquema auth actual no tiene documento, un username compuesto solo de digitos
se usa como identificacion. Para usernames textuales HV permite ingresar el
documento en Informacion Personal y lo conserva en la sesion al guardar.
`id_users` nunca se convierte en documento.

Para probar con `pgdata` atendiendo enterprise en 5432:

```powershell
docker compose -f docker-compose.yml -f compose/hv-test.yml up -d --build app-fastify-service microfrontend
docker compose -f docker-compose.yml -f compose/hv-test.yml up -d --no-deps traefik
node scripts/validate-hv-flow.mjs
```

El override publica el PostgreSQL auxiliar en 5433 para evitar conflicto con
`pgdata`. Se requiere `AUTH_DATABASE_URL` apuntando a enterprise y el mismo
`JWT_SECRET` para Fastify y Traefik. En Docker la base del host se alcanza con
`host.docker.internal`. El gateway sirve el login en
`http://localhost:8000/web/login/?module=hv` y HV en `/web/frontHv/`.

La prueba actual fue aprobada por HTTP real a traves de Traefik y el proceso
completo de Fastify con sus dependencias. Comprueba login valido e invalido,
sesion y menu, rechazo de consultas y escrituras sin JWT o con firma alterada,
validacion del cuerpo, creacion (201), actualizacion (200), lectura posterior y
persistencia en PostgreSQL sin duplicados. La transferencia del helper real
del frontend se ejecuta con almacenamiento y navegacion simulados; no es una
prueba visual de navegador. Los builds de login y HV se compilaron en Docker.

El script crea una cuenta temporal CONSUMER sin permisos y una hoja de vida
temporal, y elimina ambas al terminar. No cambia usuarios ni registros existentes.
El informe sin claves, tokens ni datos personales se guarda en
`output/hv-flow-validation.json`. Firma queda fuera de esta prueba actual.
