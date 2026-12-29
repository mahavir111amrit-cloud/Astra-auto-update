// Public feed endpoint for Astra AI: GET /.netlify/functions/dataset
// Serves the last dataset stored in Netlify Blobs by update-dataset.mjs, with CORS.
import { getStore } from '@netlify/blobs';

const CORS = {
  'content-type': 'application/json; charset=utf-8',
  'access-control-allow-origin': '*',
  'cache-control': 'public, max-age=300'
};

export default async function dataset(req) {
  if (req && req.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET, OPTIONS',
        'access-control-allow-headers': 'content-type'
      }
    });
  }
  try {
    const store = getStore('astra-dataset');
    const json = await store.get('astra-live-dataset.json');
    if (!json) {
      return new Response(JSON.stringify({
        ok: false,
        error: 'Dataset not generated yet. Trigger update-dataset (scheduled daily) first.'
      }), { status: 404, headers: CORS });
    }
    return new Response(json, { status: 200, headers: CORS });
  } catch (err) {
    return new Response(JSON.stringify({ ok: false, error: String(err && err.message || err) }), {
      status: 500,
      headers: CORS
    });
  }
}
