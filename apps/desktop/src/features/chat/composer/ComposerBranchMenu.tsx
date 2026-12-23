import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import type { GitBranchList } from "@pi-desktop/shared";
import { IconBranch, IconCheck } from "../../../components/icons";
import { AnchoredMenu } from "../../../components/settings/AnchoredMenu";
import { cx } from "../../../components/ui";
import { api } from "../../../lib/api";
import { useAppStore } from "../../../stores/app-store";

/**
 * The composer row's branch, and the menu that moves HEAD to another one.
 *
 * The host is the one that decides: it lists local branches, refuses a name it
 * did not list, and refuses while tracked work is uncommitted (ADR 0479). This
 * component only asks, shows the refusal where the click happened, and reports a
 * switch so the row's checkout totals can be re-read.
 */
export function ComposerBranchMenu({
  sessionId,
  branch,
  onSwitched,
}: {
  sessionId: string;
  branch: string;
  onSwitched: () => void;
}) {
  const { t } = useTranslation();
  const showToast = useAppStore((state) => state.showToast);
  const [open, setOpen] = useState(false);
  const [listed, setListed] = useState<GitBranchList | null>(null);
  const [loading, setLoading] = useState(false);
  /** The list itself could not be read; the row has nothing to offer. */
  const [listError, setListError] = useState("");
  /** The host refused the switch; the list is still usable. */
  const [refusal, setRefusal] = useState("");
  const [switching, setSwitching] = useState("");
  const requestRef = useRef(0);

  const load = useCallback(async () => {
    const request = requestRef.current + 1;
    requestRef.current = request;
    setLoading(true);
    setListError("");
    try {
      const result = await api.gitBranches(sessionId);
      if (requestRef.current !== request) return;
      setListed(result);
    } catch (error) {
      if (requestRef.current !== request) return;
      setListed(null);
      setListError(error instanceof Error ? error.message : String(error));
    } finally {
      if (requestRef.current === request) setLoading(false);
    }
  }, [sessionId]);

  // Branches are created and deleted outside the app too: every open re-reads.
  useEffect(() => {
    if (!open) return;
    setRefusal("");
    void load();
    return () => {
      requestRef.current += 1;
    };
  }, [load, open]);

  const close = useCallback(() => setOpen(false), []);

  const switchTo = useCallback(
    async (target: string) => {
      if (switching) return;
      setSwitching(target);
      setRefusal("");
      try {
        const result = await api.gitCheckout({ sessionId, branch: target });
        if (result.status === "refused") {
          setRefusal(result.reason?.trim() || t("composerEnvironment.branchRefusedFallback"));
          return;
        }
        setOpen(false);
        showToast(t("composerEnvironment.branchSwitched", { branch: result.branch }));
        onSwitched();
      } catch (error) {
        setRefusal(error instanceof Error ? error.message : String(error));
      } finally {
        setSwitching("");
      }
    },
    [onSwitched, sessionId, showToast, switching, t],
  );

  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]:not([disabled])'),
    );
    if (items.length === 0) return;
    event.preventDefault();
    const index = items.findIndex((item) => item === document.activeElement);
    const next =
      event.key === "ArrowDown"
        ? (index + 1 + items.length) % items.length
        : (index - 1 + items.length) % items.length;
    items[next]?.focus();
  };

  const branches = listed?.branches ?? [];

  return (
    <AnchoredMenu
      className="composer-environment-branch"
      open={open}
      onClose={close}
      menuClassName="composer-branch-menu"
      label={t("composerEnvironment.branchMenuTitle")}
      role="menu"
      align="end"
      side="top"
      initialFocus="selected"
      onMenuKeyDown={onMenuKeyDown}
      trigger={(ref) => (
        <button
          ref={ref}
          type="button"
          className="composer-environment-item composer-environment-button"
          data-testid="composer-branch-switcher"
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={t("composerEnvironment.branchMenuTitle")}
          title={t("composerEnvironment.branchTitle")}
          onClick={() => setOpen((current) => !current)}
        >
          <IconBranch size={12} aria-hidden />
          <span className="composer-environment-text">{branch}</span>
        </button>
      )}
    >
      <div className="composer-branch-list" role="none">
        {loading ? (
          <p className="composer-branch-hint" role="status">
            {t("composerEnvironment.branchesLoading")}
          </p>
        ) : listError ? (
          <p className="composer-branch-hint" role="alert">
            {t("composerEnvironment.branchesFailed", { reason: listError })}
          </p>
        ) : listed && !listed.isRepo ? (
          <p className="composer-branch-hint" role="status">
            {t("composerEnvironment.notRepo")}
          </p>
        ) : branches.length === 0 ? (
          <p className="composer-branch-hint" role="status">
            {t("composerEnvironment.branchesEmpty")}
          </p>
        ) : (
          branches.map((name: string) => {
            const current = name === listed?.current;
            return (
              <button
                key={name}
                type="button"
                role="menuitemradio"
                aria-checked={current}
                data-branch={name}
                className={cx(
                  "composer-branch-item",
                  current && "is-current",
                  switching === name && "is-busy",
                )}
                disabled={current || switching !== ""}
                onClick={() => void switchTo(name)}
              >
                <span className="composer-branch-item-name">{name}</span>
                {current ? <IconCheck size={13} aria-hidden /> : null}
              </button>
            );
          })
        )}
      </div>
      {refusal ? (
        <p className="composer-branch-refusal" role="alert">
          {t("composerEnvironment.branchSwitchRefused", { reason: refusal })}
        </p>
      ) : null}
      {listed?.truncated ? (
        <p className="composer-branch-hint">{t("composerEnvironment.branchesTruncated")}</p>
      ) : null}
    </AnchoredMenu>
  );
}
