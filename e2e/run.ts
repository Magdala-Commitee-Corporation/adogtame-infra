/**
 * Pruebas de extremo a extremo de Adogtame en `dev` (ver README.md de esta carpeta).
 * Usa solo la API pública por la misma URL que la web; los enlaces de correo salen de CloudWatch.
 */
import { readFileSync } from "node:fs";
import { CloudWatchLogsClient, DescribeLogGroupsCommand, FilterLogEventsCommand } from "@aws-sdk/client-cloudwatch-logs";

process.env.AWS_PROFILE ??= "bier-personal";
process.env.AWS_REGION ??= "us-east-1";

const BASE = process.env.E2E_BASE ?? "https://dev.adogtame.vieerr.xyz";
const ORIGEN = "https://dev.adogtame.vieerr.xyz";
const CREDENCIALES = "/home/vier/dev/adogtame/.secrets/dev-admin.txt";
const MARCA = Date.now().toString(36);
const CLAVE = "Clave-Segura-1";
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const espera = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------- Cliente HTTP con jar de cookies ----------

interface Respuesta {
  status: number;
  cuerpo: any;
  headers: Headers;
}
interface Opciones {
  json?: unknown;
  form?: FormData;
  origen?: string | null;
}

class Cliente {
  cookies = new Map<string, string>();
  constructor(readonly nombre: string) {}

  async pedir(metodo: string, ruta: string, o: Opciones = {}): Promise<Respuesta> {
    const headers: Record<string, string> = {};
    if (this.cookies.size) headers.cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
    const origen = o.origen === undefined ? ORIGEN : o.origen;
    if (origen) headers.origin = origen;
    let body: BodyInit | undefined;
    if (o.json !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(o.json);
    } else if (o.form) body = o.form;
    let res!: Response;
    for (let intento = 1; ; intento++) {
      try {
        res = await fetch(`${BASE}${ruta}`, { method: metodo, headers, body, redirect: "manual" });
        break;
      } catch (error) {
        // Error de red (DNS, conexión): se reintenta; no es una respuesta de la API.
        if (intento >= 4) throw new Fallo(`error de red en ${metodo} ${ruta}: ${String((error as Error).cause ?? error)}`);
        await espera(2000 * intento);
      }
    }
    for (const sc of res.headers.getSetCookie()) {
      const [par, ...atributos] = sc.split(";");
      const i = par.indexOf("=");
      const nombre = par.slice(0, i).trim();
      const valor = par.slice(i + 1).trim();
      if (/max-age=0/i.test(atributos.join(";")) || valor === "") this.cookies.delete(nombre);
      else this.cookies.set(nombre, valor);
    }
    const texto = await res.text();
    let cuerpo: any = texto;
    try {
      cuerpo = texto ? JSON.parse(texto) : null;
    } catch {
      /* texto plano */
    }
    return { status: res.status, cuerpo, headers: res.headers };
  }
  get = (r: string, o?: Opciones) => this.pedir("GET", r, o);
  post = (r: string, json?: unknown, o: Opciones = {}) => this.pedir("POST", r, { json, ...o });
  put = (r: string, json?: unknown, o: Opciones = {}) => this.pedir("PUT", r, { json, ...o });
  del = (r: string, o?: Opciones) => this.pedir("DELETE", r, o);
  tieneSesion = () => this.cookies.has("adog_sesion");
}

// ---------- Aserciones y utilidades ----------

class Fallo extends Error {}
function afirmar(cond: unknown, mensaje: string): asserts cond {
  if (!cond) throw new Fallo(mensaje);
}
const estado = (r: Respuesta, esperado: number, contexto: string) =>
  afirmar(r.status === esperado, `${contexto}: se esperaba ${esperado} y llegó ${r.status} ${JSON.stringify(r.cuerpo)?.slice(0, 300)}`);
const codigo = (r: Respuesta, st: number, cod: string, contexto: string) => {
  estado(r, st, contexto);
  afirmar(r.cuerpo?.codigo === cod, `${contexto}: se esperaba el código ${cod} y llegó ${r.cuerpo?.codigo}`);
};

/** Repite `fn` hasta que devuelva un valor verdadero (los eventos tardan unos segundos). */
const hasta = async <T>(descripcion: string, fn: () => Promise<T | false | undefined | null>, ms = 90_000): Promise<T> => {
  const limite = Date.now() + ms;
  let ultimo: unknown;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      ultimo = e;
    }
    if (Date.now() > limite) throw new Fallo(`tiempo agotado esperando: ${descripcion}${ultimo ? ` (${String(ultimo)})` : ""}`);
    await espera(2500);
  }
};

// ---------- Enlaces de correo (CloudWatch) ----------

const logs = new CloudWatchLogsClient({});
let grupos: string[] | undefined;
const gruposDeCorreo = async () => {
  if (grupos) return grupos;
  const r = await logs.send(new DescribeLogGroupsCommand({ logGroupNamePrefix: "/aws/lambda/adogtame-auth-dev-EventsFunction" }));
  grupos = (r.logGroups ?? []).map((g) => g.logGroupName!);
  afirmar(grupos.length, "no se encontró el grupo de registros de la función Events de Auth");
  return grupos;
};

/** Último enlace de la plantilla registrado desde `desde` (el correo está enmascarado en el registro). Devuelve el token. */
const tokenDeCorreo = async (plantilla: string, desde: number): Promise<string> =>
  hasta(`enlace de correo ${plantilla}`, async () => {
    for (const grupo of await gruposDeCorreo()) {
      const r = await logs.send(new FilterLogEventsCommand({ logGroupName: grupo, startTime: desde - 2000, filterPattern: `"enlace de correo (solo dev)"` }));
      const lineas = (r.events ?? []).map((e) => {
        try {
          const m = e.message ?? "";
          return JSON.parse(m.slice(m.indexOf("{")));
        } catch {
          return undefined;
        }
      });
      const mias = lineas.filter((l) => l?.plantilla === plantilla && l.enlace);
      const ultimo = mias.at(-1);
      if (ultimo) return new URL(ultimo.enlace).searchParams.get("token");
    }
    return false;
  }, 60_000);

// ---------- Datos de prueba ----------

const telefono = () => `09${Math.floor(10_000_000 + Math.random() * 89_999_999)}`;
const correo = (letra: string) => `e2e-${letra}-${MARCA}@example.com`;

interface Usuario {
  cliente: Cliente;
  correo: string;
  nombre: string;
  telefono: string;
  idUsuario: string;
}

const registrarYConfirmar = async (letra: string): Promise<Usuario> => {
  const c = new Cliente(letra);
  const u = { correo: correo(letra), nombre: `Usuario ${letra.toUpperCase()} ${MARCA}`, telefono: telefono() };
  const desde = Date.now();
  const r = await c.post("/api/auth/register", { nombre: u.nombre, correo: u.correo, contrasena: CLAVE, telefono: u.telefono, fechaNacimiento: "1995-05-10" });
  estado(r, 201, `registro de ${letra}`);
  const sinConfirmar = await c.post("/api/auth/login", { correo: u.correo, contrasena: CLAVE });
  afirmar(sinConfirmar.status === 401 || sinConfirmar.status === 403 || sinConfirmar.status === 409, `login sin confirmar debe fallar (${sinConfirmar.status})`);
  afirmar(!c.tieneSesion(), "login sin confirmar no debe dar cookie");
  const token = await tokenDeCorreo("confirmarCorreo", desde);
  estado(await c.post("/api/auth/email/confirm", { token }), 204, `confirmar correo de ${letra}`);
  const login = await c.post("/api/auth/login", { correo: u.correo, contrasena: CLAVE });
  estado(login, 200, `login de ${letra}`);
  afirmar(c.tieneSesion(), "el login debe dar la cookie adog_sesion");
  return { cliente: c, ...u, idUsuario: login.cuerpo.idUsuario };
};

let admin: Cliente;
let catalogos: { raza: number; color: number };

const subirFoto = async (c: Cliente): Promise<string> => {
  const form = new FormData();
  form.append("file", new Blob([PNG], { type: "image/png" }), "foto.png");
  const r = await c.pedir("POST", "/api/dogs/photos", { form });
  estado(r, 201, "subir foto");
  return r.cuerpo.clave;
};

const crearPerro = async (c: Cliente, nombre: string, extra: Record<string, unknown> = {}) => {
  const fotos = [await subirFoto(c)];
  const r = await c.post("/api/dogs", {
    nombre,
    idRaza: catalogos.raza,
    idColor: catalogos.color,
    fechaNacimiento: "2022-03-10",
    tamano: "mediano",
    pesoKg: 12.5,
    pelaje: "corto",
    sexo: "macho",
    ubicacion: "Quito",
    vacunasAlDia: true,
    esterilizado: false,
    descripcion: `Perro de prueba ${MARCA}`,
    caracteristicas: "Juguetón y tranquilo",
    fotos,
    ...extra,
  });
  estado(r, 201, `publicar ${nombre}`);
  return r.cuerpo as { idPerro: string };
};

const solicitar = async (u: Usuario, idPerro: string) => {
  const r = await u.cliente.post("/api/requests/adoptions", { idPerro, confirmacion: true });
  estado(r, 201, `solicitar adopción de ${u.nombre}`);
  return r.cuerpo as { idSolicitud: string; mensaje: string; estado: string };
};
const estadoSolicitud = async (u: Usuario, idSolicitud: string) => {
  const r = await u.cliente.get("/api/requests/adoptions/mine");
  estado(r, 200, "mis solicitudes");
  return (r.cuerpo as any[]).find((s) => s.idSolicitud === idSolicitud)?.estado as string | undefined;
};
const estadoPerro = async (id: string, c?: Cliente) => (await (c ?? new Cliente("v")).get(`/api/dogs/${id}`)).cuerpo?.estado as string | undefined;

// ---------- Flujos ----------

type Contexto = Record<string, any>;
const ctx: Contexto = {};

const flujos: { id: string; nombre: string; usa: string[]; fn: () => Promise<void> }[] = [];
const flujo = (id: string, nombre: string, usa: string[], fn: () => Promise<void>) => flujos.push({ id, nombre, usa, fn });

const usuario = async (letra: string) => (ctx[letra] ??= await registrarYConfirmar(letra));

flujo("SETUP", "Administrador, catálogos y Router", [], async () => {
  const cred = readFileSync(CREDENCIALES, "utf8");
  const leer = (campo: string) => new RegExp(`^${campo}:\\s*(.+)$`, "m").exec(cred)?.[1]?.trim();
  admin = new Cliente("admin");
  const r = await admin.post("/api/auth/login", { correo: leer("correo"), contrasena: leer("contrasena") });
  estado(r, 200, "login del administrador");
  afirmar(r.cuerpo.rol === "ADMINISTRADOR", "el administrador debe tener el rol ADMINISTRADOR");
  const razas = await new Cliente("v").get("/api/dogs/catalogs/breeds");
  const colores = await new Cliente("v").get("/api/dogs/catalogs/colors");
  estado(razas, 200, "catálogo de razas");
  estado(colores, 200, "catálogo de colores");
  afirmar(razas.cuerpo.length > 0 && colores.cuerpo.length > 0, "los catálogos no deben estar vacíos");
  catalogos = { raza: razas.cuerpo[0].id, color: colores.cuerpo[0].id };
  // El Router reescribe /api/<svc> y /api/<svc>/ruta.
  const raiz = await new Cliente("v").get("/api/dogs");
  estado(raiz, 200, "GET /api/dogs sin barra final");
  afirmar(Array.isArray(raiz.cuerpo.items) && "total" in raiz.cuerpo && "pagina" in raiz.cuerpo && "limite" in raiz.cuerpo, "el listado debe ser { items, total, pagina, limite }");
  estado(await new Cliente("v").get("/api/auth/health"), 200, "health de Auth");
  estado(await new Cliente("v").get("/api/requests/health"), 200, "health de Requests");
  estado(await new Cliente("v").get("/api/recommendation/health"), 200, "health de Recommendation");
  estado(await new Cliente("v").get("/api/dogs/health"), 200, "health de Dogs");
});

flujo("F1", "Registro, correo reservado, confirmación y CSRF", ["admin"], async () => {
  const a = await usuario("a");
  const dup = await new Cliente("v").post("/api/auth/register", { nombre: "Otro", correo: a.correo, contrasena: CLAVE, telefono: telefono(), fechaNacimiento: "1995-05-10" });
  codigo(dup, 409, "CORREO_EN_USO", "registrar un correo ya usado");
  // El correo de una solicitud de refugio pendiente está reservado.
  const correoRefugio = correo("res");
  const sol = await new Cliente("v").post("/api/requests/verifications/shelter", { nombreInstitucion: `Reservado ${MARCA}`, correo: correoRefugio, telefono: telefono(), ubicacion: "Quito" });
  estado(sol, 201, "solicitud de refugio para reservar el correo");
  const reg = await new Cliente("v").post("/api/auth/register", { nombre: "Intruso", correo: correoRefugio, contrasena: CLAVE, telefono: telefono(), fechaNacimiento: "1995-05-10" });
  codigo(reg, 409, "CORREO_EN_USO", "registrar el correo reservado por una solicitud de refugio");
  ctx.reservada = sol.cuerpo.idSolicitud;
  // Un refugio con otra solicitud pendiente para el mismo correo también se rechaza.
  const dupSol = await new Cliente("v").post("/api/requests/verifications/shelter", { nombreInstitucion: "Otra", correo: correoRefugio, telefono: telefono(), ubicacion: "Quito" });
  estado(dupSol, 409, "segunda solicitud de refugio con el mismo correo");
  // Reenvío de confirmación: siempre 204.
  estado(await new Cliente("v").post("/api/auth/email/resend", { correo: "no-existe@example.com" }), 204, "reenvío para un correo desconocido");
  // CSRF: la cookie sin Origin o con otro Origin se rechaza; sin cookie pasa.
  codigo(await a.cliente.pedir("POST", "/api/auth/logout", { json: {}, origen: null }), 403, "SIN_PERMISO", "logout con cookie y sin Origin");
  codigo(await a.cliente.pedir("POST", "/api/auth/logout", { json: {}, origen: "https://malo.example.com" }), 403, "SIN_PERMISO", "logout con Origin ajeno");
  const me = await a.cliente.get("/api/auth/me");
  estado(me, 200, "GET /me");
  afirmar(me.cuerpo.rol === "MIEMBRO" && me.cuerpo.correoConfirmado === true, "la cuenta confirmada es MIEMBRO");
  // Cookie: Strict.
  const l = await new Cliente("v").pedir("POST", "/api/auth/login", { json: { correo: a.correo, contrasena: CLAVE } });
  afirmar(/SameSite=Strict/i.test(l.headers.getSetCookie().join(";")), "la cookie debe ser SameSite=Strict");
});

flujo("F2", "Solicitud de refugio, aprobación, cuenta y contraseña", ["admin"], async () => {
  const c = new Cliente("s");
  const correoS = correo("s");
  const nombre = `Refugio ${MARCA}`;
  const foto = new FormData();
  foto.append("foto", new Blob([PNG], { type: "image/png" }), "r.png");
  const f = await c.pedir("POST", "/api/requests/verifications/shelter/photo", { form: foto });
  estado(f, 201, "foto de la solicitud de refugio");
  const sol = await c.post("/api/requests/verifications/shelter", { nombreInstitucion: nombre, correo: correoS, telefono: telefono(), ubicacion: "Cuenca", paginaWeb: "https://example.com", descripcion: "Refugio de prueba", fotoClave: f.cuerpo.clave });
  estado(sol, 201, "solicitud de refugio");
  const lista = await admin.get("/api/requests/verifications");
  estado(lista, 200, "cola del administrador");
  afirmar((lista.cuerpo as any[]).some((s) => s.idSolicitud === sol.cuerpo.idSolicitud && s.tipo === "refugio"), "la solicitud debe estar en la cola del administrador");
  estado(await c.get("/api/requests/verifications"), 401, "un visitante no ve la cola");
  const desde = Date.now();
  estado(await admin.post(`/api/requests/verifications/${sol.cuerpo.idSolicitud}/approve`), 204, "aprobar refugio");
  codigo(await admin.post(`/api/requests/verifications/${sol.cuerpo.idSolicitud}/approve`), 409, "CONFLICTO", "aprobar dos veces");
  const token = await tokenDeCorreo("definirContrasena", desde);
  estado(await c.post("/api/auth/password/define", { token, contrasena: CLAVE }), 204, "definir la contraseña");
  const login = await c.post("/api/auth/login", { correo: correoS, contrasena: CLAVE });
  estado(login, 200, "login del refugio");
  afirmar(login.cuerpo.rol === "REFUGIO", "el rol del refugio es REFUGIO");
  ctx.refugio = { cliente: c, idUsuario: login.cuerpo.idUsuario, nombre };
  const me = await c.get("/api/auth/me");
  afirmar(me.cuerpo.perfil?.tipo === "refugio" && me.cuerpo.perfil.nombreInstitucion === nombre, "el perfil es el del refugio");
  afirmar(me.cuerpo.perfil.fotoUrl, "la foto de la solicitud pasa al perfil del refugio");
  const lst = await new Cliente("v").get("/api/auth/shelters");
  afirmar((lst.cuerpo as any[]).some((s) => s.idUsuario === login.cuerpo.idUsuario), "el refugio aparece en el listado público de refugios");
  // Un refugio no es adoptante.
  const d = await crearPerro(c, `Perro de refugio ${MARCA}`);
  codigo(await c.post("/api/requests/adoptions", { idPerro: d.idPerro, confirmacion: true }), 403, "SIN_PERMISO", "el refugio no solicita adopciones");
  codigo(await c.get("/api/recommendation/recommendations"), 403, "SIN_PERMISO", "el refugio no recibe recomendaciones");
});

flujo("F3", "Solicitud de rescatista, aprobación y rol sin volver a iniciar sesión", ["admin"], async () => {
  const r = await usuario("r");
  const sol = await r.cliente.post("/api/requests/verifications/rescuer");
  estado(sol, 201, "solicitud de rescatista");
  codigo(await r.cliente.post("/api/requests/verifications/rescuer"), 409, "CONFLICTO", "segunda solicitud pendiente");
  const mia = await r.cliente.get("/api/requests/verifications/mine");
  estado(mia, 200, "mi solicitud");
  afirmar(mia.cuerpo.solicitud?.estado === "pendiente", `mi solicitud debe estar pendiente (${mia.cuerpo.solicitud?.estado})`);
  estado(await admin.post(`/api/requests/verifications/${sol.cuerpo.idSolicitud}/approve`), 204, "aprobar rescatista");
  await hasta("el rol pasa a RESCATISTA con la misma sesión", async () => (await r.cliente.get("/api/auth/me")).cuerpo?.rol === "RESCATISTA");
  const aceptada = await r.cliente.get("/api/requests/verifications/mine");
  afirmar(aceptada.cuerpo.solicitud?.estado === "aprobada", "mi solicitud debe estar aprobada");
  const lst = await new Cliente("v").get("/api/auth/rescuers");
  afirmar((lst.cuerpo as any[]).some((s) => s.idUsuario === r.idUsuario), "el rescatista aparece en el listado público");
  // Rechazo: otra persona, con espera de 5 minutos para reintentar.
  const x = await usuario("x");
  const s2 = await x.cliente.post("/api/requests/verifications/rescuer");
  estado(s2, 201, "solicitud de rescatista de X");
  estado(await admin.post(`/api/requests/verifications/${s2.cuerpo.idSolicitud}/reject`), 204, "rechazar rescatista");
  codigo(await x.cliente.post("/api/requests/verifications/rescuer"), 409, "CONFLICTO", "no se puede reintentar de inmediato");
  const m = await x.cliente.get("/api/auth/me");
  afirmar(m.cuerpo.rol === "MIEMBRO", "el rechazado sigue siendo MIEMBRO");
});

flujo("F4", "Aceptar una adopción: perro adoptado y demás pendientes rechazadas", [], async () => {
  const b = await usuario("b");
  const a = await usuario("a");
  const c = await usuario("c");
  const perro = await crearPerro(b.cliente, `Aceptado ${MARCA}`);
  ctx.perroF4 = perro;
  codigo(await b.cliente.post("/api/requests/adoptions", { idPerro: perro.idPerro, confirmacion: true }), 403, "SIN_PERMISO", "no se puede adoptar un perro propio");
  const sa = await solicitar(a, perro.idPerro);
  const sc = await solicitar(c, perro.idPerro);
  // F7: el mensaje lleva nombre, teléfono y enlace al perfil.
  afirmar(sa.mensaje.includes(a.nombre) && sa.mensaje.includes(a.telefono), `el mensaje debe llevar nombre y teléfono: ${sa.mensaje}`);
  afirmar(sa.mensaje.includes(`/perfil/${a.idUsuario}`) || sa.mensaje.includes(a.idUsuario), `el mensaje debe llevar el enlace al perfil: ${sa.mensaje}`);
  afirmar(sa.mensaje.includes(`Aceptado ${MARCA}`), "el mensaje debe llevar el nombre del perro");
  codigo(await a.cliente.post("/api/requests/adoptions", { idPerro: perro.idPerro, confirmacion: true }), 409, "CONFLICTO", "solicitud repetida");
  const recibidas = await b.cliente.get("/api/requests/adoptions/received");
  estado(recibidas, 200, "solicitudes recibidas");
  const ra = (recibidas.cuerpo as any[]).find((s) => s.idSolicitud === sa.idSolicitud);
  afirmar(ra?.solicitante?.nombre === a.nombre && ra.solicitante.telefono === a.telefono && ra.solicitante.correo === a.correo, "el publicador ve nombre, teléfono y correo vigentes del solicitante");
  codigo(await a.cliente.post(`/api/requests/adoptions/${sa.idSolicitud}/accept`), 403, "SIN_PERMISO", "solo el publicador acepta");
  estado(await b.cliente.post(`/api/requests/adoptions/${sa.idSolicitud}/accept`), 204, "aceptar la solicitud de A");
  await hasta("el perro queda adoptado (AdopcionAceptada)", async () => (await estadoPerro(perro.idPerro)) === "adoptado");
  afirmar((await estadoSolicitud(a, sa.idSolicitud)) === "aceptada", "la solicitud de A queda aceptada");
  afirmar((await estadoSolicitud(c, sc.idSolicitud)) === "rechazada", "la solicitud de C queda rechazada");
  const catalogo = await new Cliente("v").get("/api/dogs?q=" + encodeURIComponent(`Aceptado ${MARCA}`));
  afirmar(!(catalogo.cuerpo.items as any[]).some((p) => p.idPerro === perro.idPerro), "un perro adoptado no aparece en el catálogo público");
  codigo(await c.cliente.post("/api/requests/adoptions", { idPerro: perro.idPerro, confirmacion: true }), 409, "CONFLICTO", "no se solicita un perro ya adoptado");
});

flujo("F5", "El publicador marca adoptado o elimina: se rechazan las pendientes", [], async () => {
  const b = await usuario("b");
  const a = await usuario("a");
  const c = await usuario("c");
  const p1 = await crearPerro(b.cliente, `Manual ${MARCA}`);
  const p2 = await crearPerro(b.cliente, `Borrado ${MARCA}`);
  const s1a = await solicitar(a, p1.idPerro);
  const s1c = await solicitar(c, p1.idPerro);
  const s2a = await solicitar(a, p2.idPerro);
  codigo(await a.cliente.put(`/api/dogs/${p1.idPerro}/status`, { estado: "adoptado" }), 403, "SIN_PERMISO", "solo el publicador cambia el estado");
  const st = await b.cliente.put(`/api/dogs/${p1.idPerro}/status`, { estado: "adoptado" });
  estado(st, 200, "marcar adoptado");
  afirmar(st.cuerpo.estado === "adoptado" && st.cuerpo.idPerro === p1.idPerro, "PUT /status responde { idPerro, estado }");
  await hasta("rechazadas las pendientes del perro adoptado", async () => (await estadoSolicitud(a, s1a.idSolicitud)) === "rechazada" && (await estadoSolicitud(c, s1c.idSolicitud)) === "rechazada");
  estado(await b.cliente.del(`/api/dogs/${p2.idPerro}`), 204, "eliminar perro");
  await hasta("rechazada la pendiente del perro eliminado", async () => (await estadoSolicitud(a, s2a.idSolicitud)) === "rechazada");
  estado(await new Cliente("v").get(`/api/dogs/${p2.idPerro}`), 404, "un perro eliminado no se ve");
  const mias = await a.cliente.get("/api/requests/adoptions/mine");
  const fila = (mias.cuerpo as any[]).find((s) => s.idSolicitud === s2a.idSolicitud);
  afirmar(fila?.perro?.eliminado === true, "la solicitud muestra perro.eliminado = true");
});

flujo("F6", "Baja y restauración de una cuenta", ["admin"], async () => {
  const e = await usuario("e");
  const a = await usuario("a");
  const b = await usuario("b");
  const ajeno = await crearPerro(b.cliente, `Ajeno ${MARCA}`);
  const suyo = await crearPerro(e.cliente, `Suyo ${MARCA}`);
  const sE = await solicitar(e, ajeno.idPerro); // pendiente como solicitante
  const sA = await solicitar(a, suyo.idPerro); // pendiente como publicador
  const test = { ritmo: 1, dedicacion: 0, vivienda: "casa_con_patio", horasSolo: "menos_4", aceptaNecesidades: true, experiencia: 1 };
  estado(await e.cliente.put("/api/recommendation/test", test), 204, "guardar el test de E");
  estado(await e.cliente.get("/api/recommendation/test"), 200, "leer el test de E");
  estado(await new Cliente("v").get(`/api/dogs/${suyo.idPerro}`), 200, "el perro de E es visible antes de la baja");
  codigo(await admin.del(`/api/auth/users/${(await admin.get("/api/auth/me")).cuerpo.idUsuario}`), 409, "CONFLICTO", "el administrador no se elimina a sí mismo");
  estado(await admin.del(`/api/auth/users/${e.idUsuario}`), 200, "eliminar la cuenta de E");
  estado(await e.cliente.get("/api/auth/me"), 401, "las sesiones de E se cierran");
  codigo(await new Cliente("v").post("/api/auth/login", { correo: e.correo, contrasena: CLAVE }), 401, "NO_AUTENTICADO", "E no inicia sesión");
  await hasta("los perros de E se ocultan", async () => (await new Cliente("v").get(`/api/dogs/${suyo.idPerro}`)).status === 404);
  await hasta("las solicitudes de E y las dirigidas a E se rechazan", async () => (await b.cliente.get("/api/requests/adoptions/received")).cuerpo.find((s: any) => s.idSolicitud === sE.idSolicitud)?.estado === "rechazada" && (await estadoSolicitud(a, sA.idSolicitud)) === "rechazada");
  estado(await new Cliente("v").get(`/api/auth/users/${e.idUsuario}`), 404, "el perfil de E responde 404");
  const verEliminado = await admin.get(`/api/dogs/${suyo.idPerro}`);
  afirmar(verEliminado.status === 200 && verEliminado.cuerpo.eliminado === true, "el administrador ve el perro de la cuenta dada de baja");
  const todos = await admin.get("/api/auth/users?incluirEliminados=true&q=" + encodeURIComponent(e.correo.split("@")[0]));
  afirmar((todos.cuerpo as any[]).some((u) => u.idUsuario === e.idUsuario && u.eliminado === true), "el listado de administración incluye la cuenta eliminada");
});

flujo("F6B", "Restauración: los perros vuelven; el test y las solicitudes no", ["admin"], async () => {
  const e = ctx.e as Usuario;
  afirmar(e, "falta E (flujo F6)");
  const r = await admin.post(`/api/auth/users/${e.idUsuario}/restore`);
  afirmar(r.status === 200 || r.status === 204 || r.status === 409, `restaurar: ${r.status}`);
  const login = await e.cliente.post("/api/auth/login", { correo: e.correo, contrasena: CLAVE });
  estado(login, 200, "E vuelve a iniciar sesión");
  const mios = await e.cliente.get("/api/dogs/mine");
  estado(mios, 200, "mis perros");
  await hasta("los perros de E vuelven a verse", async () => (await new Cliente("v").get(`/api/dogs/${(mios.cuerpo.items as any[])[0].idPerro}`)).status === 200);
  estado(await e.cliente.get("/api/recommendation/test"), 404, "el test de E se borró de forma definitiva");
});

flujo("PERFIL", "Perfil público, contacto, favoritos y catálogos", ["admin"], async () => {
  const b = await usuario("b");
  const a = await usuario("a");
  const perro = await crearPerro(b.cliente, `Perfil ${MARCA}`);
  const visitante = await new Cliente("v").get(`/api/auth/users/${b.idUsuario}`);
  estado(visitante, 200, "perfil público");
  afirmar(!("telefono" in visitante.cuerpo) && !("correo" in visitante.cuerpo), "un visitante no ve teléfono ni correo");
  const tarjeta = (visitante.cuerpo.perros as any[]).find((p) => p.idPerro === perro.idPerro);
  afirmar(tarjeta, "el perfil muestra los perros del usuario");
  for (const campo of ["idPerro", "nombre", "fechaNacimiento", "tamano", "sexo", "estado", "fotoPrincipal"]) afirmar(campo in tarjeta, `la tarjeta de perro del perfil lleva ${campo}`);
  const conSesion = await a.cliente.get(`/api/auth/users/${b.idUsuario}`);
  afirmar(conSesion.cuerpo.telefono === b.telefono && conSesion.cuerpo.correo === b.correo, "con sesión se ve el contacto");
  // Favoritos
  estado(await a.cliente.put(`/api/dogs/${perro.idPerro}/favorite`), 204, "marcar favorito");
  const fav = await a.cliente.get("/api/dogs/favorites");
  estado(fav, 200, "favoritos");
  afirmar((fav.cuerpo.items as any[]).some((p) => p.idPerro === perro.idPerro), "el favorito aparece");
  estado(await a.cliente.del(`/api/dogs/${perro.idPerro}/favorite`), 204, "quitar favorito");
  const fav2 = await a.cliente.get("/api/dogs/favorites");
  afirmar(!(fav2.cuerpo.items as any[]).some((p) => p.idPerro === perro.idPerro), "el favorito se quita");
  estado(await new Cliente("v").get("/api/dogs/favorites"), 401, "favoritos sin sesión");
  // Ficha: el contacto del publicador solo con sesión.
  const ficha = await new Cliente("v").get(`/api/dogs/${perro.idPerro}`);
  afirmar(ficha.cuerpo.publicador && !("telefono" in ficha.cuerpo.publicador), "la ficha no muestra el teléfono a un visitante");
  // Filtros
  const filtro = await new Cliente("v").get("/api/dogs?tamano=mediano&sexo=macho&pagina=1&limite=5");
  estado(filtro, 200, "filtros");
  afirmar(filtro.cuerpo.limite === 5 && (filtro.cuerpo.items as any[]).length <= 5, "paginación");
  // Catálogos (administrador)
  const nombre = `E2E ${MARCA}`;
  const nueva = await admin.post("/api/dogs/catalogs/breeds", { nombre });
  estado(nueva, 201, "crear raza");
  codigo(await admin.post("/api/dogs/catalogs/breeds", { nombre: nombre.toLowerCase() }), 409, "CONFLICTO", "raza duplicada");
  codigo(await a.cliente.post("/api/dogs/catalogs/breeds", { nombre: "X" }), 403, "SIN_PERMISO", "un miembro no edita catálogos");
  estado(await admin.put(`/api/dogs/catalogs/breeds/${nueva.cuerpo.id}`, { activo: false }), 200, "desactivar raza");
  estado(await admin.del(`/api/dogs/catalogs/breeds/${nueva.cuerpo.id}`), 204, "borrar raza");
  // Foto de perfil
  const form = new FormData();
  form.append("file", new Blob([PNG], { type: "image/png" }), "perfil.png");
  const foto = await a.cliente.pedir("POST", "/api/auth/me/photo", { form });
  estado(foto, 200, "foto de perfil");
  afirmar(foto.cuerpo.perfil?.fotoUrl, "la foto de perfil devuelve la clave en perfil.fotoUrl");
});

flujo("F8", "Recomendaciones (respaldo sin clave de Gemini) con perros reales", [], async () => {
  const b = await usuario("b");
  const a = await usuario("a");
  codigo(await a.cliente.get("/api/recommendation/recommendations"), 404, "NO_ENCONTRADO", "sin test no hay recomendaciones");
  for (let i = 1; i <= 7; i++) await crearPerro(b.cliente, `Candidato ${i} ${MARCA}`, { tamano: ["pequeno", "mediano", "grande"][i % 3], sexo: i % 2 ? "macho" : "hembra" });
  codigo(await a.cliente.put("/api/recommendation/test", { ritmo: 5 }), 400, "VALIDACION", "test inválido");
  const test = { ritmo: 0, dedicacion: 1, vivienda: "casa_con_patio", horasSolo: "entre_4_8", aceptaNecesidades: true, experiencia: 0, comentario: "Busco un compañero tranquilo" };
  estado(await a.cliente.put("/api/recommendation/test", test), 204, "guardar el test");
  estado(await a.cliente.get("/api/recommendation/test"), 200, "leer el test recién guardado");
  const r = await a.cliente.get("/api/recommendation/recommendations");
  estado(r, 200, "recomendaciones");
  afirmar(r.cuerpo.recomendaciones?.length === 6, `deben ser 6 recomendaciones y llegaron ${r.cuerpo.recomendaciones?.length}`);
  afirmar(r.cuerpo.fuente === "respaldo", `sin clave de Gemini la fuente es respaldo (${r.cuerpo.fuente})`);
  const ids = new Set<string>();
  for (const rec of r.cuerpo.recomendaciones as any[]) {
    afirmar(rec.porQueEncaja && rec.loQueDebesSaber, "cada recomendación lleva los dos textos");
    afirmar(rec.perro.idPerro && rec.perro.nombre && rec.perro.fechaNacimiento && rec.perro.tamano && rec.perro.sexo && rec.perro.estado === "disponible", "el perro lleva los campos de la tarjeta");
    afirmar(!ids.has(rec.perro.idPerro), "sin repetidos");
    ids.add(rec.perro.idPerro);
    const real = await new Cliente("v").get(`/api/dogs/${rec.perro.idPerro}`);
    estado(real, 200, "el perro recomendado existe en Dogs");
    afirmar(real.cuerpo.publicador?.idUsuario !== a.idUsuario, "no se recomiendan perros propios");
  }
  afirmar(!JSON.stringify(r.cuerpo).includes("afinidad"), "la afinidad no se expone");
  estado(await a.cliente.del("/api/recommendation/test"), 204, "borrar el test");
  estado(await a.cliente.get("/api/recommendation/test"), 404, "el test se borró");
  codigo(await new Cliente("v").get("/api/recommendation/recommendations"), 401, "NO_AUTENTICADO", "sin sesión");
});

// ---------- Ejecución ----------

const seleccion = process.argv.slice(2).map((s) => s.toUpperCase());
const resultados: { id: string; nombre: string; ok: boolean; detalle?: string; ms: number }[] = [];

const ejecutar = async () => {
  console.log(`E2E contra ${BASE} (marca ${MARCA})`);
  for (const f of flujos) {
    if (f.id !== "SETUP" && seleccion.length && !seleccion.includes(f.id) && !(f.id === "F6B" && seleccion.includes("F6"))) continue;
    if (f.id !== "SETUP" && !admin) {
      resultados.push({ id: f.id, nombre: f.nombre, ok: false, detalle: "sin sesión de administrador (falló SETUP)", ms: 0 });
      continue;
    }
    const t = Date.now();
    try {
      await f.fn();
      resultados.push({ id: f.id, nombre: f.nombre, ok: true, ms: Date.now() - t });
      console.log(`  PASS  ${f.id.padEnd(7)} ${f.nombre} (${((Date.now() - t) / 1000).toFixed(1)} s)`);
    } catch (e) {
      const detalle = e instanceof Error ? e.message : String(e);
      resultados.push({ id: f.id, nombre: f.nombre, ok: false, detalle, ms: Date.now() - t });
      console.log(`  FAIL  ${f.id.padEnd(7)} ${f.nombre}\n        ${detalle}`);
    }
  }
  const fallidos = resultados.filter((r) => !r.ok);
  console.log(`\n${resultados.length - fallidos.length}/${resultados.length} flujos correctos`);
  process.exit(fallidos.length ? 1 : 0);
};

void ejecutar();
