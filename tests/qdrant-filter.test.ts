import { describe, it, mock, afterEach } from 'node:test';
import assert from 'node:assert';

process.env.DATABASE_URL ||= 'postgresql://test:localhost:5432/test';

describe('semanticSearch filters', () => {
  afterEach(() => mock.restoreAll());

  async function capture(filters: Record<string, string> | undefined) {
    const { embeddingService } = require('../src/services/embedding.service');
    const { qdrantService } = require('../src/services/qdrant.service');
    mock.method(embeddingService, 'getEmbedding', async () => [0]);
    let sent: any;
    mock.method(qdrantService.client, 'search', async (_c: string, args: any) => {
      sent = args;
      return [];
    });
    await qdrantService.semanticSearch({ query: 'q', filters });
    return sent.filter;
  }

  it('applies date_from as a timestamp range', async () => {
    const filter = await capture({ date_from: '2026-11-22T00:00:00.000Z' });
    assert.deepStrictEqual(filter, {
      must: [{ key: 'timestamp', range: { gte: '2026-11-22T00:00:00.000Z' } }],
    });
  });

  it('combines agent and date_from', async () => {
    const filter = await capture({ agent: 'a', date_from: '2026-11-22T00:00:00.000Z' });
    assert.strictEqual(filter.must.length, 2);
  });

  it('adds no date condition without date_from', async () => {
    const filter = await capture({ agent: 'a' });
    assert.deepStrictEqual(filter, { must: [{ key: 'agent', match: { value: 'a' } }] });
  });
});
