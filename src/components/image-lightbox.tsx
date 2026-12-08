"use client";

import { useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Maximize2,
} from "lucide-react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

export interface LightboxImage {
  src: string;
  alt: string;
  /** Short line under the title, e.g. the color. */
  caption?: string;
}

/**
 * See a picture big, here, without a new tab. With several pictures the
 * arrows (and ← →) move between them. Same look as the order photo zoom.
 */
export function ImageLightbox({
  images,
  index,
  onClose,
}: {
  images: LightboxImage[];
  /** Picture to open on; null = closed. */
  index: number | null;
  onClose: () => void;
}) {
  const open = index != null && images.length > 0;
  const [cur, setCur] = useState(index ?? 0);
  const [openedAt, setOpenedAt] = useState(index);
  // Opening on another picture starts there (state from props, no effect).
  if (index !== openedAt) {
    setOpenedAt(index);
    if (index != null) setCur(index);
  }
  const n = images.length;
  const shown = open ? images[Math.min(cur, n - 1)] : null;
  const many = n > 1;

  // On the dialog itself: it keeps key presses from reaching the window.
  function onKeyDown(e: React.KeyboardEvent) {
    if (!many) return;
    if (e.key === "ArrowLeft") setCur((c) => (c - 1 + n) % n);
    else if (e.key === "ArrowRight") setCur((c) => (c + 1) % n);
  }
  // Browsers refuse to open a data: picture (an unsaved AI result) in a tab.
  const canOpenTab = !!shown && !shown.src.startsWith("data:");

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        className="max-h-[94vh] w-auto max-w-[94vw] p-3 sm:max-w-[94vw]"
        onKeyDown={onKeyDown}
      >
        <DialogTitle className="truncate pr-10 text-sm">
          {shown?.alt}
          {shown?.caption ? (
            <span className="ml-2 font-normal text-slate-500">
              {shown.caption}
            </span>
          ) : null}
        </DialogTitle>
        {shown && (
          <>
            <div className="relative flex items-center justify-center">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                key={shown.src}
                src={shown.src}
                alt={shown.alt}
                className="max-h-[80vh] max-w-[90vw] rounded-lg bg-white object-contain"
              />
              {many && (
                <>
                  <button
                    type="button"
                    onClick={() => setCur((c) => (c - 1 + n) % n)}
                    className="absolute top-1/2 left-2 -translate-y-1/2 rounded-full bg-white/95 p-2 text-slate-700 shadow ring-1 ring-slate-200 hover:bg-white"
                    aria-label="Previous picture"
                  >
                    <ChevronLeft size={18} />
                  </button>
                  <button
                    type="button"
                    onClick={() => setCur((c) => (c + 1) % n)}
                    className="absolute top-1/2 right-2 -translate-y-1/2 rounded-full bg-white/95 p-2 text-slate-700 shadow ring-1 ring-slate-200 hover:bg-white"
                    aria-label="Next picture"
                  >
                    <ChevronRight size={18} />
                  </button>
                </>
              )}
            </div>
            <div className="flex items-center justify-between gap-3">
              {canOpenTab ? (
                <a
                  href={shown.src}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1.5 text-xs font-semibold text-indigo-700 hover:underline"
                >
                  <ExternalLink size={12} /> Open in a new tab
                </a>
              ) : (
                <span />
              )}
              {many && (
                <span className="text-xs text-slate-500 tabular-nums">
                  {Math.min(cur, n - 1) + 1} / {n}
                </span>
              )}
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

/**
 * Invisible button over a picture: click to see it big. Put it inside a
 * `relative` box, before any other buttons on the picture so they stay on top.
 */
export function ZoomOverlay({
  onClick,
  label,
  className,
}: {
  onClick: () => void;
  label: string;
  className?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn("group/zoom absolute inset-0 cursor-zoom-in", className)}
      aria-label={label}
      title="Click to enlarge"
    >
      <span className="pointer-events-none absolute right-1.5 bottom-1.5 rounded-md bg-white/95 p-1 text-slate-600 opacity-0 shadow ring-1 ring-slate-200 transition group-hover/zoom:opacity-100 group-focus-visible/zoom:opacity-100">
        <Maximize2 size={12} />
      </span>
    </button>
  );
}
