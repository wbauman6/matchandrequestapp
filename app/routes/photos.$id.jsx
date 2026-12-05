import { Buffer } from "node:buffer";
import prisma from "../db.server";
import { verifyPhotoLink } from "../lib/requestPhoto.js";

/**
 * GET /photos/:requestId?shop=&v=&exp=&sig= — a request's reference photo.
 *
 * Public URL, but only reachable through a signed, expiring link minted by a
 * page that already checked who is looking (admin session or POS token). See
 * photoUrl() in app/lib/requestPhoto.server.js.
 */
export const loader = async ({ request, params }) => {
  const url = new URL(request.url);
  const q = Object.fromEntries(url.searchParams);
  const ok = verifyPhotoLink({ requestId: params.id, shop: q.shop, v: q.v, exp: q.exp, sig: q.sig });
  if (!ok) return new Response("Not found", { status: 404 });

  const photo = await prisma.requestPhoto.findFirst({
    where: { requestId: params.id, shop: q.shop },
    select: { data: true, mimeType: true },
  });
  if (!photo) return new Response("Not found", { status: 404 });

  const bytes = Buffer.from(photo.data, "base64");
  return new Response(bytes, {
    status: 200,
    headers: {
      "Content-Type": photo.mimeType,
      "Content-Length": String(bytes.length),
      // The link already expires; the browser may keep it for a day.
      "Cache-Control": "private, max-age=86400",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
    },
  });
};
