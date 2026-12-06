import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';

export const mediaPath = (media) => path.join(config.uploadsDir, media.file);
export const mediaBlob = (media) => fs.openAsBlob(mediaPath(media), { type: media.mimeType });
export const mediaUrl = (media) => `${config.baseUrl}/media/${encodeURIComponent(media.file)}`;
