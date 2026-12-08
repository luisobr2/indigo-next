import { NextRequest, NextResponse } from "next/server";
import { call } from "@/lib/odoo/client";
import { requireSession } from "@/lib/odoo/session";
import { deriveRole } from "@/lib/odoo/types";
import { billingError, idParam } from "@/lib/billing/server";
import { applyCover } from "@/lib/catalog/cover";

export const runtime = "nodejs";

/**
 * OpenAI can take a couple of minutes on a detailed photo. Odoo gives it 240 s;
 * this stays above that and below the 300 s Node's fetch waits for headers.
 */
const AI_TIMEOUT_MS = 290 * 1000;

/** The wait ran out (our abort or Node's own header timeout). */
function timedOut(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  if (e.name === "AbortError" || e.name === "TimeoutError") return true;
  const code = (e as Error & { cause?: { code?: string } }).cause?.code ?? "";
  return /UND_ERR_(HEADERS|BODY)_TIMEOUT|ECONNRESET/.test(code);
}

export interface AiEnhanceResult {
  image: string;
  mimetype: string;
  quality: string;
  size: string | false;
  cost_usd: number | null;
}

async function guard(context: { params: Promise<{ id: string }> }) {
  const s = await requireSession();
  const r = deriveRole(s.user.groups);
  if (!s.user.isAdmin && !r.isManager && !r.isOffice) {
    throw NextResponse.json({ error: "Only the office or a manager can enhance photos." }, { status: 403 });
  }
  const id = idParam((await context.params).id);
  if (!id) throw NextResponse.json({ error: "Bad design id" }, { status: 400 });
  return { s, id };
}

/**
 * POST /api/catalog/designs/:id/ai-image {attId, prompt}
 * Asks Odoo to enhance that photo with OpenAI. Returns the result as base64
 * for the before/after preview. Saves nothing.
 */
export async function POST(req: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    const { s, id } = await guard(context);
    const body = await req.json().catch(() => ({}));
    const attId = Number(body?.attId);
    const prompt = typeof body?.prompt === "string" ? body.prompt : "";
    if (!Number.isInteger(attId) || attId <= 0) {
      return NextResponse.json({ error: "Pick a photo first." }, { status: 400 });
    }
    const r = await call<AiEnhanceResult>({
      session: s.session,
      model: "indigo.design",
      method: "indigo_ai_enhance_image",
      args: [[id], attId, prompt],
      kwargs: {},
      timeoutMs: AI_TIMEOUT_MS,
    });
    const data: AiEnhanceResult = {
      image: r.image,
      mimetype: r.mimetype,
      quality: r.quality,
      size: r.size,
      cost_usd: r.cost_usd,
    };
    return NextResponse.json({ data });
  } catch (e) {
    if (timedOut(e)) {
      return NextResponse.json({ error: "The AI took too long to answer. Try again." }, { status: 504 });
    }
    return billingError(e);
  }
}

/**
 * PUT /api/catalog/designs/:id/ai-image {attId, image, mimetype, prompt, makeCover}
 * Saves the enhanced photo as a NEW photo of the design (the original stays).
 * With makeCover it also becomes the cover in the panel and the shop.
 */
export async function PUT(req: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    const { s, id } = await guard(context);
    const body = await req.json().catch(() => ({}));
    const attId = Number(body?.attId);
    const image = typeof body?.image === "string" ? body.image : "";
    const mimetype = typeof body?.mimetype === "string" ? body.mimetype : "image/jpeg";
    const prompt = typeof body?.prompt === "string" ? body.prompt : "";
    if (!Number.isInteger(attId) || attId <= 0 || !image) {
      return NextResponse.json({ error: "Nothing to save. Generate the photo first." }, { status: 400 });
    }
    const saved = await call<{ id: number; name: string }>({
      session: s.session,
      model: "indigo.design",
      method: "indigo_ai_save_image",
      args: [[id], attId, image, prompt, mimetype],
      kwargs: {},
      timeoutMs: 120_000,
    });
    let coveredProducts = 0;
    if (body?.makeCover === true) {
      coveredProducts = await applyCover(s.session, id, image);
    }
    return NextResponse.json({ data: { attachmentId: saved.id, name: saved.name, coveredProducts } });
  } catch (e) {
    return billingError(e);
  }
}
