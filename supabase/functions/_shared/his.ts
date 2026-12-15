/**
 * his.ts — conexión directa con la API del hospital (HIS), sin n8n.
 *
 * Hasta diciembre de 2026 la app hablaba con el HIS a través de dos flujos de
 * n8n (webhook.mcmasociados.tech): `consulta-paciente` y `crear_consentimiento`.
 * Cuando ese servidor se cayó, la app dejó de poder buscar pacientes y de
 * registrar consentimientos. Este módulo hace lo mismo que hacían esos flujos,
 * pero desde las propias edge functions de Supabase.
 *
 * La lógica de registro es la del flujo "Crear Consentimiento HPLAD v2"
 * (rama claude/n8n-consent-workflow-coqf3s, carpeta n8n/), incluidas sus
 * protecciones:
 *   · no se acepta la primera plantilla/médico de la lista: se exige una
 *     coincidencia inequívoca por nombre (el 22/09/2026 se crearon 51
 *     consentimientos sobre la plantilla equivocada por aceptar `[0]`);
 *   · la firma puede llegar como URL de Storage o como data URI;
 *   · si falta la firma no se llama a la API.
 *
 * Variables de entorno (secretos de Supabase), todas opcionales:
 *   HIS_BASE_URL         URL de la API del hospital (por defecto la que usaba n8n)
 *   HIS_MODE             "directo" (por defecto) o "n8n" para volver al webhook
 *   HIS_PACIENTE_PATH    ruta de la consulta de pacientes en la API del HIS
 *   HIS_PACIENTE_PARAM   nombre del parámetro con el documento
 */
import { componerPng } from "./hisImagen.ts";

export const HIS_BASE_URL = (Deno.env.get("HIS_BASE_URL") || "http://190.145.223.146:99").replace(/\/+$/, "");

/** true mientras no se pida explícitamente volver a n8n (HIS_MODE=n8n). */
export function hisModoDirecto(): boolean {
  return (Deno.env.get("HIS_MODE") || "directo").trim().toLowerCase() !== "n8n";
}

// ── HTTP ─────────────────────────────────────────────────────────────────────

export async function fetchConTimeout(url: string, init: RequestInit, ms: number): Promise<Response> {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(id);
  }
}

function describirFallo(e: unknown): string {
  const err = e as { name?: string; message?: string };
  if (err?.name === "AbortError") return "el HIS no respondió a tiempo";
  return err?.message || String(e);
}

async function leerJson(res: Response): Promise<unknown> {
  const texto = await res.text();
  if (!texto.trim()) return null;
  try {
    return JSON.parse(texto);
  } catch {
    return { raw: texto.slice(0, 2000) };
  }
}

// ── Búsqueda inequívoca de médico / plantilla ────────────────────────────────

export function normalizarNombre(texto: unknown): string {
  return String(texto == null ? "" : texto)
    .normalize("NFD").replace(/[̀-ͯ]/g, "")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, " ")
    .trim();
}

function nombreDe(registro: Record<string, unknown>, campos: string[]): string {
  for (const c of campos) {
    const v = registro?.[c];
    if (typeof v === "string" && v.trim()) return v;
  }
  return "";
}

export interface Eleccion {
  oid: number | string | null;
  elegido?: string;
  total: number;
  ambiguo?: boolean;
  candidatos: string[];
  fallo?: string | null;
  sinBuscado?: boolean;
}

/**
 * Devuelve el OID SÓLO si hay una coincidencia inequívoca con `buscado`.
 *
 * `/plantillas-consentimiento` y `/medicos` tratan `filtro` como sugerencia: si
 * no acierta, responden con el catálogo entero y un 200. Por eso se compara el
 * nombre, ignorando tildes, mayúsculas y separadores, y tolerando los prefijos
 * del hospital ("CI lab ", "CI rx ").
 */
export function elegirOid(respuesta: unknown, buscado: string, campos: string[]): Eleccion {
  const r = respuesta as Record<string, unknown> | unknown[] | null;
  const lista: Record<string, unknown>[] = Array.isArray(r)
    ? (r as Record<string, unknown>[])
    : ((r as Record<string, unknown>)?.data || (r as Record<string, unknown>)?.results || []) as Record<string, unknown>[];
  const total = Array.isArray(lista) ? lista.length : 0;
  const base: Eleccion = { oid: null, total, candidatos: [] };

  const objetivo = normalizarNombre(buscado);
  if (!objetivo) return { ...base, sinBuscado: true };
  if (total === 0) return base;

  const vistos = lista.map((reg) => ({
    oid: (reg?.oid ?? null) as number | string | null,
    nombre: nombreDe(reg, campos),
  }));

  const exactos = vistos.filter((v) => normalizarNombre(v.nombre) === objetivo);
  const contienen = vistos.filter((v) => {
    const n = normalizarNombre(v.nombre);
    return n !== objetivo && (" " + n + " ").includes(" " + objetivo + " ");
  });

  const elegidos = exactos.length > 0 ? exactos : contienen;
  if (elegidos.length === 1 && elegidos[0].oid != null) {
    return { ...base, oid: elegidos[0].oid, elegido: elegidos[0].nombre };
  }

  return {
    ...base,
    ambiguo: elegidos.length > 1,
    candidatos: (elegidos.length > 1 ? elegidos : vistos).slice(0, 10).map((v) => v.nombre || `oid ${v.oid}`),
  };
}

async function buscarEnCatalogo(ruta: string, filtro: string, campos: string[], extra: Record<string, string> = {}): Promise<Eleccion> {
  const qs = new URLSearchParams({ filtro, ...extra });
  try {
    const res = await fetchConTimeout(`${HIS_BASE_URL}${ruta}?${qs}`, { headers: { accept: "application/json" } }, 20000);
    const cuerpo = await leerJson(res);
    if (!res.ok) {
      return { oid: null, total: 0, candidatos: [], fallo: `HTTP ${res.status} ${JSON.stringify(cuerpo).slice(0, 300)}` };
    }
    return elegirOid(cuerpo, filtro, campos);
  } catch (e) {
    return { oid: null, total: 0, candidatos: [], fallo: describirFallo(e) };
  }
}

// ── Imágenes (firma, huella) ─────────────────────────────────────────────────

export interface Imagen {
  bytes: Uint8Array;
  mime: string;
  nombre: string;
  origen: "descarga" | "data_uri" | "base64";
}

function base64ABytes(b64: string): Uint8Array {
  const bin = atob(b64.replace(/\s+/g, ""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** La imagen puede llegar como URL http(s), data URI o base64 suelto. */
export async function obtenerImagen(valor: unknown, nombre: string): Promise<Imagen | null> {
  const texto = typeof valor === "string" ? valor.trim() : "";
  if (!texto || texto === "null" || texto === "undefined") return null;

  if (/^https?:\/\//i.test(texto)) {
    try {
      const res = await fetchConTimeout(texto, { headers: { Accept: "image/*,*/*" } }, 20000);
      if (!res.ok) return null;
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.length === 0) return null;
      const mime = (res.headers.get("content-type") || "image/png").split(";")[0].trim();
      return { bytes, mime, nombre, origen: "descarga" };
    } catch {
      return null;
    }
  }

  const m = /^data:([^;,]*)(;base64)?,([\s\S]*)$/i.exec(texto);
  if (m) {
    const mime = m[1] || "image/png";
    const cuerpo = (m[3] || "").replace(/\s+/g, "");
    if (!cuerpo) return null;
    const bytes = m[2] ? base64ABytes(cuerpo) : new TextEncoder().encode(decodeURIComponent(cuerpo));
    return { bytes, mime, nombre, origen: "data_uri" };
  }

  const limpio = texto.replace(/\s+/g, "");
  if (limpio.length > 100 && /^[A-Za-z0-9+/]+={0,2}$/.test(limpio)) {
    return { bytes: base64ABytes(limpio), mime: "image/png", nombre, origen: "base64" };
  }
  return null;
}

/**
 * PDF de una página con el texto "Sin informacion". Es lo que el flujo de n8n
 * en producción mandaba en `hcpacfir` cuando firma el acudiente y el paciente
 * no puede firmar: la API exige ese campo. Se conserva igual para no cambiar
 * cómo quedan esos consentimientos en el HIS.
 */
const PDF_SIN_INFORMACION =
  "JVBERi0xLjQKJeLjz9MKMSAwIG9iago8PC9UeXBlL0NhdGFsb2cvUGFnZXMgMiAwIFI+PgplbmRvYmoKMiAwIG9iago8PC9UeXBlL1BhZ2VzL0tpZHNbMyAwIFJdL0NvdW50IDE+PgplbmRvYmoKMyAwIG9iago8PC9UeXBlL1BhZ2UvTWVkaWFCb3hbMCAwIDYxMiA3OTJdL1Jlc291cmNlczw8L0ZvbnQ8PC9GMSA8PC9UeXBlL0ZvbnQvU3VidHlwZS9UeXBlMS9CYXNlRm9udC9IZWx2ZXRpY2E+Pj4+Pj4vQ29udGVudHMgNCAwIFI+PgplbmRvYmoKNCAwIG9iago8PC9MZW5ndGggNTU+PgpzdHJlYW0KQlQKL0YxIDEyIFRmCjEwMCA3MDAgVGQKKFNpbiBpbmZvcm1hY2lvbikgVGoKRVQKZW5kc3RyZWFtCmVuZG9iagp4cmVmCjAgNQowMDAwMDAwMDAwIDY1NTM1IGYgCjAwMDAwMDAwMTUgMDAwMDAgbiAKMDAwMDAwMDA2NCAwMDAwMCBuIAowMDAwMDAwMTIxIDAwMDAwIG4gCjAwMDAwMDAyODYgMDAwMDAgbiAKdHJhaWxlcgo8PC9TaXplIDUvUm9vdCAxIDAgUj4+CnN0YXJ0eHJlZgozOTEKJSVFT0Y=";

// ── Registro del consentimiento ──────────────────────────────────────────────

/** Lo que manda la app (mismo contrato que tenía el webhook crear_consentimiento). */
export interface ConsentimientoHis {
  consent_id?: string;
  paciente_numero_documento: string;
  paciente_tipo_documento?: string;
  paciente_firma?: string | null;
  paciente_foto?: string | null;
  paciente_huella?: string | null;
  acudiente_nombre_completo?: string | null;
  acudiente_documento?: string | null;
  acudiente_parentesco?: string | null;
  acudiente_firma?: string | null;
  procedimiento_medico?: string;
  nombre_consentimiento: string;
  aceptacion_procedimiento?: string;
  fecha_documento?: string;
  profesional_nombre_completo: string;
  riesgos_situacion_clinica?: string | null;
}

/** Misma forma que devolvía el flujo de n8n, para que la app no cambie. */
export interface ResultadoHis {
  ok: boolean;
  status: number;
  mensaje: string;
  error?: string;
  sugerencia?: string;
  errores: string[];
  respuesta_api: unknown;
  diagnostico: Record<string, unknown>;
}

function detalleBusqueda(r: Eleccion): string {
  if (r.ambiguo) return ` Hay varias coincidencias y ninguna es inequívoca: ${r.candidatos.join(" | ")}.`;
  if (r.total > 0) return ` El HIS devolvió ${r.total} registro(s), ninguno con ese nombre: ${r.candidatos.join(" | ")}.`;
  return "";
}

function fallo(errores: string[], diagnostico: Record<string, unknown>, status = 422, respuesta: unknown = null): ResultadoHis {
  const sugerencia = errores.find((e) => e.startsWith("SUGERENCIA: "))?.slice(12);
  const lista = errores.filter((e) => !e.startsWith("SUGERENCIA: "));
  return {
    ok: false,
    status,
    mensaje: "No se pudo crear el consentimiento en el HIS",
    error: lista.join(" "),
    sugerencia,
    errores: lista,
    respuesta_api: respuesta,
    diagnostico,
  };
}

export async function registrarConsentimientoEnHis(body: ConsentimientoHis): Promise<ResultadoHis> {
  const errores: string[] = [];

  // 1) Quién firma y qué decidió
  const aceptacion = String(body.aceptacion_procedimiento || "").toLowerCase().trim();
  const estado = ["aceptado", "aprobar", "aprobado"].includes(aceptacion) ? 1 : 0;

  // 2) Imágenes. La "huella" es la que n8n componía junto a la firma: en la
  //    firma remota llega aparte (paciente_huella); en la tablet llega en
  //    paciente_foto, igual que la leía el flujo de producción.
  const [firmaPaciente, firmaAcudiente, huella] = await Promise.all([
    obtenerImagen(body.paciente_firma, "firma_paciente.png"),
    obtenerImagen(body.acudiente_firma, "firma_acudiente.png"),
    obtenerImagen(body.paciente_huella || body.paciente_foto, "huella_paciente.png"),
  ]);
  const conAcudiente = !!firmaAcudiente;
  const tipoFirmante = conAcudiente ? 1 : 2; // hcatipaut: 1 acudiente, 2 paciente

  if (body.acudiente_firma && !firmaAcudiente) {
    errores.push("Llegó firma de acudiente pero no se pudo leer la imagen.");
  }
  if (!conAcudiente && !firmaPaciente) {
    errores.push("No se pudo obtener la firma del paciente: sin firma no se registra el consentimiento.");
  }

  // 3) Firma del paciente, compuesta con la huella si ambas son PNG
  let composicion = "no_aplica";
  let firmaFinal: { bytes: Uint8Array; mime: string; nombre: string } | null = firmaPaciente;
  if (firmaPaciente && huella) {
    if (!firmaPaciente.mime.includes("png") || !huella.mime.includes("png")) {
      composicion = "omitida_formato_no_png";
    } else {
      try {
        firmaFinal = { bytes: componerPng(firmaPaciente.bytes, huella.bytes), mime: "image/png", nombre: "firma_huella_paciente.png" };
        composicion = "ok";
      } catch (e) {
        composicion = `fallo: ${(e as Error).message}`;
      }
    }
  }

  // 4) Médico y plantilla (en paralelo; cada uno exige coincidencia inequívoca)
  const [medico, plantilla] = await Promise.all([
    buscarEnCatalogo("/medicos", (body.profesional_nombre_completo || "").trim(), ["gmenomcom", "nombre", "descripcion"], { limit: "100" }),
    buscarEnCatalogo("/plantillas-consentimiento", (body.nombre_consentimiento || "").trim(), ["hclnombre", "nombre", "descripcion"]),
  ]);

  if (medico.fallo) {
    errores.push(`No se pudo consultar /medicos del HIS: ${medico.fallo}.`);
  } else if (medico.sinBuscado) {
    errores.push("El consentimiento no trae el nombre del profesional.");
  } else if (!medico.oid) {
    errores.push(
      `El profesional "${body.profesional_nombre_completo}" no se pudo identificar en el HIS.${detalleBusqueda(medico)}`,
    );
    errores.push("SUGERENCIA: Verifique que el nombre del profesional esté registrado en el hospital tal cual.");
  }

  if (plantilla.fallo) {
    errores.push(`No se pudo consultar /plantillas-consentimiento del HIS: ${plantilla.fallo}.`);
  } else if (plantilla.sinBuscado) {
    errores.push("El consentimiento no trae nombre_consentimiento.");
  } else if (!plantilla.oid) {
    errores.push(
      `No se pudo identificar la plantilla "${body.nombre_consentimiento}" en el HIS; no se crea el consentimiento para no firmarlo sobre otra plantilla.${detalleBusqueda(plantilla)}`,
    );
  }

  const diagnostico: Record<string, unknown> = {
    modo: "directo",
    his: HIS_BASE_URL,
    firma_paciente: firmaPaciente?.origen || "ausente",
    firma_acudiente: firmaAcudiente?.origen || "ausente",
    huella: huella?.origen || "ausente",
    composicion,
    medico: { oid: medico.oid, elegido: medico.elegido || null, encontrados: medico.total, fallo: medico.fallo || null },
    plantilla: {
      pedida: body.nombre_consentimiento,
      oid: plantilla.oid,
      elegida: plantilla.elegido || null,
      encontrados: plantilla.total,
      fallo: plantilla.fallo || null,
    },
  };

  if (errores.length > 0) {
    const sinConexion = !!(medico.fallo || plantilla.fallo);
    if (sinConexion) errores.push("SUGERENCIA: El servidor del HIS no respondió; intente de nuevo en unos minutos.");
    return fallo(errores, diagnostico, sinConexion ? 502 : 422);
  }

  // 5) POST /consentimientos (multipart, mismos campos que el flujo de n8n)
  const form = new FormData();
  const campos: Record<string, string> = {
    hcnplconsinf: String(plantilla.oid),
    genmedico: String(medico.oid),
    pacnumdoc: String(body.paciente_numero_documento || ""),
    hcadetdoc: String(body.paciente_tipo_documento || "CC"),
    hcaproced: String(body.procedimiento_medico || ""),
    hccfecdoc: String(body.fecha_documento || new Date().toISOString().split("T")[0]),
    hcarieind: String(body.riesgos_situacion_clinica ?? ""),
    hcaautinf: String(estado),
    hcaautoproc: String(estado),
    hcaautent: String(estado),
    hcatipaut: String(tipoFirmante),
    hcaresaut: String(body.acudiente_nombre_completo ?? ""),
    hcadocresaut: String(body.acudiente_documento ?? ""),
    hcaparent: String(body.acudiente_parentesco ?? ""),
  };
  for (const [k, v] of Object.entries(campos)) form.append(k, v);

  if (firmaFinal) {
    form.append("hcpacfir", new Blob([new Uint8Array(firmaFinal.bytes)], { type: firmaFinal.mime }), firmaFinal.nombre);
  } else {
    // Sólo llega aquí con acudiente: el paciente no firma (ver PDF_SIN_INFORMACION).
    form.append("hcpacfir", new Blob([new Uint8Array(base64ABytes(PDF_SIN_INFORMACION))], { type: "application/pdf" }), "sin_firma_paciente.pdf");
  }
  if (firmaAcudiente) {
    form.append("hcrepfir", new Blob([new Uint8Array(firmaAcudiente.bytes)], { type: firmaAcudiente.mime }), firmaAcudiente.nombre);
  }

  let res: Response;
  try {
    res = await fetchConTimeout(`${HIS_BASE_URL}/consentimientos`, { method: "POST", headers: { accept: "application/json" }, body: form }, 60000);
  } catch (e) {
    return fallo(
      [`No se pudo enviar el consentimiento al HIS: ${describirFallo(e)}.`, "SUGERENCIA: Intente de nuevo en unos minutos."],
      diagnostico,
      502,
    );
  }

  const respuesta = await leerJson(res);
  if (!res.ok) {
    const detalle = JSON.stringify(respuesta ?? "").slice(0, 600);
    const lista = [`El HIS rechazó el consentimiento (HTTP ${res.status}): ${detalle}`];
    if (/HCNFOLIO|folio/i.test(detalle)) {
      lista.push(
        "SUGERENCIA: El paciente no tiene un folio de historia clínica abierto. Hay que admitirlo / abrirle el folio en Dinámica antes de registrar el consentimiento.",
      );
    }
    return fallo(lista, diagnostico, res.status, respuesta);
  }

  return {
    ok: true,
    status: res.status,
    mensaje: "Consentimiento creado en la historia clínica",
    errores: [],
    respuesta_api: respuesta,
    diagnostico,
  };
}

// ── Consulta de pacientes ────────────────────────────────────────────────────

export interface ResultadoPaciente {
  ok: boolean;
  status: number;
  error?: string;
  errorType?: string;
  /** Registro tal como lo devuelve el HIS, más los campos que lee la app. */
  data?: Record<string, unknown>;
}

function primero(...valores: unknown[]): string {
  for (const v of valores) {
    if (v !== undefined && v !== null && String(v).trim() !== "") return String(v).trim();
  }
  return "";
}

/**
 * GENPACIEN.PACTIPDOC guarda el tipo de documento como número. Se traduce a
 * las siglas del formulario de la tablet (CC, TI…) para que la app pueda
 * compararlo con el tipo elegido. Códigos tomados del CASE PACTIPDOC de
 * Solvot (adaptador Dinámica, La Mesa). Un código desconocido se devuelve
 * vacío: la app omite la comparación en vez de bloquear al paciente.
 */
const TIPOS_DOCUMENTO_DINAMICA: Record<string, string> = {
  "0": "NI", "1": "CC", "2": "CE", "3": "TI", "4": "RC", "5": "PA", "6": "AS",
  "7": "MS", "9": "SC", "10": "CN", "12": "PE", "14": "PT",
};

export function tipoDocumentoApp(valor: string): string {
  const v = valor.trim();
  if (!/^\d+$/.test(v)) return v;
  return TIPOS_DOCUMENTO_DINAMICA[String(Number(v))] || "";
}

/**
 * Traduce el registro del HIS a los nombres que ya lee la app
 * (src/services/patientApi.ts: nombrePaciente, edadPaciente, fechaNacimiento…).
 * Acepta los nombres de columna de Dinámica Gerencial (GENPACIEN: PACPRINOM,
 * PACPRIAPE, GPAFECNAC…) en mayúsculas o minúsculas, y nombres genéricos.
 */
export function mapearPaciente(reg: Record<string, unknown>): Record<string, unknown> {
  const g = (k: string) => reg[k] ?? reg[k.toUpperCase()] ?? reg[k.toLowerCase()];
  const nombreCompuesto = [g("pacprinom"), g("pacsegnom"), g("pacpriape"), g("pacsegape")]
    .filter((v) => v !== undefined && v !== null && String(v).trim() !== "")
    .map((v) => String(v).trim())
    .join(" ");
  const nombre = primero(
    g("nombrePaciente"), g("nombre_paciente"), g("nombre_completo"), g("nombreCompleto"),
    g("pacnomcom"), g("gpanomcom"), nombreCompuesto, g("nombre"),
  );
  return {
    ...reg,
    nombrePaciente: nombre,
    documentoPaciente: primero(g("documentoPaciente"), g("pacnumdoc"), g("numero_documento"), g("documento")),
    tipoDocumento: tipoDocumentoApp(primero(g("tipoDocumento"), g("pactipdoc"), g("tipo_documento"))),
    fechaNacimiento: primero(g("fechaNacimiento"), g("gpafecnac"), g("fecha_nacimiento")),
    edadPaciente: primero(g("edadPaciente"), g("edad")),
    sexo: primero(g("sexo"), g("gpasexpac")),
    telefono: primero(g("telefono"), g("gpatelefono"), g("pactelefono"), g("celular")),
    direccion: primero(g("direccion"), g("gpadircasa"), g("pacdireccion")),
    email: primero(g("email"), g("correo"), g("gpacorele")),
    eps: primero(g("eps"), g("entidad"), g("gendetcon")),
  };
}

export async function consultarPacienteEnHis(documento: string): Promise<ResultadoPaciente> {
  const ruta = Deno.env.get("HIS_PACIENTE_PATH") || "/pacientes";
  const param = Deno.env.get("HIS_PACIENTE_PARAM") || "filtro";
  const url = `${HIS_BASE_URL}${ruta}?${new URLSearchParams({ [param]: documento })}`;

  let res: Response;
  try {
    res = await fetchConTimeout(url, { headers: { accept: "application/json" } }, 25000);
  } catch (e) {
    const err = e as { name?: string };
    return {
      ok: false,
      status: 0,
      errorType: err?.name === "AbortError" ? "timeout" : "network",
      error: err?.name === "AbortError"
        ? "El sistema del hospital (HIS) no respondió a tiempo. Intente de nuevo en unos momentos."
        : "No se pudo conectar con el sistema del hospital (HIS).",
    };
  }

  const cuerpo = await leerJson(res);
  if (res.status === 404 && !cuerpo) {
    return { ok: false, status: 404, errorType: "http", error: "La consulta de pacientes del HIS no está disponible (404)." };
  }
  if (!res.ok) {
    return { ok: false, status: res.status, errorType: "http", error: `El HIS respondió con error ${res.status}.` };
  }

  const c = cuerpo as Record<string, unknown> | unknown[] | null;
  const lista = (Array.isArray(c) ? c : ((c as Record<string, unknown>)?.data || (c as Record<string, unknown>)?.results || (c ? [c] : []))) as Record<string, unknown>[];
  const registros = (Array.isArray(lista) ? lista : [lista]).filter((r) => r && typeof r === "object");

  // El filtro del HIS puede devolver coincidencias parciales: se exige el
  // documento exacto cuando el registro lo trae.
  const exacto = registros.filter((r) => {
    const doc = primero(r.pacnumdoc, r.PACNUMDOC, r.documento, r.numero_documento, r.documentoPaciente);
    return !doc || doc === documento;
  });

  if (exacto.length === 0) {
    return {
      ok: false,
      status: 200,
      errorType: "not_found",
      error: "No se encontraron datos del paciente. Valide la creación del mismo en el sistema para continuar.",
    };
  }

  const paciente = mapearPaciente(exacto[0]);
  if (!paciente.nombrePaciente) {
    return {
      ok: false,
      status: 200,
      errorType: "not_found",
      error: "El HIS devolvió el paciente sin nombre. Valide sus datos en el sistema.",
    };
  }
  return { ok: true, status: 200, data: paciente };
}
