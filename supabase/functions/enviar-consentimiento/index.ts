import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import { hisModoDirecto, registrarConsentimientoEnHis } from "../_shared/his.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  // Importante: supabase-js agrega headers x-supabase-client-* en el navegador.
  // Si no se permiten, el preflight CORS falla y la función ni siquiera se ejecuta.
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

// Sólo se usa con HIS_MODE=n8n. Por defecto el consentimiento se registra
// directamente en el HIS (ver _shared/his.ts).
const WEBHOOK_URL = "https://webhook.mcmasociados.tech/webhook/crear_consentimiento";

interface ConsentPayload {
  // Datos del paciente
  paciente_nombre_completo: string;
  paciente_tipo_documento: string;
  paciente_numero_documento: string;
  paciente_email: string | null;
  paciente_telefono: string | null;
  paciente_firma: string | null; // base64 de la firma
  paciente_foto: string | null; // URL de la foto
  paciente_tiene_discapacidad: boolean; // Indica si tiene discapacidad
  paciente_es_menor: boolean; // Indica si es menor de edad
  
  // Datos del acudiente/responsable (cuando aplica)
  acudiente_nombre_completo: string | null;
  acudiente_documento: string | null;
  acudiente_parentesco: string | null;
  acudiente_telefono: string | null;
  acudiente_firma: string | null; // base64 de la firma del acudiente
  
  // Datos del consentimiento
  tipo_procedimiento: string;
  procedimiento_medico: string; // Nombre completo del procedimiento médico
  diagnostico: string; // Nombre del procedimiento (igual a procedimiento_medico)
  nombre_consentimiento: string;
  aceptacion_procedimiento: string; // Aceptado o Rechazado
  fecha_firma: string;
  fecha_documento: string; // Formato YYYY-MM-DD
  
  // Datos del profesional
  profesional_nombre_completo: string;
  profesional_documento: string | null;
  profesional_firma: string | null; // base64 de la firma
  
  // PDF y metadatos
  pdf_url: string | null;
  riesgos_situacion_clinica: string | null;
  consent_id: string;
  payload_adicional: any;
}

serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), {
      status: 405,
      headers: { "Content-Type": "application/json", ...corsHeaders },
    });
  }

  try {
    const body = await req.json();
    console.log("📤 Preparando envío de consentimiento al webhook externo");
    console.log("📋 Datos recibidos completos:", JSON.stringify({
      consent_id: body.consent_id,
      paciente_nombre: body.paciente_nombre_completo,
      paciente_tipo_documento: body.paciente_tipo_documento,
      paciente_numero_documento: body.paciente_numero_documento,
      paciente_email: body.paciente_email,
      paciente_telefono: body.paciente_telefono,
      tipo_procedimiento: body.tipo_procedimiento,
      procedimiento_medico: body.procedimiento_medico,
      diagnostico: body.diagnostico,
      nombre_consentimiento: body.nombre_consentimiento,
      aceptacion_procedimiento: body.aceptacion_procedimiento,
      fecha_firma: body.fecha_firma,
      fecha_documento: body.fecha_documento,
      profesional: body.profesional_nombre_completo,
      profesional_documento: body.profesional_documento,
      tiene_firma_paciente: !!body.paciente_firma,
      firma_paciente_length: body.paciente_firma?.length || 0,
      tiene_foto_paciente: !!body.paciente_foto,
      foto_paciente_length: body.paciente_foto?.length || 0,
      tiene_firma_profesional: !!body.profesional_firma,
      firma_profesional_length: body.profesional_firma?.length || 0,
      tiene_pdf: !!body.pdf_url,
      pdf_url: body.pdf_url
    }, null, 2));

    // Validar datos mínimos requeridos
    if (!body.paciente_nombre_completo) {
      return new Response(
        JSON.stringify({ 
          success: false, 
          error: "El nombre del paciente es requerido" 
        }),
        {
          status: 400,
          headers: { "Content-Type": "application/json", ...corsHeaders },
        }
      );
    }

    // Validación de firma: depende de si requiere acudiente o no
    const requiereAcudiente = body.paciente_tiene_discapacidad || body.paciente_es_menor;
    
    if (requiereAcudiente) {
      // Si tiene discapacidad o es menor, se requiere firma del acudiente
      if (!body.acudiente_firma) {
        return new Response(
          JSON.stringify({
            success: false,
            error: "La firma del acudiente es requerida cuando el paciente tiene discapacidad o es menor de edad"
          }),
          {
            status: 400,
            headers: { "Content-Type": "application/json", ...corsHeaders },
          }
        );
      }
    } else {
      // Si no requiere acudiente, se requiere firma del paciente
      if (!body.paciente_firma) {
        return new Response(
          JSON.stringify({
            success: false,
            error: "La firma del paciente es requerida"
          }),
          {
            status: 400,
            headers: { "Content-Type": "application/json", ...corsHeaders },
          }
        );
      }
    }

    // Construir payload para el webhook
    const webhookPayload: ConsentPayload = {
      // Datos del paciente
      paciente_nombre_completo: body.paciente_nombre_completo || "",
      paciente_tipo_documento: body.paciente_tipo_documento || "CC",
      paciente_numero_documento: body.paciente_numero_documento || "",
      paciente_email: body.paciente_email || null,
      paciente_telefono: body.paciente_telefono || null,
      paciente_firma: body.paciente_firma || null,
      paciente_foto: body.paciente_foto || null,
      paciente_tiene_discapacidad: body.paciente_tiene_discapacidad || false,
      paciente_es_menor: body.paciente_es_menor || false,
      
      // Datos del acudiente
      acudiente_nombre_completo: body.acudiente_nombre_completo || null,
      acudiente_documento: body.acudiente_documento || null,
      acudiente_parentesco: body.acudiente_parentesco || null,
      acudiente_telefono: body.acudiente_telefono || null,
      acudiente_firma: body.acudiente_firma || null,
      
      // Datos del consentimiento
      tipo_procedimiento: body.tipo_procedimiento || "",
      procedimiento_medico: body.procedimiento_medico || body.tipo_procedimiento || "",
      diagnostico: body.diagnostico || body.procedimiento_medico || body.tipo_procedimiento || "",
      nombre_consentimiento: body.nombre_consentimiento || "",
      aceptacion_procedimiento: body.aceptacion_procedimiento || "Aceptado",
      fecha_firma: new Date().toISOString(), // Siempre usar la hora actual
      fecha_documento: new Date().toISOString().split('T')[0], // Siempre fecha actual en formato YYYY-MM-DD
      
      // Datos del profesional
      profesional_nombre_completo: (body.profesional_nombre_completo || "").toUpperCase(),
      profesional_documento: body.profesional_documento || null,
      profesional_firma: body.profesional_firma || null,
      
      // PDF y metadatos
      pdf_url: body.pdf_url || null,
      riesgos_situacion_clinica: body.riesgos_situacion_clinica || null,
      consent_id: body.consent_id || "",
      payload_adicional: body.payload_adicional || {}
    };

    if (hisModoDirecto()) {
      console.log("🏥 Registrando directamente en el HIS", { consent_id: webhookPayload.consent_id });
      const r = await registrarConsentimientoEnHis(webhookPayload);
      console.log("🏥 Resultado HIS:", JSON.stringify({ ok: r.ok, status: r.status, errores: r.errores, diagnostico: r.diagnostico }));
      return new Response(
        JSON.stringify({
          success: r.ok,
          message: r.ok ? "Consentimiento registrado en el HIS" : undefined,
          error: r.ok ? undefined : r.error,
          webhookStatus: r.status,
          // Misma forma que devolvía n8n ({ ok, error, sugerencia, ... }).
          webhookResponse: r,
        }),
        { status: 200, headers: { "Content-Type": "application/json", ...corsHeaders } },
      );
    }

    console.log("🔗 Enviando al webhook (POST)", { 
      url: WEBHOOK_URL,
      payloadSize: JSON.stringify(webhookPayload).length 
    });

    // Enviar por POST con JSON body en lugar de GET con query params
    const response = await fetch(WEBHOOK_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Accept": "application/json",
        "User-Agent": "Hospital-Consent-System/1.0"
      },
      body: JSON.stringify(webhookPayload)
    });

    const responseText = await response.text();
    console.log("📥 Respuesta del webhook - Status:", response.status);
    console.log("📥 Respuesta del webhook - Body:", responseText);

    let responseData;
    try {
      responseData = JSON.parse(responseText);
    } catch {
      responseData = { raw: responseText };
    }

    if (!response.ok) {
      console.error("❌ Error del webhook:", response.status, responseText);
      return new Response(
        JSON.stringify({
          success: false,
          error: `El webhook respondió con error: ${response.status}`,
          webhookStatus: response.status,
          webhookResponse: responseData
        }),
        {
          status: 200, // Retornamos 200 para no fallar el flujo principal
          headers: { "Content-Type": "application/json", ...corsHeaders },
        }
      );
    }

    console.log("✅ Consentimiento enviado exitosamente al webhook");

    return new Response(
      JSON.stringify({
        success: true,
        message: "Consentimiento enviado al webhook exitosamente",
        webhookStatus: response.status,
        webhookResponse: responseData
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json", ...corsHeaders },
      }
    );

  } catch (error: any) {
    console.error("❌ Error al enviar consentimiento:", error.message);
    
    return new Response(
      JSON.stringify({
        success: false,
        error: `Error al enviar: ${error.message}`
      }),
      {
        status: 200, // No falla el flujo principal
        headers: { "Content-Type": "application/json", ...corsHeaders },
      }
    );
  }
});
