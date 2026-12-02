# URLs de frontend y backend

Las aplicaciones se acceden desde el navegador a través de Traefik en
`http://localhost:8000`. Los servicios internos no publican sus puertos
directamente al host.

## Frontend

La URL de entrada del microfrontend es
**[http://localhost:8000/web/login/](http://localhost:8000/web/login/)**.

También están configuradas estas rutas:

- **HV:** [http://localhost:8000/web/frontHv/](http://localhost:8000/web/frontHv/)
- **Firma:** [http://localhost:8000/web/frontfirma/](http://localhost:8000/web/frontfirma/)

Inicia sesión desde Login y selecciona el módulo que quieres abrir. HV y Firma
usan la sesión del login central.

## Backend

Las API se enrutan por el mismo gateway y puerto:

| Servicio | URL base | Endpoint de ejemplo |
|---|---|---|
| FastAPI | `http://localhost:8000/api/fastapi` | [http://localhost:8000/api/fastapi/public](http://localhost:8000/api/fastapi/public) |
| Fastify | `http://localhost:8000/api/fastify` | [http://localhost:8000/api/fastify/public](http://localhost:8000/api/fastify/public) |

Las rutas `/api/fastapi/public` y `/api/fastify/public` son públicas y no requieren
JWT. Las demás rutas de ambas API requieren un token JWT. Por ejemplo:

- FastAPI: `GET http://localhost:8000/api/fastapi`
- Fastify: `GET http://localhost:8000/api/fastify`

Para una petición protegida, envía el token en la cabecera
`Authorization: Bearer <token>`. Los puertos internos de los servicios (8083 y
8084) no se publican al host; utiliza las URL de Traefik indicadas arriba.

## Comunicación desde el microfrontend

El microfrontend y las API comparten el origen `http://localhost:8000`. Desde
cualquiera de los módulos se pueden llamar las rutas con una URL relativa, por
ejemplo `fetch('/api/fastapi/public')` o `fetch('/api/fastify/public')`. En
desarrollo con Vite, el proxy de cada módulo reenvía estos prefijos a Traefik;
en Docker Compose las peticiones llegan directamente al gateway. No hace falta
configurar CORS. Las rutas protegidas deben incluir el JWT en la cabecera
`Authorization`.