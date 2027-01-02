/**
 * Window event that carries a fresh bootstrap state to every mounted
 * BootstrapMonitor. The VM page starts the server-side bootstrap itself, so
 * an idle banner has to learn about it without waiting for a remount.
 */
export const BOOTSTRAP_STATE_EVENT = "agent-in-box:bootstrap-state";
