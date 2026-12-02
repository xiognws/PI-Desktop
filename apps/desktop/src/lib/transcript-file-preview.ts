/**
 * The transcript's in-place file preview (Qoder parity).
 *
 * Every file reference in the conversation — a markdown link, an inline code
 * chip, a tool row's path, a Grep hit, an attachment chip — clicks through the
 * one opener `useOpenChatFileRef`. That opener used to always move the right
 * side: the bundled file view, the host file tab, or the OS handler. Qoder
 * shows the file where the reader is: a card opens over the conversation next
 * to the reference, and the side panel keeps whatever the user had there.
 *
 * This module owns only the contract — the request shape and the context a
 * transcript host registers. The card that renders it and the opener that
 * consults it live on either side, so neither has to import the other.
 *
 * Old messages need no migration: bodies are stored as plain text, so a
 * historical conversation renders through the same components and the same
 * styles the new ones do. Opening the card from an old row therefore behaves
 * exactly like opening it from a freshly streamed one.
 */
import { createContext, useContext } from "react";

/** A resolved file the transcript can show in place. */
export type TranscriptPreviewRequest = {
  /** The address the host accepts (project-relative or absolute). */
  path: string;
  /** Markdown file the reference came from, for `./` and `../` inside the card. */
  baseDir?: string;
  mimeType?: string;
  line?: number;
  column?: number;
  /** What the user pressed, used to place the card and restore focus. */
  anchor: HTMLElement | null;
};

export type TranscriptPreviewApi = {
  /** False when no transcript host is mounted (e.g. the artifacts page). */
  available: boolean;
  open: (request: TranscriptPreviewRequest) => void;
};

const InertTranscriptPreview: TranscriptPreviewApi = {
  available: false,
  open: () => {},
};

export const TranscriptPreviewContext =
  createContext<TranscriptPreviewApi>(InertTranscriptPreview);

export function useTranscriptPreview(): TranscriptPreviewApi {
  return useContext(TranscriptPreviewContext);
}
