// @ts-nocheck
/* eslint-disable */
"use client";

/**
 * ScanProvider / useScan — replaces the prototype's `window.Scan` global and the
 * App component's shared state (route, tweaks, agent drawer). The API matches the
 * CONVERSION_GUIDE contract that every ported screen depends on.
 */
import {
  createContext,
  useContext,
  useState,
  useEffect,
  useRef,
  useCallback,
} from "react";
import { SH } from "./harness";

export const TWEAK_DEFAULTS = {
  // "system" follows prefers-color-scheme (direction B, 2026-11-07); "light" | "dark" pin it.
  theme: "system",
  accent: "#8ecc09",
  hashEmphasis: "muted",
  verbosity: "full",
  agentDefaultOpen: false,
  reducedMotion: false,
  showIndexer: false,
  rpcReconnecting: false,
  summaryWarming: false,
};

export function parseRoute() {
  let h = (typeof location !== "undefined" ? location.hash : "#/").replace(/^#\/?/, "");
  const parts = h.split("/").filter(Boolean);
  if (parts.length === 0) return { name: "home" };
  const [a, b] = parts;
  if (a === "tx") return { name: "tx", id: b };
  if (a === "block") return { name: "block", id: b };
  if (a === "address") return { name: "address", id: b };
  if (a === "contract") return { name: "contract", id: b };
  if (a === "token") return { name: "token", id: b };
  if (a === "dag") return { name: "dag", id: b };
  if (a === "agents") return { name: "agents", id: b };
  if (a === "agent") return { name: "agent", id: b };
  // EXP-AGENT: an approval link (`#/approve/<payload>`) from an MCP client.
  if (a === "approve") return { name: "approve", id: b };
  if (a === "apis") return { name: "dev" };
  if (a === "account" || a === "settings") return { name: "settings" };
  return { name: "home" };
}

const ScanContext = createContext(null);

/** One identifier-ish token: the shape of a contract name, not a question. */
export const CONTRACT_NAME_RE = /^[A-Za-z][A-Za-z0-9_.:-]{1,99}$/;

/**
 * Resolves a contract name to its address via /api/contracts: an exact
 * (case-insensitive) name match wins, else a lone result; otherwise null.
 */
export async function findContract(q) {
  const r = await fetch(`/api/contracts?q=${encodeURIComponent(q)}&limit=5`);
  if (!r.ok) return null;
  const j = await r.json();
  const rows = (j && j.results) || [];
  const exact = rows.find((x) => x.name && x.name.toLowerCase() === q.toLowerCase());
  if (exact) return exact.address;
  return rows.length === 1 ? rows[0].address : null;
}

export function useScan() {
  return useContext(ScanContext);
}

const TWEAKS_KEY = "citrate.tweaks";
function loadTweaks() {
  try {
    const raw = localStorage.getItem(TWEAKS_KEY);
    return raw ? { ...TWEAK_DEFAULTS, ...JSON.parse(raw) } : TWEAK_DEFAULTS;
  } catch {
    return TWEAK_DEFAULTS;
  }
}

export function ScanProvider({ children }) {
  // Persist appearance/reading preferences to localStorage (P-6 WP-6.1). The app
  // is client-only (ssr:false), so a lazy initializer is safe and avoids a flash.
  const [tweaks, setTweaks] = useState(loadTweaks);
  const [route, setRoute] = useState(parseRoute);
  const [agentOpen, setAgentOpen] = useState(() => loadTweaks().agentDefaultOpen);
  const agentRef = useRef({});

  const setTweak = useCallback((k, v) => {
    setTweaks((t) => {
      const next = { ...t, [k]: v };
      try { localStorage.setItem(TWEAKS_KEY, JSON.stringify(next)); } catch {}
      return next;
    });
  }, []);

  // Apply theme + accent + hash emphasis on <html> so body resolves vars.
  // "system" resolves through prefers-color-scheme and follows it live.
  useEffect(() => {
    const el = document.documentElement;
    const mq = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;
    const apply = () => el.setAttribute("data-theme", tweaks.theme === "system" ? (mq && mq.matches ? "dark" : "light") : tweaks.theme);
    apply();
    if (tweaks.theme === "system" && mq && mq.addEventListener) {
      mq.addEventListener("change", apply);
      return () => mq.removeEventListener("change", apply);
    }
  }, [tweaks.theme]);

  useEffect(() => {
    const el = document.documentElement;
    el.style.setProperty("--accent", tweaks.accent);
    el.style.setProperty(
      "--hash-color",
      tweaks.hashEmphasis === "muted" ? "var(--text-3)" : "var(--text-2)",
    );
  }, [tweaks.theme, tweaks.accent, tweaks.hashEmphasis]);

  useEffect(() => setAgentOpen(tweaks.agentDefaultOpen), [tweaks.agentDefaultOpen]);

  // Hash routing.
  useEffect(() => {
    const onHash = () => {
      setRoute(parseRoute());
      window.scrollTo(0, 0);
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const nav = useCallback((r) => {
    location.hash = "#/" + r;
  }, []);

  const ask = useCallback((seed, label) => {
    setAgentOpen(true);
    agentRef.current && agentRef.current.ask && agentRef.current.ask(seed, label);
  }, []);

  const setCtx = useCallback((label) => {
    agentRef.current && agentRef.current.setContext && agentRef.current.setContext(label);
  }, []);

  // Omni-search resolver (shared by header, home, palette).
  const search = useCallback((qstr) => {
    const c = SH.classify(qstr);
    const askAgent = () => {
      setAgentOpen(true);
      agentRef.current && agentRef.current.ask && agentRef.current.ask(qstr);
    };
    if (c.kind === "empty") return askAgent();
    if (c.kind === "search") {
      // A contract name ("ModelRegistry") jumps straight to the contract when the
      // contract directory has an exact (or single) match; anything else goes to
      // the agent. Data source: GET /api/contracts (index, else the 40204 book).
      const q = String(qstr).trim();
      if (!CONTRACT_NAME_RE.test(q)) return askAgent();
      findContract(q).then((addr) => (addr ? nav(`contract/${addr}`) : askAgent()), askAgent);
      return;
    }
    const r =
      c.kind === "tx" ? `tx/${c.value}` :
      c.kind === "block" ? `block/${c.value}` :
      c.kind === "token" ? `token/${c.value}` :
      c.kind === "contract" ? `contract/${c.value}` :
      `address/${c.value}`;
    nav(r);
  }, [nav]);

  const value = {
    nav, search, ask, setCtx, setTweak, tweaks,
    route, agentOpen, setAgentOpen, agentRef,
  };

  return <ScanContext.Provider value={value}>{children}</ScanContext.Provider>;
}
