import prisma from "../db.server.js";

// Pure helpers (parsing, signed links) live in requestPhoto.js so they can be
// unit-tested without a database; this file adds the database write.
export * from "./requestPhoto.js";

/** Save (or replace) the one photo on a request. Caller has already checked the shop owns it. */
export async function savePhoto({ shop, requestId, photo, source }) {
  const fields = {
    shop,
    mimeType: photo.mimeType,
    // Stored as base64 text — see the migration for why not BYTEA.
    data: photo.data.toString("base64"),
    byteSize: photo.data.length,
    source,
  };
  await prisma.requestPhoto.upsert({
    where: { requestId },
    create: { requestId, ...fields },
    update: { ...fields, createdAt: new Date() },
  });
}

