// Node 24. Usa el build actual de api-telemetria-fastify y una cuenta temporal.
// Ejecutar desde la raiz: node scripts/validate-login-flows.mjs
import { readFile, access, mkdir, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const api = resolve(root, 'services/api-telemetria-fastify');
const requireApi = createRequire(resolve(api, 'package.json'));
const fastify = requireApi('fastify');
const { Pool } = requireApi('pg');
const { hash } = requireApi('bcryptjs');
const { registerAuthRoutes } = await import(pathToFileURL(resolve(api, 'dist/src/interfaces/http/auth-routes.js')));
const { PostgresAuthRepository } = await import(pathToFileURL(resolve(api, 'dist/src/infrastructure/postgres-auth.js')));
const checks = [];
const record = (check, status, detail) => {
  checks.push({ check, status, detail });
  console.log(`${status}: ${check} - ${detail}`);
};
const exists = async (path) => access(path, constants.R_OK).then(() => true, () => false);
const readEnv = async (path) => {
  const source = await readFile(path, 'utf8').catch(() => '');
  return Object.fromEntries(source.split(/\r?\n/).flatMap((line) => {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    return match ? [[match[1], match[2].replace(/^(['"])(.*)\1$/, '$2')]] : [];
  }));
};
const env = { ...await readEnv(resolve(root, '.env')), ...process.env };
const database = new URL(env.AUTH_DATABASE_URL);
if (database.hostname === 'host.docker.internal') database.hostname = '127.0.0.1';
if (!['localhost', '127.0.0.1', '[::1]'].includes(database.hostname)) {
  throw new Error('Esta prueba crea una cuenta temporal y solo permite PostgreSQL local.');
}
const pool = new Pool({ connectionString: database.href, connectionTimeoutMillis: 5000 });
const app = fastify();
const fixtureId = randomInt(1_000_000_000, 2_000_000_000);
const username = `validation_${randomUUID()}`;
const password = randomBytes(24).toString('base64url');
let created = false;
let token;
let session;

try {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query("SELECT id_users_roles FROM auth.users_roles WHERE name = 'CONSUMER' AND permission IS NULL LIMIT 1");
    assert.ok(rows[0], 'Se requiere un rol CONSUMER sin permisos para la cuenta temporal.');
    await client.query('INSERT INTO auth.users (id_users, username, email, password, created_at, updated_at) VALUES ($1, $2, $3, $4, now(), now())',
      [fixtureId, username, `${username}@example.invalid`, await hash(password, 10)]);
    await client.query('INSERT INTO auth.users_validation (id_users_validation, id_users_roles, id_users, status, verified) VALUES ($1, $2, $1, 1, 1)', [fixtureId, rows[0].id_users_roles]);
    await client.query('COMMIT');
    created = true;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }

  await registerAuthRoutes(app, { repository: new PostgresAuthRepository(pool), secret: env.JWT_SECRET, expiresIn: 3600 });
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  const response = await fetch(`${address}/api/fastify/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password }),
  });
  assert.equal(response.status, 200);
  session = await response.json();
  token = session.token;
  assert.equal(typeof token, 'string');
  record('Login HTTP con PostgreSQL real', 'PASS', 'Cuenta temporal sin permisos; POST /login devuelve 200 y JWT. Servidor de autenticacion aislado de Kafka/Redis.');
  for (const route of ['me', 'menu']) {
    const valid = await fetch(`${address}/api/fastify/auth/${route}`, { headers: { Authorization: `Bearer ${token}` } });
    const invalid = await fetch(`${address}/api/fastify/auth/${route}`, { headers: { Authorization: 'Bearer invalid' } });
    assert.equal(valid.status, 200);
    assert.equal(invalid.status, 401);
    record(`HTTP /${route}`, 'PASS', 'JWT real aceptado (200); token invalido rechazado (401).');
  }

  // Prueba el helper real de transferencia. Simula almacenamiento/navegacion;
  // no reemplaza una prueba de navegador ni el backend de negocio.
  const { openModule } = await import(pathToFileURL(resolve(root, 'services/microFrontend/module-login/src/services/module-session.js')));
  const storage = new Map();
  let destination;
  globalThis.localStorage = { setItem: (key, value) => storage.set(key, value) };
  globalThis.window = { location: { assign: (path) => { destination = path; } } };
  for (const [module, key, path] of [['hv', 'conf_hv', '/web/frontHv/'], ['firma', 'conf', '/web/frontfirma/']]) {
    openModule(module, session, username);
    assert.equal(destination, path);
    const stored = JSON.parse(storage.get(key));
    assert.equal(stored.token, token);
    record(`Transferencia de sesion ${module}`, 'PASS', `Helper real guarda JWT en ${key} y selecciona ${path}; navegador simulado.`);
    if (!stored.user.value.identificacion) record(`Identidad de negocio ${module}`, module === 'hv' ? 'FAIL' : 'BLOCKED', module === 'hv' ? 'La respuesta enterprise no aporta identificacion, campo que HV necesita para cargar sus registros.' : 'Firma utiliza username como identificacion; falta confirmar su correspondencia con la persona de negocio en enterprise.');
  }
  delete globalThis.localStorage;
  delete globalThis.window;

  const hvRoot = env.HV_SOURCE_DIR || resolve(root, '../api_nodejs_fastify');
  if (await exists(resolve(hvRoot, 'src/plugins/jwt.mjs'))) {
    const requireHv = createRequire(resolve(hvRoot, 'package.json'));
    const createHv = requireHv('fastify');
    const { default: hvJwt } = await import(pathToFileURL(resolve(hvRoot, 'src/plugins/jwt.mjs')));
    const { default: records } = await import(pathToFileURL(resolve(hvRoot, 'src/routes/records.mjs')));
    const hvEnv = await readEnv(resolve(hvRoot, '.env'));
    const previousSecret = process.env.JWT_SECRET;
    const hv = createHv();
    try {
      process.env.JWT_SECRET = hvEnv.JWT_SECRET || 'supersecret';
      await hv.register(hvJwt);
      hv.get('/validation/protected', { onRequest: [hv.authenticate] }, async () => ({ ok: true }));
      // Reproduce el registro del index.mjs encontrado: las opciones de register
      // no instalan por si solas un hook en las rutas de records.mjs.
      hv.decorate('pg', pool);
      await hv.register(records, { prefix: '/records', onRequest: [hv.authenticate] });
      const verified = await hv.inject({ url: '/validation/protected', headers: { authorization: `Bearer ${token}` } });
      const invalid = await hv.inject({ url: '/validation/protected', headers: { authorization: 'Bearer invalid' } });
      assert.equal(invalid.statusCode, 401);
      record('JWT en plugin del backend HV candidato', verified.statusCode === 200 ? 'PASS' : 'FAIL', `Middleware real de ${hvRoot}: token enterprise ${verified.statusCode}; token invalido ${invalid.statusCode}.`);
      const lookup = await hv.inject({ url: `/records/buscar/${username}` });
      record('Proteccion de records en backend HV candidato', lookup.statusCode === 401 ? 'PASS' : 'FAIL', `Registro de rutas reproducido desde index.mjs; consulta de identificacion inexistente sin token devuelve ${lookup.statusCode}.`);
    } finally {
      if (previousSecret === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = previousSecret;
      await hv.close();
    }
    record('Secretos configurados HV y enterprise', (hvEnv.JWT_SECRET || 'supersecret') === env.JWT_SECRET ? 'PASS' : 'FAIL', 'Comparacion local de claves; no se muestran valores ni se modifican configuraciones.');
    const alignedHv = createHv();
    try {
      process.env.JWT_SECRET = env.JWT_SECRET;
      await alignedHv.register(hvJwt);
      alignedHv.get('/validation/protected', { onRequest: [alignedHv.authenticate] }, async () => ({ ok: true }));
      const response = await alignedHv.inject({ url: '/validation/protected', headers: { authorization: `Bearer ${token}` } });
      assert.equal(response.statusCode, 200);
      record('Compatibilidad HV con secreto alineado en memoria', 'PASS', 'El mismo middleware acepta el JWT (200) al usar la clave enterprise; no implica configuracion aplicada ni autorizacion de operaciones de negocio.');
    } finally {
      if (previousSecret === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = previousSecret;
      await alignedHv.close();
    }
  } else record('Backend HV', 'BLOCKED', 'No se encontro el codigo del middleware para ejecutarlo.');

  const firmaRoot = env.FIRMA_BACKEND_SOURCE_DIR || resolve(root, '../Backend-GenteUtil-Firma/BackEnd-GenteUtil');
  const middleware = resolve(firmaRoot, 'app/Http/Middleware/JwtMiddleware.php');
  if (await exists(middleware) && await exists(resolve(firmaRoot, 'vendor/autoload.php')) && env.PHP_BINARY) {
    const firmaEnv = await readEnv(resolve(firmaRoot, '.env'));
    const php = String.raw`
function env($name, $default = null) { $value = getenv($name); return $value === false ? $default : $value; }
function response() { return new class { function json($data, $status) { return ['status' => $status, 'decode_error' => $GLOBALS['validationDecodeError'] ?? null, 'modern_api_accepted' => $GLOBALS['validationModernAccepted'] ?? false]; } }; }
require getenv('VALIDATION_AUTOLOAD');
require getenv('VALIDATION_MIDDLEWARE');
$GLOBALS['validationToken'] = stream_get_contents(STDIN);
try {
  Firebase\JWT\JWT::decode($GLOBALS['validationToken'], getenv('JWT_SECRET'), ['HS256']);
} catch (Throwable $error) {
  $known = ['"kid" empty, unable to lookup correct key' => 'key_argument_incompatible', 'Signature verification failed' => 'signature_mismatch', 'Key may not be empty' => 'empty_key'];
  $GLOBALS['validationDecodeError'] = $known[$error->getMessage()] ?? get_class($error);
}
try {
  Firebase\JWT\JWT::decode($GLOBALS['validationToken'], new Firebase\JWT\Key(getenv('JWT_SECRET'), 'HS256'));
  $GLOBALS['validationModernAccepted'] = true;
} catch (Throwable $error) { $GLOBALS['validationModernAccepted'] = false; }
class ValidationRequest {
  function get($key) { return null; }
  function header($key) { return $key === 'Authorization' ? 'Bearer '.$GLOBALS['validationToken'] : null; }
}
try {
  $result = (new App\Http\Middleware\JwtMiddleware)->handle(new ValidationRequest, function ($request) { return ['status' => 200]; });
  echo json_encode($result);
} catch (Throwable $error) { echo json_encode(['status' => 500, 'error_type' => get_class($error)]); }
`;
    const result = spawnSync(env.PHP_BINARY, ['-r', php], { encoding: 'utf8', input: token, timeout: 15000,
      env: { ...process.env, JWT_SECRET: firmaEnv.JWT_SECRET || '', VALIDATION_AUTOLOAD: resolve(firmaRoot, 'vendor/autoload.php'), VALIDATION_MIDDLEWARE: middleware } });
    let decoded;
    try { decoded = JSON.parse(result.stdout || '{}'); }
    catch { decoded = { status: 500, error_type: 'PHP execution error' }; }
    record('JWT en middleware de firma candidato', decoded.status === 200 ? 'PASS' : 'FAIL', `Middleware PHP real de ${firmaRoot}: estado ${decoded.status ?? 'sin respuesta'}, tipo ${decoded.error_type ?? 'ninguno'}. No se ejecutan operaciones de firma.`);
    record('Secretos configurados firma y enterprise', firmaEnv.JWT_SECRET === env.JWT_SECRET ? 'PASS' : 'FAIL', 'Comparacion local de claves; no se muestran valores ni se modifican configuraciones.');
    const aligned = spawnSync(env.PHP_BINARY, ['-r', php], { encoding: 'utf8', input: token, timeout: 15000,
      env: { ...process.env, JWT_SECRET: env.JWT_SECRET, VALIDATION_AUTOLOAD: resolve(firmaRoot, 'vendor/autoload.php'), VALIDATION_MIDDLEWARE: middleware } });
    let alignedResult;
    try { alignedResult = JSON.parse(aligned.stdout || '{}'); }
    catch { alignedResult = { status: 500, error_type: 'PHP execution error' }; }
    record('Compatibilidad firma con secreto alineado en memoria', alignedResult.status === 200 ? 'PASS' : 'FAIL', `Mismo middleware con clave enterprise: ${alignedResult.status ?? 'sin respuesta'}; diagnostico ${alignedResult.decode_error ?? 'ninguno'}. No implica configuracion aplicada ni operacion de firma.`);
    record('Libreria PHP con API Key y secreto enterprise', alignedResult.modern_api_accepted ? 'PASS' : 'FAIL', 'Diagnostico aislado con JWT::decode(token, new Key(secret, HS256)); no se modifica el middleware real.');
  } else record('Middleware de firma', 'BLOCKED', 'Falta el codigo, vendor/autoload.php o PHP_BINARY para ejecutar el middleware.');

  for (const [name, path] of [['Pantalla HV', 'services/microFrontend/module-hv'], ['Pantalla firma', 'services/microFrontend/module-firma'], ['Lockfile login requerido por Docker', 'services/microFrontend/module-login/pnpm-lock.yaml']]) {
    const found = await exists(resolve(root, path));
    record(name, found ? 'PASS' : 'FAIL', found ? `${path} existe.` : `${path} no existe en este checkout.`);
  }
  for (const path of ['/web/login/', '/web/frontHv/', '/web/frontfirma/', '/web/hv/api/records/buscar/validation-not-a-real-person']) {
    try {
      const result = await fetch(`http://127.0.0.1:8000${path}`, { signal: AbortSignal.timeout(3000), redirect: 'manual' });
      record(`Gateway ${path}`, result.ok ? 'PASS' : 'FAIL', `HTTP ${result.status}.`);
    } catch { record(`Gateway ${path}`, 'BLOCKED', 'Gateway local en puerto 8000 no disponible.'); }
  }
} catch (error) {
  // Evita imprimir errores de conexion que puedan contener credenciales.
  record('Ejecucion de validacion', 'FAIL', `Se interrumpio por ${error.name}; no se imprime el mensaje para proteger datos de conexion.`);
} finally {
  try {
    if (created) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('DELETE FROM auth.users_validation WHERE id_users = $1', [fixtureId]);
        await client.query('DELETE FROM auth.users WHERE id_users = $1 AND username = $2', [fixtureId, username]);
        await client.query('COMMIT');
        const { rows } = await client.query('SELECT count(*)::int AS count FROM auth.users WHERE username = $1', [username]);
        assert.equal(rows[0].count, 0);
      } catch (error) { await client.query('ROLLBACK'); throw error; }
      finally { client.release(); }
      record('Limpieza de cuenta temporal', 'PASS', 'Usuario y validacion eliminados.');
    }
  } finally {
    await app.close();
    await pool.end();
    await mkdir(resolve(root, 'output'), { recursive: true });
    await writeFile(resolve(root, 'output/login-flow-validation.json'), JSON.stringify({
      at: new Date().toISOString(), complete: false,
      scope: 'Login HTTP real y PostgreSQL real; transferencia simulada; middlewares candidatos locales. Sin prueba de navegador ni operaciones de negocio.',
      checks,
    }, null, 2) + '\n');
  }
}
process.exitCode = checks.some(({ status }) => status !== 'PASS') ? 1 : 0;
