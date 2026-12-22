import { QdrantClient } from '@qdrant/js-client-rest';
import { config } from '../config';
import { embeddingService } from './embedding.service';
import { ContextRecord, SemanticSearchResult, QdrantFilter, getMeta } from '../types';

interface QdrantPointPayload {
  syncId?: string;
  [key: string]: unknown;
}
import { SaveContextBody, SemanticSearchBody } from '../schemas/context.schema';
import crypto from 'crypto';

class QdrantService {
  private client: QdrantClient;
  private collectionName = 'DevelopmentContext';

  constructor() {
    this.client = new QdrantClient({
      host: config.qdrant.host,
      port: config.qdrant.port,
      timeout: 10000,
    });
  }

  async healthCheck(): Promise<boolean> {
    try {
      const result = await this.client.getCollections();
      return !!result;
    } catch {
      return false;
    }
  }

  // В Qdrant инициализация коллекции (аналог класса в Weaviate)
  async initializeSchema(): Promise<void> {
    try {
      const collections = await this.client.getCollections();
      const exists = collections.collections.some(c => c.name === this.collectionName);

      if (!exists) {
        console.log(`Creating Qdrant collection: ${this.collectionName}`);
        await this.client.createCollection(this.collectionName, {
          vectors: {
            size: config.embedding.dimensions,
            distance: 'Cosine'
          }
        });
        console.log(`Qdrant collection ${this.collectionName} created successfully`);
      }
    } catch (error) {
      console.error('Failed to initialize Qdrant collection:', error);
      throw error;
    }
  }

  async createContext(data: SaveContextBody, syncId: string): Promise<void> {
    // 1. Используем новый метод чанкинга (Chunking + Overlap)
    const chunks = await embeddingService.getChunksAndEmbeddings(data.content);
    
    // 2. Генерируем краткое резюме для метаданных
    const summary = data.summary || 
      data.content.substring(0, 200) + (data.content.length > 200 ? '...' : '');

    // 3. Формируем точки для Qdrant
    const points = chunks.map((chunk, index) => ({
      id: crypto.randomUUID(),
      vector: chunk.vector,
      payload: {
        agent: data.agent || getMeta(data.metadata ?? {}, 'agent') || null,
        sessionId: data.sessionId,
        contextType: data.contextType,
        content: chunk.text, // Теперь тут кусок текста
        originalContent: data.content, // Храним оригинал для справки
        summary,
        tags: data.tags || [],
        timestamp: new Date().toISOString(),
        projectId: data.projectId || 'default',
        syncId,
        logicalSection: data.logicalSection || null,
        module: data.module || null,
        techTags: data.techTags || [],
        phase: data.phase || null,
        priority: data.priority || null,
        deploymentStage: data.deploymentStage || null,
        marketPhase: data.marketPhase || null,
        chunkIndex: index
      }
    }));
    // DEBUG: Check payload before upsert
    console.log('[QDRANT DEBUG] Agent in payload:', {
      rawAgent: data.agent,
      metadataAgent: getMeta(data.metadata ?? {}, 'agent'),
      firstPointPayload: points[0]?.payload,
      pointsCount: points.length
    });


    await this.client.upsert(this.collectionName, {
      wait: false,
      points
    });
  }

  async batchCreateContexts(records: ContextRecord[]): Promise<{ successful: string[]; failed: string[] }> {
    const successful: string[] = [];
    const failed: string[] = [];

    // Обрабатываем по одному, так как каждый рекорд порождает несколько чанков
    for (const record of records) {
      try {
        const body: SaveContextBody = {
          sessionId: record.session_id,
          contextType: record.context_type,
          content: record.content,
          summary: record.summary,
          tags: record.tags,
          metadata: record.metadata,
          agent: getMeta(record.metadata ?? {}, 'agent'),
          projectId: record.project_id,
          logicalSection: record.logical_section ?? undefined,
          module: record.module ?? undefined,
          techTags: record.tech_tags ?? undefined,
          phase: record.phase ?? undefined,
          priority: record.priority ?? undefined,
          deploymentStage: record.deployment_stage ?? undefined,
          marketPhase: record.market_phase ?? undefined,
        };


        await this.createContext(body, record.sync_id);
        successful.push(record.sync_id);
      } catch (error) {
        console.error(`Failed to sync ${record.sync_id}:`, error);
        failed.push(record.sync_id);
      }
    }

    return { successful, failed };
  }

  async semanticSearch(params: SemanticSearchBody): Promise<SemanticSearchResult[]> {
    const { query, filters, limit = 10 } = params;

    const queryVector = await embeddingService.getEmbedding(query);

    // Подготовка фильтров Qdrant
    const mustFilters: QdrantFilter[] = [];
    if (filters?.logicalSection) mustFilters.push({ key: 'logicalSection', match: { value: filters.logicalSection } });
    if (filters?.module) mustFilters.push({ key: 'module', match: { value: filters.module } });
    if (filters?.projectId) mustFilters.push({ key: 'projectId', match: { value: filters.projectId } });
    if (filters?.agent) {
      mustFilters.push({ key: 'agent', match: { value: filters.agent } });
    }
    if (filters?.date_from) mustFilters.push({ key: 'timestamp', range: { gte: filters.date_from } });


    const results = await this.client.search(this.collectionName, {
      vector: queryVector,
      filter: mustFilters.length > 0 ? { must: mustFilters } : undefined,
      limit: Math.min(limit, 100),
      with_payload: true
    });

    return results.map(hit => {
      const p = (hit.payload ?? {}) as Record<string, unknown>;
      return {
        sessionId: String(p.sessionId ?? ''),
        contextType: String(p.contextType ?? ''),
        content: String(p.text || p.content || ''),
        summary: String(p.summary ?? ''),
        tags: (Array.isArray(p.tags) ? p.tags : []) as string[],
        timestamp: String(p.timestamp ?? ''),
        projectId: String(p.projectId ?? ''),
        syncId: String(p.syncId ?? ''),
        logicalSection: p.logicalSection != null ? String(p.logicalSection) : undefined,
        module: p.module != null ? String(p.module) : undefined,
        techTags: (Array.isArray(p.techTags) ? p.techTags : []) as string[],
        phase: p.phase != null ? String(p.phase) : undefined,
        priority: p.priority != null ? String(p.priority) : undefined,
        deploymentStage: p.deploymentStage != null ? String(p.deploymentStage) : undefined,
        marketPhase: p.marketPhase != null ? String(p.marketPhase) : undefined,
        certainty: (hit.score + 1) / 2,
        agent: p.agent != null ? String(p.agent) : undefined,
        score: hit.score
      };
    });
  }
  async getAllDistinctSyncIds(): Promise<string[]> {
    const syncIds = new Set<string>();
    let offset: unknown = 0;

    while (offset !== undefined) {
      const result = (await (this.client as any).scroll(this.collectionName, {
        limit: 1000,
        offset,
        with_payload: true,
      })) as { points: Array<{ payload: QdrantPointPayload }>; next_page_offset?: unknown };

      for (const point of result.points) {
        const payload = point.payload;
        const syncId = payload?.syncId;
        if (syncId) {
          syncIds.add(String(syncId));
        }
      }

      const next = result.next_page_offset;
      if (next !== undefined && next !== null && next !== 0) {
        offset = next;
      } else {
        offset = undefined;
      }
    }

    return Array.from(syncIds);
  }
}

export const qdrantService = new QdrantService();

