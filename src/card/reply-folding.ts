export const FOLDED_REPLY_PANEL_ID = 'reply_details';

interface CompletedReply {
  messageId: string;
  createdAt: number;
  sentAt?: number;
  triggersFold?: boolean;
  folded?: boolean;
  predecessor?: string;
}

interface ReplyHistory {
  latest?: CompletedReply;
  previous?: CompletedReply;
  pending: Set<string>;
}

export function replyFoldKey(scope: string, toolId: string, sourceId: string, nativeId: string): string {
  return JSON.stringify([scope, toolId, sourceId, nativeId]);
}

const newer = (a: CompletedReply, b: CompletedReply) =>
  ((a.sentAt ?? a.createdAt) - (b.sentAt ?? b.createdAt) || a.createdAt - b.createdAt || a.messageId.localeCompare(b.messageId)) > 0;

/** The card writers restore completed deliveries from their own journals. */
export class ReplyFolding {
  private readonly histories = new Map<string, ReplyHistory>();

  observe(key: string, reply: CompletedReply, completedNow = false): string | undefined {
    let history = this.histories.get(key);
    if (!history) this.histories.set(key, history = { pending: new Set() });
    if (reply.folded) history.pending.delete(reply.messageId);
    if (reply.predecessor) history.pending.add(reply.predecessor);
    const { latest, previous } = history;
    if (latest?.messageId === reply.messageId) history.latest = reply;
    else if (previous?.messageId === reply.messageId) history.previous = reply;
    else if (!latest || newer(reply, latest)) {
      history.previous = latest;
      history.latest = reply;
    } else if (!previous || newer(reply, previous)) history.previous = reply;

    if (completedNow && history.latest === reply && reply.triggersFold && history.previous && !history.previous.folded) {
      history.pending.add(history.previous.messageId);
      return history.previous.messageId;
    }
  }

  shouldFold(key: string, messageId: string): boolean {
    const history = this.histories.get(key);
    return history?.pending.has(messageId) === true ||
      (history?.latest?.triggersFold === true && !history.latest.predecessor &&
        history.previous?.messageId === messageId && !history.previous.folded);
  }
}
