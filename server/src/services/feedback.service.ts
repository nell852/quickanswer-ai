import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { ValidatedFeedbackRequest } from '../validators/answer.schema';

export interface FeedbackRecord {
  at: string;
  requestId: string;
  questionHash: string;
  answer: string;
  provider?: string;
  reason: string;
  comment?: string;
}

/**
 * Enregistre les signalements de réponses incorrectes au format JSON Lines.
 * Aucune donnée personnelle : ni IP, ni URL, ni texte de la question
 * (uniquement son empreinte), ni identifiant utilisateur.
 */
export class FeedbackService {
  private count = 0;

  constructor(private readonly filePath: string | null) {}

  async record(input: ValidatedFeedbackRequest): Promise<FeedbackRecord> {
    const record: FeedbackRecord = {
      at: new Date().toISOString(),
      requestId: input.requestId,
      questionHash: input.questionHash,
      answer: input.answer,
      provider: input.provider,
      reason: input.reason,
      comment: input.comment || undefined,
    };
    if (this.filePath) {
      await mkdir(dirname(this.filePath), { recursive: true });
      await appendFile(this.filePath, JSON.stringify(record) + '\n', 'utf8');
    }
    this.count++;
    return record;
  }

  get total(): number {
    return this.count;
  }
}
