import { createHash } from "node:crypto";
import { deriveRole } from "../odoo/types.ts";
import type { McpIdentity } from "./token.ts";
import type { ToolDef } from "./tools.ts";
import { mcpError } from "./errors.ts";
import { CONFIRM_SCHEMA_PROPERTY, runWriteTool } from "./write.ts";

const code = { type: "string", pattern: "^ID[0-9]{1,8}-(SD|DD)$", description: "Exact code, retaining leading zeros and leaf type." };
const integer = { type: "integer", minimum: 1 };
const color = { type: "string", enum: ["black", "white", "bronze"] };
const confirm = CONFIRM_SCHEMA_PROPERTY;
function tool(name: string, title: string, description: string,
              properties: Record<string, unknown>, required: string[]): ToolDef {
  return { name, title, description, inputSchema: { type: "object", properties, required, additionalProperties: false } };
}

export const PHOTO_TOOLS = [
  tool("catalog_photos", "Catalog photos and my drafts",
    "Find exact SD/DD catalog photos, publication status, allowed colors and your private drafts. Works even for a code absent from Odoo. Check before staging or retrying.",
    { code }, ["code"]),
  tool("stage_catalog_photo", "Stage a private catalog image",
    "Stage one cropped door photo or a finished variant from chat for 24 hours. Use either image_base64 (raw JPG, PNG or WebP, max 14 MiB) or an existing attachment_id for this exact code. Color describes this file. No design required. Preview then confirm. No publication or AI charge.",
    { code, color, image_base64: { type: "string", minLength: 4, maxLength: 19573420 },
      attachment_id: integer, confirm }, ["code","color"]),
  tool("generate_catalog_finish", "Generate one finish privately",
    "Paid generation from your ready staged source, even without a design. Preview then confirm once. Poll get_catalog_photo with the returned draft_id. Identical requests reuse the job. Never retry a timeout blindly. Do not use when Codex generated the variant in chat.",
    { source_id: integer, color: { type: "string", enum: ["white","bronze"] },
      detail: { type: "string", maxLength: 1200, description: "Pattern and material constraints only." }, confirm },
    ["source_id","color"]),
  tool("get_catalog_photo", "Review a private catalog image",
    "Read your own draft. Poll with include_image=false while queued or running. Once ready, include_image=true returns an MCP image block for visual review before saving. A failed request may have incurred a charge.",
    { draft_id: integer, include_image: { type: "boolean" } }, ["draft_id"]),
  tool("save_catalog_photo", "Save approved catalog photo",
    "Preview then confirm adding one reviewed draft. Preserves existing colors and cover. For an absent design, only the original black photo with explicit create_product=true creates a new design and publishes a product at price 0. Requires product creation and website rights. Verify after saving.",
    { draft_id: integer, create_product: { type: "boolean" }, confirm }, ["draft_id"]),
  tool("verify_catalog_photo", "Verify storefront photo",
    "Compare the bytes for a public SD/DD color against the selected approved draft. Reports public image match separately from product visibility.",
    { draft_id: integer }, ["draft_id"]),
];

export const PHOTO_NAMES = new Set(PHOTO_TOOLS.map(t => t.name));
type Args = Record<string, unknown>;
type Info = { code: string; color: string; state: string; sha256: string };
type Catalog = { design_id: number | null; published: boolean; allowed_colors: string | null;
  photos: { attachment_id: number; name: string; checksum: string }[] };
type Rpc = <T>(method: string, args: unknown[]) => Promise<T>;

function invalid(message: string): never {
  throw mcpError("ENTRADA_INVALIDA", message);
}

export function photoResult(data: unknown) {
  const { image, ...metadata } = data as Args;
  const text = { type: "text" as const, text: JSON.stringify(metadata) };
  if (typeof image !== "string") return [text];
  const mimeType = String(metadata.mime);
  if (!["image/png","image/jpeg","image/webp"].includes(mimeType)) invalid("Imagen no compatible.");
  return [text, { type: "image" as const, data: image, mimeType }];
}

export function auditArgs(name: string, args: Args) {
  if (!PHOTO_NAMES.has(name)) return args;
  return Object.fromEntries(["code","color","attachment_id","source_id","draft_id","create_product"]
    .filter(key => key in args).map(key => [key, args[key]]));
}

export async function runPhotoTool(name: string, args: Args, id: McpIdentity, now: number, rpc: Rpc) {
  const role = deriveRole(id.groups);
  if (!role.isManager && !role.isOffice && !id.isAdmin)
    throw mcpError("PERMISO_DENEGADO", "Solo oficina, gerencia o administración pueden operar las fotos del catálogo.");
  const status = (key: unknown) => rpc<Catalog>("catalog_status", [key]);
  const read = (key: unknown, image = false) => rpc<Info>("catalog_result", [key, image]);
  if (name === "catalog_photos") return status(args.code);
  if (name === "get_catalog_photo") return read(args.draft_id, args.include_image === true);
  if (name === "verify_catalog_photo") {
    const draft = await read(args.draft_id);
    if (draft.state !== "ready") invalid("El borrador aún no está listo.");
    const cat = await status(draft.code);
    if (!cat.design_id) invalid("Aún no existe el diseño.");
    const origin = new URL(process.env.PUBLIC_SITE_URL || "https://indigodecors.com").origin;
    const url = new URL(`/indigo/door_image/${cat.design_id}/${draft.color}`, origin);
    url.searchParams.set("type",draft.code.slice(-2));
    url.searchParams.set("v",String(now));
    const response = await fetch(url, { redirect: "error", cache: "no-store", signal: AbortSignal.timeout(15000) });
    const valid = response.ok && response.headers.get("content-type")?.startsWith("image/");
    const match = !!valid && createHash("sha256").update(new Uint8Array(await response.arrayBuffer())).digest("hex") === draft.sha256;
    return { code: draft.code, color: draft.color, published: cat.published, image_matches: match,
      verified: cat.published && match, url: url.toString() };
  }
  if (!PHOTO_NAMES.has(name)) invalid("Herramienta de fotos desconocida.");
  const extra: Args = {};
  return runWriteTool(name, args, id, async () => {
    let message: string, method: string, values: unknown[], bind: Args;
    if (name === "stage_catalog_photo") {
      if (!!args.attachment_id === !!args.image_base64) invalid("Elige un solo adjunto o una foto local.");
      const cat = await status(args.code);
      const photo = cat.photos.find(a => a.attachment_id === args.attachment_id);
      if (args.attachment_id && !photo) invalid("La foto no pertenece al diseño.");
      const b64 = args.image_base64 as string | undefined;
      if (b64 && (Buffer.byteLength(b64, "base64") > 14*1024*1024 || Buffer.from(b64,"base64").toString("base64") !== b64))
        invalid("Imagen no válida o mayor de 14 MB.");
      bind = { design: cat.design_id, checksum: photo?.checksum ?? null };
      message = `preparar una foto privada de ${args.code} (${args.color}) durante 24 horas, sin publicarla ni generar cargos.`;
      method = "catalog_stage";
      values = [args.code, args.color, b64 ?? false, args.attachment_id ?? false];
    } else if (name === "generate_catalog_finish") {
      const input = await read(args.source_id);
      if (input.state !== "ready" || input.color === args.color) invalid("Elige una fuente lista de otro color.");
      bind = { sha256: input.sha256, code: input.code };
      message = `solicitar una imagen de ${input.code} en ${args.color} a partir de la foto ${args.source_id}. Puede consumir saldo de IA. Se guardará como borrador privado.`;
      method = "catalog_generate";
      values = [args.source_id, args.color, args.detail ?? ""];
    } else {
      const input = await read(args.draft_id);
      if (input.state !== "ready") invalid("Revisa la imagen cuando esté lista.");
      const cat = await status(input.code);
      const create = args.create_product === true;
      if (create ? cat.design_id || input.color !== "black" : !cat.design_id)
        invalid("El alta necesita una foto negra, un código nuevo y autorización explícita para publicar.");
      if (cat.allowed_colors && !cat.allowed_colors.split(",").map(v => v.trim().toLowerCase()).includes(input.color))
        invalid("El diseño no admite este acabado.");
      bind = { sha256: input.sha256, code: input.code, color: input.color, design: cat.design_id,
        published: cat.published, photos: cat.photos.map(p => [p.attachment_id,p.checksum,p.name]) };
      message = create ? `crear ${input.code} y publicar un producto a precio 0 con esta foto negra de portada. Puede reagrupar la familia SD/DD.`
        : `añadir la foto ${args.draft_id} de ${input.code} en ${input.color} sin sustituir otras. Puede verse en la tienda inmediatamente.`;
      method = "catalog_save";
      values = [args.draft_id, cat.design_id ?? 0, input.sha256, create];
    }
    return { message, bind, extra, execute: async () => {
      try {
        Object.assign(extra, await rpc<Args>(method,values));
      } catch (err) {
        if (["NETWORK","TIMEOUT"].includes((err as {errorName?:string})?.errorName ?? ""))
          throw mcpError("RESULTADO_INCIERTO","Consulta catalog_photos antes de repetir la operación.");
        throw err;
      }
    }};
  }, now);
}
