// Opiniones de clientes: se guardan y se publican solas.
// Videos por partes, para que el iPhone los reproduzca y se puedan adelantar.
// El resto de la web son archivos estáticos; este código solo atiende /api/* y /video/*.
import { DurableObject } from 'cloudflare:workers';

// Respuesta de la empresa a una opinión, por su número ("n" en /api/opiniones). Ejemplo: { 3: 'Sentimos lo ocurrido…' }
const RESPUESTAS = {};
// Números de opiniones retiradas a mano (lo normal es usar el enlace que llega en el correo).
const RETIRADAS = [];

const OFENSIVAS = new Set('puta putas puto putos mierda mierdas comemierda comemierdas maricon maricones cabron cabrones coño pinga singao singaos singado singados pendejo pendejos fuck fucking shit bitch'.split(' '));
const MAX_POR_HORA = 30; // por conexión; alto a propósito: en Cuba muchos clientes comparten la misma IP

const json = (datos, status = 200) => Response.json(datos, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
const limpio = (v, max) => (typeof v === 'string' ? v : '').replace(/[\u0000-\u0009\u000B-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2066-\u2069]/g, ' ').trim().slice(0, max);
const iniciales = (nombre) => nombre.split(/\s+/).map((p) => [...p][0].toUpperCase() + '.').join(' ');
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => '&#' + c.charCodeAt(0) + ';');

// Solo se rechazan datos de contacto, enlaces e insultos. Nunca por la valoración ni por ser una crítica.
function motivoDeRechazo(texto) {
  const t = texto.toLowerCase().replace(/(www\.)?connectingcuba\.com/g, '');
  if (/https?:|www\.|\S@\S+\.\S|\b[\w-]+\.(com|net|org|cu|info|io|ru|shop|xyz)\b/.test(t) ||
      /(\d[\s().-]{0,2}){8,}/.test(t.replace(/\b(19|20)\d\d\b/g, 'x')))
    return 'Para publicarla, quita los enlaces, correos y teléfonos.';
  const palabras = t.normalize('NFD').replace(/[\u0301\u0308]/g, '').normalize('NFC').split(/[^a-zñ]+/);
  if (palabras.some((p) => OFENSIVAS.has(p))) return 'Para publicarla, quita las palabras ofensivas.';
  return '';
}

export class Opiniones extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.envios = new Map(); // solo en memoria: la IP no se guarda
    this.sql.exec(`CREATE TABLE IF NOT EXISTS opiniones (
      n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, estrellas INTEGER NOT NULL, nombre TEXT NOT NULL,
      vehiculo TEXT NOT NULL, texto TEXT NOT NULL, fecha TEXT NOT NULL, retirada INTEGER NOT NULL DEFAULT 0)`);
  }

  guardar(o, ip) {
    // Mismo id = reintento del mismo envío: no se duplica
    if (this.sql.exec('SELECT 1 FROM opiniones WHERE id = ?', o.id).toArray().length) return true;
    const hace1h = Date.now() - 3600e3;
    for (const [k, v] of this.envios) if (v.at(-1) < hace1h) this.envios.delete(k);
    const previos = (this.envios.get(ip) || []).filter((t) => t > hace1h);
    if (previos.length >= MAX_POR_HORA) return false;
    this.envios.set(ip, [...previos, Date.now()]);
    this.sql.exec('INSERT INTO opiniones (id, estrellas, nombre, vehiculo, texto, fecha) VALUES (?, ?, ?, ?, ?, ?)',
      o.id, o.estrellas, o.nombre, o.vehiculo, o.texto, o.fecha);
    return true;
  }

  // Sin el id: es la llave para retirarla
  listar() { return this.sql.exec('SELECT n, estrellas, nombre, vehiculo, texto, fecha FROM opiniones WHERE retirada = 0 ORDER BY n DESC').toArray(); }
  ver(id) { return this.sql.exec('SELECT estrellas, nombre, vehiculo, texto, retirada FROM opiniones WHERE id = ?', id).toArray()[0] || null; }
  retirar(id) { this.sql.exec('UPDATE opiniones SET retirada = 1 WHERE id = ?', id); }
}

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function recibir(request, db) {
  const cuerpo = await request.text();
  if (cuerpo.length > 8000) return json({ error: 'El comentario es demasiado largo.' }, 400);
  let d;
  try { d = JSON.parse(cuerpo); } catch { d = null; }
  if (!d || typeof d !== 'object') return json({ error: 'No se pudo leer la opinión.' }, 400);
  if (d.botcheck) return json({ error: 'No se pudo enviar.' }, 400);
  const o = {
    id: String(d.id), estrellas: Number(d.estrellas),
    nombre: limpio(d.nombre, 60), vehiculo: limpio(d.vehiculo, 60), texto: limpio(d.texto, 600),
    fecha: new Date().toLocaleDateString('en-CA', { timeZone: 'America/Havana' }).slice(0, 7),
  };
  if (!ID.test(o.id) || ![1, 2, 3, 4, 5].includes(o.estrellas) || !o.nombre || !o.vehiculo)
    return json({ error: 'Faltan las estrellas, tu nombre o tu vehículo.' }, 400);
  const motivo = motivoDeRechazo([o.nombre, o.vehiculo, o.texto].join(' \n '));
  if (motivo) return json({ error: motivo }, 400);
  if (d.iniciales === true) o.nombre = iniciales(o.nombre);
  if (!(await db.guardar(o, request.headers.get('CF-Connecting-IP') || ''))) return json({ ocupado: true }, 429);
  return json({ publicada: true });
}

// Página del enlace «quitar» del correo. Abrirla no quita nada: hay que pulsar el botón.
async function paginaQuitar(request, url, db) {
  const id = url.searchParams.get('id') || '';
  let o = ID.test(id) ? await db.ver(id) : null;
  if (o && request.method === 'POST') { await db.retirar(id); o = { ...o, retirada: 1 }; }
  const cuerpo = !o ? '<h1>Opinión no encontrada</h1><p>Revisa que el enlace esté completo.</p>'
    : o.retirada ? '<h1>Opinión quitada</h1><p>Ya no aparece en la web.</p><p><a href="/">Ir a ConnectingCuba</a></p>'
    : `<h1>¿Quitar esta opinión de la web?</h1><blockquote><b>${o.estrellas} de 5 · ${esc(o.nombre)} · ${esc(o.vehiculo)}</b><br>${esc(o.texto)}</blockquote>
       <form method="post"><button>Quitar de la web</button></form>`;
  return new Response(`<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Quitar opinión — ConnectingCuba</title>
<style>:root{color-scheme:light dark}body{font:17px/1.5 system-ui,sans-serif;max-width:560px;margin:48px auto;padding:0 24px}h1{font-size:1.4rem}blockquote{margin:20px 0;padding:14px 18px;border-left:3px solid #8aa;overflow-wrap:anywhere}button{font:inherit;font-weight:600;padding:12px 20px;cursor:pointer}</style>${cuerpo}</html>`, {
    status: o ? 200 : 404,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff' },
  });
}

// Cloudflare entrega los archivos estáticos siempre enteros (200), aunque se pida un trozo (cabecera Range).
// Safari exige el trozo (206) para reproducir un video, y todos los navegadores para adelantarlo.
async function video(request, env, ctx) {
  const pedir = () => {
    const entero = new Request(request);
    entero.headers.delete('Range');
    return env.ASSETS.fetch(entero);
  };
  const res = await pedir();
  if (res.status !== 200) return res;
  const headers = new Headers(res.headers);
  headers.set('Accept-Ranges', 'bytes');
  // «a-b», «a-» (hasta el final) o «-n» (los últimos n)
  const [, a, b] = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('Range') || '') || [];
  const version = request.headers.get('If-Range');
  if (request.method !== 'GET' || !(a || b) || (a && b && +b < +a) || (version && version !== headers.get('ETag')))
    return new Response(res.body, { headers });
  const total = await tamano(headers.get('ETag'), pedir);
  const ini = a ? +a : Math.max(total - b, 0);
  const fin = a && b ? Math.min(+b, total - 1) : total - 1;
  if (ini >= total) {
    ctx.waitUntil(res.body.cancel());
    headers.set('Content-Range', `bytes */${total}`);
    return new Response(null, { status: 416, headers });
  }
  headers.set('Content-Range', `bytes ${ini}-${fin}/${total}`);
  const { readable, writable } = new FixedLengthStream(fin - ini + 1); // pone también el Content-Length
  ctx.waitUntil(recortar(res.body, writable, ini, fin, total).catch(() => {})); // falla si el visitante corta: al adelantar o al salir
  return new Response(readable, { status: 206, headers });
}

// El archivo llega sin Content-Length: se lee una vez para saber cuánto mide y se recuerda mientras no cambie (ETag)
const tamanos = new Map();
const BLOQUE = 262144; // se lee de 256 KB en 256 KB
async function tamano(etag, pedir) {
  if (tamanos.has(etag)) return tamanos.get(etag);
  const lector = (await pedir()).body.getReader({ mode: 'byob' });
  let total = 0, memoria = new ArrayBuffer(BLOQUE);
  for (;;) {
    const { done, value } = await lector.readAtLeast(BLOQUE, new Uint8Array(memoria));
    if (value) { total += value.byteLength; memoria = value.buffer; }
    if (done || !value || value.byteLength < BLOQUE) break;
  }
  if (etag) tamanos.set(etag, total);
  return total;
}

async function recortar(origen, destino, ini, fin, total) {
  const lector = origen.getReader({ mode: 'byob' });
  const leer = async (n) => {
    const max = Math.min(n, BLOQUE);
    const { value } = await lector.readAtLeast(max, new Uint8Array(max));
    if (!value || value.byteLength < max) throw new Error('El archivo terminó antes de lo previsto');
    return value;
  };
  try {
    for (let faltan = ini; faltan > 0;) faltan -= (await leer(faltan)).byteLength;
    if (fin === total - 1) {
      lector.releaseLock();
      return await origen.pipeTo(destino);
    }
    const escritor = destino.getWriter();
    for (let faltan = fin - ini + 1; faltan > 0;) {
      const parte = await leer(faltan);
      faltan -= parte.byteLength;
      await escritor.write(parte);
    }
    await escritor.close();
    await lector.cancel();
  } catch (error) {
    await Promise.allSettled([destino.locked || destino.abort(error), origen.locked && lector.cancel(error)]);
    throw error;
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/video/')) return video(request, env, ctx);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    const db = env.OPINIONES.get(env.OPINIONES.idFromName('web'));
    const lee = request.method === 'GET' || request.method === 'HEAD';
    if (url.pathname === '/api/opiniones' && lee) {
      const lista = (await db.listar()).filter((o) => !RETIRADAS.includes(o.n));
      return json(lista.map((o) => (RESPUESTAS[o.n] ? { ...o, respuesta: RESPUESTAS[o.n] } : o)));
    }
    if (url.pathname === '/api/opiniones' && request.method === 'POST') return recibir(request, db);
    if (url.pathname === '/api/opiniones/quitar' && (lee || request.method === 'POST')) return paginaQuitar(request, url, db);
    return json({ error: 'No existe.' }, 404);
  },
};
