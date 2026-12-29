import { useEffect, useRef } from "react";

/** Tracks whether the component is still mounted, for guarding async state updates. */
export function useMountedRef(): React.RefObject<boolean> {
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  return mountedRef;
}
