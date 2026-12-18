import { Bookmark, Github, Hand, Inbox, Layers, Search } from "lucide-react";

export type WorkspaceViewId = "needs" | "activity" | "topics" | "saved" | "github";

type WorkspaceSwitcherProps = {
  active: WorkspaceViewId;
  counts: Record<WorkspaceViewId, number>;
  onSelect: (view: WorkspaceViewId) => void;
  onOpenSearch: () => void;
};

const WORKSPACE_TABS: Array<{
  id: WorkspaceViewId;
  label: string;
  title?: string;
  Icon: typeof Hand;
}> = [
  { id: "needs", label: "Needs you", title: "Needs you (⌘J)", Icon: Hand },
  { id: "activity", label: "Activity", Icon: Inbox },
  { id: "topics", label: "Topics", Icon: Layers },
  { id: "saved", label: "Saved", Icon: Bookmark },
  { id: "github", label: "GitHub", Icon: Github },
];

function formatCompactCount(value: number) {
  return value > 99 ? "99+" : String(value);
}

/**
 * Desktop top-bar switcher shared by the full-viewport workspace panels
 * (Needs you, Activity, Saved, GitHub) so switching between them takes one
 * click without closing back to the channel first.
 */
export function WorkspaceSwitcher({ active, counts, onSelect, onOpenSearch }: WorkspaceSwitcherProps) {
  return (
    <div className="workspace-switcher-bar">
      <nav className="workspace-switcher" aria-label="Workspace views">
        {WORKSPACE_TABS.map(({ id, label, title, Icon }) => {
          const isActive = active === id;
          const count = counts[id];
          return (
            <button
              key={id}
              type="button"
              className={`workspace-switcher-tab ${isActive ? "active" : ""}`}
              aria-current={isActive ? "page" : undefined}
              title={title}
              onClick={() => {
                if (!isActive) onSelect(id);
              }}
            >
              <Icon size={14} aria-hidden="true" />
              <span className="workspace-switcher-label">{label}</span>
              {count > 0 && (
                <span
                  className={`workspace-switcher-count ${id === "topics" ? "muted" : ""}`}
                  aria-label={id === "topics" ? `${count} active` : `${count} unread`}
                >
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
    </div>
  );
}
