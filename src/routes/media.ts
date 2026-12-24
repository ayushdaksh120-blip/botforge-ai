import type { Env } from '../types';
import { HttpError } from '../lib/http';

/** GET /media/<userId>/<file>.png — serves generated images from R2. Keys are unguessable random IDs. */
export async function handleMedia(req: Request, env: Env, path: string): Promise<Response> {
  if (req.method !== 'GET') throw new HttpError(405, 'Method not allowed');
  const key = decodeURIComponent(path.replace(/^\/media\//, ''));
  if (!key || key.includes('..') || key.startsWith('quarantine/')) throw new HttpError(404, 'Not found');

  const object = await env.MEDIA.get(key);
  if (!object) throw new HttpError(404, 'Not found');

  return new Response(object.body, {
    headers: {
      'Content-Type': object.httpMetadata?.contentType ?? 'image/png',
      'Cache-Control': 'public, max-age=31536000, immutable',
    },
  });
}
