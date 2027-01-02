import { useCallback, useEffect, useState } from "react";
import { parseRoute, routeHash } from "./routes";

export type RouteQuery = Record<string, string>;

/** Reads the query parameters of the current hash route. */
export function readRouteQuery(): RouteQuery {
  if (typeof window === "undefined") return {};
  return parseRoute(window.location.hash).query;
}

export interface RouteQueryController {
  query: RouteQuery;
  /** Merges updates into the hash query; null or an empty string removes a key. */
  updateQuery(updates: Record<string, string | null>): void;
}

/**
 * Keeps React state in sync with the query part of the hash route. Writes use
 * history.replaceState so view state does not pile up in the back stack, then
 * dispatch a synthetic hashchange so App and other subscribers re-read the route.
 */
export function useRouteQuery(): RouteQueryController {
  const [query, setQuery] = useState<RouteQuery>(() => readRouteQuery());

  useEffect(() => {
    const sync = (): void => setQuery(readRouteQuery());
    window.addEventListener("hashchange", sync);
    window.addEventListener("popstate", sync);
    return () => {
      window.removeEventListener("hashchange", sync);
      window.removeEventListener("popstate", sync);
    };
  }, []);

  const updateQuery = useCallback((updates: Record<string, string | null>): void => {
    const route = parseRoute(window.location.hash);
    const nextQuery: RouteQuery = { ...route.query };
    for (const [key, value] of Object.entries(updates)) {
      if (value === null || value === "") delete nextQuery[key];
      else nextQuery[key] = value;
    }
    const nextHash = routeHash({ ...route, query: nextQuery });
    if (nextHash === window.location.hash) return;
    window.history.replaceState(window.history.state, "", nextHash);
    window.dispatchEvent(new Event("hashchange"));
  }, []);

  return { query, updateQuery };
}
