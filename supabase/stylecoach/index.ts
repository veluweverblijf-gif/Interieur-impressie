// Comfora Stylecoach: beeldopdrachten met de teamsleutel, toegang via persoonlijke code.
import { createClient } from "npm:@supabase/supabase-js@2";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, x-stylecoach-code, authorization",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const j = (o: unknown, s = 200) =>
  new Response(JSON.stringify(o), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });

const DEF = {
  openai: { model: "chatgpt-image-latest", quality: "high" },
  gemini: { model: "gemini-3-pro-image", quality: "2K" },
} as Record<string, { model: string; quality: string }>;

type Part = { text?: string; inline_data?: { mime_type: string; data: string } };

function b64ToBlob(b64: string, mime: string) {
  const bin = atob(b64);
  const a = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i);
  return new Blob([a], { type: mime });
}

async function viaOpenAI(key: string, model: string, quality: string, parts: Part[], size: string) {
  const imgs: { mime_type: string; data: string }[] = [], labels: string[] = [];
  let main = "", pending = "";
  for (const p of parts) {
    if (p.text !== undefined) { if (pending) main += (main ? "\n" : "") + pending; pending = p.text; }
    else if (p.inline_data) { imgs.push(p.inline_data); labels.push(pending); pending = ""; }
  }
  main = (main ? main + "\n" : "") + pending;
  const prompt = "The input images are provided in this order:\n" +
    labels.map((l, i) => `#${i + 1}: ${l}`).join("\n") + "\n\n" + main;
  const send = (extra: Record<string, string>) => {
    const fd = new FormData();
    fd.append("model", model); fd.append("prompt", prompt); fd.append("size", size);
    fd.append("quality", quality); fd.append("n", "1");
    for (const [k, v] of Object.entries(extra)) fd.append(k, v);
    imgs.forEach((im, i) => fd.append("image[]", b64ToBlob(im.data, im.mime_type), `image${i + 1}.jpg`));
    return fetch("https://api.openai.com/v1/images/edits", { method: "POST", headers: { Authorization: "Bearer " + key }, body: fd });
  };
  let r = await send({ input_fidelity: "high" });
  let d = await r.json().catch(() => ({}));
  if (!r.ok && /input_fidelity/i.test(d?.error?.message || "")) { r = await send({}); d = await r.json().catch(() => ({})); }
  if (!r.ok) throw new Error("OpenAI: " + (d?.error?.message || r.status));
  const b = d?.data?.[0]?.b64_json;
  if (!b) throw new Error("Geen beeld ontvangen van OpenAI.");
  return { mime: "image/png", b64: b };
}

async function viaGemini(key: string, model: string, quality: string, parts: Part[], aspect: string) {
  const body = {
    contents: [{ role: "user", parts }],
    generationConfig: { responseModalities: ["TEXT", "IMAGE"], imageConfig: { aspectRatio: aspect, imageSize: quality } },
  };
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": key }, body: JSON.stringify(body),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error("Google: " + (d?.error?.message || r.status));
  const ps = d?.candidates?.[0]?.content?.parts || [];
  const img = ps.find((p: any) => p.inlineData || p.inline_data);
  if (!img) throw new Error("Geen beeld ontvangen van Google (" + (d?.candidates?.[0]?.finishReason || "onbekend") + ").");
  const id = img.inlineData || img.inline_data;
  return { mime: id.mimeType || id.mime_type || "image/png", b64: id.data };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return j({ error: "Alleen POST" }, 405);
  const body = await req.json().catch(() => ({}));
  if (body.action === "img") {
    // Productfoto uit de collectie ophalen (alleen meubelzorg.nl/assets), ook zonder code: meubelzorg.nl stuurt geen CORS-kop mee.
    const url = String(body.url || "");
    if (!/^https:\/\/meubelzorg\.nl\/assets\/[\w\-./%()]+\.(png|jpe?g|webp)$/i.test(url)) return j({ error: "Ongeldige foto-link" }, 400);
    const r = await fetch(url).catch(() => null);
    if (!r || !r.ok) return j({ error: "Foto niet gevonden op meubelzorg.nl" }, 404);
    const mime = (r.headers.get("content-type") || "").split(";")[0];
    if (!mime.startsWith("image/")) return j({ error: "Geen afbeelding" }, 415);
    const buf = new Uint8Array(await r.arrayBuffer());
    if (buf.length > 10_000_000) return j({ error: "Foto te groot" }, 413);
    if (body.check) return j({ ok: true, mime, bytes: buf.length });
    let s = "";
    for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
    return j({ mime, b64: btoa(s) });
  }
  // Toegang: persoonlijke code (losse link) of de login van de Comfora Salescoach (in de app).
  const code = (req.headers.get("x-stylecoach-code") || "").trim();
  const auth = req.headers.get("authorization") || "";
  let u: { naam: string; admin: boolean; actief: boolean } | null = null;
  if (code) {
    const { data } = await sb.from("stylecoach_users").select("naam,admin,actief").eq("code", code).maybeSingle();
    if (!data || !data.actief) return j({ error: "Deze link is niet (meer) geldig. Vraag Nicolaas om een nieuwe." }, 401);
    u = data;
  } else if (auth.startsWith("Bearer ")) {
    const { data: au } = await sb.auth.getUser(auth.slice(7));
    if (!au?.user) return j({ error: "Je Salescoach-sessie is verlopen. Open de Salescoach opnieuw." }, 401);
    const { data: p } = await sb.from("profiles").select("naam,rol,goedgekeurd,verwijderd_at").eq("user_id", au.user.id).maybeSingle();
    if (!p || p.verwijderd_at || (p.rol !== "eigenaar" && !p.goedgekeurd)) return j({ error: "Je hebt (nog) geen toegang tot de Salescoach." }, 403);
    u = { naam: p.naam || "collega", admin: p.rol === "eigenaar", actief: true };
  } else return j({ error: "Geen toegangscode" }, 401);
  if (!u) return j({ error: "Geen toegang" }, 401);
  const { data: c0 } = await sb.from("stylecoach_config").select("*").eq("id", 1).maybeSingle();
  const c = c0 || {};
  const prov = c.provider || "openai";
  const model = c.model || DEF[prov].model, quality = c.quality || DEF[prov].quality;
  const key = prov === "gemini" ? c.gemini_key : c.openai_key;

  if (body.action === "whoami") {
    return j({ naam: u.naam, admin: u.admin, provider: prov, model, quality, hasOpenAI: !!c.openai_key, hasGemini: !!c.gemini_key, hasKey: !!key });
  }
  if (body.action === "config") {
    if (!u.admin) return j({ error: "Alleen de beheerder kan dit aanpassen." }, 403);
    const upd: Record<string, unknown> = { id: 1, updated_at: new Date().toISOString() };
    if (body.provider === "openai" || body.provider === "gemini") upd.provider = body.provider;
    for (const k of ["model", "quality"]) if (typeof body[k] === "string" && body[k]) upd[k] = body[k].slice(0, 80);
    for (const k of ["openai_key", "gemini_key"]) if (typeof body[k] === "string" && body[k].trim()) upd[k] = body[k].trim();
    const { error } = await sb.from("stylecoach_config").upsert(upd);
    if (error) return j({ error: error.message }, 500);
    return j({ ok: true });
  }
  if (body.action === "generate") {
    if (!key) return j({ error: "Er is nog geen teamsleutel ingesteld. Vraag Nicolaas om die in te vullen." }, 400);
    const parts: Part[] = Array.isArray(body.parts) ? body.parts : [];
    if (!parts.length) return j({ error: "Lege opdracht" }, 400);
    const t0 = Date.now();
    try {
      const out = prov === "gemini"
        ? await viaGemini(key, model, quality, parts, String(body.aspect || "4:3"))
        : await viaOpenAI(key, model, quality, parts, String(body.size || "1536x1024"));
      await sb.from("stylecoach_log").insert({ naam: u.naam, ok: true, ms: Date.now() - t0 });
      return j(out);
    } catch (e) {
      const msg = String((e as Error).message || e);
      await sb.from("stylecoach_log").insert({ naam: u.naam, ok: false, ms: Date.now() - t0, fout: msg.slice(0, 500) });
      return j({ error: msg }, 502);
    }
  }
  return j({ error: "Onbekende actie" }, 400);
});
