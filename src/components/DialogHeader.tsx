import type { ReactNode } from "react";
import { X } from "lucide-react";
import { IconButton } from "./IconButton";

type DialogHeaderProps = {
  title: ReactNode;
  titleId?: string;
  eyebrow?: ReactNode;
  subtitle?: ReactNode;
  /** Optional leading navigation control (e.g. desktop workspace back pill). */
  leading?: ReactNode;
  /** Optional centered workspace switcher rendered on desktop full-viewport panels. */
  center?: ReactNode;
  /** Controls shown before the close button. */
  actions?: ReactNode;
  onClose: () => void;
  closeLabel?: string;
  closeDisabled?: boolean;
  autoFocusClose?: boolean;
  className?: string;
};

// Title row with a close button, shared by every dialog built on DialogSurface.
export function DialogHeader({ title, titleId, eyebrow, subtitle, leading, center, actions, onClose, closeLabel = "Close",
  closeDisabled, autoFocusClose, className }: DialogHeaderProps) {
  const hasWorkspaceChrome = Boolean(leading || center);
  const headerClass = [
    "dialog-header",
    hasWorkspaceChrome ? "has-workspace-chrome" : "",
    className ?? "",
  ].filter(Boolean).join(" ");

  if (hasWorkspaceChrome) {
    return <header className={headerClass}>
      <div className="dialog-header-lead">
        {leading}
        <div className="dialog-header-title">
          {eyebrow && <span className="dialog-header-eyebrow">{eyebrow}</span>}
          <h2 id={titleId}>{title}</h2>
          {subtitle && <p>{subtitle}</p>}
        </div>
      </div>
      {center && <div className="dialog-header-center">{center}</div>}
      <div className="dialog-header-trail">
        {actions && <div className="dialog-header-actions">{actions}</div>}
        <IconButton className="dialog-header-close" label={closeLabel} onClick={onClose} disabled={closeDisabled}
          autoFocus={autoFocusClose}>
          <X size={18} />
        </IconButton>
      </div>
    </header>;
  }

  return <header className={headerClass}>
    <div className="dialog-header-title">
      {eyebrow && <span className="dialog-header-eyebrow">{eyebrow}</span>}
      <h2 id={titleId}>{title}</h2>
      {subtitle && <p>{subtitle}</p>}
    </div>
    {actions && <div className="dialog-header-actions">{actions}</div>}
    <IconButton className="dialog-header-close" label={closeLabel} onClick={onClose} disabled={closeDisabled}
      autoFocus={autoFocusClose}>
      <X size={18} />
    </IconButton>
  </header>;
}
