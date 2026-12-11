/**
 * his-diagnostico — comprueba desde Supabase si la API del hospital responde y
 * qué servicios ofrece, sin n8n de por medio.
 *
 * Sólo hace GET de lectura. Nunca devuelve datos de pacientes: de cada servicio
 * devuelve el estado HTTP, el tipo de contenido, cuántos registros trae y los
 * NOMBRES de los campos del primer registro (no sus valores). De la
 * documentación OpenAPI/Swagger, si existe, devuelve la lista de rutas.
 *
 * Requiere el JWT del proyecto (verify_jwt por defecto), así que no queda
 * expuesta como las funciones públicas.
 */
import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import { fetchConTimeout, HIS_BASE_URL } from "../_shared/his.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};

const DOCUMENTACION = ["/openapi.json", "/swagger.json", "/swagger/v1/swagger.json", "/api-docs", "/v3/api-docs", "/docs", "/"];

// Rutas candidatas para la consulta de pacientes. Se llaman con un documento
// que no existe ("0") para no traer datos de nadie.
const PACIENTES = ["/pacientes", "/paciente", "/pacientes/0", "/paciente/0", "/genpacien", "/consulta-paciente"];

function resumen(cuerpo: unknown) {
  const lista = Array.isArray(cuerpo)
    ? cuerpo
    : ((cuerpo as Record<string, unknown>)?.data || (cuerpo as Record<string, unknown>)?.results) as unknown[] | undefined;
  if (Array.isArray(lista)) {
    const primero = lista[0];
    return {
      registros: lista.length,
      campos: primero && typeof primero === "object" ? Object.keys(primero as object) : [],
    };
  }
  if (cuerpo && typeof cuerpo === "object") return { claves: Object.keys(cuerpo as object) };
  return {};
}

async function probar(ruta: string, query = "") {
  const url = `${HIS_BASE_URL}${ruta}${query}`;
  const t0 = Date.now();
  try {
    const res = await fetchConTimeout(url, { headers: { accept: "application/json, text/html;q=0.5" } }, 15000);
    const tipo = res.headers.get("content-type") || "";
    const texto = await res.text();
    const out: Record<string, unknown> = { ruta: ruta + query, status: res.status, tipo, bytes: texto.length, ms: Date.now() - t0 };
    if (tipo.includes("json")) {
      try {
        const json = JSON.parse(texto);
        if (json?.paths && typeof json.paths === "object") {
          out.rutas_api = Object.entries(json.paths).map(([p, ops]) =>
            `${Object.keys(ops as object).join(",").toUpperCase()} ${p}`
          );
        } else {
          Object.assign(out, resumen(json));
          // Mensajes de error del propio HIS (no son datos de pacientes).
          if (!res.ok) out.mensaje = JSON.stringify(json).slice(0, 300);
        }
      } catch {
        out.json_invalido = true;
      }
    } else if (tipo.includes("html")) {
      out.titulo = (/<title>([^<]*)<\/title>/i.exec(texto)?.[1] || "").slice(0, 120);
      // Swagger UI / Redoc enlazan el JSON de la especificación.
      out.enlaces_spec = [...texto.matchAll(/["']([^"']*(?:openapi|swagger)[^"']*\.json)["']/gi)].map((m) => m[1]).slice(0, 5);
    }
    return out;
  } catch (e) {
    const err = e as { name?: string; message?: string };
    return { ruta: ruta + query, error: err?.name === "AbortError" ? "timeout" : (err?.message || String(e)), ms: Date.now() - t0 };
  }
}

serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  const documentacion = [];
  for (const r of DOCUMENTACION) documentacion.push(await probar(r));

  const pacientes = await Promise.all(PACIENTES.map((r) => probar(r, r.endsWith("/0") ? "" : "?filtro=0")));

  // Servicios que ya usaba n8n: confirman que la API es alcanzable desde aquí.
  const conocidos = await Promise.all([
    probar("/plantillas-consentimiento", "?filtro=VENOPUNCION"),
    probar("/medicos", "?filtro=ZZZ&limit=1"),
  ]);

  return new Response(
    JSON.stringify({ his: HIS_BASE_URL, fecha: new Date().toISOString(), conocidos, documentacion, pacientes }, null, 2),
    { headers: { "Content-Type": "application/json", ...corsHeaders } },
  );
});
