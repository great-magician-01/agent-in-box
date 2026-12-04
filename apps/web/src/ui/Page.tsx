import type { HTMLAttributes, ReactNode } from "react";
import { useScrollFade } from "./ScrollArea";

interface PageProps {
  className?: string;
  children: ReactNode;
}

/** Page frame: fixed head + independently scrolling body. The frame never scrolls. */
export function Page({ className, children }: PageProps): React.JSX.Element {
  return <div className={className ? `page ${className}` : "page"}>{children}</div>;
}

interface PageHeadProps {
  title: string;
  sub?: string;
  actions?: ReactNode;
}

/** One title, one status line, and at most one primary action. */
export function PageHead({ title, sub, actions }: PageHeadProps): React.JSX.Element {
  return (
    <div className="page-head">
      <div>
        <h1>{title}</h1>
        {sub ? <p className="sub">{sub}</p> : null}
      </div>
      {actions ? <div className="page-actions">{actions}</div> : null}
    </div>
  );
}

interface PageBodyProps extends HTMLAttributes<HTMLDivElement> {
  children: ReactNode;
}

/** The scrolling region of a page. Add "split" (plus mid / wide) for two columns. */
export function PageBody({ className, children, ...rest }: PageBodyProps): React.JSX.Element {
  const ref = useScrollFade<HTMLDivElement>();
  return (
    <div
      ref={ref}
      data-scroll
      className={className ? `page-body ${className}` : "page-body"}
      {...rest}
    >
      {children}
    </div>
  );
}
