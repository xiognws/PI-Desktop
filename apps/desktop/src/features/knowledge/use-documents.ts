import { useCallback, useEffect, useState } from "react";
import { api } from "../../lib/api";
import type { KnowledgeScope } from "./use-personal-knowledge";

/** One imported document, as listed by the host (metadata only, no body). */
export type KnowledgeDocument = {
  docId: string;
  filename: string;
  format: string;
  size: number;
  chunkCount: number;
  hasOriginal: boolean;
  sha256: string;
  createdAt: string;
};

type ListReply = {
  ok?: boolean;
  data?: { documents?: Array<Record<string, unknown>> };
};

/**
 * The page never edits a document in place: it lists imported files and
 * downloads them (text always, original bytes when the host still has them).
 * Deleting is the one write — it removes the document and everything compiled
 * from it, after an explicit confirmation in the UI.
 * No path crosses IPC — the host reads only the files it wrote itself.
 */
export function useDocuments(scope: KnowledgeScope, projectId: string) {
  const [documents, setDocuments] = useState<KnowledgeDocument[]>([]);
  const [nonce, setNonce] = useState(0);
  const reload = useCallback(() => setNonce((n) => n + 1), []);

  useEffect(() => {
    let cancelled = false;
    if (scope === "project" && !projectId) {
      setDocuments([]);
      return () => { cancelled = true; };
    }
    const params: Record<string, unknown> = { scope };
    if (scope === "project" && projectId) params.projectId = projectId;
    api.knowledgeCall<ListReply>("knowledge.documents.list", params)
      .then((reply) => {
        if (cancelled) return;
        const rows = reply?.data?.documents ?? [];
        setDocuments(rows.map((row) => ({
          docId: String(row.doc_id ?? row.docId ?? ""),
          filename: String(row.filename ?? "document"),
          format: String(row.format ?? ""),
          size: Number(row.size ?? 0),
          chunkCount: Number(row.chunk_count ?? row.chunkCount ?? 0),
          hasOriginal: row.hasOriginal === true,
          sha256: String(row.sha256 ?? ""),
          createdAt: String(row.created_at ?? row.createdAt ?? ""),
        })));
      })
      .catch(() => { if (!cancelled) setDocuments([]); });
    return () => { cancelled = true; };
  }, [scope, projectId, nonce]);

  return { documents, reload };
}

export type ExportedDocument = {
  filename: string;
  text: string;
  base64: string | null;
  hasOriginal: boolean;
};

/** Ask the host for one document's text and, when present, its original bytes. */
export async function exportDocument(
  docId: string,
  scope: KnowledgeScope,
  projectId: string,
): Promise<ExportedDocument> {
  const params: Record<string, unknown> = { scope, docId };
  if (scope === "project" && projectId) params.projectId = projectId;
  const reply = await api.knowledgeCall<{ ok?: boolean; data?: ExportedDocument }>(
    "knowledge.documents.export", params,
  );
  if (!reply?.data) throw new Error("empty export reply");
  return reply.data;
}

/** Remove one document; the host clears its chunks and recipe entries too. */
export async function deleteDocument(
  docId: string,
  scope: KnowledgeScope,
  projectId: string,
): Promise<void> {
  const params: Record<string, unknown> = { scope, docId };
  if (scope === "project" && projectId) params.projectId = projectId;
  await api.knowledgeCall("knowledge.documents.delete", params);
}
