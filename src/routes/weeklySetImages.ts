import type { FastifyInstance } from 'fastify';
import { errorMessage } from '../notify';
import { getObject } from '../storage';
import { listSetImages } from '../tasks/weeklySetImages';

// Pictures of the weekly sets, drawn by tasks/weeklySetImages.ts.
export async function registerWeeklySetImageRoutes(app: FastifyInstance) {
  // Which image each set uses, keyed by the set's Teable record id. A set that's
  // missing hasn't been drawn yet; the site draws those itself.
  app.get('/api/weekly-images', async (req, reply) => {
    try {
      const rows = await listSetImages();
      reply.header('Cache-Control', 'public, max-age=300');
      return Object.fromEntries(rows.map(({ record_id, ...image }) => [record_id, image]));
    } catch (err) {
      req.log.warn({ err: errorMessage(err) }, 'weekly set images: list unavailable');
      return reply.code(502).send({ error: 'Set images are unavailable right now.' });
    }
  });

  // <hash>.webp is the still, <hash>.sheet.webp the animation's sprite sheet. A
  // changed picture gets a new hash, so these can be cached for good.
  app.get<{ Params: { file: string } }>(
    '/api/weekly-images/:file',
    { config: { rateLimit: { max: 600, timeWindow: '1 minute' } } },
    async (req, reply) => {
      const { file } = req.params;
      if (!/^[0-9a-f]{32}(\.sheet)?\.webp$/.test(file)) return reply.code(404).send({ error: 'not found' });
      let data: Buffer | null;
      try {
        data = await getObject(`weekly-sets/${file}`);
      } catch (err) {
        req.log.warn({ err: errorMessage(err), file }, 'weekly set images: storage unavailable');
        return reply.code(502).header('Cache-Control', 'no-store').send({ error: 'Image storage is unavailable right now.' });
      }
      if (!data) return reply.code(404).header('Cache-Control', 'no-store').send({ error: 'not found' });
      return reply
        .header('Content-Type', 'image/webp')
        .header('Cache-Control', 'public, max-age=31536000, immutable')
        .send(data);
    },
  );
}
