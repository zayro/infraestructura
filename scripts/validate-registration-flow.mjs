// Prueba local: cuenta sintetica sin permisos; limpia PostgreSQL al terminar.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const root = process.cwd();
const requireApi = createRequire(resolve(root, 'services/api-telemetria-fastify/package.json'));
const { Pool } = requireApi('pg');
const { compare } = requireApi('bcryptjs');
const { Kafka, logLevel } = requireApi('kafkajs');
const env = Object.fromEntries((await readFile(resolve(root, '.env'), 'utf8')).split(/\r?\n/).flatMap((line) => {
  const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
  return m ? [[m[1], m[2].replace(/^(['"])(.*)\1$/, '$2')]] : [];
}));
const url = new URL(process.env.AUTH_DATABASE_URL || env.AUTH_DATABASE_URL);
if (url.hostname === 'host.docker.internal') url.hostname = '127.0.0.1';
assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname));
const pool = new Pool({ connectionString: url.href, connectionTimeoutMillis: 5000 });
const topic = env.KAFKA_AUTH_TOPIC || 'auth.user-events';
const consumer = new Kafka({ clientId: 'registration-flow-check', brokers: ['localhost:29092'], logLevel: logLevel.ERROR }).consumer({ groupId: `registration-check-${randomBytes(6).toString('hex')}` });
const username = `registration_check_${randomBytes(6).toString('hex')}`;
const payload = { username, email: `${username}@example.invalid`, password: randomBytes(24).toString('hex') };
const messages = [];
const checks = [];
let ownedId;
let created = false;
const check = (name) => { checks.push(name); console.log(`PASS: ${name}`); };
async function request(path, body) {
  const response = await fetch(`http://localhost:8000${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
  return { status: response.status, data: await response.json() };
}
try {
  await consumer.connect();
  await consumer.subscribe({ topic, fromBeginning: false });
  const joined = new Promise((resolveJoin, reject) => {
    const timer = setTimeout(() => reject(new Error('Kafka group join timeout')), 20000);
    consumer.on(consumer.events.GROUP_JOIN, () => { clearTimeout(timer); resolveJoin(); });
  });
  await consumer.run({ eachMessage: async ({ message }) => { messages.push(JSON.parse(message.value.toString())); } });
  await joined;
  const invalid = await request('/api/fastify/auth/register', { ...payload, password: 'short' });
  assert.equal(invalid.status, 400);
  assert.equal(typeof invalid.data.error, 'string');
  check('HTTP 400 con mensaje para datos invalidos');
  const registered = await request('/api/fastify/auth/register', payload);
  assert.equal(registered.status, 201, JSON.stringify(registered.data));
  created = true;
  assert.equal(registered.data.ok, true);
  assert.match(registered.data.message, /Usuario creado/);
  check('HTTP 201 y mensaje de creacion del endpoint');
  const { rows } = await pool.query('SELECT id_users, password FROM auth.users WHERE username = $1 AND email = $2', [username, payload.email]);
  assert.equal(rows.length, 1);
  ownedId = rows[0].id_users;
  assert.equal(await compare(payload.password, rows[0].password), true);
  check('Usuario persistido una sola vez con hash bcrypt');
  const duplicate = await request('/api/fastify/auth/register', payload);
  assert.equal(duplicate.status, 409);
  assert.equal(typeof duplicate.data.error, 'string');
  check('HTTP 409 con mensaje para usuario duplicado');
  const login = await request('/api/fastify/auth/login', { username, password: payload.password });
  assert.equal(login.status, 401);
  check('Cuenta nueva sin acceso hasta habilitacion administrativa');
  let event;
  for (let attempt = 0; attempt < 40; attempt++) {
    event = messages.find((item) => item.user_id === ownedId && item.event_type === 'auth.user.registered');
    if (event) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  assert.ok(event, 'No se recibio el evento Kafka');
  assert.deepEqual(Object.keys(event).sort(), ['event_id', 'event_type', 'occurred_at', 'schema_version', 'user_id']);
  const outbox = await pool.query('SELECT published_at FROM auth.account_event_outbox WHERE event_id = $1', [event.event_id]);
  assert.ok(outbox.rows[0]?.published_at);
  check('Evento recibido realmente desde Kafka y marcado como publicado');
} finally {
  await consumer.disconnect();
  if (created) {
    const { rows } = await pool.query('SELECT id_users FROM auth.users WHERE username = $1 AND email = $2', [username, payload.email]);
    ownedId = rows[0]?.id_users;
    if (ownedId) {
      await pool.query('DELETE FROM auth.account_event_outbox WHERE user_id = $1', [ownedId]);
      await pool.query('DELETE FROM auth.users WHERE id_users = $1 AND username = $2', [ownedId, username]);
      check('Cuenta y outbox de prueba eliminados de PostgreSQL');
    }
  }
  await pool.end();
  await mkdir(resolve(root, 'output'), { recursive: true });
  await writeFile(resolve(root, 'output/registration-flow-validation.json'), JSON.stringify({ checks, topic, note: 'El evento sintetico sin datos personales permanece en Kafka hasta su retencion normal.' }, null, 2));
}
