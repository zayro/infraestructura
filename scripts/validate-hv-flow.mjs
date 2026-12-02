// Node 24. Ejecutar con el entorno Compose activo: node scripts/validate-hv-flow.mjs
// Usa una cuenta temporal, el gateway real y PostgreSQL; limpia sus datos al salir.
import assert from 'node:assert/strict';
import { randomBytes, randomInt } from 'node:crypto';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const requireApi = createRequire(resolve(root, 'services/api-telemetria-fastify/package.json'));
const { Pool } = requireApi('pg');
const { hash } = requireApi('bcryptjs');
const env = Object.fromEntries((await readFile(resolve(root, '.env'), 'utf8'))
  .split(/\r?\n/).flatMap((line) => {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    return match ? [[match[1], match[2].replace(/^(['"])(.*)\1$/, '$2')]] : [];
  }));
const database = new URL(process.env.AUTH_DATABASE_URL || env.AUTH_DATABASE_URL);
if (database.hostname === 'host.docker.internal') database.hostname = '127.0.0.1';
assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(database.hostname), 'La prueba solo admite PostgreSQL local.');
const gateway = process.env.HV_E2E_BASE_URL || 'http://localhost:8000';
assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(new URL(gateway).hostname), 'El gateway de prueba debe ser local.');
const pool = new Pool({ connectionString: database.href, connectionTimeoutMillis: 5000 });
const fixtureId = randomInt(1_000_000_000, 2_000_000_000);
const identificacion = `990${randomInt(10_000_000, 99_999_999)}`;
const password = randomBytes(24).toString('base64url');
const checks = [];
let created = false;
let ownsRecord = false;
let token;
const check = (name) => { checks.push({ check: name, status: 'PASS' }); console.log(`PASS: ${name}`); };
const request = async (path, { method = 'GET', payload, authenticated = true, bearer = token } = {}) => {
  const response = await fetch(`${gateway}${path}`, {
    method,
    headers: {
      ...(payload ? { 'Content-Type': 'application/json' } : {}),
      ...(authenticated && bearer ? { Authorization: `Bearer ${bearer}` } : {}),
    },
    ...(payload ? { body: JSON.stringify(payload) } : {}),
    signal: AbortSignal.timeout(15000),
  });
  return { status: response.status, body: await response.text() };
};

try {
  for (const path of ['/web/login/?module=hv', '/web/frontHv/']) {
    const response = await request(path, { authenticated: false });
    assert.equal(response.status, 200);
    assert.match(response.body, /<div id="app">/);
  }
  check('Gateway sirve los builds reales de module-login y module-hv');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const existing = await client.query('SELECT 1 FROM hv.registros_usuarios WHERE identificacion = $1', [identificacion]);
    assert.equal(existing.rowCount, 0, 'El identificador temporal debe estar libre.');
    const { rows } = await client.query("SELECT id_users_roles FROM auth.users_roles WHERE name = 'CONSUMER' AND permission IS NULL LIMIT 1");
    assert.ok(rows[0], 'Se requiere el rol CONSUMER sin permisos.');
    await client.query('INSERT INTO auth.users (id_users, username, email, password, created_at, updated_at) VALUES ($1, $2, $3, $4, now(), now())',
      [fixtureId, identificacion, `hv-e2e-${fixtureId}@example.invalid`, await hash(password, 10)]);
    await client.query('INSERT INTO auth.users_validation (id_users_validation, id_users_roles, id_users, status, verified) VALUES ($1, $2, $1, 1, 1)', [fixtureId, rows[0].id_users_roles]);
    await client.query('COMMIT');
    created = true;
    ownsRecord = true;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }

  const credentials = { username: identificacion, password };
  const invalidLogin = await request('/api/fastify/auth/login', { method: 'POST', payload: { ...credentials, password: 'invalid' }, authenticated: false });
  assert.equal(invalidLogin.status, 401);
  const login = await request('/api/fastify/auth/login', { method: 'POST', payload: credentials, authenticated: false });
  assert.equal(login.status, 200);
  const session = JSON.parse(login.body);
  token = session.token;
  assert.ok(token);
  check('Login HTTP real: clave incorrecta 401 y clave correcta 200 con JWT');
  for (const path of ['/api/fastify/auth/me', '/api/fastify/auth/menu']) {
    assert.equal((await request(path)).status, 200);
    assert.equal((await request(path, { bearer: 'invalid' })).status, 401);
  }
  check('Sesion y menu validan el JWT de enterprise');

  const { openModule } = await import(pathToFileURL(resolve(root, 'services/microFrontend/module-login/src/services/module-session.js')));
  const storage = new Map();
  let destination;
  globalThis.localStorage = { setItem: (key, value) => storage.set(key, value) };
  globalThis.window = { location: { assign: (path) => { destination = path; } } };
  try {
    openModule('hv', session, identificacion);
    const transferred = JSON.parse(storage.get('conf_hv'));
    assert.equal(destination, '/web/frontHv/');
    assert.equal(transferred.token, token);
    assert.equal(transferred.user.value.identificacion, identificacion);
    // Un username textual nunca se trata como documento ni se sustituye por id_users.
    openModule('hv', { ...session, user: { ...session.user, username: 'test-user' } }, 'test-user');
    assert.equal(JSON.parse(storage.get('conf_hv')).user.value.identificacion, undefined);
  } finally {
    delete globalThis.localStorage;
    delete globalThis.window;
  }
  check('Helper real del login transfiere JWT e identidad a HV (almacenamiento y navegacion simulados)');

  const recordPath = `/api/fastify/records/buscar/${identificacion}`;
  const savePath = '/api/fastify/records/save';
  const informacion = {
    datos_personales: { numero_documento: identificacion, primer_nombre: 'Prueba', primer_apellido: 'Temporal', correo_electronico: `hv-e2e-${fixtureId}@example.invalid` },
    experiencia_laboral: [], estudios: [],
    sagrilaft: {
      operaciones_internacionales: { productos_financieros: [] },
      informacion_financiera: {},
      personas_expuestas_politicamente: { familia_considerada_pep_persona: [] },
    },
  };
  const payload = { identificacion, informacion };
  assert.equal((await request(recordPath, { authenticated: false })).status, 401);
  assert.equal((await request(savePath, { method: 'POST', payload, authenticated: false })).status, 401);
  assert.equal((await request(savePath, { method: 'POST', payload, bearer: `${token.slice(0, -5)}xxxxx` })).status, 401);
  check('Gateway rechaza consultas y escrituras sin JWT o con firma alterada');
  assert.deepEqual(JSON.parse((await request(recordPath)).body), []);
  assert.equal((await request(savePath, { method: 'POST', payload: { identificacion } })).status, 400);
  const saved = await request(savePath, { method: 'POST', payload });
  assert.equal(saved.status, 201);
  const original = JSON.parse(saved.body);
  assert.deepEqual(original.informacion, informacion);
  check('Primera hoja de vida: consulta vacia, validacion 400 y creacion 201');
  const updatedInfo = { ...informacion, datos_personales: { ...informacion.datos_personales, primer_nombre: 'Prueba actualizada' } };
  const updated = await request(savePath, { method: 'POST', payload: { identificacion, informacion: updatedInfo } });
  assert.equal(updated.status, 200);
  assert.equal(JSON.parse(updated.body).created_at, original.created_at);
  const found = await request(recordPath);
  assert.equal(found.status, 200);
  assert.deepEqual(JSON.parse(found.body)[0].informacion, updatedInfo);
  const { rows } = await pool.query('SELECT informacion FROM hv.registros_usuarios WHERE identificacion = $1', [identificacion]);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].informacion, updatedInfo);
  check('Actualizacion 200, lectura posterior y PostgreSQL confirman un solo registro con JSON actualizado');
} catch (error) {
  checks.push({ check: 'Flujo HTTP completo', status: 'FAIL', detail: error.message });
  process.exitCode = 1;
  console.error(error.message);
} finally {
  try {
    if (ownsRecord) await pool.query('DELETE FROM hv.registros_usuarios WHERE identificacion = $1', [identificacion]);
    if (created) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('DELETE FROM auth.users_validation WHERE id_users = $1', [fixtureId]);
        await client.query('DELETE FROM auth.users WHERE id_users = $1', [fixtureId]);
        await client.query('COMMIT');
      } catch (error) { await client.query('ROLLBACK'); throw error; }
      finally { client.release(); }
    }
    if (created) {
      const remaining = await pool.query('SELECT (SELECT count(*) FROM auth.users WHERE id_users = $1)::int AS users, (SELECT count(*) FROM hv.registros_usuarios WHERE identificacion = $2)::int AS records', [fixtureId, identificacion]);
      assert.deepEqual(remaining.rows[0], { users: 0, records: 0 });
    }
    check('Cuenta y registro temporales eliminados al terminar');
  } finally {
    await pool.end();
    await mkdir(resolve(root, 'output'), { recursive: true });
    await writeFile(resolve(root, 'output/hv-flow-validation.json'), JSON.stringify({
      timestamp: new Date().toISOString(), gateway,
      scope: 'HTTP real via Traefik, Fastify y PostgreSQL; helper frontend ejecutado con storage y navegacion simulados. Sin navegador.',
      checks,
    }, null, 2) + '\n');
  }
}
