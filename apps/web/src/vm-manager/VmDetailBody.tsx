import { useEffect } from "react";
import type { ReactNode } from "react";
import { useScrollFade } from "../ui";

export function VmDetailBody({
  scrollKey,
  panelId,
  labelledBy,
  label,
  children,
}: {
  scrollKey: string;
  panelId?: string;
  labelledBy?: string;
  label?: string;
  children: ReactNode;
}): React.JSX.Element {
  const ref = useScrollFade<HTMLDivElement>();

  useEffect(() => {
    ref.current?.scrollTo({ top: 0 });
  }, [scrollKey, ref]);

  return (
    <div
      ref={ref}
      data-scroll
      className="col-scroll vm-detail-body"
      id={panelId}
      role={panelId ? "tabpanel" : undefined}
      aria-labelledby={labelledBy}
      aria-label={label}
    >
      {children}
    </div>
  );
}
