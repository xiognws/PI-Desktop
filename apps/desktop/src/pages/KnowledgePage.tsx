import { useCallback, useEffect, useRef, useState, type ChangeEvent, type DragEvent } from "react";
import { useTranslation } from "react-i18next";

import { IconBookOpen, IconRefresh } from "../components/icons";
import { Button, Input, Panel, SegmentedControl, Select, Textarea, TooltipButton } from "../components/ui";
import {
  harvestExemplars,
  usePersonalKnowledge,
  type KBEntry,
  type KnowledgeScope,
} from "../features/knowledge/use-personal-knowledge";
import { exportDocument, deleteDocument, useDocuments } from "../features/knowledge/use-documents";
import { composerDropItems, hasComposerFileDrag } from "../lib/composer-drop";
import { isXlsx, xlsxToText } from "../features/knowledge/xlsx-to-text";
import {
  knowledgeProjectLabel,
  useKnowledgeProjects,
} from "../features/knowledge/use-knowledge-projects";
import { useKnowhowMigration } from "../features/knowledge/use-knowhow-migration";
import { api } from "../lib/api";
import { useAppStore } from "../stores/app-store";
import "../features/knowledge/knowledge.css";

type Section = "contract" | "exemplars" | "rules" | "records";

/**
 * The knowledge-book wiki in the chat surface. It serves two independent lines
 * through one host implementation: `personal` (the main database, for the
 * session) and `project` (a registered project's own database). The scope selector
 * switches which store the same host RPC reads; it does not link the two books.
 */
export function KnowledgePage() {
  const { t } = useTranslation();
  const [scope, setScope] = useState<KnowledgeScope>("personal");
  const [projectId, setProjectId] = useState("");
  const projects = useKnowledgeProjects();
  const [section, setSection] = useState<Section>("contract");
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<KBEntry | null>(null);
  const [showImport, setShowImport] = useState(false);
  const [importTitle, setImportTitle] = useState("");
  const [importText, setImportText] = useState("");
  const [importing, setImporting] = useState(false);
  const [importNote, setImportNote] = useState("");
  const [removingDoc, setRemovingDoc] = useState("");
  const [harvesting, setHarvesting] = useState(false);
  const [harvestNote, setHarvestNote] = useState("");
  const book = usePersonalKnowledge(section, query, scope, projectId);
  const docs = useDocuments(scope, projectId);
  // The plugin store migrates itself the first time a project scope is opened;
  // `done` disables the plugin, so afterwards this is a no-op read of storage.
  const scopePath =
    projects.projects.find((item) => item.id === projectId)?.path ?? "";
  const knowhow = useKnowhowMigration(projectId, scopePath);

  /** Download one document: original bytes when available, else rejoined text. */
  const download = async (docId: string, filename: string, original: boolean) => {
    try {
      const data = await exportDocument(docId, scope, projectId);
      let blob: Blob;
      let name = filename;
      if (original && data.base64) {
        const bytes = Uint8Array.from(atob(data.base64), (c) => c.charCodeAt(0));
        blob = new Blob([bytes]);
      } else {
        blob = new Blob([data.text], { type: "text/plain;charset=utf-8" });
        if (!name.toLowerCase().endsWith(".txt")) name = `${name}.txt`;
      }
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = name;
      anchor.click();
      URL.revokeObjectURL(url);
    } catch (error) {
      setImportNote(error instanceof Error ? error.message : String(error));
    }
  };

  /** Delete one imported document after an explicit confirmation. */
  const removeDoc = async (docId: string, filename: string) => {
    if (!window.confirm(t("knowledge.documents.deleteConfirm", { name: filename }))) return;
    setRemovingDoc(docId);
    try {
      await deleteDocument(docId, scope, projectId);
      docs.reload();
      book.reload();
    } catch (error) {
      setImportNote(error instanceof Error ? error.message : String(error));
    } finally {
      setRemovingDoc("");
    }
  };

  /** Pull passing script runs into the exemplars section, then reload it. */
  const runHarvest = async () => {
    setHarvesting(true);
    try {
      const report = await harvestExemplars(scope, projectId);
      setHarvestNote(t("knowledge.harvest.done", report));
      book.reload();
    } catch (error) {
      setHarvestNote(error instanceof Error ? error.message : String(error));
    } finally {
      setHarvesting(false);
    }
  };

  const switchScope = (next: KnowledgeScope) => {
    setScope(next);
    setSelected(null);
  };

  const submitImport = () => {
    if (!importTitle.trim() || !importText.trim() || importing) return;
    setImporting(true);
    setImportNote("");
    api
      .knowledgeCall("knowledge.documents.importText", {
        scope,
        ...(scope === "project" && projectId ? { projectId } : {}),
        title: importTitle,
        content: importText,
      })
      .then(() => {
        setImportTitle("");
        setImportText("");
        setShowImport(false);
        // Imported text lands in knowledge_records (doc-chunk), which the
        // recipe tabs do not read. Show the records tab so the user can see
        // what was just stored instead of an unchanged empty wiki.
        setSection("records");
        book.reload();
      })
      .catch((error: unknown) => {
        setImportNote(error instanceof Error ? error.message : String(error));
      })
      .finally(() => setImporting(false));
  };

  const [importingFiles, setImportingFiles] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  // One native picker is mounted for the whole page. The empty-state button
  // used to click a ref that only existed inside the import panel, so its
  // optional click was a no-op. Keeping the input mounted (but hidden) makes
  // every import button work on the first click.
  const fileInputRef = useRef<HTMLInputElement>(null);
  const openFilePicker = () => fileInputRef.current?.click();

  /**
   * Turn one file's bytes into the text stored in the knowledge book. Shared
   * by the picker and by drops so both paths decode xlsx, reject invalid UTF-8
   * and fall back to an honest metadata record in exactly the same way.
   */
  const readImportContent = useCallback(async (file: File) => {
    const bytes = await file.arrayBuffer();
    // xlsx is a ZIP of XML tables; decode it to pipe tables the host's
    // recipe extractor compiles into contract/exemplar/rule entries.
    let content: string | null = isXlsx(file.name) ? await xlsxToText(bytes) : null;
    if (content === null) {
      try {
        // fatal=true makes invalid UTF-8 (PDF/docx/images) throw instead of
        // silently decoding into mojibake that would pollute the book.
        const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        if (decoded.trim()) content = decoded;
      } catch {
        content = null;
      }
    }
    if (content === null) {
      content = t("knowledge.importBinaryRecord", {
        name: file.name,
        type: file.type || t("knowledge.importUnknownType"),
        size: file.size,
      });
    }
    return content;
  }, [t]);

  /** Store a batch through the existing importText RPC and refresh the book. */
  const importFileBatch = useCallback(async (files: File[]) => {
    if (!files.length || importingFiles) return;
    setImportingFiles(true);
    setImportNote("");
    const params = {
      scope,
      ...(scope === "project" && projectId ? { projectId } : {}),
    };
    let stored = 0;
    let entries = 0;
    try {
      for (const file of files) {
        const content = await readImportContent(file);
        const reply = await api.knowledgeCall<{ data?: { entries?: number } }>(
          "knowledge.documents.importText",
          { ...params, title: file.name, content },
        );
        stored += 1;
        entries += reply?.data?.entries ?? 0;
      }
      setImportTitle("");
      setImportText("");
      setShowImport(false);
      // If the import compiled recipe entries, land on the column that shows
      // them; otherwise the raw records are the only visible result.
      setSection(entries > 0 ? "contract" : "records");
      book.reload();
      setImportNote(t("knowledge.importDone", { count: stored }));
    } catch (error) {
      setImportNote(error instanceof Error ? error.message : String(error));
    } finally {
      setImportingFiles(false);
    }
  }, [book, importingFiles, projectId, readImportContent, scope, t]);

  const importFiles = (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.currentTarget.files ?? []);
    event.currentTarget.value = "";
    void importFileBatch(files);
  };

  /** Track native file drags at page level so the overlay appears anywhere. */
  const onDragEnter = (event: DragEvent<HTMLElement>) => {
    if (!hasComposerFileDrag(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    setDragActive(true);
  };

  const onDragOver = (event: DragEvent<HTMLElement>) => {
    if (!hasComposerFileDrag(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = "copy";
  };

  const onDragLeave = (event: DragEvent<HTMLElement>) => {
    const related = event.relatedTarget;
    // Ignore moves between descendants; only leaving the page hides it.
    if (related instanceof Node && event.currentTarget.contains(related)) return;
    setDragActive(false);
  };

  const onDrop = (event: DragEvent<HTMLElement>) => {
    if (!hasComposerFileDrag(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    setDragActive(false);
    if (importingFiles) return;
    // Electron can resolve the source path for a dropped File. The path is
    // only used to identify the item here; bytes still come from the File so
    // no host-side reader or new IPC surface is needed. When the bridge is
    // unavailable, composerDropItems keeps the File with path=null and the
    // same arrayBuffer() reader used by the picker handles it.
    const items = composerDropItems(event.dataTransfer, (file) => {
      try {
        return api.getDroppedFilePath(file);
      } catch {
        return null;
      }
    });
    void importFileBatch(items.filter((item) => !item.isDirectory).map((item) => item.file));
  };

  useEffect(() => {
    if (!dragActive) return;
    const stop = (event: globalThis.DragEvent) => event.preventDefault();
    // A drop or dragend outside the section must not leave the overlay stuck
    // or let Electron navigate to the dropped file by default.
    window.addEventListener("dragover", stop);
    window.addEventListener("drop", stop);
    return () => {
      window.removeEventListener("dragover", stop);
      window.removeEventListener("drop", stop);
    };
  }, [dragActive]);

  const dropHint = (
    <p className="kb-drop-hint">
      {t("knowledge.dropHint")}
      <button
        type="button"
        className="kb-drop-browse"
        disabled={importingFiles}
        onClick={openFilePicker}
      >
        {t("knowledge.importFiles")}
      </button>
    </p>
  );

  return (
    <section
      className={`kb-page${dragActive ? " is-drag-active" : ""}`}
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      data-nav="knowledge-page"
    >
      <header className="kb-head">
        <div className="kb-title">
          <IconBookOpen size={16} aria-hidden />
          <h2>{t("knowledge.title")}</h2>
        </div>
      </header>

      <input
        ref={fileInputRef}
        className="kb-file-input"
        type="file"
        multiple
        aria-label={t("knowledge.importFiles")}
        onChange={importFiles}
      />

      {showImport ? (
        <Panel className="kb-import">
          <div className="kb-drop-zone">
            <span className="kb-drop-icon" aria-hidden>↓</span>
            {dropHint}
          </div>
          <Input
            value={importTitle}
            placeholder={t("knowledge.importTitle")}
            aria-label={t("knowledge.importTitle")}
            onChange={(event) => setImportTitle(event.target.value)}
          />
          <Textarea
            value={importText}
            placeholder={t("knowledge.importText")}
            aria-label={t("knowledge.importText")}
            rows={5}
            onChange={(event) => setImportText(event.target.value)}
          />
          <div className="kb-import-actions">
            <Button type="button" onClick={submitImport} disabled={importing || importingFiles}>
              {importing ? t("knowledge.saving") : t("knowledge.save")}
            </Button>
            <Button
              type="button"
              variant="secondary"
              disabled={importing || importingFiles}
              onClick={openFilePicker}
            >
              {importingFiles ? t("knowledge.importingFiles") : t("knowledge.importFiles")}
            </Button>
            <Button type="button" variant="secondary" onClick={() => setShowImport(false)}>
              {t("knowledge.cancel")}
            </Button>
          </div>
          {importNote ? <p className="kb-error">{importNote}</p> : null}
        </Panel>
      ) : null}

      {knowhow.state.status === "partial" ? (
        <p className="kb-error">
          {t("knowledge.migration.partial", {
            imported: knowhow.state.imported,
            skipped: knowhow.state.skipped,
            failed: knowhow.state.failed.length,
          })}
        </p>
      ) : knowhow.state.status === "failed" ? (
        <p className="kb-error">
          {t("knowledge.migration.failed", { reason: knowhow.state.reason })}
        </p>
      ) : knowhow.state.status === "done" && knowhow.state.imported > 0 ? (
        <p className="kb-note">
          {t("knowledge.migration.done", { count: knowhow.state.imported })}
        </p>
      ) : null}

      <div className="kb-toolbar kb-toolbar-scope">
        <SegmentedControl<KnowledgeScope>
          value={scope}
          onChange={switchScope}
          label={t("knowledge.scope.label")}
          options={[
            { value: "personal", label: t("knowledge.scope.personal") },
            { value: "project", label: t("knowledge.scope.project") },
          ]}
        />
        {scope === "project" ? (
          <Select
            className="kb-project-select"
            value={projectId}
            aria-label={t("knowledge.scope.projectSelect")}
            onChange={(event) => { setProjectId(event.target.value); setSelected(null); }}
          >
            <option value="">{t("knowledge.scope.selectProject")}</option>
            {projects.status === "ready" ? projects.projects.map((project) => (
              <option key={project.id} value={project.id}>{knowledgeProjectLabel(project)}</option>
            )) : null}
          </Select>
        ) : null}
        <div className="kb-actions">
          <Button type="button" onClick={() => setShowImport((v) => !v)}>
            {t("knowledge.import")}
          </Button>
          <TooltipButton
            type="button"
            tooltip={t("knowledge.refresh")}
            ariaLabel={t("knowledge.refresh")}
            onClick={book.reload}
          >
            <IconRefresh size={14} aria-hidden />
          </TooltipButton>
        </div>
      </div>

      <div className="kb-toolbar">
        <SegmentedControl<Section>
          value={section}
          onChange={(value) => { setSection(value); setSelected(null); }}
          label={t("knowledge.sections.label")}
          options={[
            { value: "contract", label: t("knowledge.sections.contract") },
            { value: "exemplars", label: t("knowledge.sections.exemplars") },
            { value: "rules", label: t("knowledge.sections.rules") },
            { value: "records", label: t("knowledge.sections.records") },
          ]}
        />
        {section === "exemplars" ? (
          <Button
            type="button"
            disabled={harvesting || (scope === "project" && !projectId)}
            onClick={runHarvest}
          >
            {t("knowledge.harvest.action")}
          </Button>
        ) : null}
        <Input
          value={query}
          placeholder={t("knowledge.search")}
          aria-label={t("knowledge.search")}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>
      {harvestNote ? <p className="kb-note">{harvestNote}</p> : null}

      {section === "records" && !(scope === "project" && !projectId) && docs.documents.length ? (
        <Panel className="kb-documents" data-nav="knowledge-documents">
          <div className="kb-documents-head">
            <h3>{t("knowledge.documents.title")}</h3>
            <TooltipButton
              type="button"
              tooltip={t("knowledge.refresh")}
              ariaLabel={t("knowledge.refresh")}
              onClick={docs.reload}
            >
              <IconRefresh size={13} aria-hidden />
            </TooltipButton>
          </div>
          <ul className="kb-documents-list">
            {docs.documents.map((doc) => (
              <li key={doc.docId} className="kb-document-row">
                <span className="kb-document-name" title={doc.filename}>{doc.filename}</span>
                <span className="kb-document-meta">
                  {doc.chunkCount} {t("knowledge.documents.chunks")}
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-nav="knowledge-download-text"
                  onClick={() => void download(doc.docId, doc.filename, false)}
                >
                  {t("knowledge.documents.downloadText")}
                </Button>
                {doc.hasOriginal ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-nav="knowledge-download-original"
                    onClick={() => void download(doc.docId, doc.filename, true)}
                  >
                    {t("knowledge.documents.downloadOriginal")}
                  </Button>
                ) : null}
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="kb-document-delete"
                  data-nav="knowledge-document-delete"
                  disabled={removingDoc === doc.docId}
                  onClick={() => void removeDoc(doc.docId, doc.filename)}
                >
                  {t("knowledge.documents.delete")}
                </Button>
              </li>
            ))}
          </ul>
        </Panel>
      ) : null}

      {dragActive ? (
        <div className={`kb-drop-overlay${showImport ? " kb-drop-overlay-panel" : ""}`} role="status" aria-live="polite">
          <div className="kb-drop-zone kb-drop-zone-large">
            <span className="kb-drop-icon" aria-hidden>↓</span>
            <strong>{t("knowledge.dropRelease")}</strong>
            {dropHint}
          </div>
        </div>
      ) : null}

      {scope === "project" && !projectId ? (
        <p className="kb-placeholder" role="status">{t("knowledge.scope.selectProjectHint")}</p>
      ) : book.status === "failed" ? (
        <p className="kb-error" role="alert">{book.error ?? t("knowledge.loadFailed")}</p>
      ) : book.status === "loading" ? (
        <p className="kb-placeholder">{t("knowledge.loading")}</p>
      ) : book.entries.length === 0 ? (
        <div className="kb-empty">
          <p className="kb-placeholder">{t("knowledge.empty")}</p>
          <div className="kb-empty-actions">
            <Button type="button" onClick={() => setShowImport(true)} data-nav="knowledge-empty-add">
              {t("knowledge.import")}
            </Button>
            <Button
              type="button"
              variant="secondary"
              onClick={openFilePicker}
              data-nav="knowledge-empty-import-files"
            >
              {t("knowledge.importFiles")}
            </Button>
          </div>
        </div>
      ) : (
        <div className="kb-body">
          <ul className="kb-list" data-nav="knowledge-list">
            {book.entries.map((entry) => (
              <li key={entry.id}>
                <button
                  type="button"
                  className={`kb-entry${selected?.id === entry.id ? " is-active" : ""}`}
                  onClick={() => setSelected(entry)}
                >
                  <span className="kb-entry-title">{entry.title || t("knowledge.untitled")}</span>
                  {entry.summary ? <span className="kb-entry-summary">{entry.summary}</span> : null}
                </button>
              </li>
            ))}
          </ul>
          <div className="kb-detail">
            {selected ? (
              <>
                <h3>{selected.title || t("knowledge.untitled")}</h3>
                {selected.span ? (
                  <p className="kb-span"><code>{selected.span}</code></p>
                ) : null}
                <pre className="kb-detail-text">{selected.detail || selected.summary}</pre>
              </>
            ) : (
              <p className="kb-placeholder">{t("knowledge.selectHint")}</p>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
