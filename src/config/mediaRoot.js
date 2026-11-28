// src/config/mediaRoot.js — Cloudinary folder root for uploads
// Root folder for everything users and admins upload. UAT and production
// share one Cloudinary account and their user IDs overlap (both count from
// 1), so without separate roots UAT user 5 and production user 5 share
// hunterx/avatars/5/ — and deleting either account empties it for both.
// Production leaves CLOUDINARY_FOLDER unset ("hunterx", where its media
// already lives); UAT sets CLOUDINARY_FOLDER=hunterx-uat. Shared app images
// (hunterx/app-assets) are referenced by URL and stay where they are.
// Whitespace is trimmed: Cloudinary rejects a folder or public_id that
// ends with a space, which fails every admin image upload.
export const MEDIA_ROOT = (process.env.CLOUDINARY_FOLDER || 'hunterx').trim().replace(/^\/+|\/+$/g, '');
