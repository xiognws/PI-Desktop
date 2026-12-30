import {
  createContext,
  createElement,
  isValidElement,
  memo,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";

import type { Base } from "./appearance";
import { renderHighlighted, tokenizeCode } from "./highlight";
import { isSafeLink } from "./linkSafety";
import { loadMarkdownImage } from "./markdownImages";

const remarkPlugins = [remarkGfm];

type MarkdownRenderContext = {
  base: Base;
  onLink: (url: string) => void;
  filePath?: string;
  workspacePath?: string;
};

const MarkdownContext = createContext<MarkdownRenderContext>({
  base: "dark",
  onLink: () => {},
});

/**
 * Preserve raw `href` and `src` values only on `<a>` and `<img>` elements,
 * because `PreviewLink` omits DOM `href` and routes activation through the
 * host link gate, while `PreviewImage` confines reads to project-relative
 * files via `loadMarkdownImage`. Any other URL attribute falls back to
 * `defaultUrlTransform`, and custom components must never spread raw
 * `href`/`src` onto DOM elements.
 */
function transformMarkdownUrl(url: string, key: string, node: { tagName?: string }): string {
  if ((key === "href" && node.tagName === "a") || (key === "src" && node.tagName === "img")) {
    return url;
  }
  return defaultUrlTransform(url);
}

function MarkdownImage({ source, alt, filePath = "", workspacePath = "" }: {
  source: string; alt: string; filePath?: string; workspacePath?: string;
}) {
  const [dataUri, setDataUri] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    void loadMarkdownImage(source, filePath, workspacePath).then(value => {
      if (!cancelled) setDataUri(value);
    });
    return () => { cancelled = true; };
  }, [source, filePath, workspacePath]);
  return dataUri
    ? createElement("img", {
      src: dataUri, alt, title: source, className: "md-image-preview",
      onError: () => setDataUri(null),
    })
    : createElement("span", { className: "md-image", title: source }, `🖼 ${alt || source}`);
}

function CodeBlock({ code, language, base }: { code: string; language: string; base: Base }) {
  const trimmed = code.replace(/\n$/, "");
  const [nodes, setNodes] = useState<ReactNode[] | null>(null);

  useEffect(() => {
    if (!language) {
      setNodes(null);
      return;
    }

    let cancelled = false;
    tokenizeCode(trimmed, { language }, base)
      .then((tokens) => {
        if (cancelled) return;
        setNodes(tokens.length ? renderHighlighted(trimmed, tokens) : [trimmed]);
      })
      .catch(() => {
        if (!cancelled) setNodes([trimmed]);
      });

    return () => {
      cancelled = true;
    };
  }, [trimmed, language, base]);

  return createElement(
    "pre",
    { className: "md-code" },
    createElement("code", null, ...(language && nodes ? nodes : [trimmed])),
  );
}

export function createLinkProps(href: string, onLink: (url: string) => void) {
  const safe = isSafeLink(href);
  return {
    className: safe ? "md-link" : "md-link md-link-unsafe",
    title: safe ? href : `${href} (unsupported link protocol)`,
    role: "link" as const,
    tabIndex: 0,
    onClick: (event: { preventDefault: () => void }) => {
      event.preventDefault();
      onLink(href);
    },
    onKeyDown: (event: { key: string; preventDefault: () => void }) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        onLink(href);
      }
    },
  };
}

function PreviewLink({ href = "", children }: { href?: string; children?: ReactNode }) {
  const { onLink } = useContext(MarkdownContext);
  return <a {...createLinkProps(href, onLink)}>{children}</a>;
}

function PreviewImage({ src, alt = "" }: { src?: string; alt?: string }) {
  const { filePath, workspacePath } = useContext(MarkdownContext);
  if (typeof src !== "string") return null;
  return (
    <MarkdownImage
      key={JSON.stringify([workspacePath, filePath, src])}
      source={src}
      alt={alt}
      filePath={filePath}
      workspacePath={workspacePath}
    />
  );
}

function PreviewCode({ children }: { children?: ReactNode }) {
  const { base } = useContext(MarkdownContext);
  if (
    isValidElement<{ className?: string; children?: ReactNode }>(children) &&
    (children.props.children === undefined || typeof children.props.children === "string")
  ) {
    const language = children.props.className?.match(/(?:^|\s)language-(\S+)/)?.[1] ?? "";
    return <CodeBlock code={children.props.children ?? ""} language={language} base={base} />;
  }
  return <pre className="md-code">{children}</pre>;
}

function PreviewTable({ children }: { children?: ReactNode }) {
  return <div className="md-table-wrap"><table className="md-table">{children}</table></div>;
}

export const markdownComponents = {
  a: PreviewLink,
  img: PreviewImage,
  pre: PreviewCode,
  table: PreviewTable,
};

export const MarkdownPreview = memo(function MarkdownPreview({
  text,
  base,
  onLink,
  filePath,
  workspacePath,
}: {
  text: string;
  base: Base;
  onLink: (url: string) => void;
  filePath?: string;
  workspacePath?: string;
}) {
  const context = useMemo<MarkdownRenderContext>(
    () => ({ base, onLink, filePath, workspacePath }),
    [base, onLink, filePath, workspacePath],
  );

  return (
    <MarkdownContext.Provider value={context}>
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        urlTransform={transformMarkdownUrl}
        components={markdownComponents}
      >
        {text}
      </ReactMarkdown>
    </MarkdownContext.Provider>
  );
});
