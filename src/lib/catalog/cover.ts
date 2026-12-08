import { call } from "@/lib/odoo/client";

/**
 * Apply a "cover" image (base64) to a design AND to the storefront product
 * linked to it, so the picture chosen in the catalog editor is the one the
 * public shop/PDP actually shows.
 *
 * - indigo.design has an `image` field (NOT `image_1920`) — writing the
 *   non-existent `image_1920` was a silent no-op (the old bug).
 * - product.template.image_1920 is what website_sale renders. We push the
 *   bytes onto every product linked to this design via indigo_design_id.
 *
 * Returns how many storefront products were updated (0 if the design isn't
 * linked to any product yet).
 */
export async function applyCover(
  session: string,
  designId: number,
  datas: string,
): Promise<number> {
  // 1) Design's own representative image (panel fallback / exports).
  await call({
    session,
    model: "indigo.design",
    method: "write",
    args: [[designId], { image: datas }],
    kwargs: {},
  }).catch(() => undefined);

  // 2) Propagate to the storefront product(s) linked to this design.
  const productIds = await call<number[]>({
    session,
    model: "product.template",
    method: "search",
    args: [[["indigo_design_id", "=", designId]]],
    kwargs: {},
  }).catch(() => [] as number[]);
  if (productIds.length) {
    await call({
      session,
      model: "product.template",
      method: "write",
      args: [productIds, { image_1920: datas }],
      kwargs: {},
    }).catch(() => undefined);
  }
  return productIds.length;
}
