import { Bookmark, Github, Hand, Inbox, PenTool, Search } from "lucide-react";
import { useLiquidTabScrub } from "../hooks/useLiquidTabScrub";

export type WorkspaceViewId = "needs" | "activity" | "saved" | "github";

type WorkspaceSwitcherProps = {
  active: WorkspaceViewId;
  counts: Record<WorkspaceViewId, number>;
  onSelect: (view: WorkspaceViewId) => void;
  onOpenSearch: () => void;
  onOpenPinpoint?: () => void;
};

const WORKSPACE_TABS: Array<{
  id: WorkspaceViewId;
  label: string;
  title?: string;
  Icon: typeof Hand;
}> = [
  { id: "needs", label: "Needs you", title: "Needs you (⌘J)", Icon: Hand },
  { id: "activity", label: "Activity", Icon: Inbox },
  { id: "saved", label: "Saved", Icon: Bookmark },
  { id: "github", label: "GitHub", Icon: Github },
];

function formatCompactCount(value: number) {
  return value > 99 ? "99+" : String(value);
}

/**
 * Desktop top-bar switcher shared by the full-viewport workspace panels
 * (Needs you, Activity, Saved, GitHub) so switching between them takes one
 * click—or a direct-touch Liquid Glass scrub—without closing back to the channel first.
 */
export function WorkspaceSwitcher({ active, counts, onSelect, onOpenSearch, onOpenPinpoint }: WorkspaceSwitcherProps) {
  const activeIndex = WORKSPACE_TABS.findIndex((tab) => tab.id === active);
  const layoutKey = `${counts.needs}:${counts.activity}:${counts.saved}:${counts.github}`;
  const scrub = useLiquidTabScrub<HTMLElement>({
    activeIndex,
    count: WORKSPACE_TABS.length,
    persistKey: "workspace-switcher",
    layoutKey,
    touchOnlyDrag: true,
    onSelect: (index) => {
      const next = WORKSPACE_TABS[index];
      if (next && next.id !== active) onSelect(next.id);
    },
  });

  return (
    <div className="workspace-switcher-bar">
      <nav
        ref={scrub.containerRef}
        className="workspace-switcher"
        aria-label="Workspace views"
        {...scrub.containerProps}
      >
        <span ref={scrub.pillRef} className="workspace-switcher-pill" aria-hidden="true" />
        {WORKSPACE_TABS.map(({ id, label, title, Icon }, index) => {
          const isActive = active === id;
          const highlighted = scrub.isScrubbing ? scrub.scrubIndex === index : isActive;
          const count = counts[id];
          const classes = [
            "workspace-switcher-tab",
            isActive ? "active" : "",
            scrub.isScrubbing && scrub.scrubIndex === index ? "scrub-target" : "",
            highlighted ? "is-highlighted" : "",
          ].filter(Boolean).join(" ");
          return (
            <button
              key={id}
              ref={scrub.registerButton(index)}
              type="button"
              className={classes}
              aria-current={isActive ? "page" : undefined}
              title={title}
              onClick={() => {
                if (!isActive) onSelect(id);
              }}
            >
              <Icon size={14} aria-hidden="true" />
              <span className="workspace-switcher-label">{label}</span>
              {count > 0 && (
                <span className="workspace-switcher-count" aria-label={`${count} unread`}>
                  {formatCompactCount(count)}
                </span>
              )}
            </button>
          );
        })}
      </nav>
      <button
        type="button"
        className="workspace-switcher-search"
        aria-label="Open search"
        title="Search (⌘K)"
        onClick={onOpenSearch}
      >
        <Search size={14} aria-hidden="true" />
      </button>
      {onOpenPinpoint && (
        <button
          type="button"
          className="touch-pinpoint-btn workspace-switcher-pinpoint"
          aria-label="Pinpoint UI"
          title="Pinpoint UI (⌘⇧P or 3-finger tap)"
          onClick={onOpenPinpoint}
        >
          <PenTool size={14} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}
