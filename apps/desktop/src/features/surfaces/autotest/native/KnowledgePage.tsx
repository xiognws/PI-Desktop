/**
 * The knowledge base page — the recipe book rendered for a person.
 *
 * `docs/dev/llm-wiki-autotest-knowledge.md` §2.1 makes this page a projection of
 * the records, not a second source of truth, so the page does exactly three
 * things: it lists what the extractor produced, it shows one entry verbatim with
 * the span it quotes, and it shows the prompt the author step will actually
 * receive. There is no prose about the facts anywhere on it — a reader who cannot
 * cite a value can follow it to `<doc>:<start>-<end>` and open the document.
 *
 * Three consequences are visible in the code below:
 *
 * 1. every value comes from a parsed record (`recipe-wiki.ts`), never from a
 *    literal here. The only strings in this file are i18n keys and the engine's
 *    own vocabulary passed through unchanged;
 * 2. a missing field renders an empty state, not a plausible default: an entry
 *    with no recorded return shape says so, and a project with no exemplar says
 *    that instead of proposing a tag nothing is filed under;
 * 3. the preview's section list is the budget's own accounting (`items` /
 *    `dropped` / `truncated` per section), so "what got cut" is answered by the
 *    engine rather than by arithmetic on this side.
 *
 * The page is read-only. Nothing here rebuilds the recipe book, writes a rule or
 * edits an entry: `POST …/recipe/rebuild` is a repair path, and a view that could
 * change what the page is citing would be the second source of truth §2.1 forbids.
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconCopy,
  IconRefresh,
} from "../../../../components/icons";
import { Badge, Button, Input, Panel, Select, TooltipButton } from "../../../../components/ui";
import {
  type AssembledContext,
  type CitedScript,
  type ContextSection,
  type ContractEntry,
  type ContractParam,
  contextTruncation,
  type Exemplar,
  exemplarsForTag,
  groupByKind,
  kindLabelKey,
  type Rule,
  sectionLabelKey,
} from "./recipe-wiki";
import { useRecipeWiki } from "./use-recipe-wiki";

/** How long the copy button confirms before it offers the copy again. */
const COPIED_MS = 1_600;

/**
 * Copy a citation, and say so where the click happened.
 *
 * A span is the page's only claim to authority, so it is one click away from the
 * clipboard; the confirmation replaces the label the user just read rather than
 * opening a notice somewhere else on screen.
 */
function CopySpanButton({
  value,
  label,
  copiedLabel,
}: {
  value: string;
  label: string;
  copiedLabel: string;
}) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), COPIED_MS);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const copy = useCallback(() => {
    void navigator.clipboard.writeText(value).then(
      () => setCopied(true),
      () => setCopied(false),
    );
  }, [value]);

  return (
    <TooltipButton
      type="button"
      className="icon-btn icon-btn-square autotest-wiki-copy"
      tooltip={copied ? copiedLabel : label}
      ariaLabel={copied ? copiedLabel : label}
      data-nav="autotest-wiki-copy-span"
      disabled={!value}
      onClick={copy}
    >
      {copied ? <IconCheck size={13} /> : <IconCopy size={13} />}
    </TooltipButton>
  );
}

/** One parameter: its name, then every other field the record carries. */
function ParamRow({ param }: { param: ContractParam }) {
  return (
    <li className="autotest-wiki-param">
      <span className="autotest-wiki-param-name">{param.name}</span>
      {param.fields.length ? (
        <ul className="autotest-wiki-param-fields">
          {param.fields.map((field) => (
            <li key={`${field.key}:${field.value}`}>
              <span className="autotest-wiki-param-key">{field.key}</span>
              <span className="autotest-wiki-param-value">{field.value}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}

/** A verbatim list of the strings a record carries (returns, errors). */
function LiteralList({ items }: { items: string[] }) {
  return (
    <ul className="autotest-wiki-literals">
      {items.map((item, index) => (
        <li key={`${index}:${item}`}>{item}</li>
      ))}
    </ul>
  );
}

/** One entry: what it is, where it came from, and what the prompt copies. */
function EntryDetail({ entry }: { entry: ContractEntry }) {
  const { t } = useTranslation();
  return (
    <Panel className="autotest-wiki-entry">
      <div className="autotest-wiki-entry-head">
        <h3 className="autotest-wiki-entry-name">{entry.name}</h3>
        <Badge tone="neutral">{t(kindLabelKey(entry.kind))}</Badge>
      </div>

      <dl className="autotest-wiki-facts">
        {entry.service ? (
          <div className="autotest-wiki-fact">
            <dt>{t("autotest.wiki.detail.service")}</dt>
            <dd>{entry.service}</dd>
          </div>
        ) : null}
        {entry.did ? (
          <div className="autotest-wiki-fact">
            <dt>{t("autotest.wiki.detail.did")}</dt>
            <dd>{entry.did}</dd>
          </div>
        ) : null}
        <div className="autotest-wiki-fact">
          <dt>{t("autotest.wiki.detail.span")}</dt>
          <dd className="autotest-wiki-span">
            {entry.span ? (
              <>
                <span data-nav="autotest-wiki-span">{entry.span}</span>
                <CopySpanButton
                  value={entry.span}
                  label={t("autotest.wiki.detail.copySpan")}
                  copiedLabel={t("autotest.wiki.detail.copied")}
                />
              </>
            ) : (
              <span className="autotest-wiki-missing">{t("autotest.wiki.detail.noSpan")}</span>
            )}
          </dd>
        </div>
        {entry.sourceDocId ? (
          <div className="autotest-wiki-fact">
            <dt>{t("autotest.wiki.detail.source")}</dt>
            <dd>{entry.sourceDocId}</dd>
          </div>
        ) : null}
        {entry.updatedAt ? (
          <div className="autotest-wiki-fact">
            <dt>{t("autotest.wiki.detail.updated")}</dt>
            <dd>{entry.updatedAt}</dd>
          </div>
        ) : null}
      </dl>

      <section className="autotest-wiki-block" aria-labelledby="autotest-wiki-text">
        <h4 id="autotest-wiki-text" className="autotest-wiki-block-title">
          {t("autotest.wiki.detail.text")}
        </h4>
        {entry.text ? (
          <pre className="autotest-wiki-text" data-nav="autotest-wiki-text">
            {entry.text}
          </pre>
        ) : (
          <p className="autotest-wiki-missing">{t("autotest.wiki.detail.noText")}</p>
        )}
      </section>

      <section className="autotest-wiki-block" aria-labelledby="autotest-wiki-params">
        <h4 id="autotest-wiki-params" className="autotest-wiki-block-title">
          {t("autotest.wiki.detail.params")}
        </h4>
        {entry.params.length ? (
          <ul className="autotest-wiki-params" data-nav="autotest-wiki-params">
            {entry.params.map((param, index) => (
              <ParamRow key={`${index}:${param.name}`} param={param} />
            ))}
          </ul>
        ) : (
          <p className="autotest-wiki-missing">{t("autotest.wiki.detail.noParams")}</p>
        )}
      </section>

      <section className="autotest-wiki-block" aria-labelledby="autotest-wiki-returns">
        <h4 id="autotest-wiki-returns" className="autotest-wiki-block-title">
          {t("autotest.wiki.detail.returns")}
        </h4>
        {entry.returns.length ? (
          <LiteralList items={entry.returns} />
        ) : (
          <p className="autotest-wiki-missing">{t("autotest.wiki.detail.noReturns")}</p>
        )}
      </section>

      <section className="autotest-wiki-block" aria-labelledby="autotest-wiki-errors">
        <h4 id="autotest-wiki-errors" className="autotest-wiki-block-title">
          {t("autotest.wiki.detail.errors")}
        </h4>
        {entry.errors.length ? (
          <LiteralList items={entry.errors} />
        ) : (
          <p className="autotest-wiki-missing">{t("autotest.wiki.detail.noErrors")}</p>
        )}
      </section>
    </Panel>
  );
}

/** The entry list: a search field, then the entries grouped by kind. */
function EntryList({
  entries,
  total,
  search,
  onSearch,
  selectedId,
  onSelect,
  busy,
}: {
  entries: ContractEntry[];
  total: number;
  search: string;
  onSearch: (value: string) => void;
  selectedId: string;
  onSelect: (id: string) => void;
  busy: boolean;
}) {
  const { t } = useTranslation();
  const groups = useMemo(() => groupByKind(entries), [entries]);
  return (
    <aside className="autotest-wiki-list" aria-label={t("autotest.wiki.title")}>
      <Input
        className="autotest-wiki-search"
        type="search"
        value={search}
        placeholder={t("autotest.wiki.searchPlaceholder")}
        aria-label={t("autotest.wiki.search")}
        data-nav="autotest-wiki-search"
        onChange={(event) => onSearch(event.target.value)}
      />
      <p className="autotest-wiki-count" aria-live="polite">
        {busy ? t("autotest.wiki.loading") : t("autotest.wiki.count", { count: total })}
      </p>
      {groups.length === 0 ? (
        <p className="autotest-wiki-missing" data-nav="autotest-wiki-list-empty">
          {search ? t("autotest.wiki.empty.match") : t("autotest.wiki.empty.list")}
        </p>
      ) : (
        <div className="autotest-wiki-groups">
          {groups.map((group) => (
            <section
              key={group.kind}
              className="autotest-wiki-group"
              data-kind={group.kind}
              aria-label={t(kindLabelKey(group.kind))}
            >
              <h3 className="autotest-wiki-group-title">
                <span>{t(kindLabelKey(group.kind))}</span>
                <span className="autotest-wiki-group-count">{group.count}</span>
              </h3>
              <ul className="autotest-wiki-rows">
                {group.entries.map((entry) => (
                  <li key={entry.id}>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="autotest-wiki-row"
                      aria-current={entry.id === selectedId ? "true" : undefined}
                      data-nav={`autotest-wiki-entry-${entry.id}`}
                      onClick={() => onSelect(entry.id)}
                    >
                      <span className="autotest-wiki-row-name">{entry.name}</span>
                      <span className="autotest-wiki-row-span">{entry.span}</span>
                    </Button>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}
    </aside>
  );
}

/**
 * The citation side of the page.
 *
 * The design (§2.1, rule 3) asks for the scripts that cite an entry, and the engine
 * now records them (`kb_entry_citations`): one row per `(script, line)`, produced by
 * reading each script with the validator's own lexer. So this block prints those
 * rows and nothing else — the title the engine stored, the line number it counted,
 * and the time a run passed when one has.
 *
 * Three states, and the difference between them is the whole point:
 *
 * - rows arrived: each one listed, with its line;
 * - no rows: the empty state says no script names this entry — a fact the index can
 *   prove, unlike the guess this block used to have to make;
 * - the read failed: the failure is shown as a failure. An empty list here would be
 *   the exact false claim this unit exists to remove.
 */
function Citations({ items, error }: { items: CitedScript[]; error: string | null }) {
  const { t } = useTranslation();
  return (
    <section className="autotest-wiki-side-block" aria-labelledby="autotest-wiki-citations">
      <h3 id="autotest-wiki-citations" className="autotest-wiki-side-title">
        {t("autotest.wiki.citations.title")}
      </h3>
      {error ? (
        <p className="autotest-wiki-missing" role="alert" data-nav="autotest-wiki-citations-failed">
          {t("autotest.wiki.citations.failed", { detail: error })}
        </p>
      ) : items.length ? (
        <ul className="autotest-wiki-side-list" data-nav="autotest-wiki-citations">
          {items.map((script) => (
            <li key={`${script.id}:${script.line}`}>
              <span className="autotest-wiki-side-name">{script.title || script.id}</span>
              <span className="autotest-wiki-side-meta">
                <span>{t("autotest.wiki.citations.line", { line: script.line })}</span>
                {script.verifiedAt ? (
                  <span>{t("autotest.wiki.citations.verified", { at: script.verifiedAt })}</span>
                ) : null}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="autotest-wiki-missing" data-nav="autotest-wiki-citations-empty">
          {t("autotest.wiki.citations.empty")}
        </p>
      )}
    </section>
  );
}

/** Exemplars the author step would copy for the selected tag. */
function Exemplars({ items, tag }: { items: Exemplar[]; tag: string }) {
  const { t } = useTranslation();
  return (
    <section className="autotest-wiki-side-block" aria-labelledby="autotest-wiki-exemplars">
      <h3 id="autotest-wiki-exemplars" className="autotest-wiki-side-title">
        {t("autotest.wiki.exemplars.title")}
      </h3>
      {items.length ? (
        <ul className="autotest-wiki-side-list" data-nav="autotest-wiki-exemplars">
          {items.map((exemplar) => (
            <li key={exemplar.id}>
              <span className="autotest-wiki-side-name">{exemplar.title || exemplar.id}</span>
              <span className="autotest-wiki-side-meta">
                <span>{exemplar.taskTag}</span>
                <span>{t("autotest.wiki.exemplars.chars", { count: exemplar.chars })}</span>
                {exemplar.verifiedAt ? <span>{exemplar.verifiedAt}</span> : null}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="autotest-wiki-missing">
          {tag
            ? t("autotest.wiki.exemplars.emptyForTag", { tag })
            : t("autotest.wiki.exemplars.empty")}
        </p>
      )}
    </section>
  );
}

/** The rules page, one row per section, as written by a person. */
function Rules({ items }: { items: Rule[] }) {
  const { t } = useTranslation();
  return (
    <section className="autotest-wiki-side-block" aria-labelledby="autotest-wiki-rules">
      <h3 id="autotest-wiki-rules" className="autotest-wiki-side-title">
        {t("autotest.wiki.rules.title")}
      </h3>
      {items.length ? (
        <ul className="autotest-wiki-side-list" data-nav="autotest-wiki-rules">
          {items.map((rule) => (
            <li key={rule.section}>
              <span className="autotest-wiki-side-name">{rule.section}</span>
              <span className="autotest-wiki-side-meta">
                {t("autotest.wiki.rules.chars", { count: rule.chars })}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="autotest-wiki-missing">{t("autotest.wiki.rules.empty")}</p>
      )}
    </section>
  );
}

/** One section of the assembled prompt, with what the budget did to it. */
function PreviewSection({ section }: { section: ContextSection }) {
  const { t } = useTranslation();
  return (
    <li
      className="autotest-wiki-preview-section"
      data-section={section.name}
      data-truncated={section.truncated ? "true" : undefined}
    >
      <span className="autotest-wiki-preview-section-name">{t(sectionLabelKey(section.name))}</span>
      <span className="autotest-wiki-preview-section-items">
        {t("autotest.wiki.preview.items", { count: section.items })}
      </span>
      <span className="autotest-wiki-preview-section-chars">{section.chars}</span>
      {section.truncated ? (
        <Badge tone="warning">
          {t("autotest.wiki.preview.dropped", { count: section.dropped })}
        </Badge>
      ) : null}
    </li>
  );
}

/** The assembled answer: what fit, what was dropped, and the prompt itself. */
function PreviewResult({ context }: { context: AssembledContext }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const truncation = contextTruncation(context);
  const sections = truncation.droppedSections.join(", ") || t("autotest.wiki.preview.whole");
  return (
    <div
      className="autotest-wiki-preview-result"
      data-truncated={context.truncated ? "true" : undefined}
    >
      <div className="autotest-wiki-preview-summary">
        <Badge tone={context.truncated ? "warning" : "success"}>
          {t("autotest.wiki.preview.budgetUsed", {
            chars: context.chars,
            budget: context.budget,
          })}
        </Badge>
        <span className="autotest-wiki-preview-tag" data-nav="autotest-wiki-context-tag">
          {context.taskTag}
        </span>
        {/* The flag is the engine's; the numbers beside it say which layer paid,
            so "truncated" is never a hint the user has to go looking for. */}
        <span className="autotest-wiki-preview-verdict" role="status">
          {truncation.truncated
            ? t("autotest.wiki.preview.truncated", {
                count: truncation.droppedItems,
                sections,
              })
            : t("autotest.wiki.preview.intact")}
        </span>
      </div>

      <ul className="autotest-wiki-preview-sections" data-nav="autotest-wiki-context-sections">
        {context.sections.map((section) => (
          <PreviewSection key={section.name} section={section} />
        ))}
      </ul>

      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="autotest-wiki-preview-toggle"
        aria-expanded={open}
        data-nav="autotest-wiki-prompt-toggle"
        onClick={() => setOpen((current) => !current)}
      >
        {open ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
        {open ? t("autotest.wiki.preview.hidePrompt") : t("autotest.wiki.preview.showPrompt")}
      </Button>

      {open ? (
        context.prompt ? (
          <pre className="autotest-wiki-prompt" data-nav="autotest-wiki-prompt">
            {context.prompt}
          </pre>
        ) : (
          <p className="autotest-wiki-missing">{t("autotest.wiki.preview.noPrompt")}</p>
        )
      ) : null}
    </div>
  );
}

/**
 * The preview form — the one part of the page that answers "what will the model
 * read", so it keeps its own provenance visible: the tag and the budget are the
 * user's, everything under them is the engine's answer.
 *
 * The budget field is passed through as typed. An empty field means "the engine's
 * own default", which is why the placeholder says so instead of this file
 * hard-coding a number that lives in Rust; an unparseable value is the engine's
 * error to report, and it is reported here rather than pre-empted.
 */
function Preview({
  tags,
  tag,
  onTag,
  budget,
  onBudget,
  onAssemble,
  assembling,
  context,
  error,
}: {
  tags: string[];
  tag: string;
  onTag: (value: string) => void;
  budget: string;
  onBudget: (value: string) => void;
  onAssemble: () => void;
  assembling: boolean;
  context: AssembledContext | null;
  error: string | null;
}) {
  const { t } = useTranslation();
  return (
    <Panel className="autotest-wiki-preview">
      <div className="autotest-wiki-preview-head">
        <h3 className="autotest-wiki-block-title">{t("autotest.wiki.preview.title")}</h3>
        <p className="autotest-wiki-preview-lede">{t("autotest.wiki.preview.lede")}</p>
      </div>
      <div className="autotest-wiki-preview-controls">
        <Select
          className="autotest-wiki-preview-tag-picker"
          aria-label={t("autotest.wiki.preview.tag")}
          value={tag}
          data-nav="autotest-wiki-tag"
          onChange={(event) => onTag(event.target.value)}
        >
          <option value="">{t("autotest.wiki.preview.tagNone")}</option>
          {tags.map((option) => (
            <option key={option} value={option}>
              {option}
            </option>
          ))}
        </Select>
        <Input
          className="autotest-wiki-preview-budget"
          type="number"
          min={1}
          inputMode="numeric"
          value={budget}
          placeholder={t("autotest.wiki.preview.budgetPlaceholder")}
          aria-label={t("autotest.wiki.preview.budget")}
          data-nav="autotest-wiki-budget"
          onChange={(event) => onBudget(event.target.value)}
        />
        <Button
          type="button"
          variant="primary"
          size="sm"
          disabled={assembling}
          data-nav="autotest-wiki-assemble"
          onClick={onAssemble}
        >
          {assembling ? t("autotest.wiki.preview.assembling") : t("autotest.wiki.preview.assemble")}
        </Button>
      </div>

      {error ? (
        <div className="autotest-wiki-preview-error" role="alert">
          <p>{t("autotest.wiki.preview.failed")}</p>
          <p className="autotest-wiki-preview-error-detail">{error}</p>
          <Button type="button" variant="secondary" size="sm" onClick={onAssemble}>
            {t("autotest.wiki.retry")}
          </Button>
        </div>
      ) : null}

      {context ? (
        <PreviewResult context={context} />
      ) : error ? null : (
        <p className="autotest-wiki-missing" data-nav="autotest-wiki-preview-empty">
          {t("autotest.wiki.preview.empty")}
        </p>
      )}
    </Panel>
  );
}

export function KnowledgePage({
  port,
  projectId,
}: {
  /** The engine's loopback port, from the surface's service snapshot. */
  port: number | undefined;
  projectId: string;
}) {
  const { t } = useTranslation();
  const [search, setSearch] = useState("");
  const [tag, setTag] = useState("");
  const [budget, setBudget] = useState("");
  const wiki = useRecipeWiki(port, projectId, search);

  const selected = useMemo(
    () => wiki.entries.find((entry) => entry.id === wiki.selectedId),
    [wiki.entries, wiki.selectedId],
  );
  const exemplars = useMemo(() => exemplarsForTag(wiki.exemplars, tag), [wiki.exemplars, tag]);

  if (!projectId) {
    return (
      <div className="autotest-native">
        <p className="autotest-native-placeholder" role="status">
          {t("autotest.wiki.noProject")}
        </p>
      </div>
    );
  }

  if (wiki.status === "loading") {
    return (
      <div className="autotest-native" aria-busy>
        <p className="autotest-native-placeholder" role="status">
          {t("autotest.wiki.loading")}
        </p>
      </div>
    );
  }

  if (wiki.status === "failed") {
    return (
      <div className="autotest-native">
        <Panel className="autotest-native-notice">
          <p className="autotest-native-notice-title">{t("autotest.wiki.failedTitle")}</p>
          <p className="autotest-native-notice-detail">
            {wiki.errors[0] || t("autotest.wiki.failedDetail")}
          </p>
          <Button type="button" variant="secondary" size="sm" onClick={wiki.reload}>
            {t("autotest.wiki.retry")}
          </Button>
        </Panel>
      </div>
    );
  }

  return (
    <div className="autotest-native">
      <div className="autotest-native-inner autotest-wiki">
        <header className="autotest-native-head">
          <div className="autotest-native-head-copy">
            <h2 className="autotest-native-title">{t("autotest.wiki.title")}</h2>
            <p className="autotest-native-lede">{t("autotest.wiki.lede")}</p>
          </div>
          <div className="autotest-native-head-actions">
            <TooltipButton
              type="button"
              className="icon-btn icon-btn-square"
              tooltip={t("autotest.wiki.refresh")}
              ariaLabel={t("autotest.wiki.refresh")}
              disabled={wiki.busy}
              data-nav="autotest-wiki-refresh"
              onClick={wiki.reload}
            >
              <IconRefresh size={15} />
            </TooltipButton>
          </div>
        </header>

        {wiki.errors.length ? (
          <div className="autotest-native-errors" role="alert">
            <p className="autotest-native-errors-title">{t("autotest.wiki.partialTitle")}</p>
            <ul>
              {wiki.errors.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
            <Button type="button" variant="secondary" size="sm" onClick={wiki.reload}>
              {t("autotest.wiki.retry")}
            </Button>
          </div>
        ) : null}

        <Preview
          tags={wiki.tags}
          tag={tag}
          onTag={setTag}
          budget={budget}
          onBudget={setBudget}
          onAssemble={() => wiki.assemble(tag, budget)}
          assembling={wiki.assembling}
          context={wiki.context}
          error={wiki.contextError}
        />

        <div className="autotest-wiki-board">
          <EntryList
            entries={wiki.entries}
            total={wiki.total}
            search={search}
            onSearch={setSearch}
            selectedId={wiki.selectedId}
            onSelect={wiki.select}
            busy={wiki.busy}
          />

          {selected ? (
            <EntryDetail entry={selected} />
          ) : (
            <Panel className="autotest-wiki-entry">
              <p className="autotest-wiki-missing" data-nav="autotest-wiki-detail-empty">
                {t("autotest.wiki.empty.detail")}
              </p>
            </Panel>
          )}

          <aside className="autotest-wiki-side">
            <Citations items={wiki.citations} error={wiki.citationsError} />
            <Exemplars items={exemplars} tag={tag} />
            <Rules items={wiki.rules} />
          </aside>
        </div>
      </div>
    </div>
  );
}
