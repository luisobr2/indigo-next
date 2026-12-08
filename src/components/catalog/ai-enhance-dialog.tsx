"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useQueryClient } from "@tanstack/react-query";
import { Loader2, RotateCcw, Sparkles } from "lucide-react";
import { toast } from "sonner";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { fetchJson } from "@/lib/fetch-json";
import { ImageLightbox, ZoomOverlay } from "@/components/image-lightbox";
import type { AiEnhanceResult } from "@/app/api/catalog/designs/[id]/ai-image/route";

export const DEFAULT_AI_PROMPT =
  "Turn this into a professional catalog photo of the decorative door. Keep the door, the ornament design, its " +
  "proportions, the glass and the color exactly as they are: do not add, remove or redraw any part of the design. " +
  "Clean, neutral background, even studio lighting, sharp detail, true-to-life color, no reflections. " +
  "No text, no logos, no watermark.";

const PRESETS: Array<{ label: string; prompt: string }> = [
  { label: "Catalog photo", prompt: DEFAULT_AI_PROMPT },
  {
    label: "White background",
    prompt:
      "Place the door on a pure white background, as a product cut-out with a soft natural shadow. Keep the door, " +
      "the ornament design, the glass and the color exactly as they are. No text, no watermark.",
  },
  {
    label: "Light and color only",
    prompt:
      "Only improve the lighting, sharpness and color balance of this photo. Do not change the background, the " +
      "door or the ornament design in any way. No text, no watermark.",
  },
];

/**
 * "Enhance with AI" for one catalog photo: the person edits the instructions,
 * sees before/after, and saves the result as a NEW photo (the original is
 * never touched), optionally as the cover in the panel and the shop.
 */
export function AiEnhanceDialog({
  designId,
  attId,
  attName,
  onClose,
}: {
  designId: number;
  attId: number;
  attName: string;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [prompt, setPrompt] = useState(DEFAULT_AI_PROMPT);
  const [busy, setBusy] = useState<"generate" | "save" | null>(null);
  const [result, setResult] = useState<AiEnhanceResult | null>(null);
  const [usedPrompt, setUsedPrompt] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [zoomAt, setZoomAt] = useState<number | null>(null);
  // Clock while the AI works, so a 1–2 minute wait doesn't look frozen.
  const [startedAt, setStartedAt] = useState(0);
  const [now, setNow] = useState(0);
  const generating = busy === "generate";
  useEffect(() => {
    if (!generating) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [generating]);
  const elapsed = Math.max(0, Math.floor((now - startedAt) / 1000));
  const clock = `${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, "0")}`;

  async function generate() {
    if (!prompt.trim()) {
      setError("Write what the AI should do with the photo.");
      return;
    }
    const t0 = Date.now();
    setStartedAt(t0);
    setNow(t0);
    setBusy("generate");
    setError(null);
    try {
      const r = await fetchJson<{ data: AiEnhanceResult }>(`/api/catalog/designs/${designId}/ai-image`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ attId, prompt }),
      });
      setResult(r.data);
      setUsedPrompt(prompt);
    } catch (e) {
      setError(e instanceof Error ? e.message : "The AI could not enhance the photo.");
    } finally {
      setBusy(null);
    }
  }

  async function save(makeCover: boolean) {
    if (!result) return;
    setBusy("save");
    setError(null);
    try {
      const r = await fetchJson<{ data: { name: string; coveredProducts: number } }>(
        `/api/catalog/designs/${designId}/ai-image`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            attId,
            image: result.image,
            mimetype: result.mimetype,
            prompt: usedPrompt,
            makeCover,
          }),
        },
      );
      qc.invalidateQueries({ queryKey: ["design", String(designId)] });
      qc.invalidateQueries({ queryKey: ["design-images", designId] });
      toast.success(
        makeCover
          ? r.data.coveredProducts
            ? "Saved as a new photo and set as the cover, also in the shop."
            : "Saved as a new photo and set as the cover."
          : "Saved as a new photo. The original is still there.",
      );
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't save the photo.");
      setBusy(null);
    }
  }

  const original = `/api/catalog/designs/${designId}/image?att=${attId}`;
  const resultSrc = result ? `data:${result.mimetype};base64,${result.image}` : null;
  // Before and after in the big view: the arrows flip between them to compare.
  const zoomImages = [
    { src: original, alt: "Before", caption: attName },
    ...(resultSrc && !generating ? [{ src: resultSrc, alt: "After", caption: "Not saved yet" }] : []),
  ];

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent className="max-h-[92vh] overflow-y-auto sm:max-w-4xl">
        <ImageLightbox images={zoomImages} index={zoomAt} onClose={() => setZoomAt(null)} />
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Sparkles size={16} className="text-indigo-600" /> Enhance photo with AI
          </DialogTitle>
          <DialogDescription>
            {attName} · The result is saved as a new photo: the original is never changed.
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-3 sm:grid-cols-2">
          <figure className="space-y-1.5">
            <figcaption className="text-[11px] font-semibold tracking-wide text-slate-500 uppercase">Before</figcaption>
            <div className="relative flex aspect-square items-center justify-center overflow-hidden rounded-lg border border-slate-200 bg-slate-50">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={original} alt="Original photo" className="h-full w-full object-contain" />
              <ZoomOverlay onClick={() => setZoomAt(0)} label="See the original bigger" />
            </div>
          </figure>
          <figure className="space-y-1.5">
            <figcaption className="flex items-center justify-between text-[11px] font-semibold tracking-wide text-slate-500 uppercase">
              <span>After</span>
              {result && result.cost_usd != null ? (
                <span className="font-normal tracking-normal text-slate-400 normal-case">
                  ≈ ${result.cost_usd.toFixed(2)} · {result.quality} quality
                </span>
              ) : null}
            </figcaption>
            <div className="relative flex aspect-square items-center justify-center overflow-hidden rounded-lg border border-slate-200 bg-slate-50">
              {generating ? (
                <div className="flex flex-col items-center gap-2 px-6 text-center text-xs text-slate-500">
                  <Loader2 size={22} className="animate-spin text-indigo-600" />
                  <span className="text-sm font-semibold text-slate-700 tabular-nums" aria-live="off">
                    Generating… {clock}
                  </span>
                  {elapsed < 120
                    ? "It can take up to 2 minutes; leave this window open."
                    : "Taking longer than usual, but still working. Leave this window open."}
                </div>
              ) : resultSrc ? (
                <>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={resultSrc} alt="Enhanced photo" className="h-full w-full object-contain" />
                  <ZoomOverlay onClick={() => setZoomAt(1)} label="See the enhanced photo bigger" />
                </>
              ) : (
                <p className="px-6 text-center text-xs text-slate-400">
                  Check the instructions below and press Generate.
                </p>
              )}
            </div>
          </figure>
        </div>

        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <label htmlFor="ai-prompt" className="mr-1 text-xs font-medium text-slate-700">
              Instructions for the AI
            </label>
            {PRESETS.map((p) => (
              <button
                key={p.label}
                type="button"
                disabled={!!busy}
                onClick={() => setPrompt(p.prompt)}
                className={`rounded-full border px-2.5 py-0.5 text-[11px] transition disabled:opacity-50 ${
                  prompt === p.prompt
                    ? "border-indigo-300 bg-indigo-50 text-indigo-700"
                    : "border-slate-200 text-slate-600 hover:bg-slate-50"
                }`}
              >
                {p.label}
              </button>
            ))}
          </div>
          <Textarea
            id="ai-prompt"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            rows={4}
            maxLength={4000}
            disabled={!!busy}
            className="text-sm"
          />
          {error ? (
            <p role="alert" className="text-xs text-rose-700">
              {error}
              {/Settings/.test(error) ? (
                <>
                  {" "}
                  <Link href="/settings" className="font-semibold underline">
                    Open Settings
                  </Link>
                </>
              ) : null}
            </p>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-slate-100 pt-3">
          <Button type="button" variant="ghost" onClick={onClose} disabled={!!busy}>
            {result ? "Discard" : "Cancel"}
          </Button>
          {result ? (
            <>
              <Button type="button" variant="outline" onClick={generate} disabled={!!busy}>
                <RotateCcw size={14} /> Try again
              </Button>
              <Button type="button" variant="outline" onClick={() => save(false)} disabled={!!busy}>
                Save as new photo
              </Button>
              <Button type="button" onClick={() => save(true)} disabled={!!busy}>
                {busy === "save" ? "Saving…" : "Save and use as cover"}
              </Button>
            </>
          ) : (
            <Button type="button" onClick={generate} disabled={!!busy}>
              {generating ? (
                <>
                  <Loader2 size={14} className="animate-spin" /> Generating…
                </>
              ) : (
                <>
                  <Sparkles size={14} /> Generate
                </>
              )}
            </Button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
