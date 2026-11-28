// Chromancer wire protocol: server <-> extension over WebSocket (127.0.0.1 only).

export const DEFAULT_PORT = 47821;
export const PROTOCOL_VERSION = 1;
/** Fixed extension ID, derived from the public "key" in extension/manifest.json. */
export const EXTENSION_ID = "kmfkhkbfppibmkdcffjnloidlfbjgloh";
export const EXTENSION_ORIGIN = `chrome-extension://${EXTENSION_ID}`;

// ---- extension -> server -------------------------------------------------

/** First message on a new socket when the profile has never paired. */
export interface PairMsg {
  type: "pair";
  nonce: string;
  profileDir: string;
  version: string;
}

/** First message on a new socket when the profile already holds a token. */
export interface HelloMsg {
  type: "hello";
  token: string;
  profileDir: string;
  version: string;
}

export interface ResultMsg {
  type: "result";
  id: number;
  ok: boolean;
  result?: unknown;
  error?: string;
}

export interface PingMsg {
  type: "ping";
}

export type ExtToServer = PairMsg | HelloMsg | ResultMsg | PingMsg;

// ---- server -> extension -------------------------------------------------

export interface WelcomeMsg {
  type: "welcome";
  /** Present only after a successful pair: the extension stores it. */
  token?: string;
  profileDir: string;
  protocol: number;
}

export interface RejectMsg {
  type: "reject";
  reason: string;
}

export interface CommandMsg {
  type: "cmd";
  id: number;
  name: CommandName;
  args: Record<string, unknown>;
}

export interface PongMsg {
  type: "pong";
}

export type ServerToExt = WelcomeMsg | RejectMsg | CommandMsg | PongMsg;

// ---- commands the extension understands ----------------------------------

export type CommandName =
  | "tabs_list"
  | "tab_new"
  | "tab_select"
  | "tab_close"
  | "navigate"
  | "go_back"
  | "go_forward"
  | "reload"
  | "get_text"
  | "screenshot"
  | "focus"
  | "current_url"
  // Phase 3: interaction
  | "snapshot"
  | "find"
  | "click"
  | "type"
  | "press_key"
  | "select_option"
  | "check"
  | "hover"
  | "scroll"
  | "wait_for"
  | "reload_extension"
  // Phase 4: DevTools
  | "devtools_watch"
  | "console_logs"
  | "network_requests"
  | "network_response"
  | "cookies_get"
  | "storage_get"
  | "emulate"
  | "performance_metrics"
  | "eval_js"
  | "handle_dialog"
  | "upload_file"
  // take over / give back
  | "wait_for_user";

export interface TabInfo {
  tabId: number;
  windowId: number;
  active: boolean;
  title: string;
  url: string;
}
